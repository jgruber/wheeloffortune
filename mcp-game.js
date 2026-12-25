// Mounts an MCP server at /mcp on the given Express app so an agent can drive
// the game as host or player and manage puzzle sets. Game actions loopback as
// a Socket.IO client to our own server so every tool call flows through the
// same socket handlers the human UI uses — no duplicated game logic.
//
// Tools returned to the agent are stateless HTTP calls: each one opens a
// short-lived Socket.IO connection, joins, emits, waits briefly for the state
// push, then disconnects. Player state (joined/name/scores) persists on the
// server between calls since there is no disconnect-side cleanup for slots.

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { io: ioClient } = require('socket.io-client');

const DEFAULT_SETTLE_MS = 150;

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

function errResult(message, extra = {}) {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }, null, 2) }], isError: true };
}

// Narrow the public state down to what an agent actually needs so a single
// MCP response doesn't balloon.
function summarizeState(state) {
  if (!state) return null;
  return {
    phase: state.phase,
    round: state.round,
    totalRounds: state.totalRounds,
    activeSlot: state.activeSlot,
    numPlayers: state.numPlayers,
    players: state.players
      .slice(0, state.numPlayers)
      .map((p, i) => ({ slot: i, name: p.name || null, joined: !!p.joined, ready: !!p.ready, roundScore: p.roundScore, totalScore: p.totalScore })),
    spunValue: state.spunValue,
    guessedLetters: state.guessedLetters,
    lastGuess: state.lastGuess,
    pendingSolve: state.pendingSolve,
    current: state.current
      ? {
          puzzleId: state.current.puzzleId,
          category: state.current.category,
          revealedText: renderRevealed(state.current),
          allRevealed: state.current.revealed.every((row, r) => row.every((v, c) => v || !state.current.cache[r][c])),
        }
      : null,
    winner: state.winner,
    turnTimerActive: !!state.turnTimer,
    message: state.message,
  };
}

// Render the four rows showing revealed letters (or '_' for unrevealed boxes).
// This is what an agent "sees" on the board.
function renderRevealed(current) {
  if (!current) return null;
  return current.cache.map((row, r) =>
    row
      .map((ch, c) => {
        if (ch == null) return ' ';
        if (!/[A-Z]/.test(ch)) return ch;
        return current.revealed[r][c] ? ch : '_';
      })
      .join('')
      .replace(/\s+$/, '')
  );
}

// Open a Socket.IO loopback client, join a room with the given role/slot, run
// the caller's emits, wait briefly for server state, and return the last
// state snapshot. Closes the client at the end.
function loopback(port, roomCode, { role = 'host', slot = null, waitMs = DEFAULT_SETTLE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`http://127.0.0.1:${port}`, {
      forceNew: true,
      transports: ['websocket'],
      reconnection: false,
      timeout: 2000,
    });
    let lastState = null;
    socket.on('state', (s) => { lastState = s; });
    socket.once('connect_error', (err) => { socket.disconnect(); reject(err); });
    socket.once('connect', async () => {
      try {
        const payload = { code: roomCode, role };
        if (slot != null) payload.slot = slot;
        socket.emit('join', payload);
        await wait(40); // let server push initial state
        const api = {
          emit: (event, ...args) => socket.emit(event, ...args),
          request: (event, data) =>
            new Promise((res) => {
              socket.emit(event, data, (reply) => res(reply));
              setTimeout(() => res(null), 2000);
            }),
          state: () => lastState,
          waitForState: async (predicate, timeoutMs = 6000) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
              if (lastState && predicate(lastState)) return lastState;
              await wait(80);
            }
            return lastState;
          },
        };
        const extra = await socket._run(api); // set below via wrapper
        await wait(waitMs);
        socket.disconnect();
        resolve({ state: lastState, extra });
      } catch (e) {
        socket.disconnect();
        reject(e);
      }
    });
  });
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Thin wrapper to pass the run fn in without reshaping the promise: we just
// stuff it on the socket right after construction — the function reads it off.
async function runLoopback(port, roomCode, opts, runFn) {
  // The pattern above uses a hidden ._run property so loopback can discover it.
  // Here we wrap loopback with a dedicated fn — cleaner than the stash pattern.
  return new Promise((resolve, reject) => {
    const socket = ioClient(`http://127.0.0.1:${port}`, {
      forceNew: true,
      transports: ['websocket'],
      reconnection: false,
      timeout: 2000,
    });
    let lastState = null;
    let joinReply = null;
    socket.on('state', (s) => { lastState = s; });
    socket.once('connect_error', (err) => { socket.disconnect(); reject(err); });
    socket.once('connect', async () => {
      try {
        const payload = { code: roomCode, role: opts.role || 'host' };
        if (opts.slot != null) payload.slot = opts.slot;
        if (opts.passphrase) payload.passphrase = opts.passphrase;
        joinReply = await new Promise((r) => {
          let settled = false;
          socket.emit('join', payload, (rep) => { settled = true; r(rep); });
          setTimeout(() => { if (!settled) r(null); }, 1500);
        });
        if (joinReply && joinReply.ok === false) {
          socket.disconnect();
          resolve({ state: null, extra: null, joinError: joinReply.error || 'join_failed' });
          return;
        }
        await wait(40);
        const api = {
          emit: (event, ...args) => socket.emit(event, ...args),
          request: (event, data) =>
            new Promise((res) => {
              let settled = false;
              socket.emit(event, data, (reply) => { settled = true; res(reply); });
              setTimeout(() => { if (!settled) res(null); }, 2500);
            }),
          state: () => lastState,
          waitForState: async (predicate, timeoutMs = 6000) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
              if (lastState && predicate(lastState)) return lastState;
              await wait(80);
            }
            return lastState;
          },
        };
        const extra = await runFn(api);
        await wait(opts.waitMs != null ? opts.waitMs : DEFAULT_SETTLE_MS);
        socket.disconnect();
        resolve({ state: lastState, extra });
      } catch (e) {
        socket.disconnect();
        reject(e);
      }
    });
  });
}

function sanitizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
}

// Run a loopback action against a room, folding a passphrase into the join.
// Returns `summarizeState(state)` or an error result if the join was refused.
async function doRoomAction(port, room, opts, runFn) {
  const code = sanitizeCode(room);
  const r = await runLoopback(port, code, opts, runFn);
  if (r.joinError === 'passphrase_required') {
    return errResult('passphrase_required', { room: code, hint: 'Pass the room passphrase as the "passphrase" argument.' });
  }
  return textResult(summarizeState(r.state));
}

// ------------------------------------------------------------
//  MCP mount
// ------------------------------------------------------------

function mountMcp(app, { port, rooms }) {
  const mcp = new McpServer({ name: 'wheel-of-fortune', version: '0.1.0' });

  // ---- Read-only queries (direct access to in-process `rooms` map) ----

  mcp.registerTool(
    'list_rooms',
    {
      title: 'List active rooms',
      description: 'Returns every active room on this server with its phase, player counts and current round.',
      inputSchema: {},
    },
    async () => {
      const list = [...rooms.values()].map((r) => ({
        code: r.code,
        phase: r.phase,
        numPlayers: r.numPlayers,
        playersJoined: r.players.slice(0, r.numPlayers).filter((p) => p.joined).length,
        round: r.round ? r.round.roundNum : 1,
        totalRounds: r.totalRounds,
        activeSlot: r.activeSlot,
        hasCurrentPuzzle: !!r.current,
      }));
      list.sort((a, b) => a.code.localeCompare(b.code));
      return textResult({ rooms: list });
    }
  );

  mcp.registerTool(
    'get_room_state',
    {
      title: 'Get full room state',
      description: 'Returns the current gameplay state for one room — board, scores, whose turn, pending solve, etc.',
      inputSchema: { room: z.string().describe('Room code, e.g. WHEEL'), passphrase: z.string() },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const r = rooms.get(code);
      if (!r) return errResult('room_not_found', { room: code });
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        await api.waitForState(() => true, 500);
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'list_puzzles',
    {
      title: 'List puzzles in a set',
      description: 'Returns every puzzle id/category/text in the given puzzle set, or in the active set if setId is omitted. Also returns the server-wide set list. Requires the passphrase of any existing room — puzzle sets are server-wide, but the agent must authenticate against a room to read them.',
      inputSchema: {
        room: z.string(),
        passphrase: z.string(),
        setId: z.string().optional().describe('Set to list. Omit to list the active set.'),
      },
    },
    async ({ room, passphrase, setId }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'designer', passphrase }, async (api) => {
        const res = await api.request('designer:list', { setId });
        return res || {};
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      if (_r.joinError === 'room_not_found') return errResult('room_not_found', { room: code });
      const extra = _r.extra || {};
      if (extra.ok === false) return errResult(extra.error || 'list_puzzles failed');
      return textResult({ puzzles: extra.puzzles || [], setId: extra.setId || null, sets: extra.sets || [], activeSetId: extra.activeSetId || null });
    }
  );

  mcp.registerTool(
    'list_puzzle_sets',
    {
      title: 'List all puzzle sets',
      description: 'Returns every puzzle set with id, name, puzzle count, and which one is currently active. Requires room passphrase to authenticate the agent.',
      inputSchema: { room: z.string(), passphrase: z.string() },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'designer', passphrase }, async (api) => {
        const res = await api.request('designer:listSets', null);
        return res || {};
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      if (_r.joinError === 'room_not_found') return errResult('room_not_found', { room: code });
      const extra = _r.extra || {};
      return textResult({ sets: extra.sets || [], activeSetId: extra.activeSetId || null });
    }
  );

  mcp.registerTool(
    'preview_puzzle_layout',
    {
      title: 'Preview how puzzle text lays out on the 12/14/14/12 board',
      description: 'Returns the row-by-row grid layout the server would produce for the given text, or an error if the text does not fit. Requires room passphrase to authenticate the agent.',
      inputSchema: { room: z.string(), passphrase: z.string(), text: z.string().describe('The puzzle answer text') },
    },
    async ({ room, passphrase, text }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'designer', passphrase }, async (api) => {
        const res = await api.request('designer:preview', { text });
        return res || {};
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      if (_r.joinError === 'room_not_found') return errResult('room_not_found', { room: code });
      const extra = _r.extra || {};
      if (!extra.ok) return errResult(extra.error || 'layout failed');
      const rows = (extra.cache || []).map((row) => row.map((c) => (c == null ? ' ' : c)).join(''));
      return textResult({ ok: true, rows });
    }
  );

  // ---- Host actions ----

  mcp.registerTool(
    'host_set_players',
    {
      title: 'Set how many player slots the room has',
      description: 'Sets the number of player slots (2-4). Existing names are preserved for slots that still exist.',
      inputSchema: { room: z.string(), passphrase: z.string(), numPlayers: z.number().int().min(2).max(4) },
    },
    async ({ room, passphrase, numPlayers }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:setPlayers', { numPlayers });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_set_rounds',
    {
      title: 'Set total rounds for the room',
      description: 'Sets how many regular rounds to play (1-10). A winner is declared when this many rounds are solved, or when host_end_game is called.',
      inputSchema: { room: z.string(), passphrase: z.string(), totalRounds: z.number().int().min(1).max(10) },
    },
    async ({ room, passphrase, totalRounds }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:setRounds', { totalRounds });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_load_puzzle',
    {
      title: 'Load a puzzle into the room',
      description: 'Loads the puzzle with the given id from the currently active puzzle set. Starts the playing phase if currently in lobby/over.',
      inputSchema: { room: z.string(), passphrase: z.string(), puzzleId: z.string() },
    },
    async ({ room, passphrase, puzzleId }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:loadPuzzle', { puzzleId });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_set_active_player',
    {
      title: 'Manually set the active player slot',
      description: 'Changes whose turn it is to spin/guess. slot is 0-indexed.',
      inputSchema: { room: z.string(), passphrase: z.string(), slot: z.number().int().min(0).max(3) },
    },
    async ({ room, passphrase, slot }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:setActive', { slot });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_next_turn',
    {
      title: 'Pass the turn to the next player',
      description: 'Advances to the next active slot. Also clears the current spin value.',
      inputSchema: { room: z.string(), passphrase: z.string().describe("Room passphrase") },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:nextTurn');
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_judge_solve',
    {
      title: 'Judge the pending solve attempt',
      description: 'Marks the pending solve correct (reveals puzzle, awards round score, advances round) or wrong (turn passes).',
      inputSchema: { room: z.string(), passphrase: z.string(), outcome: z.enum(['correct', 'wrong']) },
    },
    async ({ room, passphrase, outcome }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase, waitMs: 300 }, async (api) => {
        api.emit('host:judge', { outcome });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_reset_game',
    {
      title: 'Reset the room to a fresh lobby',
      description: 'Clears scores, puzzle, winner, round; players stay but go back to the lobby waiting state.',
      inputSchema: { room: z.string(), passphrase: z.string().describe("Room passphrase") },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:resetGame');
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_end_game',
    {
      title: 'End the game now and declare the leader the winner',
      description: 'Picks the player with the highest totalScore as winner (lowest-slot tiebreak) and moves the room to the "over" phase.',
      inputSchema: { room: z.string(), passphrase: z.string().describe("Room passphrase") },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:endGame');
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_start_speed_round',
    {
      title: 'Start a speed round on the active puzzle',
      description: "Auto-spins the wheel to lock in a dollar value, then switches to the speed round phase where each player gets 10s to guess one letter or solve. Correct letter → award and move to next player; wrong/timeout/wrong-solve → move to next keeping the same value. Spin button is disabled throughout. A puzzle must already be loaded. Returns once the round's first turn has started (~5s later).",
      inputSchema: { room: z.string(), passphrase: z.string() },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase, waitMs: 5000 }, async (api) => {
        return await api.request('host:startSpeedRound', null);
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
      if (_r.extra && _r.extra.ok === false) return errResult(_r.extra.error || 'start_failed');
      return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_start_tossup',
    {
      title: 'Start a toss-up round',
      description: 'Loads the given puzzle and starts a toss-up: letters auto-reveal at random positions every ~1.5 seconds. First player to submit a correct solve wins the award (default $1000). A wrong solve locks that player out of the round; reveals continue. If all cells reveal with no winner, the round ends with nobody winning.',
      inputSchema: { room: z.string(), passphrase: z.string(), puzzleId: z.string(), award: z.number().int().positive().optional() },
    },
    async ({ room, passphrase, puzzleId, award }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase, waitMs: 400 }, async (api) => {
        return await api.request('host:startTossup', { puzzleId, award });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
      if (_r.extra && _r.extra.ok === false) return errResult(_r.extra.error || 'start_failed');
      return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_start_bonus_round',
    {
      title: 'Start a bonus round for the game winner',
      description: 'Only valid when the room is in phase=over with a winner. Loads the given puzzle, pre-reveals R/S/T/L/N/E, and gives the winner 10 seconds to solve. No money is awarded — just the fun. Timeout or wrong solve ends the bonus round.',
      inputSchema: { room: z.string(), passphrase: z.string(), puzzleId: z.string() },
    },
    async ({ room, passphrase, puzzleId }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase, waitMs: 400 }, async (api) => {
        return await api.request('host:startBonusRound', { puzzleId });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
      if (_r.extra && _r.extra.ok === false) return errResult(_r.extra.error || 'start_failed');
      return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'host_set_passphrase',
    {
      title: "Lock or unlock the room with a passphrase",
      description: 'Sets (or clears, with empty string) the passphrase needed to join this room. The default room (WHEEL) cannot be locked. After setting a passphrase, all other room-taking tools must supply it as the `passphrase` argument.',
      inputSchema: {
        room: z.string(),
        passphrase: z.string().describe('Current passphrase (required to authenticate the lock change if the room is already locked)'),
        newPassphrase: z.string().describe('The new passphrase (empty string to unlock).'),
      },
    },
    async ({ room, passphrase, newPassphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        return await api.request('host:setPassphrase', { passphrase: newPassphrase });
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      if (_r.extra && _r.extra.ok === false) return errResult(_r.extra.error || 'setPassphrase failed');
      return textResult({ ok: true, hasPassphrase: !!(newPassphrase && newPassphrase.trim()), room: code });
    }
  );

  mcp.registerTool(
    'host_adjust_score',
    {
      title: "Adjust a player's score",
      description: "Add (or subtract, via negative delta) from a player's round or total score.",
      inputSchema: {
        room: z.string(),
        slot: z.number().int().min(0).max(3),
        field: z.enum(['round', 'total']),
        delta: z.number().int(),
      },
    },
    async ({ room, passphrase, slot, field, delta }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        api.emit('host:adjust', { slot, field, delta });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  // ---- Player actions ----

  mcp.registerTool(
    'player_join',
    {
      title: 'Join (or rename) a player slot',
      description: 'Registers a player in the given slot with a name and ready state. The agent should call this before taking player actions in that slot.',
      inputSchema: {
        room: z.string(),
        slot: z.number().int().min(0).max(3),
        name: z.string().min(1).max(24),
        ready: z.boolean().optional(),
      },
    },
    async ({ room, passphrase, slot, name, ready }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'player', passphrase, slot }, async (api) => {
        api.emit('player:setName', { slot, name, ready: ready !== false });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'player_spin',
    {
      title: 'Spin the wheel',
      description: 'Spins the wheel for the active player. Blocks for ~4.5s (full wheel animation) so the returned state reflects the landed value (number / BANKRUPT / LOSE_TURN).',
      inputSchema: { room: z.string(), passphrase: z.string(), slot: z.number().int().min(0).max(3) },
    },
    async ({ room, passphrase, slot }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'player', passphrase, slot, waitMs: 4500 }, async (api) => {
        api.emit('player:spin', { slot });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'player_guess_letter',
    {
      title: 'Guess a consonant',
      description: 'Submits a consonant guess for the active player. Requires a spun money value. Caller must be the active slot.',
      inputSchema: { room: z.string(), passphrase: z.string(), slot: z.number().int().min(0).max(3), letter: z.string().length(1) },
    },
    async ({ room, passphrase, slot, letter }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'player', passphrase, slot }, async (api) => {
        api.emit('player:guessLetter', { slot, letter });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'player_buy_vowel',
    {
      title: 'Buy a vowel',
      description: 'Spends the configured vowel cost (default $250) from round score and reveals that vowel in the puzzle. Caller must be the active slot.',
      inputSchema: { room: z.string(), passphrase: z.string(), slot: z.number().int().min(0).max(3), letter: z.enum(['A', 'E', 'I', 'O', 'U']) },
    },
    async ({ room, passphrase, slot, letter }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'player', passphrase, slot }, async (api) => {
        api.emit('player:buyVowel', { slot, letter });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  mcp.registerTool(
    'player_solve',
    {
      title: 'Attempt to solve the puzzle',
      description: 'Submits a solve attempt. Any slot can attempt (not only the active one). After this, the host must call host_judge_solve to resolve it.',
      inputSchema: { room: z.string(), passphrase: z.string(), slot: z.number().int().min(0).max(3), text: z.string().max(80) },
    },
    async ({ room, passphrase, slot, text }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'player', passphrase, slot }, async (api) => {
        api.emit('player:solve', { slot, text });
      });
      if (_r.joinError) return errResult(_r.joinError, { room: code });
        return textResult(summarizeState(_r.state));
    }
  );

  // ---- Puzzle design ----

  // Puzzle sets and puzzles are server-wide (shared by every room), but the
  // agent must authenticate against a room to touch them. Pass any existing
  // room + its passphrase.
  async function designerAction(room, passphrase, requestFn) {
    const code = sanitizeCode(room);
    const _r = await runLoopback(port, code, { role: 'designer', passphrase }, requestFn);
    if (_r.joinError === 'passphrase_required') return { err: errResult('passphrase_required', { room: code }) };
    if (_r.joinError === 'room_not_found') return { err: errResult('room_not_found', { room: code }) };
    return { extra: _r.extra || {} };
  }

  mcp.registerTool(
    'create_puzzle_set',
    {
      title: 'Create a new puzzle set',
      description: 'Creates an empty puzzle set with the given display name and makes it the active set. Subsequent save_puzzle/delete_puzzle calls operate on it.',
      inputSchema: { room: z.string(), passphrase: z.string(), name: z.string().min(1).max(40) },
    },
    async ({ room, passphrase, name }) => {
      const r = await designerAction(room, passphrase, async (api) =>
        (await api.request('designer:createSet', { name })) || {}
      );
      if (r.err) return r.err;
      if (!r.extra.ok) return errResult(r.extra.error || 'create_puzzle_set failed');
      return textResult({ ok: true, sets: r.extra.sets, activeSetId: r.extra.activeSetId });
    }
  );

  mcp.registerTool(
    'switch_puzzle_set',
    {
      title: 'Make a puzzle set the active set',
      description: 'Sets which puzzle set every room on this server draws from. Host load_puzzle will then load from this set.',
      inputSchema: { room: z.string(), passphrase: z.string(), setId: z.string() },
    },
    async ({ room, passphrase, setId }) => {
      const r = await designerAction(room, passphrase, async (api) =>
        (await api.request('designer:loadSet', { setId })) || {}
      );
      if (r.err) return r.err;
      if (!r.extra.ok) return errResult(r.extra.error || 'switch_puzzle_set failed');
      return textResult({ ok: true, sets: r.extra.sets, activeSetId: r.extra.activeSetId, puzzles: r.extra.puzzles });
    }
  );

  mcp.registerTool(
    'delete_puzzle_set',
    {
      title: 'Delete a puzzle set',
      description: 'Permanently removes a puzzle set and all its puzzles. Refused if it is the only remaining set.',
      inputSchema: { room: z.string(), passphrase: z.string(), setId: z.string() },
    },
    async ({ room, passphrase, setId }) => {
      const r = await designerAction(room, passphrase, async (api) =>
        (await api.request('designer:deleteSet', { setId })) || {}
      );
      if (r.err) return r.err;
      if (!r.extra.ok) return errResult(r.extra.error || 'delete_puzzle_set failed');
      return textResult({ ok: true, sets: r.extra.sets, activeSetId: r.extra.activeSetId });
    }
  );

  mcp.registerTool(
    'save_puzzle',
    {
      title: 'Create or update a puzzle in a set',
      description: 'Adds a new puzzle (id omitted) or updates an existing one (id given) in the target puzzle set. If setId is omitted the active set is used; pass setId to augment a non-active set without disturbing a live game drawing from the active set. Text must fit the 12/14/14/12 board — use preview_puzzle_layout first if unsure.',
      inputSchema: {
        room: z.string(),
        passphrase: z.string(),
        text: z.string().min(1),
        category: z.string().optional(),
        id: z.string().optional().describe('Omit to create a new puzzle; include the id of an existing puzzle to update it in place.'),
        setId: z.string().optional().describe('Target set. Omit to use the active set.'),
      },
    },
    async ({ room, passphrase, text, category, id, setId }) => {
      const r = await designerAction(room, passphrase, async (api) =>
        (await api.request('designer:save', { id, text, category, setId })) || {}
      );
      if (r.err) return r.err;
      if (!r.extra.ok) return errResult(r.extra.error || 'save_puzzle failed');
      return textResult({ ok: true, puzzles: r.extra.puzzles, setId: r.extra.setId, activeSetId: r.extra.activeSetId });
    }
  );

  mcp.registerTool(
    'delete_puzzle',
    {
      title: 'Delete a puzzle from a set',
      description: 'Permanently removes the puzzle with the given id. If setId is omitted the active set is used; pass setId to remove a puzzle from a non-active set.',
      inputSchema: {
        room: z.string(),
        passphrase: z.string(),
        id: z.string(),
        setId: z.string().optional().describe('Target set. Omit to use the active set.'),
      },
    },
    async ({ room, passphrase, id, setId }) => {
      const r = await designerAction(room, passphrase, async (api) =>
        (await api.request('designer:delete', { id, setId })) || {}
      );
      if (r.err) return r.err;
      if (!r.extra.ok) return errResult(r.extra.error || 'delete_puzzle failed');
      return textResult({ ok: true, puzzles: r.extra.puzzles, setId: r.extra.setId, activeSetId: r.extra.activeSetId });
    }
  );

  mcp.registerTool(
    'delete_room',
    {
      title: 'Delete a room',
      description: 'Permanently deletes a room. Everyone in it is disconnected. The default room (WHEEL) cannot be deleted. Requires the room passphrase.',
      inputSchema: { room: z.string(), passphrase: z.string() },
    },
    async ({ room, passphrase }) => {
      const code = sanitizeCode(room);
      const _r = await runLoopback(port, code, { role: 'host', passphrase }, async (api) => {
        return await api.request('host:deleteRoom', null);
      });
      if (_r.joinError === 'passphrase_required') return errResult('passphrase_required', { room: code });
      if (_r.joinError === 'room_not_found') return errResult('room_not_found', { room: code });
      if (_r.extra && _r.extra.ok === false) return errResult(_r.extra.error || 'delete failed');
      return textResult({ ok: true, room: code });
    }
  );

  // ---- HTTP wiring (stateless: new transport per request) ----

  const handler = async (req, res) => {
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error: ' + err.message } });
      }
    }
  };

  app.post('/mcp', handler);
  // Streamable HTTP uses POST exclusively in stateless mode.
  app.get('/mcp', (req, res) => res.status(405).json({ error: 'Use POST for JSON-RPC over MCP' }));
  app.delete('/mcp', (req, res) => res.status(405).json({ error: 'No session to delete in stateless mode' }));
}

module.exports = { mountMcp };
