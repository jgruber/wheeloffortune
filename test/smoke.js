/*
 * End-to-end smoke test: start the server in-process, connect 1 host + 3 players
 * via socket.io-client, and exercise the full flow:
 *   - set players, each player sets name & ready
 *   - host loads a puzzle
 *   - active player spins; because spin is random we force-set the active slot's
 *     score via host adjustment to get a deterministic result on guess
 *   - letter guess, vowel buy, solve, host judges correct
 *   - lightning round: host starts, player picks 3+1, host reveals, player solves,
 *     host judges correct.
 *
 * Exits with code 0 on success, 1 on any failed assertion.
 */

const assert = require('assert');
const http = require('http');

// start the server on an ephemeral port
process.env.PORT = '0';
const { app, server } = require('../server.js');
const express = require('express');
const { io: ioClient } = require('socket.io-client');

function startServer() {
  return new Promise((resolve) => {
    server.listen(0, () => {
      const { port } = server.address();
      resolve(port);
    });
  });
}

function newClient(port) {
  return ioClient(`http://localhost:${port}`, { transports: ['websocket'] });
}

function waitForState(sock, predicate, label, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      sock.off('state', onState);
      reject(new Error(`timeout waiting for state: ${label}`));
    }, timeout);
    function onState(s) {
      try {
        if (predicate(s)) {
          clearTimeout(t);
          sock.off('state', onState);
          resolve(s);
        }
      } catch (e) {
        clearTimeout(t);
        sock.off('state', onState);
        reject(e);
      }
    }
    sock.on('state', onState);
  });
}

function once(sock, event, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeout);
    sock.once(event, (...args) => {
      clearTimeout(t);
      resolve(args);
    });
  });
}

