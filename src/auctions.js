// Real-time auction engine. Bids are serialized per auction with a row lock
// (SELECT ... FOR UPDATE) and every coin movement happens in one transaction.
import { randomUUID } from 'node:crypto';
import { q, one, tx, ledger, RARITIES } from './db.js';

const SNIPE_MS = 15000;   // anti-sniping: a bid in the last 15s pushes the end to now + 15s
const BID_GAP_MS = 400;   // per-player bid rate limit
const rooms = new Map();  // auctionId -> Set<ws>
const lastBid = new Map();

const ROOM_SQL = `SELECT a.*, i.name item_name, i.icon, i.rarity, i.category, i.value, i.description,
  u.username top_name, w.username winner_name FROM auctions a JOIN items i ON i.id=a.item_id
  LEFT JOIN users u ON u.id=a.top_bidder LEFT JOIN users w ON w.id=a.winner_id WHERE a.id=$1`;

export async function roomState(aid) {
  const a = await one(ROOM_SQL, [aid]);
  if (!a) return null;
  const bids = await q('SELECT u.username name, b.amount, b.created_at at FROM bids b JOIN users u ON u.id=b.user_id WHERE b.auction_id=$1 ORDER BY b.created_at DESC LIMIT 20', [aid]);
  const { top_bidder, winner_id, item_id, created_at, ...pub } = a;
  return { t: 'state', now: Date.now(), viewers: rooms.get(aid)?.size || 0, bids, a: pub };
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

export async function bid(aid, { id: uid, username: name }, amount) {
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
      await c.query('INSERT INTO user_inventory(id,user_id,item_id,auction_id,price,acquired_at) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), a.top_bidder, a.item_id, aid, p, Date.now()]);
      await c.query('UPDATE users SET xp=xp+$1 WHERE id=$2', [50 + (RARITIES[a.rarity]?.xp || 0), a.top_bidder]);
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
