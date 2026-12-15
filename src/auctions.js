// Real-time auction engine. Bids are serialized per auction with a row lock
// (SELECT ... FOR UPDATE) and every coin movement happens in one transaction.
import { randomUUID } from 'node:crypto';
import { q, one, tx, ledger, RARITIES, LOTS, CONDITIONS, STAGES, stageOf } from './db.js';

const SNIPE_MS = 15000;   // anti-sniping: a bid in the last 15s pushes the end to now + 15s
const BID_GAP_MS = 400;   // per-player bid rate limit
const rooms = new Map();  // auctionId -> Set<ws>
const lastBid = new Map();

const ROOM_SQL = `SELECT a.*, i.name item_name, i.icon, i.sprite, i.rarity, i.category, i.value, i.description,
  u.username top_name, u.avatar top_avatar, u.sprite top_sprite, u.paddle top_paddle, w.username winner_name, w.avatar winner_avatar, w.sprite winner_sprite FROM auctions a JOIN items i ON i.id=a.item_id
  LEFT JOIN users u ON u.id=a.top_bidder LEFT JOIN users w ON w.id=a.winner_id WHERE a.id=$1`;

export async function roomState(aid) {
  const a = await one(ROOM_SQL, [aid]);
  if (!a) return null;
  const done = a.status !== 'open';
  const [bids, items, bots, humans] = await Promise.all([
    q('SELECT u.username name, u.avatar, u.sprite, u.paddle, (u.role=\'bot\') bot, b.amount, b.created_at at FROM bids b JOIN users u ON u.id=b.user_id WHERE b.auction_id=$1 ORDER BY b.created_at DESC LIMIT 20', [aid]),
    q('SELECT ai.slot, ai.visible, ai.condition, ai.value, i.name, i.icon, i.sprite, i.rarity, i.category FROM auction_items ai JOIN items i ON i.id=ai.item_id WHERE ai.auction_id=$1 ORDER BY ai.slot', [aid]),
    q('SELECT u.username name, u.avatar, u.sprite, u.paddle FROM auction_bots ab JOIN users u ON u.id=ab.bot_id WHERE ab.auction_id=$1 ORDER BY u.paddle', [aid]),
    q("SELECT DISTINCT u.username name, u.avatar, u.sprite, u.paddle FROM bids b JOIN users u ON u.id=b.user_id WHERE b.auction_id=$1 AND u.role<>'bot'", [aid]),
  ]);
  // Hidden items stay secret until the auction ends; values are never sent before that.
  const lot = items.map((i) => (done ? { ...i, cond_ar: CONDITIONS[i.condition]?.ar } : i.visible ? { slot: i.slot, visible: true, name: i.name, icon: i.icon, sprite: i.sprite, rarity: i.rarity } : { slot: i.slot, visible: false }));
  const { top_bidder, winner_id, created_at, total_value, ...pub } = a;
  if (done) pub.total_value = total_value;
  delete pub.item_id;
  if (a.lot_type !== 'item') for (const k of ['value', 'item_name', 'icon', 'rarity', 'description', 'category']) delete pub[k]; // never leak the lot's best item
  const st = stageOf(a.location);
  pub.stage = st ? { key: st.key, ar: st.ar, icon: st.icon, index: STAGES.indexOf(st) + 1 } : null;
  return { t: 'state', now: Date.now(), viewers: rooms.get(aid)?.size || 0, bids, lot, bidders: [...bots.map((b) => ({ ...b, bot: true })), ...humans], a: pub };
}

function broadcast(aid, msg) {
  const s = JSON.stringify(msg);
  for (const ws of rooms.get(aid) || []) { try { ws.send(s); } catch {} }
}

export async function join(aid, ws, user) {
  const st = await roomState(aid);
  if (!st) { ws.close(4404, 'not found'); return; }
  if (!rooms.has(aid)) rooms.set(aid, new Set());
  rooms.get(aid).add(ws);
  st.viewers = rooms.get(aid).size;
  ws.send(JSON.stringify(st));
  broadcast(aid, { t: 'viewers', n: rooms.get(aid).size });
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'ping') return ws.send(JSON.stringify({ t: 'pong', now: Date.now() }));
    if (m.t === 'bid') {
      const r = await bid(aid, user, Math.floor(Number(m.amount))).catch((e) => { console.error('bid error', e); return { error: 'تعذر تنفيذ المزايدة' }; });
      ws.send(JSON.stringify(r.error ? { t: 'bid_err', rid: m.rid, msg: r.error } : { t: 'bid_ok', rid: m.rid }));
    }
  });
  ws.on('close', () => {
    const set = rooms.get(aid); if (!set) return;
    set.delete(ws); if (!set.size) rooms.delete(aid); else broadcast(aid, { t: 'viewers', n: set.size });
  });
}

