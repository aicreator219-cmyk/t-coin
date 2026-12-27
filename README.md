# T COIN — Render par host karne ka tareeka

Ye T COIN app ka poora code hai. Ek hi Node.js app hai, koi extra package
install nahi karna. T Coin sirf virtual game coin hai — isme koi payment,
QR code, cash-out ya voucher system nahi hai. Game ka result har round
shuru hone par fair coin-flip se lock ho jata hai; koi bet ya admin use
badal nahi sakta.

## Render.com par free host karna (bari-bari)

1. **render.com** par jao aur free account banao (Google se login ho jayega).
2. Code ko GitHub par daalo:
   - github.com par free account banao, ek naya repository banao (jaise `t-coin`).
   - Is zip ki saari files us repository me upload karo
     (GitHub par "uploading an existing file" wala option milta hai).
3. Render par **New +** → **Web Service** par click karo.
4. Apna GitHub repository `t-coin` chuno aur connect karo.
5. Settings aise rakho:
   - **Runtime:** Node
   - **Build Command:** khaali chhodo (ya `true` likho)
   - **Start Command:** `node server.js`
   - **Instance Type / Plan:** Free
6. **Environment Variables** me ye add karo:
   - `ADMIN_PASSWORD` = apna admin password
     (jo password tumne chuna hai wahi likho; baad me yahin se badal sakte ho)
7. **Create Web Service** par click karo. 1-2 minute me site ban jayegi aur
   ek link milega, jaise `https://t-coin.onrender.com`
8. Wahi link sabko bhejo. Jo bhi link kholega wo account bana kar khelega,
   aur sab users tumhare ek hi admin panel me dikhenge.

## Admin panel kaise khulega

- Apni site ke link ke peeche `/admin` lagao,
  jaise `https://t-coin.onrender.com/admin`
- Wahan sirf **password** maangega, username nahi.
- Admin panel ka koi link user wali site par nahi dikhta, isliye aam user
  ko pata nahi chalega. Phir bhi `/admin` wala link kisi ko mat bhejna,
  aur password majboot rakho.

Admin panel se tum: saare users dekh sakte ho, kisi ko coin de / kaat
sakte ho, Add Coin request approve/reject kar sakte ho, support chat me
jawab de sakte ho, aur user suspend kar sakte ho.

## Zaroori baatein (free plan ki limit)

- **Site so jati hai:** Free plan par 15 minute koi na aaye to site band
  (sleep) ho jati hai. Phir pehli baar khulne me 30-60 second lag sakta
  hai. Uske baad normal chalegi.
- **Data permanent karne ke liye Supabase lagao** (neeche steps hain).
  Bina Supabase ke database file (`data.json`) permanent nahi hoti —
  Render restart/redeploy kare to users aur coins ka data reset ho
  sakta hai, admin panel me sab zero dikhega.
- Zyada users ek saath aaye to free plan slow ho sakta hai.


## Data permanent karo — Supabase free database (zaroori)

Render free par file reset ho jati hai, isliye data Supabase (free) me
rakho. Ek baar setup karne ke baad users, coins, sab permanent rahega —
restart/redeploy par bhi delete nahi hoga.

1. **supabase.com** par jao, free account banao (GitHub/Google se login).
2. **New project** dabao, naam `t-coin` rakho, ek database password
   banao (kahin likh lo), region paas wala chuno, **Create** dabao.
   Project banne me 1-2 minute lagega.
3. Left menu me **SQL Editor** kholo → **New query**.
4. Is zip ki file **`supabase-setup.sql`** ka poora text copy karke
   wahan paste karo → **Run** dabao. `tcoin_state` table ban jayegi.
5. Left menu me **Project Settings** (gear icon) → **API** kholo.
   Wahan do cheezein milegi:
   - **Project URL** — jaise `https://abcdefgh.supabase.co`
   - **service_role** key (Project API keys ke neeche, "secret" wali).
     Ye key kisi ko mat bhejna, sirf Render me dalni hai.
6. **Render** dashboard me apni `t-coin` service kholo →
   **Environment** → **Add Environment Variable**, do variable banao:
   - `SUPABASE_URL` = Project URL (step 5 wala)
   - `SUPABASE_KEY` = service_role key (step 5 wali)
   Phir **Save** dabao. Render khud site dobara chala dega.
7. Site khol kar admin panel (`/admin`) me dekho — upar likha aayega
   "Data storage: Supabase (permanent)". Bas, ho gaya.

Dhyaan rahe: Supabase free project kuch din bilkul band rahe to pause
ho sakta hai; supabase.com par jaakar **Restore** dabane se phir chal
padega, data delete nahi hota.

## Apne computer par test karna ho to

```
node server.js
```

Phir browser me `http://localhost:3000` kholo.
Admin ke liye `http://localhost:3000/admin`

## Files

- `server.js` — poora backend (game, wallet, chat, admin)
- `public/index.html` — user app
- `public/admin.html` — admin panel
- `package.json` — Render ko batata hai site kaise chalani hai
- `render.yaml` — Render settings (optional)
- `supabase-setup.sql` — Supabase me table banane ka SQL (upar steps dekho)
- `data.json` — local database file (sirf bina Supabase ke fallback)
