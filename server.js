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
  for (const g of ['bigsmall','coinflip','dice','numberguess','treasure','tower','plinko','rps','mines','quizduel'])
    if (typeof db.gameEnabled[g] !== 'boolean') db.gameEnabled[g] = true;
  db.towerSessions = Array.isArray(db.towerSessions) ? db.towerSessions : [];
  db.minesSessions = Array.isArray(db.minesSessions) ? db.minesSessions : [];
  db.quizQueue = Array.isArray(db.quizQueue) ? db.quizQueue : [];
  db.quizMatches = Array.isArray(db.quizMatches) ? db.quizMatches : [];
  db.quizRecent = Array.isArray(db.quizRecent) ? db.quizRecent : [];
  db.sessions = db.sessions || {}; db.adminSessions = db.adminSessions || {};
  if (typeof db.announcement !== 'string') db.announcement = '';
  if (typeof db.announcementPhoto !== 'string') db.announcementPhoto = '';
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
const GAME_NAMES = { bigsmall: 'BIG & SMALL', coinflip: 'Coin Flip', dice: 'Dice Roll', numberguess: 'Number Guess', treasure: 'Treasure Box', tower: 'Tower Building', plinko: 'Plinko', rps: 'Rock Paper Scissors', mines: 'Mines', quizduel: 'Quiz Duel' };
function gameOn(g) { return !!(db.gameEnabled && db.gameEnabled[g]); }
function gamesStatus() {
  return { bigsmall: gameOn('bigsmall'), coinflip: gameOn('coinflip'),
    dice: gameOn('dice'), numberguess: gameOn('numberguess'), treasure: gameOn('treasure'),
    tower: gameOn('tower'), plinko: gameOn('plinko'), rps: gameOn('rps'),
    mines: gameOn('mines'), quizduel: gameOn('quizduel') };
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
    qz = db.plays.filter(x => x.game === 'quizduel');
  const mk = arr => ({ plays: arr.length,
    today: arr.filter(x => istDate(x.at) === today).length,
    entered: sum(arr, x => x.amount),
    paidOut: sum(arr.filter(x => x.settled !== false), x => x.payout || 0) });
  return { bigsmall: Object.assign(mk(bs), { rounds: new Set(bs.map(x => x.roundId)).size }),
    coinflip: mk(cf), dice: mk(dc), treasure: mk(tb), tower: mk(tw), plinko: mk(pl), rps: mk(rp),
    mines: mk(mn), quizduel: mk(qz),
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

/* ---------- Quiz Duel (online only, no single player, no mic) ----------
   Two online players, equal coins, one GK question, 4 options, 10 seconds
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
const QUIZ_WAIT_MS = 20000, QUIZ_TIME_MS = 10000;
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
    u.balance -= a.amount;
    addTx(u, -a.amount, 'GAME_BET', 'Quiz Duel vs ' + displayName(other));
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
  return { id: u.id, username: displayName(u), displayName: u.displayName || '', contact: u.contact || '', balance: u.balance, status: u.status, badge: badgeInfo(u),
    createdAt: u.createdAt, totalRounds: u.totalRounds || 0, totalWins: u.totalWins || 0,
    winStreak: u.winStreak || 0, bestStreak: u.bestStreak || 0,
    level: Math.floor((u.xp || 0) / 200) + 1, xp: u.xp || 0, referSpins: u.referSpins || 0,
    playStreakDays: streak, membership: membershipInfo(u), referCode: u.referCode || '', photo: u.photo || '',
    fiveDayBonusClaimable: streak >= 5 && u.lastFiveDayClaim !== istDate() && (u.fiveDayClaimedStreak || 0) < streak };
}

/* ---------- API ---------- */
async function api(req, res, url) {
  settle(); settleNumberBets(); settleQuizMatches(); pruneGameRecords();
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
    user.balance -= amount;
    addTx(user, -amount, 'GAME_BET', 'Mines - ' + bombs + ' bombs');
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
      rps: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'rps')).slice(0, 10).map(playRow),
      mines: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'mines')).slice(0, 10).map(playRow),
      quizduel: byAt(db.plays.filter(x => x.userId === user.id && x.game === 'quizduel')).slice(0, 10).map(playRow)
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
      db.minesSessions = (db.minesSessions || []).filter(x => x.userId !== u.id);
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
