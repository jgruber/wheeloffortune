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
const express = require('express');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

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
  }));
}

function newRoom(code) {
  const room = {
    code,
    phase: 'lobby', // lobby | playing | lightning | over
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
    message: null, // transient status message
    turnTimer: null, // { expiresAt } — 10s pick-a-letter countdown
    turnTimerId: null, // Node timeout handle, not serialized
    puzzles: loadPuzzles(),
  };
  rooms.set(code, room);
  return room;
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
    message: room.message,
    turnTimer: room.turnTimer,
    totalRounds: room.totalRounds,
    winner: room.winner,
    puzzles: room.puzzles.map((p) => ({ id: p.id, category: p.category, text: p.text })),
    wheelLayout: WHEEL,
    config: { vowelCost: VOWEL_COST, lightningSeconds: LIGHTNING_SECONDS, rowCaps: ROW_CAPS },
  };
}

// ---------- express + sockets ----------
const app = express();
app.use(express.json());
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

function broadcast(room) {
  io.to(room.code).emit('state', publicState(room));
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
  // game plays through totalRounds again from scratch.
  if (room.phase === 'over') {
    room.winner = null;
    room.round = { type: 'regular', roundNum: 1 };
    room.players.forEach((pl) => { pl.totalScore = 0; });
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
    room.players.forEach((pl) => { pl.roundScore = 0; pl.totalScore = 0; });
    room.current = null;
    room.phase = 'lobby';
    room.activeSlot = null;
    room.guessedLetters = [];
    room.lastGuess = null;
    room.pendingSolve = null;
    room.spunValue = null;
    room.wheel = null;
    room.bonus = null;
    room.winner = null;
    room.round = { type: 'regular', roundNum: 1 };
    clearTurnTimer(room);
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

  socket.on('designer:list', (_, cb) => {
    const data = loadData();
    cb && cb({ puzzles: activeSet(data).puzzles, sets: setsSummary(data), activeSetId: data.activeSetId });
  });

  socket.on('designer:save', ({ id, category, text }, cb) => {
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
