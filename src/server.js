// Mazadat backend: REST API + WebSocket gateway + auction timers.
import http from 'node:http';
import { createHmac, pbkdf2, randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { q, one, tx, migrate, stockLobby, createAuction, pricing, ledger, levelOf, RARITIES, CATEGORIES } from './db.js';
import { join, cancel, sweep } from './auctions.js';

const env = process.env;
const JWT_SECRET = env.JWT_SECRET || (env.NODE_ENV === 'production' ? null : 'dev-secret');
if (!JWT_SECRET) throw new Error('JWT_SECRET is required');
const PORT = Number(env.PORT || 8787);
const ADMIN_EMAILS = (env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const ORIGINS = (env.FRONTEND_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);
const pbkdf = promisify(pbkdf2);
const hashPassword = async (pw, salt) => (await pbkdf(pw, Buffer.from(salt, 'hex'), 100000, 32, 'sha256')).toString('hex');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

function signJwt(payload) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' + b64u(JSON.stringify(payload));
  return head + '.' + createHmac('sha256', JWT_SECRET).update(head).digest('base64url');
}
function verifyJwt(tok) {
  const [h, p, s] = String(tok || '').split('.');
  if (!s) return null;
  const want = Buffer.from(createHmac('sha256', JWT_SECRET).update(h + '.' + p).digest('base64url'));
  const got = Buffer.from(s);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const body = JSON.parse(Buffer.from(p, 'base64url').toString());
  return body.exp > Date.now() / 1000 ? body : null;
}

async function issueTokens(u) {
  const access = signJwt({ sub: u.id, name: u.username, role: u.role, exp: Math.floor(Date.now() / 1000) + 7200 });
  const refresh = randomBytes(32).toString('hex');
  await q('INSERT INTO refresh_tokens(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [sha256(refresh), u.id, Date.now() + 30 * 864e5]);
  return { access, refresh };
}

async function authUser(token, { admin = false } = {}) {
  const jwt = verifyJwt(token);
  if (!jwt) fail(401, 'يرجى تسجيل الدخول');
  const u = await one('SELECT id,username,role,status FROM users WHERE id=$1', [jwt.sub]);
  if (!u) fail(401, 'يرجى تسجيل الدخول');
  if (u.status !== 'active') fail(403, 'تم إيقاف هذا الحساب');
  if (admin && u.role !== 'admin') fail(403, 'صلاحيات غير كافية');
  return u;
}

const hits = new Map();
function throttle(key, max, windowMs) {
  const now = Date.now(); const h = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (h.length >= max) fail(429, 'محاولات كثيرة، حاول لاحقاً');
  h.push(now); hits.set(key, h);
}

const audit = (c, actor, action, details) => c.query('INSERT INTO audit_logs(id,actor,action,details,created_at) VALUES($1,$2,$3,$4,$5)', [randomUUID(), actor, action, JSON.stringify(details), Date.now()]);

const AUCTION_SELECT = `SELECT a.id,a.item_id,a.start_price,a.increment,a.starts_at,a.ends_at,a.status,a.current_bid,a.bids_count,a.bidders,a.final_price,a.featured,
  i.name item_name,i.icon,i.rarity,i.category,i.value,u.username top_name,w.username winner_name
  FROM auctions a JOIN items i ON i.id=a.item_id LEFT JOIN users u ON u.id=a.top_bidder LEFT JOIN users w ON w.id=a.winner_id`;

async function me(uid) {
  const u = await one(`SELECT u.id,u.username,u.email,u.avatar,u.xp,u.role,u.last_daily,u.daily_streak,u.created_at,w.balance,w.reserved,
    (SELECT COUNT(*)::int FROM user_inventory WHERE user_id=u.id) items, (SELECT COUNT(*)::int FROM auctions WHERE winner_id=u.id) wins,
    (SELECT COUNT(DISTINCT auction_id)::int FROM bids WHERE user_id=u.id) joined,
    (SELECT COALESCE(SUM(i.value),0)::bigint FROM user_inventory v JOIN items i ON i.id=v.item_id WHERE v.user_id=u.id) collection_value
    FROM users u JOIN wallets w ON w.user_id=u.id WHERE u.id=$1`, [uid]);
  u.level = levelOf(u.xp); u.available = u.balance - u.reserved; u.daily_available = u.last_daily !== today();
  u.next_level_xp = 50 * u.level * u.level; u.level_xp = 50 * (u.level - 1) * (u.level - 1);
  return u;
}

const PACKAGES = [
  { id: 'starter', name: 'عملات المبتدئ', coins: 5000 }, { id: 'bronze', name: 'العملات البرونزية', coins: 15000 },
  { id: 'silver', name: 'العملات الفضية', coins: 40000 }, { id: 'gold', name: 'العملات الذهبية', coins: 100000 },
  { id: 'premium', name: 'العملات المميزة', coins: 250000 },
];

async function api(req, path, url, body, ip) {
  const M = req.method;
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  let m;

  if (path === '/api/health') return { ok: true, time: Date.now() };
  if (path === '/api/meta') return { rarities: RARITIES, categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, c]) => [k, { ar: c.ar, icon: c.bases[0][2] }])), packages: PACKAGES };

  // ---- auth
  if (path === '/api/auth/register' && M === 'POST') {
    throttle('reg:' + ip, 5, 3600e3);
    const username = String(body.username || '').trim(), email = String(body.email || '').trim().toLowerCase(), pw = String(body.password || '');
    if (!/^[\p{L}\p{N}_]{3,20}$/u.test(username)) fail(400, 'اسم المستخدم يجب أن يكون 3-20 حرفاً أو رقماً');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'البريد الإلكتروني غير صالح');
    if (pw.length < 8) fail(400, 'كلمة المرور يجب ألا تقل عن 8 أحرف');
    if (await one('SELECT 1 FROM users WHERE lower(username)=lower($1) OR lower(email)=$2', [username, email])) fail(409, 'اسم المستخدم أو البريد مستخدم مسبقاً');
    const id = randomUUID(), salt = randomBytes(16).toString('hex'), role = ADMIN_EMAILS.includes(email) ? 'admin' : 'player';
    const bonus = Number(env.SIGNUP_BONUS || 5000);
    const hash = await hashPassword(pw, salt);
    try {
      await tx(async (c) => {
        await c.query('INSERT INTO users(id,username,email,pass_hash,salt,role,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, username, email, hash, salt, role, Date.now()]);
        await c.query('INSERT INTO wallets(user_id,balance) VALUES($1,$2)', [id, bonus]);
        await ledger(c, id, 'signup_bonus', bonus, bonus, null, `signup:${id}`);
      });
    } catch (e) { if (e.code === '23505') fail(409, 'اسم المستخدم أو البريد مستخدم مسبقاً'); throw e; }
    return { ...(await issueTokens({ id, username, role })), user: await me(id) };
  }
  if (path === '/api/auth/login' && M === 'POST') {
    throttle('login:' + ip, 10, 600e3);
    const login = String(body.login || '').trim();
    const u = await one('SELECT * FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1)', [login]);
    if (!u || (await hashPassword(String(body.password || ''), u.salt)) !== u.pass_hash) fail(401, 'بيانات الدخول غير صحيحة');
    if (u.status !== 'active') fail(403, 'تم إيقاف هذا الحساب');
    return { ...(await issueTokens(u)), user: await me(u.id) };
  }
  if (path === '/api/auth/refresh' && M === 'POST') {
    const h = sha256(String(body.refresh || ''));
    const row = await one('DELETE FROM refresh_tokens r USING users u WHERE r.token_hash=$1 AND u.id=r.user_id RETURNING r.user_id,r.expires_at,u.username,u.role,u.status', [h]);
    if (!row || row.expires_at < Date.now() || row.status !== 'active') fail(401, 'انتهت الجلسة');
    return issueTokens({ id: row.user_id, username: row.username, role: row.role });
  }
  if (path === '/api/auth/logout' && M === 'POST') {
    await q('DELETE FROM refresh_tokens WHERE token_hash=$1', [sha256(String(body.refresh || ''))]);
    return { ok: true };
  }

  // ---- public reads
  if (path === '/api/auctions' && M === 'GET') {
    const now = Date.now();
    const [live, upcoming, ended] = await Promise.all([
      q(`${AUCTION_SELECT} WHERE a.status='open' AND a.starts_at<=$1 ORDER BY a.featured DESC, a.ends_at LIMIT 30`, [now]),
      q(`${AUCTION_SELECT} WHERE a.status='open' AND a.starts_at>$1 ORDER BY a.starts_at LIMIT 20`, [now]),
      q(`${AUCTION_SELECT} WHERE a.status='ended' ORDER BY a.ends_at DESC LIMIT 12`),
    ]);
    return { now, live, upcoming, ended };
  }
  if ((m = path.match(/^\/api\/auctions\/([\w-]+)$/)) && M === 'GET') return (await one(`${AUCTION_SELECT} WHERE a.id=$1`, [m[1]])) || fail(404, 'المزاد غير موجود');
  if (path === '/api/leaderboard') {
    const sql = {
      wins: `SELECT u.username,u.avatar,u.xp,COUNT(a.id)::int score FROM users u JOIN auctions a ON a.winner_id=u.id GROUP BY u.id ORDER BY score DESC LIMIT 50`,
      level: `SELECT username,avatar,xp,xp score FROM users WHERE status='active' ORDER BY xp DESC LIMIT 50`,
      value: `SELECT u.username,u.avatar,u.xp,SUM(i.value)::bigint score FROM users u JOIN user_inventory v ON v.user_id=u.id JOIN items i ON i.id=v.item_id GROUP BY u.id ORDER BY score DESC LIMIT 50`,
    }[url.searchParams.get('by') || 'wins'] || fail(400, 'bad');
    return (await q(sql)).map((r) => ({ ...r, level: levelOf(r.xp) }));
  }
  if ((m = path.match(/^\/api\/users\/([^/]+)$/)) && M === 'GET') {
    const u = await one('SELECT id,username,avatar,xp,created_at FROM users WHERE lower(username)=lower($1)', [decodeURIComponent(m[1])]) || fail(404, 'اللاعب غير موجود');
    const items = await q('SELECT i.id,i.name,i.icon,i.rarity,i.category,i.value,v.price,v.acquired_at FROM user_inventory v JOIN items i ON i.id=v.item_id WHERE v.user_id=$1 ORDER BY v.acquired_at DESC', [u.id]);
    return { username: u.username, avatar: u.avatar, level: levelOf(u.xp), xp: u.xp, created_at: u.created_at, items, wins: items.filter((i) => i.price > 0).length, collection_value: items.reduce((s, i) => s + i.value, 0) };
  }
  if (path === '/api/items' && M === 'GET') return q('SELECT id,name,icon,rarity,category,value FROM items WHERE active ORDER BY category,value');

  // ---- authenticated
  const user = await authUser(token);
  if (path === '/api/me' && M === 'GET') return me(user.id);
  if (path === '/api/me' && M === 'PATCH') {
    const avatar = [...String(body.avatar || '')].slice(0, 2).join('');
    if (avatar) await q('UPDATE users SET avatar=$1 WHERE id=$2', [avatar, user.id]);
    return me(user.id);
  }
  if (path === '/api/daily' && M === 'POST') {
    const d = today(), yest = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    let amt, streak;
    try {
      await tx(async (c) => {
        const u = (await c.query('SELECT last_daily,daily_streak FROM users WHERE id=$1 FOR UPDATE', [user.id])).rows[0];
        if (u.last_daily === d) fail(409, 'لقد استلمت مكافأة اليوم بالفعل');
        streak = u.last_daily === yest ? Math.min(u.daily_streak + 1, 7) : 1;
        amt = 400 + streak * 100;
        await c.query('UPDATE users SET last_daily=$1, daily_streak=$2, xp=xp+5 WHERE id=$3', [d, streak, user.id]);
        await c.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [amt, user.id]);
        await ledger(c, user.id, 'daily_reward', amt, amt, null, `daily:${user.id}:${d}`);
      });
    } catch (e) { if (e.code === '23505') fail(409, 'لقد استلمت مكافأة اليوم بالفعل'); throw e; }
    return { amount: amt, streak, user: await me(user.id) };
  }
  if (path === '/api/inventory') return q('SELECT v.id,i.id item_id,i.name,i.icon,i.rarity,i.category,i.value,i.description,v.price,v.acquired_at FROM user_inventory v JOIN items i ON i.id=v.item_id WHERE v.user_id=$1 ORDER BY v.acquired_at DESC', [user.id]);
  if (path === '/api/wallet/transactions') return q('SELECT id,type,amount,prev_balance,new_balance,ref_id,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [user.id]);
  if (path === '/api/history') {
    return q(`SELECT a.id,i.name item_name,i.icon,i.rarity,a.status,a.ends_at,a.final_price,MAX(b.amount) my_bid,COUNT(b.id)::int my_bids,(a.winner_id IS NOT NULL AND a.winner_id=$1) won
      FROM bids b JOIN auctions a ON a.id=b.auction_id JOIN items i ON i.id=a.item_id WHERE b.user_id=$1 GROUP BY a.id,i.id ORDER BY MAX(b.created_at) DESC LIMIT 50`, [user.id]);
  }
  if (path === '/api/shop/packages') return PACKAGES.map((p) => ({ ...p, available: false, note: 'الشراء متاح قريباً عبر تطبيق أندرويد (Google Play)' }));

  if (path === '/api/friends' && M === 'GET') return (await q('SELECT u.username,u.avatar,u.xp FROM friends f JOIN users u ON u.id=f.friend_id WHERE f.user_id=$1 ORDER BY f.created_at DESC', [user.id])).map((r) => ({ ...r, level: levelOf(r.xp) }));
  if (path === '/api/friends' && M === 'POST') {
    const f = await one('SELECT id FROM users WHERE lower(username)=lower($1)', [String(body.username || '')]);
    if (!f || f.id === user.id) fail(404, 'اللاعب غير موجود');
    await q('INSERT INTO friends(user_id,friend_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [user.id, f.id, Date.now()]);
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/friends\/([^/]+)$/)) && M === 'DELETE') {
    await q('DELETE FROM friends WHERE user_id=$1 AND friend_id=(SELECT id FROM users WHERE lower(username)=lower($2))', [user.id, decodeURIComponent(m[1])]);
    return { ok: true };
  }

  // ---- admin
  if (path.startsWith('/api/admin/')) {
    const admin = await authUser(token, { admin: true });
    if (path === '/api/admin/stats') {
      const now = Date.now();
      return one(`SELECT (SELECT COUNT(*) FROM users)::int users,
        (SELECT COUNT(DISTINCT user_id) FROM bids WHERE created_at>$1)::int dau, (SELECT COUNT(DISTINCT user_id) FROM bids WHERE created_at>$2)::int mau,
        (SELECT COUNT(*) FROM auctions)::int auctions, (SELECT COUNT(*) FROM auctions WHERE status='open' AND starts_at<=$3)::int live,
        (SELECT COALESCE(SUM(balance),0) FROM wallets)::bigint circulation, (SELECT COALESCE(SUM(reserved),0) FROM wallets)::bigint reserved,
        (SELECT COUNT(*) FROM purchases)::int purchases, (SELECT COUNT(*) FROM items WHERE active)::int items, 0 revenue`, [now - 864e5, now - 30 * 864e5, now]);
    }
    if (path === '/api/admin/users') {
      const s = '%' + (url.searchParams.get('q') || '') + '%';
      return q('SELECT u.id,u.username,u.email,u.xp,u.role,u.status,u.created_at,w.balance,w.reserved FROM users u JOIN wallets w ON w.user_id=u.id WHERE u.username ILIKE $1 OR u.email ILIKE $1 ORDER BY u.created_at DESC LIMIT 50', [s]);
    }
    if (path === '/api/admin/grant' && M === 'POST') {
      const amt = Math.floor(Number(body.amount));
      if (!(amt > 0 && amt <= 1e7)) fail(400, 'مبلغ غير صالح');
      const t = await one('SELECT id FROM users WHERE lower(username)=lower($1)', [String(body.username || '')]) || fail(404, 'اللاعب غير موجود');
      await tx(async (c) => {
        await c.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [amt, t.id]);
        await ledger(c, t.id, 'admin_grant', amt, amt, admin.id, `grant:${randomUUID()}`);
        await audit(c, admin.id, 'grant', { to: t.id, amt, reason: body.reason || '' });
      });
      return { ok: true };
    }
    if (path === '/api/admin/ban' && M === 'POST') {
      const status = body.banned ? 'banned' : 'active';
      await tx(async (c) => {
        await c.query("UPDATE users SET status=$1 WHERE lower(username)=lower($2) AND role<>'admin'", [status, String(body.username || '')]);
        await audit(c, admin.id, 'ban', { username: body.username, status });
      });
      return { ok: true };
    }
    if (path === '/api/admin/items' && M === 'GET') return (await q('SELECT * FROM items ORDER BY id')).map((i) => ({ ...i, active: i.active ? 1 : 0 }));
    if (path === '/api/admin/items' && M === 'POST') {
      const { name, description = '', category, rarity, value, icon = '🎁' } = body;
      if (!name || !CATEGORIES[category] || !RARITIES[rarity] || !(value > 0)) fail(400, 'بيانات العنصر غير مكتملة');
      return one('INSERT INTO items(name,description,category,rarity,value,icon) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [name, description, category, rarity, Math.floor(value), icon]);
    }
    if ((m = path.match(/^\/api\/admin\/items\/(\d+)$/)) && M === 'PATCH') {
      const cur = await one('SELECT * FROM items WHERE id=$1', [m[1]]) || fail(404, 'غير موجود');
      const n = { ...cur, ...body };
      await q('UPDATE items SET name=$1,description=$2,rarity=$3,value=$4,icon=$5,active=$6 WHERE id=$7', [n.name, n.description, n.rarity, Math.floor(n.value), n.icon, !!n.active, cur.id]);
      return { ok: true };
    }
    if (path === '/api/admin/auctions' && M === 'POST') {
      const item = await one('SELECT id,value FROM items WHERE id=$1', [Number(body.item_id)]) || fail(404, 'العنصر غير موجود');
      const p = pricing(item.value);
      const starts_at = Date.now() + Math.max(0, Number(body.start_in_min || 0)) * 60000;
      const dur = Math.min(Math.max(Number(body.duration_min || 5), 1), 1440) * 60000;
      const id = await createAuction({ item_id: item.id, start_price: Math.floor(body.start_price) || p.start_price, increment: Math.floor(body.increment) || p.increment, starts_at, ends_at: starts_at + dur, featured: !!body.featured });
      await q('INSERT INTO audit_logs(id,actor,action,details,created_at) VALUES($1,$2,$3,$4,$5)', [randomUUID(), admin.id, 'create_auction', JSON.stringify({ id, item: item.id }), Date.now()]);
      return { id };
    }
    if ((m = path.match(/^\/api\/admin\/auctions\/([\w-]+)\/cancel$/)) && M === 'POST') {
      await q('INSERT INTO audit_logs(id,actor,action,details,created_at) VALUES($1,$2,$3,$4,$5)', [randomUUID(), admin.id, 'cancel_auction', JSON.stringify({ id: m[1] }), Date.now()]);
      return cancel(m[1]);
    }
    if (path === '/api/admin/auctions' && M === 'GET') return q(`${AUCTION_SELECT} ORDER BY a.created_at DESC LIMIT 100`);
  }
  fail(404, 'غير موجود');
}

