// PostgreSQL access, schema, item catalog and auction scheduling.
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const url = process.env.DATABASE_URL;
export const pool = new pg.Pool({
  connectionString: url,
  ssl: url && !/localhost|127\.0\.0\.1|@\/|host=\//.test(url) ? { rejectUnauthorized: false } : false,
  max: 10,
});
pg.types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (ms timestamps, coin amounts)

export const q = async (text, params) => (await pool.query(text, params)).rows;
export const one = async (text, params) => (await pool.query(text, params)).rows[0];

export async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL, pass_hash TEXT NOT NULL, salt TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '🦅', xp INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'player', status TEXT NOT NULL DEFAULT 'active', last_daily TEXT, daily_streak INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(lower(email));
CREATE TABLE IF NOT EXISTS wallets(user_id TEXT PRIMARY KEY REFERENCES users(id), balance BIGINT NOT NULL DEFAULT 0 CHECK(balance>=0), reserved BIGINT NOT NULL DEFAULT 0 CHECK(reserved>=0), CHECK(reserved<=balance));
CREATE TABLE IF NOT EXISTS wallet_transactions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), type TEXT NOT NULL, amount BIGINT NOT NULL, prev_balance BIGINT NOT NULL, new_balance BIGINT NOT NULL, ref_id TEXT, idem TEXT UNIQUE, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS wt_user ON wallet_transactions(user_id, created_at);
CREATE TABLE IF NOT EXISTS refresh_tokens(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS items(id SERIAL PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL, rarity TEXT NOT NULL, value BIGINT NOT NULL, icon TEXT NOT NULL, image_url TEXT, active BOOLEAN NOT NULL DEFAULT TRUE);
CREATE TABLE IF NOT EXISTS auctions(id TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id), start_price BIGINT NOT NULL, increment BIGINT NOT NULL, starts_at BIGINT NOT NULL, ends_at BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'open', current_bid BIGINT, top_bidder TEXT REFERENCES users(id), bids_count INTEGER NOT NULL DEFAULT 0, bidders INTEGER NOT NULL DEFAULT 0, winner_id TEXT REFERENCES users(id), final_price BIGINT, featured BOOLEAN NOT NULL DEFAULT FALSE, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS auc_status ON auctions(status, ends_at);
CREATE TABLE IF NOT EXISTS bids(id TEXT PRIMARY KEY, auction_id TEXT NOT NULL REFERENCES auctions(id), user_id TEXT NOT NULL REFERENCES users(id), amount BIGINT NOT NULL, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS bids_auc ON bids(auction_id, created_at);
CREATE INDEX IF NOT EXISTS bids_user ON bids(user_id, created_at);
CREATE TABLE IF NOT EXISTS user_inventory(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), item_id INTEGER NOT NULL REFERENCES items(id), auction_id TEXT UNIQUE, price BIGINT NOT NULL DEFAULT 0, acquired_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS inv_user ON user_inventory(user_id);
CREATE TABLE IF NOT EXISTS purchases(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), platform TEXT NOT NULL, product_id TEXT NOT NULL, purchase_token TEXT UNIQUE NOT NULL, coins BIGINT NOT NULL, status TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS friends(user_id TEXT NOT NULL REFERENCES users(id), friend_id TEXT NOT NULL REFERENCES users(id), created_at BIGINT NOT NULL, PRIMARY KEY(user_id, friend_id));
CREATE TABLE IF NOT EXISTS audit_logs(id TEXT PRIMARY KEY, actor TEXT, action TEXT NOT NULL, details TEXT, created_at BIGINT NOT NULL);
`;

export const RARITIES = {
  common:    { ar: 'شائع',     min: 500,   max: 1500,   label: 'الكلاسيكي', w: 35, xp: 0 },
  uncommon:  { ar: 'غير شائع', min: 1500,  max: 4000,   label: 'المميز',    w: 25, xp: 10 },
  rare:      { ar: 'نادر',     min: 4000,  max: 10000,  label: 'الذهبي',    w: 20, xp: 25 },
  epic:      { ar: 'ملحمي',    min: 10000, max: 25000,  label: 'الملكي',    w: 12, xp: 50 },
  legendary: { ar: 'أسطوري',   min: 25000, max: 60000,  label: 'الأسطوري',  w: 6,  xp: 100 },
  mythical:  { ar: 'خرافي',    min: 60000, max: 150000, label: 'الخرافي',   w: 2,  xp: 200 },
};

export const CATEGORIES = {
  cars:       { ar: 'سيارات فاخرة', bases: [['سيارة رياضية', 1, '🏎️'], ['سيارة سباق', 1, '🏁'], ['ليموزين', 0, '🚘'], ['جيب صحراوي', 0, '🚙'], ['كوبيه مكشوفة', 1, '🚗'], ['دراجة نارية فاخرة', 1, '🏍️']] },
  gold:       { ar: 'ذهب ومجوهرات', bases: [['خاتم ألماس', 0, '💍'], ['عقد لؤلؤ', 0, '📿'], ['سوار ذهب', 0, '🪙'], ['تاج مرصع', 0, '👑'], ['قلادة زمرد', 1, '💚'], ['سبيكة ذهب', 1, '🥇']] },
  watches:    { ar: 'ساعات فاخرة', bases: [['ساعة يد سويسرية', 1, '⌚'], ['ساعة جيب', 1, '🕰️'], ['ساعة غواص', 1, '🌊'], ['ساعة كرونوغراف', 1, '⏱️'], ['ساعة هيكلية', 1, '⚙️'], ['ساعة مرصعة', 1, '✨']] },
  realestate: { ar: 'عقارات افتراضية', bases: [['قصر', 0, '🏰'], ['فيلا شاطئية', 1, '🏖️'], ['برج سكني', 0, '🏙️'], ['جزيرة خاصة', 1, '🏝️'], ['شاليه جبلي', 0, '🏔️'], ['قلعة', 1, '🏯']] },
  antiques:   { ar: 'تحف نادرة', bases: [['مزهرية خزفية', 1, '🏺'], ['سيف دمشقي', 0, '⚔️'], ['مخطوطة قديمة', 1, '📜'], ['عملة أثرية', 1, '🪙'], ['إبريق نحاسي', 0, '🫖'], ['سجادة فارسية', 1, '🧶']] },
  art:        { ar: 'فن ومقتنيات', bases: [['لوحة زيتية', 1, '🖼️'], ['تمثال برونزي', 0, '🗿'], ['لوحة خط عربي', 1, '🖋️'], ['منحوتة رخامية', 1, '🏛️'], ['فسيفساء', 1, '🎨'], ['طابع بريدي نادر', 0, '📮']] },
  treasures:  { ar: 'كنوز خاصة', bases: [['صندوق كنز', 0, '🧰'], ['ياقوتة حمراء', 1, '♦️'], ['لؤلؤة سوداء', 1, '⚫'], ['خريطة كنز', 1, '🗺️'], ['مصباح سحري', 0, '🪔'], ['حجر نيزكي', 0, '☄️']] },
};

// 18 rarity slots per category: each base item gets a low, mid and high tier variant.
const SLOTS = ['common', 'common', 'common', 'common', 'common', 'uncommon', 'uncommon', 'uncommon', 'uncommon', 'rare', 'rare', 'rare', 'rare', 'epic', 'epic', 'epic', 'legendary', 'mythical'];

export function catalog() {
  const out = [];
  for (const [cat, c] of Object.entries(CATEGORIES)) {
    c.bases.forEach(([base, fem, icon], b) => {
      for (let v = 0; v < 3; v++) {
        const rarity = SLOTS[v * 6 + b];
        const r = RARITIES[rarity];
        const name = `${base} ${r.label}${fem ? 'ة' : ''}`;
        const value = Math.round((r.min + (((b * 7 + v * 3) % 10) / 10) * (r.max - r.min)) / 50) * 50;
        out.push({ name, category: cat, rarity, value, icon, description: `${name} من فئة ${c.ar}. قطعة ${r.ar} مرغوبة لدى هواة الجمع.` });
      }
    });
  }
  return out;
}

export async function migrate() {
  await pool.query(SCHEMA);
  const { n } = await one('SELECT COUNT(*)::int n FROM items');
  if (!n) {
    await tx(async (c) => {
      for (const i of catalog()) await c.query('INSERT INTO items(name,description,category,rarity,value,icon) VALUES($1,$2,$3,$4,$5,$6)', [i.name, i.description, i.category, i.rarity, i.value, i.icon]);
    });
  }
}

export function pricing(value) {
  const r10 = (x) => Math.max(10, Math.round(x / 10) * 10);
  return { start_price: r10(value * 0.1), increment: r10(value * 0.02) };
}

function pickRarity() {
  const tot = Object.values(RARITIES).reduce((s, r) => s + r.w, 0);
  let x = Math.random() * tot;
  for (const [k, r] of Object.entries(RARITIES)) { if ((x -= r.w) < 0) return k; }
  return 'common';
}

export async function createAuction({ item_id, start_price, increment, starts_at, ends_at, featured = false }) {
  const id = randomUUID();
  await q('INSERT INTO auctions(id,item_id,start_price,increment,starts_at,ends_at,featured,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, item_id, start_price, increment, starts_at, ends_at, !!featured, Date.now()]);
  return id;
}

// Keep the lobby stocked: at least 4 live and 4 upcoming auctions.
export async function stockLobby() {
  const now = Date.now();
  const { live } = await one("SELECT COUNT(*)::int live FROM auctions WHERE status='open' AND starts_at<=$1 AND ends_at>$1", [now]);
  const { soon, last } = await one("SELECT COUNT(*) FILTER (WHERE starts_at>$1)::int soon, MAX(starts_at) last FROM auctions WHERE status='open'", [now]);
  const want = [];
  for (let i = live; i < 4; i++) want.push(now);
  let t = Math.max(now + 60000, (last || 0) + 90000);
  for (let i = soon; i < 4; i++) { want.push(t); t += 120000 + Math.floor(Math.random() * 120000); }
  for (const starts_at of want) {
    const item = await one('SELECT id,value FROM items WHERE active AND rarity=$1 ORDER BY random() LIMIT 1', [pickRarity()]);
    if (!item) continue;
    const dur = (3 + Math.floor(Math.random() * 4)) * 60000;
    await createAuction({ item_id: item.id, ...pricing(item.value), starts_at, ends_at: starts_at + dur, featured: Math.random() < 0.25 });
  }
}

// Ledger row reflecting the wallet *after* the preceding update in the same transaction.
export const ledger = (c, user_id, type, amount, deltaTotal, ref, idem) =>
  c.query('INSERT INTO wallet_transactions(id,user_id,type,amount,prev_balance,new_balance,ref_id,idem,created_at) SELECT $1,user_id,$2,$3,balance-$4,balance,$5,$6,$7 FROM wallets WHERE user_id=$8',
    [randomUUID(), type, amount, deltaTotal, ref ?? null, idem ?? null, Date.now(), user_id]);

export const levelOf = (xp) => 1 + Math.floor(Math.sqrt(xp / 50));
