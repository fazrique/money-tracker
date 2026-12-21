# Money tracker

Your bank already texts you for every transaction. Forward those SMS to your own Telegram bot and
this app turns them into a spending dashboard with categories, weekly budgets and alerts.
Your data stays on your computer (or your own server). No bank logins, ever.

Node 18+. No npm packages.

## What it does

- **Telegram bot** reads forwarded SMS from Maybank, CIMB, Public Bank, TnG eWallet, GrabPay, and anything else with "RM 12.34".
- **Auto categories** (Food, Fuel, Bills…). Unknown merchant → it asks once with buttons, then remembers.
- **Quick cash entry**: type `12 nasi lemak`.
- **Alerts**: large spend (default > RM 500), weekly budget 80% and over, Sunday 8 pm summary.
- **Dashboard**: month totals, by category, top merchants, spend per day, budgets, every transaction (edit category, delete), CSV export.
- **Duplicate protection**: forwarding the same SMS twice records it once.

## Run it

1. Telegram → **@BotFather** → `/newbot` → copy the token.
2. Copy `.env.example` → `.env`, paste the token.
3. `npm start` → open http://localhost:4040
4. In Telegram open your bot → **/start**. It shows your chat id. Put it in `.env` as `ALLOWED_CHAT_IDS=...` and restart, so only you can use the bot.
5. Forward a bank SMS to the bot. Done.

## Send notifications automatically from your phone (Android)

Bank apps often send an **app notification** instead of an SMS. **MacroDroid** (free) can catch both and
post them to the tracker. It must post to the **app**, not to the Telegram bot: a bot never sees messages
sent with its own token.

1. In `.env` set `INGEST_KEY=` to any long random word (e.g. `k9F3hq72Lp`). Restart the app.
2. Find where your phone can reach the app:
   - app on **Railway**: `https://your-app.up.railway.app`
   - app on your **laptop**, phone on the same Wi-Fi: `http://<laptop IP>:4040` (cmd → `ipconfig` → IPv4 Address, e.g. `192.168.0.52`).
     Windows will ask to allow Node through the firewall the first time: allow it.
3. MacroDroid → **+** → **Trigger**: Device Events → Notification → Notification Received → select your bank apps (MAE, Maybank2u, TNG eWallet…) → Any content.
4. **Action**: Connectivity → **HTTP Request**:
   - Settings tab: method **GET**, URL `https://your-app.up.railway.app/api/ingest`
   - **Query Params** tab: `key` = your INGEST_KEY · `text` = `{not_app_name}: {not_title} {not_text_formatted}`
5. Save. Test with ⋮ → Test Actions: System Log shows `200` and the Telegram bot replies "Recorded …" (or "couldn't find an amount" for the empty test, which is fine).

Also works with Tasker, Automate, or SMS Forwarder's "custom URL" action.

iPhone: no app can read other apps' notifications. Forward bank **emails** instead (Gmail filter → a Zapier/IFTTT webhook → `/api/ingest`), or type `12 nasi lemak` to the bot.

## Bot commands

| Command | What |
| --- | --- |
| `/today` `/week` `/month` | spending summary by category |
| `12 nasi lemak` or `/cash 12 nasi lemak` | add a cash spend |
| `/budget Food 150` | weekly budget for a category |
| `/budgets` | how you're doing against each budget |
| `/rule tealive Food` | teach a merchant keyword → category |
| `/last` | last 10 entries |
| `/undo` | remove the last entry |

## Files

- `parsers.js` — the SMS parsers. `npm test` runs them against sample messages. Add your bank here if yours is missing.
- `server.js` — bot (long polling), storage (`data/db.json`), alerts, web API.
- `public/index.html` — the dashboard.

## Deploy 24/7

Same as the uptime dashboard: push to GitHub, deploy on Railway, set `TELEGRAM_BOT_TOKEN` and `ALLOWED_CHAT_IDS` as variables.
`data/db.json` lives on the server disk: on Railway add a **Volume** mounted at `/app/data` so it survives redeploys.

## Ideas to extend

- Monthly budget per category, not only weekly.
- Recurring bills detection ("Netflix every 15th") and an upcoming-bills list.
- Split a transaction ("RM 120 Lotus: 80 groceries, 40 household").
- Receipt photo → OCR → amount and merchant.
- Compare months and a yearly view.
