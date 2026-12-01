// sayr0xx Control Center — серверная часть. Токен бота НИКОГДА не уходит в браузер: он живёт только здесь.
// Доступ: (1) владелец Telegram (подпись initData + совпадение ID) или (2) пароль из переменной CC_PASSWORD → подписанная сессия на 12 часов.
// Переменные окружения в Vercel: BOT_TOKEN (или CC_BOT_TOKEN), CC_PASSWORD, по желанию CC_SECRET (длинная случайная строка) и CC_OWNER_ID.
const crypto = require('crypto');
const DB = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL, TK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const OWNER = String(process.env.CC_OWNER_ID || '8656203380');
const PTOK = [process.env.BOT_TOKEN, process.env.INBOX_BOT_TOKEN].filter(Boolean);
const PASS = process.env.CC_PASSWORD || '';
const SECRET = process.env.CC_SECRET || (PTOK[0] || '') + '|' + PASS;
const sha = x => crypto.createHash('sha256').update(x).digest();
const sign = x => crypto.createHmac('sha256', SECRET).update(x).digest('base64url');
const day = (ago = 0) => new Date(Date.now() - ago * 864e5).toISOString().slice(0, 10);
const mem = new Map();

async function rs(cmds) {
  if (!DB || !TK) return [];
  const r = await fetch(DB + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + TK, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('db');
  return (await r.json()).map(x => x.result);
}
const safe = async cmds => { try { return await rs(cmds); } catch (e) { return []; } };

function verifyInit(initData) {
  if (!initData || typeof initData !== 'string') return null;
  const p = new URLSearchParams(initData), hash = p.get('hash'); if (!hash) return null; p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  for (const t of PTOK) {
    const calc = crypto.createHmac('sha256', crypto.createHmac('sha256', 'WebAppData').update(t).digest()).update(str).digest('hex');
    if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) continue;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
    try { return JSON.parse(p.get('user')); } catch (e) { return null; }
  }
  return null;
}
function makeSession() { const p = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 3600e3, n: crypto.randomBytes(8).toString('hex') })).toString('base64url'); return p + '.' + sign(p); }
function verifySession(s) {
  if (!s || typeof s !== 'string' || !SECRET) return false; const [p, g] = s.split('.'); if (!p || !g) return false;
  const e = sign(p); if (e.length !== g.length || !crypto.timingSafeEqual(Buffer.from(e), Buffer.from(g))) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch (e) { return false; }
}
const KEY = () => sha(SECRET + '|token');
function enc(txt) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY(), iv), ct = Buffer.concat([c.update(txt, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); }
function dec(b64) { const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); }
async function getToken() { // 1) бот, подключённый через панель (в базе, зашифрован)  2) CC_BOT_TOKEN  3) основной бот плеера
  try { const [e] = await safe([['GET', 'cc:token']]); if (e) return { token: dec(e), src: 'panel' }; } catch (e) {}
  const t = process.env.CC_BOT_TOKEN || PTOK[0] || ''; return { token: t, src: t ? 'env' : '' };
}
async function tg(token, method, params) {
  const t0 = Date.now();
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params || {}), signal: AbortSignal.timeout ? AbortSignal.timeout(9000) : undefined });
    const j = await r.json(); return { ok: !!j.ok, result: j.result, error: j.description ? String(j.description).split(token).join('***') : '', ms: Date.now() - t0 };
  } catch (e) { return { ok: false, error: 'нет связи с Telegram', ms: Date.now() - t0 }; }
}
async function avatar(token, id) {
  try {
    const ph = await tg(token, 'getUserProfilePhotos', { user_id: id, limit: 1 }); const sz = ph.ok && ph.result.photos && ph.result.photos[0]; if (!sz) return null;
    const f = await tg(token, 'getFile', { file_id: sz[0].file_id }); if (!f.ok) return null;
    const r = await fetch(`https://api.telegram.org/file/bot${token}/${f.result.file_path}`); if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer()); return buf.length < 200000 ? 'data:image/jpeg;base64,' + buf.toString('base64') : null;
  } catch (e) { return null; }
}
async function log(a, ok, ms, m, via) {
  const d = day(); await safe([['LPUSH', 'cc:logs', JSON.stringify({ t: Date.now(), a, ok, ms, m: String(m || '').slice(0, 200), v: via })], ['LTRIM', 'cc:logs', '0', '299'], ['INCR', 'cc:req:' + d], ['EXPIRE', 'cc:req:' + d, '8640000'], ...(ok ? [] : [['INCR', 'cc:err:' + d], ['EXPIRE', 'cc:err:' + d, '8640000']])]);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  let b = req.body || {}; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  const a = String(b.action || ''), t0 = Date.now(), out = (c, o) => res.status(c).json(o);
  const tgOwner = (() => { const u = verifyInit(b.initData); return !!u && String(u.id) === OWNER; })(), sessionOk = verifySession(b.session), via = tgOwner ? 'telegram' : 'password';
  const done = async (ok, msg, payload, code) => { await log(a, ok, Date.now() - t0, msg, via); return out(code || (ok ? 200 : 400), payload); };
  try {
    if (a === 'whoami') return out(200, { tgOwner, sessionOk, passwordEnabled: !!PASS, configured: { token: !!(PTOK.length || process.env.CC_BOT_TOKEN), db: !!(DB && TK) } });
    if (a === 'login') {
      if (!PASS) return out(503, { error: 'no_password', message: 'Вход по паролю не включён: задай CC_PASSWORD в Vercel' });
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x', k = 'cc:try:' + sha(ip).toString('hex').slice(0, 16);
      let n; try { const r = await rs([['INCR', k], ['EXPIRE', k, '600']]); n = Number(r[0]); } catch (e) {} if (!n) { const m = mem.get(k) || { c: 0, t: Date.now() }; if (Date.now() - m.t > 6e5) { m.c = 0; m.t = Date.now(); } m.c++; mem.set(k, m); n = m.c; }
      if (n > 5) { await log('login', false, Date.now() - t0, 'слишком много попыток', 'password'); return out(429, { error: 'too_many', message: 'Слишком много попыток. Подожди 10 минут.' }); }
      const ok = crypto.timingSafeEqual(sha(String(b.password || '')), sha(PASS));
      await log('login', ok, Date.now() - t0, ok ? 'вход по паролю' : 'неверный пароль', 'password');
      if (!ok) return out(401, { error: 'bad_password', message: 'Неверный пароль' });
      await safe([['DEL', k]]); mem.delete(k); return out(200, { session: makeSession() });
    }
    if (!tgOwner && !sessionOk) return out(401, { error: 'auth', message: 'Нет доступа' });
    const { token, src } = await getToken();
    const need = () => !token && done(false, 'нет токена', { error: 'no_token', message: 'Токен бота не задан: добавь BOT_TOKEN или CC_BOT_TOKEN в Vercel либо подключи бота в разделе Bot Settings' }, 400);

    if (a === 'status') {
      if (!token) return need();
      const me = await tg(token, 'getMe');
      if (!me.ok) return done(false, 'getMe: ' + me.error, { online: false, source: src, bot: null, message: me.error });
      const [wh, d, sd, av] = await Promise.all([tg(token, 'getWebhookInfo'), tg(token, 'getMyDescription'), tg(token, 'getMyShortDescription'), avatar(token, me.result.id)]);
      let host = ''; try { host = wh.result && wh.result.url ? new URL(wh.result.url).host : ''; } catch (e) {}
      return done(true, `getMe ${me.ms} мс`, { online: true, source: src, latency: me.ms, bot: me.result, avatar: av, description: d.ok ? d.result.description : '', short: sd.ok ? sd.result.short_description : '', webhook: { host, pending: wh.ok ? wh.result.pending_update_count : 0, err: wh.ok ? wh.result.last_error_message || '' : '', errAt: wh.ok ? (wh.result.last_error_date || 0) * 1000 : 0 }, checkedAt: Date.now() });
    }
    if (a === 'commands') { if (!token) return need(); const r = await tg(token, 'getMyCommands'); return done(r.ok, r.ok ? 'команд: ' + r.result.length : 'getMyCommands: ' + r.error, r.ok ? { commands: r.result } : { error: 'tg', message: r.error }); }
    if (a === 'setcommands') {
      if (!token) return need(); const list = Array.isArray(b.commands) ? b.commands.slice(0, 100) : [];
      if (list.some(c => !/^[a-z0-9_]{1,32}$/.test(c.command || '') || !String(c.description || '').trim() || String(c.description).length > 256)) return done(false, 'неверный формат команд', { error: 'bad', message: 'Команда: латиница/цифры/_ до 32 символов, описание до 256' });
      const r = await tg(token, list.length ? 'setMyCommands' : 'deleteMyCommands', list.length ? { commands: list.map(c => ({ command: c.command, description: String(c.description).trim() })) } : {}); return done(r.ok, r.ok ? 'команды сохранены: ' + list.length : 'setMyCommands: ' + r.error, r.ok ? { ok: 1 } : { error: 'tg', message: r.error });
    }
    if (a === 'setinfo') {
      if (!token) return need(); const jobs = [];
      if (typeof b.name === 'string' && b.name.trim()) jobs.push(tg(token, 'setMyName', { name: b.name.trim().slice(0, 64) }));
      if (typeof b.description === 'string') jobs.push(tg(token, 'setMyDescription', { description: b.description.slice(0, 512) }));
      if (typeof b.short === 'string') jobs.push(tg(token, 'setMyShortDescription', { short_description: b.short.slice(0, 120) }));
      const rr = await Promise.all(jobs), bad = rr.find(r => !r.ok); return done(!bad, bad ? 'setinfo: ' + bad.error : 'описание обновлено', bad ? { error: 'tg', message: bad.error } : { ok: 1 });
    }
    if (a === 'deletewebhook') { if (!token) return need(); const r = await tg(token, 'deleteWebhook', { drop_pending_updates: !!b.drop }); return done(r.ok, r.ok ? 'webhook удалён' : 'deleteWebhook: ' + r.error, r.ok ? { ok: 1 } : { error: 'tg', message: r.error }); }
    if (a === 'testmsg') { if (!token) return need(); const r = await tg(token, 'sendMessage', { chat_id: OWNER, text: '✅ sayr0xx Control Center: тестовое сообщение' }); return done(r.ok, r.ok ? 'тест отправлен' : 'sendMessage: ' + r.error, r.ok ? { ok: 1 } : { error: 'tg', message: r.error }); }
    if (a === 'connect') {
      const t = String(b.token || '').trim(); if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(t)) return done(false, 'неверный формат токена', { error: 'bad', message: 'Это не похоже на токен бота' });
      if (!DB || !TK) return done(false, 'нет базы', { error: 'db', message: 'Для подключения бота через панель нужна база (Upstash)' });
      const me = await tg(t, 'getMe'); if (!me.ok) return done(false, 'getMe: ' + me.error, { error: 'tg', message: 'Telegram не принял токен: ' + me.error });
      await rs([['SET', 'cc:token', enc(t)]]); return done(true, 'подключён @' + me.result.username, { ok: 1 });
    }
    if (a === 'disconnect') { await safe([['DEL', 'cc:token']]); return done(true, 'вернулся основной бот', { ok: 1 }); }
    if (a === 'analytics') {
      const days = [...Array(14).keys()].map(i => day(13 - i)), r = await safe([...days.map(d => ['GET', 'cc:req:' + d]), ...days.map(d => ['GET', 'cc:err:' + d]), ['ZCARD', 'sx:lb'], ['ZREVRANGE', 'sx:lb', 0, 999, 'WITHSCORES'], ['SCARD', 'live:users']]);
      const flat = r[29] || [], ids = flat.filter((_, i) => i % 2 === 0), sec = flat.filter((_, i) => i % 2).map(Number), names = ids.length ? (await safe([['HMGET', 'sx:names', ...ids.slice(0, 5)]]))[0] || [] : [];
      let a24 = 0, a7 = 0, pop = [];
      if (ids.length) { const q = await safe([['HMGET', 'sx:seen', ...ids.slice(0, 100)], ['HMGET', 'sx:tracks', ...ids.slice(0, 100)]]), sn = q[0] || [], fv = q[1] || [], tally = {};
        sn.forEach(x => { const d = Date.now() - Number(x || 0); if (x && d < 864e5) a24++; if (x && d < 7 * 864e5) a7++; }); fv.forEach(x => { if (x) tally[x] = (tally[x] || 0) + 1; }); pop = Object.entries(tally).sort((x, y) => y[1] - x[1]).slice(0, 5).map(x => ({ track: x[0], n: x[1] })); }
      const tokenInfo = token ? await tg(token, 'getWebhookInfo') : null;
      return done(true, 'аналитика', { days: days.map((d, i) => ({ d, req: Number(r[i]) || 0, err: Number(r[14 + i]) || 0 })), players: Number(r[28]) || 0, live: Number(r[30]) || 0, totalSec: sec.reduce((x, y) => x + y, 0), top: ids.slice(0, 5).map((id, i) => ({ name: names[i] || 'user', sec: sec[i] })), pending: tokenInfo && tokenInfo.ok ? tokenInfo.result.pending_update_count : 0, active24: a24, active7: a7, popular: pop, db: !!(DB && TK) });
    }
    if (a === 'live') { // кто что слушает прямо сейчас (только те, кто сам включил показ)
      await safe([['SET', 'cc:fast', '1', 'EX', '20']]); const r = await safe([['SMEMBERS', 'live:users']]), ids = r[0] || []; if (!ids.length) return out(200, { items: [], now: Date.now() });
      const vals = (await safe([['MGET', ...ids.map(i => 'live:' + i)]]))[0] || [], items = [];
      ids.forEach((id, k) => { if (!vals[k]) return; try { const o = JSON.parse(vals[k]); items.push({ id: o.id, name: o.name, track: o.title || o.track || '', pl: !!o.pl, pos: o.pos || 0, dur: o.dur || 0, vl: o.vl == null ? null : o.vl, rm: !!o.rm, t: o.t || 0, me: String(o.id) === OWNER }); } catch (e) {} });
      return out(200, { items, now: Date.now() });
    }
    if (a === 'people') {
      const r = await safe([['ZREVRANGE', 'sx:lb', 0, 99, 'WITHSCORES']]), flat = r[0] || [], ids = flat.filter((_, i) => i % 2 === 0); if (!ids.length) return out(200, { items: [] });
      const q = await safe([['HMGET', 'sx:names', ...ids], ['HMGET', 'sx:tracks', ...ids], ['HMGET', 'sx:seen', ...ids], ['MGET', ...ids.map(i => 'live:' + i)]]), nm = q[0] || [], fv = q[1] || [], sn = q[2] || [], lv = q[3] || [];
      return out(200, { items: ids.map((id, i) => { let l = null; try { l = lv[i] ? JSON.parse(lv[i]) : null; } catch (e) {} return { name: nm[i] || 'user', sec: Number(flat[i * 2 + 1]), fav: fv[i] || '', seen: Number(sn[i]) || 0, live: l ? (l.title || l.track || '') : null, pl: !!(l && l.pl) }; }), now: Date.now() });
    }
    if (a === 'remote') { // команды плееру — только тем, кто сам включил «Удалённое управление»
      const to = String(b.to || ''), cmd = String(b.cmd || ''), ok = ['play', 'pause', 'toggle', 'next', 'prev', 'seek', 'vol', 'shuffle', 'repeat', 'smartmix', 'wave', 'playfav', 'playtitle', 'say'];
      if (!/^\d+$/.test(to) || !ok.includes(cmd)) return done(false, 'неверная команда', { error: 'bad', message: 'Неверная команда' });
      let arg = String(b.arg == null ? '' : b.arg).slice(0, 80);
      if (cmd === 'seek') { arg = Math.max(0, Math.min(36000, Number(arg) || 0)); } else if (cmd === 'vol') { arg = Math.max(0, Math.min(100, Number(arg) || 0)); } else if (cmd === 'repeat' && !['off', 'all', 'one'].includes(arg)) arg = 'all'; else if (cmd === 'wave' && !['up', 'calm', 'run', 'sleep'].includes(arg)) arg = 'up';
      const r = await safe([['GET', 'live:' + to]]); let rec = null; try { rec = r[0] ? JSON.parse(r[0]) : null; } catch (e) {}
      if (!rec) return done(false, 'пользователь не в сети: ' + to.slice(-4), { error: 'offline', message: 'Пользователь сейчас не в сети' });
      if (!rec.rm) return done(false, 'нет разрешения: ' + (rec.name || ''), { error: 'denied', message: 'Этот пользователь не разрешил удалённое управление' });
      await safe([['RPUSH', 'cmd:' + to, JSON.stringify({ cmd, arg, t: Date.now() })], ['LTRIM', 'cmd:' + to, '-20', '-1'], ['EXPIRE', 'cmd:' + to, '120']]); return done(true, `${cmd}${arg !== '' ? ' ' + arg : ''} → ${rec.name || to.slice(-4)}`, { ok: 1 });
    }
    if (a === 'logs') { const r = await safe([['LRANGE', 'cc:logs', 0, 119]]); return out(200, { items: (r[0] || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean) }); }
    if (a === 'clearlogs') { await safe([['DEL', 'cc:logs']]); return done(true, 'логи очищены', { ok: 1 }); }
    return out(400, { error: 'bad', message: 'Неизвестное действие' });
  } catch (e) { await log(a, false, Date.now() - t0, e.message, via); return out(502, { error: 'server', message: 'Ошибка сервера' }); }
};
