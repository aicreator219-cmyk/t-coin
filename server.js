'use strict';
/* T COIN - virtual coins only. No payments, no cash-out, no result control. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Utkarsh1234';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ROUND_MS = 60000; // BIG/SMALL round: 1 minute
const NUMBER_ROUND_MS = 120000; // Number Guess round: 2 minutes (unchanged)
const LOCK_MS = 10000;   // bets close in last 10 seconds

/* ---------- database ----------
   Permanent storage: if SUPABASE_URL + SUPABASE_KEY are set, the whole db
   JSON lives in Supabase table tcoin_state (id=1, data jsonb) via the
   PostgREST REST API (built-in fetch, no extra packages), so Render
   restarts/redeploys do NOT delete users or coins.
   Without those env vars it falls back to the local data.json file
   (temporary on Render free plan). */
// Normalize: keep only the origin (https://xxx.supabase.co). The Supabase
// dashboard "API URL" includes /rest/v1/, which would break the paths below.
const SUPABASE_URL = (() => {
  const raw = (process.env.SUPABASE_URL || '').trim();
  if (!raw) return '';
  try { return new URL(raw).origin; } catch { return raw.replace(/\/+$/, ''); }
})();
const SUPABASE_KEY = (process.env.SUPABASE_KEY || '').trim();
const USE_SUPABASE = !!(SUPABASE_URL && SUPABASE_KEY);
let db;
let storageStatus = USE_SUPABASE ? 'supabase-connecting' : 'local-file';
let storageError = ''; // last Supabase error (HTTP status + short text, never the key)

function normalizeDb() {
  if (!db || typeof db !== 'object') {
    db = { secret: crypto.randomBytes(32).toString('hex'), nextUser: 1001,
      users: [], transactions: [], requests: [], messages: [],
      predictions: [], sessions: {}, adminSessions: {}, announcement: '', announcementPhoto: '', instagramUrl: '',
      membershipRequests: [], adminLog: [], gamePaused: false };
  }
  for (const k of ['users','transactions','requests','messages','predictions','membershipRequests','plays','numberBets','notifications','broadcasts','referSpinLog','scratchLog','helpRequests']) db[k] = db[k] || [];
  if (!db.gameEnabled || typeof db.gameEnabled !== 'object') db.gameEnabled = {};
  // GAME_NAMES (neeche) me naya game jodte hi uska on/off aur AI help
  // "Games" vishay me apne aap jud jata hai - alag se kuch nahi karna.
  for (const g of Object.keys(GAME_NAMES))
    if (typeof db.gameEnabled[g] !== 'boolean') db.gameEnabled[g] = true;
  db.towerSessions = Array.isArray(db.towerSessions) ? db.towerSessions : [];
  db.minesSessions = Array.isArray(db.minesSessions) ? db.minesSessions : [];
  db.chickenSessions = Array.isArray(db.chickenSessions) ? db.chickenSessions : [];
  db.giftCodes = Array.isArray(db.giftCodes) ? db.giftCodes : [];
  db.quizQueue = Array.isArray(db.quizQueue) ? db.quizQueue : [];
  db.quizMatches = Array.isArray(db.quizMatches) ? db.quizMatches : [];
  db.quizRecent = Array.isArray(db.quizRecent) ? db.quizRecent : [];
  db.sessions = db.sessions || {}; db.adminSessions = db.adminSessions || {};
  if (typeof db.announcement !== 'string') db.announcement = '';
  if (typeof db.announcementPhoto !== 'string') db.announcementPhoto = '';
  // Add T Coin / T Out Coin turant message (admin panel se likha jata hai)
  if (!db.requestMessages || typeof db.requestMessages !== 'object') db.requestMessages = {};
  for (const kind of ['add', 'tout']) {
    const c = db.requestMessages[kind];
    if (!c || typeof c !== 'object') db.requestMessages[kind] = { message: '', photo: '', enabled: true };
    else {
      if (typeof c.message !== 'string') c.message = '';
      if (typeof c.photo !== 'string') c.photo = '';
      if (typeof c.enabled !== 'boolean') c.enabled = true;
    }
  }
  db.instagramUrl = normalizeInstagramUrl(db.instagramUrl) || ''; // purana link bhi chalega; khali ho to ball Server Down dikhayega
  db.adminLog = db.adminLog || [];
  if (typeof db.gamePaused !== 'boolean') db.gamePaused = false;
  if (db.gamePaused) { db.gameEnabled.bigsmall = false; db.gamePaused = false; } // legacy pause -> BIG/SMALL off
  if (!db.secret) db.secret = crypto.randomBytes(32).toString('hex');
  if (!db.nextUser) db.nextUser = 1001;
  // refer codes for users created before the refer system existed
  const seenCodes = new Set();
  for (const u of db.users) {
    if (typeof u.photo !== 'string') u.photo = '';
    if (typeof u.displayName !== 'string') u.displayName = '';
    if (!Number.isFinite(u.referSpins)) u.referSpins = 0;
    if (!Number.isFinite(u.bigsmallBets))
      u.bigsmallBets = (db.predictions || []).filter(x => x.userId === u.id).length;
    if (!Number.isFinite(u.referSpinEarning)) u.referSpinEarning = 0;
    ensureWallet(u);
    if (!u.referCode || seenCodes.has(String(u.referCode).toUpperCase())) u.referCode = makeReferCode(seenCodes);
    seenCodes.add(String(u.referCode).toUpperCase());
  }
  pruneGameRecords();
  normalizeAiHelp();
}
function makeReferCode(seen) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = 'TC';
    for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(chars.length)];
  } while (seen && seen.has(code));
  return code;
}
/* Gift code: TCOIN-XXXX-XXXX, andaza na lage aisa random. Ek code sirf
   ek baar redeem hota hai. Code admin panel me history me kabhi nahi
   dikhta - generate ke samay ek baar dikhta hai, bas. */
function makeGiftCode(seen) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    const part = () => { let s = ''; for (let i = 0; i < 4; i++) s += chars[crypto.randomInt(chars.length)]; return s; };
    code = 'TCOIN-' + part() + '-' + part();
  } while (seen && seen.has(code));
  return code;
}
function loadLocalDb() {
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { db = null; }
  normalizeDb();
}
function supabaseHeaders(extra) {
  // New sb_secret_/sb_publishable_ keys must go ONLY in the apikey header;
  // sending them as Authorization: Bearer makes PostgREST reject the call.
  // Old JWT keys (eyJ...) still need the Bearer header.
  const h = { apikey: SUPABASE_KEY };
  if (SUPABASE_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SUPABASE_KEY;
  return Object.assign(h, extra || {});
}
async function supabaseLoad() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/tcoin_state?id=eq.1&select=data',
    { headers: supabaseHeaders() });
  if (!r.ok) throw new Error('Supabase load failed: HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const rows = await r.json();
  return rows && rows[0] && rows[0].data ? rows[0].data : null;
}
let supaSaving = false, supaDirty = false, supaTimer = null;
async function supabaseSaveNow() {
  if (!USE_SUPABASE) return;
  if (supaSaving) { supaDirty = true; return; }
  supaSaving = true; supaDirty = false;
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/tcoin_state?on_conflict=id', {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ id: 1, data: db })
    });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
    storageStatus = 'supabase'; storageError = '';
  } catch (e) {
    storageStatus = 'supabase-error'; storageError = String(e.message || e).slice(0, 250);
    supaDirty = true; // retry on next change / periodic retry
    console.error('Supabase save failed:', e.message);
  } finally {
    supaSaving = false;
    if (supaDirty) { clearTimeout(supaTimer); supaTimer = setTimeout(supabaseSaveNow, 3000); }
  }
}
let saveTimer = null;
function saveDb() {
  if (saveTimer) return; // already scheduled; it saves the latest db when it fires
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) { console.error('save failed', e); }
    if (USE_SUPABASE) { supaDirty = true; supabaseSaveNow(); }
  }, 50);
}
async function initDb() {
  loadLocalDb();
  cleanupExpiredPhotos();
  if (!USE_SUPABASE) { console.log('Storage: local data.json file (set SUPABASE_URL + SUPABASE_KEY for permanent data)'); return; }
  try {
    const remote = await supabaseLoad();
    if (remote && Array.isArray(remote.users)) {
      db = remote; normalizeDb(); cleanupExpiredPhotos();
      console.log('Storage: Supabase loaded (' + db.users.length + ' users)');
    } else {
      console.log('Storage: Supabase empty, uploading current data');
    }
    storageStatus = 'supabase'; storageError = '';
    supaDirty = true; await supabaseSaveNow();
  } catch (e) {
    storageStatus = 'supabase-error'; storageError = String(e.message || e).slice(0, 250);
    console.error('Supabase load failed, using local file for now:', e.message);
    console.error('Check SUPABASE_URL / SUPABASE_KEY and that table tcoin_state exists (see supabase-setup.sql).');
  }
}

/* ---------- helpers ---------- */
const now = () => Date.now();
const uid = p => p + crypto.randomBytes(6).toString('hex').toUpperCase();
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function checkPassword(pw, stored) {
  try {
    const [salt, hash] = stored.split(':');
    const test = crypto.scryptSync(pw, salt, 64);
    return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
  } catch (e) { return false; }
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function normalizeContact(raw) {
  const v = String(raw || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return { type: 'email', value: v.toLowerCase() };
  let d = v.replace(/[\s\-()]/g, '');
  if (d.startsWith('+91')) d = d.slice(3);
  else if (/^91\d{10}$/.test(d)) d = d.slice(2);
  else if (/^0\d{10}$/.test(d)) d = d.slice(1);
  if (/^[6-9]\d{9}$/.test(d)) return { type: 'phone', value: d };
  return null;
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(c => {
    const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}
function sendJson(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2600000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function currentUser(req) {
  const t = parseCookies(req).tcoin_session;
  if (!t || !db.sessions[t]) return null;
  return db.users.find(u => u.id === db.sessions[t]) || null;
}
function isAdmin(req) {
  const t = parseCookies(req).tcoin_admin;
  return !!(t && db.adminSessions[t]);
}
/* ---------- two wallets ----------
   balance = total (kept for old code/data). simpleBalance: admin add /
   gift / refer / bonus / scratch. toutBalance (T Out Coin Wallet): game
   winnings + membership coins. Old users: whole balance -> Simple. */
function ensureWallet(u) {
  if (!u || typeof u !== 'object') return u;
  if (!Number.isFinite(u.balance)) u.balance = 0;
  const hasSimple = Number.isFinite(u.simpleBalance);
  const hasTout = Number.isFinite(u.toutBalance);
  if (hasSimple && hasTout) {
    u.simpleBalance = Math.max(0, Math.floor(u.simpleBalance));
    u.toutBalance = Math.max(0, Math.floor(u.toutBalance));
    u.balance = u.simpleBalance + u.toutBalance;
  } else if (hasTout) {
    u.toutBalance = Math.max(0, Math.min(Math.floor(u.toutBalance), u.balance));
    u.simpleBalance = u.balance - u.toutBalance;
  } else if (hasSimple) {
    u.simpleBalance = Math.max(0, Math.min(Math.floor(u.simpleBalance), u.balance));
    u.toutBalance = u.balance - u.simpleBalance;
  } else {
    u.simpleBalance = Math.max(0, u.balance);
    u.toutBalance = 0;
    u.balance = u.simpleBalance;
  }
  return u;
}
function walletInfo(u) {
  ensureWallet(u);
  return { simple: u.simpleBalance, tout: u.toutBalance, total: u.balance,
    simpleBalance: u.simpleBalance, toutBalance: u.toutBalance, balance: u.balance };
}
function walletLabel(w) {
  return w === 'tout' ? 'T Out Coin Wallet' : w === 'split' ? 'Simple + T Out Coin Wallet' : 'Simple Wallet';
}
function addTx(user, amount, type, description, wallet) {
  ensureWallet(user);
  const w = wallet && typeof wallet === 'object' ? wallet : { wallet: wallet || 'simple' };
  const tx = { id: uid('TX'), userId: user.id, amount, type, description,
    status: 'COMPLETED', at: now(), balanceAfter: user.balance,
    wallet: w.wallet || 'simple', walletLabel: walletLabel(w.wallet || 'simple'),
    simpleAmount: w.simpleAmount || 0, toutAmount: w.toutAmount || 0,
    simpleAfter: user.simpleBalance, toutAfter: user.toutBalance };
  db.transactions.unshift(tx);
  return tx;
}
/* Game stake: Simple Wallet first, then T Out Coin Wallet. */
function debitGame(user, amount, type, description) {
  ensureWallet(user);
  const fromSimple = Math.min(user.simpleBalance, amount);
  const fromTout = amount - fromSimple;
  user.simpleBalance -= fromSimple;
  user.toutBalance -= fromTout;
  user.balance = user.simpleBalance + user.toutBalance;
  const wallet = fromSimple && fromTout ? 'split' : fromTout ? 'tout' : 'simple';
  return addTx(user, -amount, type, description,
    { wallet, simpleAmount: -fromSimple, toutAmount: -fromTout });
}
function notify(userId, title, text, type) {
  if (!userId) return;
  db.notifications = db.notifications || [];
  db.notifications.unshift({ id: uid('NT'), userId, title: String(title || 'T COIN').slice(0, 80),
    text: String(text || '').slice(0, 300), type: type || 'info', read: false, at: now() });
  if (db.notifications.length > 5000) db.notifications = db.notifications.slice(0, 5000);
}
/* Bell notifications only for: Add Coin (admin credit / request approved),
   membership daily claim, and admin bonus to all. Game wins/losses, streak
   and play bonuses, welcome and scratch coins stay in history + the on-screen
   wallet popup only - no bell notification. Refer/membership/admin/broadcast
   events send their own notify() calls. */
const BELL_CREDIT_TYPES = { ADMIN_CREDIT: 1, ADD_COIN_REQUEST: 1, MEMBERSHIP_CLAIM: 1, ALL_BONUS: 1, GIFT_CODE: 1 };
const TOUT_CREDIT_TYPES = { GAME_WIN: 1, GAME_DRAW: 1, MEMBERSHIP_CLAIM: 1, LEGEND_BONUS: 1, STREAK_BONUS: 1 };
function credit(user, amount, type, description, silent) {
  ensureWallet(user);
  let wallet, simpleAmount = 0, toutAmount = 0;
  if (amount < 0) { // admin deduct: Simple first, then T Out Coin
    const cut = -amount;
    const fromSimple = Math.min(user.simpleBalance, cut);
    const fromTout = cut - fromSimple;
    user.simpleBalance -= fromSimple;
    user.toutBalance -= fromTout;
    simpleAmount = -fromSimple; toutAmount = -fromTout;
    wallet = fromSimple && fromTout ? 'split' : fromTout ? 'tout' : 'simple';
  } else if (TOUT_CREDIT_TYPES[type]) {
    user.toutBalance += amount; toutAmount = amount; wallet = 'tout';
  } else {
    user.simpleBalance += amount; simpleAmount = amount; wallet = 'simple';
  }
  user.balance = user.simpleBalance + user.toutBalance;
  const tx = addTx(user, amount, type, description, { wallet, simpleAmount, toutAmount });
  if (amount > 0 && !silent && BELL_CREDIT_TYPES[type]) notify(user.id, 'T Coins Added',
    '+' + amount + ' T Coins - ' + description, 'coins');
  return tx;
}
function logAdmin(action, detail) {
  db.adminLog.unshift({ id: uid('LOG'), action, detail: String(detail || '').slice(0, 300), at: now() });
  if (db.adminLog.length > 500) db.adminLog = db.adminLog.slice(0, 500);
}
function csvCell(v) {
  const t = String(v === undefined || v === null ? '' : v);
  return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}
function sendCsv(res, filename, rows) {
  const body = rows.map(r => r.map(csvCell).join(',')).join('\n');
  res.writeHead(200, { 'Content-Type': 'text/csv',
    'Content-Disposition': 'attachment; filename="' + filename + '"' });
  res.end(body);
}

/* ---------- Instagram ball link (admin set karta hai, user ball par click karta hai) ---------- */
// Koi bhi https link chalega (Instagram ho ya koi aur channel/page).
// Khali = '' (ball hamesha dikhega, click par Server Down), galat/dangerous = null.
function normalizeInstagramUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 500 || /\s/.test(s)) return null;
  let candidate = s;
  if (!/^https?:\/\//i.test(candidate)) candidate = 'https://' + candidate;
  let u;
  try { u = new URL(candidate); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!u.hostname || !u.hostname.includes('.')) return null;
  if (u.username || u.password) return null;
  return u.href;
}

/* ---------- photos (announcement + chat) ---------- */
const CHAT_PHOTO_MAX = 1024 * 1024;        // 1 MB per chat photo
const ANNOUNCE_PHOTO_MAX = 500 * 1024;     // announcement photo limit
const PROFILE_PHOTO_MAX = 200 * 1024;      // profile photo limit
const BROADCAST_PHOTO_MAX = 500 * 1024;    // broadcast photo limit
const PHOTO_TTL_MS = 48 * 60 * 60 * 1000;  // chat photos live 2 days only
function validatePhoto(dataUrl, maxBytes) {
  const m = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return 'Photo must be a PNG, JPG, WEBP or GIF image.';
  if (Math.floor(m[2].replace(/\s/g, '').length * 3 / 4) > maxBytes)
    return 'Photo is too big. Please choose a smaller photo.';
  return '';
}
// Chat photos are deleted after 2 days: data removed from state, text stays.
function cleanupExpiredPhotos() {
  if (!db || !Array.isArray(db.messages)) return false;
  const cutoff = now() - PHOTO_TTL_MS;
  let changed = false;
  for (const m of db.messages) {
    if (m.photo && m.from !== 'ai' && !m.autoRequest && (m.at || 0) < cutoff) { delete m.photo; m.photoExpired = true; changed = true; }
  }
  if (changed) saveDb();
  return changed;
}

/* ---------- Add T Coin / T Out Coin turant message ----------
   User request kare to request admin ke paas jati hai, aur saath hi admin ka
   likha message (+ photo ho to photo) turant user ki chat me chala jata hai.
   Message khaali ho ya band (enabled false) ho to kuch nahi jata. */
function pushRequestAutoMessage(userId, kind) {
  const c = db.requestMessages && db.requestMessages[kind];
  if (!c || c.enabled === false) return false;
  const text = String(c.message || '').trim();
  if (!text) return false; // message khaali = kuch nahi jayega
  const msg = { id: uid('M'), userId, from: 'admin', text, at: now(), autoRequest: kind };
  if (c.photo) msg.photo = c.photo;
  db.messages.push(msg);
  return true;
}

/* ---------- AI Help Dost ----------
   Vishay (category) -> sawal -> jawab.
   Saare game ke sawal-jawab ek hi "Games" vishay ke andar hain (30 Dec).
   NAYA GAME ADD KARNA HO TO: GAME_NAMES me game ka naam jodo aur chaaho to
   neeche aiSeedGameHelp() me uske khaas sawal-jawab likho. Na likho to aam
   sawal-jawab (kaise kheloon / jeet kitni) apne aap ban kar "Games" vishay
   me jud jayenge - admin ko alag se kuch nahi banana padega.
   Baaki vishay admin khud panel se banata hai.
   AI sirf game khelna batata hai. Coin/membership/paise ka sawal aur jo
   sawal samajh na aaye, wo admin support chat me jata hai (needsAdmin). */
const AI_PHOTO_MAX = 600 * 1024; // admin ke jawab ki photo, hamesha ke liye save hoti hai
function aiQ(q, a, qHi, aHi) {
  return { id: uid('AQ'), q, a, qHi: qHi || '', aHi: aHi || '', photo: '', enabled: true };
}
/* Har game ke khaas sawal-jawab. Naya game jodo to yahan uski entry jod do;
   entry na ho to aiGenericGameHelp() ke aam sawal apne aap jud jayenge. */
function aiSeedGameHelp() {
  const C = (game, name, nameHi, qs) => ({ game, name, nameHi,
    questions: qs.map(x => Object.assign(x, { game, auto: true })) });
  return [
    C('bigsmall', 'BIG & SMALL', 'BIG और SMALL', [
      aiQ('How do I play BIG & SMALL?',
        'Every 1 minute a new round starts. Choose BIG or SMALL, write your coins and tap Place Bet. Bets close in the last 10 seconds. When the timer ends, the result comes.',
        'BIG और SMALL कैसे खेलूं?',
        'हर 1 मिनट में नया राउंड शुरू होता है। BIG या SMALL चुनें, कॉइन लिखें और Place Bet दबाएं। आखिरी 10 सेकंड में बेट बंद हो जाती है। टाइमर ख़त्म होते ही रिज़ल्ट आ जाता है।'),
      aiQ('How much do I win in BIG & SMALL?',
        'If your side wins, you get 2x coins. Example: bet 10 coins, win 20 coins total. If your side loses, the bet coins are gone.',
        'BIG और SMALL में जीतने पर कितना मिलता है?',
        'आपकी तरफ जीती तो 2x कॉइन मिलते हैं। जैसे 10 कॉइन लगाए तो कुल 20 कॉइन मिलेंगे। तरफ हारी तो लगाए कॉइन चले जाएंगे।'),
      aiQ('Is the BIG & SMALL result fair?',
        'Yes. The result is locked before the round starts and no bet can change it. It is a fair 50/50 game.',
        'क्या BIG और SMALL का रिज़ल्ट फेयर है?',
        'हां। रिज़ल्ट राउंड शुरू होने से पहले लॉक हो जाता है और कोई बेट उसे बदल नहीं सकती। यह फेयर 50/50 गेम है।')
    ]),
    C('coinflip', 'Coin Flip', 'कॉइन फ्लिप', [
      aiQ('How do I play Coin Flip?',
        'Choose HEAD or TAIL, write your coins and tap FLIP. The coin flips and the result comes at once.',
        'कॉइन फ्लिप कैसे खेलूं?',
        'HEAD या TAIL चुनें, कॉइन लिखें और FLIP दबाएं। कॉइन उछलेगा और रिज़ल्ट तुरंत आ जाएगा।'),
      aiQ('How much do I win in Coin Flip?',
        'Correct side wins 2x coins. Example: 10 coins on HEAD, HEAD comes, you get 20 coins total.',
        'कॉइन फ्लिप में जीतने पर कितना मिलता है?',
        'सही तरफ पर 2x कॉइन मिलते हैं। जैसे HEAD पर 10 कॉइन, HEAD आया तो कुल 20 कॉइन मिलेंगे।'),
      aiQ('What are the chances in Coin Flip?',
        'It is a fair 50/50 game - HEAD and TAIL have equal chance every time.',
        'कॉइन फ्लिप में जीत का चांस कितना है?',
        'यह फेयर 50/50 गेम है - हर बार HEAD और TAIL का बराबर चांस होता है।')
    ]),
    C('dice', 'Dice Roll', 'डाइस रोल', [
      aiQ('How do I play Dice Roll?',
        'Pick one number - 1, 2 or 3. Write your coins and tap ROLL. If the dice shows your number, you win.',
        'डाइस रोल कैसे खेलूं?',
        'एक नंबर चुनें - 1, 2 या 3। कॉइन लिखें और ROLL दबाएं। डाइस पर आपका नंबर आया तो आप जीते।'),
      aiQ('How much do I win in Dice Roll?',
        'Correct number wins 3x coins. Example: 10 coins on number 2, dice shows 2, you get 30 coins total.',
        'डाइस रोल में जीतने पर कितना मिलता है?',
        'सही नंबर पर 3x कॉइन मिलते हैं। जैसे नंबर 2 पर 10 कॉइन, डाइस पर 2 आया तो कुल 30 कॉइन मिलेंगे।'),
      aiQ('Which numbers can come in Dice Roll?',
        'Only 1, 2 and 3 can come. Each number has equal chance.',
        'डाइस रोल में कौन से नंबर आ सकते हैं?',
        'सिर्फ़ 1, 2 और 3 आ सकते हैं। हर नंबर का बराबर चांस होता है।')
    ]),
    C('numberguess', 'Number Guess', 'नंबर गेस', [
      aiQ('How do I play Number Guess?',
        'Pick one number from 1 to 10, write your coins and place your bet. A new round comes every 2 minutes and one number wins.',
        'नंबर गेस कैसे खेलूं?',
        '1 से 10 में से एक नंबर चुनें, कॉइन लिखें और बेट लगाएं। हर 2 मिनट में नया राउंड आता है और एक नंबर जीतता है।'),
      aiQ('How much do I win in Number Guess?',
        'Exact number wins 10x coins. Example: 10 coins on number 7, number 7 comes, you get 100 coins total.',
        'नंबर गेस में जीतने पर कितना मिलता है?',
        'एकदम सही नंबर पर 10x कॉइन मिलते हैं। जैसे नंबर 7 पर 10 कॉइन, 7 आया तो कुल 100 कॉइन मिलेंगे।'),
      aiQ('Can I bet on more than one number?',
        'Yes, you can place bets on different numbers in the same round. Only the exact winning number pays.',
        'क्या मैं एक से ज़्यादा नंबर पर बेट लगा सकता हूं?',
        'हां, एक ही राउंड में अलग-अलग नंबरों पर बेट लगा सकते हैं। सिर्फ़ जीतने वाले सही नंबर पर ही इनाम मिलता है।')
    ]),
    C('treasure', 'Treasure Box', 'ट्रेज़र बॉक्स', [
      aiQ('How do I play Treasure Box?',
        'There are 10 boxes. 3 boxes hide treasure and 7 hide a bomb. Write your coins, then tap only one box to open it.',
        'ट्रेज़र बॉक्स कैसे खेलूं?',
        '10 बॉक्स होते हैं। 3 में ख़ज़ाना और 7 में बम छिपा होता है। कॉइन लिखें, फिर सिर्फ़ एक बॉक्स दबाकर खोलें।'),
      aiQ('How much do I win in Treasure Box?',
        'Treasure wins 3x coins. Example: 10 coins, treasure comes out, you get 30 coins total. Bomb means you lose the coins.',
        'ट्रेज़र बॉक्स में जीतने पर कितना मिलता है?',
        'ख़ज़ाने पर 3x कॉइन मिलते हैं। जैसे 10 कॉइन, ख़ज़ाना निकला तो कुल 30 कॉइन मिलेंगे। बम आया तो कॉइन हार जाएंगे।'),
      aiQ('Are the treasure boxes fixed?',
        'No. Treasure and bomb places change every game, they are never fixed.',
        'क्या ख़ज़ाने वाले बॉक्स तय होते हैं?',
        'नहीं। ख़ज़ाने और बम की जगह हर गेम में बदल जाती है, कभी तय नहीं होती।')
    ]),
    C('tower', 'Tower Building', 'टावर बिल्डिंग', [
      aiQ('How do I play Tower Building?',
        'Write your coins and start. A block slides left and right - tap to place it on the tower. The part hanging outside is cut. Place blocks carefully and make the tower tall.',
        'टावर बिल्डिंग कैसे खेलूं?',
        'कॉइन लिखें और शुरू करें। ब्लॉक दाएं-बाएं चलता है - दबाकर उसे टावर पर रखें। बाहर निकला हिस्सा कट जाएगा। ध्यान से ब्लॉक रखकर टावर ऊंचा बनाएं।'),
      aiQ('How much do I win in Tower Building?',
        '3 floors = 1x, 5 floors = 2x, 10 floors = 3x, 15 floors = 5x, 20 floors = 10x. You can tap Collect any time to take your prize.',
        'टावर बिल्डिंग में जीतने पर कितना मिलता है?',
        '3 मंज़िल = 1x, 5 मंज़िल = 2x, 10 मंज़िल = 3x, 15 मंज़िल = 5x, 20 मंज़िल = 10x। कभी भी Collect दबाकर अपना इनाम ले सकते हैं।'),
      aiQ('What happens if I miss in Tower Building?',
        'If the block misses the tower completely, the tower falls and your entry coins are lost. Collect your prize before that if you are happy.',
        'टावर बिल्डिंग में चूक गया तो क्या होगा?',
        'ब्लॉक पूरी तरह चूक गया तो टावर गिर जाएगा और एंट्री कॉइन चले जाएंगे। खुश हों तो उससे पहले Collect करके इनाम ले लें।')
    ]),
    C('plinko', 'Plinko', 'प्लिंको', [
      aiQ('How do I play Plinko?',
        'Write your coins and tap DROP BALL. The ball bounces on the pegs and lands in one prize slot at the bottom.',
        'प्लिंको कैसे खेलूं?',
        'कॉइन लिखें और DROP BALL दबाएं। गेंद खूंटों से टकराकर नीचे किसी एक इनाम खाने में गिरेगी।'),
      aiQ('How much do I win in Plinko?',
        'The slot decides your prize. Edge slots pay up to 10x, middle slots pay less - 0.3x, 0.7x, 1.6x, 3x. The prize table is shown on the game page.',
        'प्लिंको में जीतने पर कितना मिलता है?',
        'खाना तय करता है इनाम कितना मिलेगा। किनारे वाले खाने 10x तक देते हैं, बीच वाले कम - 0.3x, 0.7x, 1.6x, 3x। इनाम की तालिका गेम पेज पर दिखती है।'),
      aiQ('Can I choose where the ball falls in Plinko?',
        'No, the ball path is random every time. Nobody can control which slot it lands in.',
        'क्या प्लिंको में गेंद कहां गिरेगी, मैं चुन सकता हूं?',
        'नहीं, गेंद का रास्ता हर बार अपने आप बनता है। कोई तय नहीं कर सकता कि वह किस खाने में गिरेगी।')
    ]),
    C('rps', 'Rock Paper Scissors', 'पत्थर कागज़ कैंची', [
      aiQ('How do I play Rock Paper Scissors?',
        'Pick Rock, Paper or Scissors, write your coins and tap PLAY. Rock beats Scissors, Scissors beats Paper, Paper beats Rock.',
        'पत्थर कागज़ कैंची कैसे खेलूं?',
        'पत्थर, कागज़ या कैंची चुनें, कॉइन लिखें और PLAY दबाएं। पत्थर कैंची को, कैंची कागज़ को, कागज़ पत्थर को हराता है।'),
      aiQ('How much do I win in Rock Paper Scissors?',
        'Win gets 2x coins. If both hands are the same, it is a draw and your coins come back.',
        'पत्थर कागज़ कैंची में जीतने पर कितना मिलता है?',
        'जीत पर 2x कॉइन मिलते हैं। दोनों हाथ एक जैसे हों तो बराबर होता है और कॉइन वापस आ जाते हैं।'),
      aiQ('Who am I playing against?',
        'You play against the computer hand. It picks randomly every time.',
        'मैं किसके खिलाफ़ खेल रहा हूं?',
        'आप कंप्यूटर के हाथ के खिलाफ़ खेलते हैं। वह हर बार अपने आप चुनता है।')
    ]),
    C('mines', 'Mines', 'माइंस', [
      aiQ('How do I play Mines?',
        'Choose bombs - 3, 5 or 10. Write your coins and start. Tap tiles one by one. Safe tile grows your prize, bomb tile ends the game. Tap Collect any time to take your prize.',
        'माइंस कैसे खेलूं?',
        'बम चुनें - 3, 5 या 10। कॉइन लिखें और शुरू करें। एक-एक करके खाने दबाएं। सुरक्षित खाना इनाम बढ़ाता है, बम वाला खाना गेम ख़त्म कर देता है। कभी भी Collect दबाकर इनाम ले सकते हैं।'),
      aiQ('How much do I win in Mines?',
        'Your prize multiplier grows with every safe tile. More bombs means bigger multiplier. The full prize table is shown on the Mines page.',
        'माइंस में जीतने पर कितना मिलता है?',
        'हर सुरक्षित खाने के साथ इनाम का गुणा बढ़ता जाता है। ज़्यादा बम मतलब ज़्यादा बड़ा गुणा। पूरी इनाम तालिका माइंस पेज पर दिखती है।'),
      aiQ('What happens if a bomb opens in Mines?',
        'The game ends and your entry coins are lost. That is why collecting at the right time is important.',
        'माइंस में बम खुल गया तो क्या होगा?',
        'गेम ख़त्म हो जाएगा और एंट्री कॉइन चले जाएंगे। इसलिए सही समय पर Collect करना ज़रूरी है।')
    ]),
    C('quizduel', 'Quiz Duel', 'क्विज़ डुएल', [
      aiQ('How do I play Quiz Duel?',
        'Quiz Duel is an online game with another player. Write your coins and join. When a player is found, both get the same question with 4 options and 15 seconds to answer.',
        'क्विज़ डुएल कैसे खेलूं?',
        'क्विज़ डुएल दूसरे खिलाड़ी के साथ ऑनलाइन गेम है। कॉइन लिखें और जुड़ें। खिलाड़ी मिलते ही दोनों को एक ही सवाल, 4 विकल्प और जवाब के लिए 15 सेकंड मिलते हैं।'),
      aiQ('How much do I win in Quiz Duel?',
        'Both players put equal coins. The first correct answer wins both stakes - 2x total. If both answer wrong or time ends, both lose their coins.',
        'क्विज़ डुएल में जीतने पर कितना मिलता है?',
        'दोनों खिलाड़ी बराबर कॉइन लगाते हैं। पहला सही जवाब दोनों के कॉइन जीतता है - कुल 2x। दोनों ग़लत जवाब दें या समय ख़त्म हो जाए तो दोनों कॉइन हार जाते हैं।'),
      aiQ('What if no player is found in Quiz Duel?',
        'No coin is taken while you wait. If no player is active, you will see "No player is active right now" and your coins stay safe.',
        'क्विज़ डुएल में कोई खिलाड़ी न मिले तो क्या होगा?',
        'इंतज़ार के समय कोई कॉइन नहीं कटता। कोई खिलाड़ी न हो तो "No player is active right now" दिखेगा और आपके कॉइन सुरक्षित रहेंगे।')
    ]),
    C('chicken', 'Chicken Road', 'चिकन रोड', [
      aiQ('How do I play Chicken Road?',
        'Write your coins and start. Tap STEP FORWARD to cross one road lane at a time. Every lane you cross raises your prize. Tap COLLECT any time to take your prize into your T Out Coin Wallet. If a car hits the chicken, your entry coins are lost.',
        'चिकन रोड कैसे खेलूं?',
        'कॉइन लिखें और शुरू करें। आगे बढ़ें दबाकर मुर्गी को एक-एक सड़क पट्टी पार कराएं। हर पट्टी पार करने पर इनाम बढ़ता है। कभी भी COLLECT दबाकर इनाम अपने T Out Coin Wallet में ले सकते हैं। गाड़ी से टकराई तो एंट्री कॉइन चले जाएंगे।'),
      aiQ('How much do I win in Chicken Road?',
        'Lane 1 = 1.2x, lane 2 = 1.5x, lane 3 = 2x, lane 4 = 2.7x, lane 5 = 3.8x, lane 6 = 5.5x, lane 7 = 8x, lane 8 = 12x, lane 9 = 18x, lane 10 = 28x. The full prize table is shown on the Chicken Road page.',
        'चिकन रोड में जीतने पर कितना मिलता है?',
        'पट्टी 1 = 1.2x, पट्टी 2 = 1.5x, पट्टी 3 = 2x, पट्टी 4 = 2.7x, पट्टी 5 = 3.8x, पट्टी 6 = 5.5x, पट्टी 7 = 8x, पट्टी 8 = 12x, पट्टी 9 = 18x, पट्टी 10 = 28x। पूरी इनाम तालिका चिकन रोड पेज पर दिखती है।'),
      aiQ('What happens if a car hits the chicken?',
        'The game ends and your entry coins are lost. Collect your prize at the right time before that.',
        'गाड़ी मुर्गी से टकरा जाए तो क्या होगा?',
        'गेम ख़त्म हो जाएगा और एंट्री कॉइन चले जाएंगे। उससे पहले सही समय पर अपना इनाम ले लें।')
    ])
  ];
}
/* Naye game ke liye aam sawal-jawab - jab uske khaas sawal code me na likhe hon */
function aiGenericGameHelp(game, name) {
  return [
    Object.assign(aiQ('How do I play ' + name + '?',
      'Open ' + name + ' from the Home page, write your coins and follow the buttons on the game page. The rules are shown on the game page itself.',
      name + ' कैसे खेलूं?',
      'Home पेज से ' + name + ' खोलें, कॉइन लिखें और गेम पेज पर दिए बटन दबाएं। नियम गेम पेज पर ही लिखे होते हैं।'),
      { game, auto: true }),
    Object.assign(aiQ('How much do I win in ' + name + '?',
      'The prize for winning ' + name + ' is shown on the game page before you play. Every game result is fair and no bet can change it.',
      name + ' में जीतने पर कितना मिलता है?',
      name + ' में जीतने का इनाम खेलने से पहले गेम पेज पर दिखता है। हर गेम का रिज़ल्ट फेयर होता है और कोई बेट उसे बदल नहीं सकती।'),
      { game, auto: true })
  ];
}
function aiGameHelpQuestions(game) {
  const seed = aiSeedGameHelp().find(x => x.game === game);
  if (seed) return seed.questions;
  return aiGenericGameHelp(game, GAME_NAMES[game] || game);
}
function aiGameOrder(game) {
  const order = aiSeedGameHelp().map(x => x.game);
  const i = order.indexOf(game);
  if (i >= 0) return i;
  const j = Object.keys(GAME_NAMES).indexOf(game);
  return j >= 0 ? 100 + j : 999;
}
function normalizeAiHelp() {
  if (!db.aiHelp || typeof db.aiHelp !== 'object' || !Array.isArray(db.aiHelp.categories))
    db.aiHelp = { categories: [] };
  if (!db.aiHelp.seededGames || typeof db.aiHelp.seededGames !== 'object')
    db.aiHelp.seededGames = {};
  for (const c of db.aiHelp.categories) {
    if (!c.id) c.id = uid('AC');
    if (typeof c.builtin !== 'string') c.builtin = '';
    if (typeof c.name !== 'string') c.name = 'Topic';
    if (typeof c.nameHi !== 'string') c.nameHi = '';
    if (typeof c.enabled !== 'boolean') c.enabled = true;
    if (!Array.isArray(c.questions)) c.questions = [];
    for (const q of c.questions) {
      if (!q.id) q.id = uid('AQ');
      for (const k of ['q', 'a', 'qHi', 'aHi', 'photo']) if (typeof q[k] !== 'string') q[k] = '';
      if (typeof q.enabled !== 'boolean') q.enabled = true;
    }
  }
  /* --- "Games" vishay: saare game ke sawal ek jagah --- */
  const cats = db.aiHelp.categories;
  let games = cats.find(c => c.builtin === 'games')
    || cats.find(c => !c.builtin && c.name.trim().toLowerCase() === 'games') || null;
  if (!games) {
    games = { id: uid('AC'), builtin: 'games', name: 'Games', nameHi: 'गेम्स',
      enabled: true, questions: [] };
    cats.unshift(games);
  }
  games.builtin = 'games';
  // purane alag-alag game vishay (updated7) Games me mila do; admin ke
  // badle/mitaye sawal aur photo waise ke waise rahenge, kuch nahi mitega
  for (const c of [...cats]) {
    if (c === games) continue;
    const isOldGameTopic = c.builtin && c.builtin !== 'games' &&
      (GAME_NAMES[c.builtin] || aiSeedGameHelp().some(x => x.game === c.builtin));
    const isExtraGames = c.builtin === 'games';
    if (!isOldGameTopic && !isExtraGames) continue; // admin ka apna vishay - haath mat lagao
    for (const q of c.questions) {
      if (!q.game && isOldGameTopic) { q.game = c.builtin; q.auto = true; }
      if (!c.enabled) q.enabled = false; // band vishay ke sawal band hi rahein
      if (!games.questions.some(x => x.id === q.id)) games.questions.push(q);
    }
    // ye game pehle se tha - admin ne jo sawal mitaye, wo wapas nahi aayenge
    if (isOldGameTopic) db.aiHelp.seededGames[c.builtin] = true;
    cats.splice(cats.indexOf(c), 1);
  }
  /* --- naya game code me juda to uski help apne aap Games me --- */
  const knownGames = [...new Set([...Object.keys(GAME_NAMES),
    ...aiSeedGameHelp().map(x => x.game)])];
  for (const game of knownGames) {
    if (db.aiHelp.seededGames[game]) continue;
    // sawal pehle se maujood hain (tag se) to dobara mat jodo
    if (!games.questions.some(q => q.game === game)) {
      const have = new Set(games.questions.map(q => q.q.trim().toLowerCase()));
      for (const q of aiGameHelpQuestions(game))
        if (!have.has(q.q.trim().toLowerCase())) games.questions.push(q);
    }
    db.aiHelp.seededGames[game] = true;
  }
  // Quiz Duel ka time 10 se 15 second hua: pehle se bane auto sawal bhi badal do
  for (const q of games.questions) {
    if (q.game === 'quizduel' && q.auto) {
      q.a = q.a.replace('10 seconds to answer', '15 seconds to answer');
      q.aHi = q.aHi.replace('10 सेकंड', '15 सेकंड');
    }
  }
  // Games sabse pehle, andar sawal game ke hisaab se lage hue;
  // admin ke khud jode sawal (bina game tag) aakhir me, apne kram me
  db.aiHelp.categories = [games, ...cats.filter(c => c !== games)];
  games.questions = games.questions
    .map((q, i) => ({ q, i }))
    .sort((a, b) => (aiGameOrder(a.q.game) - aiGameOrder(b.q.game)) || (a.i - b.i))
    .map(x => x.q);
}
function aiPublicCategories() {
  return db.aiHelp.categories.filter(c => c.enabled).map(c => ({
    id: c.id, name: c.name, nameHi: c.nameHi,
    questions: c.questions.filter(q => q.enabled && q.q).map(q => ({ id: q.id, q: q.q, qHi: q.qHi }))
  })).filter(c => c.questions.length);
}
/* coin / membership / paise wale shabd - ye sawal AI nahi, admin jawab dega */
const AI_ADMIN_WORDS = ['coin add', 'add coin', 'coin chahiye', 'coin do', 'coin milega', 'coin kaise mile', 'membership', 'member ship', 'vip', 'vvip', 'legend', 'paisa', 'paise', 'payment', 'pay', 'upi', 'qr code', 'withdraw', 'cash', 'rupee', 'rupaye', 'rupay', 'recharge', 'deposit', 'buy coin', 'coin buy', 'khareed', 'kharid', 'price', 'kitne ka', 'offer', 'bonus kab', 't out', 'tout', 'admin se baat', 'admin ko bulao', 'कॉइन जोड़', 'कॉइन चाहिए', 'मेंबरशिप', 'पैसा', 'पैसे', 'पेमेंट', 'रुपये', 'रुपए', 'खरीद', 'विथड्रॉ'];
function aiNeedsAdmin(text) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  return AI_ADMIN_WORDS.some(w => t.includes(w));
}
const AI_STOP = new Set(['how', 'do', 'i', 'the', 'a', 'an', 'in', 'is', 'are', 'what', 'much', 'many', 'can', 'to', 'of', 'my', 'me', 'play', 'game', 'kaise', 'khelu', 'kheloon', 'khelte', 'hai', 'hain', 'kya', 'kitna', 'kitne', 'mujhe', 'mera', 'meri', 'batao', 'bataiye', 'please', 'sir', 'bhai']);
function aiTokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]+/g, ' ')
    .split(/\s+/).filter(w => w.length > 1 && !AI_STOP.has(w));
}
/* likha hua sawal sabse milte-julte tay sawal se milao */
function aiMatchQuestion(text) {
  const words = new Set(aiTokens(text));
  if (!words.size) return null;
  let best = null, bestScore = 0;
  for (const c of db.aiHelp.categories) {
    if (!c.enabled) continue;
    const catWords = new Set(aiTokens(c.name + ' ' + c.nameHi));
    for (const q of c.questions) {
      if (!q.enabled || !q.q) continue;
      const gameName = q.game ? ((aiSeedGameHelp().find(x => x.game === q.game) || {}).name || GAME_NAMES[q.game] || '') : '';
      const qWords = new Set(aiTokens(q.q + ' ' + q.qHi + ' ' + gameName));
      let score = 0;
      for (const w of words) { if (qWords.has(w)) score += 2; else if (catWords.has(w)) score += 1; }
      if (score > bestScore) { bestScore = score; best = { category: c, question: q }; }
    }
  }
  return bestScore >= 2 ? best : null;
}
function aiAnswerText(q, lang) {
  return (lang === 'hi' && q.aHi) ? q.aHi : q.a;
}

