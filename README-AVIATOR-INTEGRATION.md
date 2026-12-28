# T COIN + Aviator integration

## What changed
- Added Aviator to the existing T COIN user game list.
- Aviator uses the existing authenticated `tcoin_session` cookie and the existing `user.balance`.
- Bets debit T Coins through the existing transaction ledger (`GAME_BET`).
- Cash-outs credit T Coins through the same wallet balance and transaction ledger (`GAME_WIN`).
- Crash losses are recorded as `GAME_LOSE`.
- Added Aviator on/off control to the existing Admin > Game tab.
- Added an Aviator monitor with bet totals, payouts, rounds and player count.
- Added per-user recent Aviator bet history in the Aviator page.
- Added server-side multiplayer round state shared by all logged-in users.

## Install / deploy
This project uses Node.js built-in modules only.
1. Extract this ZIP.
2. Deploy the files in the same directory structure as your existing T COIN app:
   - `server.js`
   - `index.html`
   - `admin.html`
3. Keep your existing production environment variables and persistent storage configuration.
4. Set a strong `ADMIN_PASSWORD` environment variable. Do not use the development default.
5. Restart the Node.js service.
6. Log into Admin > Game and switch **Aviator Multiplayer** ON.

## Important
- Aviator is OFF by default after migration. Admin must enable it.
- Minimum bet: 1 T Coin. Maximum bet: 10,000 T Coins.
- One bet per user per round.
- Cash Out is server-validated; browser values are never trusted.
- Crash point is generated on the server and cannot be changed by Admin.
- If Admin turns the game OFF, new bets stop; users with an already active flight bet can still Cash Out before the crash.
- T Coins remain virtual in this build. There is no cash deposit, withdrawal, or rupee conversion.

## Existing data
The app's DB normalizer adds `aviatorBets` and `gameEnabled.aviator` without removing existing users, balances, transactions, memberships, or game records. Existing games remain unchanged.

## Test checklist
- Create/log in with two test users in separate browsers.
- Enable Aviator from Admin > Game.
- Confirm both users see the same round and multiplier.
- Place a 1 T Coin bet from each user and confirm both balances reduce.
- Cash Out on one account and confirm only that account receives its payout.
- Let the other bet reach crash and confirm it is marked lost.
- Confirm Admin > Game shows Aviator stats and recent rounds.
- Confirm the wallet transaction list contains Aviator bet/win/loss entries.
