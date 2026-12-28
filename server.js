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
  for (const g of ['bigsmall','coinflip','dice','numberguess','treasure','tower','plinko','rps'])
    if (typeof db.gameEnabled[g] !== 'boolean') db.gameEnabled[g] = true;
  db.towerSessions = Array.isArray(db.towerSessions) ? db.towerSessions : [];
  db.sessions = db.sessions || {}; db.adminSessions = db.adminSessions || {};
  if (typeof db.announcement !== 'string') db.announcement = '';
  if (typeof db.announcementPhoto !== 'string') db.announcementPhoto = '';
  db.instagramUrl = normalizeInstagramUrl(db.instagramUrl) || ''; // purana/galat link ho to gola chhupa rahe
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
    if (!u.referCode || seenCodes.has(String(u.referCode).toUpperCase())) u.referCode = makeReferCode(seenCodes);
    seenCodes.add(String(u.referCode).toUpperCase());
  }
  pruneGameRecords();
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
function addTx(user, amount, type, description) {
  const tx = { id: uid('TX'), userId: user.id, amount, type, description,
    status: 'COMPLETED', at: now(), balanceAfter: user.balance };
  db.transactions.unshift(tx);
  return tx;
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
const BELL_CREDIT_TYPES = { ADMIN_CREDIT: 1, ADD_COIN_REQUEST: 1, MEMBERSHIP_CLAIM: 1, ALL_BONUS: 1 };
function credit(user, amount, type, description, silent) {
  user.balance += amount;
  const tx = addTx(user, amount, type, description);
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

/* ---------- Instagram link (admin set karta hai, user gole par click karta hai) ---------- */
// Sirf asli instagram.com link accept hota hai. Khali = '' (gola chhupa), galat = null.
function normalizeInstagramUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 300 || /\s/.test(s)) return null;
  let candidate = s;
  if (!/^https?:\/\//i.test(candidate)) candidate = 'https://' + candidate;
  let u;
  try { u = new URL(candidate); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'instagram.com' && host !== 'www.instagram.com' && host !== 'm.instagram.com') return null;
  if (u.username || u.password) return null;
  // channel/profile ka path zaroor ho, sirf instagram.com nahi
  if (!/^\/[A-Za-z0-9._\-]+(\/[A-Za-z0-9._\-]+)*\/?$/.test(u.pathname)) return null;
  return 'https://www.instagram.com' + u.pathname + (u.search || '');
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
    if (m.photo && (m.at || 0) < cutoff) { delete m.photo; m.photoExpired = true; changed = true; }
  }
  if (changed) saveDb();
  return changed;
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
const GAME_NAMES = { bigsmall: 'BIG & SMALL', coinflip: 'Coin Flip', dice: 'Dice Roll', numberguess: 'Number Guess', treasure: 'Treasure Box', tower: 'Tower Building', plinko: 'Plinko', rps: 'Rock Paper Scissors' };
function gameOn(g) { return !!(db.gameEnabled && db.gameEnabled[g]); }
function gamesStatus() {
  return { bigsmall: gameOn('bigsmall'), coinflip: gameOn('coinflip'),
    dice: gameOn('dice'), numberguess: gameOn('numberguess'), treasure: gameOn('treasure'),
    tower: gameOn('tower'), plinko: gameOn('plinko'), rps: gameOn('rps') };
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
    rp = db.plays.filter(x => x.game === 'rps');
  const mk = arr => ({ plays: arr.length,
    today: arr.filter(x => istDate(x.at) === today).length,
    entered: sum(arr, x => x.amount),
    paidOut: sum(arr.filter(x => x.settled !== false), x => x.payout || 0) });
  return { bigsmall: Object.assign(mk(bs), { rounds: new Set(bs.map(x => x.roundId)).size }),
    coinflip: mk(cf), dice: mk(dc), treasure: mk(tb), tower: mk(tw), plinko: mk(pl), rps: mk(rp),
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
  'VVVIP 999': { level: 'VVVIP 999', tier: 'vvvip', rank: 3, daily: 83, total: 5000, days: 60 }
};
function membershipClaimAmount(m) {
  const remaining = Math.max(0, m.total - (m.totalClaimed || 0));
  const claimsDone = (m.claimDates || []).length;
  if (claimsDone >= (m.days || 30) - 1) return remaining; // last day: pay the rest
  return Math.min(m.daily, remaining);
}
function membershipInfo(u) {
  const m = u && u.membership;
  if (!m || !MEMBERSHIP_PLANS[m.level]) return null;
  if (now() >= m.expiresAt) return null; // expired: UI back to normal
  const today = istDate();
  const claimedToday = (m.claimDates || []).includes(today);
  return { level: m.level, tier: MEMBERSHIP_PLANS[m.level].tier,
    rank: MEMBERSHIP_PLANS[m.level].rank,
    daily: m.daily, claimAmountToday: claimedToday ? 0 : membershipClaimAmount(m),
    total: m.total, totalClaimed: m.totalClaimed || 0,
    startedAt: m.startedAt, expiresAt: m.expiresAt,
    daysLeft: Math.max(0, Math.min(m.days || 30, Math.ceil((m.expiresAt - now()) / 86400000))),
    claimedToday, claimableToday: !claimedToday && (m.totalClaimed || 0) < m.total };
}
function grantMembership(u, level) {
  const plan = MEMBERSHIP_PLANS[level];
  u.membership = { level: plan.level, daily: plan.daily, total: plan.total, days: plan.days,
    startedAt: now(), expiresAt: now() + plan.days * 86400000,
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
    seen[x.game] = (seen[x.game] || 0) + 1;
    return seen[x.game] <= 10;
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
  return { id: u.id, username: displayName(u), displayName: u.displayName || '', contact: u.contact || '', balance: u.balance, status: u.status, badge: badgeInfo(u),
    createdAt: u.createdAt, totalRounds: u.totalRounds || 0, totalWins: u.totalWins || 0,
    winStreak: u.winStreak || 0, bestStreak: u.bestStreak || 0,
    level: Math.floor((u.xp || 0) / 200) + 1, xp: u.xp || 0, referSpins: u.referSpins || 0,
    playStreakDays: streak, membership: membershipInfo(u), referCode: u.referCode || '', photo: u.photo || '',
    fiveDayBonusClaimable: streak >= 5 && u.lastFiveDayClaim !== istDate() && (u.fiveDayClaimedStreak || 0) < streak };
}

/* ---------- API ---------- */
async function api(req, res, url) {
  settle(); settleNumberBets(); pruneGameRecords();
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
      balance: 0, status: 'ACTIVE', createdAt: now(), welcomeBonus: true,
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Round ' + r.id + ' - ' + pick);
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', GAME_NAMES[game] + ' - ' + pick);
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Treasure Box - Box ' + box);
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Plinko - drop');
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Rock Paper Scissors - ' + pick);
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Tower Building - entry');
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Number Guess round ' + r.id + ' - number ' + number);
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
      rps: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'rps')).slice(0, 10).map(playRow)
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
    if (!plan) return sendJson(res, 400, { error: 'Choose VIP 299, VVIP 599 or VVVIP 999.' });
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
  if (p === '/api/leaderboard') {
    const top = [...db.users].sort((a, b) => b.balance - a.balance).slice(0, 20)
      .map((u, i) => { const m = membershipInfo(u); return { rank: i + 1, username: displayName(u), balance: u.balance, totalWins: u.totalWins || 0, badge: badgeInfo(u).badge, membership: m ? m.level : null, tier: m ? m.tier : null, photo: u.photo || '' }; });
    return sendJson(res, 200, { leaderboard: top });
  }
  if (p === '/api/request' && req.method === 'POST') {
    if (needUser()) return;
    const amount = Math.floor(Number(body.amount));
    if (!amount || amount < 1) return sendJson(res, 400, { error: 'Enter a valid amount.' });
    const r = { id: uid('REQ'), userId: user.id, username: displayName(user), amount,
      status: 'PENDING', at: now(), note: '' };
    db.requests.unshift(r);
    db.messages.push({ id: uid('M'), userId: user.id, from: 'user', at: now(), readByAdmin: false,
      text: 'Add Coin request ' + r.id + ': I would like ' + amount + ' T Coins.' });
    saveDb();
    return sendJson(res, 200, { ok: true, request: r });
  }
  if (p === '/api/requests') {
    if (needUser()) return;
    return sendJson(res, 200, { requests: db.requests.filter(r => r.userId === user.id).slice(0, 30) });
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
    if (p === '/api/admin/instagram' && req.method === 'GET') {
      return sendJson(res, 200, { instagramUrl: db.instagramUrl || '' });
    }
    if (p === '/api/admin/instagram' && req.method === 'POST') {
      const raw = String(body.url != null ? body.url : (body.instagramUrl || '')).trim();
      const url = normalizeInstagramUrl(raw);
      if (url === null)
        return sendJson(res, 400, { error: 'Only an Instagram link is allowed. Paste your channel link like https://www.instagram.com/yourname' });
      db.instagramUrl = url;
      logAdmin('INSTAGRAM_LINK', url ? ('Set to ' + url) : 'Cleared (ball hidden)');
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
        id: u.id, username: displayName(u), contact: u.contact || '', balance: u.balance, photo: u.photo || '',
        membership: membershipInfo(u) }));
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
      if (!MEMBERSHIP_PLANS[level]) return sendJson(res, 400, { error: 'Choose VIP 299, VVIP 599 or VVVIP 999.' });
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
      return sendJson(res, 200, { ok: true, balance: u.balance });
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
      if (body.approve) {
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
        r.username + ' (' + r.userId + ') ' + r.amount + ' T Coins' + (r.note ? ' - ' + r.note : ''));
      saveDb();
      return sendJson(res, 200, { ok: true, status: r.status });
    }
    if (p === '/api/admin/threads') {
      const byUser = {};
      for (const m of db.messages) {
        byUser[m.userId] = byUser[m.userId] || { userId: m.userId, last: '', at: 0, unread: 0 };
        if (m.at >= byUser[m.userId].at) { byUser[m.userId].last = m.text || (m.photo ? 'Photo' : (m.photoExpired ? 'Photo expired' : '')); byUser[m.userId].at = m.at; }
        if (m.from === 'user' && !m.readByAdmin) byUser[m.userId].unread++;
      }
      const threads = Object.values(byUser).sort((a, b) => b.at - a.at).map(t => {
        const u = db.users.find(x => x.id === t.userId);
        return Object.assign(t, { username: u ? displayName(u) : t.userId, contact: u ? (u.contact || '') : '', balance: u ? u.balance : 0, photo: u ? (u.photo || '') : '' });
      });
      return sendJson(res, 200, { threads });
    }
    if (p === '/api/admin/chat' && req.method === 'GET') {
      const userId = url.searchParams.get('userId');
      db.messages.forEach(m => { if (m.userId === userId && m.from === 'user') m.readByAdmin = true; });
      saveDb();
      const cu = db.users.find(x => x.id === userId);
      return sendJson(res, 200, { messages: db.messages.filter(m => m.userId === userId).slice(-100), userPhoto: cu ? (cu.photo || '') : '' });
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
      const rows = [['User ID','Username','Phone/Email','Balance','Status','Joined','Total Rounds','Total Wins','Win Streak','Best Streak','Level']];
      for (const u of db.users) { const pu = publicUser(u);
        rows.push([u.id, displayName(u), u.contact || '', u.balance, u.status, new Date(u.createdAt).toISOString(),
          pu.totalRounds, pu.totalWins, pu.winStreak, pu.bestStreak, pu.level]); }
      logAdmin('EXPORT', 'Users CSV downloaded'); saveDb();
      return sendCsv(res, 'tcoin-users.csv', rows);
    }
    if (p === '/api/admin/export-transactions') {
      const rows = [['Transaction ID','User ID','Username','Amount','Type','Description','Balance After','Time']];
      for (const t of db.transactions) {
        const u = db.users.find(x => x.id === t.userId);
        rows.push([t.id, t.userId, u ? displayName(u) : '', t.amount, t.type, t.description,
          t.balanceAfter, new Date(t.at).toISOString()]); }
      logAdmin('EXPORT', 'Transactions CSV downloaded'); saveDb();
      return sendCsv(res, 'tcoin-transactions.csv', rows);
    }
  }
  return sendJson(res, 404, { error: 'Not found.' });
}

/* ---------- static files ---------- */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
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