/* ---------- fair game engine ----------
   Result for a round is fixed by a cryptographic coin flip keyed with the
   server secret BEFORE any bet can influence it. A SHA-256 commitment is
   published at round start; the salt is revealed after the round ends so
   anyone can verify. Bets never change the result. There is no admin
   control over results. */
function roundInfo(at) {
  const t = at || now();
  const id = Math.floor(t / ROUND_MS);
  const start = id * ROUND_MS, end = start + ROUND_MS;
  const mac = crypto.createHmac('sha256', db.secret).update('round:' + id).digest();
  const result = mac[0] % 2 === 0 ? 'BIG' : 'SMALL';
  const salt = crypto.createHmac('sha256', db.secret).update('salt:' + id).digest('hex');
  const commit = crypto.createHash('sha256').update(id + ':' + result + ':' + salt).digest('hex');
  return { id, start, end, result, salt, commit,
    locked: t >= end - LOCK_MS, secondsLeft: Math.max(0, Math.ceil((end - t) / 1000)) };
}
function publicRound() {
  const r = roundInfo();
  return { id: r.id, endsAt: r.end, secondsLeft: r.secondsLeft, locked: r.locked,
    commit: r.commit, durationSeconds: ROUND_MS / 1000 };
}
function pastResults(limit) {
  const cur = roundInfo().id, out = [];
  for (let i = 1; i <= (limit || 10); i++) {
    const r = roundInfo((cur - i) * ROUND_MS + 1);
    out.push({ id: r.id, result: r.result, commit: r.commit, salt: r.salt });
  }
  return out;
}
const STREAK_BONUS = { 3: 5, 10: 20, 15: 500 };
function settle() {
  const cur = roundInfo().id;
  let changed = false;
  for (const p of db.predictions) {
    if (p.settled || p.roundId >= cur) continue;
    const r = roundInfo(p.roundId * ROUND_MS + 1);
    const user = db.users.find(u => u.id === p.userId);
    p.settled = true; p.result = r.result; changed = true;
    if (!user) continue;
    checkReferProgress(user);
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (p.pick === r.result) {
      p.won = true; p.payout = p.amount * 2;
      user.totalWins = (user.totalWins || 0) + 1;
      user.winStreak = (user.winStreak || 0) + 1;
      user.bestStreak = Math.max(user.bestStreak || 0, user.winStreak);
      user.xp += 15;
      credit(user, p.payout, 'GAME_WIN', 'Round ' + p.roundId + ' - ' + p.pick + ' won');
      const bonus = STREAK_BONUS[user.winStreak];
      if (bonus) credit(user, bonus, 'STREAK_BONUS', user.winStreak + ' wins in a row bonus');
    } else {
      p.won = false; p.payout = 0; user.winStreak = 0;
      addTx(user, 0, 'GAME_LOSE', 'Round ' + p.roundId + ' - ' + p.pick + ' lost');
    }
  }
  if (changed) saveDb();
}



/* ---------- extra fair games: Coin Flip, Dice Roll, Number Guess ----------
   Coin Flip: HEAD/TAIL, fair 50/50, win pays 2x total.
   Dice Roll: pick 1-3, fair 1-in-3, win pays 3x total.
   Number Guess: pick 1-10, round result fixed before bets by HMAC with the
   server secret (same commitment pattern as BIG/SMALL), exact number pays
   10x total. No house edge, no admin result control or preview. */
/* Naya game yahan jodo - on/off aur AI help ("Games" vishay) apne aap jud jayegi */
const GAME_NAMES = { bigsmall: 'BIG & SMALL', coinflip: 'Coin Flip', dice: 'Dice Roll', numberguess: 'Number Guess', treasure: 'Treasure Box', tower: 'Tower Building', plinko: 'Plinko', rps: 'Rock Paper Scissors', mines: 'Mines', quizduel: 'Quiz Duel', chicken: 'Chicken Road' };
function gameOn(g) { return !!(db.gameEnabled && db.gameEnabled[g]); }
function gamesStatus() {
  const out = {};
  for (const g of Object.keys(GAME_NAMES)) out[g] = gameOn(g);
  return out;
}
function numberRoundInfo(at) {
  const t = at || now();
  const id = Math.floor(t / NUMBER_ROUND_MS);
  const start = id * NUMBER_ROUND_MS, end = start + NUMBER_ROUND_MS;
  const mac = crypto.createHmac('sha256', db.secret).update('number-round:' + id).digest();
  const result = (mac.readUInt32BE(0) % 10) + 1;
  const salt = crypto.createHmac('sha256', db.secret).update('number-salt:' + id).digest('hex');
  const commit = crypto.createHash('sha256').update('number:' + id + ':' + result + ':' + salt).digest('hex');
  return { id, start, end, result, salt, commit,
    locked: t >= end - LOCK_MS, secondsLeft: Math.max(0, Math.ceil((end - t) / 1000)) };
}
function publicNumberRound() {
  const r = numberRoundInfo();
  return { id: r.id, endsAt: r.end, secondsLeft: r.secondsLeft, locked: r.locked,
    commit: r.commit, durationSeconds: NUMBER_ROUND_MS / 1000 };
}
function pastNumberResults(limit) {
  const cur = numberRoundInfo().id, out = [];
  for (let i = 1; i <= (limit || 10); i++) {
    const r = numberRoundInfo((cur - i) * NUMBER_ROUND_MS + 1);
    out.push({ id: r.id, result: r.result, commit: r.commit, salt: r.salt });
  }
  return out;
}
function settleNumberBets() {
  const cur = numberRoundInfo().id;
  let changed = false;
  for (const b of db.numberBets) {
    if (b.settled || b.roundId >= cur) continue;
    const r = numberRoundInfo(b.roundId * NUMBER_ROUND_MS + 1);
    const user = db.users.find(u => u.id === b.userId);
    b.settled = true; b.result = r.result; changed = true;
    if (!user) continue;
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (b.number === r.result) {
      b.won = true; b.payout = b.amount * 10;
      user.totalWins = (user.totalWins || 0) + 1; user.xp += 15;
      credit(user, b.payout, 'GAME_WIN', 'Number Guess round ' + b.roundId + ' - number ' + b.number + ' won');
    } else {
      b.won = false; b.payout = 0;
      addTx(user, 0, 'GAME_LOSE', 'Number Guess round ' + b.roundId + ' - number ' + b.number + ' lost');
    }
  }
  if (changed) saveDb();
}
function gameStats() {
  const today = istDate();
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const bs = db.predictions, cf = db.plays.filter(x => x.game === 'coinflip'),
    dc = db.plays.filter(x => x.game === 'dice'), ng = db.numberBets,
    tb = db.plays.filter(x => x.game === 'treasure'),
    tw = db.plays.filter(x => x.game === 'tower'),
    pl = db.plays.filter(x => x.game === 'plinko'),
    rp = db.plays.filter(x => x.game === 'rps'),
    mn = db.plays.filter(x => x.game === 'mines'),
    qz = db.plays.filter(x => x.game === 'quizduel'),
    ch = db.plays.filter(x => x.game === 'chicken');
  const mk = arr => ({ plays: arr.length,
    today: arr.filter(x => istDate(x.at) === today).length,
    entered: sum(arr, x => x.amount),
    paidOut: sum(arr.filter(x => x.settled !== false), x => x.payout || 0) });
  return { bigsmall: Object.assign(mk(bs), { rounds: new Set(bs.map(x => x.roundId)).size }),
    coinflip: mk(cf), dice: mk(dc), treasure: mk(tb), tower: mk(tw), plinko: mk(pl), rps: mk(rp),
    mines: mk(mn), quizduel: mk(qz), chicken: mk(ch),
    numberguess: Object.assign(mk(ng), { rounds: new Set(ng.map(x => x.roundId)).size }) };
}


/* ---------- Tower Building + Plinko ----------
   Plinko: 8 peg rows, ball goes left/right at each peg (crypto random on
   server). 9 slots, multipliers below; binomial average payout is about
   1.00x of the entry (fair, shown on the game page).
   Tower Building: skill timing game. The moving block position is computed
   by the SERVER from server time (floor start + speed), never from a client
   score/position, so a forged client score cannot win coins. Tap = place,
   overhang is cut, miss = entry lost, Collect locks the prize table. */
const PLINKO_ROWS = 8;
const PLINKO_MULTS = [10, 3, 1.6, 0.7, 0.3, 0.7, 1.6, 3, 10];
const TOWER_MAX_FLOORS = 20;
function towerMult(floors) {
  if (floors >= 20) return 10;
  if (floors >= 15) return 5;
  if (floors >= 10) return 3;
  if (floors >= 5) return 2;
  if (floors >= 3) return 1;
  return 0;
}
function towerSpeed(floors) { return Math.min(85, 40 + floors * 3); } // units/sec
function towerBlockX(sess, at) {
  const width = sess.width, range = 100 - width;
  if (range <= 0) return sess.prevX;
  const phase = Math.max(0, ((at || now()) - sess.floorStartedAt) / 1000) * sess.speed;
  const cycle = 2 * range, pos = phase % cycle;
  return pos <= range ? pos : cycle - pos;
}
function publicTower(sess) {
  return { sessionId: sess.id, amount: sess.amount, floors: sess.floors,
    width: sess.width, prevX: sess.prevX, prevW: sess.prevW, blocks: sess.blocks,
    speed: sess.speed, floorStartedAt: sess.floorStartedAt, serverNow: now(),
    multNow: towerMult(sess.floors), payoutNow: sess.amount * towerMult(sess.floors),
    maxFloors: TOWER_MAX_FLOORS };
}
function finishTower(user, sess, payout, reason) {
  db.towerSessions = db.towerSessions.filter(x => x.id !== sess.id);
  const won = payout > sess.amount;
  db.plays.unshift({ id: uid('G'), userId: user.id, game: 'tower',
    pick: sess.floors + ' floors', result: reason, amount: sess.amount,
    won, payout, settled: true, requestId: sess.requestId || '', at: now() });
  pruneGameRecords();
  user.totalRounds = (user.totalRounds || 0) + 1;
  user.xp = (user.xp || 0) + 10;
  if (payout > 0) {
    if (won) { user.totalWins = (user.totalWins || 0) + 1; user.xp += 15; }
    credit(user, payout, 'GAME_WIN', 'Tower Building - ' + sess.floors + ' floors, ' + towerMult(sess.floors) + 'x');
  } else {
    addTx(user, 0, 'GAME_LOSE', 'Tower Building - ' + sess.floors + ' floors, ' + reason.toLowerCase());
  }
  markPlayed(user);
  saveDb();
  return { ok: true, game: 'tower', finished: true, floors: sess.floors,
    result: reason, amount: sess.amount, won, payout, balance: user.balance };
}

/* ---------- Mines ----------
   5x5 grid, player chooses 3/5/10 bombs. Bomb positions are picked by the
   server (crypto random) at start and never sent to the client while the
   game is live. Multiplier is the fair combinatorial one:
   mult(k safe opened) = C(25,k) / C(25-bombs,k), shown on the game page.
   Collect any time to lock amount x mult (floored); bomb loses the entry. */
function comb(n, k) {
  if (k < 0 || k > n) return 0;
  k = Math.min(k, n - k);
  let r = 1;
  for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1);
  return r;
}
function minesMult(bombs, opened) {
  if (opened <= 0) return 1;
  return comb(25, opened) / comb(25 - bombs, opened);
}
function minesPayout(sess) {
  return Math.floor(sess.amount * minesMult(sess.bombs, sess.opened.length));
}
function publicMines(sess) {
  const opened = sess.opened.length, maxSafe = 25 - sess.bombs;
  return { sessionId: sess.id, amount: sess.amount, bombs: sess.bombs,
    opened: sess.opened, openedCount: opened, maxSafe,
    multNow: Math.round(minesMult(sess.bombs, opened) * 100) / 100,
    payoutNow: opened ? minesPayout(sess) : sess.amount,
    nextMult: opened < maxSafe ? Math.round(minesMult(sess.bombs, opened + 1) * 100) / 100 : null,
    nextPayout: opened < maxSafe ? Math.floor(sess.amount * minesMult(sess.bombs, opened + 1)) : null };
}
function finishMines(user, sess, payout, reason, bombCell) {
  db.minesSessions = db.minesSessions.filter(x => x.id !== sess.id);
  const won = payout > sess.amount;
  db.plays.unshift({ id: uid('G'), userId: user.id, game: 'mines',
    pick: sess.bombs + ' bombs, ' + sess.opened.length + ' safe', result: reason,
    amount: sess.amount, won, payout, settled: true,
    requestId: sess.requestId || '', at: now() });
  pruneGameRecords();
  user.totalRounds = (user.totalRounds || 0) + 1;
  user.xp = (user.xp || 0) + 10;
  if (payout > 0) {
    if (won) { user.totalWins = (user.totalWins || 0) + 1; user.xp += 15; }
    credit(user, payout, 'GAME_WIN', 'Mines - ' + sess.opened.length + ' safe tiles, ' +
      (Math.round(minesMult(sess.bombs, sess.opened.length) * 100) / 100) + 'x');
  } else {
    addTx(user, 0, 'GAME_LOSE', 'Mines - bomb hit after ' + sess.opened.length + ' safe tiles');
  }
  markPlayed(user);
  saveDb();
  return { ok: true, game: 'mines', finished: true, reason,
    bombs: sess.bombCells, bombCell: bombCell === undefined ? null : bombCell,
    opened: sess.opened, openedCount: sess.opened.length, bombCount: sess.bombs,
    amount: sess.amount, won, payout, balance: user.balance };
}


/* ---------- Chicken Road ----------
   10 road lanes. Tap STEP FORWARD to cross one lane; every lane raises the
   multiplier (table below, shown on the game page). Collect any time to
   lock the prize into the T Out Coin Wallet; a car hit loses the entry.
   Fair: survival chance of each step = previous multiplier / next
   multiplier, so the expected payout equals the entry at every lane.
   The hit/safe result is decided on the server (crypto random) at step
   time - the client only sends the step token, never a result. The token
   rotates every step, so a double tap / retry cannot cross two lanes. */
const CHICKEN_MULTS = [1.2, 1.5, 2, 2.7, 3.8, 5.5, 8, 12, 18, 28];
function chickenMult(step) { return step <= 0 ? 1 : CHICKEN_MULTS[Math.min(step, 10) - 1]; }
function chickenPayout(sess) {
  return sess.step <= 0 ? sess.amount : Math.floor(sess.amount * chickenMult(sess.step));
}
function publicChicken(sess) {
  const step = sess.step;
  return { sessionId: sess.id, amount: sess.amount, step, maxStep: 10,
    multNow: chickenMult(step), payoutNow: chickenPayout(sess),
    nextMult: step < 10 ? CHICKEN_MULTS[step] : null,
    nextPayout: step < 10 ? Math.floor(sess.amount * CHICKEN_MULTS[step]) : null,
    mults: CHICKEN_MULTS, stepToken: sess.stepToken };
}
function finishChicken(user, sess, payout, reason) {
  db.chickenSessions = db.chickenSessions.filter(x => x.id !== sess.id);
  const won = payout > sess.amount;
  db.plays.unshift({ id: uid('G'), userId: user.id, game: 'chicken', sessionId: sess.id,
    pick: sess.step + ' lanes crossed', result: reason,
    amount: sess.amount, won, payout, settled: true,
    requestId: sess.requestId || '', at: now() });
  pruneGameRecords();
  user.totalRounds = (user.totalRounds || 0) + 1;
  user.xp = (user.xp || 0) + 10;
  if (payout > 0) {
    if (won) { user.totalWins = (user.totalWins || 0) + 1; user.xp += 15; }
    credit(user, payout, won ? 'GAME_WIN' : 'GAME_DRAW',
      'Chicken Road - ' + sess.step + ' lanes crossed, ' + chickenMult(sess.step) + 'x', !won);
  } else {
    addTx(user, 0, 'GAME_LOSE', 'Chicken Road - car hit on lane ' + (sess.step + 1));
  }
  markPlayed(user);
  saveDb();
  return { ok: true, game: 'chicken', finished: true, reason,
    step: sess.step, maxStep: 10, mult: chickenMult(sess.step),
    amount: sess.amount, won, payout, balance: user.balance };
}
function chickenFinishedResult(user, sessionId) {
  // duplicate collect/step retry after finish: same result, no double credit
  const play = db.plays.find(x => x.userId === user.id && x.game === 'chicken' &&
    x.sessionId && x.sessionId === sessionId);
  if (!play) return null;
  const step = parseInt(play.pick, 10) || 0;
  return { ok: true, game: 'chicken', finished: true, duplicate: true,
    reason: play.result, step, maxStep: 10, mult: chickenMult(step),
    amount: play.amount, won: play.won, payout: play.payout, balance: user.balance };
}

/* ---------- Quiz Duel (online only, no single player, no mic) ----------
   Two online players, equal coins, one GK question, 4 options, 15 seconds
   on the server clock. Both correct: the faster correct answer wins both
   stakes. One correct: that player wins. Both wrong / timeout: both stakes
   are lost, nobody gets them. Coins are deducted only when a match starts,
   never while waiting. Question bank: 1000 GK questions in compact pipe
   format (Question|Correct|Wrong|Wrong|Wrong), mostly easy. */
