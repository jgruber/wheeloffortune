/*
 * Wheel of Fortune — web multi-screen server
 *
 * Architecture
 * ------------
 * One Express HTTP server + Socket.IO. Game state lives in memory per "room"
 * (identified by a 4-letter code). Any client joins with { code, role } and
 * receives the full room state on every change. Puzzle definitions persist to
 * puzzles.json on disk.
 *
 * Roles:
 *   board      — main display (puzzle grid, wheel, scores, QR codes)
 *   host       — control screen (judge, advance turn, load puzzle, start rounds)
 *   player     — per-player device (spin, pick letter, buy vowel, solve)
 *   designer   — puzzle editor
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const lanPeer = require('lan-peer-node/server');

const LAN_PEER_MODES = ['off', 'prefer', 'require'];
const DEFAULT_LAN_PEER_MODE = process.env.WHEEL_DEFAULT_LAN_MODE || 'prefer';

const PUZZLE_FILE = path.join(__dirname, 'puzzles.json');
const PORT = parseInt(process.env.PORT || '3000', 10);
const DEFAULT_ROOM = 'WHEEL';
// Every room (including DEFAULT_ROOM) has a passphrase. For WHEEL and for any
// newly-auto-created room the passphrase comes from WHEEL_DEFAULT_PASSPHRASE,
// or falls back to 'wheel' when that env var isn't set. The host can change
// a room's passphrase at runtime through host:setPassphrase.
const DEFAULT_PASSPHRASE = process.env.WHEEL_DEFAULT_PASSPHRASE || 'wheel';

// ---------- puzzle persistence ----------
// Disk layout: { activeSetId, sets: [{ id, name, puzzles: [{id,category,text}] }] }.
// Legacy format was a bare array of puzzles; loadData migrates it on read.

function slugifySetId(name) {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'set';
}

function loadData() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(PUZZLE_FILE, 'utf8'));
  } catch {
    raw = null;
  }
  if (Array.isArray(raw)) {
    // Legacy: wrap the old flat list in a single "Default" set.
    return { activeSetId: 'default', sets: [{ id: 'default', name: 'Default', puzzles: raw }] };
  }
  if (!raw || !Array.isArray(raw.sets) || raw.sets.length === 0) {
    return { activeSetId: 'default', sets: [{ id: 'default', name: 'Default', puzzles: [] }] };
  }
  if (!raw.activeSetId || !raw.sets.some((s) => s.id === raw.activeSetId)) {
    raw.activeSetId = raw.sets[0].id;
  }
  return raw;
}

function saveData(data) {
  fs.writeFileSync(PUZZLE_FILE, JSON.stringify(data, null, 2));
}

function activeSet(data) {
  return data.sets.find((s) => s.id === data.activeSetId) || data.sets[0];
}

// Keeps the existing contract used elsewhere: return the ACTIVE set's puzzles.
function loadPuzzles() {
  return activeSet(loadData()).puzzles;
}

// Replace the active set's puzzle list; leaves other sets untouched.
function savePuzzles(puzzles) {
  const data = loadData();
  const set = activeSet(data);
  set.puzzles = puzzles;
  saveData(data);
}

// ---------- board layout ----------
// Standard Wheel board: 4 rows, [12, 14, 14, 12] columns.
const ROW_CAPS = [12, 14, 14, 12];

// Lay out a puzzle text onto the 4-row grid. Words don't split across rows;
// each row is centered. Returns { cache[4][14], ok, error }.
function layoutPuzzle(text) {
  const words = text.toUpperCase().trim().split(/\s+/).filter(Boolean);
  const rows = [[], [], [], []];
  let r = 0;
  for (const w of words) {
    if (w.length > ROW_CAPS[r]) {
      // word too long for current row: try next row
      if (r < 3 && w.length <= ROW_CAPS[r + 1]) {
        r++;
      } else {
        return { ok: false, error: `Word "${w}" doesn't fit in any row (max ${Math.max(...ROW_CAPS)}).` };
      }
    }
    const existing = rows[r];
    const cur = existing.length ? existing.join(' ').length : 0;
    const want = cur === 0 ? w.length : cur + 1 + w.length;
    if (want > ROW_CAPS[r]) {
      r++;
      if (r >= 4) return { ok: false, error: 'Puzzle is too long for 4 rows.' };
      // retry word on new row
      if (w.length > ROW_CAPS[r]) return { ok: false, error: `Word "${w}" doesn't fit.` };
      rows[r].push(w);
    } else {
      rows[r].push(w);
    }
  }
  // Vertical centering: a 1- or 2-line puzzle looks lopsided packed into the
  // top rows. Shift content into the middle rows — both of which are 14 wide,
  // so a line packed into a 12-wide outer row still fits. Leave 3- and 4-row
  // layouts alone (no clean way to center 3 without risking overflow into the
  // 12-wide bottom row).
  const filled = rows.map((w) => w.length > 0);
  const numRows = filled.filter(Boolean).length;
  let placements;
  if (numRows === 1) {
    placements = [[rows[filled.indexOf(true)], 1]]; // [sourceWords, targetRowIndex]
  } else if (numRows === 2) {
    const srcIdxs = filled.map((f, i) => f ? i : -1).filter((i) => i !== -1);
    placements = [[rows[srcIdxs[0]], 1], [rows[srcIdxs[1]], 2]];
  } else {
    placements = rows.map((w, i) => [w, i]);
  }

  const cache = [0, 1, 2, 3].map(() => new Array(14).fill(null));
  for (const [wordsInRow, targetRow] of placements) {
    const cap = ROW_CAPS[targetRow];
    const line = wordsInRow.join(' ');
    const pad = cap - line.length;
    const leftPad = Math.floor(pad / 2);
    const colOffset = (14 - cap) / 2; // 1 for top/bottom, 0 for middle
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch !== ' ') cache[targetRow][colOffset + leftPad + c] = ch;
    }
  }
  return { ok: true, cache };
}

function newRevealedMatrix() {
  return [0, 1, 2, 3].map(() => new Array(14).fill(false));
}

// ---------- the wheel ----------
// 24 wedges, standard Wheel of Fortune Round 1 values (simplified).
const WHEEL = [
  'BANKRUPT', 900, 700, 600, 500, 800,
  'LOSE_TURN', 700, 850, 650, 'BANKRUPT', 900,
  500, 350, 600, 2500, 5000, 500,
  400, 500, 800, 300, 'LOSE_TURN', 900,
];

function spinWheel() {
  const idx = Math.floor(Math.random() * WHEEL.length);
  const value = WHEEL[idx];
  // 5..8 full rotations plus wedge offset
  const extraRotations = 5 + Math.floor(Math.random() * 4);
  const degPerWedge = 360 / WHEEL.length;
  // pointer at top (12 o'clock); wedge 0 center = 0deg; rotate wheel backward to land
  const target = extraRotations * 360 + (360 - idx * degPerWedge + Math.random() * degPerWedge * 0.6 - degPerWedge * 0.3);
  return { idx, value, target };
}

// ---------- vowels & consonants ----------
const VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);
const BONUS_PRE_REVEAL = ['R', 'S', 'T', 'L', 'N', 'E'];
const LIGHTNING_SECONDS = 10;
const VOWEL_COST = 250;

// ---------- room state ----------
const rooms = new Map();

function makePlayers(n) {
  return Array.from({ length: n }, (_, i) => ({
    slot: i,
    name: '',
    joined: false,
    ready: false,
    roundScore: 0,
    totalScore: 0,
    // 'rtc' | 'ws' | 'unknown' — advertised by the player page each time it
    // (re)connects or its LanPeer transport flips. Only used by the toss-up
    // round, where 'require' mode rejects non-rtc solves.
    transport: 'unknown',
  }));
}

function newRoom(code) {
  const room = {
    code,
    // lobby | playing | lightning | speed | tossup | bonus | over
    phase: 'lobby',
    numPlayers: 3,
    players: makePlayers(3),
    passphrase: DEFAULT_PASSPHRASE, // every room is locked; this is the initial value
    activeSlot: null,
    current: null, // { puzzleId, category, cache, revealed }
    round: { type: 'regular', roundNum: 1 },
    totalRounds: 3,
    winner: null, // { slot, name, totalScore } once game ends
    spunValue: null, // number | 'BANKRUPT' | 'LOSE_TURN'
    wheel: null, // { targetDeg, idx, startedAt }
    guessedLetters: [],
    lastGuess: null, // { letter, count, outcome }
    pendingSolve: null, // { slot, text }
    bonus: null, // when phase==='lightning'
    speed: null,  // when phase==='speed': { value, lockedOut: [slot...] }
    tossup: null, // when phase==='tossup': { revealQueue, intervalId, lockedOut, award }
    bonusRound: null, // when phase==='bonus': { puzzleId }
    message: null, // transient status message
    turnTimer: null, // { expiresAt } — 10s pick-a-letter countdown
    turnTimerId: null, // Node timeout handle, not serialized
    autoResetTimer: null, // { expiresAt } — 30s post-game reset back to lobby
    autoResetTimerId: null, // Node timeout handle, not serialized
    puzzles: loadPuzzles(),
    // 'off' | 'prefer' | 'require' — host-selected lan-peer policy. In
    // 'require' mode the toss-up refuses ws-transport solves so WAN phones
    // can't beat LAN phones on a laggy mobile link. See the toss-up handler.
    lanPeerMode: DEFAULT_LAN_PEER_MODE,
    joinTokens: new Map(),
  };
  rooms.set(code, room);
  return room;
}

const JOIN_TOKEN_TTL_MS = 10 * 60 * 1000;
function pruneJoinTokens(room) {
  const now = Date.now();
  for (const [t, entry] of room.joinTokens || []) {
    if (entry.expiresAt <= now) room.joinTokens.delete(t);
  }
}
function mintJoinToken(room) {
  pruneJoinTokens(room);
  const token = crypto.randomBytes(16).toString('base64url');
  room.joinTokens.set(token, { expiresAt: Date.now() + JOIN_TOKEN_TTL_MS });
  return { token, expiresAt: Date.now() + JOIN_TOKEN_TTL_MS, ttlMs: JOIN_TOKEN_TTL_MS };
}

function getRoom(code) {
  const c = (code || DEFAULT_ROOM).toUpperCase();
  return rooms.get(c) || newRoom(c);
}

function publicState(room) {
  return {
    code: room.code,
    phase: room.phase,
    numPlayers: room.numPlayers,
    players: room.players,
    hasPassphrase: !!room.passphrase,
    activeSlot: room.activeSlot,
    current: room.current,
    round: room.round,
    spunValue: room.spunValue,
    wheel: room.wheel,
    guessedLetters: room.guessedLetters,
    lastGuess: room.lastGuess,
    pendingSolve: room.pendingSolve,
    bonus: room.bonus,
    speed: room.speed ? { value: room.speed.value, lockedOut: room.speed.lockedOut } : null,
    tossup: room.tossup ? { revealedCount: room.tossup.revealedCount, totalPositions: room.tossup.totalPositions, lockedOut: room.tossup.lockedOut, winner: room.tossup.winner, award: room.tossup.award } : null,
    bonusRound: room.bonusRound ? { puzzleId: room.bonusRound.puzzleId, outcome: room.bonusRound.outcome } : null,
    message: room.message,
    turnTimer: room.turnTimer,
    autoResetTimer: room.autoResetTimer,
    totalRounds: room.totalRounds,
    winner: room.winner,
    puzzles: room.puzzles.map((p) => ({ id: p.id, category: p.category, text: p.text })),
    wheelLayout: WHEEL,
    lanPeerMode: room.lanPeerMode || DEFAULT_LAN_PEER_MODE,
    // Only the undo-eligibility bits, not the snapshot itself — the
    // client only needs enough to show the Undo button and countdown.
    undoAvailable: !!(room.lastJudgment && room.lastJudgment.expiresAt > Date.now()),
    undoExpiresAt: room.lastJudgment ? room.lastJudgment.expiresAt : null,
    config: { vowelCost: VOWEL_COST, lightningSeconds: LIGHTNING_SECONDS, rowCaps: ROW_CAPS },
  };
}

// ---------- express + sockets ----------
const app = express();
app.use(express.json());
app.use('/room-client', express.static(path.join(__dirname, 'node_modules/room-client-node/browser')));
app.use('/lan-peer', express.static(path.join(__dirname, 'node_modules/lan-peer-node/browser')));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/sounds', express.static(path.join(__dirname, 'sounds')));

app.get('/qr', async (req, res) => {
  const data = String(req.query.data || '');
  if (!data) return res.status(400).end('missing data');
  try {
    res.type('png');
    const buf = await QRCode.toBuffer(data, { width: 320, margin: 1, errorCorrectionLevel: 'M' });
    res.send(buf);
  } catch (e) {
    res.status(500).end(String(e));
  }
});

app.get('/healthz', (req, res) => res.json({ ok: true, rooms: [...rooms.keys()] }));

// One-shot QR join-token flow (same as picturethis / showme).
app.post('/api/rooms/:code/joinToken', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: 'not_found' });
  const supplied = String((req.body && req.body.passphrase) || '');
  if (room.passphrase && room.passphrase !== supplied) {
    return res.status(403).json({ ok: false, error: 'passphrase_required' });
  }
  res.json({ ok: true, ...mintJoinToken(room) });
});
app.post('/api/rooms/:code/redeemJoinToken', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: 'not_found' });
  const token = String((req.body && req.body.token) || '');
  pruneJoinTokens(room);
  const entry = room.joinTokens.get(token);
  if (!entry) return res.status(404).json({ ok: false, error: 'bad_or_expired_token' });
  room.joinTokens.delete(token);
  res.json({ ok: true, passphrase: room.passphrase || '' });
});

// Summary of every active room: for the home page's "pick an existing room" list.
app.get('/api/rooms', (req, res) => {
  const list = [...rooms.values()].map((r) => ({
    code: r.code,
    phase: r.phase,
    numPlayers: r.numPlayers,
    playersJoined: r.players.slice(0, r.numPlayers).filter((p) => p.joined).length,
    round: r.round ? r.round.roundNum : 1,
    totalRounds: r.totalRounds,
    hasPassphrase: !!r.passphrase,
  }));
  list.sort((a, b) => a.code.localeCompare(b.code));
  res.json({ rooms: list });
});

function sanitizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
}

// Create a new room. This is the ONLY way rooms come into existence outside
// of the default-room bootstrap — joins no longer auto-create. A human (the
// home-page form) must supply a non-empty passphrase; MCP agents cannot call
// this endpoint on their own to spawn rooms, by design.
app.post('/api/rooms', (req, res) => {
  const code = sanitizeCode(req.body && req.body.code);
  const passphrase = String((req.body && req.body.passphrase) || '').trim().slice(0, 64);
  if (!code) return res.status(400).json({ ok: false, error: 'code_required' });
  if (!passphrase) return res.status(400).json({ ok: false, error: 'passphrase_required' });
  if (rooms.has(code)) return res.status(409).json({ ok: false, error: 'already_exists' });
  const room = newRoom(code);
  room.passphrase = passphrase;
  res.json({ ok: true, code });
});

// Delete a room. Requires the room's current passphrase. The default room is
// protected because it's the always-available fallback.
app.delete('/api/rooms/:code', (req, res) => {
  const code = sanitizeCode(req.params.code);
  const passphrase = String((req.body && req.body.passphrase) || req.headers['x-passphrase'] || '');
  if (!code) return res.status(400).json({ ok: false, error: 'code_required' });
  if (code === DEFAULT_ROOM) return res.status(400).json({ ok: false, error: 'cannot_delete_default_room' });
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: 'not_found' });
  if (room.passphrase !== passphrase) return res.status(403).json({ ok: false, error: 'passphrase_required' });
  clearTurnTimer(room);
  io.to(code).emit('room_deleted', { code });
  io.in(code).disconnectSockets(true);
  rooms.delete(code);
  res.json({ ok: true });
});

const server = http.createServer(app);
const io = new Server(server);

// Attach the lan-peer signaling bus. Each socket's "room" is its code string,
// which lan-peer uses to scope WebRTC offer/answer exchange. We follow the
// one-socket-per-page pattern so lan-peer rides the existing game socket.
lanPeer.mount(io, { roomOf: (s) => s.data.room || null });

function broadcast(room) {
  io.to(room.code).emit('state', publicState(room));
}

// Judgment-undo plumbing. A "judgment" is anything scored by the host in
// a way that advances the game — host:judge (regular rounds) and
// host:judgeLightning. We snapshot the mutable game state before the
// judge runs so the host has a 10 s window to roll back a misclick.
// The snapshot intentionally excludes timers, sockets, and the undo
// slot itself — those are reconstructed naturally once we broadcast.
const JUDGMENT_UNDO_MS = 10000;
function stashJudgmentUndo(room, kind) {
  room.lastJudgment = {
    kind,
    expiresAt: Date.now() + JUDGMENT_UNDO_MS,
    snapshot: JSON.stringify({
      phase: room.phase,
      players: room.players.map((p) => ({
        roundScore: p.roundScore, totalScore: p.totalScore,
      })),
      pendingSolve: room.pendingSolve,
      activeSlot: room.activeSlot,
      spunValue: room.spunValue,
      wheel: room.wheel,
      round: room.round,
      current: room.current,
      winner: room.winner,
      message: room.message,
      bonus: room.bonus,
      guessedLetters: room.guessedLetters,
    }),
  };
  // Auto-expire the undo so a judgement + idle doesn't leave it dangling.
  setTimeout(() => {
    if (room.lastJudgment && room.lastJudgment.expiresAt <= Date.now()) {
      room.lastJudgment = null;
      broadcast(room);
    }
  }, JUDGMENT_UNDO_MS + 50);
}

function setMsg(room, msg, ttlMs = 2500) {
  room.message = msg;
  broadcast(room);
  if (!msg) return;
  setTimeout(() => {
    if (room.message === msg) {
      room.message = null;
      broadcast(room);
    }
  }, ttlMs);
}

// count occurrences of a letter still hidden, reveal them, return count
function revealLetter(room, letter) {
  if (!room.current) return 0;
  const { cache, revealed } = room.current;
  let count = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 14; c++) {
      if (cache[r][c] === letter && !revealed[r][c]) {
        revealed[r][c] = true;
        count++;
      }
    }
  }
  return count;
}

function hasHiddenLetters(room) {
  if (!room.current) return false;
  const { cache, revealed } = room.current;
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 14; c++)
      if (cache[r][c] && !revealed[r][c]) return true;
  return false;
}

function revealAll(room) {
  if (!room.current) return;
  const { cache, revealed } = room.current;
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 14; c++)
      if (cache[r][c]) revealed[r][c] = true;
}

function clearTurnTransients(room) {
  room.spunValue = null;
  room.wheel = null;
  room.pendingSolve = null;
  clearTurnTimer(room);
}

// 10-second countdown after a spin lands on a money value. Any guess, vowel
// purchase, or solve attempt cancels it. On expiry the server advances the turn
// just as if the player had guessed a wrong letter — the board's pie-chart UI
// plays the buzzer locally when its visual timer hits zero.
const TURN_TIMER_MS = 10000;
function startTurnTimer(room) {
  clearTurnTimer(room);
  const expiresAt = Date.now() + TURN_TIMER_MS;
  room.turnTimer = { expiresAt };
  room.turnTimerId = setTimeout(() => {
    if (!room.turnTimer || room.turnTimer.expiresAt !== expiresAt) return;
    room.turnTimer = null;
    room.turnTimerId = null;
    setMsg(room, "Time's up!", 2500);
    advanceTurn(room);
    broadcast(room);
  }, TURN_TIMER_MS);
}
function clearTurnTimer(room) {
  if (room.turnTimerId) { clearTimeout(room.turnTimerId); room.turnTimerId = null; }
  room.turnTimer = null;
}

const AUTO_RESET_MS = 30000;

// Shared reset: clears per-game state back to a fresh lobby so the room is
// ready for the next game. Called by host:resetGame AND by the post-game
// auto-reset timer, so both paths leave the room in exactly the same shape.
// Players are blanked out too (name, joined, ready) so the next lobby shows
// "Scan to join" slots — a new game starts with fresh people.
function resetGame(room) {
  room.players.forEach((pl) => {
    pl.name = '';
    pl.joined = false;
    pl.ready = false;
    pl.roundScore = 0;
    pl.totalScore = 0;
  });
  room.current = null;
  room.phase = 'lobby';
  room.activeSlot = null;
  room.guessedLetters = [];
  room.lastGuess = null;
  room.pendingSolve = null;
  room.spunValue = null;
  room.wheel = null;
  room.bonus = null;
  clearTossupReveal(room);
  room.tossup = null;
  room.speed = null;
  room.bonusRound = null;
  room.winner = null;
  room.round = { type: 'regular', roundNum: 1 };
  clearTurnTimer(room);
  clearAutoReset(room);
}

// Schedule an auto-reset to lobby AUTO_RESET_MS after the game ends. The
// board shows the winner for that long and then flips itself back to the
// Scan-to-join lobby so the next game can start without a host click.
function scheduleAutoReset(room, ms = AUTO_RESET_MS) {
  clearAutoReset(room);
  const expiresAt = Date.now() + ms;
  room.autoResetTimer = { expiresAt };
  room.autoResetTimerId = setTimeout(() => {
    room.autoResetTimerId = null;
    room.autoResetTimer = null;
    // Only reset if the room is still showing the winner. If the host
    // started another game in the meantime, loadPuzzleIntoRoom cleared
    // the timer and this branch is no longer reached.
    if (room.phase === 'over') {
      resetGame(room);
      broadcast(room);
    }
  }, ms);
}

function clearAutoReset(room) {
  if (room.autoResetTimerId) { clearTimeout(room.autoResetTimerId); room.autoResetTimerId = null; }
  room.autoResetTimer = null;
}

function pickWinner(room) {
  // Highest totalScore wins; ties broken by lowest slot number.
  const active = room.players.slice(0, room.numPlayers);
  let best = active[0];
  for (let i = 1; i < active.length; i++) {
    if (active[i].totalScore > best.totalScore) best = active[i];
  }
  return {
    slot: active.indexOf(best),
    name: best.name || `Player ${active.indexOf(best) + 1}`,
    totalScore: best.totalScore,
  };
}

function advanceTurn(room) {
  clearTurnTransients(room);
  if (room.activeSlot === null) room.activeSlot = 0;
  else room.activeSlot = (room.activeSlot + 1) % room.numPlayers;
  room.lastGuess = null;
}

// Generic countdown — like startTurnTimer but the caller supplies what happens
// when it expires. Used by speed/tossup/bonus rounds instead of the "advance
// turn" expiry that's baked into startTurnTimer.
function startCountdown(room, ms, onExpire) {
  clearTurnTimer(room);
  const expiresAt = Date.now() + ms;
  room.turnTimer = { expiresAt };
  room.turnTimerId = setTimeout(() => {
    if (!room.turnTimer || room.turnTimer.expiresAt !== expiresAt) return;
    room.turnTimer = null;
    room.turnTimerId = null;
    try { onExpire(); } catch (_) {}
  }, ms);
}

function currentAnswer(room) {
  if (!room.current) return '';
  const p = room.puzzles.find((x) => x.id === room.current.puzzleId);
  return p ? normalizeAnswer(p.text) : '';
}
function normalizeAnswer(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

// Every cell in the puzzle cache that holds an unrevealed letter — the pool
// from which the toss-up round pulls its random reveal positions.
function allLetterPositions(room) {
  const positions = [];
  if (!room.current) return positions;
  const cache = room.current.cache;
  const revealed = room.current.revealed;
  for (let r = 0; r < cache.length; r++) {
    for (let c = 0; c < cache[r].length; c++) {
      if (cache[r][c] != null && !revealed[r][c]) positions.push([r, c]);
    }
  }
  return positions;
}

// Pop the next random position and reveal just that one cell. Toss-up reveals
// positions, not entire letters — if the word has multiple T's, each T gets
// its own suspenseful reveal rather than popping in all at once.
function revealOneTossupCell(room) {
  const t = room.tossup;
  if (!t || !room.current) return false;
  if (!t.revealQueue.length) return false;
  const [r, c] = t.revealQueue.shift();
  if (room.current.revealed[r][c]) return false;
  room.current.revealed[r][c] = true;
  const L = room.current.cache[r][c];
  if (L && !room.guessedLetters.includes(L)) room.guessedLetters.push(L);
  t.revealedCount++;
  return true;
}

function scheduleTossupReveal(room) {
  const tick = () => {
    const t = room.tossup;
    if (!t || t.winner != null) return;
    const did = revealOneTossupCell(room);
    broadcast(room);
    if (!did || !t.revealQueue.length) {
      // All revealed with no solver → round ends.
      if (t.winner == null) {
        setMsg(room, 'No one solved the toss-up.', 4000);
      }
      clearTossupReveal(room);
      broadcast(room);
      return;
    }
    t.intervalId = setTimeout(tick, 1500);
  };
  const t = room.tossup;
  if (!t) return;
  t.intervalId = setTimeout(tick, 1200);
}
function clearTossupReveal(room) {
  if (room.tossup && room.tossup.intervalId) {
    clearTimeout(room.tossup.intervalId);
    room.tossup.intervalId = null;
  }
}

function startSpeedTurn(room) {
  // Reset solve state and give the active player 10 seconds.
  room.pendingSolve = null;
  startCountdown(room, 10000, () => {
    if (room.phase !== 'speed') return;
    setMsg(room, "Time's up!", 1800);
    advanceTurn(room);
    // Preserve the speed round's locked value across turns.
    if (room.speed) room.spunValue = room.speed.value;
    startSpeedTurn(room);
    broadcast(room);
  });
  if (room.speed) room.spunValue = room.speed.value;
  broadcast(room);
}

function finishSpeedRound(room, solverSlot) {
  clearTurnTimer(room);
  room.players.forEach((pl) => { pl.roundScore = 0; });
  room.activeSlot = null;
  room.spunValue = null;
  room.wheel = null;
  room.speed = null;
  // End of this puzzle's round — mirror the solve-success flow in host:judge
  // so game progression (next round / game over) stays consistent.
  if (room.round.roundNum >= room.totalRounds) {
    const winner = pickWinner(room);
    room.winner = winner;
    room.phase = 'over';
    room.current = null;
    setMsg(room, `${winner.name} wins with $${winner.totalScore.toLocaleString('en-US')}!`, 8000);
    scheduleAutoReset(room);
  } else {
    room.round = { type: 'regular', roundNum: room.round.roundNum + 1 };
    room.phase = 'playing';
  }
  broadcast(room);
}

function loadPuzzleIntoRoom(room, puzzleId) {
  const p = room.puzzles.find((x) => x.id === puzzleId);
  if (!p) return { ok: false, error: 'Puzzle not found' };
  const laid = layoutPuzzle(p.text);
  if (!laid.ok) return laid;
  room.current = {
    puzzleId: p.id,
    category: p.category,
    cache: laid.cache,
    revealed: newRevealedMatrix(),
  };
  room.guessedLetters = [];
  room.lastGuess = null;
  room.spunValue = null;
  room.wheel = null;
  room.pendingSolve = null;
  room.bonus = null;
  // If we're coming back from a finished game, reset round + winner so the
  // game plays through totalRounds again from scratch. Also kill any pending
  // auto-reset timer so it doesn't fire mid-way through the new game.
  if (room.phase === 'over') {
    room.winner = null;
    room.round = { type: 'regular', roundNum: 1 };
    room.players.forEach((pl) => { pl.totalScore = 0; });
    clearAutoReset(room);
  }
  room.phase = 'playing';
  room.players.forEach((pl) => { pl.roundScore = 0; });
  // Round-robin starter: round 1 → slot 0, round 2 → slot 1, …
  // Host can still override via the "set active" dropdown AFTER load.
  room.activeSlot = (room.round.roundNum - 1) % room.numPlayers;
  return { ok: true };
}

io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.role = null;
  socket.data.slot = null;

  socket.on('join', ({ code, role, slot, passphrase }, cb) => {
    const wanted = (code || DEFAULT_ROOM).toUpperCase();
    const supplied = String(passphrase || '');
    // No auto-create: rooms must be explicitly created by a human via the
    // POST /api/rooms endpoint (home page form). The sole exception is the
    // default room, which the server guarantees on boot.
    const existing = rooms.get(wanted);
    if (!existing) {
      if (cb) cb({ ok: false, error: 'room_not_found', code: wanted });
      return;
    }
    if (existing.passphrase !== supplied) {
      if (cb) cb({ ok: false, error: 'passphrase_required', code: wanted });
      return;
    }
    const room = existing;
    socket.join(room.code);
    socket.data.room = room.code;
    socket.data.role = role;
    socket.data.slot = typeof slot === 'number' ? slot : null;
    if (cb) cb({ ok: true, code: room.code });
    broadcast(room);
  });

  // A host that is already joined to a room can destroy it. Everyone in the
  // room gets disconnected and the room is dropped from the server. The
  // default room cannot be deleted — it's the always-available fallback.
  socket.on('host:deleteRoom', (_, cb) => {
    const code = socket.data.room;
    if (!code) { if (cb) cb({ ok: false, error: 'not_joined' }); return; }
    if (code === DEFAULT_ROOM) {
      if (cb) cb({ ok: false, error: 'cannot_delete_default_room' });
      return;
    }
    const room = rooms.get(code);
    if (!room) { if (cb) cb({ ok: false, error: 'room_not_found' }); return; }
    clearTurnTimer(room);
    io.to(code).emit('room_deleted', { code });
    rooms.delete(code);
    // Acknowledge the deleter BEFORE we disconnect everyone — if we booted
    // first, this socket would close before the ack flushed and the client's
    // callback would never fire, so it wouldn't know to redirect.
    if (cb) cb({ ok: true });
    setTimeout(() => { io.in(code).disconnectSockets(true); }, 50);
  });

  // Host changes the room's passphrase. Every room has one, so an empty value
  // is refused — a locked room can only be re-keyed, not unlocked.
  socket.on('host:setPassphrase', ({ passphrase }, cb) => {
    const room = getRoom(socket.data.room);
    const pp = String(passphrase || '').trim().slice(0, 64);
    if (!pp) {
      if (cb) cb({ ok: false, error: 'Passphrase cannot be empty.' });
      return;
    }
    room.passphrase = pp;
    broadcast(room);
    if (cb) cb({ ok: true, hasPassphrase: true });
  });

  // ---------- host controls ----------
  socket.on('host:setPlayers', ({ numPlayers }) => {
    const room = getRoom(socket.data.room);
    const n = Math.min(4, Math.max(2, parseInt(numPlayers, 10) || 3));
    // preserve names where possible
    const prev = room.players;
    const next = makePlayers(n);
    for (let i = 0; i < n; i++) if (prev[i]) Object.assign(next[i], prev[i], { slot: i });
    room.players = next;
    room.numPlayers = n;
    if (room.activeSlot !== null && room.activeSlot >= n) room.activeSlot = null;
    broadcast(room);
  });

  socket.on('host:loadPuzzle', ({ puzzleId }) => {
    const room = getRoom(socket.data.room);
    const r = loadPuzzleIntoRoom(room, puzzleId);
    if (!r.ok) setMsg(room, `Load failed: ${r.error}`);
    else broadcast(room);
  });

  socket.on('host:setRounds', ({ totalRounds }) => {
    const room = getRoom(socket.data.room);
    const n = Math.min(10, Math.max(1, parseInt(totalRounds, 10) || 3));
    room.totalRounds = n;
    broadcast(room);
  });

  socket.on('host:setActive', ({ slot }) => {
    const room = getRoom(socket.data.room);
    if (slot >= 0 && slot < room.numPlayers) {
      room.activeSlot = slot;
      broadcast(room);
    }
  });

  socket.on('host:nextTurn', () => {
    const room = getRoom(socket.data.room);
    advanceTurn(room);
    broadcast(room);
  });

  // host decides outcome of a solve attempt
  socket.on('host:judge', ({ outcome }) => {
    const room = getRoom(socket.data.room);
    const p = room.pendingSolve;
    if (!p) return;
    // Snapshot the pieces that a judge touches so a 10 s undo can roll
    // back a misclick. JSON-clone is the simplest sound approach; room-
    // level state is small enough that this is cheap.
    stashJudgmentUndo(room, 'judge');
    if (outcome === 'correct') {
      revealAll(room);
      const player = room.players[p.slot];
      // Solver banks their OWN round score (classic WoF scoring). If a player
      // who hasn't earned anything this round solves, they bank $0 for it.
      if (player) player.totalScore += player.roundScore;
      room.pendingSolve = null;
      clearTurnTimer(room);
      setMsg(room, `${(player && player.name) || 'Player'} solved it!`, 4000);
      room.players.forEach((pl) => { pl.roundScore = 0; });
      // Round is over — nobody is "active" until the host loads the next puzzle.
      // Prevents the previous active player's spin/solve buttons from staying live.
      room.activeSlot = null;
      room.spunValue = null;
      room.wheel = null;

      // End-of-round: either advance to next round or finish the game.
      if (room.round.roundNum >= room.totalRounds) {
        const winner = pickWinner(room);
        room.winner = winner;
        room.phase = 'over';
        room.current = null;
        setMsg(room, `${winner.name} wins with $${winner.totalScore.toLocaleString('en-US')}!`, 8000);
        scheduleAutoReset(room);
      } else {
        room.round = { type: 'regular', roundNum: room.round.roundNum + 1 };
        // host loads the next puzzle
      }
    } else {
      room.pendingSolve = null;
      setMsg(room, 'Wrong solve attempt.');
      advanceTurn(room);
    }
    broadcast(room);
  });

  // Undo the most recent host:judge or host:judgeLightning within the 10 s
  // window. Restores room state from the snapshot and clears the undo
  // slot. If no undo is live or it's past expiry we no-op.
  socket.on('host:undoJudgment', () => {
    const room = getRoom(socket.data.room);
    const u = room.lastJudgment;
    if (!u || u.expiresAt <= Date.now()) return;
    let snap;
    try { snap = JSON.parse(u.snapshot); } catch (_) { room.lastJudgment = null; return; }
    // Apply fields back onto the room. Players are updated in-place to
    // preserve references like socket mappings.
    room.phase = snap.phase;
    for (let i = 0; i < room.players.length && i < snap.players.length; i++) {
      room.players[i].roundScore = snap.players[i].roundScore;
      room.players[i].totalScore = snap.players[i].totalScore;
    }
    room.pendingSolve = snap.pendingSolve;
    room.activeSlot = snap.activeSlot;
    room.spunValue = snap.spunValue;
    room.wheel = snap.wheel;
    room.round = snap.round;
    room.current = snap.current;
    room.winner = snap.winner;
    room.message = snap.message;
    room.bonus = snap.bonus;
    room.guessedLetters = snap.guessedLetters;
    room.lastJudgment = null;
    setMsg(room, 'Judgment undone.', 2500);
  });

  // manual score adjustment
  socket.on('host:adjust', ({ slot, field, delta }) => {
    const room = getRoom(socket.data.room);
    const pl = room.players[slot];
    if (!pl) return;
    if (field === 'round') pl.roundScore = Math.max(0, pl.roundScore + delta);
    else if (field === 'total') pl.totalScore = Math.max(0, pl.totalScore + delta);
    broadcast(room);
  });

  socket.on('host:resetRoundScores', () => {
    const room = getRoom(socket.data.room);
    room.players.forEach((pl) => { pl.roundScore = 0; });
    broadcast(room);
  });

  socket.on('host:resetGame', () => {
    const room = getRoom(socket.data.room);
    resetGame(room);
    broadcast(room);
  });

  // Early game-over: pick the current leader by totalScore and declare them
  // the winner immediately, regardless of rounds remaining.
  socket.on('host:endGame', () => {
    const room = getRoom(socket.data.room);
    if (room.phase === 'lobby') return;
    clearTurnTimer(room);
    room.pendingSolve = null;
    room.activeSlot = null;
    room.spunValue = null;
    room.wheel = null;
    room.bonus = null;
    const winner = pickWinner(room);
    room.winner = winner;
    room.phase = 'over';
    room.current = null;
    setMsg(room, `${winner.name} wins with $${winner.totalScore.toLocaleString('en-US')}!`, 8000);
    scheduleAutoReset(room);
    broadcast(room);
  });

  // ---------- player controls ----------
  socket.on('player:setName', ({ slot, name, ready }) => {
    const room = getRoom(socket.data.room);
    const pl = room.players[slot];
    if (!pl) return;
    pl.name = String(name || '').slice(0, 24);
    pl.joined = true;
    pl.ready = !!ready;
    broadcast(room);
  });

  socket.on('player:spin', ({ slot }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'playing' || room.activeSlot !== slot) return;
    if (room.pendingSolve) return;
    if (room.spunValue !== null) return; // must guess or forfeit first
    const spin = spinWheel();
    room.wheel = { targetDeg: spin.target, idx: spin.idx, startedAt: Date.now() };
    room.spunValue = spin.value;
    room.lastGuess = null;
    broadcast(room);
    // after wheel animation (~4s), auto-handle bankrupt / lose-turn
    const spinKey = room.wheel.startedAt;
    setTimeout(() => {
      // guard against state churn
      if (!room.wheel || room.wheel.startedAt !== spinKey) return;
      if (room.spunValue === 'BANKRUPT') {
        const pl = room.players[slot];
        if (pl) pl.roundScore = 0;
        setMsg(room, `BANKRUPT — ${pl ? pl.name || 'Player' : ''}'s round score cleared.`, 3500);
        advanceTurn(room);
        broadcast(room);
      } else if (room.spunValue === 'LOSE_TURN') {
        setMsg(room, 'LOSE A TURN', 2500);
        advanceTurn(room);
        broadcast(room);
      } else if (typeof room.spunValue === 'number') {
        // Money value — give the player 10 seconds to pick a letter.
        startTurnTimer(room);
        broadcast(room);
      }
    }, 4100);
  });

  socket.on('player:guessLetter', ({ slot, letter }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'playing' || room.activeSlot !== slot) return;
    const L = String(letter || '').toUpperCase().slice(0, 1);
    if (!/[A-Z]/.test(L)) return;
    if (room.guessedLetters.includes(L)) return;
    if (VOWELS.has(L)) return; // vowels require buy
    if (typeof room.spunValue !== 'number') {
      setMsg(room, 'You must spin the wheel first.');
      return;
    }
    room.guessedLetters.push(L);
    clearTurnTimer(room);
    const count = revealLetter(room, L);
    if (count > 0) {
      const pl = room.players[slot];
      if (pl) pl.roundScore += room.spunValue * count;
      room.lastGuess = { letter: L, count, outcome: 'correct' };
      room.spunValue = null; // player may spin again or buy vowel or solve
      room.wheel = null;
    } else {
      room.lastGuess = { letter: L, count: 0, outcome: 'wrong' };
      setMsg(room, `No ${L}'s.`, 2500);
      advanceTurn(room);
    }
    broadcast(room);
  });

  socket.on('player:buyVowel', ({ slot, letter }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'playing' || room.activeSlot !== slot) return;
    const L = String(letter || '').toUpperCase().slice(0, 1);
    if (!VOWELS.has(L)) return;
    if (room.guessedLetters.includes(L)) return;
    const pl = room.players[slot];
    if (!pl) return;
    if (pl.roundScore < VOWEL_COST) {
      setMsg(room, `${pl.name || 'Player'} needs $${VOWEL_COST} to buy a vowel.`);
      return;
    }
    pl.roundScore -= VOWEL_COST;
    room.guessedLetters.push(L);
    clearTurnTimer(room);
    const count = revealLetter(room, L);
    if (count > 0) {
      room.lastGuess = { letter: L, count, outcome: 'correct' };
    } else {
      room.lastGuess = { letter: L, count: 0, outcome: 'wrong' };
      setMsg(room, `No ${L}'s.`, 2500);
      advanceTurn(room);
    }
    broadcast(room);
  });

  socket.on('player:solve', ({ slot, text }) => {
    const room = getRoom(socket.data.room);
    // Any player may attempt a solve during normal play — host judges. Only
    // one pending attempt at a time (whoever got in first).
    if (room.phase !== 'playing') return;
    if (room.pendingSolve) return;
    if (slot == null || !room.players[slot]) return;
    clearTurnTimer(room);
    room.pendingSolve = { slot, text: String(text || '').slice(0, 80).toUpperCase() };
    broadcast(room);
  });

  // ---------- lightning (bonus) round ----------
  socket.on('host:startLightning', ({ slot, puzzleId }) => {
    const room = getRoom(socket.data.room);
    if (puzzleId) {
      const r = loadPuzzleIntoRoom(room, puzzleId);
      if (!r.ok) {
        setMsg(room, `Load failed: ${r.error}`);
        return;
      }
    }
    if (!room.current) {
      setMsg(room, 'Load a puzzle first.');
      return;
    }
    room.phase = 'lightning';
    room.activeSlot = slot;
    room.bonus = {
      prereveal: BONUS_PRE_REVEAL.slice(),
      picks: [],       // 3 consonants + 1 vowel
      picksRevealed: false,
      timerEnd: null,
      solveAttempt: '',
      solved: null,
    };
    // pre-reveal RSTLNE
    for (const L of BONUS_PRE_REVEAL) revealLetter(room, L);
    room.guessedLetters = BONUS_PRE_REVEAL.slice();
    broadcast(room);
  });

  socket.on('player:lightningPick', ({ slot, letter }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'lightning' || room.activeSlot !== slot) return;
    const b = room.bonus;
    if (!b || b.picksRevealed) return;
    const L = String(letter || '').toUpperCase().slice(0, 1);
    if (!/[A-Z]/.test(L)) return;
    if (BONUS_PRE_REVEAL.includes(L)) return;
    if (b.picks.includes(L)) return;
    const consonants = b.picks.filter((x) => !VOWELS.has(x));
    const vowels = b.picks.filter((x) => VOWELS.has(x));
    if (VOWELS.has(L)) {
      if (vowels.length >= 1) return;
    } else {
      if (consonants.length >= 3) return;
    }
    b.picks.push(L);
    broadcast(room);
  });

  socket.on('player:lightningRemovePick', ({ slot, letter }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'lightning' || room.activeSlot !== slot) return;
    const b = room.bonus;
    if (!b || b.picksRevealed) return;
    const L = String(letter || '').toUpperCase().slice(0, 1);
    b.picks = b.picks.filter((x) => x !== L);
    broadcast(room);
  });

  socket.on('host:revealLightning', () => {
    const room = getRoom(socket.data.room);
    const b = room.bonus;
    if (room.phase !== 'lightning' || !b || b.picksRevealed) return;
    for (const L of b.picks) revealLetter(room, L);
    room.guessedLetters.push(...b.picks);
    b.picksRevealed = true;
    b.timerEnd = Date.now() + LIGHTNING_SECONDS * 1000 + 500; // small buffer
    broadcast(room);
    // auto-expire
    setTimeout(() => {
      if (room.bonus === b && b.solved === null) {
        b.solved = 'timeout';
        setMsg(room, 'Time\'s up!', 4000);
        broadcast(room);
      }
    }, LIGHTNING_SECONDS * 1000 + 600);
  });

  socket.on('player:lightningSolve', ({ slot, text }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'lightning' || room.activeSlot !== slot) return;
    const b = room.bonus;
    if (!b || !b.picksRevealed || b.solved !== null) return;
    b.solveAttempt = String(text || '').slice(0, 80).toUpperCase();
    broadcast(room);
  });

  socket.on('host:judgeLightning', ({ outcome }) => {
    const room = getRoom(socket.data.room);
    const b = room.bonus;
    if (!b) return;
    stashJudgmentUndo(room, 'judgeLightning');
    if (outcome === 'correct') {
      b.solved = 'win';
      revealAll(room);
      const pl = room.players[room.activeSlot];
      if (pl) pl.totalScore += 10000; // flat lightning bonus
      setMsg(room, `${(pl && pl.name) || 'Player'} wins the lightning round! +$10,000`, 5000);
    } else {
      b.solved = 'lose';
      revealAll(room);
      setMsg(room, 'Lightning round failed.', 4000);
    }
    broadcast(room);
  });

  socket.on('host:endLightning', () => {
    const room = getRoom(socket.data.room);
    room.phase = 'playing';
    room.bonus = null;
    room.players.forEach((pl) => { pl.roundScore = 0; });
    broadcast(room);
  });

  // ---------- speed round ----------
  // The host starts a speed round. The wheel spins once to lock in a dollar
  // value, then each player gets 10s to guess one letter or solve. Correct
  // letter → award value * count and pass to next player; wrong, timeout, or
  // wrong solve → pass to next player keeping the same value. Solves are
  // auto-judged against the loaded puzzle text.
  socket.on('host:startSpeedRound', (_, cb) => {
    const room = getRoom(socket.data.room);
    if (!room.current) { if (cb) cb({ ok: false, error: 'load_puzzle_first' }); return; }
    if (room.phase === 'speed') { if (cb) cb({ ok: false, error: 'already_speed' }); return; }
    // Spin until we get a money value (skip BANKRUPT / LOSE_TURN).
    let spin = spinWheel();
    for (let i = 0; i < 40 && typeof spin.value !== 'number'; i++) spin = spinWheel();
    const value = typeof spin.value === 'number' ? spin.value : 500;
    room.wheel = { targetDeg: spin.target, idx: spin.idx, startedAt: Date.now() };
    room.spunValue = value;
    room.pendingSolve = null;
    broadcast(room);
    const spinKey = room.wheel.startedAt;
    // After the ~4s wheel animation, switch to speed phase and start the first
    // player's 10s window.
    setTimeout(() => {
      if (!room.wheel || room.wheel.startedAt !== spinKey) return;
      room.phase = 'speed';
      room.speed = { value, lockedOut: [] };
      if (room.activeSlot == null) room.activeSlot = 0;
      setMsg(room, `Speed round — $${value} per letter!`, 3000);
      startSpeedTurn(room);
    }, 4100);
    if (cb) cb({ ok: true });
  });

  socket.on('player:speedGuess', ({ slot, letter }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'speed' || room.activeSlot !== slot) return;
    const L = String(letter || '').toUpperCase().slice(0, 1);
    if (!/[A-Z]/.test(L) || room.guessedLetters.includes(L)) return;
    room.guessedLetters.push(L);
    clearTurnTimer(room);
    const count = revealLetter(room, L);
    if (count > 0) {
      const pl = room.players[slot];
      if (pl) pl.roundScore += room.speed.value * count;
      room.lastGuess = { letter: L, count, outcome: 'correct' };
      if (!hasHiddenLetters(room)) { finishSpeedRound(room, slot); return; }
    } else {
      room.lastGuess = { letter: L, count: 0, outcome: 'wrong' };
      setMsg(room, `No ${L}'s.`, 2000);
    }
    advanceTurn(room);
    startSpeedTurn(room);
  });

  socket.on('player:speedSolve', ({ slot, text }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'speed' || room.activeSlot !== slot) return;
    const guess = normalizeAnswer(text);
    const answer = currentAnswer(room);
    clearTurnTimer(room);
    if (guess && guess === answer) {
      const pl = room.players[slot];
      if (pl) pl.totalScore += pl.roundScore;
      revealAll(room);
      setMsg(room, `${(pl && pl.name) || 'Player'} solved it!`, 4000);
      finishSpeedRound(room, slot);
    } else {
      setMsg(room, 'Wrong solve.', 2000);
      advanceTurn(room);
      startSpeedTurn(room);
    }
  });

  // ---------- toss-up round ----------
  socket.on('host:startTossup', ({ puzzleId, award }, cb) => {
    const room = getRoom(socket.data.room);
    if (puzzleId) {
      const r = loadPuzzleIntoRoom(room, puzzleId);
      if (!r.ok) { if (cb) cb({ ok: false, error: r.error }); return; }
    }
    if (!room.current) { if (cb) cb({ ok: false, error: 'load_puzzle_first' }); return; }
    const positions = allLetterPositions(room);
    // Shuffle positions so letters pop in at random spots across the board.
    for (let i = positions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [positions[i], positions[j]] = [positions[j], positions[i]];
    }
    room.phase = 'tossup';
    room.activeSlot = null;
    room.tossup = {
      revealQueue: positions,
      revealedCount: 0,
      totalPositions: positions.length,
      intervalId: null,
      lockedOut: [],
      winner: null,
      award: typeof award === 'number' ? award : 1000,
    };
    setMsg(room, 'Toss-up — first to solve!', 2500);
    scheduleTossupReveal(room);
    broadcast(room);
    if (cb) cb({ ok: true });
  });

  // Shared toss-up resolve. `source` is 'ws' (direct Socket.IO submit) or
  // 'rtc' (forwarded by the board after the phone reached it via WebRTC data
  // channel). In 'require' lan-peer mode, 'ws' submissions from a player
  // whose transport isn't 'rtc' are refused — this keeps WAN phones from
  // beating the LAN crowd on a laggy mobile link.
  function resolveTossupSolve(room, slot, text, source) {
    if (!room || room.phase !== 'tossup') return { ok: false, error: 'wrong_phase' };
    const t = room.tossup;
    if (!t || t.winner != null) return { ok: false, error: 'already_resolved' };
    if (slot == null || !room.players[slot]) return { ok: false, error: 'bad_slot' };
    if (t.lockedOut.includes(slot)) return { ok: false, error: 'locked_out' };
    if (room.lanPeerMode === 'require' && source !== 'rtc') {
      return { ok: false, error: 'lan_required' };
    }
    const pl = room.players[slot];
    const guess = normalizeAnswer(text);
    const answer = currentAnswer(room);
    if (guess && guess === answer) {
      t.winner = slot;
      t.winnerTransport = source;
      clearTossupReveal(room);
      revealAll(room);
      if (pl) pl.totalScore += t.award;
      setMsg(room, `${(pl && pl.name) || 'Player'} wins the toss-up! +$${t.award.toLocaleString('en-US')}`, 5000);
    } else {
      t.lockedOut.push(slot);
      setMsg(room, `${(pl && pl.name) || 'Player'} is out — wrong solve.`, 2500);
    }
    broadcast(room);
    return { ok: true };
  }

  socket.on('player:tossupSolve', ({ slot, text }) => {
    const room = getRoom(socket.data.room);
    resolveTossupSolve(room, slot, text, 'ws');
  });

  // Forwarded by a LAN-local board that received a WebRTC data-channel
  // tossup-solve from a phone. The board stamps Date.now() at receipt and
  // passes { fromSocketId, slot, text }. We look up the sender's socket to
  // confirm it's in the same room, then run the shared resolve helper with
  // source='rtc'. The board (not the phone) is the race judge here: two
  // phones both at correct answer resolve in board-arrival order.
  socket.on('peer:tossupSolveForward', ({ fromSocketId, slot, text }, cb) => {
    const room = getRoom(socket.data.room);
    if (!room) return cb && cb({ ok: false, error: 'not_in_room' });
    if (socket.data.role !== 'board') return cb && cb({ ok: false, error: 'not_authorized' });
    const srcSock = io.sockets.sockets.get(String(fromSocketId || ''));
    if (!srcSock || srcSock.data.room !== room.code) return cb && cb({ ok: false, error: 'unknown_peer' });
    // Trust the board's claim about which slot the phone owns only if the
    // sender socket's own `slot` matches — a board can't "promote" another
    // phone to a slot it didn't join as.
    if (typeof srcSock.data.slot === 'number' && srcSock.data.slot !== slot) {
      return cb && cb({ ok: false, error: 'slot_mismatch' });
    }
    const r = resolveTossupSolve(room, slot, text, 'rtc');
    cb && cb(r);
  });

  socket.on('host:setLanPeerMode', ({ mode } = {}, cb) => {
    const room = getRoom(socket.data.room);
    if (!LAN_PEER_MODES.includes(mode)) return cb && cb({ ok: false, error: 'invalid_mode' });
    room.lanPeerMode = mode;
    broadcast(room);
    cb && cb({ ok: true, mode });
  });

  socket.on('player:setTransport', ({ transport } = {}) => {
    const room = getRoom(socket.data.room);
    if (!room) return;
    const slot = socket.data.slot;
    if (typeof slot !== 'number' || !room.players[slot]) return;
    const t = (transport === 'rtc' || transport === 'ws') ? transport : 'unknown';
    if (room.players[slot].transport === t) return;
    room.players[slot].transport = t;
    broadcast(room);
  });

  // Rolling one-way latency reported by the player's LanPeer sampler.
  socket.on('player:latency', ({ oneWayMs } = {}) => {
    const room = getRoom(socket.data.room);
    if (!room) return;
    const slot = socket.data.slot;
    if (typeof slot !== 'number' || !room.players[slot]) return;
    const n = Number(oneWayMs);
    if (!Number.isFinite(n) || n < 0 || n > 10000) return;
    const pl = room.players[slot];
    // Noise filter: only broadcast when it changes by >2 ms.
    if (typeof pl.latencyMs === 'number' && Math.abs(pl.latencyMs - n) <= 2) {
      pl.latencyMs = Math.round(n);
      return;
    }
    pl.latencyMs = Math.round(n);
    broadcast(room);
  });

  socket.on('host:endTossup', () => {
    const room = getRoom(socket.data.room);
    clearTossupReveal(room);
    room.tossup = null;
    room.phase = 'playing';
    broadcast(room);
  });

  // ---------- bonus round ----------
  socket.on('host:startBonusRound', ({ puzzleId }, cb) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'over' || !room.winner) {
      if (cb) cb({ ok: false, error: 'bonus_requires_winner' });
      return;
    }
    if (!puzzleId) { if (cb) cb({ ok: false, error: 'puzzle_required' }); return; }
    const p = room.puzzles.find((x) => x.id === puzzleId);
    if (!p) { if (cb) cb({ ok: false, error: 'puzzle_not_found' }); return; }
    const laid = layoutPuzzle(p.text);
    if (!laid.ok) { if (cb) cb({ ok: false, error: laid.error }); return; }
    // Set up the board without touching winner / scores / round — the bonus
    // round is tacked onto the finished game, not a new game.
    room.current = {
      puzzleId: p.id,
      category: p.category,
      cache: laid.cache,
      revealed: newRevealedMatrix(),
    };
    room.spunValue = null;
    room.wheel = null;
    room.pendingSolve = null;
    room.lastGuess = null;
    for (const L of BONUS_PRE_REVEAL) revealLetter(room, L);
    room.guessedLetters = BONUS_PRE_REVEAL.slice();
    room.phase = 'bonus';
    room.activeSlot = room.winner.slot;
    room.bonusRound = { puzzleId, outcome: null };
    setMsg(room, `${room.winner.name} — bonus round! 10 seconds to solve.`, 3500);
    startCountdown(room, 10000, () => {
      if (room.phase !== 'bonus' || !room.bonusRound || room.bonusRound.outcome) return;
      room.bonusRound.outcome = 'timeout';
      revealAll(room);
      setMsg(room, "Time's up! Good try.", 4000);
      broadcast(room);
    });
    broadcast(room);
    if (cb) cb({ ok: true });
  });

  socket.on('player:bonusSolve', ({ slot, text }) => {
    const room = getRoom(socket.data.room);
    if (room.phase !== 'bonus' || room.activeSlot !== slot) return;
    const b = room.bonusRound;
    if (!b || b.outcome) return;
    const guess = normalizeAnswer(text);
    const answer = currentAnswer(room);
    clearTurnTimer(room);
    if (guess && guess === answer) {
      b.outcome = 'win';
      revealAll(room);
      const pl = room.players[slot];
      setMsg(room, `${(pl && pl.name) || 'Winner'} solved the bonus round!`, 6000);
    } else {
      b.outcome = 'lose';
      revealAll(room);
      setMsg(room, 'Wrong solve — bonus lost. Good try!', 4000);
    }
    broadcast(room);
  });

  socket.on('host:endBonusRound', () => {
    const room = getRoom(socket.data.room);
    clearTurnTimer(room);
    room.bonusRound = null;
    room.phase = 'over';
    room.current = null;
    scheduleAutoReset(room);
    broadcast(room);
  });

  // ---------- designer ----------
  function setsSummary(data) {
    return data.sets.map((s) => ({ id: s.id, name: s.name, count: s.puzzles.length }));
  }
  function broadcastPuzzleChange(data) {
    const puzzles = activeSet(data).puzzles;
    for (const r of rooms.values()) {
      r.puzzles = puzzles;
      broadcast(r);
    }
  }

  // Designer edits are refused while the socket's own room is in session —
  // only 'lobby' and 'over' are safe. Reads (list, preview) stay open; writes
  // (save, delete, createSet, loadSet, deleteSet) are blocked so an agent or a
  // second host can't swap puzzles out from under a live game.
  function designerLocked(socket) {
    const r = socket.data && socket.data.room ? rooms.get(socket.data.room) : null;
    if (!r) return false;
    return r.phase !== 'lobby' && r.phase !== 'over';
  }

  socket.on('designer:list', (_, cb) => {
    const data = loadData();
    cb && cb({ puzzles: activeSet(data).puzzles, sets: setsSummary(data), activeSetId: data.activeSetId });
  });

  socket.on('designer:save', ({ id, category, text }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const data = loadData();
    const set = activeSet(data);
    const laid = layoutPuzzle(text || '');
    if (!laid.ok) return cb && cb({ ok: false, error: laid.error });
    const cat = String(category || '').toUpperCase().trim().slice(0, 40) || 'PHRASE';
    if (id) {
      const p = set.puzzles.find((x) => x.id === id);
      if (p) {
        p.category = cat;
        p.text = String(text || '').toUpperCase().trim();
      }
    } else {
      set.puzzles.push({
        id: 'p' + Date.now().toString(36),
        category: cat,
        text: String(text || '').toUpperCase().trim(),
      });
    }
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({ ok: true, puzzles: set.puzzles, sets: setsSummary(data), activeSetId: data.activeSetId });
  });

  socket.on('designer:delete', ({ id }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const data = loadData();
    const set = activeSet(data);
    set.puzzles = set.puzzles.filter((p) => p.id !== id);
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({ ok: true, puzzles: set.puzzles, sets: setsSummary(data), activeSetId: data.activeSetId });
  });

  socket.on('designer:preview', ({ text }, cb) => {
    cb && cb(layoutPuzzle(text || ''));
  });

  // ---- puzzle sets ----

  socket.on('designer:listSets', (_, cb) => {
    const data = loadData();
    cb && cb({ sets: setsSummary(data), activeSetId: data.activeSetId });
  });

  socket.on('designer:createSet', ({ name }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const data = loadData();
    const trimmed = String(name || '').trim().slice(0, 40);
    if (!trimmed) return cb && cb({ ok: false, error: 'Set name is required.' });
    let id = slugifySetId(trimmed);
    if (data.sets.some((s) => s.id === id)) {
      let n = 2;
      while (data.sets.some((s) => s.id === `${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    data.sets.push({ id, name: trimmed, puzzles: [] });
    data.activeSetId = id;
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({ ok: true, sets: setsSummary(data), activeSetId: data.activeSetId, puzzles: activeSet(data).puzzles });
  });

  socket.on('designer:loadSet', ({ setId }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const data = loadData();
    if (!data.sets.some((s) => s.id === setId)) {
      return cb && cb({ ok: false, error: 'Unknown set.' });
    }
    data.activeSetId = setId;
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({ ok: true, sets: setsSummary(data), activeSetId: data.activeSetId, puzzles: activeSet(data).puzzles });
  });

  socket.on('designer:deleteSet', ({ setId }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const data = loadData();
    if (data.sets.length <= 1) {
      return cb && cb({ ok: false, error: 'Cannot delete the last puzzle set.' });
    }
    const idx = data.sets.findIndex((s) => s.id === setId);
    if (idx === -1) return cb && cb({ ok: false, error: 'Unknown set.' });
    data.sets.splice(idx, 1);
    if (data.activeSetId === setId) {
      data.activeSetId = data.sets[0].id;
    }
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({ ok: true, sets: setsSummary(data), activeSetId: data.activeSetId, puzzles: activeSet(data).puzzles });
  });

  // Export one set as a portable JSON blob — strips internal ids so it can be
  // re-imported without id collisions. Read-only, so no designerLocked check.
  socket.on('designer:exportSet', ({ setId }, cb) => {
    const data = loadData();
    const set = setId ? data.sets.find((s) => s.id === setId) : activeSet(data);
    if (!set) return cb && cb({ ok: false, error: 'Unknown set.' });
    cb && cb({
      ok: true,
      set: {
        name: set.name,
        puzzles: set.puzzles.map((p) => ({ category: p.category, text: p.text })),
      },
    });
  });

  // Import a set from the same JSON shape exportSet emits. Always creates a
  // new set; if the name collides, the id is suffixed and the name gets a
  // "(2)"-style disambiguator so the user can tell copies apart in the list.
  socket.on('designer:importSet', ({ name, puzzles }, cb) => {
    if (designerLocked(socket)) return cb && cb({ ok: false, error: 'game_in_session' });
    const trimmed = String(name || '').trim().slice(0, 40);
    if (!trimmed) return cb && cb({ ok: false, error: 'Set name is required.' });
    if (!Array.isArray(puzzles)) return cb && cb({ ok: false, error: 'puzzles must be an array.' });
    const cleaned = [];
    const stamp = Date.now().toString(36);
    for (let i = 0; i < puzzles.length; i++) {
      const p = puzzles[i];
      if (!p || typeof p.text !== 'string') continue;
      const text = p.text.toUpperCase().trim().slice(0, 56);
      if (!text) continue;
      const category = String(p.category || '').toUpperCase().trim().slice(0, 40);
      cleaned.push({ id: `imp-${stamp}-${i}`, category, text });
    }
    if (!cleaned.length) return cb && cb({ ok: false, error: 'No valid puzzles to import.' });

    const data = loadData();
    let id = slugifySetId(trimmed);
    let displayName = trimmed;
    if (data.sets.some((s) => s.id === id)) {
      let n = 2;
      while (data.sets.some((s) => s.id === `${id}-${n}`)) n++;
      id = `${id}-${n}`;
      displayName = `${trimmed} (${n})`;
    }
    data.sets.push({ id, name: displayName, puzzles: cleaned });
    data.activeSetId = id;
    saveData(data);
    broadcastPuzzleChange(data);
    cb && cb({
      ok: true,
      sets: setsSummary(data),
      activeSetId: data.activeSetId,
      puzzles: activeSet(data).puzzles,
      importedCount: cleaned.length,
      setName: displayName,
    });
  });
});

// MCP: lets an external agent list rooms and play as host, player, or designer.
// Mounted at POST /mcp (Streamable HTTP, stateless). Tool handlers reach back
// into this process as Socket.IO loopback clients so every action goes through
// the same handlers the human UI uses.
const { mountMcp } = require('./mcp-game');
mountMcp(app, { port: PORT, rooms });

if (require.main === module) {
  server.listen(PORT, () => {
    // create the default room on boot
    getRoom(DEFAULT_ROOM);
    console.log(`[wheel] listening on http://localhost:${PORT}`);
    console.log(`[wheel] default room code: ${DEFAULT_ROOM}`);
    console.log(`[wheel] MCP endpoint: http://localhost:${PORT}/mcp`);
  });
}

module.exports = { app, server, io, layoutPuzzle, spinWheel, WHEEL, rooms };