export async function bid(aid, { id: uid, username: name, role }, amount) {
  const now = Date.now();
  if (now - (lastBid.get(uid) || 0) < BID_GAP_MS) return { error: 'مهلاً، أنت تزايد بسرعة كبيرة' };
  lastBid.set(uid, now);
  let event;
  try {
    const res = await tx(async (c) => {
      const a = (await c.query('SELECT * FROM auctions WHERE id=$1 FOR UPDATE', [aid])).rows[0];
      if (!a || a.status !== 'open' || now < a.starts_at) return { error: 'المزاد لم يبدأ بعد' };
      if (now >= a.ends_at) return { error: 'انتهى المزاد' };
      if (a.top_bidder === uid) return { error: 'أنت صاحب أعلى مزايدة حالياً' };
      const si = STAGES.findIndex((st) => st.key === a.location);
      if (role !== 'bot' && si > 0) {
        const prev = STAGES[si - 1];
        const w = (await c.query('SELECT COUNT(*)::int n FROM auctions WHERE winner_id=$1 AND location=$2', [uid, prev.key])).rows[0].n;
        if (w < prev.goal) return { error: `🔒 افتح ${STAGES[si].ar} بالفوز بـ ${prev.goal} مزادات في ${prev.ar}` };
      }
      const min = a.current_bid ? a.current_bid + a.increment : a.start_price;
      if (!Number.isFinite(amount) || amount < min) return { error: `الحد الأدنى للمزايدة ${min}` };
      if (amount > min + a.increment * 50) return { error: 'المبلغ أكبر من الحد المسموح لمزايدة واحدة' };
      const bidId = randomUUID();
      const ends = a.ends_at - now < SNIPE_MS ? now + SNIPE_MS : a.ends_at;
      await c.query('UPDATE users SET xp=xp+10 WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM bids WHERE auction_id=$2 AND user_id=$1)', [uid, aid]);
      // CHECK(reserved<=balance) aborts the whole transaction when the player can't cover the bid
      await c.query('UPDATE wallets SET reserved=reserved+$1 WHERE user_id=$2', [amount, uid]);
      await ledger(c, uid, 'bid_reserve', -amount, 0, aid, `bid:${bidId}`);
      let prev = null;
      if (a.top_bidder) {
        await c.query('UPDATE wallets SET reserved=reserved-$1 WHERE user_id=$2', [a.current_bid, a.top_bidder]);
        await ledger(c, a.top_bidder, 'bid_release', a.current_bid, 0, aid, `rel:${bidId}`);
        prev = (await c.query('SELECT username FROM users WHERE id=$1', [a.top_bidder])).rows[0]?.username;
      }
      await c.query('INSERT INTO bids(id,auction_id,user_id,amount,created_at) VALUES($1,$2,$3,$4,$5)', [bidId, aid, uid, amount, now]);
      await c.query('UPDATE auctions SET current_bid=$1, top_bidder=$2, bids_count=bids_count+1, ends_at=$3, bidders=(SELECT COUNT(DISTINCT user_id) FROM bids WHERE auction_id=$4) WHERE id=$4', [amount, uid, ends, aid]);
      event = { kind: 'bid', name, amount, outbid: prev, extended: ends !== a.ends_at };
      return { ok: true };
    });
    if (res.error) return res;
  } catch (e) {
    if (e.code === '23514') return { error: 'رصيدك المتاح غير كافٍ' };
    throw e;
  }
  broadcast(aid, { ...(await roomState(aid)), event });
  return { ok: true };
}