const QUIZ_BANK_RAW = `What is the chemical formula of nitric acid?|HNO3|NaOH|N2|ZnO
What is the capital of Netherlands?|Amsterdam|Brussels|Athens|Copenhagen
Which city hosted the 1948 Summer Olympics?|London|Helsinki|Montreal|Sydney
What is the SI unit of length?|metre|kilogram|newton|volt
Who founded the Maratha Empire?|Shivaji|Bajirao I|Sambhaji|Shahu
On which continent is the Mojave Desert mainly located?|North America|Africa|South America|Asia
On which continent is Malaysia mainly located?|Asia|Africa|North America|South America
What is 123 + 70?|193|194|192|203
What is the chemical symbol for Sodium?|Na|Mg|Ar|Ag
What is the SI unit of amount of substance?|mole|candela|coulomb|square metre
In which year did World War I begin?|1914|1918|1939|1905
What is the capital of Estonia?|Tallinn|Riga|Skopje|Islamabad
Who is credited with the discovery of X-rays?|Wilhelm Roentgen|Albert Einstein|Johannes Gutenberg|Laszlo Biro
On which continent is the Namib Desert mainly located?|Africa|Asia|North America|Australia
What does a giant panda mainly eat?|Bamboo|Fish|Grass|Insects
What is the capital of United Arab Emirates?|Abu Dhabi|Doha|Nairobi|Tripoli
Who wrote One Hundred Years of Solitude?|Gabriel Garcia Marquez|Ernest Hemingway|William Shakespeare|Miguel de Cervantes
What is 60 percent of 200?|120|121|119|130
What is the capital of North Korea?|Pyongyang|New Delhi|Bangkok|Singapore
A triangle with all sides equal is called what?|Equilateral triangle|Isosceles triangle|Scalene triangle|Right triangle
Who is credited with the discovery of the neutron?|James Chadwick|Michael Faraday|John Logie Baird|Alexander Fleming
Which of these is a renewable source of energy?|Solar energy|Coal|Petroleum|Natural gas
Mount Everest lies on the border of Nepal and which other country?|China|India|Bhutan|Pakistan
What is 16 x 7?|112|113|111|122
What is 24 divided by 3?|8|9|7|18
What is the capital of Tunisia?|Tunis|Tripoli|Harare|Santiago
What is the circumference of a circle with radius r?|2 times pi times r|Pi times r squared|Pi times r|4 times r
What does 5G mean in mobile networks?|Fifth generation|Five gigabytes|Five gigahertz only|Fifth gateway
Who was the first woman Prime Minister of India?|Indira Gandhi|Sarojini Naidu|Sonia Gandhi|Pratibha Patil
What is the capital of United Kingdom?|London|Dublin|Bratislava|Stockholm
What sound does a bee make?|buzz|hiss|bark|baa
In Roman numerals, what does L mean?|50|10|100|500
What is the currency of Ukraine?|Hryvnia|Krona|Dinar|Baht
What is the capital of India?|New Delhi|Islamabad|Hanoi|Ulaanbaatar
In which country is Angkor Wat located?|Cambodia|United Arab Emirates|Tanzania|Russia
In which country is Neuschwanstein Castle located?|Germany|Mexico|India|Egypt
Bluetooth is named after a king of which country?|Denmark|Norway|Sweden|England
Which gas do plants absorb from the air for photosynthesis?|Carbon dioxide|Oxygen|Nitrogen|Hydrogen
In which country is the Petronas Towers located?|Malaysia|Singapore|Australia|Italy
Which is the largest two-digit number?|99|90|100|89
Who wrote The Hobbit?|J. R. R. Tolkien|J. K. Rowling|Munshi Premchand|Arundhati Roy
What is the SI unit of speed?|metre per second|cubic metre|ampere|watt
The Thar Desert is mainly in which Indian state?|Rajasthan|Gujarat|Punjab|Haryana
What is the currency of Mexico?|Peso|Yuan|Lira|Krone
Who is the head of government of India?|Prime Minister|President|Governor|Chief Minister
Which city hosted the 1964 Summer Olympics?|Tokyo|Mexico City|Barcelona|Rio de Janeiro
What is the capital of the Indian state or territory of Arunachal Pradesh?|Itanagar|Dispur|Shimla|Imphal
ChatGPT was developed by which organisation?|OpenAI|Google|Meta|Microsoft
The dance form Mohiniyattam is mainly associated with which Indian state?|Kerala|Assam|Karnataka|Andhra Pradesh
Who is credited with smallpox vaccination?|Edward Jenner|Jonas Salk|Marie Curie|Frederick Banting
What is the chemical symbol for Tungsten?|W|Sb|He|O
Who wrote To Kill a Mockingbird?|Harper Lee|George Orwell|Jawaharlal Nehru|Salman Rushdie
What is 119 divided by 7?|17|18|16|27
What is the currency of Brazil?|Real|Peso|Koruna|Kyat
What is the currency of Norway?|Krone|Zloty|Dong|Hryvnia
What is the currency of Denmark?|Krone|Dinar|Baht|Riyal
Who captained India to win the 1983 Cricket World Cup?|Kapil Dev|Sunil Gavaskar|Mohinder Amarnath|Krishnamachari Srikkanth
What is the cube of 15?|3375|3376|3374|3385
Which city hosted the 1968 Summer Olympics?|Mexico City|Munich|Atlanta|Paris
How many bits are there in one byte?|8|4|16|32
Which is the largest freshwater lake by surface area?|Lake Superior|Lake Baikal|Lake Tanganyika|Great Slave Lake
What is the currency of Czech Republic?|Koruna|Forint|Riel|Peso
What is the square of 14?|196|197|195|206
What is 182 + 52?|234|235|233|244
The dance form Garba is mainly associated with which Indian state?|Gujarat|Maharashtra|Tamil Nadu|Assam
Which is the largest land animal?|African elephant|Hippopotamus|Giraffe|White rhinoceros
Which team won the 1962 FIFA World Cup?|Brazil|England|West Germany|Italy
What is the capital of the Indian state or territory of Punjab?|Chandigarh|Jaipur|Dehradun|Amaravati
Who designed the national flag of India?|Pingali Venkayya|Mahatma Gandhi|Jawaharlal Nehru|Rabindranath Tagore
What is the square of 15?|225|226|224|235
What is the chemical formula of ethanol?|C2H5OH|H2O2|CaO|SO2
What does OTP stand for?|One Time Password|Subscriber Identity Module|National Aeronautics and Space Administration|Goods and Services Tax
Jallianwala Bagh massacre took place in which city?|Amritsar|Ludhiana|Delhi|Lahore
What is the chemical symbol for Potassium?|K|Ca|Hg|Co
Which animal is known as man's best friend?|Dog|Cat|Horse|Cow
Which is the largest mammal in the world?|Blue whale|African elephant|Giraffe|Hippopotamus
Dhyan Chand was a legend of which sport?|Hockey|Football|Cricket|Kabaddi
What is the capital of Brazil?|Brasilia|Buenos Aires|Montevideo|Suva
What comes next in the sequence 17, 20, 23, 26?|29|30|28|39
What does HDMI stand for?|High Definition Multimedia Interface|Solid State Drive|HyperText Markup Language|Automated Teller Machine
How many sides does a pentagon have?|5|6|12|8
Who wrote Train to Pakistan?|Khushwant Singh|Arundhati Roy|Bram Stoker|Charles Dickens
What is the chemical symbol for Antimony?|Sb|As|Li|F
What is 166 - 50?|116|117|115|126
What is 166 + 124?|290|291|289|300
What is the SI unit of illuminance?|lux|metre|candela|coulomb
What is the capital of Venezuela?|Caracas|Quito|Wellington|Madrid
Who wrote The God of Small Things?|Arundhati Roy|Chetan Bhagat|Oscar Wilde|Leo Tolstoy
Which insect produces honey?|Honeybee|Wasp|Ant|Butterfly
What is 51 divided by 3?|17|18|16|27
In which year was the Indian National Congress founded?|1885|1905|1919|1947
Who was the first Indian in space?|Rakesh Sharma|Kalpana Chawla|Sunita Williams|Ravish Malhotra
What is the SI unit of area?|square metre|metre per second|second|joule
Which is the hardest naturally occurring mineral?|Diamond|Quartz|Ruby|Topaz
On which continent is Brazil mainly located?|South America|Europe|Oceania|North America
What is the capital of the US state of Pennsylvania?|Harrisburg|Boston|Lincoln|Phoenix
India's Mars orbiter mission is also called what?|Mangalyaan|Chandrayaan|Gaganyaan|Aditya
What does QR (code) stand for?|Quick Response|High Definition Multimedia Interface|Universal Serial Bus|Global Positioning System
On which continent is Mexico mainly located?|North America|Asia|South America|Europe
What does USB stand for?|Universal Serial Bus|HyperText Markup Language|Automated Teller Machine|Portable Document Format
Which canal connects the Mediterranean Sea and the Red Sea?|Suez Canal|Panama Canal|Grand Canal|Kiel Canal
What is the chemical symbol for Chromium?|Cr|Ti|W|H
Which is the largest Indian state by area?|Rajasthan|Madhya Pradesh|Maharashtra|Uttar Pradesh
Usain Bolt is a famous athlete in which sport?|Sprinting|Swimming|Cycling|Gymnastics
In which country is Big Ben located?|United Kingdom|Italy|Brazil|Russia
What is the chemical symbol for Silver?|Ag|Au|Ni|U
What comes next in the sequence 22, 24, 26, 28?|30|31|29|40
On which continent is the Karakum Desert mainly located?|Asia|Africa|South America|Australia
Which team won the 1970 FIFA World Cup?|Brazil|West Germany|France|Argentina
What is the capital of Portugal?|Lisbon|London|Prague|Kyiv
In which country is Mount Kosciuszko located?|Australia|Kenya|United States|Slovenia
What is the chemical symbol for Platinum?|Pt|U|As|Li
What is the chemical formula of nitrogen gas?|N2|Cl2|CuSO4|CO2
In which country is the Terracotta Army located?|China|Russia|India|United States
Who was the first woman in space?|Valentina Tereshkova|Sally Ride|Kalpana Chawla|Mae Jemison
On which continent is Cuba mainly located?|North America|Europe|Oceania|South America
What is 130 divided by 10?|13|14|12|23
Who founded Amazon?|Jeff Bezos|Bill Gates|Steve Jobs|Larry Ellison
What sound does a cow make?|moo|baa|bray|roar
What is a young dog called?|puppy|kitten|duckling|fawn
How many sides does a quadrilateral have?|4|5|11|7
What is the capital of the US state of Montana?|Helena|Cheyenne|Atlanta|Saint Paul
Who is called the Nightingale of India?|Sarojini Naidu|Lata Mangeshkar|Indira Gandhi|Annie Besant
Which team won the 2015 Cricket World Cup?|Australia|England|Pakistan|West Indies
What is the capital of Hungary?|Budapest|Athens|Copenhagen|Bucharest
What is the national flower of India?|Lotus|Rose|Marigold|Jasmine
What is the chemical symbol for Lithium?|Li|Be|Ne|S
What is the capital of Iceland?|Reykjavik|Tallinn|Tirana|New Delhi
What is the capital of Kazakhstan?|Astana|Tashkent|Kuwait City|Addis Ababa
In which year did the Indian Premier League start?|2008|2005|2010|2012
What is the capital of the US state of Wisconsin?|Madison|Jefferson City|Tallahassee|Denver
On which continent is the Atacama Desert mainly located?|South America|North America|Australia|Africa
What is the smallest prime number?|2|1|3|5
What is the basic unit of life?|Cell|Atom|Tissue|Organ
Which part of the cell is called its powerhouse?|Mitochondria|Nucleus|Ribosome|Golgi body
What is the square of 24?|576|577|575|586
Who is credited with the practical helicopter?|Igor Sikorsky|John Logie Baird|Alexander Fleming|Tim Berners-Lee
Who founded the Indian National Army in its revived form in 1943?|Subhas Chandra Bose|Bhagat Singh|Chandrashekhar Azad|Veer Savarkar
How many stumps are there at one end in cricket?|3|2|4|1
In which country is Mount Kenya located?|Kenya|Morocco|New Zealand|Bulgaria
What is the chemical symbol for Gold?|Au|Hg|Co|Ra
What is a young cow called?|calf|lamb|caterpillar|cygnet
On which continent is Iceland mainly located?|Europe|Africa|Asia|North America
The dance form Bhangra is mainly associated with which Indian state?|Punjab|Gujarat|Kerala|Assam
Which strait separates India and Sri Lanka?|Palk Strait|Malacca Strait|Bering Strait|Gibraltar Strait
Which city hosted the 2016 Summer Olympics?|Rio de Janeiro|Paris|Amsterdam|Rome
What is the capital of the Indian state or territory of Haryana?|Chandigarh|Shimla|Imphal|Jaipur
Who is the head of state of India?|President|Prime Minister|Chief Justice|Vice President
Which city hosted the 1920 Summer Olympics?|Antwerp|Amsterdam|Rome|Los Angeles
On which continent is Chile mainly located?|South America|North America|Asia|Africa
Who wrote The Da Vinci Code?|Dan Brown|Rabindranath Tagore|R. K. Narayan|Paulo Coelho
Who wrote Five Point Someone?|Chetan Bhagat|Paulo Coelho|Arthur Conan Doyle|Fyodor Dostoevsky
What is 90 percent of 240?|216|217|215|226
What is 50 percent of 240?|120|121|119|130
Which is the smallest three-digit number?|100|101|99|111
What does IFSC stand for?|Indian Financial System Code|Light Emitting Diode|Quick Response|Read Only Memory
What is the chemical symbol for Uranium?|U|Ra|Se|Be
What is 170 divided by 10?|17|18|16|27
What is the capital of the Indian state or territory of Uttar Pradesh?|Lucknow|Dehradun|Amaravati|Gandhinagar
In which country is the Lotus Temple located?|India|Egypt|Italy|Jordan
What is the chemical symbol for Fluorine?|F|Ne|S|Cu
The dance form Yakshagana is mainly associated with which Indian state?|Karnataka|Kerala|Manipur|Assam
In which country is Mount Olympus located?|Greece|Italy|Iran|Russia
When did the Constitution of India come into force?|26 January 1950|15 August 1947|26 November 1949|1 January 1950
In which country is Petra located?|Jordan|Cambodia|South Africa|China
What is the capital of Ukraine?|Kyiv|Stockholm|Riga|Skopje
Which organ produces insulin?|Pancreas|Liver|Kidney|Spleen
When was the Constitution of India adopted?|26 November 1949|26 January 1950|15 August 1947|2 October 1949
What is 80 percent of 80?|64|65|63|74
Tea is commonly grown in which Indian state region?|Assam|Rajasthan|Punjab|Gujarat
What is the capital of Thailand?|Bangkok|Hanoi|Ulaanbaatar|Abu Dhabi
What is the capital of Cuba?|Havana|Kingston|Berlin|Amsterdam
What is the area of a circle with radius r?|Pi times r squared|2 times pi times r|Pi times r|R squared
On which continent is Panama mainly located?|North America|Africa|Asia|Europe
What is a young bear called?|cub|pup|kid|joey
What is the capital of the Indian state or territory of Karnataka?|Bengaluru|Thiruvananthapuram|Kohima|Hyderabad
On which continent is Colombia mainly located?|South America|Europe|Africa|Asia
What is the chemical formula of sodium bicarbonate (baking soda)?|NaHCO3|CH3COOH|O3|H2
How many Grand Slam tournaments are there in tennis each year?|4|2|3|5
Who wrote Hamlet?|William Shakespeare|Jane Austen|Herman Melville|Harper Lee
What is the capital of Saudi Arabia?|Riyadh|Abu Dhabi|Abuja|Tunis
What comes next in the sequence 19, 25, 31, 37?|43|44|42|53
What does URL stand for?|Uniform Resource Locator|Artificial Intelligence|Local Area Network|Indian Space Research Organisation
Deficiency of iron can cause which condition?|Anaemia|Scurvy|Rickets|Goitre
How many degrees are there in a straight angle?|180|90|270|360
What is the chemical symbol for Copper?|Cu|Zn|I|Ti
Which city hosted the 2012 Summer Olympics?|London|Rio de Janeiro|Antwerp|Melbourne
In which country is Mount Toubkal located?|Morocco|Turkey|Malaysia|Tanzania
Who wrote Harry Potter and the Philosopher's Stone?|J. K. Rowling|Dan Brown|Sarat Chandra Chattopadhyay|Chetan Bhagat
On which continent is Nepal mainly located?|Asia|Africa|Europe|South America
What is 14 x 15?|210|211|209|220
What does LED stand for?|Light Emitting Diode|Liquid Crystal Display|High Definition Multimedia Interface|Universal Serial Bus
What is the chemical symbol for Strontium?|Sr|W|H|N
Which team won the 1974 FIFA World Cup?|West Germany|Argentina|Brazil|Uruguay
What is the capital of the Indian state or territory of Meghalaya?|Shillong|Aizawl|Chennai|Leh
What sound does a owl make?|hoot|bray|roar|croak
Which city got India's first metro railway?|Kolkata|Delhi|Mumbai|Chennai
In which country is Aconcagua located?|Argentina|Australia|Italy|Armenia
Which is the smallest continent by land area?|Australia|Europe|Antarctica|South America
What is the capital of Nigeria?|Abuja|Nairobi|Tripoli|Harare
In which year did the United States declare independence?|1776|1789|1800|1865
What is James Bond's code number?|007|001|707|077
Who invented the computer mouse?|Douglas Engelbart|Alan Turing|Tim Berners-Lee|Steve Jobs
What comes next in the sequence 20, 24, 28, 32?|36|37|35|46
Who wrote The Adventures of Sherlock Holmes?|Arthur Conan Doyle|Bankim Chandra Chatterjee|Homer|Mark Twain
What does WWW stand for?|World Wide Web|National Aeronautics and Space Administration|Goods and Services Tax|Ribonucleic Acid
What is the capital of the Indian state or territory of Odisha?|Bhubaneswar|Chandigarh|Lucknow|Kavaratti
What is the chemical symbol for Silicon?|Si|P|Fe|Pb
Which team won the 1983 Cricket World Cup?|India|Australia|Sri Lanka|West Indies
How many players of one rugby union team are on the field?|15|11|13|7
Which tropic passes through India?|Tropic of Cancer|Tropic of Capricorn|Equator|Arctic Circle
What is the chemical formula of acetic acid?|CH3COOH|CaO|SO2|CH4
What is a young butterfly called?|caterpillar|joey|gosling|pup
Who wrote Alice's Adventures in Wonderland?|Lewis Carroll|Mark Twain|J. K. Rowling|Munshi Premchand
What does AI stand for?|Artificial Intelligence|Global Positioning System|Wide Area Network|World Health Organization
What is the capital of Sweden?|Stockholm|Oslo|Vilnius|Tokyo
What is the capital of the Indian state or territory of Puducherry?|Puducherry|Port Blair|Raipur|Bengaluru
The Davis Cup is associated with which sport?|Tennis|Badminton|Table tennis|Golf
Which planet has the most prominent ring system?|Saturn|Mars|Venus|Mercury
What is the currency of Colombia?|Peso|Krone|Taka|Dinar
Who is credited with the diesel engine?|Rudolf Diesel|Karl Benz|Michael Faraday|John Logie Baird
Which team won the 2006 FIFA World Cup?|Italy|Spain|Brazil|France
What is the currency of Vietnam?|Dong|Kyat|Krona|Dinar
What is 10 x 14?|140|141|139|150
Pele was a football legend from which country?|Brazil|Argentina|Uruguay|Chile
What is the chemical symbol for Cobalt?|Co|Mn|Ba|Cd
Who is credited with the telephone?|Alexander Graham Bell|Thomas Edison|Charles Darwin|Jonas Salk
What is the capital of the US state of Michigan?|Lansing|Saint Paul|Sacramento|Salem
What is 10 x 12?|120|121|119|130
On which continent is Nigeria mainly located?|Africa|North America|Asia|South America
What is the currency of Philippines?|Peso|Yen|Ruble|Baht
What does DNA stand for?|Deoxyribonucleic Acid|Ribonucleic Acid|Hard Disk Drive|HyperText Transfer Protocol
Which planet is 7th from the Sun?|Uranus|Neptune|Saturn|Mars
What is the capital of Russia?|Moscow|Kyiv|Tallinn|Tirana
What is the capital of the Indian state or territory of Manipur?|Imphal|Shillong|Gangtok|Kolkata
How many players of one team play in kabaddi?|7|5|6|9
What is the chemical formula of hydrochloric acid?|HCl|H2SO4|H2O2|CaO
What is 232 - 22?|210|211|209|220
What is the SI unit of pressure?|pascal|hertz|henry|metre
What is the currency of Mongolia?|Tugrik|Hryvnia|Krone|Taka
What is the capital of Slovakia?|Bratislava|Budapest|Oslo|Vilnius
Which planet is 3rd from the Sun?|Earth|Mars|Venus|Neptune
The first war of Indian independence began in which year?|1857|1757|1905|1942
Which body conducts elections in India?|Election Commission|Supreme Court|Parliament|NITI Aayog
What is the capital of the Indian state or territory of Tripura?|Agartala|Lucknow|Kavaratti|Panaji
Which team won the 1954 FIFA World Cup?|West Germany|Brazil|Italy|England
What is 88 divided by 11?|8|9|7|18
What is the cube of 7?|343|344|342|353
In The Lion King, what is the name of the lion cub?|Simba|Mufasa|Scar|Timon
What is the SI unit of electric potential (voltage)?|volt|ohm|cubic metre|ampere
Which team won the 1996 Cricket World Cup?|Sri Lanka|Australia|England|India
Which planet is 8th from the Sun?|Neptune|Mercury|Uranus|Jupiter
What is the capital of the Indian state or territory of Nagaland?|Kohima|Bhubaneswar|Agartala|Port Blair
What is 101 + 118?|219|220|218|229
How many days are there in a leap year?|366|365|364|367
What is 35 + 28?|63|64|62|73
What is the chemical formula of nitrous oxide?|N2O|H2O|NaCl|C6H12O6
Who wrote Moby Dick?|Herman Melville|Charlotte Bronte|George Orwell|Jawaharlal Nehru
What is the chemical symbol for Tin?|Sn|I|Ti|W
What does SIM stand for?|Subscriber Identity Module|Local Area Network|Indian Space Research Organisation|Permanent Account Number
How many states are there in India?|28|29|27|30
What comes next in the sequence 5, 17, 29, 41?|53|54|52|63
What is the chemical symbol for Carbon?|C|N|Al|K
What is the normal duration of a football match?|90 minutes|60 minutes|80 minutes|120 minutes
In which country is Mount Damavand located?|Iran|Armenia|United States|Greece
Who founded Facebook?|Mark Zuckerberg|Jack Dorsey|Kevin Systrom|Evan Spiegel
At what temperature does water freeze?|0 degrees Celsius|10 degrees Celsius|-10 degrees Celsius|5 degrees Celsius
What is 293 - 25?|268|269|267|278
What is the capital of Turkey?|Ankara|Moscow|Reykjavik|Belgrade
Who co-founded Google with Larry Page?|Sergey Brin|Elon Musk|Mark Zuckerberg|Jack Dorsey
Which blood group is called the universal donor?|O negative|AB positive|A positive|B negative
What is the SI unit of volume?|cubic metre|radian|kelvin|pascal
Which compound gives turmeric its yellow colour?|Curcumin|Capsaicin|Chlorophyll|Carotene
What is the currency of Saudi Arabia?|Riyal|Dirham|Cedi|Franc
What is India's country calling code?|+91|+92|+880|+1
What is the capital of Laos?|Vientiane|Kuala Lumpur|Tehran|Muscat
What is the capital of Zimbabwe?|Harare|Washington D.C.|Lima|Havana
Which crop is mainly a rabi crop in India?|Wheat|Rice|Maize in monsoon|Cotton in monsoon
What shape is the DNA molecule commonly described as?|Double helix|Single strand|Triple ring|Flat sheet
What is the square of 16?|256|257|255|266
What is the square of 21?|441|442|440|451
Who played Harry Potter in the films?|Daniel Radcliffe|Rupert Grint|Tom Felton|Elijah Wood
What is the chemical symbol for Mercury?|Hg|Pb|Mn|Ba
What is the SI unit of electric current?|ampere|kelvin|pascal|weber
What does GST stand for?|Goods and Services Tax|Permanent Account Number|Electrocardiogram|Central Processing Unit
What is the capital of the US state of Wyoming?|Cheyenne|Santa Fe|Raleigh|Madison
What is 40 percent of 80?|32|33|31|42
Which compound gives chillies their heat?|Capsaicin|Curcumin|Piperine|Caffeine
What is the capital of Morocco?|Rabat|Algiers|Luanda|Brasilia
What is the currency of Qatar?|Riyal|Pound|Rand|Krone
Which planet is called the Red Planet?|Mars|Venus|Jupiter|Mercury
What was the first artificial satellite launched into space?|Sputnik 1|Explorer 1|Aryabhata|Telstar
Which organs filter waste from the blood?|Kidneys|Lungs|Heart|Liver
What sound does a duck make?|quack|croak|chatter|neigh
The first Asian Games were held in which city?|New Delhi|Tokyo|Bangkok|Jakarta
Who was the first Prime Minister of India?|Jawaharlal Nehru|Lal Bahadur Shastri|Indira Gandhi|Sardar Patel
P. V. Sindhu is famous in which sport?|Badminton|Tennis|Table tennis|Squash
What is the pH value of a neutral solution?|7|0|1|14
What does SSD stand for?|Solid State Drive|Hard Disk Drive|HyperText Transfer Protocol|Personal Identification Number
What is 86 + 141?|227|228|226|237
In which country is the Acropolis of Athens located?|Greece|United Kingdom|Mexico|India
What does PAN stand for?|Permanent Account Number|Indian Financial System Code|Magnetic Resonance Imaging|Random Access Memory
Which team won the 1950 FIFA World Cup?|Uruguay|West Germany|Argentina|Brazil
What is 76 + 80?|156|157|155|166
What is a young frog called?|tadpole|caterpillar|cygnet|cub
What is the capital of Algeria?|Algiers|Tunis|Lusaka|Buenos Aires
Which city hosted the 1960 Summer Olympics?|Rome|Tokyo|Seoul|London
Which Indian state has the longest coastline?|Gujarat|Andhra Pradesh|Tamil Nadu|Kerala
Which canal connects the Atlantic and Pacific Oceans?|Panama Canal|Suez Canal|Kiel Canal|Corinth Canal
Who is credited with the movable-type printing press in Europe?|Johannes Gutenberg|Edward Jenner|Harry Brearley|Georg Ohm
Which mosquito spreads malaria?|Female Anopheles|Male Anopheles|Female Aedes|Male Culex
Who chaired the drafting committee of the Indian Constitution?|B. R. Ambedkar|Rajendra Prasad|Jawaharlal Nehru|Sardar Patel
Who is credited with the periodic table?|Dmitri Mendeleev|Tim Berners-Lee|Rudolf Diesel|James Chadwick
How many squares are there on a chessboard?|64|32|48|81
Who is credited with the first electric battery?|Alessandro Volta|Georg Ohm|Nicolaus Copernicus|Albert Einstein
What is the chemical formula of methane?|CH4|NH3|CaCO3|Cl2
What is the capital of the US state of Nevada?|Carson City|Denver|Juneau|Richmond
What was the first Indian talkie film?|Alam Ara|Raja Harishchandra|Devdas|Kisan Kanya
The Oscar awards are given for excellence in which field?|Films|Music|Literature|Theatre
What is the square of 19?|361|362|360|371
Who is credited with the improved steam engine?|James Watt|Johannes Gutenberg|Laszlo Biro|Alessandro Volta
On which continent is Madagascar mainly located?|Africa|South America|Asia|Europe
What is the capital of Spain?|Madrid|Lisbon|Warsaw|Moscow
On which continent is Canada mainly located?|North America|Asia|South America|Europe
What is a young wolf called?|pup|puppy|piglet|calf
What is the capital of Poland?|Warsaw|Prague|Kyiv|Tallinn
Which Indian state has the largest population?|Uttar Pradesh|Maharashtra|Bihar|West Bengal
Which country is the largest producer of milk in the world?|India|United States|China|Brazil
What is 120 + 144?|264|265|263|274
What is 136 divided by 8?|17|18|16|27
What is the capital of Iraq?|Baghdad|Riyadh|Cairo|Algiers
What is the capital of Iran?|Tehran|Baghdad|Sanaa|Rabat
What is the chemical symbol for Calcium?|Ca|Fe|Pb|Mn
Who wrote Dracula?|Bram Stoker|Oscar Wilde|Leo Tolstoy|Emily Bronte
What is the chemical formula of sodium hydroxide?|NaOH|CaCO3|Cl2|CuSO4
What is the SI unit of electric charge?|coulomb|volt|metre per second|second
Who is known as the Iron Man of India?|Sardar Vallabhbhai Patel|Jawaharlal Nehru|Lal Bahadur Shastri|B. R. Ambedkar
What is a young donkey called?|foal|calf|kitten|duckling
On which continent is the Antarctic polar desert mainly located?|Antarctica|Africa|Asia|South America
What is the capital of the US state of Missouri?|Jefferson City|Topeka|Albany|Salt Lake City
Zero is which type of number?|Neither positive nor negative|Positive|Negative|Prime
What does WAN stand for?|Wide Area Network|Portable Document Format|United Nations Educational Scientific and Cultural Organization|Light Emitting Diode
Who developed pasteurisation of milk?|Louis Pasteur|Alexander Fleming|Edward Jenner|Joseph Lister
Which city hosted the 1908 Summer Olympics?|London|Stockholm|Helsinki|Montreal
Who directed the film Sholay?|Ramesh Sippy|Yash Chopra|Raj Kapoor|Guru Dutt
What is the chemical symbol for Cadmium?|Cd|Bi|C|Mg
On which continent is Ecuador mainly located?|South America|North America|Europe|Africa
What is the capital of the US state of New Mexico?|Santa Fe|Juneau|Richmond|Jefferson City
Who played Gabbar Singh in Sholay?|Amjad Khan|Pran|Danny Denzongpa|Om Puri
What is the capital of Italy?|Rome|Madrid|Vienna|Ankara
Who is credited with the theory of relativity?|Albert Einstein|Isaac Newton|Edward Jenner|Harry Brearley
What is the capital of Libya?|Tripoli|Khartoum|Washington D.C.|Lima
What is the currency of Nigeria?|Naira|Shilling|Peso|Koruna
What is the capital of the Indian state or territory of Uttarakhand?|Dehradun|Kolkata|Itanagar|Chandigarh
Who created Star Wars?|George Lucas|Steven Spielberg|James Cameron|Peter Jackson
In which country is Mount Kilimanjaro located?|Tanzania|Turkey|Malaysia|India
In which country is the Gateway of India located?|India|France|China|Cambodia
Which vitamin deficiency can cause rickets?|Vitamin D|Vitamin C|Vitamin K|Vitamin E
What comes next in the sequence 30, 34, 38, 42?|46|47|45|56
What is the chemical symbol for Iodine?|I|Br|Pt|Sb
Who wrote 1984?|George Orwell|Aldous Huxley|A. P. J. Abdul Kalam|Vikram Seth
What is 40 percent of 200?|80|81|79|90
What is the approximate distance of a marathon?|42 kilometres|26 kilometres|32 kilometres|50 kilometres
What does GPS stand for?|Global Positioning System|Automated Teller Machine|Portable Document Format|United Nations Educational Scientific and Cultural Organization
What is 228 - 43?|185|186|184|195
Who co-founded Infosys and is known for it?|N. R. Narayana Murthy|Azim Premji|Ratan Tata|Mukesh Ambani
What is the chemical symbol for Sulfur?|S|Cl|Zn|I
What is the currency of Thailand?|Baht|Won|Dirham|Cedi
What sound does a lion make?|roar|trumpet|buzz|oink
In which year was the first iPhone launched?|2007|2005|2010|2012
Mary Kom is famous in which sport?|Boxing|Wrestling|Weightlifting|Judo
Which team won the 2002 FIFA World Cup?|Brazil|Italy|England|Germany
What does PDF stand for?|Portable Document Format|Short Message Service|Reserve Bank of India|Liquid Crystal Display
Which team won the 1934 FIFA World Cup?|Italy|Brazil|West Germany|Argentina
Where was Mahatma Gandhi born?|Porbandar|Ahmedabad|Rajkot|Surat
What comes next in the sequence 22, 31, 40, 49?|58|59|57|68
On which continent is the Kyzylkum Desert mainly located?|Asia|Antarctica|Africa|North America
What is the currency of Iran?|Rial|Dinar|Shilling|Peso
On which continent is the Sonoran Desert mainly located?|North America|Asia|Australia|Antarctica
What is 30 divided by 5?|6|7|5|16
Who is credited with the first powered aeroplane flight?|the Wright brothers|Alexander Fleming|Tim Berners-Lee|Rudolf Diesel
What is the currency of United Kingdom?|Pound Sterling|Taka|Dinar|Shilling
Which planet is 2nd from the Sun?|Venus|Earth|Mercury|Uranus
What is the capital of Mexico?|Mexico City|Brasilia|Quito|Wellington
In which country is Mount Fuji located?|Japan|Australia|Canada|Turkey
What is a young duck called?|duckling|chick|kit|cub
In which year was the United Nations founded?|1945|1919|1939|1950
Which team won the 1987 Cricket World Cup?|Australia|Pakistan|West Indies|India
What does SMS stand for?|Short Message Service|World Wide Web|Unified Payments Interface|Deoxyribonucleic Acid
On which continent is Poland mainly located?|Europe|Asia|Africa|North America
What is the currency of Kazakhstan?|Tenge|Som|Peso|Yuan
What is the capital of South Korea?|Seoul|Pyongyang|Naypyidaw|Manila
Who was the first President of India?|Rajendra Prasad|S. Radhakrishnan|Zakir Husain|V. V. Giri
What is the capital of the Indian state or territory of Andhra Pradesh?|Amaravati|Itanagar|Chandigarh|Mumbai
In which year did World War II end?|1945|1939|1941|1950
Which team won the 1979 Cricket World Cup?|West Indies|India|Australia|Pakistan
Who is credited with the first programmable computer concept?|Charles Babbage|Igor Sikorsky|the Wright brothers|Dmitri Mendeleev
In Roman numerals, what does C mean?|100|50|500|1000
Which team won the 2023 Cricket World Cup?|Australia|West Indies|India|Sri Lanka
Who is known as the father of Indian cinema?|Dadasaheb Phalke|Satyajit Ray|Raj Kapoor|V. Shantaram
What is 12 x 11?|132|133|131|142
What is the currency of South Africa?|Rand|Real|Zloty|Dong
What is 15 x 15?|225|226|224|235
Which team won the 2010 FIFA World Cup?|Spain|Germany|Uruguay|Argentina
What is the capital of the Indian state or territory of Andaman and Nicobar Islands?|Port Blair|Kavaratti|Panaji|Thiruvananthapuram
What is 156 divided by 12?|13|14|12|23
What is the capital of Ecuador?|Quito|Montevideo|Suva|Lisbon
What is the cube of 10?|1000|1001|999|1010
The Grammy Awards are given for excellence in which field?|Music|Films|Literature|Sports
Which is the smallest bone in the human body?|Stapes|Femur|Radius|Clavicle
What sound does a cat make?|meow|roar|croak|chatter
Who is credited with the discovery of radium?|Marie Curie|J. J. Thomson|Charles Babbage|Thomas Edison
What comes next in the sequence 6, 16, 26, 36?|46|47|45|56
What is a young elephant called?|calf|fawn|kitten|owlet
What does ECG stand for?|Electrocardiogram|Magnetic Resonance Imaging|Random Access Memory|Uniform Resource Locator
In which country is Hagia Sophia located?|Turkey|Spain|Singapore|Australia
On which date did India become independent?|15 August 1947|26 January 1950|15 August 1950|26 January 1947
In which country is Charminar located?|India|United States|Japan|Australia
Who is credited with the polio vaccine?|Jonas Salk|Alfred Nobel|J. J. Thomson|Charles Babbage
What is the chemical symbol for Magnesium?|Mg|Al|K|Au
What is 13 x 8?|104|105|103|114
Which city hosted the 1992 Summer Olympics?|Barcelona|Atlanta|Paris|Amsterdam
Which team won the 1992 Cricket World Cup?|Pakistan|Sri Lanka|England|Australia
Which planet is hottest in our solar system?|Venus|Mercury|Mars|Jupiter
On which continent is Vietnam mainly located?|Asia|Africa|North America|South America
On which continent is Zambia mainly located?|Africa|South America|Europe|North America
Which river is generally considered the longest in the world?|Nile|Amazon|Yangtze|Mississippi
What is the chemical symbol for Radium?|Ra|Ba|Cd|B
The dance form Ghoomar is mainly associated with which Indian state?|Rajasthan|Karnataka|Andhra Pradesh|Maharashtra
On which continent is Norway mainly located?|Europe|Africa|Asia|South America
What is a young horse called?|foal|calf|tadpole|owlet
What is the chemical formula of magnesium oxide?|MgO|ZnO|H2O|NaCl
At what age can a person vote in India?|18 years|16 years|21 years|25 years
Who wrote A Suitable Boy?|Vikram Seth|Khushwant Singh|Mary Shelley|Jane Austen
Which Indian island group lies in the Arabian Sea?|Lakshadweep|Andaman Islands|Nicobar Islands|Majuli
What is the capital of Nepal?|Kathmandu|Thimphu|Kuala Lumpur|Tehran
What is the approximate speed of light in vacuum?|300000 kilometres per second|30000 kilometres per second|150000 kilometres per second|1000000 kilometres per second
What is the capital of Denmark?|Copenhagen|Helsinki|Zagreb|Seoul
What is the capital of Norway?|Oslo|Copenhagen|Bucharest|Beijing
Which team won the 2022 FIFA World Cup?|Argentina|Uruguay|Brazil|Italy
What is the currency of China?|Yuan|Pound Sterling|Rial|Naira
Michael Phelps is famous in which sport?|Swimming|Athletics|Rowing|Diving
Who is credited with the first practical automobile?|Karl Benz|Laszlo Biro|Alessandro Volta|Johannes Kepler
What does CPU stand for?|Central Processing Unit|Random Access Memory|Uniform Resource Locator|Subscriber Identity Module
Which team won the 1986 FIFA World Cup?|Argentina|West Germany|Uruguay|France
The first train in India ran between Mumbai and which place?|Thane|Pune|Surat|Nashik
What is the SI unit of power?|watt|pascal|weber|lux
Which is the outermost layer of Earth?|Crust|Mantle|Outer core|Inner core
Which planet is 6th from the Sun?|Saturn|Uranus|Jupiter|Earth
Who is credited with stainless steel?|Harry Brearley|Marie Curie|Frederick Banting|Alexander Graham Bell
Which material is a good conductor of electricity?|Copper|Rubber|Wood|Plastic
What is the capital of Vietnam?|Hanoi|Phnom Penh|Astana|Doha
Which city hosted the 2024 Summer Olympics?|Paris|Athens|Los Angeles|Tokyo
What is the capital of Colombia?|Bogota|Caracas|Canberra|Rome
What is the capital of the Indian state or territory of Assam?|Dispur|Patna|Ranchi|Shillong
In which year was the Reserve Bank of India established?|1935|1947|1950|1969
What is the cube of 11?|1331|1332|1330|1341
What does RNA stand for?|Ribonucleic Acid|Electrocardiogram|Central Processing Unit|HyperText Transfer Protocol Secure
What is the currency of Uzbekistan?|Som|Tugrik|Peso|Pound Sterling
Which city hosted the 1900 Summer Olympics?|Paris|London|Munich|Antwerp
The Prime Meridian passes through which place in London?|Greenwich|Westminster|Camden|Heathrow
Who was the first Indian-born woman in space?|Kalpana Chawla|Sunita Williams|Valentina Tereshkova|Sally Ride
Which city hosted the 1896 Summer Olympics?|Athens|Paris|Berlin|Mexico City
How many players of one team are on the court in basketball?|5|6|7|11
What is the capital of the US state of California?|Sacramento|Austin|Carson City|Santa Fe
Which team won the 2018 FIFA World Cup?|France|Argentina|Brazil|Italy
What comes next in the sequence 13, 16, 19, 22?|25|26|24|35
What is the chemical symbol for Oxygen?|O|F|P|Fe
What is a young cat called?|kitten|foal|chick|kit
What is the chemical symbol for Aluminium?|Al|Si|Ca|Hg
What is the SI unit of force?|newton|joule|ohm|cubic metre
Who wrote Devdas?|Sarat Chandra Chattopadhyay|R. K. Narayan|Paulo Coelho|Arthur Conan Doyle
Which planet is 4th from the Sun?|Mars|Jupiter|Earth|Mercury
On which continent is Mongolia mainly located?|Asia|Oceania|Europe|Africa
Who wrote Crime and Punishment?|Fyodor Dostoevsky|Homer|Mark Twain|J. K. Rowling
How many sides does a triangle have?|3|4|10|6
Which country is the largest producer of coffee?|Brazil|Vietnam|Colombia|India
What is the currency of Bangladesh?|Taka|Baht|Riyal|Birr
What is the square of 7?|49|50|48|59
What comes next in the sequence 6, 8, 10, 12?|14|15|13|24
Who is credited with the laws of motion?|Isaac Newton|Charles Darwin|Jonas Salk|Marie Curie
What is the currency of Switzerland?|Franc|Krona|Rupiah|Som
Neeraj Chopra won Olympic gold in which sport?|Javelin throw|Shot put|Discus throw|Long jump
What sound does a frog make?|croak|buzz|oink|moo
Which team won the 1958 FIFA World Cup?|Brazil|Argentina|Spain|Italy
What is the chemical formula of glucose?|C6H12O6|C2H5OH|CH3COOH|O3
How many players of one team are on the court in volleyball?|6|5|7|9
What is 249 - 45?|204|205|203|214
What is the national bird of India?|Indian peacock|Great Indian bustard|House sparrow|Asian koel
What is the currency of Sweden?|Krona|Krone|Ringgit|Tugrik
Who is credited with the laws of planetary motion?|Johannes Kepler|Nicolaus Copernicus|Albert Einstein|Johannes Gutenberg
What is the chemical formula of ammonia?|NH3|NaCl|C6H12O6|NaHCO3
Which is the deepest lake in the world?|Lake Baikal|Lake Superior|Caspian Sea|Lake Victoria
The Cold War was mainly between the United States and which country?|Soviet Union|China|United Kingdom|Germany
What is 286 - 50?|236|237|235|246
In which country is the Statue of Liberty located?|United States|United Kingdom|Australia|Canada
Abhinav Bindra won Olympic gold in which sport?|Shooting|Archery|Boxing|Wrestling
What is the chemical symbol for Bromine?|Br|Ni|U|As
How many players of one team are on the field in field hockey?|11|9|7|5
Who was the first person to walk on the Moon?|Neil Armstrong|Buzz Aldrin|Yuri Gagarin|Michael Collins
In which country is Hawa Mahal located?|India|United Kingdom|Australia|Panama
What is the capital of Japan?|Tokyo|Beijing|Kathmandu|Vientiane
What is 178 - 30?|148|149|147|158
What is the currency of Turkey?|Lira|Rial|Naira|Real
What is the capital of the US state of Oregon?|Salem|Carson City|Santa Fe|Raleigh
In which country is Mount Musala located?|Bulgaria|Tanzania|Kenya|United States
Which is the largest organ of the human body?|Skin|Liver|Heart|Lung
In which country is Mount Aragats located?|Armenia|Slovenia|Argentina|Italy
In which country is the Great Wall located?|China|Japan|United Arab Emirates|Tanzania
What comes next in the sequence 5, 9, 13, 17?|21|22|20|31
What does RAM stand for?|Random Access Memory|Read Only Memory|Artificial Intelligence|Local Area Network
What sound does a elephant make?|trumpet|neigh|hiss|bark
What is the currency of Kenya?|Shilling|Birr|Sol|Forint
The dance form Kuchipudi is mainly associated with which Indian state?|Andhra Pradesh|Manipur|Assam|Uttar Pradesh
Cristiano Ronaldo plays football for which country?|Portugal|Spain|Brazil|Argentina
What is the currency of Iraq?|Dinar|Riyal|Birr|Sol
How many bones are there in an adult human body?|206|186|226|256
What is the chemical symbol for Chlorine?|Cl|Ar|Ag|Br
In which country is Mount Etna located?|Italy|Armenia|United States|New Zealand
What is a young goose called?|gosling|foal|puppy|piglet
Which city hosted the 1988 Summer Olympics?|Seoul|Barcelona|Rio de Janeiro|Antwerp
On which continent is the Simpson Desert mainly located?|Australia|South America|Asia|Africa
What is the capital of the Indian state or territory of Kerala?|Thiruvananthapuram|Bhopal|Bhubaneswar|Agartala
Who wrote Wuthering Heights?|Emily Bronte|Lewis Carroll|J. R. R. Tolkien|Mahatma Gandhi
What is the chemical symbol for Boron?|B|C|Mg|Ar
What is the capital of the US state of North Carolina?|Raleigh|Richmond|Jefferson City|Tallahassee
How many sides does a decagon have?|10|11|7|3
Which city hosted the 1996 Summer Olympics?|Atlanta|Sydney|Athens|Los Angeles
On which continent is Zimbabwe mainly located?|Africa|South America|Europe|North America
In binary, which two digits are used?|0 and 1|1 and 2|0 and 9|1 and 10
Which is the longest river in Europe?|Volga|Danube|Rhine|Thames
How many items are there in a dozen?|12|10|13|20
In which country is Chichen Itza located?|Mexico|China|India|France
How many sides does a hexagon have?|6|7|3|9
Ravi Shankar was famous for playing which instrument?|Sitar|Tabla|Flute|Veena
Which is the smallest Indian state by area?|Goa|Sikkim|Tripura|Nagaland
What is the capital of the US state of Iowa?|Des Moines|Sacramento|Salem|Cheyenne
Who wrote Godan?|Munshi Premchand|Sarat Chandra Chattopadhyay|Chetan Bhagat|Oscar Wilde
How many players of one team are on the field in football?|11|9|10|12
What is the capital of the US state of Colorado?|Denver|Salt Lake City|Honolulu|Harrisburg
Which is the fastest land animal?|Cheetah|Lion|Horse|Greyhound
What is 7 x 11?|77|78|76|87
Which city hosted the 1976 Summer Olympics?|Montreal|Moscow|Athens|Paris
What is a young lion called?|cub|calf|tadpole|pup
What is the capital of the Indian state or territory of Gujarat?|Gandhinagar|Chandigarh|Mumbai|Ranchi
Who was the first Governor-General of independent India?|Lord Mountbatten|C. Rajagopalachari|Rajendra Prasad|Jawaharlal Nehru
How many chambers does the human heart have?|4|2|3|5
On which continent is Philippines mainly located?|Asia|Africa|North America|South America
What is the chemical formula of oxygen gas?|O2|H2|HNO3|CO
What is the currency of Malaysia?|Ringgit|Dong|Hryvnia|Krone
Which country has the largest population today?|India|China|United States|Indonesia
What is the SI unit of temperature?|kelvin|mole|hertz|henry
What is the SI unit of mass?|kilogram|second|joule|ohm
Which is the largest hot desert in the world?|Sahara|Gobi|Thar|Kalahari
What is the currency of Peru?|Sol|Franc|Leu|Tenge
The dance form Kathakali is mainly associated with which Indian state?|Kerala|Tamil Nadu|Assam|Karnataka
Zakir Hussain was famous for playing which instrument?|Tabla|Sitar|Harmonium|Mridangam
What is the chemical symbol for Bismuth?|Bi|H|N|Al
Who created the C programming language?|Dennis Ritchie|Bjarne Stroustrup|Guido van Rossum|James Gosling
In which country is Christ the Redeemer located?|Brazil|Peru|Greece|Germany
Which team won the 2019 Cricket World Cup?|England|Australia|Sri Lanka|West Indies
What sound does a dog make?|bark|meow|quack|howl
What is the currency of Indonesia?|Rupiah|Ringgit|Tugrik|Peso
What is 245 - 15?|230|231|229|240
How many sides does a nonagon have?|9|10|6|12
Which river is a major tributary of the Ganga?|Yamuna|Godavari|Narmada|Krishna
What is the capital of Uruguay?|Montevideo|Asuncion|Port Moresby|London
What is a young sheep called?|lamb|kid|joey|gosling
What is the currency of Romania?|Leu|Rupiah|Som|Peso
What is the capital of Paraguay?|Asuncion|Havana|Paris|Dublin
Which city hosted the 1980 Summer Olympics?|Moscow|Los Angeles|Beijing|London
Which team won the 1930 FIFA World Cup?|Uruguay|Italy|England|West Germany
What sound does a monkey make?|chatter|oink|moo|hoot
India's national anthem was written by whom?|Rabindranath Tagore|Bankim Chandra Chatterjee|Sarojini Naidu|Muhammad Iqbal
Which gas makes up most of Earth's atmosphere?|Nitrogen|Oxygen|Carbon dioxide|Argon
What is the chemical formula of zinc oxide?|ZnO|CuSO4|CO2|HCl
What is the chemical formula of copper sulfate?|CuSO4|KMnO4|O2|H2SO4
Iodised salt helps prevent which problem?|Goitre|Anaemia|Scurvy|Rickets
What is the capital of Angola?|Luanda|Lusaka|Buenos Aires|Montevideo
What is the capital of Myanmar?|Naypyidaw|Bangkok|Singapore|Riyadh
What is the capital of the US state of Hawaii?|Honolulu|Springfield|Boston|Lincoln
Where is the headquarters of WHO?|Geneva|New York City|Paris|Vienna
The French Open tennis is played on which surface?|Clay|Grass|Hard court|Wood
How many overs does each team get in a T20 cricket match?|20|10|25|50
What is a young chicken called?|chick|tadpole|owlet|cub
Who co-founded Microsoft with Bill Gates?|Paul Allen|Steve Jobs|Larry Page|Jeff Bezos
What does UNESCO stand for?|United Nations Educational Scientific and Cultural Organization|Reserve Bank of India|Liquid Crystal Display|High Definition Multimedia Interface
Which city hosted the 2004 Summer Olympics?|Athens|Beijing|London|Rio de Janeiro
How many sides does a octagon have?|8|9|5|11
Who wrote The Guide?|R. K. Narayan|Salman Rushdie|Gabriel Garcia Marquez|Bankim Chandra Chatterjee
Which city hosted the 1972 Summer Olympics?|Munich|Montreal|Sydney|Athens
Who captained India to win the 2011 Cricket World Cup?|MS Dhoni|Sourav Ganguly|Rahul Dravid|Virat Kohli
What is the capital of Austria?|Vienna|Warsaw|Moscow|Reykjavik
In which country is Mount Kinabalu located?|Malaysia|Indonesia|Japan|Morocco
What does RBI stand for?|Reserve Bank of India|Unified Payments Interface|Deoxyribonucleic Acid|Solid State Drive
What does LAN stand for?|Local Area Network|Wide Area Network|World Health Organization|Indian Financial System Code
On which continent is Kenya mainly located?|Africa|South America|Europe|Oceania
On which continent is Egypt mainly located?|Africa|North America|Asia|South America
In which country is the Sagrada Familia located?|Spain|Germany|India|Panama
What is the SI unit of magnetic flux?|weber|henry|metre|candela
Which is the largest continent by area?|Asia|Africa|North America|Europe
Which is the lower house of India's Parliament?|Lok Sabha|Rajya Sabha|Vidhan Sabha|Gram Sabha
What is the capital of Canada?|Ottawa|Mexico City|Caracas|Canberra
In which country is the Panama Canal located?|Panama|Egypt|Jordan|United States
Which is the largest island in the world?|Greenland|New Guinea|Borneo|Madagascar
Who was the first human in space?|Yuri Gagarin|Neil Armstrong|Alan Shepard|John Glenn
What is the capital of Serbia?|Belgrade|Tirana|New Delhi|Bangkok
Who is credited with the discovery of the electron?|J. J. Thomson|James Chadwick|Igor Sikorsky|the Wright brothers
What is 40 percent of 400?|160|161|159|170
What comes next in the sequence 11, 15, 19, 23?|27|28|26|37
In Roman numerals, what does M mean?|1000|500|100|10000
The Dandi March was against which tax?|Salt tax|Land tax|Income tax|Customs duty
What is the capital of the US state of Virginia?|Richmond|Harrisburg|Topeka|Albany
What is the cube of 14?|2744|2745|2743|2754
Where is the headquarters of FIFA?|Zurich|London|Paris|New York City
Which spice is known as the king of spices?|Black pepper|Turmeric|Cardamom|Cinnamon
Who is credited with the heliocentric model of the solar system?|Nicolaus Copernicus|Alexander Graham Bell|Isaac Newton|Edward Jenner
What is the capital of Philippines?|Manila|Singapore|Riyadh|Cairo
The French Revolution began in which year?|1789|1776|1917|1848
What is the SI unit of frequency?|hertz|coulomb|square metre|kilogram
Who wrote The Discovery of India?|Jawaharlal Nehru|A. P. J. Abdul Kalam|Vikram Seth|Ernest Hemingway
Which team won the 1998 FIFA World Cup?|France|Brazil|Uruguay|Spain
What is 177 + 126?|303|304|302|313
What is the capital of France?|Paris|Berlin|Amsterdam|Budapest
Who created the Python programming language?|Guido van Rossum|James Gosling|Bjarne Stroustrup|Dennis Ritchie
On which continent is the Patagonian Desert mainly located?|South America|North America|Australia|Asia
What is the chemical formula of hydrogen gas?|H2|CH4|NaOH|N2
What is the currency of Cambodia?|Riel|Tenge|Peso|Yen
What is the capital of Malaysia?|Kuala Lumpur|Manila|Baghdad|Sanaa
Which planet is 1st from the Sun?|Mercury|Venus|Neptune|Saturn
What is the SI unit of electric resistance?|ohm|farad|radian|kelvin
Which team won the 1966 FIFA World Cup?|England|Brazil|France|Argentina
On which continent is Morocco mainly located?|Africa|Asia|North America|South America
What is the chemical symbol for Beryllium?|Be|B|Na|Cl
What is 15 x 4?|60|61|59|70
What does HTTP stand for?|HyperText Transfer Protocol|HyperText Transfer Protocol Secure|One Time Password|World Wide Web
What is the cube of 4?|64|65|63|74
What is the sum of interior angles in a quadrilateral?|360 degrees|180 degrees|270 degrees|540 degrees
What is 20 percent of 160?|32|33|31|42
What is the capital of the Indian state or territory of Himachal Pradesh?|Shimla|Ranchi|Shillong|Gangtok
What is the capital of the US state of Minnesota?|Saint Paul|Madison|Austin|Carson City
What is the capital of the Indian state or territory of Jharkhand?|Ranchi|Bengaluru|Aizawl|Chennai
On which continent is Ireland mainly located?|Europe|South America|Asia|Africa
What is the chemical symbol for Iron?|Fe|Cu|Sn|Cr
Which ocean is the smallest?|Arctic Ocean|Indian Ocean|Atlantic Ocean|Southern Ocean
What comes next in the sequence 3, 6, 9, 12?|15|16|14|25
The Cannes Film Festival is held in which country?|France|Italy|Germany|Spain
What is the chemical symbol for Nickel?|Ni|Co|Ra|Se
Which team won the 1978 FIFA World Cup?|Argentina|Italy|West Germany|England
Viswanathan Anand is famous in which game?|Chess|Carrom|Bridge|Snooker
Where is the headquarters of ISRO?|Bengaluru|New Delhi|Hyderabad|Chennai
Which team won the 1990 FIFA World Cup?|West Germany|Brazil|France|Italy
What does ATM stand for?|Automated Teller Machine|Personal Identification Number|Short Message Service|Reserve Bank of India
What is the capital of Romania?|Bucharest|Zagreb|Seoul|Thimphu
What is the currency of Ethiopia?|Birr|Cedi|Franc|Leu
What is the capital of the US state of Idaho?|Boise|Helena|Columbus|Lansing
Which is the largest planet in our solar system?|Jupiter|Saturn|Neptune|Earth
What is the capital of Uzbekistan?|Tashkent|Tehran|Muscat|Accra
What is 40 percent of 240?|96|97|95|106
Who wrote The Great Gatsby?|F. Scott Fitzgerald|Harper Lee|Rabindranath Tagore|R. K. Narayan
What is the capital of the Indian state or territory of West Bengal?|Kolkata|Leh|Dispur|Shimla
How many sides does a undecagon have?|11|12|8|4
What does ROM stand for?|Read Only Memory|Universal Serial Bus|Global Positioning System|Wide Area Network
In which country is Mount Denali located?|United States|Argentina|Italy|Iran
What is the square of 11?|121|122|120|131
What is the SI unit of energy?|joule|watt|farad|radian
On which continent is Fiji mainly located?|Oceania|Europe|Asia|South America
What is the capital of the US state of New York?|Albany|Phoenix|Boise|Springfield
What is the SI unit of inductance?|henry|square metre|kilogram|newton
What is the capital of Cambodia?|Phnom Penh|Vientiane|Tashkent|Kuwait City
How many sides does a heptagon have?|7|8|4|10
Which city hosted the 1936 Summer Olympics?|Berlin|London|Munich|Atlanta
In which country is the Pyramids of Giza located?|Egypt|China|Cambodia|South Africa
What is the currency of Chile?|Peso|Pound Sterling|Rial|Dinar
What is the capital of the Indian state or territory of Chhattisgarh?|Raipur|Panaji|Thiruvananthapuram|Kohima
What is the national tree of India?|Banyan|Neem|Peepal|Mango
In which country is the Eiffel Tower located?|France|United States|Japan|United Arab Emirates
The Battle of Plassey was fought in which year?|1757|1764|1857|1526
What is a young goat called?|kid|piglet|calf|foal
In which country is the Suez Canal located?|Egypt|France|China|Cambodia
What is the normal human body temperature in Celsius, approximately?|37 degrees|35 degrees|39 degrees|40 degrees
What is 93 - 31?|62|63|61|72
Bitcoin was created by a person or group using which name?|Satoshi Nakamoto|Elon Musk|Vitalik Buterin|Nick Szabo
What is 16 x 12?|192|193|191|202
Which blood cells carry oxygen?|Red blood cells|White blood cells|Platelets|Plasma cells
On which continent is France mainly located?|Europe|Oceania|Asia|South America
Which bird is the largest in the world?|Ostrich|Emu|Albatross|Peacock
What is the capital of Peru?|Lima|Bogota|Kingston|Berlin
Which city hosted the 1952 Summer Olympics?|Helsinki|Melbourne|Moscow|Athens
Which team won the 1982 FIFA World Cup?|Italy|Argentina|Spain|Brazil
What sound does a snake make?|hiss|hoot|meow|quack
What is 50 percent of 40?|20|21|19|30
What is a young fox called?|kit|owlet|cub|calf
What is the currency of Algeria?|Dinar|Won|Dirham|Yuan
On which continent is Peru mainly located?|South America|Africa|Europe|North America
On which continent is the Thar Desert mainly located?|Asia|Africa|Australia|South America
What is the sum of angles in a triangle?|180 degrees|90 degrees|270 degrees|360 degrees
How many sides does a dodecagon have?|12|3|9|5
What is 17 + 85?|102|103|101|112
Hariprasad Chaurasia is famous for playing which instrument?|Bansuri flute|Sitar|Tabla|Veena
What is 13 x 5?|65|66|64|75
Which is the upper house of India's Parliament?|Rajya Sabha|Lok Sabha|Lok Adalat|NITI Aayog
What is 189 - 43?|146|147|145|156
At sea level, at what temperature does water boil?|100 degrees Celsius|90 degrees Celsius|80 degrees Celsius|120 degrees Celsius
Who is known as the Flying Sikh?|Milkha Singh|Dhyan Chand|P. T. Usha|Balbir Singh
How many Union Territories are there in India?|8|7|9|6
What is the capital of Finland?|Helsinki|Reykjavik|Belgrade|Pyongyang
What is the capital of the US state of Washington?|Olympia|Salem|Cheyenne|Atlanta
What is the chemical formula of carbon monoxide?|CO|N2|ZnO|H2O
On which continent is New Zealand mainly located?|Oceania|Europe|Africa|Asia
What is the currency of South Korea?|Won|Ruble|Riyal|Dirham
Which is the largest bone in the human body?|Femur|Humerus|Tibia|Skull
What is 33 divided by 3?|11|12|10|21
Who is credited with dynamite?|Alfred Nobel|Rudolf Diesel|James Chadwick|Igor Sikorsky
In which country is the Kremlin located?|Russia|Greece|Germany|India
In which country is Mount Rainier located?|United States|New Zealand|Bulgaria|Australia
What is the national fruit of India?|Mango|Banana|Apple|Orange
Which is the highest mountain above sea level?|Mount Everest|K2|Kangchenjunga|Makalu
What is the chemical formula of hydrogen peroxide?|H2O2|CO|MgO|N2O
What is the capital of Australia?|Canberra|Wellington|Madrid|Vienna
What is the SI unit of capacitance?|farad|weber|lux|mole
The dance form Manipuri is mainly associated with which Indian state?|Manipur|Kerala|Rajasthan|Odisha
On which continent is Finland mainly located?|Europe|Asia|South America|Africa
Who is credited with the ballpoint pen?|Laszlo Biro|Harry Brearley|Georg Ohm|Nicolaus Copernicus
In Roman numerals, what does X mean?|10|5|50|100
What sound does a pig make?|oink|bark|baa|bray
What is the capital of Qatar?|Doha|Kuwait City|Addis Ababa|Khartoum
How many years are there in a century?|100|10|50|1000
On which continent is Ethiopia mainly located?|Africa|South America|Asia|Europe
On which continent is the Kalahari Desert mainly located?|Africa|North America|South America|Asia
Which team won the 1975 Cricket World Cup?|West Indies|Australia|England|Sri Lanka
What is the capital of Singapore?|Singapore|Ulaanbaatar|Abu Dhabi|Abuja
What is the chemical symbol for Barium?|Ba|Sr|Bi|C
What is the chemical formula of sulfur dioxide?|SO2|N2O|NH3|CaCO3
What is the chemical formula of water?|H2O|CO2|HCl|C2H5OH
In which country is Mount Vesuvius located?|Italy|United States|Slovenia|Argentina
What is 80 percent of 240?|192|193|191|202
What is the capital of the Indian state or territory of Lakshadweep?|Kavaratti|Amaravati|Gandhinagar|Bhopal
Camels store what in their humps?|Fat|Water|Food|Air
Who is credited with the discovery of penicillin?|Alexander Fleming|Wilhelm Roentgen|James Watt|Karl Benz
On which continent is Uruguay mainly located?|South America|North America|Africa|Europe
How many hearts does an octopus have?|3|1|2|4
What is the capital of Yemen?|Sanaa|Cairo|Algiers|Luanda
Which layer protects Earth from most ultraviolet rays?|Ozone layer|Troposphere|Ionosphere|Exosphere
Who is the founder of SpaceX?|Elon Musk|Jeff Bezos|Richard Branson|Bill Gates
How many rings are there in the Olympic symbol?|5|4|6|7
Lionel Messi plays football for which country?|Argentina|Brazil|Spain|Portugal
In which country is Mount Rinjani located?|Indonesia|Iran|Russia|Turkey
How many holes are there on a standard golf course?|18|9|12|24
Which instrument is used to measure earthquakes?|Seismometer|Barometer|Thermometer|Altimeter
What is the capital of Argentina?|Buenos Aires|Santiago|Asuncion|Port Moresby
What is the national animal of India?|Bengal tiger|Asiatic lion|Indian elephant|Leopard
What is the currency of Russia?|Ruble|Lira|Pound|Rand
What is the currency of Ghana?|Cedi|Dirham|Krona|Rupiah
How many spokes are there in the Ashoka Chakra on India's flag?|24|12|16|32
The Durand Cup is associated with which sport?|Football|Cricket|Hockey|Badminton
In which country is the Sydney Opera House located?|Australia|Brazil|Russia|Spain
What is 63 divided by 9?|7|8|6|17
What is the capital of the Indian state or territory of Mizoram?|Aizawl|Kohima|Hyderabad|Puducherry
The dance form Lavani is mainly associated with which Indian state?|Maharashtra|Assam|Uttar Pradesh|Punjab
What is molten rock below Earth's surface called?|Magma|Lava|Ash|Basalt
The film Dangal is based on which sport?|Wrestling|Boxing|Kabaddi|Weightlifting
On which continent is the Great Victoria Desert mainly located?|Australia|Africa|Asia|North America
How many legs does an insect have?|6|8|4|10
In which country is the Colosseum located?|Italy|India|Peru|Greece
What is 246 - 29?|217|218|216|227
What is the cube of 12?|1728|1729|1727|1738
Which city hosted the 2000 Summer Olympics?|Sydney|Athens|Paris|Berlin
How long does Earth take to rotate once on its axis, approximately?|24 hours|12 hours|365 days|30 days
On which continent is Thailand mainly located?|Asia|South America|Africa|Oceania
What sound does a wolf make?|howl|chatter|neigh|hiss
What does PIN stand for?|Personal Identification Number|One Time Password|World Wide Web|Unified Payments Interface
What is the capital of Pakistan?|Islamabad|Dhaka|Phnom Penh|Astana
What is 252 - 49?|203|204|202|213
What does MRI stand for?|Magnetic Resonance Imaging|Quick Response|Read Only Memory|Artificial Intelligence
What is the chemical formula of chlorine gas?|Cl2|NaHCO3|KMnO4|O2
What is the chemical symbol for Zinc?|Zn|Ag|Br|Pt
What does HTTPS stand for?|HyperText Transfer Protocol Secure|Uniform Resource Locator|Subscriber Identity Module|National Aeronautics and Space Administration
What is the square of 23?|529|530|528|539
What is the capital of Greece?|Athens|Ankara|Helsinki|Zagreb
Which team won the 1994 FIFA World Cup?|Brazil|France|Argentina|Italy
What is the capital of the Indian state or territory of Ladakh?|Leh|Puducherry|Patna|Ranchi
In which country is Mount Ararat located?|Turkey|Greece|Indonesia|Japan
What is 75 percent of 120?|90|91|89|100
What does HTML stand for?|HyperText Markup Language|HyperText Transfer Protocol|Personal Identification Number|Short Message Service
Which bird is a symbol of New Zealand and cannot fly?|Kiwi|Emu|Penguin|Cassowary
What was the first Indian feature film?|Raja Harishchandra|Alam Ara|Mother India|Pather Panchali
What is 19 x 13?|247|248|246|257
The dance form Odissi is mainly associated with which Indian state?|Odisha|Andhra Pradesh|Maharashtra|Tamil Nadu
What is the capital of the Indian state or territory of Sikkim?|Gangtok|Chennai|Leh|Dispur
What is the currency of Japan?|Yen|Yuan|Lira|Pound
What is the SI unit of time?|second|ampere|watt|farad
Who wrote The Alchemist?|Paulo Coelho|Gabriel Garcia Marquez|Bankim Chandra Chatterjee|Homer
The Ranji Trophy is associated with which sport?|Cricket|Football|Hockey|Kabaddi
What is the chemical symbol for Helium?|He|Li|F|P
Which company makes the Safari browser?|Apple|Google|Microsoft|Opera
Android operating system is developed by which company?|Google|Apple|Microsoft|Samsung
Which part of the eye detects light and forms images?|Retina|Cornea|Iris|Pupil
What is 236 - 31?|205|206|204|215
Who created the Linux kernel?|Linus Torvalds|Bill Gates|Steve Jobs|Dennis Ritchie
Which crop is mainly a kharif crop in India?|Rice|Wheat|Mustard|Barley
Which ocean is the largest?|Pacific Ocean|Atlantic Ocean|Indian Ocean|Arctic Ocean
What sound does a donkey make?|bray|howl|trumpet|buzz
What is 45 divided by 9?|5|6|4|15
How many degrees are there in a right angle?|90|45|180|360
Who wrote Frankenstein?|Mary Shelley|Bram Stoker|Charles Dickens|Charlotte Bronte
In which country is Aoraki Mount Cook located?|New Zealand|Malaysia|Tanzania|Kenya
What is the chemical symbol for Phosphorus?|P|S|Cu|Sn
Who is credited with Ohm's law?|Georg Ohm|Frederick Banting|Alexander Graham Bell|Isaac Newton
On which continent is the Arabian Desert mainly located?|Asia|Australia|Antarctica|Africa
In which country is the CN Tower located?|Canada|Russia|Spain|Singapore
What is 9 x 8?|72|73|71|82
Pizza originated in which country?|Italy|France|United States|Greece
Which mammal can fly?|Bat|Sparrow|Owl|Penguin
On which continent is Argentina mainly located?|South America|Europe|North America|Oceania
Who wrote Pride and Prejudice?|Jane Austen|Charles Dickens|Charlotte Bronte|George Orwell
What is the currency of Poland?|Zloty|Koruna|Kyat|Krona
What is the cube of 8?|512|513|511|522
Chocolate is made from which beans?|Cocoa beans|Coffee beans|Soybeans|Vanilla beans
Who directed the film Titanic?|James Cameron|Steven Spielberg|Christopher Nolan|Ridley Scott
What does LCD stand for?|Liquid Crystal Display|Deoxyribonucleic Acid|Solid State Drive|HyperText Markup Language
What is a young kangaroo called?|joey|calf|foal|puppy
What is the capital of Bhutan?|Thimphu|Naypyidaw|Manila|Baghdad
What is the capital of the Indian state or territory of Goa?|Panaji|Gandhinagar|Bhopal|Bhubaneswar
In Frozen, which character has ice powers?|Elsa|Anna|Olaf|Kristoff
How many arms does an octopus have?|8|6|10|4
Sushi is a famous dish from which country?|Japan|China|Thailand|Korea
What is the capital of Jamaica?|Kingston|Canberra|Rome|Brussels
What is the capital of Sudan?|Khartoum|Dodoma|Ottawa|Bogota
The diameter of a circle is how many times its radius?|2 times|3 times|Half|4 times
What does WHO stand for?|World Health Organization|United Nations Educational Scientific and Cultural Organization|Light Emitting Diode|Quick Response
What is 178 + 74?|252|253|251|262
What is 262 - 12?|250|251|249|260
What is the chemical symbol for Argon?|Ar|K|Au|Ni
What is the chemical formula of potassium permanganate?|KMnO4|O3|H2|HNO3
Which city hosted the 2008 Summer Olympics?|Beijing|London|Stockholm|Helsinki
What does ISRO stand for?|Indian Space Research Organisation|World Health Organization|Indian Financial System Code|Magnetic Resonance Imaging
A. R. Rahman won Oscars for music in which film?|Slumdog Millionaire|Lagaan|Roja|Bombay
Who is credited with the World Wide Web?|Tim Berners-Lee|James Watt|Karl Benz|Michael Faraday
What is 75 + 18?|93|94|92|103
On which continent is Spain mainly located?|Europe|Asia|South America|Oceania
Where is the headquarters of the ICC?|Dubai|London|Mumbai|Sydney
What is the SI unit of luminous intensity?|candela|newton|volt|metre per second
What is the chemical formula of carbon dioxide?|CO2|O2|H2SO4|H2O2
What is 60 divided by 12?|5|6|4|15
Which team won the 1999 Cricket World Cup?|Australia|West Indies|India|Pakistan
What is 115 + 61?|176|177|175|186
On which continent is Iraq mainly located?|Asia|Europe|Africa|South America
Who wrote Brave New World?|Aldous Huxley|J. R. R. Tolkien|Mahatma Gandhi|Khushwant Singh
What is the approximate value of pi?|3.14|2.14|3.41|4.13
What is the capital of the US state of Georgia?|Atlanta|Raleigh|Madison|Austin
Which team won the 1938 FIFA World Cup?|Italy|Uruguay|West Germany|France
What is 173 + 38?|211|212|210|221
What is the capital of Fiji?|Suva|Port Moresby|London|Prague
Which force pulls objects towards Earth?|Gravity|Magnetism|Friction|Inertia
Who wrote My Experiments with Truth?|Mahatma Gandhi|Munshi Premchand|Arundhati Roy|Bram Stoker
Which organ produces bile?|Liver|Gallbladder|Stomach|Pancreas
What is the capital of the Indian state or territory of Maharashtra?|Mumbai|Imphal|Jaipur|Dehradun
What is the capital of the US state of Massachusetts?|Boston|Lansing|Des Moines|Olympia
What is the chemical formula of sulfuric acid?|H2SO4|HNO3|CO|MgO
Which is the deepest ocean trench?|Mariana Trench|Tonga Trench|Java Trench|Puerto Rico Trench
What is the capital of Papua New Guinea?|Port Moresby|Paris|Dublin|Bratislava
What is the capital of Kuwait?|Kuwait City|Muscat|Accra|Dodoma
How many digits are there in an Indian PIN code?|6|5|7|4
What is the capital of the US state of Kansas?|Topeka|Lincoln|Phoenix|Boise
Which vitamin is produced in the skin with sunlight?|Vitamin D|Vitamin A|Vitamin B12|Vitamin C
What is the chemical symbol for Arsenic?|As|Se|Be|Ne
In which country is the Golden Temple located?|India|Australia|Italy|Brazil
Who wrote Vande Mataram (song)?|Bankim Chandra Chatterjee|William Shakespeare|Miguel de Cervantes|F. Scott Fitzgerald
Which city hosted the 1932 Summer Olympics?|Los Angeles|Berlin|Mexico City|Barcelona
What is the currency of Kuwait?|Dinar|Yen|Ruble|Riyal
What is the capital of Latvia?|Riga|Vilnius|Tokyo|Dhaka
On which continent is the Sahara Desert mainly located?|Africa|Asia|North America|Australia
What is the capital of Kenya?|Nairobi|Addis Ababa|Khartoum|Washington D.C.
Which is the largest lizard in the world?|Komodo dragon|Iguana|Monitor lizard of India|Gila monster
What is 20 percent of 120?|24|25|23|34
Bismillah Khan was famous for playing which instrument?|Shehnai|Flute|Sarod|Violin
Where is the Supreme Court of India located?|New Delhi|Mumbai|Kolkata|Chennai
In which country is Machu Picchu located?|Peru|Jordan|United Kingdom|Mexico
What is the currency of Egypt?|Pound|Naira|Real|Zloty
In which country is the Great Barrier Reef located?|Australia|Panama|India|Peru
In which country is Stonehenge located?|United Kingdom|South Africa|China|India
In which country is Mount Triglav located?|Slovenia|Bulgaria|Australia|Italy
What is the capital of Ghana?|Accra|Rabat|Kampala|Mexico City
What is the capital of the US state of Arizona?|Phoenix|Olympia|Helena|Columbus
Which team won the 2007 Cricket World Cup?|Australia|India|England|West Indies
What is the chemical formula of calcium carbonate?|CaCO3|C6H12O6|NaHCO3|KMnO4
What is the capital of Oman?|Muscat|Sanaa|Rabat|Kampala
What is the capital of the Indian state or territory of Telangana?|Hyderabad|Agartala|Port Blair|Raipur
What is the chemical symbol for Neon?|Ne|Na|Cl|Zn
What is the chemical symbol for Nitrogen?|N|O|Si|Ca
Which planet is 5th from the Sun?|Jupiter|Saturn|Mars|Venus
Which acid is found in lemon juice?|Citric acid|Acetic acid|Hydrochloric acid|Sulfuric acid
What is the capital of Albania?|Tirana|Skopje|Islamabad|Hanoi
Which country is home to the kangaroo?|Australia|South Africa|Brazil|India
What is 135 divided by 15?|9|10|8|19
What is 17 + 117?|134|135|133|144
What is the capital of Egypt?|Cairo|Abuja|Tunis|Lusaka
What is the capital of Ethiopia?|Addis Ababa|Accra|Dodoma|Ottawa
What is the capital of Mongolia?|Ulaanbaatar|Astana|Doha|Nairobi
Chandrayaan-3 landed near which part of the Moon in 2023?|The south pole|The north pole|The equator|The far side centre
Which city hosted the 1912 Summer Olympics?|Stockholm|Antwerp|Melbourne|Moscow
What is a young owl called?|owlet|cygnet|cub|lamb
Who is credited with the practical incandescent light bulb?|Thomas Edison|the Wright brothers|Dmitri Mendeleev|Alfred Nobel
Who wrote Gitanjali?|Rabindranath Tagore|Jawaharlal Nehru|Salman Rushdie|Gabriel Garcia Marquez
What does HDD stand for?|Hard Disk Drive|Central Processing Unit|HyperText Transfer Protocol Secure|One Time Password
What is the chemical symbol for Titanium?|Ti|Pt|Sb|He
What does UPI stand for?|Unified Payments Interface|Goods and Services Tax|Ribonucleic Acid|Hard Disk Drive
The dance form Theyyam is mainly associated with which Indian state?|Kerala|Rajasthan|Uttar Pradesh|Maharashtra
Which continent is the coldest?|Antarctica|Europe|Asia|North America
The dance form Bharatanatyam is mainly associated with which Indian state?|Tamil Nadu|Uttar Pradesh|Punjab|Kerala
Which animal can change its skin colour to blend in?|Chameleon|Elephant|Horse|Cow
On which continent is Ghana mainly located?|Africa|Asia|North America|South America
What is the square of 10?|100|101|99|110
How many years are there in a decade?|10|5|20|100
What is the capital of the Indian state or territory of Rajasthan?|Jaipur|Gangtok|Kolkata|Itanagar
What is 42 divided by 7?|6|7|5|16
What was India's first satellite?|Aryabhata|Bhaskara|Rohini|INSAT-1A
The ancient Olympic Games originated in which country?|Greece|Italy|Egypt|Turkey
What is the capital of Bangladesh?|Dhaka|Kathmandu|Vientiane|Tashkent
What is a young camel called?|calf|cub|foal|chick
What is the capital of Belgium?|Brussels|Vienna|Ankara|Helsinki
What is the chemical formula of sodium chloride?|NaCl|HCl|C2H5OH|CH3COOH
Who wrote The Picture of Dorian Gray?|Oscar Wilde|Arthur Conan Doyle|Fyodor Dostoevsky|Lewis Carroll
What is the cube of 5?|125|126|124|135
What is the chemical symbol for Hydrogen?|H|He|O|Si
In which year did Rabindranath Tagore win the Nobel Prize in Literature?|1913|1901|1930|1947
What is the capital of Germany?|Berlin|Rome|Brussels|Athens
What is the currency of United Arab Emirates?|Dirham|Riyal|Krona|Naira
What is the chemical symbol for Lead?|Pb|Sn|Cr|Sr
On which continent is the Gobi Desert mainly located?|Asia|South America|Australia|Antarctica
How many overs does each team get in a One Day International cricket match?|50|20|40|60
Which is the largest country by area?|Russia|Canada|China|United States
What is the chemical formula of ozone?|O3|SO2|CH4|NaOH
Which gas do humans need to breathe to live?|Oxygen|Carbon dioxide|Nitrogen|Helium
What sound does a sheep make?|baa|quack|howl|trumpet
What is a young pig called?|piglet|duckling|fawn|calf
What is the motto of India, meaning truth alone triumphs?|Satyameva Jayate|Jai Hind|Vande Mataram|Ahimsa Paramo Dharma
Who wrote Midnight's Children?|Salman Rushdie|Vikram Seth|Ernest Hemingway|William Shakespeare
What is 16 x 14?|224|225|223|234
The dance form Kathak is mainly associated with which Indian state?|Uttar Pradesh|Odisha|Gujarat|Kerala
Where is the headquarters of UNESCO?|Paris|Geneva|Rome|London
In which country is Table Mountain located?|South Africa|Tanzania|Russia|India
On which continent is Jamaica mainly located?|North America|Europe|Africa|South America
What is the capital of the US state of Ohio?|Columbus|Atlanta|Saint Paul|Sacramento
What is the square of 20?|400|401|399|410
Who is credited with electromagnetic induction?|Michael Faraday|Alessandro Volta|Johannes Kepler|Wilhelm Roentgen
What is 213 - 43?|170|171|169|180
Into which sea or bay does the Ganga flow?|Bay of Bengal|Arabian Sea|Indian Ocean directly|Red Sea
In which country is the Burj Khalifa located?|United Arab Emirates|Canada|Turkey|Malaysia
What is the cube of 6?|216|217|215|226
What is the chemical formula of calcium oxide?|CaO|MgO|N2O|NH3
What is the square of 8?|64|65|63|74
Who is credited with evolution by natural selection?|Charles Darwin|Dmitri Mendeleev|Alfred Nobel|J. J. Thomson
Who wrote The Odyssey?|Homer|Miguel de Cervantes|F. Scott Fitzgerald|Dan Brown
What is the currency of Hungary?|Forint|Leu|Tenge|Peso
Which animal carries its baby in a pouch?|Kangaroo|Panda|Sloth|Elephant
What is the capital of the US state of Utah?|Salt Lake City|Boise|Springfield|Boston
What is the currency of Myanmar?|Kyat|Riel|Peso|Dinar
The dance form Bihu is mainly associated with which Indian state?|Assam|Rajasthan|Odisha|Gujarat
Who wrote Great Expectations?|Charles Dickens|Leo Tolstoy|Emily Bronte|Aldous Huxley
What is the chemical symbol for Selenium?|Se|Cd|B|Na
What is the SI unit of plane angle?|radian|lux|mole|hertz
What is the capital of Zambia?|Lusaka|Harare|Santiago|Asuncion
Which animal lays eggs but is a mammal?|Platypus|Kangaroo|Bat|Whale
Which city hosted the 1956 Summer Olympics?|Melbourne|Rome|Los Angeles|Beijing
Which team won the 2014 FIFA World Cup?|Germany|France|Argentina|Uruguay
What comes next in the sequence 12, 20, 28, 36?|44|45|43|54
In which country is Marina Bay Sands located?|Singapore|India|Panama|United Kingdom
What is the capital of Chile?|Santiago|Lima|Havana|Paris
What is the capital of Czech Republic?|Prague|Bratislava|Stockholm|Riga
In which country is Saint Basil's Cathedral located?|Russia|Malaysia|India|United Kingdom
A shark is a type of what?|Fish|Mammal|Reptile|Amphibian
Which team won the 2003 Cricket World Cup?|Australia|West Indies|Sri Lanka|Pakistan
In which year was Bhagat Singh hanged?|1931|1929|1942|1919
What is the capital of the US state of Illinois?|Springfield|Columbus|Lansing|Des Moines
On which continent is Iran mainly located?|Asia|North America|Africa|South America
What is the capital of the US state of Nebraska?|Lincoln|Des Moines|Olympia|Helena
What is a young tiger called?|cub|lamb|caterpillar|puppy
On which continent is Greece mainly located?|Europe|Asia|North America|South America
What is the capital of Uganda?|Kampala|Luanda|Brasilia|Quito
Which company makes the Chrome browser?|Google|Microsoft|Apple|Mozilla
What is 69 - 48?|21|22|20|31
Which actor played the lead role in Lagaan?|Aamir Khan|Shah Rukh Khan|Salman Khan|Hrithik Roshan
What is 60 percent of 240?|144|145|143|154
What does NASA stand for?|National Aeronautics and Space Administration|Indian Space Research Organisation|Permanent Account Number|Electrocardiogram
How many legs does a spider have?|8|6|10|4
Rani Lakshmibai was the queen of which place?|Jhansi|Indore|Gwalior|Lucknow
Which city hosted the 1928 Summer Olympics?|Amsterdam|Los Angeles|Tokyo|Seoul
What is the capital of United States?|Washington D.C.|Ottawa|Bogota|Kingston
What is the currency of Argentina?|Peso|Sol|Forint|Riel
In which country is Mount Elbrus located?|Russia|United States|Greece|Indonesia
What is phishing?|A fraud to steal personal information|A type of fishing game|A computer virus name only|A network cable
In which country is the Taj Mahal located?|India|Egypt|Jordan|United Kingdom
Polar bears are native to which region?|Arctic|Antarctica|Sahara|Amazon
Which line divides Earth into northern and southern hemispheres?|Equator|Prime Meridian|Tropic of Cancer|Arctic Circle
Who wrote War and Peace?|Leo Tolstoy|Fyodor Dostoevsky|Lewis Carroll|J. R. R. Tolkien
What sound does a horse make?|neigh|moo|hoot|meow
What is the capital of Tanzania?|Dodoma|Kampala|Mexico City|Caracas
In which year did the Berlin Wall fall?|1989|1979|1991|1961`;
let quizBank = null;
function getQuizBank() {
  if (!quizBank) quizBank = QUIZ_BANK_RAW.split('\n').filter(Boolean).map(line => {
    const f = line.split('|');
    return { q: f[0], options: [f[1], f[2], f[3], f[4]] }; // options[0] = correct
  });
  return quizBank;
}
const QUIZ_WAIT_MS = 20000, QUIZ_TIME_MS = 15000; // answer time: 15 seconds
function quizCleanup() {
  const t = now();
  db.quizQueue = (db.quizQueue || []).filter(x => x.expiresAt > t &&
    db.users.some(u => u.id === x.userId && u.status !== 'SUSPENDED'));
  // keep finished matches 1 hour so both players can read the result
  db.quizMatches = (db.quizMatches || []).filter(m =>
    m.status === 'active' || (m.finishedAt || 0) > t - 3600000).slice(-100);
}
function quizMatchFor(userId) {
  return (db.quizMatches || []).find(m => m.status === 'active' &&
    m.players.some(pl => pl.userId === userId)) || null;
}
function quizLastResult(userId) {
  return (db.quizMatches || []).filter(m => m.status === 'finished' &&
    m.players.some(pl => pl.userId === userId))
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0] || null;
}
function settleQuizMatch(m) {
  if (m.status !== 'active') return;
  m.status = 'finished'; m.finishedAt = now();
  const bank = getQuizBank(), item = bank[m.qIndex];
  const correctPos = m.order.indexOf(0);
  const ps = m.players.map(pl => Object.assign({}, pl, {
    user: db.users.find(u => u.id === pl.userId),
    correct: pl.answer !== null && pl.answer !== undefined && pl.answer === correctPos
  }));
  let winner = null, draw = false;
  if (ps[0].correct && ps[1].correct) {
    if (ps[0].answerAt < ps[1].answerAt) winner = ps[0];
    else if (ps[1].answerAt < ps[0].answerAt) winner = ps[1];
    else draw = true;
  } else if (ps[0].correct) winner = ps[0];
  else if (ps[1].correct) winner = ps[1];
  m.winnerId = winner ? winner.userId : null;
  m.draw = draw;
  m.correctPos = correctPos;
  m.reason = draw ? 'Both answered correctly at the same time - coins returned'
    : winner ? (ps[0].correct && ps[1].correct
        ? 'Both correct - faster answer wins'
        : 'Only one correct answer')
    : 'Both wrong - both stakes lost';
  for (const pl of ps) {
    const u = pl.user; if (!u) continue;
    const isWinner = winner && winner.userId === pl.userId;
    const payout = isWinner ? pl.amount * 2 : draw ? pl.amount : 0;
    const opp = ps.find(x => x.userId !== pl.userId);
    db.plays.unshift({ id: uid('G'), userId: pl.userId, game: 'quizduel',
      pick: 'vs ' + (opp && opp.user ? displayName(opp.user) : 'Player'),
      result: isWinner ? 'Won' : draw ? 'Draw' : (winner ? 'Lost' : 'Both wrong'),
      amount: pl.amount, won: !!isWinner, payout, settled: true, at: now() });
    u.totalRounds = (u.totalRounds || 0) + 1;
    u.xp = (u.xp || 0) + 10;
    if (isWinner) {
      u.totalWins = (u.totalWins || 0) + 1; u.xp += 15;
      credit(u, payout, 'GAME_WIN', 'Quiz Duel - correct answer, won both stakes');
    } else if (draw) {
      credit(u, payout, 'GAME_DRAW', 'Quiz Duel - draw, coins returned', true);
    } else {
      addTx(u, 0, 'GAME_LOSE', winner ? 'Quiz Duel - opponent won'
        : 'Quiz Duel - both wrong, stake lost');
    }
    markPlayed(u);
  }
  pruneGameRecords();
  saveDb();
}
function settleQuizMatches() {
  quizCleanup();
  let changed = false;
  for (const m of db.quizMatches || []) {
    if (m.status !== 'active') continue;
    const bothAnswered = m.players.every(pl => pl.answer !== null && pl.answer !== undefined);
    if (bothAnswered || now() > m.endsAt) { settleQuizMatch(m); changed = true; }
  }
  return changed;
}
function publicQuizMatch(m, userId) {
  const bank = getQuizBank(), item = bank[m.qIndex];
  const me = m.players.find(pl => pl.userId === userId);
  const opp = m.players.find(pl => pl.userId !== userId);
  const oppUser = opp ? db.users.find(u => u.id === opp.userId) : null;
  const out = { matchId: m.id, status: m.status, amount: me ? me.amount : m.players[0].amount,
    question: item.q, options: m.order.map(i => item.options[i]),
    startedAt: m.startedAt, endsAt: m.endsAt, serverNow: now(),
    secondsLeft: Math.max(0, Math.ceil((m.endsAt - now()) / 1000)),
    myAnswer: me && me.answer !== undefined ? me.answer : null,
    opponent: { name: oppUser ? displayName(oppUser) : 'Player',
      photo: oppUser ? (oppUser.photo || '') : '',
      answered: !!(opp && opp.answer !== null && opp.answer !== undefined) } };
  if (m.status === 'finished') {
    out.correctPos = m.correctPos;
    out.correctAnswer = item.options[0];
    out.opponentAnswer = opp && opp.answer !== undefined ? opp.answer : null;
    out.winnerId = m.winnerId; out.draw = !!m.draw; out.reason = m.reason;
    out.won = m.winnerId === userId;
    out.payout = out.won ? out.amount * 2 : m.draw ? out.amount : 0;
    out.finishedAt = m.finishedAt;
  }
  return out;
}
function startQuizMatch(a, b) {
  // a = waiting player, b = joining player; equal amount guaranteed by caller
  const bank = getQuizBank();
  const recent = new Set(db.quizRecent || []);
  let qIndex = crypto.randomInt(bank.length), guard = 0;
  while (recent.has(qIndex) && guard++ < 40) qIndex = crypto.randomInt(bank.length);
  db.quizRecent = [qIndex].concat(db.quizRecent || []).slice(0, 100);
  const order = [0, 1, 2, 3];
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const ua = db.users.find(u => u.id === a.userId);
  const ub = db.users.find(u => u.id === b.userId);
  for (const [u, other] of [[ua, ub], [ub, ua]]) {
    debitGame(u, a.amount, 'GAME_BET', 'Quiz Duel vs ' + displayName(other));
    markPlayed(u);
  }
  const m = { id: uid('QZ'), status: 'active', qIndex, order,
    players: [{ userId: a.userId, amount: a.amount, answer: null, answerAt: null },
              { userId: b.userId, amount: b.amount, answer: null, answerAt: null }],
    startedAt: now(), endsAt: now() + QUIZ_TIME_MS, winnerId: null };
  db.quizMatches.push(m);
  saveDb();
  return m;
}

