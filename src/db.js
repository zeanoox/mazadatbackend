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
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL, pass_hash TEXT NOT NULL, salt TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '🧔🏻', xp INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'player', status TEXT NOT NULL DEFAULT 'active', last_daily TEXT, daily_streak INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL);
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
-- v2: mystery lots (Bid-Master-style storage auctions)
ALTER TABLE users ADD COLUMN IF NOT EXISTS paddle INTEGER;
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS lot_type TEXT NOT NULL DEFAULT 'item';
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS est_min BIGINT;
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS est_max BIGINT;
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS total_value BIGINT;
CREATE TABLE IF NOT EXISTS auction_items(auction_id TEXT NOT NULL REFERENCES auctions(id), slot INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES items(id), condition TEXT NOT NULL, value BIGINT NOT NULL, visible BOOLEAN NOT NULL, PRIMARY KEY(auction_id, slot));
CREATE TABLE IF NOT EXISTS auction_bots(auction_id TEXT NOT NULL REFERENCES auctions(id), bot_id TEXT NOT NULL REFERENCES users(id), max_bid BIGINT NOT NULL, PRIMARY KEY(auction_id, bot_id));
ALTER TABLE user_inventory DROP CONSTRAINT IF EXISTS user_inventory_auction_id_key;
ALTER TABLE user_inventory ADD COLUMN IF NOT EXISTS condition TEXT;
ALTER TABLE user_inventory ADD COLUMN IF NOT EXISTS value BIGINT;
ALTER TABLE user_inventory ADD COLUMN IF NOT EXISTS sold_at BIGINT;
ALTER TABLE user_inventory ADD COLUMN IF NOT EXISTS sold_price BIGINT;
-- v3: rendered art. 'sprite' names a 3D render in the web client's /art folder.
-- The emoji columns are deliberately KEPT: older clients and the Android build
-- still read them, and they are the fallback if a render is ever missing.
ALTER TABLE items ADD COLUMN IF NOT EXISTS sprite TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS sprite TEXT;

