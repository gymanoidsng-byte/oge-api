// Настройки в Cloudflare: D1 с именем DB, секреты BOT_TOKEN, SECRET и SUPPORT
const SITE = 'https://gymanoidsng-byte.github.io';
const FREE = 7, DAY = 86400000;
const PLANS = {
  week:  { price: 39, days: 7,  title: 'Неделя без лимита' },
  month: { price: 99, days: 30, title: 'Месяц без лимита', period: 2592000 }
};
const cors = { 'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (d, s = 200) => Response.json(d, { status: s, headers: cors });

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

async function init(env) {
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, until INTEGER DEFAULT 0, day TEXT, used INTEGER DEFAULT 0)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS payments(charge TEXT PRIMARY KEY, user INTEGER, plan TEXT, at INTEGER)')
  ]);
}

async function hmac(key, text) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text)));
}

// Проверяем, что запрос действительно пришёл из Telegram
async function userId(env, initData) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash');
  p.delete('hash');
  const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await hmac(new TextEncoder().encode('WebAppData'), env.BOT_TOKEN);
  const sign = [...await hmac(secret, check)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sign !== hash || Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
  return JSON.parse(p.get('user')).id;
}

async function api(env, body) {
  const id = await userId(env, body.initData);
  if (!id) return json({ error: 'auth' }, 401);

  if (body.action === 'buy') {
    const plan = PLANS[body.plan];
    if (!plan) return json({ error: 'plan' }, 400);
    const res = await tg(env, 'createInvoiceLink', {
      title: plan.title, description: 'Задачи без дневного лимита',
      payload: body.plan, currency: 'XTR', provider_token: '',
      prices: [{ label: plan.title, amount: plan.price }],
      ...(plan.period ? { subscription_period: plan.period } : {})
    });
    return json({ link: res.result });
  }

  const today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10); // по Москве
  await env.DB.prepare('INSERT OR IGNORE INTO users(id) VALUES(?)').bind(id).run();
  await env.DB.prepare('UPDATE users SET day=?1, used=0 WHERE id=?2 AND day IS NOT ?1').bind(today, id).run();
  const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
  const paid = u.until > Date.now();
  let used = u.used, allowed = paid || used < FREE;
  if (body.action === 'use' && allowed && !paid) {
    await env.DB.prepare('UPDATE users SET used=used+1 WHERE id=?').bind(id).run();
    used++;
  }
  return json({ allowed, paid, until: u.until, left: Math.max(0, FREE - used) });
}

async function update(env, up) {
  const q = up.pre_checkout_query;
  if (q) {
    const plan = PLANS[q.invoice_payload];
    const ok = !!plan && q.currency === 'XTR' && q.total_amount === plan.price;
    return tg(env, 'answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok,
      ...(ok ? {} : { error_message: 'Тариф изменился, откройте оплату заново.' }) });
  }
  const m = up.message;
  if (!m) return;
  const say = text => tg(env, 'sendMessage', { chat_id: m.chat.id, text });
  const pay = m.successful_payment;
  if (pay) {
    const plan = PLANS[pay.invoice_payload];
    if (!plan) return;
    const id = m.from.id, now = Date.now();
    const seen = await env.DB.prepare('SELECT 1 FROM payments WHERE charge=?').bind(pay.telegram_payment_charge_id).first();
    if (seen) return;
    await env.DB.prepare('INSERT OR IGNORE INTO users(id) VALUES(?)').bind(id).run();
    const u = await env.DB.prepare('SELECT until FROM users WHERE id=?').bind(id).first();
    const until = pay.subscription_expiration_date
      ? Math.max(u.until, pay.subscription_expiration_date * 1000)
      : Math.max(u.until, now) + plan.days * DAY;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO payments VALUES(?,?,?,?)').bind(pay.telegram_payment_charge_id, id, pay.invoice_payload, now),
      env.DB.prepare('UPDATE users SET until=? WHERE id=?').bind(until, id)
    ]);
    return say('Оплата прошла, лимит снят. Приятной подготовки!');
  }
  const text = m.text || '';
  if (text.startsWith('/paysupport')) return say(`Вопросы по оплате и возврату: ${env.SUPPORT}`);
  if (text.startsWith('/terms')) return say('7 задач в день бесплатно. Неделя без лимита: 39 звёзд, разовый платёж. Месяц: 99 звёзд с автопродлением, отменить можно в настройках Telegram.');
  if (text.startsWith('/start')) return say('Нажмите кнопку «Решать», чтобы открыть тренажёр. Условия: /terms, помощь с оплатой: /paysupport');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    // Один раз открыть /setup?key=ВАШ_SECRET
    if (url.pathname === '/setup' && url.searchParams.get('key') === env.SECRET) {
      await init(env);
      return Response.json(await tg(env, 'setWebhook', { url: `${url.origin}/tg`,
        secret_token: env.SECRET, allowed_updates: ['message', 'pre_checkout_query'] }));
    }
    if (req.method === 'POST' && url.pathname === '/tg') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.SECRET) return new Response('no', { status: 403 });
      await update(env, await req.json());
      return new Response('ok');
    }
    if (req.method === 'POST' && url.pathname === '/api') return api(env, await req.json());
    return new Response('OK');
  }
};