/* ---------- play-day streak (Asia/Kolkata) ---------- */
function istDate(t) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(t || now()));
}
function playStreak(user) {
  const days = new Set(user.playDays || []);
  let streak = 0; const d = new Date(istDate() + 'T12:00:00Z');
  if (!days.has(istDate())) d.setUTCDate(d.getUTCDate() - 1);
  while (days.has(d.toISOString().slice(0, 10))) { streak++; d.setUTCDate(d.getUTCDate() - 1); }
  return streak;
}
function markPlayed(user) {
  user.playDays = user.playDays || [];
  const today = istDate();
  if (!user.playDays.includes(today)) user.playDays.push(today);
  if (user.playDays.length > 60) user.playDays = user.playDays.slice(-60);
}
/* ---------- membership (levels only, granted by admin; no payment) ---------- */
const MEMBERSHIP_PLANS = {
  'VIP 299':   { level: 'VIP 299',   tier: 'vip',   rank: 1, daily: 20, total: 600,  days: 30 },
  'VVIP 599':  { level: 'VVIP 599',  tier: 'vvip',  rank: 2, daily: 40, total: 1200, days: 30 },
  // 5000 coins over 60 days: 83/day, final (60th) claim pays the rest (103)
  'VVVIP 999': { level: 'VVVIP 999', tier: 'vvvip', rank: 3, daily: 83, total: 5000, days: 60 },
  // LEGEND: 50/day x 30 days by claim + one-time 10,000 after 30 days
  'LEGEND 1999': { level: 'LEGEND 1999', tier: 'legend', rank: 4, daily: 50, total: 1500, days: 30, bonus: 10000, bonusAfterDays: 30 }
};
function membershipClaimAmount(m) {
  const remaining = Math.max(0, m.total - (m.totalClaimed || 0));
  const claimsDone = (m.claimDates || []).length;
  if (claimsDone >= (m.days || 30) - 1) return remaining; // last day: pay the rest
  return Math.min(m.daily, remaining);
}
function processLegendBonus(u) {
  const m = u && u.membership;
  if (!m || m.level !== 'LEGEND 1999' || m.bonusPaid) return false;
  const plan = MEMBERSHIP_PLANS[m.level];
  const bonusAt = m.bonusAt || (m.startedAt + (plan.bonusAfterDays || 30) * 86400000);
  if (now() < bonusAt) return false;
  m.bonusPaid = true; m.bonusPaidAt = now();
  credit(u, plan.bonus, 'LEGEND_BONUS', 'LEGEND 1999 - 30 days complete, 10,000 T Coins bonus');
  notify(u.id, 'LEGEND Bonus', '+10,000 T Coins added to your T Out Coin Wallet. 30 days of LEGEND 1999 complete!', 'membership');
  db.messages.push({ id: uid('M'), userId: u.id, from: 'admin', at: now(),
    text: 'LEGEND 1999 bonus: +10,000 T Coins added to your T Out Coin Wallet. Your 30 days are complete. You are a true LEGEND!' });
  return true;
}
function processMembershipBonuses() {
  let changed = false;
  for (const u of db.users || []) if (processLegendBonus(u)) changed = true;
  if (changed) saveDb();
  return changed;
}
function membershipInfo(u) {
  const m = u && u.membership;
  if (!m || !MEMBERSHIP_PLANS[m.level]) return null;
  processLegendBonus(u);
  if (now() >= m.expiresAt) return null; // expired: UI back to normal
  const today = istDate();
  const claimedToday = (m.claimDates || []).includes(today);
  return { level: m.level, tier: MEMBERSHIP_PLANS[m.level].tier,
    rank: MEMBERSHIP_PLANS[m.level].rank,
    daily: m.daily, claimAmountToday: claimedToday ? 0 : membershipClaimAmount(m),
    total: m.total, totalClaimed: m.totalClaimed || 0,
    startedAt: m.startedAt, expiresAt: m.expiresAt,
    daysLeft: Math.max(0, Math.min(m.days || 30, Math.ceil((m.expiresAt - now()) / 86400000))),
    bonus: MEMBERSHIP_PLANS[m.level].bonus || 0,
    bonusAt: m.bonusAt || (MEMBERSHIP_PLANS[m.level].bonus ? m.startedAt + (MEMBERSHIP_PLANS[m.level].bonusAfterDays || 30) * 86400000 : null),
    bonusPaid: !!m.bonusPaid,
    claimedToday, claimableToday: !claimedToday && (m.totalClaimed || 0) < m.total };
}
function grantMembership(u, level) {
  const plan = MEMBERSHIP_PLANS[level];
  u.membership = { level: plan.level, daily: plan.daily, total: plan.total, days: plan.days,
    startedAt: now(), expiresAt: now() + plan.days * 86400000,
    bonus: plan.bonus || 0,
    bonusAt: plan.bonus ? now() + (plan.bonusAfterDays || plan.days) * 86400000 : null,
    bonusPaid: false,
    totalClaimed: 0, claimDates: [], lastClaimDate: null };
  return membershipInfo(u);
}
/* ---------- refer & earn (virtual coins only) ----------
   Referred user places 5 BIG/SMALL bets -> referrer gets 20 T Coins.
   10 such completed refers -> referrer gets a one-time 50 T Coin gift. */
