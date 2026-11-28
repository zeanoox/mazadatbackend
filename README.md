# Mazadat Backend (مزادات)

Server-authoritative backend for the Mazadat Arabic real-time auction game.

- **Runtime:** Node.js 20+ (no framework: `node:http` + `ws`)
- **Database:** PostgreSQL (schema and item catalog are created automatically on start)
- **Real-time:** WebSockets at `/ws/:auctionId?token=<access token>`
- **Hosting:** Render web service, with Cloudflare in front for `api.mazads.online`

## How the auction engine stays safe
- All bids for an auction are serialized with a row lock (`SELECT … FOR UPDATE`) inside one transaction.
- Coins are reserved when you bid and released the moment you are outbid. `CHECK (reserved <= balance)` makes the database itself refuse a bid the player can't afford.
- Every coin movement writes a row to `wallet_transactions`. A unique `idem` key blocks duplicates (daily reward, wins, grants).
- The server owns the timer. A 1-second sweep settles finished auctions, and bids in the last 15 seconds extend the timer (anti-sniping).
- A 30-second loop keeps at least 4 live and 4 upcoming auctions in the lobby.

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
`POST /api/auth/register|login|refresh|logout` · `GET /api/me` · `POST /api/daily` · `GET /api/auctions` · `GET /api/inventory` · `GET /api/items` · `GET /api/history` · `GET /api/wallet/transactions` · `GET /api/leaderboard?by=wins|level|value` · `GET /api/users/:name` · friends · `/api/admin/*` (stats, users, grant, ban, items, auctions).

Coin purchases (`purchases` table) are reserved for Google Play Billing in the Android app; the web build does not sell coins.