-- v4: مدينتي (My City). Players buy venues and display items in them; an item
-- shown in a venue that matches its category is worth more.
-- mult and cap are COPIED onto the plot at purchase time rather than read
-- from the VENUES table at runtime, so rebalancing the shop later never
-- silently changes what a player already paid for.
CREATE TABLE IF NOT EXISTS city_plots(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  venue TEXT NOT NULL,
  mult NUMERIC NOT NULL DEFAULT 1,
  cap INTEGER NOT NULL DEFAULT 1,
  price BIGINT NOT NULL DEFAULT 0,
  bought_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS plots_user ON city_plots(user_id);
ALTER TABLE city_plots ADD COLUMN IF NOT EXISTS boost numeric NOT NULL DEFAULT 0;

  CREATE TABLE IF NOT EXISTS plot_items(
  inv_id TEXT PRIMARY KEY REFERENCES user_inventory(id) ON DELETE CASCADE,
  plot_id TEXT NOT NULL REFERENCES city_plots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  placed_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS plotitems_plot ON plot_items(plot_id);
`;

export const LOTS = {
  suitcase:  { ar: 'حقيبة سفر مفقودة', icon: '🧳', sprite: 'suitcase', slots: [3, 4], level: 1, w: 30, mix: { junk: 45, common: 40, uncommon: 12, rare: 3 } },
  garage:    { ar: 'كراج قديم',        icon: '🏚️', sprite: 'garage', slots: [4, 5], level: 1, w: 30, mix: { junk: 50, common: 35, uncommon: 12, rare: 3 } },
  container: { ar: 'حاوية شحن',        icon: '🚢', sprite: 'container', slots: [5, 6], level: 3, w: 20, mix: { junk: 35, common: 30, uncommon: 22, rare: 10, epic: 3 } },
  warehouse: { ar: 'مستودع مهجور',     icon: '🏭', sprite: 'warehouse', slots: [6, 7], level: 5, w: 13, mix: { junk: 20, common: 15, uncommon: 28, rare: 25, epic: 10, legendary: 2 } },
  villa:     { ar: 'فيلا مهجورة',      icon: '🏰', sprite: 'villa', slots: [7, 8], level: 8, w: 7,  mix: { junk: 12, uncommon: 20, rare: 30, epic: 25, legendary: 10, mythical: 3 } },
};
export const CONDITIONS = {
  damaged: { ar: 'متضررة', m: 0.6, w: 20 },
  good:    { ar: 'جيدة',   m: 1.0, w: 60 },
  mint:    { ar: 'ممتازة', m: 1.35, w: 20 },
};
// World map: each city is a stage. Win `goal` lots in a city to unlock the next one.
export const STAGES = [
  { key: 'riyadh',     ar: 'الرياض',        icon: '🏜️', sprite: 'city_riyadh', lon: 46.68, lat: 24.71, lots: ['suitcase', 'garage'],              goal: 3, x: 64, y: 58, c1: '#ffb627', c2: '#ff7a00' },
  { key: 'jeddah',     ar: 'جدة',           icon: '⛵', sprite: 'city_jeddah', lon: 39.19, lat: 21.49, lots: ['suitcase', 'garage', 'container'], goal: 3, x: 44, y: 74, c1: '#3fd3ff', c2: '#1f7ae0' },
  { key: 'kuwait',     ar: 'الكويت',        icon: '🗼', sprite: 'city_kuwait', lon: 47.98, lat: 29.38, lots: ['garage', 'container'],             goal: 4, x: 72, y: 32, c1: '#7be36b', c2: '#1d9a37' },
  { key: 'doha',       ar: 'الدوحة',        icon: '🏟️', sprite: 'city_doha', lon: 51.53, lat: 25.29, lots: ['container', 'warehouse'],          goal: 4, x: 86, y: 50, c1: '#c86bff', c2: '#7a2bd6' },
  { key: 'dubai',      ar: 'دبي',           icon: '🏙️', sprite: 'city_dubai', lon: 55.27, lat: 25.2, lots: ['container', 'warehouse'],          goal: 5, x: 88, y: 76, c1: '#35e0cf', c2: '#128f86' },
  { key: 'cairo',      ar: 'القاهرة',       icon: '🔺', sprite: 'city_cairo', lon: 31.24, lat: 30.04, lots: ['warehouse', 'villa'],              goal: 5, x: 28, y: 48, c1: '#ffd04d', c2: '#c98b16' },
  { key: 'beirut',     ar: 'بيروت',         icon: '🌲', sprite: 'city_beirut', lon: 35.5, lat: 33.89, lots: ['warehouse', 'villa'],              goal: 6, x: 40, y: 20, c1: '#ff7aa8', c2: '#d1306b' },
  { key: 'casablanca', ar: 'الدار البيضاء', icon: '🕌', sprite: 'city_casablanca', lon: -7.59, lat: 33.57, lots: ['villa'],                           goal: 8, x: 10, y: 30, c1: '#ff6b4a', c2: '#b8321a' },
  // v4: twelve more cities. APPENDED, never inserted — stage order drives the
  // unlock chain, so inserting one would re-lock cities players already own.
  { key: 'marrakesh',  ar: 'مراكش',         icon: '🕌', sprite: 'city_kasbah', lon: -7.98, lat: 31.63, lots: ['warehouse', 'villa'],              goal: 8,  x: 12, y: 30, c1: '#ff9d5c', c2: '#c2500f' },
  { key: 'nouakchott', ar: 'نواكشوط',       icon: '🌴', sprite: 'city_oasis',  lon: -15.97, lat: 18.08, lots: ['container', 'warehouse'],         goal: 9,  x: 5,  y: 62, c1: '#ffd77a', c2: '#c98b16' },
  { key: 'algiers',    ar: 'الجزائر',       icon: '🏛️', sprite: 'city_souk',   lon: 3.06,  lat: 36.75, lots: ['warehouse', 'villa'],              goal: 9,  x: 22, y: 18, c1: '#6be0a8', c2: '#13885a' },
  { key: 'tunis',      ar: 'تونس',          icon: '⚓', sprite: 'city_port',   lon: 10.17, lat: 36.81, lots: ['container', 'warehouse'],          goal: 10, x: 30, y: 17, c1: '#7ab8ff', c2: '#1f5fd0' },
  { key: 'tripoli',    ar: 'طرابلس',        icon: '🏰', sprite: 'city_kasbah', lon: 13.19, lat: 32.89, lots: ['warehouse', 'villa'],              goal: 10, x: 34, y: 27, c1: '#e9a85c', c2: '#9c4a12' },
  { key: 'khartoum',   ar: 'الخرطوم',       icon: '🌴', sprite: 'city_oasis',  lon: 32.53, lat: 15.59, lots: ['garage', 'container'],             goal: 11, x: 55, y: 70, c1: '#ffcf6b', c2: '#b07a10' },
  { key: 'sanaa',      ar: 'صنعاء',         icon: '🏛️', sprite: 'city_souk',   lon: 44.21, lat: 15.37, lots: ['suitcase', 'garage', 'container'], goal: 11, x: 66, y: 72, c1: '#c89bff', c2: '#6d2fc0' },
  { key: 'muscat',     ar: 'مسقط',          icon: '⚓', sprite: 'city_port',   lon: 58.59, lat: 23.59, lots: ['container', 'warehouse'],          goal: 12, x: 92, y: 52, c1: '#5fe0d6', c2: '#0f8f86' },
  { key: 'manama',     ar: 'المنامة',       icon: '⚓', sprite: 'city_port',   lon: 50.59, lat: 26.23, lots: ['warehouse', 'villa'],              goal: 12, x: 80, y: 46, c1: '#ff8fc0', c2: '#c01f6b' },
  { key: 'baghdad',    ar: 'بغداد',         icon: '🏛️', sprite: 'city_souk',   lon: 44.36, lat: 33.31, lots: ['warehouse', 'villa'],              goal: 13, x: 68, y: 24, c1: '#ffc24d', c2: '#a86a00' },
  { key: 'damascus',   ar: 'دمشق',          icon: '🏰', sprite: 'city_kasbah', lon: 36.29, lat: 33.51, lots: ['villa'],                           goal: 13, x: 58, y: 22, c1: '#9fe36b', c2: '#3f8a12' },
  { key: 'amman',      ar: 'عمّان',          icon: '🏛️', sprite: 'city_souk',   lon: 35.93, lat: 31.95, lots: ['villa'],                           goal: 14, x: 57, y: 26, c1: '#ff7a5c', c2: '#b8311a' },
];
export const stageOf = (key) => STAGES.find((s) => s.key === key);

// Which stages a player has unlocked, with wins and stars per city.
export async function stageProgress(uid) {
  const rows = uid ? await q('SELECT location, COUNT(*)::int n FROM auctions WHERE winner_id=$1 GROUP BY location', [uid]) : [];
  const wins = Object.fromEntries(rows.map((r) => [r.location, r.n]));
  return STAGES.map((st, i) => {
    const w = wins[st.key] || 0;
    const prev = STAGES[i - 1];
    const unlocked = i === 0 || (wins[prev.key] || 0) >= prev.goal;
    const stars = [1, Math.ceil(st.goal / 2), st.goal].filter((t) => w >= t).length;
    return { ...st, index: i + 1, wins: w, unlocked, stars, done: w >= st.goal };
  });
}
// مدينتي — venues a player can buy. `cat: null` accepts any category.
// Each repeat purchase of the same venue costs more (see priceFor).
export const VENUES = {
  land:       { ar: 'أرض فضاء',      sprite: 'villa',        cat: null,         cap: 4, price: 6000,  mult: 1.05, desc: 'أرض مفتوحة تعرض فيها أي قطعة — زيادة بسيطة في القيمة.' },
  jewelry:    { ar: 'متجر مجوهرات',  sprite: 'diamondring',  cat: 'gold',       cap: 6, price: 26000, mult: 1.35, desc: 'واجهة زجاجية تُبرز الذهب والمجوهرات.' },
  showroom:   { ar: 'معرض سيارات',   sprite: 'sportscar',    cat: 'cars',       cap: 5, price: 42000, mult: 1.40, desc: 'صالة عرض بإضاءة تُظهر السيارات الفاخرة.' },
  gallery:    { ar: 'صالة عرض فنية', sprite: 'painting',     cat: 'art',        cap: 6, price: 31000, mult: 1.35, desc: 'جدران بيضاء وإضاءة موجّهة للوحات والمنحوتات.' },
  museum:     { ar: 'متحف التحف',    sprite: 'vase',         cat: 'antiques',   cap: 6, price: 29000, mult: 1.35, desc: 'خزائن محكمة تحفظ التحف النادرة.' },
  watchvault: { ar: 'خزنة الساعات',  sprite: 'watch',        cat: 'watches',    cap: 7, price: 33000, mult: 1.38, desc: 'خزنة مناخية تحفظ الساعات الفاخرة.' },
  treasury:   { ar: 'خزنة الكنوز',   sprite: 'chest',        cat: 'treasures',  cap: 5, price: 62000, mult: 1.50, desc: 'أعلى زيادة في القيمة — للكنوز فقط.' },
  realty:     { ar: 'مكتب عقارات',   sprite: 'palace',       cat: 'realestate', cap: 5, price: 46000, mult: 1.42, desc: 'مكتب يدير محفظة عقاراتك.' },

  // Landmarks hold nothing. Each adds its own `worth` to the city total and
  // lifts every displayed item by `boost`, so a player whose shops are full
  // still has somewhere useful to spend.
  fountain:   { ar: 'نافورة',        sprite: 'lmk_fountain',   kind: 'landmark', cap: 0, price: 18000,  mult: 1, boost: 0.03, worth: 9000,   desc: 'نافورة تتوسّط ساحة المدينة.' },
  park:       { ar: 'حديقة',         sprite: 'lmk_park',       kind: 'landmark', cap: 0, price: 24000,  mult: 1, boost: 0.04, worth: 12000,  desc: 'حديقة نخيل تجمّل الحي.' },
  market:     { ar: 'سوق شعبي',      sprite: 'lmk_market',     kind: 'landmark', cap: 0, price: 38000,  mult: 1, boost: 0.06, worth: 20000,  desc: 'سوق يجذب الزوّار ويرفع قيمة ما حوله.' },
  monument:   { ar: 'نُصب تذكاري',   sprite: 'lmk_monument',   kind: 'landmark', cap: 0, price: 52000,  mult: 1, boost: 0.07, worth: 30000,  desc: 'مسلّة تُعلن مكانة مدينتك.' },
  clocktower: { ar: 'برج الساعة',    sprite: 'lmk_clocktower', kind: 'landmark', cap: 0, price: 74000,  mult: 1, boost: 0.09, worth: 44000,  desc: 'برج ساعة يُرى من كل حي.' },
  mosque:     { ar: 'مسجد',          sprite: 'lmk_mosque',     kind: 'landmark', cap: 0, price: 96000,  mult: 1, boost: 0.12, worth: 60000,  desc: 'أعلى زيادة في قيمة المدينة.' },
};

/** Landmarks lift every displayed item; venues do not. */
export const isLandmark = (venue) => VENUES[venue]?.kind === 'landmark';

/** Total boost from a list of owned venue keys, as a multiplier. */
export const boostOf = (venues) =>
  1 + venues.reduce((sum, v) => sum + (VENUES[v]?.boost || 0), 0);

/** Each extra copy of the same venue costs 70% more than the last. */
export const priceFor = (venue, owned) =>
  Math.round(VENUES[venue].price * Math.pow(1.7, Math.max(0, owned)));

export const BOTS = [
  ['أبو فهد', '👨🏻‍🦳', 23, 'char_ghutra'],
  ['أم خالد', '👩🏻‍🦰', 1, 'char_hijab'],
  ['سالم', '🧔🏽', 9, 'char_cap'],
  ['الحاج منصور', '👳🏽‍♂️', 6, 'char_suit'],
  ['ريم', '🧕🏻', 3, 'char_hijab'],
  ['جاسم', '👨🏽‍🔧', 41, 'char_ghutra'],
  ['نورة', '👩🏼‍💼', 17, 'char_hijab'],
  ['العم رشيد', '👴🏾', 52, 'char_suit'],
  ['ليلى', '👱🏻‍♀️', 88, 'char_hijab'],
  ['طارق', '🕵🏽‍♂️', 12, 'char_ghutra'],
  ['مها', '👩🏽‍🎨', 64, 'char_hijab'],
  ['حمدان', '🤠', 77, 'char_suit'],
];
const JUNK = [['كرسي خشبي قديم', '🪑', 'woodenchair'], ['راديو عتيق', '📻', 'radio'], ['صندوق كتب مستعملة', '📚', 'bookbox'],
  ['دراجة هوائية صدئة', '🚲', 'bicycle'], ['تلفاز قديم', '📺', 'oldtv'], ['هاتف أرضي', '☎️', 'landline'],
  ['آلة كاتبة', '⌨️', 'typewriter'], ['مكواة قديمة', '🧺', 'flatiron'], ['صندوق أدوات', '🧰', 'toolbox'],
  ['إطار سيارة', '🛞', 'tyre'], ['مظلة مكسورة', '☂️', 'umbrella'], ['كاميرا فيلم', '📷', 'filmcamera'],
  ['جيتار قديم', '🎸', 'guitar'], ['حقيبة جلدية', '👜', 'leatherbag'], ['ساعة حائط', '🕰️', 'wallclock']];

export const RARITIES = {
  junk:      { ar: 'خردة',     min: 50,    max: 400,    label: '',          w: 0,  xp: 0 },
  common:    { ar: 'شائع',     min: 500,   max: 1500,   label: 'الكلاسيكي', w: 35, xp: 0 },
  uncommon:  { ar: 'غير شائع', min: 1500,  max: 4000,   label: 'المميز',    w: 25, xp: 10 },
  rare:      { ar: 'نادر',     min: 4000,  max: 10000,  label: 'الذهبي',    w: 20, xp: 25 },
  epic:      { ar: 'ملحمي',    min: 10000, max: 25000,  label: 'الملكي',    w: 12, xp: 50 },
  legendary: { ar: 'أسطوري',   min: 25000, max: 60000,  label: 'الأسطوري',  w: 6,  xp: 100 },
  mythical:  { ar: 'خرافي',    min: 60000, max: 150000, label: 'الخرافي',   w: 2,  xp: 200 },
};

export const CATEGORIES = {
  cars:       { ar: 'سيارات فاخرة', bases: [['سيارة رياضية', 1, '🏎️', 'sportscar'], ['سيارة سباق', 1, '🏁', 'racecar'], ['ليموزين', 0, '🚘', 'limousine'], ['جيب صحراوي', 0, '🚙', 'suv'], ['كوبيه مكشوفة', 1, '🚗', 'convertible'], ['دراجة نارية فاخرة', 1, '🏍️', 'motorbike']] },
  gold:       { ar: 'ذهب ومجوهرات', bases: [['خاتم ألماس', 0, '💍', 'diamondring'], ['عقد لؤلؤ', 0, '📿', 'pearlnecklace'], ['سوار ذهب', 0, '🪙', 'goldbracelet'], ['تاج مرصع', 0, '👑', 'crown'], ['قلادة زمرد', 1, '💚', 'emeraldnecklace'], ['سبيكة ذهب', 1, '🥇', 'goldbar']] },
  watches:    { ar: 'ساعات فاخرة', bases: [['ساعة يد سويسرية', 1, '⌚', 'watch'], ['ساعة جيب', 1, '🕰️', 'pocketwatch'], ['ساعة غواص', 1, '🌊', 'diverwatch'], ['ساعة كرونوغراف', 1, '⏱️', 'chronograph'], ['ساعة هيكلية', 1, '⚙️', 'skeletonwatch'], ['ساعة مرصعة', 1, '✨', 'jewelwatch']] },
  realestate: { ar: 'عقارات افتراضية', bases: [['قصر', 0, '🏰', 'palace'], ['فيلا شاطئية', 1, '🏖️', 'beachvilla'], ['برج سكني', 0, '🏙️', 'tower'], ['جزيرة خاصة', 1, '🏝️', 'island'], ['شاليه جبلي', 0, '🏔️', 'chalet'], ['قلعة', 1, '🏯', 'castle']] },
  antiques:   { ar: 'تحف نادرة', bases: [['مزهرية خزفية', 1, '🏺', 'vase'], ['سيف دمشقي', 0, '⚔️', 'sword'], ['مخطوطة قديمة', 1, '📜', 'scroll'], ['عملة أثرية', 1, '🪙', 'ancientcoin'], ['إبريق نحاسي', 0, '🫖', 'copperpot'], ['سجادة فارسية', 1, '🧶', 'carpet']] },
  art:        { ar: 'فن ومقتنيات', bases: [['لوحة زيتية', 1, '🖼️', 'painting'], ['تمثال برونزي', 0, '🗿', 'bronzestatue'], ['لوحة خط عربي', 1, '🖋️', 'calligraphy'], ['منحوتة رخامية', 1, '🏛️', 'marblesculpture'], ['فسيفساء', 1, '🎨', 'mosaic'], ['طابع بريدي نادر', 0, '📮', 'stamp']] },
  misc:       { ar: 'أغراض متنوعة', icon: '📦', bases: [] },
  treasures:  { ar: 'كنوز خاصة', bases: [['صندوق كنز', 0, '🧰', 'chest'], ['ياقوتة حمراء', 1, '♦️', 'ruby'], ['لؤلؤة سوداء', 1, '⚫', 'blackpearl'], ['خريطة كنز', 1, '🗺️', 'treasuremap'], ['مصباح سحري', 0, '🪔', 'magiclamp'], ['حجر نيزكي', 0, '☄️', 'meteorite']] },
};

// 18 rarity slots per category: each base item gets a low, mid and high tier variant.
const SLOTS = ['common', 'common', 'common', 'common', 'common', 'uncommon', 'uncommon', 'uncommon', 'uncommon', 'rare', 'rare', 'rare', 'rare', 'epic', 'epic', 'epic', 'legendary', 'mythical'];

export function catalog() {
  const out = [];
  for (const [name, icon, sprite] of JUNK) out.push({ name, category: 'misc', rarity: 'junk', value: 50 + ((name.length * 37) % 8) * 50, icon, sprite, description: `${name}. قد تبدو خردة، لكن هناك من يشتريها!` });
  for (const [cat, c] of Object.entries(CATEGORIES)) {
    c.bases.forEach(([base, fem, icon, sprite], b) => {
      for (let v = 0; v < 3; v++) {
        const rarity = SLOTS[v * 6 + b];
        const r = RARITIES[rarity];
        const name = `${base} ${r.label}${fem ? 'ة' : ''}`;
        const value = Math.round((r.min + (((b * 7 + v * 3) % 10) / 10) * (r.max - r.min)) / 50) * 50;
        out.push({ name, category: cat, rarity, value, icon, sprite, description: `${name} من فئة ${c.ar}. قطعة ${r.ar} مرغوبة لدى هواة الجمع.` });
      }
    });
  }
  return out;
}

export async function migrate() {
  await pool.query(SCHEMA);
  await tx(async (c) => {
    for (const i of catalog()) {
      await c.query('INSERT INTO items(name,description,category,rarity,value,icon,sprite) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE NOT EXISTS (SELECT 1 FROM items WHERE name=$1)', [i.name, i.description, i.category, i.rarity, i.value, i.icon, i.sprite]);
      // Backfill: rows seeded before v3 have no sprite yet.
      await c.query('UPDATE items SET sprite=$2 WHERE name=$1 AND sprite IS DISTINCT FROM $2', [i.name, i.sprite]);
    }
    // Rival bidders: server-controlled characters that compete in every lot.
    for (const [k, [name, avatar, paddle, sprite]] of BOTS.entries()) {
      const id = `bot-${k + 1}`;
      await c.query("INSERT INTO users(id,username,email,pass_hash,salt,avatar,role,paddle,sprite,created_at) VALUES($1,$2,$3,'!','00',$4,'bot',$5,$6,$7) ON CONFLICT (id) DO NOTHING", [id, name, `${id}@bots.mazads.online`, avatar, paddle, sprite, Date.now()]);
      await c.query('UPDATE users SET sprite=$2 WHERE id=$1 AND sprite IS NULL', [id, sprite]);
      await c.query('INSERT INTO wallets(user_id,balance) VALUES($1,$2) ON CONFLICT (user_id) DO NOTHING', [id, 1e12]);
    }
    await c.query('UPDATE users SET paddle=100+floor(random()*900)::int WHERE paddle IS NULL');
    // v4.1: capacities were raised. Existing plots stored the old cap at
    // purchase time, so lift them — GREATEST means this only ever buffs and
    // is safe to re-run on every boot.
    for (const [vKey, vDef] of Object.entries(VENUES)) {
      await c.query('UPDATE city_plots SET cap = GREATEST(cap, $1) WHERE venue = $2', [vDef.cap, vKey]);
    }
    // Real players default to the player character; they can change it later.
    await c.query("UPDATE users SET sprite='char_player' WHERE sprite IS NULL AND role<>'bot'");
    // Retire old single-item auctions nobody has bid on.
    await c.query("UPDATE auctions SET status='cancelled' WHERE status='open' AND top_bidder IS NULL AND (lot_type='item' OR location IS NULL OR location <> ALL($1))", [STAGES.map((st) => st.key)]);
  });
}

export function pricing(value) {
  const r10 = (x) => Math.max(10, Math.round(x / 10) * 10);
  return { start_price: r10(value * 0.1), increment: r10(value * 0.02) };
}

const weighted = (obj, key = (v) => v) => {
  const ents = Object.entries(obj); const tot = ents.reduce((s, [, v]) => s + key(v), 0);
  let x = Math.random() * tot;
  for (const [k, v] of ents) { if ((x -= key(v)) < 0) return k; }
  return ents[0][0];
};
const rand = (a, b) => a + Math.random() * (b - a);
const r10 = (x) => Math.max(10, Math.round(x / 10) * 10);

export async function createAuction({ item_id, start_price, increment, starts_at, ends_at, featured = false }) {
  const id = randomUUID();
  await q('INSERT INTO auctions(id,item_id,start_price,increment,starts_at,ends_at,featured,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, item_id, start_price, increment, starts_at, ends_at, !!featured, Date.now()]);
  return id;
}

// A mystery lot: several hidden items, an estimate range, and 2-4 rival bidders with secret limits.
export async function createLot({ type, stage = 'riyadh', starts_at, ends_at, featured = false }) {
  const L = LOTS[type] || LOTS.suitcase;
  const n = L.slots[0] + Math.floor(Math.random() * (L.slots[1] - L.slots[0] + 1));
  const items = [];
  for (let i = 0; i < n; i++) {
    const it = await one('SELECT id,value FROM items WHERE active AND rarity=$1 ORDER BY random() LIMIT 1', [weighted(L.mix)]);
    if (!it) continue;
    const cond = weighted(CONDITIONS, (c) => c.w);
    items.push({ item_id: it.id, condition: cond, value: Math.round((it.value * CONDITIONS[cond].m) / 10) * 10, visible: false });
  }
  if (!items.length) return null;
  // Reveal roughly half the items (at least one) as hints.
  const order = items.map((_, i) => i).sort(() => Math.random() - 0.5);
  order.slice(0, Math.max(1, Math.round(items.length * rand(0.35, 0.6)))).forEach((i) => (items[i].visible = true));
  const total = items.reduce((s, i) => s + i.value, 0);
  const cover = [...items].sort((a, b) => b.value - a.value)[0];
  const id = randomUUID();
  await tx(async (c) => {
    await c.query(`INSERT INTO auctions(id,item_id,start_price,increment,starts_at,ends_at,featured,created_at,lot_type,location,est_min,est_max,total_value)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, cover.item_id, r10(total * 0.12), r10(total * 0.03), starts_at, ends_at, !!featured, Date.now(), type,
        stage, r10(total * rand(0.5, 0.8)), r10(total * rand(1.2, 1.6)), total]);
    for (const [slot, it] of items.entries()) {
      await c.query('INSERT INTO auction_items(auction_id,slot,item_id,condition,value,visible) VALUES($1,$2,$3,$4,$5,$6)', [id, slot, it.item_id, it.condition, it.value, it.visible]);
    }
    const bots = BOTS.map((_, k) => `bot-${k + 1}`).sort(() => Math.random() - 0.5).slice(0, 2 + Math.floor(Math.random() * 2));
    for (const b of bots) await c.query('INSERT INTO auction_bots(auction_id,bot_id,max_bid) VALUES($1,$2,$3)', [id, b, r10(total * rand(0.4, 1.0))]);
  });
  return id;
}