const REFER_BONUS = 20, REFER_GIFT = 50, REFER_GAMES = 5, REFER_GIFT_AT = 10;
const REFER_SPIN_SEGMENTS = [0, 3, 1, 5, 2, 4]; // wheel sections, max 5
function betCount(userId) {
  const u = db.users.find(x => x.id === userId);
  if (u && Number.isFinite(u.bigsmallBets)) return u.bigsmallBets;
  return db.predictions.filter(x => x.userId === userId).length;
}
/* Keep only the last 10 rounds of game record per game; older round/result
   records delete themselves. Wallet transactions are never touched. */
function pruneGameRecords() {
  if (!db) return;
  const curBs = Math.floor(now() / ROUND_MS);
  db.predictions = (db.predictions || []).filter(x => !x.settled || x.roundId >= curBs - 10);
  const curNum = Math.floor(now() / NUMBER_ROUND_MS);
  db.numberBets = (db.numberBets || []).filter(x => !x.settled || x.roundId >= curNum - 10);
  const seen = {};
  db.plays = (db.plays || []).filter(x => {
    const k = x.userId + ':' + x.game;
    seen[k] = (seen[k] || 0) + 1;
    return seen[k] <= 10;
  });
}
function completedRefers(referrerId) {
  return db.users.filter(u => u.referredBy === referrerId && u.referBonusPaid).length;
}
function checkReferProgress(referred) {
  if (!referred || !referred.referredBy || referred.referBonusPaid) return;
  if (betCount(referred.id) < REFER_GAMES) return;
  const referrer = db.users.find(u => u.id === referred.referredBy);
  referred.referBonusPaid = true; referred.referBonusPaidAt = now();
  if (!referrer) return;
  credit(referrer, REFER_BONUS, 'REFER_BONUS',
    'Refer bonus - your referred friend completed ' + REFER_GAMES + ' games', true);
  notify(referrer.id, 'Refer Bonus', '+' + REFER_BONUS + ' T Coins refer bonus added to your wallet.', 'refer');
  db.messages.push({ id: uid('M'), userId: referrer.id, from: 'admin', at: now(),
    text: 'Refer bonus: +' + REFER_BONUS + ' T Coins added to your wallet. Your referred friend completed ' + REFER_GAMES + ' games.' });
  if (!referrer.referGiftPaid && completedRefers(referrer.id) >= REFER_GIFT_AT) {
    referrer.referGiftPaid = true; referrer.referGiftPaidAt = now();
    credit(referrer, REFER_GIFT, 'REFER_GIFT', 'Refer gift - ' + REFER_GIFT_AT + ' friends completed ' + REFER_GAMES + ' games each', true);
    notify(referrer.id, 'Refer Gift', '+' + REFER_GIFT + ' T Coins refer gift added to your wallet.', 'refer');
    db.messages.push({ id: uid('M'), userId: referrer.id, from: 'admin', at: now(),
      text: 'Refer gift: +' + REFER_GIFT + ' T Coins added to your wallet for completing ' + REFER_GIFT_AT + ' refers.' });
  }
}
function maskContact(u) {
  const v = String(u.contact || u.username || '');
  if (v.includes('@')) { const [a, b] = v.split('@'); return a.slice(0, 2) + '***@' + b; }
  if (/^\d{10}$/.test(v)) return v.slice(0, 2) + '******' + v.slice(-2);
  return v.slice(0, 2) + '***';
}
function displayName(u) {
  if (u.displayName) return u.displayName;
  // old accounts: username may be a real name (not the contact) - show that;
  // otherwise never expose the full mobile/email as the public name.
  if (u.username && u.username !== u.contact && !normalizeContact(u.username)) return u.username;
  return maskContact(u);
}
function gamesPlayed(u) {
  return db.predictions.filter(x => x.userId === u.id).length +
    db.plays.filter(x => x.userId === u.id).length +
    db.numberBets.filter(x => x.userId === u.id).length;
}
const BADGES = [{ at: 10, name: 'Bronze' }, { at: 50, name: 'Silver' }, { at: 200, name: 'Gold' }];
function badgeInfo(u) {
  const games = gamesPlayed(u);
  let badge = null, next = null;
  for (const b of BADGES) { if (games >= b.at) badge = b; else { next = b; break; } }
  return { badge: badge ? badge.name : null, gamesPlayed: games,
    nextBadge: next ? next.name : null, nextAt: next ? next.at : null,
    gamesToNext: next ? next.at - games : 0 };
}
function cleanUsername(raw) {
  const v = String(raw || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(v)) return null;
  if (/^\d+$/.test(v)) return null; // pure numbers look like a mobile number
  return v;
}
function usernameTaken(name, exceptId) {
  const low = name.toLowerCase();
  return db.users.some(u => u.id !== exceptId &&
    ((u.displayName && u.displayName.toLowerCase() === low) ||
     (u.username && u.username !== u.contact && u.username.toLowerCase() === low)));
}
function publicUser(u) {
  const streak = playStreak(u);
  ensureWallet(u);
  return { id: u.id, username: displayName(u), displayName: u.displayName || '', contact: u.contact || '', balance: u.balance, simpleBalance: u.simpleBalance, toutBalance: u.toutBalance, wallets: walletInfo(u), status: u.status, badge: badgeInfo(u),
    createdAt: u.createdAt, totalRounds: u.totalRounds || 0, totalWins: u.totalWins || 0,
    winStreak: u.winStreak || 0, bestStreak: u.bestStreak || 0,
    level: Math.floor((u.xp || 0) / 200) + 1, xp: u.xp || 0, referSpins: u.referSpins || 0,
    playStreakDays: streak, membership: membershipInfo(u), referCode: u.referCode || '', photo: u.photo || '',
    fiveDayBonusClaimable: streak >= 5 && u.lastFiveDayClaim !== istDate() && (u.fiveDayClaimedStreak || 0) < streak };
}