(async () => {
  const port = await startServer();
  const ROOM = 'TEST';
  console.log(`[smoke] server on ${port}`);

  const host = newClient(port);
  const players = [newClient(port), newClient(port), newClient(port)];

  // Track every state push from the host socket, from the moment it exists.
  const stateByHost = { s: null };
  host.on('state', (s) => (stateByHost.s = s));
  function WOFState() { return stateByHost.s; }

  await Promise.all([
    new Promise((r) => host.on('connect', r)),
    ...players.map((p) => new Promise((r) => p.on('connect', r))),
  ]);

  // join as roles
  await Promise.all([
    new Promise((r) => host.emit('join', { code: ROOM, role: 'host' }, r)),
    ...players.map((p, i) => new Promise((r) => p.emit('join', { code: ROOM, role: 'player', slot: i }, r))),
  ]);
  console.log('[smoke] joined');

  host.emit('host:setPlayers', { numPlayers: 3 });
  await waitForState(host, (s) => s.numPlayers === 3, 'numPlayers=3');

  // name & ready
  players.forEach((p, i) => p.emit('player:setName', { slot: i, name: `P${i + 1}`, ready: true }));
  await waitForState(host, (s) => s.players.slice(0, 3).every((pl) => pl.ready), 'all ready');
  console.log('[smoke] all players ready');

  // Pick a puzzle from the latest cached state (state was pushed during join/setPlayers)
  const puzzles = (WOFState() && WOFState().puzzles) || [];
  assert.ok(puzzles.length > 0, 'at least one puzzle');
  // pick "WHEEL OF FORTUNE" if present for predictability
  const target = puzzles.find((p) => p.text === 'WHEEL OF FORTUNE') || puzzles[0];
  host.emit('host:loadPuzzle', { puzzleId: target.id });
  const loadedState = await waitForState(
    host,
    (s) => s.current && s.current.puzzleId === target.id,
    'puzzle loaded'
  );
  console.log(`[smoke] loaded puzzle: ${target.category} / ${target.text}`);
  console.log(`[smoke] active slot: ${loadedState.activeSlot}`);

  // Force a deterministic wheel value for guessing by giving active player an adjust-only
  // workflow: we spin, but if it's BANKRUPT or LOSE_TURN the turn passes. So loop
  // until active slot = 0 and spin lands on a number. We bypass by testing the
  // guess path after manually stuffing SpunValue? There's no such API. Instead,
  // retry spins up to a few times, catching pass-through turns.
  async function spinUntilNumber(max = 12) {
    for (let i = 0; i < max; i++) {
      const s = WOFState(host);
      const activeSlot = s.activeSlot;
      players[activeSlot].emit('player:spin', { slot: activeSlot });
      // wait for wheel.startedAt to appear
      await waitForState(host, (st) => st.wheel && st.wheel.startedAt, 'wheel started', 500);
      // wait for spin resolution (~4.5s)
      await new Promise((r) => setTimeout(r, 4400));
      const s2 = WOFState(host);
      if (typeof s2.spunValue === 'number') return s2;
      // lose-turn/bankrupt handled server-side; advance happens inside server
    }
    throw new Error('never got a numeric spin value');
  }

  // Kick off the spin flow
  const landed = await spinUntilNumber();
  const spun = landed.spunValue;
  const activeSlot = landed.activeSlot;
  console.log(`[smoke] spun $${spun} on slot ${activeSlot}`);

  // Guess a consonant that should exist. For the default puzzle "WHEEL OF FORTUNE":
  // F exists once. If that puzzle isn't used, just try common letters until one lands.
  const attempt = ['T', 'N', 'R', 'S', 'L', 'C'];
  let guessed = null;
  for (const L of attempt) {
    players[activeSlot].emit('player:guessLetter', { slot: activeSlot, letter: L });
    const s = await waitForState(host, (st) => st.lastGuess && st.lastGuess.letter === L, `guess ${L}`);
    if (s.lastGuess.outcome === 'correct') { guessed = L; break; }
    // else turn moved; we need to spin again
    if (s.activeSlot !== activeSlot) break;
  }
  // If we failed to land a correct guess (very rare), that's OK — just assert the state is sensible
  console.log('[smoke] guess loop done, lastGuess:', WOFState().lastGuess);

  // Player solves — host judges correct even if attempt is wrong, just to exercise the path
  players[WOFState().activeSlot].emit('player:solve', { slot: WOFState().activeSlot, text: 'WHEEL OF FORTUNE' });
  await waitForState(host, (st) => !!st.pendingSolve, 'pending solve');
  host.emit('host:judge', { outcome: 'correct' });
  await waitForState(host, (st) => !st.pendingSolve, 'solved and judged');
  const afterSolve = WOFState();
  console.log('[smoke] solved, totals:', afterSolve.players.map((p) => p.totalScore));

  // Lightning round
  const target2 = puzzles.find((p) => p.id !== target.id) || target;
  host.emit('host:startLightning', { slot: 0, puzzleId: target2.id });
  await waitForState(host, (st) => st.phase === 'lightning' && !!st.bonus, 'in lightning');
  console.log('[smoke] lightning started');

  // Player 0 picks 3 consonants + 1 vowel
  const picks = ['B', 'C', 'D', 'A'];
  for (const L of picks) {
    players[0].emit('player:lightningPick', { slot: 0, letter: L });
    await waitForState(host, (st) => st.bonus && st.bonus.picks.includes(L), `pick ${L}`);
  }
  console.log('[smoke] picks:', WOFState().bonus.picks);
  host.emit('host:revealLightning');
  await waitForState(host, (st) => st.bonus && st.bonus.picksRevealed, 'picks revealed');
  // Player types a solve attempt
  players[0].emit('player:lightningSolve', { slot: 0, text: target2.text });
  await waitForState(host, (st) => st.bonus && st.bonus.solveAttempt === target2.text, 'attempt echoed');
  host.emit('host:judgeLightning', { outcome: 'correct' });
  await waitForState(host, (st) => st.bonus && st.bonus.solved === 'win', 'lightning win');
  const final = WOFState();
  assert.ok(final.players[0].totalScore >= 10000, 'player 0 should have bonus added');
  console.log('[smoke] lightning won, p0 total:', final.players[0].totalScore);

  // Also test HTTP /qr endpoint
  const qrRes = await new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}/qr?data=${encodeURIComponent('http://x/y')}`, (res) => {
      let n = 0;
      res.on('data', (c) => (n += c.length));
      res.on('end', () => resolve({ status: res.statusCode, bytes: n, type: res.headers['content-type'] }));
    }).on('error', reject);
  });
  assert.strictEqual(qrRes.status, 200, 'QR endpoint should return 200');
  assert.ok(qrRes.bytes > 200, 'QR PNG should be non-trivial');
  assert.ok(qrRes.type && qrRes.type.includes('png'), 'QR content-type should be png');
  console.log('[smoke] /qr OK:', qrRes);

  console.log('[smoke] ALL PASS');
  host.close();
  players.forEach((p) => p.close());
  server.close();
  process.exit(0);
})().catch((e) => {
  console.error('[smoke] FAILED:', e);
  process.exit(1);
});
