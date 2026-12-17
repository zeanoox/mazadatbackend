// Mazadat backend: REST API + WebSocket gateway + auction timers.
import http from 'node:http';
import { createHmac, pbkdf2, randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { q, one, tx, migrate, stockLobby, createAuction, createLot, pricing, ledger, levelOf, RARITIES, CATEGORIES, LOTS, CONDITIONS, STAGES, stageProgress, VENUES, priceFor } from './db.js';
import { join, cancel, sweep, botTick } from './auctions.js';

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
  a.lot_type,a.location,a.est_min,a.est_max,CASE WHEN a.status<>'open' THEN a.total_value END total_value,
  i.name item_name,i.icon,i.sprite,i.rarity,i.category,i.value,u.username top_name,u.avatar top_avatar,u.sprite top_sprite,w.username winner_name,w.avatar winner_avatar,w.sprite winner_sprite
  FROM auctions a JOIN items i ON i.id=a.item_id LEFT JOIN users u ON u.id=a.top_bidder LEFT JOIN users w ON w.id=a.winner_id`;

// Strip anything that would reveal a lot's hidden contents and attach the visible preview.
async function publicAuctions(rows) {
  if (!rows.length) return rows;
  const items = await q('SELECT ai.auction_id, ai.slot, ai.visible, i.icon, i.sprite, i.rarity FROM auction_items ai JOIN items i ON i.id=ai.item_id WHERE ai.auction_id = ANY($1) ORDER BY ai.slot', [rows.map((r) => r.id)]);
  return rows.map((a) => {
    const out = { ...a };
    delete out.item_id;
    if (a.lot_type !== 'item') {
      for (const k of ['value', 'item_name', 'icon', 'sprite', 'rarity', 'category']) delete out[k];
      out.preview = items.filter((i) => i.auction_id === a.id).map((i) => (i.visible || a.status !== 'open' ? { icon: i.icon, sprite: i.sprite, rarity: i.rarity } : { hidden: true }));
    }
    return out;
  });
}

async function me(uid) {
  const u = await one(`SELECT u.id,u.username,u.email,u.avatar,u.sprite,u.paddle,u.xp,u.role,u.last_daily,u.daily_streak,u.created_at,w.balance,w.reserved,
    (SELECT COUNT(*)::int FROM user_inventory WHERE user_id=u.id AND sold_at IS NULL) items, (SELECT COUNT(*)::int FROM auctions WHERE winner_id=u.id) wins,
    (SELECT COUNT(DISTINCT auction_id)::int FROM bids WHERE user_id=u.id) joined,
    (SELECT COALESCE(SUM(ROUND(COALESCE(v.value,i.value) * COALESCE(cp.mult,1))::bigint),0)::bigint FROM user_inventory v JOIN items i ON i.id=v.item_id LEFT JOIN plot_items pi ON pi.inv_id=v.id LEFT JOIN city_plots cp ON cp.id=pi.plot_id WHERE v.user_id=u.id AND v.sold_at IS NULL) collection_value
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
  if (path === '/api/meta') return { rarities: RARITIES, conditions: CONDITIONS, packages: PACKAGES,
    lots: Object.fromEntries(Object.entries(LOTS).map(([k, l]) => [k, { ar: l.ar, icon: l.icon, sprite: l.sprite, slots: l.slots }])),
    venues: VENUES,
    stages: STAGES.map(({ key, ar, icon, sprite, lon, lat, lots, goal, c1, c2 }) => ({ key, ar, icon, sprite, lon, lat, lots, goal, c1, c2 })),
    categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, c]) => [k, { ar: c.ar, icon: c.icon || c.bases[0][2], sprite: c.bases[0] && c.bases[0][3] }])) };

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
        await c.query('INSERT INTO users(id,username,email,pass_hash,salt,role,paddle,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, username, email, hash, salt, role, 100 + Math.floor(Math.random() * 900), Date.now()]);
        await c.query('INSERT INTO wallets(user_id,balance) VALUES($1,$2)', [id, bonus]);
        await ledger(c, id, 'signup_bonus', bonus, bonus, null, `signup:${id}`);
      });
    } catch (e) { if (e.code === '23505') fail(409, 'اسم المستخدم أو البريد مستخدم مسبقاً'); throw e; }
    return { ...(await issueTokens({ id, username, role })), user: await me(id) };
  }
  if (path === '/api/auth/login' && M === 'POST') {
    throttle('login:' + ip, 10, 600e3);
    const login = String(body.login || '').trim();
    const u = await one("SELECT * FROM users WHERE (lower(username)=lower($1) OR lower(email)=lower($1)) AND role<>'bot'", [login]);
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
    const stage = url.searchParams.get('stage');
    const f = stage ? 'AND a.location=$2' : '';
    const p = stage ? [now, stage] : [now];
    const [live, upcoming, ended] = await Promise.all([
      q(`${AUCTION_SELECT} WHERE a.status='open' AND a.starts_at<=$1 ${f} ORDER BY a.featured DESC, a.ends_at LIMIT 30`, p),
      q(`${AUCTION_SELECT} WHERE a.status='open' AND a.starts_at>$1 ${f} ORDER BY a.starts_at LIMIT 20`, p),
      q(`${AUCTION_SELECT} WHERE a.status='ended' AND $1::bigint>0 ${f} ORDER BY a.ends_at DESC LIMIT 8`, p),
    ]);
    return { now, live: await publicAuctions(live), upcoming: await publicAuctions(upcoming), ended: await publicAuctions(ended) };
  }
  if ((m = path.match(/^\/api\/auctions\/([\w-]+)$/)) && M === 'GET') return (await publicAuctions(await q(`${AUCTION_SELECT} WHERE a.id=$1`, [m[1]])))[0] || fail(404, 'المزاد غير موجود');
  if (path === '/api/leaderboard') {
    const sql = {
      wins: `SELECT u.username,u.avatar,u.sprite,u.xp,COUNT(a.id)::int score FROM users u JOIN auctions a ON a.winner_id=u.id WHERE u.role<>'bot' GROUP BY u.id ORDER BY score DESC LIMIT 50`,
      level: `SELECT username,avatar,sprite,xp,xp score FROM users WHERE status='active' AND role<>'bot' ORDER BY xp DESC LIMIT 50`,
      value: `SELECT u.username,u.avatar,u.sprite,u.xp,SUM(COALESCE(v.value,i.value))::bigint score FROM users u JOIN user_inventory v ON v.user_id=u.id AND v.sold_at IS NULL JOIN items i ON i.id=v.item_id WHERE u.role<>'bot' GROUP BY u.id ORDER BY score DESC LIMIT 50`,
    }[url.searchParams.get('by') || 'wins'] || fail(400, 'bad');
    return (await q(sql)).map((r) => ({ ...r, level: levelOf(r.xp) }));
  }
  if ((m = path.match(/^\/api\/users\/([^/]+)$/)) && M === 'GET') {
    const u = await one('SELECT id,username,avatar,sprite,xp,created_at FROM users WHERE lower(username)=lower($1)', [decodeURIComponent(m[1])]) || fail(404, 'اللاعب غير موجود');
    const items = await q('SELECT i.id,i.name,i.icon,i.sprite,i.rarity,i.category,COALESCE(v.value,i.value) value,v.condition,v.price,v.acquired_at FROM user_inventory v JOIN items i ON i.id=v.item_id WHERE v.user_id=$1 AND v.sold_at IS NULL ORDER BY COALESCE(v.value,i.value) DESC', [u.id]);
    const wins = (await one('SELECT COUNT(*)::int n FROM auctions WHERE winner_id=$1', [u.id])).n;
    return { username: u.username, avatar: u.avatar, sprite: u.sprite, level: levelOf(u.xp), xp: u.xp, created_at: u.created_at, items, wins, collection_value: items.reduce((s, i) => s + i.value, 0) };
  }
  if (path === '/api/items' && M === 'GET') return q('SELECT id,name,icon,sprite,rarity,category,value FROM items WHERE active ORDER BY category,value');

  // ---- authenticated
  const user = await authUser(token);
  if (path === '/api/me' && M === 'GET') return me(user.id);
  if (path === '/api/map' && M === 'GET') {
    const now = Date.now();
    const live = await q("SELECT location, COUNT(*)::int n FROM auctions WHERE status='open' AND starts_at<=$1 AND ends_at>$1 GROUP BY location", [now]);
    return (await stageProgress(user.id)).map((st) => ({ ...st, live: live.find((l) => l.location === st.key)?.n || 0 }));
  }
  if (path === '/api/me' && M === 'PATCH') {
    const avatar = [...String(body.avatar || '')].slice(0, 2).join('');
    if (avatar) await q('UPDATE users SET avatar=$1 WHERE id=$2', [avatar, user.id]);
    const CHARS = ['char_player', 'char_ghutra', 'char_hijab', 'char_cap', 'char_suit'];
    if (CHARS.includes(body.sprite)) await q('UPDATE users SET sprite=$1 WHERE id=$2', [body.sprite, user.id]);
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

  // ---------------- مدينتي ----------------
  // Every landmark the player owns lifts the value of everything on display.
  // Written once here so the city view, the inventory and a sale all agree.
  const LB = '(SELECT 1 + COALESCE(SUM(cp2.boost),0) FROM city_plots cp2 WHERE cp2.user_id = $1)';

  if (path === '/api/city' && M === 'GET') {
    const plots = await q(`SELECT cp.id, cp.venue, cp.cap, cp.mult::float mult, cp.boost::float boost, cp.price, cp.bought_at,
        COALESCE(json_agg(json_build_object('inv_id', v.id, 'name', i.name, 'sprite', i.sprite, 'icon', i.icon,
          'rarity', i.rarity, 'category', i.category,
          'base_value', COALESCE(v.value,i.value),
          'value', ROUND(COALESCE(v.value,i.value) * cp.mult * ${LB})::bigint)
          ORDER BY COALESCE(v.value,i.value) DESC) FILTER (WHERE v.id IS NOT NULL), '[]') items
      FROM city_plots cp
      LEFT JOIN plot_items pi ON pi.plot_id = cp.id
      LEFT JOIN user_inventory v ON v.id = pi.inv_id AND v.sold_at IS NULL
      LEFT JOIN items i ON i.id = v.item_id
      WHERE cp.user_id = $1
      GROUP BY cp.id ORDER BY cp.bought_at`, [user.id]);
    const owned = {};
    for (const p of plots) owned[p.venue] = (owned[p.venue] || 0) + 1;
    const shop = Object.entries(VENUES).map(([key, v]) => ({
      key, ...v, owned: owned[key] || 0, next_price: priceFor(key, owned[key] || 0),
    }));
    const capacity = plots.reduce((t, p) => t + p.cap, 0);
    const used = plots.reduce((t, p) => t + p.items.length, 0);
    const shown = plots.reduce((t, p) => t + p.items.reduce((x, i) => x + Number(i.value), 0), 0);
    const baseValue = plots.reduce((t, p) => t + p.items.reduce((x, i) => x + Number(i.base_value), 0), 0);
    // A landmark is worth something in itself, on top of what it lifts.
    const landmarkValue = plots.reduce((t, p) => t + (VENUES[p.venue]?.worth || 0), 0);
    const boost = plots.reduce((t, p) => t + Number(p.boost || 0), 0);
    return { plots, shop, capacity, used,
             cityValue: shown + landmarkValue, baseValue, landmarkValue,
             boost, bonus: shown - baseValue };
  }

  if (path === '/api/city/buy' && M === 'POST') {
    const venue = String(body.venue || '');
    const v = VENUES[venue];
    if (!v) fail(400, 'نوع غير معروف');
    return tx(async (c) => {
      const owned = (await c.query('SELECT COUNT(*)::int n FROM city_plots WHERE user_id=$1 AND venue=$2', [user.id, venue])).rows[0].n;
      const price = priceFor(venue, owned);
      const w = (await c.query('SELECT balance,reserved FROM wallets WHERE user_id=$1 FOR UPDATE', [user.id])).rows[0];
      if (Number(w.balance) - Number(w.reserved) < price) fail(400, 'رصيدك غير كافٍ');
      const id = randomUUID();
      await c.query('UPDATE wallets SET balance=balance-$1 WHERE user_id=$2', [price, user.id]);
      await ledger(c, user.id, 'city_plot', -price, -price, id, `plot:${id}`);
      await c.query('INSERT INTO city_plots(id,user_id,venue,mult,cap,price,bought_at,boost) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, user.id, venue, v.mult, v.cap, price, Date.now(), v.boost || 0]);
      return { ok: true, id, price, user: await me(user.id) };
    });
  }

  if (path === '/api/city/place' && M === 'POST') {
    const invId = String(body.inv_id || ''), plotId = String(body.plot_id || '');
    return tx(async (c) => {
      const plot = (await c.query('SELECT * FROM city_plots WHERE id=$1 AND user_id=$2 FOR UPDATE', [plotId, user.id])).rows[0];
      if (!plot) fail(404, 'المكان غير موجود');
      const it = (await c.query('SELECT v.id, i.category FROM user_inventory v JOIN items i ON i.id=v.item_id WHERE v.id=$1 AND v.user_id=$2 AND v.sold_at IS NULL', [invId, user.id])).rows[0];
      if (!it) fail(404, 'القطعة غير موجودة');
      if (VENUES[plot.venue]?.kind === 'landmark') fail(400, 'هذا معلم للمدينة ولا توضع فيه القطع');
      const want = VENUES[plot.venue]?.cat;
      if (want && want !== it.category) fail(400, 'هذه القطعة لا تناسب هذا المكان');
      const n = (await c.query('SELECT COUNT(*)::int n FROM plot_items WHERE plot_id=$1', [plotId])).rows[0].n;
      if (n >= plot.cap) fail(400, 'المكان ممتلئ — اشترِ مكاناً آخر');
      await c.query('INSERT INTO plot_items(inv_id,plot_id,user_id,placed_at) VALUES($1,$2,$3,$4) ON CONFLICT (inv_id) DO UPDATE SET plot_id=$2, placed_at=$4',
        [invId, plotId, user.id, Date.now()]);
      return { ok: true };
    });
  }

  if (path === '/api/city/remove' && M === 'POST') {
    await q('DELETE FROM plot_items WHERE inv_id=$1 AND user_id=$2', [String(body.inv_id || ''), user.id]);
    return { ok: true };
  }

  if (path === '/api/inventory' && M === 'GET') return q('SELECT v.id,i.id item_id,i.name,i.icon,i.sprite,i.rarity,i.category,COALESCE(v.value,i.value) base_value,ROUND(COALESCE(v.value,i.value) * COALESCE(cp.mult,1) * (SELECT 1 + COALESCE(SUM(cp2.boost),0) FROM city_plots cp2 WHERE cp2.user_id = $1))::bigint value,cp.venue placed_venue,cp.id plot_id,COALESCE(cp.mult,1)::float mult,v.condition,i.description,v.price,v.acquired_at,v.sold_at,v.sold_price,v.auction_id FROM user_inventory v JOIN items i ON i.id=v.item_id LEFT JOIN plot_items pi ON pi.inv_id=v.id LEFT JOIN city_plots cp ON cp.id=pi.plot_id WHERE v.user_id=$1 ORDER BY v.acquired_at DESC, COALESCE(v.value,i.value) DESC', [user.id]);
  if (path === '/api/inventory/sell' && M === 'POST') {
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))].slice(0, 100);
    if (!ids.length) fail(400, 'اختر عناصر للبيع');
    const total = await tx(async (c) => {
      const rows = (await c.query('SELECT v.id, ROUND(COALESCE(v.value,i.value) * COALESCE(cp.mult,1) * (SELECT 1 + COALESCE(SUM(cp2.boost),0) FROM city_plots cp2 WHERE cp2.user_id = $1))::bigint value FROM user_inventory v JOIN items i ON i.id=v.item_id LEFT JOIN plot_items pi ON pi.inv_id=v.id LEFT JOIN city_plots cp ON cp.id=pi.plot_id WHERE v.user_id=$1 AND v.id = ANY($2) AND v.sold_at IS NULL FOR UPDATE OF v', [user.id, ids])).rows;
      if (!rows.length) fail(409, 'تم بيع هذه العناصر مسبقاً');
      let sum = 0;
      for (const r of rows) {
        await c.query('UPDATE user_inventory SET sold_at=$1, sold_price=$2 WHERE id=$3', [Date.now(), r.value, r.id]);
        await c.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [r.value, user.id]);
        await ledger(c, user.id, 'item_sale', r.value, r.value, r.id, `sell:${r.id}`);
        sum += r.value;
      }
      await c.query('UPDATE users SET xp=xp+$1 WHERE id=$2', [Math.min(100, rows.length * 3 + Math.floor(sum / 1000)), user.id]);
      return { sold: rows.length, amount: sum };
    });
    return { ...total, user: await me(user.id) };
  }
  if (path === '/api/wallet/transactions') return q('SELECT id,type,amount,prev_balance,new_balance,ref_id,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [user.id]);
  if (path === '/api/history') {
    return q(`SELECT a.id,a.lot_type,a.location,CASE WHEN a.lot_type='item' THEN i.name END item_name,CASE WHEN a.lot_type='item' THEN i.icon END icon,CASE WHEN a.lot_type='item' THEN i.sprite END sprite,a.status,a.ends_at,a.final_price,CASE WHEN a.status<>'open' THEN a.total_value END total_value,MAX(b.amount) my_bid,COUNT(b.id)::int my_bids,(a.winner_id IS NOT NULL AND a.winner_id=$1) won
      FROM bids b JOIN auctions a ON a.id=b.auction_id JOIN items i ON i.id=a.item_id WHERE b.user_id=$1 GROUP BY a.id,i.id ORDER BY MAX(b.created_at) DESC LIMIT 50`, [user.id]);
  }
  if (path === '/api/shop/packages') return PACKAGES.map((p) => ({ ...p, available: false, note: 'الشراء متاح قريباً عبر تطبيق أندرويد (Google Play)' }));

  if (path === '/api/friends' && M === 'GET') return (await q('SELECT u.username,u.avatar,u.sprite,u.xp FROM friends f JOIN users u ON u.id=f.friend_id WHERE f.user_id=$1 ORDER BY f.created_at DESC', [user.id])).map((r) => ({ ...r, level: levelOf(r.xp) }));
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
      return one(`SELECT (SELECT COUNT(*) FROM users WHERE role<>'bot')::int users,
        (SELECT COUNT(DISTINCT user_id) FROM bids WHERE created_at>$1 AND user_id NOT LIKE 'bot-%')::int dau, (SELECT COUNT(DISTINCT user_id) FROM bids WHERE created_at>$2 AND user_id NOT LIKE 'bot-%')::int mau,
        (SELECT COUNT(*) FROM auctions)::int auctions, (SELECT COUNT(*) FROM auctions WHERE status='open' AND starts_at<=$3)::int live,
        (SELECT COALESCE(SUM(balance),0) FROM wallets WHERE user_id NOT LIKE 'bot-%')::bigint circulation, (SELECT COALESCE(SUM(reserved),0) FROM wallets WHERE user_id NOT LIKE 'bot-%')::bigint reserved,
        (SELECT COUNT(*) FROM purchases)::int purchases, (SELECT COUNT(*) FROM items WHERE active)::int items, 0 revenue`, [now - 864e5, now - 30 * 864e5, now]);
    }
    if (path === '/api/admin/users') {
      const s = '%' + (url.searchParams.get('q') || '') + '%';
      return q('SELECT u.id,u.username,u.email,u.xp,u.role,u.status,u.created_at,w.balance,w.reserved FROM users u JOIN wallets w ON w.user_id=u.id WHERE u.role<>\'bot\' AND (u.username ILIKE $1 OR u.email ILIKE $1) ORDER BY u.created_at DESC LIMIT 50', [s]);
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
      const { name, description = '', category, rarity, value, icon = '🎁', sprite = null } = body;
      if (!name || !CATEGORIES[category] || !RARITIES[rarity] || !(value > 0)) fail(400, 'بيانات العنصر غير مكتملة');
      return one('INSERT INTO items(name,description,category,rarity,value,icon,sprite) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [name, description, category, rarity, Math.floor(value), icon, sprite]);
    }
    if ((m = path.match(/^\/api\/admin\/items\/(\d+)$/)) && M === 'PATCH') {
      const cur = await one('SELECT * FROM items WHERE id=$1', [m[1]]) || fail(404, 'غير موجود');
      const n = { ...cur, ...body };
      await q('UPDATE items SET name=$1,description=$2,rarity=$3,value=$4,icon=$5,active=$6,sprite=$7 WHERE id=$8', [n.name, n.description, n.rarity, Math.floor(n.value), n.icon, !!n.active, n.sprite ?? null, cur.id]);
      return { ok: true };
    }
    if (path === '/api/admin/auctions' && M === 'POST' && body.lot_type) {
      if (!LOTS[body.lot_type]) fail(400, 'نوع المزاد غير صالح');
      const starts_at = Date.now() + Math.max(0, Number(body.start_in_min || 0)) * 60000;
      const dur = Math.min(Math.max(Number(body.duration_min || 5), 1), 1440) * 60000;
      const stage = STAGES.find((st) => st.key === body.stage) ? body.stage : 'riyadh';
      const id = await createLot({ type: body.lot_type, stage, starts_at, ends_at: starts_at + dur, featured: !!body.featured });
      await q('INSERT INTO audit_logs(id,actor,action,details,created_at) VALUES($1,$2,$3,$4,$5)', [randomUUID(), admin.id, 'create_lot', JSON.stringify({ id, type: body.lot_type }), Date.now()]);
      return { id };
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
const tick = async () => { if (sweeping) return; sweeping = true; try { await sweep(); await botTick(); } catch (e) { console.error('sweep', e); } finally { sweeping = false; } };

await migrate();
await stockLobby().catch((e) => console.error('stock', e));
setInterval(tick, 1000);
setInterval(() => stockLobby().catch((e) => console.error('stock', e)), 30000);
server.listen(PORT, () => console.log(`Mazadat API listening on :${PORT}`));