/* ---------- API ---------- */
async function api(req, res, url) {
  settle(); settleNumberBets(); settleQuizMatches(); pruneGameRecords(); processMembershipBonuses();
  if (url.pathname.includes('/chat') || url.pathname === '/api/admin/threads') cleanupExpiredPhotos();
  const p = url.pathname;
  const body = req.method === 'POST' ? await readBody(req) : {};
  const user = currentUser(req);
  if (user && istDate(user.lastActiveAt || 0) !== istDate()) { user.lastActiveAt = now(); saveDb(); }
  const needUser = () => { if (!user) { sendJson(res, 401, { error: 'Please log in first.' }); return true; }
    if (user.status === 'SUSPENDED') { sendJson(res, 403, { error: 'Your account is suspended.' }); return true; } return false; };
  const needAdmin = () => { if (!isAdmin(req)) { sendJson(res, 401, { error: 'Admin login required.' }); return true; } return false; };

  if (p === '/api/signup' && req.method === 'POST') {
    const identifier = String(body.contact || body.username || '').trim();
    const password = String(body.password || '');
    const contact = normalizeContact(identifier);
    if (!contact) return sendJson(res, 400, { error: 'Enter a valid 10-digit mobile number or a valid email.' });
    if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
    const chosenName = cleanUsername(body.username);
    if (!chosenName) return sendJson(res, 400, { error: 'Choose a username (3-20 letters, numbers or _).' });
    if (usernameTaken(chosenName)) return sendJson(res, 400, { error: 'This username is already taken. Please choose another.' });
    if (db.users.some(u => (u.contact && u.contact === contact.value) ||
        u.username.toLowerCase() === contact.value.toLowerCase()))
      return sendJson(res, 400, { error: 'An account with this ' + (contact.type === 'phone' ? 'mobile number' : 'email') + ' already exists. Please log in.' });
    const u = { id: 'TC' + (db.nextUser++), username: contact.value, displayName: chosenName, contact: contact.value,
      contactType: contact.type, password: hashPassword(password),
      balance: 0, simpleBalance: 0, toutBalance: 0, status: 'ACTIVE', createdAt: now(), welcomeBonus: true,
      totalRounds: 0, totalWins: 0, winStreak: 0, bestStreak: 0, xp: 0, playDays: [],
      referCode: makeReferCode(new Set(db.users.map(x => String(x.referCode || '').toUpperCase()))),
      referredBy: null, referBonusPaid: false, referGiftPaid: false };
    // refer code is optional: a wrong code never blocks signup
    const refRaw = String(body.refCode || body.referCode || '').trim().toUpperCase();
    let referApplied = false;
    if (refRaw) {
      const referrer = db.users.find(x => String(x.referCode || '').toUpperCase() === refRaw);
      if (referrer && referrer.contact !== contact.value) {
        u.referredBy = referrer.id; referApplied = true;
        referrer.referSpins = (referrer.referSpins || 0) + 1;
        notify(referrer.id, 'Refer Lucky Spin', 'Your referred friend joined T COIN. You got 1 Lucky Wheel spin - open the Refer page.', 'refer');
      }
    }
    db.users.push(u);
    credit(u, 10, 'WELCOME_BONUS', 'First Registration Reward');
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = u.id; saveDb();
    return sendJson(res, 200, { user: publicUser(u), welcome: true, referApplied },
      { 'Set-Cookie': 'tcoin_session=' + token + '; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax' });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const identifier = String(body.contact || body.username || '').trim();
    const contact = normalizeContact(identifier);
    const u = db.users.find(x =>
      (contact && x.contact && x.contact === contact.value) ||
      (x.displayName && x.displayName.toLowerCase() === identifier.toLowerCase()) ||
      x.username.toLowerCase() === identifier.toLowerCase() ||
      (contact && x.username.toLowerCase() === contact.value.toLowerCase()));
    if (!u || !checkPassword(String(body.password || ''), u.password))
      return sendJson(res, 401, { error: 'Wrong mobile number/email or password.' });
    if (u.status === 'SUSPENDED') return sendJson(res, 403, { error: 'Your account is suspended.' });
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = u.id; saveDb();
    return sendJson(res, 200, { user: publicUser(u) },
      { 'Set-Cookie': 'tcoin_session=' + token + '; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax' });
  }

  /* Forgot password: user cannot log in, so this help request needs no
     session. It goes to the admin inbox; admin sets a new password from the
     user detail and replies here. A random token lets the same browser read
     the admin reply without logging in. */
  if (p === '/api/forgot-password' && req.method === 'POST') {
    const contactRaw = String(body.contact || '').trim().slice(0, 120);
    const message = String(body.message || '').trim().slice(0, 500);
    if (!contactRaw) return sendJson(res, 400, { error: 'Enter your mobile number or email.' });
    const contact = normalizeContact(contactRaw);
    const u = db.users.find(x =>
      (contact && x.contact && x.contact === contact.value) ||
      (x.displayName && x.displayName.toLowerCase() === contactRaw.toLowerCase()) ||
      x.username.toLowerCase() === contactRaw.toLowerCase());
    const token = crypto.randomBytes(18).toString('hex');
    const hr = { id: uid('HELP'), token, userId: u ? u.id : null,
      contact: contact ? contact.value : contactRaw,
      username: u ? displayName(u) : '',
      messages: [{ from: 'user', text: message || 'I forgot my password. Please help me set a new password.', at: now() }],
      status: 'OPEN', readByAdmin: false, at: now(), updatedAt: now() };
    db.helpRequests = db.helpRequests || [];
    db.helpRequests.unshift(hr);
    if (db.helpRequests.length > 500) db.helpRequests = db.helpRequests.slice(0, 500);
    saveDb();
    // same reply whether the account exists or not (no account probing)
    return sendJson(res, 200, { ok: true, token, requestId: hr.id,
      message: 'Request sent to admin. Keep this page open - admin reply will show here.' });
  }
  if (p === '/api/forgot-password/status' && req.method === 'POST') {
    const hr = (db.helpRequests || []).find(x => x.token && x.token === String(body.token || ''));
    if (!hr) return sendJson(res, 404, { error: 'Request not found.' });
    return sendJson(res, 200, { ok: true, status: hr.status, messages: hr.messages });
  }
  if (p === '/api/forgot-password/message' && req.method === 'POST') {
    const hr = (db.helpRequests || []).find(x => x.token && x.token === String(body.token || ''));
    if (!hr) return sendJson(res, 404, { error: 'Request not found.' });
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return sendJson(res, 400, { error: 'Write a message first.' });
    hr.messages.push({ from: 'user', text, at: now() });
    hr.readByAdmin = false; hr.updatedAt = now();
    if (hr.status === 'DONE') hr.status = 'OPEN';
    saveDb();
    return sendJson(res, 200, { ok: true, status: hr.status, messages: hr.messages });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    const t = parseCookies(req).tcoin_session; if (t) delete db.sessions[t]; saveDb();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'tcoin_session=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (p === '/api/me') { if (needUser()) return; return sendJson(res, 200, { user: publicUser(user) }); }
  if (p === '/api/change-password' && req.method === 'POST') {
    if (needUser()) return;
    if (!checkPassword(String(body.current || ''), user.password))
      return sendJson(res, 400, { error: 'Current password is wrong.' });
    if (String(body.next || '').length < 6) return sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
    user.password = hashPassword(String(body.next)); saveDb();
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/profile/photo' && req.method === 'POST') {
    if (needUser()) return;
    const photo = String(body.photo || '');
    if (photo) { const err = validatePhoto(photo, PROFILE_PHOTO_MAX); if (err) return sendJson(res, 400, { error: err }); }
    user.photo = photo; saveDb();
    return sendJson(res, 200, { ok: true, user: publicUser(user) });
  }
  if (p === '/api/profile/username' && req.method === 'POST') {
    if (needUser()) return;
    const name = cleanUsername(body.username);
    if (!name) return sendJson(res, 400, { error: 'Username must be 3-20 letters, numbers or _.' });
    if (usernameTaken(name, user.id)) return sendJson(res, 400, { error: 'This username is already taken. Please choose another.' });
    user.displayName = name; saveDb();
    return sendJson(res, 200, { ok: true, user: publicUser(user) });
  }
  if (p === '/api/notifications') {
    if (needUser()) return;
    const list = db.notifications.filter(n => n.userId === user.id).slice(0, 100);
    return sendJson(res, 200, { notifications: list, unread: list.filter(n => !n.read).length });
  }
  if (p === '/api/notifications/read' && req.method === 'POST') {
    if (needUser()) return;
    db.notifications.forEach(n => {
      if (n.userId === user.id && (!body.id || n.id === body.id)) n.read = true;
    });
    saveDb();
    const list = db.notifications.filter(n => n.userId === user.id).slice(0, 100);
    return sendJson(res, 200, { ok: true, notifications: list, unread: list.filter(n => !n.read).length });
  }
  /* Daily scratch card: first 10 users each IST day win 1 T Coin,
     everyone else gets Better Luck Next Time. One scratch per user per day. */
  if (p === '/api/scratch') {
    if (needUser()) return;
    const today = istDate();
    const mine = (db.scratchLog || []).find(x => x.userId === user.id && x.date === today);
    const winners = (db.scratchLog || []).filter(x => x.date === today && x.won).length;
    if (req.method === 'POST') {
      if (mine) return sendJson(res, 400, { error: 'You already scratched today. Come back tomorrow.' });
      const won = winners < 10;
      db.scratchLog = db.scratchLog || [];
      db.scratchLog.unshift({ id: uid('SC'), userId: user.id, date: today, won, at: now() });
      const cutoff = istDate(now() - 31 * 86400000);
      db.scratchLog = db.scratchLog.filter(x => x.date >= cutoff);
      if (won) credit(user, 1, 'SCRATCH_CARD', 'Daily scratch card - 1 T Coin won', true);
      saveDb();
      return sendJson(res, 200, { ok: true, won, amount: won ? 1 : 0, balance: user.balance,
        winnersToday: winners + (won ? 1 : 0), remaining: Math.max(0, 10 - winners - (won ? 1 : 0)), limit: 10 });
    }
    return sendJson(res, 200, { scratchedToday: !!mine, wonToday: mine ? !!mine.won : null,
      winnersToday: winners, remaining: Math.max(0, 10 - winners), limit: 10 });
  }
  if (p === '/api/broadcasts') {
    if (needUser()) return;
    return sendJson(res, 200, { broadcasts: db.broadcasts.filter(b => b.active !== false)
      .slice().sort((a, b) => a.at - b.at)
      .map(b => ({ id: b.id, message: b.message, photo: b.photo || '', at: b.at })) });
  }

  if (p === '/api/game') {
    const mine = user ? db.predictions.filter(x => x.userId === user.id && x.roundId === roundInfo().id) : [];
    return sendJson(res, 200, { round: publicRound(), paused: !gameOn('bigsmall'), games: gamesStatus(), lastResults: pastResults(10),
      myBets: mine.map(x => ({ pick: x.pick, amount: x.amount })) });
  }
  if (p === '/api/bet' && req.method === 'POST') {
    if (needUser()) return;
    const pick = body.pick === 'BIG' || body.pick === 'SMALL' ? body.pick : null;
    const amount = Math.floor(Number(body.amount));
    const r = roundInfo();
    if (!gameOn('bigsmall')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    if (!pick) return sendJson(res, 400, { error: 'Choose BIG or SMALL.' });
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    if (r.locked) return sendJson(res, 400, { error: 'Round is locked. Wait for the next round.' });
    debitGame(user, amount, 'GAME_BET', 'Round ' + r.id + ' - ' + pick);
    db.predictions.unshift({ id: uid('P'), userId: user.id, roundId: r.id, pick, amount,
      settled: false, at: now() });
    user.bigsmallBets = (Number.isFinite(user.bigsmallBets) ? user.bigsmallBets : 0) + 1;
    pruneGameRecords();
    markPlayed(user);
    checkReferProgress(user);
    saveDb();
    return sendJson(res, 200, { ok: true, balance: user.balance, roundId: r.id });
  }

  if (p === '/api/games') {
    const mine = user ? db.numberBets.filter(x => x.userId === user.id && x.roundId === numberRoundInfo().id) : [];
    return sendJson(res, 200, { games: gamesStatus(), numberRound: publicNumberRound(),
      lastNumberResults: pastNumberResults(10),
      myNumberBets: mine.map(x => ({ number: x.number, amount: x.amount })) });
  }
  if ((p === '/api/play/coinflip' || p === '/api/play/dice') && req.method === 'POST') {
    if (needUser()) return;
    const game = p === '/api/play/coinflip' ? 'coinflip' : 'dice';
    if (!gameOn(game)) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    // duplicate / double-click protection: same requestId returns the same play
    const requestId = String(body.requestId || '').slice(0, 64);
    if (requestId) {
      const dup = db.plays.find(x => x.userId === user.id && x.requestId === requestId);
      if (dup) return sendJson(res, 200, { ok: true, duplicate: true, game: dup.game,
        pick: dup.pick, result: dup.result, amount: dup.amount, won: dup.won,
        payout: dup.payout, balance: user.balance });
    }
    let pick, result, mult;
    if (game === 'coinflip') {
      pick = body.pick === 'HEAD' || body.pick === 'TAIL' ? body.pick : null;
      if (!pick) return sendJson(res, 400, { error: 'Choose HEAD or TAIL.' });
      result = crypto.randomInt(2) === 0 ? 'HEAD' : 'TAIL'; mult = 2;
    } else {
      pick = Math.floor(Number(body.pick));
      if (![1, 2, 3].includes(pick)) return sendJson(res, 400, { error: 'Choose number 1, 2 or 3.' });
      result = crypto.randomInt(3) + 1; mult = 3;
    }
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    const won = pick === result;
    const payout = won ? amount * mult : 0;
    debitGame(user, amount, 'GAME_BET', GAME_NAMES[game] + ' - ' + pick);
    const play = { id: uid('G'), userId: user.id, game, pick, result, amount,
      won, payout, settled: true, requestId, at: now() };
    db.plays.unshift(play);
    pruneGameRecords();
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (won) {
      user.totalWins = (user.totalWins || 0) + 1; user.xp += 15;
      credit(user, payout, 'GAME_WIN', GAME_NAMES[game] + ' - ' + pick + ' won');
    } else {
      addTx(user, 0, 'GAME_LOSE', GAME_NAMES[game] + ' - ' + pick + ' lost');
    }
    markPlayed(user);
    saveDb();
    return sendJson(res, 200, { ok: true, game, pick, result, amount, won, payout, balance: user.balance });
  }
  if (p === '/api/play/treasure' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('treasure')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const box = Math.floor(Number(body.box));
    const amount = Math.floor(Number(body.amount));
    if (!box || box < 1 || box > 10) return sendJson(res, 400, { error: 'Choose one box from 1 to 10.' });
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    const requestId = String(body.requestId || '').slice(0, 64);
    if (requestId) {
      const dup = db.plays.find(x => x.userId === user.id && x.requestId === requestId);
      if (dup) return sendJson(res, 200, { ok: true, duplicate: true, game: 'treasure',
        box: dup.pick, result: dup.result, treasureBoxes: dup.treasureBoxes || [],
        amount: dup.amount, won: dup.won, payout: dup.payout, balance: user.balance });
    }
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    // server picks 3 treasure boxes out of 10 (crypto random) at open time;
    // the client never learns the positions before opening.
    const positions = [1,2,3,4,5,6,7,8,9,10];
    for (let i = positions.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [positions[i], positions[j]] = [positions[j], positions[i]];
    }
    const treasureBoxes = positions.slice(0, 3).sort((a, b) => a - b);
    const won = treasureBoxes.includes(box);
    const payout = won ? amount * 3 : 0;
    debitGame(user, amount, 'GAME_BET', 'Treasure Box - Box ' + box);
    db.plays.unshift({ id: uid('G'), userId: user.id, game: 'treasure', pick: box,
      result: won ? 'TREASURE' : 'BOMB', treasureBoxes, amount, won, payout,
      settled: true, requestId, at: now() });
    pruneGameRecords();
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (won) {
      user.totalWins = (user.totalWins || 0) + 1; user.xp += 15;
      credit(user, payout, 'GAME_WIN', 'Treasure Box - Box ' + box + ' had treasure');
    } else {
      addTx(user, 0, 'GAME_LOSE', 'Treasure Box - Box ' + box + ' had a bomb');
    }
    markPlayed(user);
    saveDb();
    return sendJson(res, 200, { ok: true, game: 'treasure', box,
      result: won ? 'TREASURE' : 'BOMB', treasureBoxes, amount, won, payout, balance: user.balance });
  }

  if (p === '/api/play/plinko' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('plinko')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    const requestId = String(body.requestId || '').slice(0, 64);
    if (requestId) {
      const dup = db.plays.find(x => x.userId === user.id && x.requestId === requestId);
      if (dup) return sendJson(res, 200, { ok: true, duplicate: true, game: 'plinko',
        path: dup.path || [], slot: dup.slot, mult: dup.mult, amount: dup.amount,
        won: dup.won, payout: dup.payout, balance: user.balance });
    }
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    // server decides the whole path: left/right at each of the 8 peg rows
    const path = [];
    let slot = 0;
    for (let i = 0; i < PLINKO_ROWS; i++) {
      const right = crypto.randomInt(2) === 1;
      path.push(right ? 'R' : 'L');
      if (right) slot++;
    }
    const mult = PLINKO_MULTS[slot];
    const payout = Math.round(amount * mult);
    const won = payout > amount;
    debitGame(user, amount, 'GAME_BET', 'Plinko - drop');
    db.plays.unshift({ id: uid('G'), userId: user.id, game: 'plinko', pick: 'Drop',
      result: mult + 'x', path, slot, mult, amount, won, payout,
      settled: true, requestId, at: now() });
    pruneGameRecords();
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (payout > 0) {
      if (won) { user.totalWins = (user.totalWins || 0) + 1; user.xp += 15; }
      credit(user, payout, 'GAME_WIN', 'Plinko - ball landed on ' + mult + 'x');
    } else {
      addTx(user, 0, 'GAME_LOSE', 'Plinko - ball landed on ' + mult + 'x');
    }
    markPlayed(user);
    saveDb();
    return sendJson(res, 200, { ok: true, game: 'plinko', path, slot, mult,
      amount, won, payout, balance: user.balance });
  }

  if (p === '/api/play/rps' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('rps')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const pick = ['ROCK','PAPER','SCISSORS'].includes(body.pick) ? body.pick : null;
    const amount = Math.floor(Number(body.amount));
    if (!pick) return sendJson(res, 400, { error: 'Choose Rock, Paper or Scissors.' });
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    const requestId = String(body.requestId || '').slice(0, 64);
    if (requestId) {
      const dup = db.plays.find(x => x.userId === user.id && x.requestId === requestId);
      if (dup) return sendJson(res, 200, { ok: true, duplicate: true, game: 'rps',
        pick: dup.pick, result: dup.result, amount: dup.amount, won: dup.won,
        draw: !!dup.draw, payout: dup.payout, balance: user.balance });
    }
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    const hands = ['ROCK','PAPER','SCISSORS'];
    const result = hands[crypto.randomInt(3)];
    const beats = { ROCK: 'SCISSORS', PAPER: 'ROCK', SCISSORS: 'PAPER' };
    const draw = pick === result;
    const won = !draw && beats[pick] === result;
    const payout = won ? amount * 2 : draw ? amount : 0;
    debitGame(user, amount, 'GAME_BET', 'Rock Paper Scissors - ' + pick);
    db.plays.unshift({ id: uid('G'), userId: user.id, game: 'rps', pick, result,
      amount, won, draw, payout, settled: true, requestId, at: now() });
    pruneGameRecords();
    user.totalRounds = (user.totalRounds || 0) + 1;
    user.xp = (user.xp || 0) + 10;
    if (won) {
      user.totalWins = (user.totalWins || 0) + 1; user.xp += 15;
      credit(user, payout, 'GAME_WIN', 'Rock Paper Scissors - ' + pick + ' beat ' + result);
    } else if (draw) {
      credit(user, payout, 'GAME_DRAW', 'Rock Paper Scissors - draw, coins returned', true);
    } else {
      addTx(user, 0, 'GAME_LOSE', 'Rock Paper Scissors - ' + result + ' beat ' + pick);
    }
    markPlayed(user);
    saveDb();
    return sendJson(res, 200, { ok: true, game: 'rps', pick, result, amount, won, draw, payout, balance: user.balance });
  }
  if (p === '/api/tower/state') {
    if (needUser()) return;
    const sess = db.towerSessions.find(x => x.userId === user.id);
    return sendJson(res, 200, { active: sess ? publicTower(sess) : null, balance: user.balance });
  }
  if (p === '/api/tower/start' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('tower')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const existing = db.towerSessions.find(x => x.userId === user.id);
    if (existing) return sendJson(res, 200, { ok: true, resumed: true,
      tower: publicTower(existing), balance: user.balance });
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    debitGame(user, amount, 'GAME_BET', 'Tower Building - entry');
    const sess = { id: uid('TW'), userId: user.id, amount, floors: 0,
      width: 60, prevX: 20, prevW: 60, blocks: [{ x: 20, w: 60 }],
      speed: towerSpeed(0), floorStartedAt: now(),
      requestId: String(body.requestId || '').slice(0, 64), at: now() };
    db.towerSessions.push(sess);
    saveDb();
    return sendJson(res, 200, { ok: true, tower: publicTower(sess), balance: user.balance });
  }
  if (p === '/api/tower/step' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.towerSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) return sendJson(res, 400, { error: 'No active tower game. Start a new game.' });
    // position from SERVER time only; any client-sent score/position is ignored
    const x = towerBlockX(sess);
    const left = Math.max(x, sess.prevX);
    const right = Math.min(x + sess.width, sess.prevX + sess.prevW);
    const overlap = right - left;
    if (overlap < 3) {
      return sendJson(res, 200, finishTower(user, sess, 0, 'Missed'));
    }
    let newX = left, newW = overlap, perfect = false;
    if (Math.abs(x - sess.prevX) <= 3) { newX = sess.prevX; newW = sess.prevW; perfect = true; }
    sess.floors += 1;
    sess.blocks.push({ x: Math.round(newX * 10) / 10, w: Math.round(newW * 10) / 10 });
    sess.prevX = newX; sess.prevW = newW; sess.width = newW;
    if (sess.floors >= TOWER_MAX_FLOORS) {
      return sendJson(res, 200, Object.assign(
        finishTower(user, sess, sess.amount * towerMult(sess.floors), 'Top reached'),
        { perfect, blocks: sess.blocks }));
    }
    sess.speed = towerSpeed(sess.floors);
    sess.floorStartedAt = now();
    saveDb();
    return sendJson(res, 200, { ok: true, perfect, tower: publicTower(sess), balance: user.balance });
  }
  if (p === '/api/tower/collect' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.towerSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) return sendJson(res, 400, { error: 'No active tower game. Start a new game.' });
    return sendJson(res, 200, finishTower(user, sess,
      sess.amount * towerMult(sess.floors), 'Collected'));
  }

  /* ---------- Mines ---------- */
  if (p === '/api/mines/state') {
    if (needUser()) return;
    const sess = db.minesSessions.find(x => x.userId === user.id);
    return sendJson(res, 200, { active: sess ? publicMines(sess) : null, balance: user.balance });
  }
  if (p === '/api/mines/start' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('mines')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const existing = db.minesSessions.find(x => x.userId === user.id);
    if (existing) return sendJson(res, 200, { ok: true, resumed: true,
      mines: publicMines(existing), balance: user.balance });
    const amount = Math.floor(Number(body.amount));
    const bombs = Math.floor(Number(body.bombs));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (![3, 5, 10].includes(bombs)) return sendJson(res, 400, { error: 'Choose 3, 5 or 10 bombs.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    debitGame(user, amount, 'GAME_BET', 'Mines - ' + bombs + ' bombs');
    const cells = Array.from({ length: 25 }, (_, i) => i);
    for (let i = cells.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [cells[i], cells[j]] = [cells[j], cells[i]];
    }
    const sess = { id: uid('MN'), userId: user.id, amount, bombs,
      bombCells: cells.slice(0, bombs).sort((x, y) => x - y), opened: [],
      requestId: String(body.requestId || '').slice(0, 64), at: now() };
    db.minesSessions.push(sess);
    saveDb();
    return sendJson(res, 200, { ok: true, mines: publicMines(sess), balance: user.balance });
  }
  if (p === '/api/mines/reveal' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.minesSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) return sendJson(res, 400, { error: 'No active Mines game. Start a new game.' });
    const cell = Math.floor(Number(body.cell));
    if (!(cell >= 0 && cell <= 24)) return sendJson(res, 400, { error: 'Choose a tile on the board.' });
    if (sess.opened.includes(cell))
      return sendJson(res, 200, { ok: true, mines: publicMines(sess), balance: user.balance });
    if (sess.bombCells.includes(cell))
      return sendJson(res, 200, finishMines(user, sess, 0, 'Bomb', cell));
    sess.opened.push(cell);
    if (sess.opened.length >= 25 - sess.bombs)
      return sendJson(res, 200, finishMines(user, sess, minesPayout(sess), 'All safe tiles opened'));
    saveDb();
    return sendJson(res, 200, { ok: true, safe: true, cell,
      mines: publicMines(sess), balance: user.balance });
  }
  if (p === '/api/mines/collect' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.minesSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) return sendJson(res, 400, { error: 'No active Mines game. Start a new game.' });
    if (!sess.opened.length)
      return sendJson(res, 200, finishMines(user, sess, sess.amount, 'Collected'));
    return sendJson(res, 200, finishMines(user, sess, minesPayout(sess), 'Collected'));
  }


  /* ---------- Chicken Road ---------- */
  if (p === '/api/chicken/state') {
    if (needUser()) return;
    const sess = db.chickenSessions.find(x => x.userId === user.id);
    return sendJson(res, 200, { active: sess ? publicChicken(sess) : null, balance: user.balance });
  }
  if (p === '/api/chicken/start' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('chicken')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const existing = db.chickenSessions.find(x => x.userId === user.id);
    if (existing) return sendJson(res, 200, { ok: true, resumed: true,
      chicken: publicChicken(existing), balance: user.balance });
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    debitGame(user, amount, 'GAME_BET', 'Chicken Road - cross 10 lanes');
    const sess = { id: uid('CH'), userId: user.id, amount, step: 0,
      stepToken: crypto.randomBytes(12).toString('hex'),
      requestId: String(body.requestId || '').slice(0, 64), at: now() };
    db.chickenSessions.push(sess);
    saveDb();
    return sendJson(res, 200, { ok: true, chicken: publicChicken(sess), balance: user.balance });
  }
  if (p === '/api/chicken/step' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.chickenSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) {
      const done = chickenFinishedResult(user, String(body.sessionId || ''));
      if (done) return sendJson(res, 200, done);
      return sendJson(res, 400, { error: 'No active Chicken Road game. Start a new game.' });
    }
    // double tap / retry with an old token: do not cross another lane
    if (String(body.stepToken || '') !== sess.stepToken)
      return sendJson(res, 200, { ok: true, duplicate: true,
        chicken: publicChicken(sess), balance: user.balance });
    const prevMult = chickenMult(sess.step);
    const nextMult = CHICKEN_MULTS[sess.step];
    // fair survival chance = prevMult / nextMult, decided on the server
    const safe = crypto.randomInt(100000) < Math.round(100000 * prevMult / nextMult);
    sess.stepToken = crypto.randomBytes(12).toString('hex');
    if (!safe)
      return sendJson(res, 200, finishChicken(user, sess, 0, 'Car hit'));
    sess.step += 1;
    if (sess.step >= 10)
      return sendJson(res, 200, finishChicken(user, sess, chickenPayout(sess), 'All 10 lanes crossed'));
    saveDb();
    return sendJson(res, 200, { ok: true, safe: true,
      chicken: publicChicken(sess), balance: user.balance });
  }
  if (p === '/api/chicken/collect' && req.method === 'POST') {
    if (needUser()) return;
    const sess = db.chickenSessions.find(x => x.id === String(body.sessionId || '') && x.userId === user.id);
    if (!sess) {
      const done = chickenFinishedResult(user, String(body.sessionId || ''));
      if (done) return sendJson(res, 200, done);
      return sendJson(res, 400, { error: 'No active Chicken Road game. Start a new game.' });
    }
    return sendJson(res, 200, finishChicken(user, sess, chickenPayout(sess),
      sess.step > 0 ? 'Collected' : 'Cancelled - coins back'));
  }

  /* ---------- Quiz Duel (online only) ---------- */
  if (p === '/api/quiz/state') {
    if (needUser()) return;
    settleQuizMatches();
    const m = quizMatchFor(user.id);
    if (m) return sendJson(res, 200, { state: 'matched', match: publicQuizMatch(m, user.id),
      balance: user.balance });
    const waiting = db.quizQueue.find(x => x.userId === user.id);
    if (waiting) return sendJson(res, 200, { state: 'waiting', amount: waiting.amount,
      waitingSince: waiting.at, expiresAt: waiting.expiresAt, serverNow: now(),
      balance: user.balance });
    const last = quizLastResult(user.id);
    return sendJson(res, 200, { state: 'idle',
      lastResult: last ? publicQuizMatch(last, user.id) : null,
      balance: user.balance });
  }
  if (p === '/api/quiz/join' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('quizduel')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    settleQuizMatches();
    const active = quizMatchFor(user.id);
    if (active) return sendJson(res, 200, { ok: true, state: 'matched',
      match: publicQuizMatch(active, user.id), balance: user.balance });
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    db.quizQueue = db.quizQueue.filter(x => x.userId !== user.id);
    const oppEntry = db.quizQueue.find(x => x.amount === amount && x.expiresAt > now());
    if (oppEntry) {
      const oppUser = db.users.find(u => u.id === oppEntry.userId);
      db.quizQueue = db.quizQueue.filter(x => x !== oppEntry);
      if (oppUser && oppUser.balance >= amount && oppUser.status !== 'SUSPENDED') {
        const m = startQuizMatch(oppEntry, { userId: user.id, amount });
        return sendJson(res, 200, { ok: true, state: 'matched',
          match: publicQuizMatch(m, user.id), balance: user.balance });
      }
      // waiting player's balance changed - drop them and wait instead
    }
    const entry = { userId: user.id, amount, at: now(), expiresAt: now() + QUIZ_WAIT_MS };
    db.quizQueue.push(entry);
    saveDb();
    return sendJson(res, 200, { ok: true, state: 'waiting', amount,
      waitingSince: entry.at, expiresAt: entry.expiresAt, serverNow: now(),
      balance: user.balance });
  }
  if (p === '/api/quiz/cancel' && req.method === 'POST') {
    if (needUser()) return;
    const before = db.quizQueue.length;
    db.quizQueue = db.quizQueue.filter(x => x.userId !== user.id);
    if (db.quizQueue.length !== before) saveDb();
    const m = quizMatchFor(user.id);
    return sendJson(res, 200, { ok: true, state: m ? 'matched' : 'idle',
      match: m ? publicQuizMatch(m, user.id) : null, balance: user.balance });
  }
  if (p === '/api/quiz/answer' && req.method === 'POST') {
    if (needUser()) return;
    const m = quizMatchFor(user.id);
    if (!m) return sendJson(res, 400, { error: 'No active Quiz Duel match.' });
    const choice = Math.floor(Number(body.choice));
    if (!(choice >= 0 && choice <= 3)) return sendJson(res, 400, { error: 'Choose one of the 4 answers.' });
    const me = m.players.find(pl => pl.userId === user.id);
    if (me.answer === null || me.answer === undefined) {
      if (now() > m.endsAt) {
        settleQuizMatch(m);
        return sendJson(res, 200, { ok: true, late: true, state: 'finished',
          match: publicQuizMatch(m, user.id), balance: user.balance });
      }
      me.answer = choice; me.answerAt = now();
      saveDb();
    }
    settleQuizMatches();
    return sendJson(res, 200, { ok: true,
      state: m.status === 'finished' ? 'finished' : 'matched',
      match: publicQuizMatch(m, user.id), balance: user.balance });
  }
  if (p === '/api/number/bet' && req.method === 'POST') {
    if (needUser()) return;
    if (!gameOn('numberguess')) return sendJson(res, 400, { error: 'Server Down \u2014 Play Next Game' });
    const number = Math.floor(Number(body.number));
    const amount = Math.floor(Number(body.amount));
    const r = numberRoundInfo();
    if (!number || number < 1 || number > 10) return sendJson(res, 400, { error: 'Choose a number from 1 to 10.' });
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Minimum amount is 1 T Coin.' });
    if (amount > user.balance) return sendJson(res, 400, { error: 'Not enough T Coins in your wallet.' });
    if (r.locked) return sendJson(res, 400, { error: 'Round is locked. Wait for the next round.' });
    debitGame(user, amount, 'GAME_BET', 'Number Guess round ' + r.id + ' - number ' + number);
    db.numberBets.unshift({ id: uid('N'), userId: user.id, roundId: r.id, number, amount,
      settled: false, at: now() });
    pruneGameRecords();
    markPlayed(user);
    saveDb();
    return sendJson(res, 200, { ok: true, balance: user.balance, roundId: r.id, number });
  }
  if (p === '/api/history') {
    if (needUser()) return;
    // per-game last-10 history for the separate game pages (own history only)
    const byAt = arr => arr.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    const roundRow = x => ({ roundId: x.roundId, pick: x.pick, amount: x.amount, settled: x.settled,
      result: x.result || null, won: x.won === undefined ? null : x.won, payout: x.payout || 0, at: x.at });
    const playRow = x => ({ game: x.game, pick: x.pick, result: x.result, amount: x.amount,
      settled: true, won: x.won, payout: x.payout || 0, at: x.at });
    const numberRow = x => ({ roundId: x.roundId, number: x.number, amount: x.amount, settled: x.settled,
      result: x.result || null, won: x.won === undefined ? null : x.won, payout: x.payout || 0, at: x.at });
    const gameHistory = {
      bigsmall: byAt(db.predictions.filter(x => x.userId === user.id)).slice(0, 10).map(roundRow),
      coinflip: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'coinflip')).slice(0, 10).map(playRow),
      dice: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'dice')).slice(0, 10).map(playRow),
      numberguess: byAt(db.numberBets.filter(x => x.userId === user.id)).slice(0, 10).map(numberRow),
      treasure: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'treasure')).slice(0, 10).map(playRow),
      tower: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'tower')).slice(0, 10).map(playRow),
      plinko: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'plinko')).slice(0, 10).map(playRow),
      rps: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'rps')).slice(0, 10).map(playRow),
      mines: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'mines')).slice(0, 10).map(playRow),
      quizduel: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'quizduel')).slice(0, 10).map(playRow),
      chicken: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'chicken')).slice(0, 10).map(playRow)
    };
    return sendJson(res, 200, { gameHistory,
      predictions: db.predictions.filter(x => x.userId === user.id).slice(0, 50)
        .map(x => ({ roundId: x.roundId, pick: x.pick, amount: x.amount, settled: x.settled,
          result: x.result || null, won: x.won === undefined ? null : x.won, payout: x.payout || 0, at: x.at })),
      plays: db.plays.filter(x => x.userId === user.id).slice(0, 50)
        .map(x => ({ game: x.game, pick: x.pick, result: x.result, amount: x.amount,
          won: x.won, payout: x.payout || 0, at: x.at })),
      numberBets: db.numberBets.filter(x => x.userId === user.id).slice(0, 50)
        .map(x => ({ roundId: x.roundId, number: x.number, amount: x.amount, settled: x.settled,
          result: x.result || null, won: x.won === undefined ? null : x.won, payout: x.payout || 0, at: x.at })),
      transactions: db.transactions.filter(x => x.userId === user.id).slice(0, 100) });
  }
  if (p === '/api/claim-five-day' && req.method === 'POST') {
    if (needUser()) return;
    const pu = publicUser(user);
    if (!pu.fiveDayBonusClaimable)
      return sendJson(res, 400, { error: 'Play 5 days in a row to unlock +10 T Coins. Progress: ' + pu.playStreakDays + '/5 days.' });
    user.lastFiveDayClaim = istDate();
    user.fiveDayClaimedStreak = pu.playStreakDays;
    credit(user, 10, 'FIVE_DAY_BONUS', 'Played 5 days in a row');
    saveDb();
    return sendJson(res, 200, { ok: true, balance: user.balance });
  }
  if (p === '/api/announcement') {
    return sendJson(res, 200, { message: db.announcement || '', photo: db.announcementPhoto || '',
      instagramUrl: db.instagramUrl || '' });
  }
  if (p === '/api/instagram') {
    return sendJson(res, 200, { instagramUrl: db.instagramUrl || '' });
  }
  if (p === '/api/membership') {
    if (needUser()) return;
    return sendJson(res, 200, { membership: membershipInfo(user),
      plans: Object.values(MEMBERSHIP_PLANS),
      pendingRequest: db.membershipRequests.find(r => r.userId === user.id && r.status === 'PENDING') || null,
      requests: db.membershipRequests.filter(r => r.userId === user.id).slice(0, 20) });
  }
  if (p === '/api/membership/request' && req.method === 'POST') {
    if (needUser()) return;
    const plan = MEMBERSHIP_PLANS[String(body.level || '')];
    if (!plan) return sendJson(res, 400, { error: 'Choose VIP 299, VVIP 599, VVVIP 999 or LEGEND 1999.' });
    const active = membershipInfo(user);
    if (active && active.level === plan.level)
      return sendJson(res, 400, { error: 'You already have ' + plan.level + ' membership.' });
    if (active && active.rank > plan.rank)
      return sendJson(res, 400, { error: 'You already have ' + active.level + ' membership.' });
    if (db.membershipRequests.some(r => r.userId === user.id && r.level === plan.level && r.status === 'PENDING'))
      return sendJson(res, 400, { error: 'Your ' + plan.level + ' request is already pending with admin.' });
    const r = { id: uid('MEM'), userId: user.id, username: displayName(user), level: plan.level,
      status: 'PENDING', at: now(), note: '' };
    db.membershipRequests.unshift(r);
    db.messages.push({ id: uid('M'), userId: user.id, from: 'user', at: now(), readByAdmin: false,
      text: 'Membership request ' + r.id + ': I would like ' + plan.level + ' membership.' });
    saveDb();
    return sendJson(res, 200, { ok: true, request: r });
  }
  if (p === '/api/membership/claim' && req.method === 'POST') {
    if (needUser()) return;
    const info = membershipInfo(user);
    if (!info) return sendJson(res, 400, { error: 'You do not have an active membership.' });
    if (info.claimedToday) return sendJson(res, 400, { error: 'Today\'s membership coins are already claimed. Come back tomorrow.' });
    if (info.totalClaimed >= info.total) return sendJson(res, 400, { error: 'All membership coins are already claimed.' });
    const amount = membershipClaimAmount(user.membership);
    user.membership.claimDates = user.membership.claimDates || [];
    user.membership.claimDates.push(istDate());
    user.membership.lastClaimDate = istDate();
    user.membership.totalClaimed = (user.membership.totalClaimed || 0) + amount;
    credit(user, amount, 'MEMBERSHIP_CLAIM', info.level + ' daily claim');
    saveDb();
    return sendJson(res, 200, { ok: true, amount, balance: user.balance, membership: membershipInfo(user) });
  }
  if (p === '/api/refer') {
    if (needUser()) return;
    const referred = db.users.filter(u => u.referredBy === user.id)
      .sort((a, b) => b.createdAt - a.createdAt);
    const list = referred.map(u => ({ id: u.id, name: u.displayName || maskContact(u), joinedAt: u.createdAt,
      games: Math.min(REFER_GAMES, betCount(u.id)), gamesNeeded: REFER_GAMES,
      bonusPaid: !!u.referBonusPaid, bonus: REFER_BONUS }));
    const completed = list.filter(x => x.bonusPaid).length;
    return sendJson(res, 200, { referCode: user.referCode,
      bonusPerRefer: REFER_BONUS, gamesNeeded: REFER_GAMES,
      giftAt: REFER_GIFT_AT, giftAmount: REFER_GIFT,
      totalReferred: list.length, completed, pending: list.length - completed,
      giftProgress: Math.min(REFER_GIFT_AT, completed), giftPaid: !!user.referGiftPaid,
      spinsAvailable: user.referSpins || 0, spinSegments: REFER_SPIN_SEGMENTS,
      spinEarning: user.referSpinEarning || 0,
      totalEarning: completed * REFER_BONUS + (user.referGiftPaid ? REFER_GIFT : 0) + (user.referSpinEarning || 0),
      referred: list });
  }
  if (p === '/api/refer/spin' && req.method === 'POST') {
    if (needUser()) return;
    const requestId = String(body.requestId || '').slice(0, 64);
    if (requestId) {
      const dup = db.referSpinLog.find(x => x.userId === user.id && x.requestId === requestId);
      if (dup) return sendJson(res, 200, { ok: true, duplicate: true, segment: dup.segment,
        amount: dup.amount, spinsAvailable: user.referSpins || 0, balance: user.balance });
    }
    if (!(user.referSpins > 0)) return sendJson(res, 400, { error: 'No Lucky Spin left. Refer a friend - when they join, you get one spin.' });
    user.referSpins -= 1;
    const segment = crypto.randomInt(REFER_SPIN_SEGMENTS.length);
    const amount = REFER_SPIN_SEGMENTS[segment];
    db.referSpinLog.unshift({ id: uid('SP'), userId: user.id, segment, amount, requestId, at: now() });
    if (db.referSpinLog.length > 5000) db.referSpinLog = db.referSpinLog.slice(0, 5000);
    user.referSpinEarning = (user.referSpinEarning || 0) + amount;
    if (amount > 0) credit(user, amount, 'REFER_SPIN', 'Refer Lucky Wheel spin', true);
    else addTx(user, 0, 'REFER_SPIN', 'Refer Lucky Wheel spin - 0 T Coins');
    notify(user.id, 'Refer Lucky Wheel',
      amount > 0 ? '+' + amount + ' T Coins from your Refer Lucky Wheel spin.' : 'Your Refer Lucky Wheel spin landed on 0. Better luck next time.', 'refer');
    saveDb();
    return sendJson(res, 200, { ok: true, segment, amount,
      spinsAvailable: user.referSpins, balance: user.balance });
  }
  if (p === '/api/gift-code/redeem' && req.method === 'POST') {
    if (needUser()) return;
    const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!code) return sendJson(res, 400, { error: 'Enter a gift code first.' });
    const gc = (db.giftCodes || []).find(x => x.code === code);
    if (!gc) return sendJson(res, 400, { error: 'This gift code is not valid. Check the code and try again.' });
    if (gc.used) return sendJson(res, 400, { error: 'This code has already been used.' });
    gc.used = true; gc.usedBy = user.id; gc.usedAt = now();
    credit(user, gc.amount, 'GIFT_CODE', 'Gift code redeemed');
    saveDb();
    return sendJson(res, 200, { ok: true, amount: gc.amount,
      balance: user.balance, simpleBalance: user.simpleBalance, toutBalance: user.toutBalance });
  }
  if (p === '/api/leaderboard') {
    const top = [...db.users].sort((a, b) => b.balance - a.balance).slice(0, 20)
      .map((u, i) => { const m = membershipInfo(u); return { rank: i + 1, username: displayName(u), balance: u.balance, totalWins: u.totalWins || 0, badge: badgeInfo(u).badge, membership: m ? m.level : null, tier: m ? m.tier : null, photo: u.photo || '' }; });
    return sendJson(res, 200, { leaderboard: top });
  }
  if (p === '/api/request' && req.method === 'POST') {
    if (needUser()) return;
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Enter a valid amount.' });
    const r = { id: uid('REQ'), kind: 'add', userId: user.id, username: displayName(user), amount,
      status: 'PENDING', at: now(), note: '' };
    db.requests.unshift(r);
    db.messages.push({ id: uid('M'), userId: user.id, from: 'user', at: now(), readByAdmin: false,
      text: 'Add Coin request ' + r.id + ': I would like ' + amount + ' T Coins.' });
    const autoSent = pushRequestAutoMessage(user.id, 'add');
    saveDb();
    return sendJson(res, 200, { ok: true, request: r, autoMessageSent: autoSent });
  }
  if (p === '/api/requests') {
    if (needUser()) return;
    return sendJson(res, 200, { requests: db.requests.filter(r => r.userId === user.id).slice(0, 30) });
  }
  if (p === '/api/tout-request' && req.method === 'POST') {
    if (needUser()) return;
    // galti se do baar tap ho jaye to ek hi request/message jaye (60 second)
    const recent = db.requests.find(r => r.kind === 'tout' && r.userId === user.id &&
      (now() - (r.at || 0)) < 60000);
    if (recent) return sendJson(res, 200, { ok: true, request: recent, duplicate: true });
    const r = { id: uid('REQ'), kind: 'tout', userId: user.id, username: displayName(user),
      amount: 0, status: 'PENDING', at: now(), note: '' };
    db.requests.unshift(r);
    db.messages.push({ id: uid('M'), userId: user.id, from: 'user', at: now(), readByAdmin: false,
      text: 'T Out Coin request ' + r.id + ': I want to talk about T Out Coin.' });
    const autoSent = pushRequestAutoMessage(user.id, 'tout');
    saveDb();
    return sendJson(res, 200, { ok: true, request: r, autoMessageSent: autoSent });
  }
  if (p === '/api/chat' && req.method === 'GET') {
    if (needUser()) return;
    return sendJson(res, 200, { messages: db.messages.filter(m => m.userId === user.id).slice(-100), userPhoto: user.photo || '' });
  }
  if (p === '/api/chat' && req.method === 'POST') {
    if (needUser()) return;
    const text = String(body.text || '').trim().slice(0, 1000);
    const photo = body.photo ? String(body.photo) : '';
    if (photo) { const err = validatePhoto(photo, CHAT_PHOTO_MAX); if (err) return sendJson(res, 400, { error: err }); }
    if (!text && !photo) return sendJson(res, 400, { error: 'Write a message or choose a photo first.' });
    const msg = { id: uid('M'), userId: user.id, from: 'user', text, at: now(), readByAdmin: false };
    if (photo) msg.photo = photo;
    db.messages.push(msg);
    saveDb();
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- AI Help Dost (user) ---------- */
  if (p === '/api/ai-help') {
    if (needUser()) return;
    return sendJson(res, 200, { categories: aiPublicCategories() });
  }
  if (p === '/api/ai-help/ask' && req.method === 'POST') {
    if (needUser()) return;
    const lang = body.lang === 'hi' ? 'hi' : 'en';
    let category = null, question = null, askedText = '';
    if (body.questionId) {
      category = db.aiHelp.categories.find(c => c.id === body.categoryId && c.enabled) || null;
      question = category ? category.questions.find(q => q.id === body.questionId && q.enabled) : null;
      if (!question) return sendJson(res, 404, { error: 'This question is not available now.' });
      askedText = (lang === 'hi' && question.qHi) ? question.qHi : question.q;
    } else {
      askedText = String(body.text || '').trim().slice(0, 1000);
      if (!askedText) return sendJson(res, 400, { error: 'Write your question first.' });
      if (!aiNeedsAdmin(askedText)) {
        const hit = aiMatchQuestion(askedText);
        if (hit) { category = hit.category; question = hit.question; }
      }
    }
    if (question) {
      // AI ne jawab diya - admin ko pareshan nahi karna (readByAdmin true)
      db.messages.push({ id: uid('M'), userId: user.id, from: 'user', text: askedText, at: now(), readByAdmin: true, aiAsked: true });
      const ans = { id: uid('M'), userId: user.id, from: 'ai', text: aiAnswerText(question, lang), at: now(),
        aiCategory: category.name, aiQuestion: question.q };
      if (question.photo) ans.photo = question.photo;
      db.messages.push(ans);
      saveDb();
      return sendJson(res, 200, { ok: true, type: 'ai', answer: ans.text, photo: question.photo || '' });
    }
    // coin/membership ya samajh na aaya sawal - admin jawab dega
    const coinQ = aiNeedsAdmin(askedText);
    db.messages.push({ id: uid('M'), userId: user.id, from: 'user', text: askedText, at: now(),
      readByAdmin: false, needsAdmin: true });
    const reply = coinQ
      ? (lang === 'hi' ? 'Coin aur membership ke liye admin se baat karni hogi. Aapka sawal admin ke paas bhej diya hai, admin yahin jawab dega.'
                       : 'For coins and membership, please talk to admin. Your question is sent to admin, admin will reply here.')
      : (lang === 'hi' ? 'Ye sawal mujhe samajh nahi aaya. Maine admin ke paas bhej diya hai, admin yahin jawab dega. Tab tak upar vishay chun kar game khelna seekh sakte hain.'
                       : 'I could not understand this question. I have sent it to admin, admin will reply here. Meanwhile, pick a topic above to learn how to play a game.');
    db.messages.push({ id: uid('M'), userId: user.id, from: 'ai', text: reply, at: now(), aiEscalated: true });
    saveDb();
    return sendJson(res, 200, { ok: true, type: coinQ ? 'admin-coin' : 'admin-unknown', answer: reply });
  }

  /* ---------- admin (password only, never linked from user UI) ---------- */
  if (p === '/api/admin/login' && req.method === 'POST') {
    if (!safeEqual(String(body.password || ''), ADMIN_PASSWORD))
      return sendJson(res, 401, { error: 'Wrong password.' });
    const token = crypto.randomBytes(24).toString('hex');
    db.adminSessions[token] = now(); saveDb();
    return sendJson(res, 200, { ok: true },
      { 'Set-Cookie': 'tcoin_admin=' + token + '; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax' });
  }
  if (p === '/api/admin/logout' && req.method === 'POST') {
    const t = parseCookies(req).tcoin_admin; if (t) delete db.adminSessions[t]; saveDb();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'tcoin_admin=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (p.startsWith('/api/admin/')) {
    if (needAdmin()) return;
    if (p === '/api/admin/bonus-all' && req.method === 'POST') {
      const amount = Math.floor(Number(body.amount));
      if (!amount || amount < 1 || amount > 100000)
        return sendJson(res, 400, { error: 'Enter a bonus amount (1 to 100000).' });
      const reason = String(body.reason || 'Bonus from admin').trim().slice(0, 200) || 'Bonus from admin';
      let count = 0;
      for (const u of db.users) {
        credit(u, amount, 'ALL_BONUS', reason, true);
        notify(u.id, 'Bonus from Admin', '+' + amount + ' T Coins - ' + reason, 'bonus');
        count++;
      }
      logAdmin('BONUS_ALL', amount + ' T Coins to ' + count + ' users - ' + reason);
      saveDb();
      return sendJson(res, 200, { ok: true, amount, count, total: amount * count });
    }
    if (p === '/api/admin/gift-codes/generate' && req.method === 'POST') {
      const amount = Math.floor(Number(body.amount));
      const count = Math.floor(Number(body.count));
      if (!amount || amount < 1 || amount > 100000)
        return sendJson(res, 400, { error: 'Enter gift code value (1 to 100000 T Coins).' });
      if (!count || count < 1 || count > 500)
        return sendJson(res, 400, { error: 'Enter how many codes (1 to 500).' });
      db.giftCodes = Array.isArray(db.giftCodes) ? db.giftCodes : [];
      const seen = new Set(db.giftCodes.map(x => x.code));
      const codes = [];
      for (let i = 0; i < count; i++) {
        const code = makeGiftCode(seen);
        seen.add(code);
        db.giftCodes.push({ code, amount, used: false, usedBy: null, createdAt: now(), usedAt: null });
        codes.push(code);
      }
      // Log me sirf ginti aur keemat - code kabhi history me nahi dikhta.
      logAdmin('GIFT_CODES', count + ' gift codes of ' + amount + ' T Coins generated');
      saveDb();
      return sendJson(res, 200, { ok: true, amount, count, codes });
    }
    if (p === '/api/admin/notify-user' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      const title = String(body.title || '').trim().slice(0, 80);
      const text = String(body.text || '').trim().slice(0, 300);
      if (!title || !text) return sendJson(res, 400, { error: 'Write a title and a message first.' });
      notify(u.id, title, text, 'admin');
      logAdmin('NOTIFY_USER', displayName(u) + ' (' + u.id + '): ' + title);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/admin/set-password' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      const pw = String(body.password || '');
      if (pw.length < 6) return sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
      u.password = hashPassword(pw);
      // log the user out everywhere so only the new password works
      for (const t of Object.keys(db.sessions)) if (db.sessions[t] === u.id) delete db.sessions[t];
      notify(u.id, 'Password Changed', 'Admin has set a new password for your account.', 'admin');
      logAdmin('SET_PASSWORD', displayName(u) + ' (' + u.id + ') - new password set by admin');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/delete-user' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      const label = displayName(u) + ' (' + u.id + ', ' + (u.contact || '') + ')';
      db.users = db.users.filter(x => x.id !== u.id);
      db.transactions = db.transactions.filter(x => x.userId !== u.id);
      db.predictions = db.predictions.filter(x => x.userId !== u.id);
      db.numberBets = (db.numberBets || []).filter(x => x.userId !== u.id);
      db.plays = (db.plays || []).filter(x => x.userId !== u.id);
      db.towerSessions = (db.towerSessions || []).filter(x => x.userId !== u.id);
      db.minesSessions = (db.minesSessions || []).filter(x => x.userId !== u.id);
      db.chickenSessions = (db.chickenSessions || []).filter(x => x.userId !== u.id);
      db.quizQueue = (db.quizQueue || []).filter(x => x.userId !== u.id);
      db.messages = db.messages.filter(x => x.userId !== u.id);
      db.notifications = (db.notifications || []).filter(x => x.userId !== u.id);
      db.requests = db.requests.filter(x => x.userId !== u.id);
      db.membershipRequests = db.membershipRequests.filter(x => x.userId !== u.id);
      db.scratchLog = (db.scratchLog || []).filter(x => x.userId !== u.id);
      db.referSpinLog = (db.referSpinLog || []).filter(x => x.userId !== u.id);
      for (const t of Object.keys(db.sessions)) if (db.sessions[t] === u.id) delete db.sessions[t];
      // people this user referred keep their accounts; refer link just ends
      for (const x of db.users) if (x.referredBy === u.id) x.referredBy = null;
      logAdmin('DELETE_USER', label + ' deleted by admin');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/help-requests') {
      const list = (db.helpRequests || []).slice(0, 100).map(hr => {
        const u = hr.userId ? db.users.find(x => x.id === hr.userId) : null;
        return { id: hr.id, userId: hr.userId, contact: hr.contact,
          username: u ? displayName(u) : (hr.username || ''),
          accountFound: !!u, status: hr.status, readByAdmin: !!hr.readByAdmin,
          messages: hr.messages, at: hr.at, updatedAt: hr.updatedAt };
      });
      return sendJson(res, 200, { helpRequests: list,
        unread: list.filter(x => !x.readByAdmin && x.status === 'OPEN').length });
    }
    if (p === '/api/admin/help-reply' && req.method === 'POST') {
      const hr = (db.helpRequests || []).find(x => x.id === body.id);
      if (!hr) return sendJson(res, 404, { error: 'Help request not found.' });
      const text = String(body.text || '').trim().slice(0, 500);
      if (text) hr.messages.push({ from: 'admin', text, at: now() });
      if (body.done) hr.status = 'DONE';
      hr.readByAdmin = true; hr.updatedAt = now();
      logAdmin('HELP_REPLY', hr.contact + (body.done ? ' - marked done' : ' - replied'));
      saveDb();
      return sendJson(res, 200, { ok: true, status: hr.status, messages: hr.messages });
    }
    if (p === '/api/admin/announcement' && req.method === 'GET') {
      return sendJson(res, 200, { message: db.announcement || '', photo: db.announcementPhoto || '' });
    }
    if (p === '/api/admin/announcement' && req.method === 'POST') {
      if ('photo' in body) {
        const photo = String(body.photo || '');
        if (photo) {
          const err = validatePhoto(photo, ANNOUNCE_PHOTO_MAX);
          if (err) return sendJson(res, 400, { error: err });
        }
        db.announcementPhoto = photo;
      }
      if ('message' in body) db.announcement = String(body.message || '').trim().slice(0, 500);
      logAdmin('ANNOUNCEMENT', 'Message ' + (db.announcement ? 'set' : 'cleared') +
        ', photo ' + (db.announcementPhoto ? 'set' : 'cleared'));
      saveDb();
      return sendJson(res, 200, { ok: true, message: db.announcement, photo: db.announcementPhoto });
    }
    if (p === '/api/admin/request-messages' && req.method === 'GET') {
      return sendJson(res, 200, { add: db.requestMessages.add, tout: db.requestMessages.tout });
    }
    if (p === '/api/admin/request-messages' && req.method === 'POST') {
      const kind = body.kind === 'tout' ? 'tout' : body.kind === 'add' ? 'add' : '';
      if (!kind) return sendJson(res, 400, { error: 'kind add ya tout hona chahiye.' });
      const c = db.requestMessages[kind];
      if ('photo' in body) {
        const photo = String(body.photo || '');
        if (photo) {
          const err = validatePhoto(photo, ANNOUNCE_PHOTO_MAX);
          if (err) return sendJson(res, 400, { error: err });
        }
        c.photo = photo;
      }
      if ('message' in body) c.message = String(body.message || '').trim().slice(0, 1000);
      if ('enabled' in body) c.enabled = !!body.enabled;
      logAdmin('REQUEST_MESSAGE', (kind === 'add' ? 'Add T Coin' : 'T Out Coin') +
        ' turant message ' + (c.enabled ? 'CHALU' : 'BAND') +
        ', message ' + (c.message ? 'set' : 'khaali') + ', photo ' + (c.photo ? 'set' : 'khaali'));
      saveDb();
      return sendJson(res, 200, { ok: true, add: db.requestMessages.add, tout: db.requestMessages.tout });
    }
    if (p === '/api/admin/instagram' && req.method === 'GET') {
      return sendJson(res, 200, { instagramUrl: db.instagramUrl || '' });
    }
    if (p === '/api/admin/instagram' && req.method === 'POST') {
      const raw = String(body.url != null ? body.url : (body.instagramUrl || '')).trim();
      const url = normalizeInstagramUrl(raw);
      if (url === null)
        return sendJson(res, 400, { error: 'Paste a valid link like https://www.instagram.com/yourname' });
      db.instagramUrl = url;
      logAdmin('INSTAGRAM_LINK', url ? ('Set to ' + url) : 'Cleared (ball shows Server Down)');
      saveDb();
      return sendJson(res, 200, { ok: true, instagramUrl: db.instagramUrl });
    }
    if (p === '/api/admin/broadcasts' && req.method === 'GET') {
      return sendJson(res, 200, { broadcasts: db.broadcasts.slice().sort((a, b) => b.at - a.at) });
    }
    if (p === '/api/admin/broadcast' && req.method === 'POST') {
      const message = String(body.message || '').trim().slice(0, 1000);
      const photo = String(body.photo || '');
      if (!message && !photo) return sendJson(res, 400, { error: 'Write a message or choose a photo first.' });
      if (photo) { const err = validatePhoto(photo, BROADCAST_PHOTO_MAX); if (err) return sendJson(res, 400, { error: err }); }
      const b = { id: uid('BC'), message, photo, active: true, at: now() };
      db.broadcasts.unshift(b);
      for (const u of db.users) notify(u.id, 'Admin Broadcast', message || 'New message from admin.', 'broadcast');
      logAdmin('BROADCAST_SEND', message.slice(0, 120) || '(photo)');
      saveDb();
      return sendJson(res, 200, { ok: true, broadcast: b });
    }
    if (p === '/api/admin/broadcast-action' && req.method === 'POST') {
      const b = db.broadcasts.find(x => x.id === body.id);
      if (!b) return sendJson(res, 404, { error: 'Broadcast not found.' });
      if (body.action === 'delete') {
        db.broadcasts = db.broadcasts.filter(x => x.id !== b.id);
        logAdmin('BROADCAST_DELETE', b.message.slice(0, 120) || '(photo)');
      } else if (body.action === 'off' || body.action === 'on') {
        b.active = body.action === 'on';
        logAdmin(b.active ? 'BROADCAST_ON' : 'BROADCAST_OFF', b.message.slice(0, 120) || '(photo)');
      } else return sendJson(res, 400, { error: 'Unknown action.' });
      saveDb();
      return sendJson(res, 200, { ok: true, broadcasts: db.broadcasts.slice().sort((a, x) => x.at - a.at) });
    }
    if (p === '/api/admin/memberships') {
      const members = db.users.filter(u => membershipInfo(u)).map(u => ({
        id: u.id, username: displayName(u), contact: u.contact || '', balance: u.balance,
        simpleBalance: ensureWallet(u).simpleBalance, toutBalance: u.toutBalance, wallets: walletInfo(u),
        photo: u.photo || '', membership: membershipInfo(u) }));
      return sendJson(res, 200, { requests: db.membershipRequests.slice(0, 100), members });
    }
    if (p === '/api/admin/membership-request-action' && req.method === 'POST') {
      const r = db.membershipRequests.find(x => x.id === body.requestId);
      if (!r || r.status !== 'PENDING') return sendJson(res, 400, { error: 'Request not pending.' });
      const u = db.users.find(x => x.id === r.userId);
      r.note = String(body.note || '').slice(0, 200);
      if (body.approve) {
        r.status = 'APPROVED';
        if (u) grantMembership(u, r.level);
        db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(),
          text: 'Your ' + r.level + ' membership request ' + r.id + ' is approved. Open the Membership page to claim your daily T Coins.' });
        notify(r.userId, 'Membership Approved', 'Your ' + r.level + ' membership is approved.', 'membership');
      } else {
        r.status = 'REJECTED';
        db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(),
          text: 'Your ' + r.level + ' membership request ' + r.id + ' was not approved. Please chat with us for help.' });
        notify(r.userId, 'Membership Request', 'Your ' + r.level + ' membership request was not approved.', 'membership');
      }
      if (r.note) db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(), text: 'Note: ' + r.note });
      logAdmin(body.approve ? 'MEMBERSHIP_APPROVE' : 'MEMBERSHIP_REJECT',
        r.username + ' (' + r.userId + ') ' + r.level + (r.note ? ' - ' + r.note : ''));
      saveDb();
      return sendJson(res, 200, { ok: true, status: r.status });
    }
    if (p === '/api/admin/membership' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      const level = String(body.level || '');
      if (!level) {
        const old = membershipInfo(u);
        delete u.membership;
        db.messages.push({ id: uid('M'), userId: u.id, from: 'admin', at: now(),
          text: 'Your membership has been removed by admin.' });
        notify(u.id, 'Membership Removed', 'Your membership has been removed by admin.', 'membership');
        logAdmin('MEMBERSHIP_REMOVE', u.username + ' (' + u.id + ')' + (old ? ' was ' + old.level : ''));
        saveDb();
        return sendJson(res, 200, { ok: true, membership: null });
      }
      if (!MEMBERSHIP_PLANS[level]) return sendJson(res, 400, { error: 'Choose VIP 299, VVIP 599, VVVIP 999 or LEGEND 1999.' });
      const info = grantMembership(u, level);
      db.messages.push({ id: uid('M'), userId: u.id, from: 'admin', at: now(),
        text: 'Admin has given you ' + level + ' membership. Open the Membership page to claim your daily T Coins.' });
      notify(u.id, 'Membership Activated', 'Admin has given you ' + level + ' membership.', 'membership');
      logAdmin('MEMBERSHIP_GIVE', u.username + ' (' + u.id + ') ' + level);
      saveDb();
      return sendJson(res, 200, { ok: true, membership: info });
    }
    if (p === '/api/admin/stats') {
      const r = roundInfo();
      const roundBets = db.predictions.filter(x => x.roundId === r.id);
      const today = istDate();
      const todayBets = db.predictions.filter(x => istDate(x.at) === today);
      return sendJson(res, 200, {
        gamePaused: !gameOn('bigsmall'),
        games: gamesStatus(), gameStats: gameStats(),
        storage: storageStatus,
        storageError: storageError,
        totalCoinsInWallets: db.users.reduce((s, u) => s + u.balance, 0),
        roundsToday: new Set(todayBets.map(x => x.roundId)).size,
        betsToday: todayBets.length,
        totalBetAmount: db.predictions.reduce((s, x) => s + x.amount, 0),
        betAmountToday: todayBets.reduce((s, x) => s + x.amount, 0),
        newUsersToday: db.users.filter(u => istDate(u.createdAt) === today).length,
        totalUsers: db.users.length,
        activeUsers: db.users.filter(u => u.status === 'ACTIVE').length,
        suspendedUsers: db.users.filter(u => u.status === 'SUSPENDED').length,
        coinsInCirculation: db.users.reduce((s, u) => s + u.balance, 0),
        pendingRequests: db.requests.filter(x => x.status === 'PENDING').length,
        pendingMembershipRequests: db.membershipRequests.filter(x => x.status === 'PENDING').length,
        activeMembers: db.users.filter(u => membershipInfo(u)).length,
        totalRefers: db.users.filter(u => u.referredBy).length,
        completedRefers: db.users.filter(u => u.referredBy && u.referBonusPaid).length,
        unreadMessages: db.messages.filter(m => m.from === 'user' && !m.readByAdmin).length,
        report: (() => {
          const txToday = db.transactions.filter(x => istDate(x.at) === today);
          const betToday = txToday.filter(x => x.type === 'GAME_BET')
            .reduce((sum, x) => sum + Math.abs(x.amount), 0);
          const paidToday = txToday.filter(x => x.amount > 0)
            .reduce((sum, x) => sum + x.amount, 0);
          return { newUsersToday: db.users.filter(u => istDate(u.createdAt) === today).length,
            activeToday: db.users.filter(u => istDate(u.lastActiveAt || 0) === today ||
              (u.playDays || []).includes(today) || istDate(u.createdAt) === today).length,
            coinsBetToday: betToday, coinsPaidToday: paidToday,
            totalUsers: db.users.length,
            openHelpRequests: (db.helpRequests || []).filter(x => x.status === 'OPEN' && !x.readByAdmin).length };
        })(),
        totalBets: db.predictions.length,
        currentRound: publicRound(),
        currentRoundBets: { count: roundBets.length,
          big: roundBets.filter(x => x.pick === 'BIG').reduce((s, x) => s + x.amount, 0),
          small: roundBets.filter(x => x.pick === 'SMALL').reduce((s, x) => s + x.amount, 0) },
        lastResults: pastResults(10) });
    }
    if (p === '/api/admin/users') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const sort = url.searchParams.get('sort') || 'newest';
      let arr = db.users.filter(u => !q || u.id.toLowerCase().includes(q) || u.username.toLowerCase().includes(q) || (u.displayName || '').toLowerCase().includes(q) || (u.contact || '').toLowerCase().includes(q));
      if (sort === 'balance') arr.sort((a, b) => b.balance - a.balance);
      else if (sort === 'wins') arr.sort((a, b) => (b.totalWins || 0) - (a.totalWins || 0));
      else arr.sort((a, b) => b.createdAt - a.createdAt);
      const list = arr.map(u => Object.assign(publicUser(u), { welcomeBonus: !!u.welcomeBonus }));
      return sendJson(res, 200, { users: list.slice(0, 200) });
    }
    if (p === '/api/admin/adjust' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      const amount = Math.floor(Number(body.amount));
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      if (!amount) return sendJson(res, 400, { error: 'Enter an amount.' });
      if (amount < 0 && u.balance + amount < 0) return sendJson(res, 400, { error: 'User balance is less than that.' });
      credit(u, amount, amount > 0 ? 'ADMIN_CREDIT' : 'ADMIN_DEDUCT',
        String(body.reason || (amount > 0 ? 'Coins added by admin' : 'Coins deducted by admin')).slice(0, 200));
      logAdmin(amount > 0 ? 'COIN_CREDIT' : 'COIN_DEDUCT',
        u.username + ' (' + u.id + ') ' + (amount > 0 ? '+' : '') + amount + ' T Coins. New balance ' + u.balance);
      saveDb();
      return sendJson(res, 200, { ok: true, balance: u.balance, simpleBalance: u.simpleBalance, toutBalance: u.toutBalance, wallets: walletInfo(u) });
    }
    if (p === '/api/admin/suspend' && req.method === 'POST') {
      const u = db.users.find(x => x.id === body.userId);
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      u.status = body.suspend ? 'SUSPENDED' : 'ACTIVE';
      logAdmin(body.suspend ? 'SUSPEND' : 'ACTIVATE', u.username + ' (' + u.id + ')'); saveDb();
      return sendJson(res, 200, { ok: true, status: u.status });
    }
    if (p === '/api/admin/requests') return sendJson(res, 200, { requests: db.requests.slice(0, 100) });
    if (p === '/api/admin/request-action' && req.method === 'POST') {
      const r = db.requests.find(x => x.id === body.requestId);
      if (!r || r.status !== 'PENDING') return sendJson(res, 400, { error: 'Request not pending.' });
      const u = db.users.find(x => x.id === r.userId);
      if (r.kind === 'tout') {
        r.status = body.approve ? 'APPROVED' : 'REJECTED';
        db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(),
          text: body.approve
            ? 'Your T Out Coin request ' + r.id + ' is approved. Admin will talk with you here.'
            : 'Your T Out Coin request ' + r.id + ' was not approved. Please chat with us for help.' });
      } else if (body.approve) {
        r.status = 'APPROVED';
        if (u) credit(u, r.amount, 'ADD_COIN_REQUEST', 'Request ' + r.id + ' approved');
        db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(),
          text: 'Your Add Coin request ' + r.id + ' is approved. ' + r.amount + ' T Coins added to your wallet.' });
      } else {
        r.status = 'REJECTED';
        db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(),
          text: 'Your Add Coin request ' + r.id + ' was not approved. Please chat with us for help.' });
      }
      r.note = String(body.note || '').slice(0, 200);
      if (r.note) db.messages.push({ id: uid('M'), userId: r.userId, from: 'admin', at: now(), text: 'Note: ' + r.note });
      logAdmin(body.approve ? 'REQUEST_APPROVE' : 'REQUEST_REJECT',
        r.username + ' (' + r.userId + ') ' + (r.kind === 'tout' ? 'T Out Coin' : r.amount + ' T Coins') + (r.note ? ' - ' + r.note : ''));
      saveDb();
      return sendJson(res, 200, { ok: true, status: r.status });
    }
    if (p === '/api/admin/threads') {
      const byUser = {};
      for (const m of db.messages) {
        byUser[m.userId] = byUser[m.userId] || { userId: m.userId, last: '', at: 0, unread: 0 };
        if (m.at >= byUser[m.userId].at) { byUser[m.userId].last = m.text || (m.photo ? 'Photo' : (m.photoExpired ? 'Photo expired' : '')); byUser[m.userId].at = m.at; }
        if (m.from === 'user' && !m.readByAdmin) byUser[m.userId].unread++;
        if (m.from === 'ai' && !m.aiEscalated) byUser[m.userId].aiAnswered = (byUser[m.userId].aiAnswered || 0) + 1;
        if (m.needsAdmin) byUser[m.userId].waitingAdmin = (byUser[m.userId].waitingAdmin || 0) + 1;
      }
      const threads = Object.values(byUser).sort((a, b) => b.at - a.at).map(t => {
        const u = db.users.find(x => x.id === t.userId);
        if (u) ensureWallet(u);
        return Object.assign(t, { username: u ? displayName(u) : t.userId, contact: u ? (u.contact || '') : '', balance: u ? u.balance : 0, simpleBalance: u ? u.simpleBalance : 0, toutBalance: u ? u.toutBalance : 0, wallets: u ? walletInfo(u) : null, photo: u ? (u.photo || '') : '' });
      });
      return sendJson(res, 200, { threads });
    }
    if (p === '/api/admin/chat' && req.method === 'GET') {
      const userId = url.searchParams.get('userId');
      db.messages.forEach(m => { if (m.userId === userId && m.from === 'user') m.readByAdmin = true; });
      saveDb();
      const cu = db.users.find(x => x.id === userId);
      return sendJson(res, 200, { messages: db.messages.filter(m => m.userId === userId).slice(-100), userPhoto: cu ? (cu.photo || '') : '', username: cu ? displayName(cu) : userId, balance: cu ? cu.balance : 0, simpleBalance: cu ? ensureWallet(cu).simpleBalance : 0, toutBalance: cu ? cu.toutBalance : 0, wallets: cu ? walletInfo(cu) : null });
    }
    if (p === '/api/admin/chat' && req.method === 'POST') {
      const text = String(body.text || '').trim().slice(0, 1000);
      const photo = body.photo ? String(body.photo) : '';
      if (!db.users.some(u => u.id === body.userId)) return sendJson(res, 404, { error: 'User not found.' });
      if (photo) { const err = validatePhoto(photo, CHAT_PHOTO_MAX); if (err) return sendJson(res, 400, { error: err }); }
      if (!text && !photo) return sendJson(res, 400, { error: 'Write a message or choose a photo first.' });
      const msg = { id: uid('M'), userId: body.userId, from: 'admin', text, at: now() };
      if (photo) msg.photo = photo;
      db.messages.push(msg);
      for (const m of db.messages) if (m.userId === body.userId && m.needsAdmin) m.needsAdmin = false;
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    /* ---------- AI Sawal-Jawab (admin, aasaan) ---------- */
    if (p === '/api/admin/ai-help') {
      const nameOf = id => { const u = db.users.find(x => x.id === id); return u ? displayName(u) : id; };
      const waiting = db.messages.filter(m => m.needsAdmin)
        .sort((a, b) => b.at - a.at).slice(0, 30)
        .map(m => ({ userId: m.userId, username: nameOf(m.userId), text: m.text, at: m.at }));
      const recentAi = db.messages.filter(m => m.from === 'ai' && !m.aiEscalated)
        .sort((a, b) => b.at - a.at).slice(0, 20)
        .map(m => ({ userId: m.userId, username: nameOf(m.userId), category: m.aiCategory || '', question: m.aiQuestion || '', at: m.at }));
      const adminCats = db.aiHelp.categories.map(c => Object.assign({}, c, {
        questions: c.questions.map(q => Object.assign({}, q,
          { gameName: q.game ? (GAME_NAMES[q.game] || q.game) : '' })) }));
      return sendJson(res, 200, { categories: adminCats, waiting, recentAi,
        aiAnsweredTotal: db.messages.filter(m => m.from === 'ai' && !m.aiEscalated).length,
        waitingTotal: db.messages.filter(m => m.needsAdmin).length });
    }
    if (p === '/api/admin/ai-help/category' && req.method === 'POST') {
      const name = String(body.name || '').trim().slice(0, 60);
      const nameHi = String(body.nameHi || '').trim().slice(0, 60);
      if (!name) return sendJson(res, 400, { error: 'Pehle vishay ka naam likho.' });
      let c = body.id ? db.aiHelp.categories.find(x => x.id === body.id) : null;
      if (body.id && !c) return sendJson(res, 404, { error: 'Vishay nahi mila.' });
      if (c) { c.name = name; c.nameHi = nameHi; logAdmin('AI_CATEGORY_EDIT', name); }
      else {
        c = { id: uid('AC'), builtin: '', name, nameHi, enabled: true, questions: [] };
        db.aiHelp.categories.push(c);
        logAdmin('AI_CATEGORY_ADD', name);
      }
      saveDb();
      return sendJson(res, 200, { ok: true, category: c });
    }
    if (p === '/api/admin/ai-help/category-toggle' && req.method === 'POST') {
      const c = db.aiHelp.categories.find(x => x.id === body.id);
      if (!c) return sendJson(res, 404, { error: 'Vishay nahi mila.' });
      c.enabled = !!body.enabled;
      logAdmin(c.enabled ? 'AI_CATEGORY_ON' : 'AI_CATEGORY_OFF', c.name);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/ai-help/category-delete' && req.method === 'POST') {
      const c = db.aiHelp.categories.find(x => x.id === body.id);
      if (!c) return sendJson(res, 404, { error: 'Vishay nahi mila.' });
      if (c.builtin === 'games')
        return sendJson(res, 400, { error: 'Games vishay apne aap banta hai, ise mita nahi sakte. Chaaaho to Band Karo dabaa do, user ko nahi dikhega.' });
      db.aiHelp.categories = db.aiHelp.categories.filter(x => x.id !== c.id);
      logAdmin('AI_CATEGORY_DELETE', c.name + ' (' + c.questions.length + ' sawal)');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/ai-help/question' && req.method === 'POST') {
      const c = db.aiHelp.categories.find(x => x.id === body.categoryId);
      if (!c) return sendJson(res, 404, { error: 'Vishay nahi mila.' });
      const q = String(body.q || '').trim().slice(0, 300);
      const a = String(body.a || '').trim().slice(0, 2000);
      if (!q) return sendJson(res, 400, { error: 'Pehle sawal likho.' });
      if (!a) return sendJson(res, 400, { error: 'Jawab likho, tabhi user ko jawab jayega.' });
      let item = body.id ? c.questions.find(x => x.id === body.id) : null;
      if (body.id && !item) return sendJson(res, 404, { error: 'Sawal nahi mila.' });
      if (!item) { item = { id: uid('AQ'), photo: '', enabled: true }; c.questions.push(item); }
      item.q = q; item.a = a;
      item.qHi = String(body.qHi || '').trim().slice(0, 300);
      item.aHi = String(body.aHi || '').trim().slice(0, 2000);
      if (body.photo !== undefined) {
        const photo = body.photo ? String(body.photo) : '';
        if (photo) { const err = validatePhoto(photo, AI_PHOTO_MAX); if (err) return sendJson(res, 400, { error: err }); }
        item.photo = photo;
      }
      logAdmin(body.id ? 'AI_QUESTION_EDIT' : 'AI_QUESTION_ADD', c.name + ': ' + q.slice(0, 80));
      saveDb();
      return sendJson(res, 200, { ok: true, question: item });
    }
    if (p === '/api/admin/ai-help/question-toggle' && req.method === 'POST') {
      const c = db.aiHelp.categories.find(x => x.id === body.categoryId);
      const item = c && c.questions.find(x => x.id === body.id);
      if (!item) return sendJson(res, 404, { error: 'Sawal nahi mila.' });
      item.enabled = !!body.enabled;
      logAdmin(item.enabled ? 'AI_QUESTION_ON' : 'AI_QUESTION_OFF', c.name + ': ' + item.q.slice(0, 80));
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/ai-help/question-delete' && req.method === 'POST') {
      const c = db.aiHelp.categories.find(x => x.id === body.categoryId);
      const item = c && c.questions.find(x => x.id === body.id);
      if (!item) return sendJson(res, 404, { error: 'Sawal nahi mila.' });
      c.questions = c.questions.filter(x => x.id !== item.id);
      logAdmin('AI_QUESTION_DELETE', c.name + ': ' + item.q.slice(0, 80));
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/admin/user-detail') {
      const u = db.users.find(x => x.id === url.searchParams.get('userId'));
      if (!u) return sendJson(res, 404, { error: 'User not found.' });
      const bets = db.predictions.filter(x => x.userId === u.id);
      const settled = bets.filter(x => x.settled);
      return sendJson(res, 200, {
        user: Object.assign(publicUser(u), { welcomeBonus: !!u.welcomeBonus, password: 'hidden (secure)' }),
        stats: { totalBets: bets.length, totalBetAmount: bets.reduce((s, x) => s + x.amount, 0),
          wins: settled.filter(x => x.won).length, losses: settled.filter(x => !x.won).length,
          totalWon: settled.reduce((s, x) => s + (x.payout || 0), 0) },
        transactions: db.transactions.filter(x => x.userId === u.id).slice(0, 50),
        bets: bets.slice(0, 50).map(x => ({ roundId: x.roundId, pick: x.pick, amount: x.amount,
          settled: x.settled, result: x.result || null, won: x.won === undefined ? null : x.won,
          payout: x.payout || 0, at: x.at })) });
    }
    if (p === '/api/admin/rounds') {
      const cur = roundInfo().id, out = [];
      for (let i = 0; i < 10; i++) {
        const id = cur - i;
        const r = roundInfo(id * ROUND_MS + 1);
        const bets = db.predictions.filter(x => x.roundId === id);
        out.push({ id, result: i === 0 ? null : r.result, live: i === 0,
          startAt: r.start, totalBets: bets.length,
          totalAmount: bets.reduce((s, x) => s + x.amount, 0),
          bigAmount: bets.filter(x => x.pick === 'BIG').reduce((s, x) => s + x.amount, 0),
          smallAmount: bets.filter(x => x.pick === 'SMALL').reduce((s, x) => s + x.amount, 0),
          bigCount: bets.filter(x => x.pick === 'BIG').length,
          smallCount: bets.filter(x => x.pick === 'SMALL').length });
      }
      return sendJson(res, 200, { rounds: out, gamePaused: !gameOn('bigsmall'), games: gamesStatus() });
    }
    if (p === '/api/admin/games') {
      return sendJson(res, 200, { games: gamesStatus(), stats: gameStats(),
        names: GAME_NAMES });
    }
    if (p === '/api/admin/game-toggle' && req.method === 'POST') {
      const g = String(body.game || '');
      if (!GAME_NAMES[g]) return sendJson(res, 400, { error: 'Unknown game.' });
      db.gameEnabled[g] = !!body.enabled;
      logAdmin(body.enabled ? 'GAME_ON' : 'GAME_OFF',
        GAME_NAMES[g] + (body.enabled ? ' turned ON' : ' turned OFF (Server Down for users)'));
      saveDb();
      return sendJson(res, 200, { ok: true, games: gamesStatus() });
    }
    if (p === '/api/admin/game-pause' && req.method === 'POST') {
      db.gameEnabled.bigsmall = !body.paused;
      logAdmin(body.paused ? 'GAME_OFF' : 'GAME_ON',
        'BIG & SMALL' + (body.paused ? ' turned OFF (Server Down for users)' : ' turned ON'));
      saveDb();
      return sendJson(res, 200, { ok: true, gamePaused: !gameOn('bigsmall'), games: gamesStatus() });
    }
    if (p === '/api/admin/refer') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const referred = db.users.filter(u => u.referredBy);
      const byReferrer = {};
      for (const u of referred) {
        const r = db.users.find(x => x.id === u.referredBy);
        if (!r) continue;
        byReferrer[r.id] = byReferrer[r.id] || { id: r.id, username: displayName(r),
          contact: r.contact || '', referCode: r.referCode || '', total: 0, completed: 0,
          pending: 0, coinsEarned: 0, giftPaid: !!r.referGiftPaid, giftPaidAt: r.referGiftPaidAt || null, referred: [] };
        const row = byReferrer[r.id];
        row.total++;
        if (u.referBonusPaid) { row.completed++; row.coinsEarned += REFER_BONUS; } else row.pending++;
        row.referred.push({ id: u.id, username: displayName(u), contact: u.contact || '',
          games: Math.min(REFER_GAMES, betCount(u.id)), gamesNeeded: REFER_GAMES,
          bonusPaid: !!u.referBonusPaid, bonusPaidAt: u.referBonusPaidAt || null, joinedAt: u.createdAt });
      }
      for (const row of Object.values(byReferrer)) if (row.giftPaid) row.coinsEarned += REFER_GIFT;
      let perUser = Object.values(byReferrer)
        .sort((a, b) => b.completed - a.completed || b.total - a.total);
      let activity = referred.slice().sort((a, b) => b.createdAt - a.createdAt).map(u => {
        const r = db.users.find(x => x.id === u.referredBy);
        return { referrerId: u.referredBy, referrer: r ? displayName(r) : u.referredBy,
          referrerContact: r ? (r.contact || '') : '',
          referredId: u.id, referred: displayName(u), referredContact: u.contact || '',
          games: Math.min(REFER_GAMES, betCount(u.id)), gamesNeeded: REFER_GAMES,
          bonusPaid: !!u.referBonusPaid, bonusPaidAt: u.referBonusPaidAt || null, joinedAt: u.createdAt };
      });
      if (q) {
        perUser = perUser.filter(r => (r.id + ' ' + r.username + ' ' + r.contact + ' ' + r.referCode).toLowerCase().includes(q));
        activity = activity.filter(a => (a.referrerId + ' ' + a.referrer + ' ' + a.referredId + ' ' + a.referred).toLowerCase().includes(q));
      }
      const completed = referred.filter(u => u.referBonusPaid).length;
      const giftUsers = db.users.filter(u => u.referGiftPaid);
      return sendJson(res, 200, {
        totals: { totalRefers: referred.length, completed, pending: referred.length - completed,
          bonusPerRefer: REFER_BONUS, gamesNeeded: REFER_GAMES,
          giftAt: REFER_GIFT_AT, giftAmount: REFER_GIFT,
          coinsGiven: completed * REFER_BONUS + giftUsers.length * REFER_GIFT,
          giftCount: giftUsers.length,
          giftUsers: giftUsers.map(u => ({ id: u.id, username: displayName(u), at: u.referGiftPaidAt || null })) },
        perUser: perUser.slice(0, 200), activity: activity.slice(0, 100) });
    }
    if (p === '/api/admin/leaderboard') {
      const top = [...db.users].sort((a, b) => b.balance - a.balance).slice(0, 20)
        .map((u, i) => { const m = membershipInfo(u); return { rank: i + 1, id: u.id, username: displayName(u), contact: u.contact || '', badge: badgeInfo(u).badge, balance: u.balance,
          totalWins: u.totalWins || 0, totalRounds: u.totalRounds || 0, status: u.status,
          membership: m ? m.level : null, tier: m ? m.tier : null, photo: u.photo || '' }; });
      return sendJson(res, 200, { leaderboard: top });
    }
    if (p === '/api/admin/log') return sendJson(res, 200, { log: db.adminLog.slice(0, 100) });
    if (p === '/api/admin/charts') {
      const days = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(Date.now() - i * 86400000);
        const key = istDate(d.getTime());
        const bets = db.predictions.filter(x => istDate(x.at) === key);
        days.push({ date: key, label: key.slice(5), bets: bets.length,
          betAmount: bets.reduce((s, x) => s + x.amount, 0),
          newUsers: db.users.filter(u => istDate(u.createdAt) === key).length });
      }
      return sendJson(res, 200, { days });
    }
    if (p === '/api/admin/export-users') {
      const rows = [['User ID','Username','Phone/Email','Total Balance','Simple Wallet','T Out Coin Wallet','Status','Joined','Total Rounds','Total Wins','Win Streak','Best Streak','Level']];
      for (const u of db.users) { const pu = publicUser(u);
        rows.push([u.id, displayName(u), u.contact || '', u.balance, pu.simpleBalance, pu.toutBalance, u.status, new Date(u.createdAt).toISOString(),
          pu.totalRounds, pu.totalWins, pu.winStreak, pu.bestStreak, pu.level]); }
      logAdmin('EXPORT', 'Users CSV downloaded'); saveDb();
      return sendCsv(res, 'tcoin-users.csv', rows);
    }
    if (p === '/api/admin/export-transactions') {
      const rows = [['Transaction ID','User ID','Username','Amount','Type','Wallet','Description','Balance After','Time']];
      for (const t of db.transactions) {
        const u = db.users.find(x => x.id === t.userId);
        rows.push([t.id, t.userId, u ? displayName(u) : '', t.amount, t.type, t.walletLabel || 'Simple Wallet', t.description,
          t.balanceAfter, new Date(t.at).toISOString()]); }
      logAdmin('EXPORT', 'Transactions CSV downloaded'); saveDb();
      return sendCsv(res, 'tcoin-transactions.csv', rows);
    }
  }
  return sendJson(res, 404, { error: 'Not found.' });
}