function corsHeaders(origin) {
  const ok = !origin || ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin) || /\.onrender\.com$/.test(origin);
  return {
    'access-control-allow-origin': ok && origin ? origin : ORIGINS[0] || '*',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400', vary: 'origin',
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const headers = { ...corsHeaders(req.headers.origin), 'content-type': 'application/json; charset=utf-8' };
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }
  const send = (status, data) => { res.writeHead(status, headers); res.end(JSON.stringify(data)); };
  try {
    if (url.pathname === '/') return send(200, { name: 'Mazadat API', ok: true });
    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      let raw = ''; for await (const ch of req) { raw += ch; if (raw.length > 1e5) fail(413, 'too large'); }
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    }
    const ip = (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    send(200, await api(req, url.pathname, url, body, ip));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    send(status, { error: status === 500 ? 'خطأ في الخادم' : e.message });
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const m = url.pathname.match(/^\/ws\/([\w-]+)$/);
  try {
    if (!m) throw new Error('bad path');
    const user = await authUser(url.searchParams.get('token'));
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.isAlive = true; ws.on('pong', () => (ws.isAlive = true));
      join(m[1], ws, user).catch((e) => { console.error(e); ws.close(); });
    });
  } catch { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); }
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 30000);

let sweeping = false;
const tick = async () => { if (sweeping) return; sweeping = true; try { await sweep(); } catch (e) { console.error('sweep', e); } finally { sweeping = false; } };

await migrate();
await stockLobby().catch((e) => console.error('stock', e));
setInterval(tick, 1000);
setInterval(() => stockLobby().catch((e) => console.error('stock', e)), 30000);
server.listen(PORT, () => console.log(`Mazadat API listening on :${PORT}`));