export async function finalize(aid) {
  const done = await tx(async (c) => {
    const a = (await c.query(`SELECT a.*, i.rarity FROM auctions a JOIN items i ON i.id=a.item_id WHERE a.id=$1 FOR UPDATE OF a`, [aid])).rows[0];
    if (!a || a.status !== 'open' || Date.now() < a.ends_at) return false;
    if (a.top_bidder) {
      const p = a.current_bid;
      await c.query('UPDATE wallets SET balance=balance-$1, reserved=reserved-$1 WHERE user_id=$2', [p, a.top_bidder]);
      await ledger(c, a.top_bidder, 'auction_win', -p, -p, aid, `win:${aid}`);
      const lot = (await c.query('SELECT ai.item_id, ai.condition, ai.value, i.rarity FROM auction_items ai JOIN items i ON i.id=ai.item_id WHERE ai.auction_id=$1 ORDER BY ai.slot', [aid])).rows;
      const won = lot.length ? lot : [{ item_id: a.item_id, condition: 'good', value: null, rarity: a.rarity }];
      for (const it of won) {
        await c.query('INSERT INTO user_inventory(id,user_id,item_id,auction_id,price,acquired_at,condition,value) VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8,(SELECT value FROM items WHERE id=$3)))',
          [randomUUID(), a.top_bidder, it.item_id, aid, Math.round(p / won.length), Date.now(), it.condition, it.value]);
      }
      const bonus = Math.max(...won.map((i) => RARITIES[i.rarity]?.xp || 0));
      await c.query('UPDATE users SET xp=xp+$1 WHERE id=$2', [50 + bonus, a.top_bidder]);
      await c.query("UPDATE auctions SET status='ended', winner_id=$1, final_price=$2 WHERE id=$3", [a.top_bidder, p, aid]);
    } else {
      await c.query("UPDATE auctions SET status='ended' WHERE id=$1", [aid]);
    }
    return true;
  });
  if (done) {
    const st = await roomState(aid);
    broadcast(aid, { ...st, event: { kind: 'ended', winner: st.a.winner_name || null, price: st.a.final_price || null } });
  }
}

export async function cancel(aid) {
  const ok = await tx(async (c) => {
    const a = (await c.query('SELECT * FROM auctions WHERE id=$1 FOR UPDATE', [aid])).rows[0];
    if (!a || a.status !== 'open') return false;
    if (a.top_bidder) {
      await c.query('UPDATE wallets SET reserved=reserved-$1 WHERE user_id=$2', [a.current_bid, a.top_bidder]);
      await ledger(c, a.top_bidder, 'bid_release', a.current_bid, 0, aid, `cancel:${aid}`);
    }
    await c.query("UPDATE auctions SET status='cancelled' WHERE id=$1", [aid]);
    return true;
  });
  if (ok) broadcast(aid, { ...(await roomState(aid)), event: { kind: 'cancelled' } });
  return { ok };
}

// Called every second: settle every auction whose timer has run out.
export async function sweep() {
  const due = await q("SELECT id FROM auctions WHERE status='open' AND ends_at<=$1 ORDER BY ends_at LIMIT 50", [Date.now()]);
  for (const { id } of due) await finalize(id).catch((e) => console.error('finalize', id, e));
}

// Rival bidders: each lot has 2-4 server-controlled characters with a secret limit.
// They only compete while a real player is watching or has bid, so lots don't sell to nobody.
export async function botTick() {
  const now = Date.now();
  const live = await q(`SELECT a.id, a.start_price, a.increment, a.current_bid, a.top_bidder, a.ends_at,
      EXISTS(SELECT 1 FROM bids b JOIN users u ON u.id=b.user_id WHERE b.auction_id=a.id AND u.role<>'bot') human
    FROM auctions a WHERE a.status='open' AND a.starts_at<=$1 AND a.ends_at>$1 AND EXISTS(SELECT 1 FROM auction_bots WHERE auction_id=a.id)`, [now]);
  for (const a of live) {
    if (!a.human && !rooms.get(a.id)?.size) continue;
    const left = a.ends_at - now;
    const chance = left < 9000 ? 0.4 : left < 30000 ? 0.22 : 0.1;
    if (Math.random() > chance) continue;
    const min = a.current_bid ? a.current_bid + a.increment : a.start_price;
    const cands = await q("SELECT u.id, u.username, u.role, ab.max_bid FROM auction_bots ab JOIN users u ON u.id=ab.bot_id WHERE ab.auction_id=$1 AND ab.max_bid>=$2 AND u.id<>$3", [a.id, min, a.top_bidder || '']);
    if (!cands.length) continue;
    const bot = cands[Math.floor(Math.random() * cands.length)];
    const jump = Math.random() < 0.25 ? a.increment * (1 + Math.floor(Math.random() * 3)) : 0;
    await bid(a.id, bot, Math.min(min + jump, bot.max_bid)).catch((e) => console.error('bot bid', e));
  }
}