/* ---------- PWA: manifest, service worker, icons (sab code se serve, extra file nahi) ---------- */
const PWA_ICON_192 = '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';
const PWA_ICON_512 = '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';
const PWA_ICON_MASKABLE = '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';
const PWA_MANIFEST = JSON.stringify({
  name: 'T COIN',
  short_name: 'T COIN',
  description: 'T COIN - Fair Game Play. BIG & SMALL, Mines, Quiz Duel, Chicken Road aur 11 games khelo, coin kamao.',
  lang: 'en',
  id: '/',
  prefer_related_applications: false,
  categories: ['games', 'entertainment'],
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  background_color: '#3c1223',
  theme_color: '#521C32',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
  ]
});
const PWA_SW = [
  "const CACHE = 'tcoin-pwa-v2';",
  "self.addEventListener('install', function(e){ e.waitUntil((async function(){",
  "  try { const c = await caches.open(CACHE); await c.addAll(['/', '/icon-192.png', '/icon-512.png']); } catch (err) {}",
  "  await self.skipWaiting();",
  "})()); });",
  "self.addEventListener('activate', function(e){ e.waitUntil((async function(){",
  "  const keys = await caches.keys();",
  "  await Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));",
  "  await self.clients.claim();",
  "})()); });",
  "self.addEventListener('fetch', function(e){",
  "  const req = e.request;",
  "  if (req.method !== 'GET') return;",
  "  const url = new URL(req.url);",
  "  if (url.origin !== self.location.origin) return;",
  "  if (url.pathname.indexOf('/api/') === 0) return;", // game data hamesha network se fresh
  "  e.respondWith((async function(){",
  "    try {", // network-first: naya update aaye to naya hi dikhe, purana atke nahi
  "      const fresh = await fetch(req);",
  "      if (fresh && fresh.ok) { const c = await caches.open(CACHE); c.put(req, fresh.clone()); }",
  "      return fresh;",
  "    } catch (err) {", // net band ho to cache se khule, app tez lage
  "      const hit = await caches.match(req, { ignoreSearch: true });",
  "      if (hit) return hit;",
  "      if (req.mode === 'navigate') { const home = await caches.match('/', { ignoreSearch: true }); if (home) return home; }",
  "      throw err;",
  "    }",
  "  })());",
  "});"
].join('\n');
function servePwa(req, res, url) {
  const p = url.pathname;
  if (p === '/manifest.webmanifest' || p === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' });
    res.end(PWA_MANIFEST); return true;
  }
  if (p === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    res.end(PWA_SW); return true;
  }
  const iconMap = {
    '/icon-192.png': PWA_ICON_192,
    '/apple-touch-icon.png': PWA_ICON_192,
    '/favicon.png': PWA_ICON_192,
    '/favicon.ico': PWA_ICON_192,
    '/icon-512.png': PWA_ICON_512,
    '/icon-maskable-512.png': PWA_ICON_MASKABLE
  };
  if (iconMap[p]) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
    res.end(Buffer.from(iconMap[p], 'base64')); return true;
  }
  return false;
}

/* ---------- static files ---------- */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (servePwa(req, res, url)) return;
    let file = url.pathname === '/' ? 'index.html'
      : url.pathname === '/admin' ? 'admin.html'
      : url.pathname.replace(/^\/+/, '');
    let full = path.join(__dirname, 'public', file);
    if (!fs.existsSync(full)) full = path.join(__dirname, file);
    if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'text/plain' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error.' });
  }
});
initDb().then(() => {
  setInterval(settle, 5000);
  setInterval(() => { if (USE_SUPABASE && supaDirty) supabaseSaveNow(); }, 15000);
  server.listen(PORT, () => console.log('T COIN running on port ' + PORT + ' | storage: ' + storageStatus));
});
