# Mazadat Backend (مزادات)

Server-authoritative backend for the Mazadat Arabic real-time auction game.

- **Runtime:** Node.js 20+ (no framework: `node:http` + `ws`)
- **Database:** PostgreSQL (schema and item catalog are created automatically on start)
- **Real-time:** WebSockets at `/ws/:auctionId?token=<access token>`
- **Hosting:** Render web service, with Cloudflare in front for `api.mazads.online`

## Game loop (mystery-lot auctions)
- **World map:** 8 cities are stages (الرياض → الدار البيضاء). Win the city's goal number of lots to unlock the next city and earn up to 3 stars.
- **Lots:** each auction is a lost suitcase, an old garage, a shipping container, an abandoned warehouse or an abandoned villa holding 3–8 hidden items. About half are shown as hints, the rest stay as boxes 📦 until the end, and an estimate range is shown. Item values are never sent to the client before the auction ends.
- **Rival bidders:** 12 server-controlled characters (`role='bot'`) bid against players, each with a secret limit per lot. They only compete while a real player is watching or has bid, and they're excluded from leaderboards and stats.
- **After winning:** the items go to the player's storage with a condition (damaged/good/mint) that changes their value. Players reveal them, then sell (`POST /api/inventory/sell`) or keep them for the collection.

## How the auction engine stays safe
- All bids for an auction are serialized with a row lock (`SELECT … FOR UPDATE`) inside one transaction.
- Coins are reserved when you bid and released the moment you are outbid. `CHECK (reserved <= balance)` makes the database itself refuse a bid the player can't afford.
- Every coin movement writes a row to `wallet_transactions`. A unique `idem` key blocks duplicates (daily reward, wins, grants).
- The server owns the timer. A 1-second sweep settles finished auctions, and bids in the last 15 seconds extend the timer (anti-sniping).
- A 30-second loop keeps at least 4 live and 4 upcoming auctions in the lobby.

## Art (v3)

Every item, user, city and lot type now carries a **`sprite`** key naming a 3D
render in the web client (`public/art/<sprite>.webp`), alongside the original
emoji `icon` / `avatar`.

The emoji columns are **kept on purpose**:

- the Android build and any older web client still read them;
- the web client falls back to the emoji if a render 404s, so a partial art
  deploy degrades to the old look instead of showing blank squares.

The migration is additive — `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` plus a
backfill that sets `sprite` on rows seeded before v3. Nothing is dropped or
rewritten, so it is safe to run against live data and safe to roll back by
deploying the previous build.

`stages` also carry real `lon`/`lat` now, so the client projects cities onto a
geographically accurate map instead of hand-tuned x/y percentages.

## Environment
| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | HMAC secret for access tokens (required in production) |
| `ADMIN_EMAILS` | Comma-separated emails that become admins when they register |
| `FRONTEND_ORIGINS` | Allowed CORS origins |
| `SIGNUP_BONUS` | Coins given at registration (default 5000) |

## Run locally
```bash
npm install
DATABASE_URL=postgresql://postgres@localhost:5432/mazadat npm run dev
```

## API summary
`POST /api/auth/register|login|refresh|logout` · `GET /api/me` · `POST /api/daily` · `GET /api/auctions` · `GET /api/inventory` · `GET /api/items` · `GET /api/history` · `GET /api/map` · `POST /api/inventory/sell` · `GET /api/wallet/transactions` · `GET /api/leaderboard?by=wins|level|value` · `GET /api/users/:name` · friends · `/api/admin/*` (stats, users, grant, ban, items, auctions).

Coin purchases (`purchases` table) are reserved for Google Play Billing in the Android app; the web build does not sell coins.