// Keep every city stocked: 2 live lots in the first two cities, 1 elsewhere, plus 1 upcoming each.
export async function stockLobby() {
  const now = Date.now();
  const counts = await q(`SELECT location, COUNT(*) FILTER (WHERE starts_at<=$1)::int live, COUNT(*) FILTER (WHERE starts_at>$1)::int soon, MAX(starts_at) last
    FROM auctions WHERE status='open' GROUP BY location`, [now]);
  for (const [i, st] of STAGES.entries()) {
    const c = counts.find((r) => r.location === st.key) || { live: 0, soon: 0, last: 0 };
    const make = [];
    for (let k = c.live; k < (i < 2 ? 2 : 1); k++) make.push(now + k * 15000);
    if (!c.soon) make.push(Math.max(now + 60000, (c.last || 0) + 60000) + Math.floor(Math.random() * 120000));
    for (const starts_at of make) {
      const pool = Object.fromEntries(st.lots.map((t) => [t, LOTS[t]]));
      const type = weighted(pool, (l) => l.w);
      const dur = (3 + Math.floor(Math.random() * 3)) * 60000;
      await createLot({ type, stage: st.key, starts_at, ends_at: starts_at + dur, featured: Math.random() < 0.2 });
    }
  }
}

// Ledger row reflecting the wallet *after* the preceding update in the same transaction.
export const ledger = (c, user_id, type, amount, deltaTotal, ref, idem) =>
  c.query('INSERT INTO wallet_transactions(id,user_id,type,amount,prev_balance,new_balance,ref_id,idem,created_at) SELECT $1,user_id,$2,$3,balance-$4,balance,$5,$6,$7 FROM wallets WHERE user_id=$8',
    [randomUUID(), type, amount, deltaTotal, ref ?? null, idem ?? null, Date.now(), user_id]);

export const levelOf = (xp) => 1 + Math.floor(Math.sqrt(xp / 50));
