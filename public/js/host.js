(function () {
  document.getElementById('roomCode').textContent = WOF.room;
  document.getElementById('boardLink').href = '/board.html?room=' + encodeURIComponent(WOF.room);
  const socket = WOF.connect('host', null, onState);

  const $numPlayers = document.getElementById('numPlayers');
  const $numRounds = document.getElementById('numRounds');
  const $curRoundNum = document.getElementById('curRoundNum');
  const $curTotalRounds = document.getElementById('curTotalRounds');
  const $resetGame = document.getElementById('resetGame');
  const $endGame = document.getElementById('endGame');
  const $deleteRoom = document.getElementById('deleteRoom');
  if (WOF.room === 'WHEEL') $deleteRoom.hidden = true;
  const $roomPassphrase = document.getElementById('roomPassphrase');
  const $setPassphrase = document.getElementById('setPassphrase');
  const $passLockStatus = document.getElementById('passLockStatus');
  const $playersMini = document.getElementById('playersMini');
  const $puzzleSelect = document.getElementById('puzzleSelect');
  const $setSelect = document.getElementById('setSelect');
  const $loadPuzzle = document.getElementById('loadPuzzle');
  const $startLightning = document.getElementById('startLightning');
  const $lightningSlot = document.getElementById('lightningSlot');
  const $curCategory = document.getElementById('curCategory');
  const $curRound = document.getElementById('curRound');
  const $curPhase = document.getElementById('curPhase');
  const $activeName = document.getElementById('activeName');
  const $prevTurn = document.getElementById('prevTurn');
  const $nextTurn = document.getElementById('nextTurn');
  const $spunValue = document.getElementById('spunValue');
  const $guessed = document.getElementById('guessed');
  const $pendingSolve = document.getElementById('pendingSolve');
  const $judgeCorrect = document.getElementById('judgeCorrect');
  const $judgeWrong = document.getElementById('judgeWrong');
  const $lastGuessLine = document.getElementById('lastGuessLine');
  const $lightningInfo = document.getElementById('lightningInfo');
  const $revealLightning = document.getElementById('revealLightning');
  const $judgeLightningCorrect = document.getElementById('judgeLightningCorrect');
  const $judgeLightningWrong = document.getElementById('judgeLightningWrong');
  const $endLightning = document.getElementById('endLightning');
  const $scoreGrid = document.getElementById('scoreGrid');
  const $lanModeHint = document.getElementById('lanModeHint');
  const $lanSegButtons = document.querySelectorAll('.segmented .seg');

  const LAN_MODE_KEY = `wof:lanMode:${WOF.room}`;
  const LAN_MODE_HINTS = {
    off:     'Toss-up solves over Socket.IO. Simple, no WebRTC.',
    prefer:  'Phones try WebRTC to the board on the toss-up; fall back to server if it fails.',
    require: 'Only LAN-routed solves count on the toss-up. WAN phones are blocked.',
  };
  function renderLanMode(mode) {
    $lanSegButtons.forEach((btn) => {
      const is = btn.dataset.mode === mode;
      btn.classList.toggle('active', is);
      btn.setAttribute('aria-checked', is ? 'true' : 'false');
    });
    if ($lanModeHint) $lanModeHint.textContent = LAN_MODE_HINTS[mode] || '';
  }
  $lanSegButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      try { localStorage.setItem(LAN_MODE_KEY, mode); } catch (_) {}
      socket.emit('host:setLanPeerMode', { mode }, () => {});
    });
  });
  // Push the saved preference once on load so the same host's choice sticks
  // across room restarts even before the server emits state.
  try {
    const saved = localStorage.getItem(LAN_MODE_KEY);
    if (saved) socket.emit('host:setLanPeerMode', { mode: saved });
  } catch (_) {}

  $numPlayers.addEventListener('change', () => {
    socket.emit('host:setPlayers', { numPlayers: parseInt($numPlayers.value, 10) });
  });
  $numRounds.addEventListener('change', () => {
    socket.emit('host:setRounds', { totalRounds: parseInt($numRounds.value, 10) });
  });
  $resetGame.addEventListener('click', async () => {
    const ok = await modalConfirm("Reset entire game (clears puzzle, scores, players' ready state)?",
      { title: 'Reset game', okText: 'Reset', danger: true });
    if (ok) socket.emit('host:resetGame');
  });
  $endGame.addEventListener('click', async () => {
    const ok = await modalConfirm('End the game now? The current leader is declared the winner.',
      { title: 'End game', okText: 'End game' });
    if (ok) socket.emit('host:endGame');
  });
  $deleteRoom.addEventListener('click', async () => {
    const code = WOF.room;
    const ok = await modalConfirm(`Delete room "${code}"? Everyone in it will be disconnected and the room will be gone.`,
      { title: 'Delete room', okText: 'Delete', danger: true });
    if (!ok) return;
    socket.emit('host:deleteRoom', null, (res) => {
      if (!res || res.ok === false) {
        modalAlert((res && res.error === 'cannot_delete_default_room')
          ? 'The default room cannot be deleted.'
          : `Could not delete: ${(res && res.error) || 'unknown error'}`,
          { title: 'Delete failed' });
        return;
      }
      try { localStorage.removeItem('wof:pass:' + code); } catch (_) {}
      try { if (localStorage.getItem('wof:lastRoom') === code) localStorage.removeItem('wof:lastRoom'); } catch (_) {}
      // replace() so the dead room URL isn't sitting in Forward history.
      window.location.replace('/');
    });
  });
  $setPassphrase.addEventListener('click', () => {
    const val = $roomPassphrase.value.trim();
    if (!val) {
      $passLockStatus.textContent = 'Passphrase cannot be empty.';
      $passLockStatus.classList.add('error');
      return;
    }
    socket.emit('host:setPassphrase', { passphrase: val }, (res) => {
      if (!res || res.ok === false) {
        $passLockStatus.textContent = (res && res.error) || 'Failed to save';
        $passLockStatus.classList.add('error');
        return;
      }
      $passLockStatus.classList.remove('error');
      $passLockStatus.textContent = 'Updated.';
      // Keep this host's local copy up to date so navigating away and back
      // (board, designer, etc.) doesn't lock us out of our own room.
      try { localStorage.setItem('wof:pass:' + WOF.room, val); } catch (_) {}
      $roomPassphrase.value = '';
    });
  });
  $setSelect.addEventListener('change', () => {
    const setId = $setSelect.value;
    if (!setId) return;
    socket.emit('designer:loadSet', { setId }, () => refreshSets());
  });

  let lastActiveSetId = null;
  function refreshSets() {
    socket.emit('designer:listSets', null, (res) => {
      if (!res || !Array.isArray(res.sets)) return;
      $setSelect.innerHTML = '';
      for (const s of res.sets) {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = `${s.name} (${s.count})`;
        if (s.id === res.activeSetId) o.selected = true;
        $setSelect.appendChild(o);
      }
      lastActiveSetId = res.activeSetId;
    });
  }
  $loadPuzzle.addEventListener('click', () => {
    const id = $puzzleSelect.value;
    if (!id) return;
    socket.emit('host:loadPuzzle', { puzzleId: id });
  });
  $startLightning.addEventListener('click', () => {
    const id = $puzzleSelect.value;
    const slotStr = $lightningSlot.value;
    const payload = {};
    if (id) payload.puzzleId = id;
    if (slotStr !== '') payload.slot = parseInt(slotStr, 10);
    else {
      const s = WOF.state;
      if (s && s.activeSlot != null) payload.slot = s.activeSlot;
      else payload.slot = 0;
    }
    socket.emit('host:startLightning', payload);
  });
  $prevTurn.addEventListener('click', () => {
    const s = WOF.state;
    if (!s) return;
    const n = s.numPlayers;
    const cur = s.activeSlot == null ? 0 : s.activeSlot;
    socket.emit('host:setActive', { slot: (cur - 1 + n) % n });
  });
  $nextTurn.addEventListener('click', () => socket.emit('host:nextTurn'));
  $judgeCorrect.addEventListener('click', () => socket.emit('host:judge', { outcome: 'correct' }));
  $judgeWrong.addEventListener('click', () => socket.emit('host:judge', { outcome: 'wrong' }));
  $revealLightning.addEventListener('click', () => socket.emit('host:revealLightning'));
  $judgeLightningCorrect.addEventListener('click', () => socket.emit('host:judgeLightning', { outcome: 'correct' }));
  $judgeLightningWrong.addEventListener('click', () => socket.emit('host:judgeLightning', { outcome: 'wrong' }));
  $endLightning.addEventListener('click', () => socket.emit('host:endLightning'));

  // 10 s undo button. Visible only while the server advertises undoAvailable;
  // a tick interval refreshes the visible countdown from undoExpiresAt.
  const $undoJudgment = document.getElementById('undoJudgment');
  const $undoSecs = document.getElementById('undoSecs');
  if ($undoJudgment) $undoJudgment.addEventListener('click', () =>
    socket.emit('host:undoJudgment'));
  setInterval(() => {
    if (!$undoJudgment) return;
    const s = window.WOF && WOF.state;
    if (!s || !s.undoAvailable || !s.undoExpiresAt) {
      $undoJudgment.hidden = true;
      return;
    }
    const left = Math.max(0, Math.ceil((s.undoExpiresAt - Date.now()) / 1000));
    if (left <= 0) {
      $undoJudgment.hidden = true;
      return;
    }
    $undoJudgment.hidden = false;
    if ($undoSecs) $undoSecs.textContent = left;
  }, 200);

  const $startSpeedRound = document.getElementById('startSpeedRound');
  const $speedInfo = document.getElementById('speedInfo');
  const $tossupPuzzle = document.getElementById('tossupPuzzle');
  const $startTossup = document.getElementById('startTossup');
  const $endTossup = document.getElementById('endTossup');
  const $bonusPuzzle = document.getElementById('bonusPuzzle');
  const $startBonusRound = document.getElementById('startBonusRound');
  const $endBonusRound = document.getElementById('endBonusRound');
  const $bonusStatus = document.getElementById('bonusStatus');

  $startSpeedRound.addEventListener('click', () => {
    socket.emit('host:startSpeedRound', null, (res) => {
      if (res && res.ok === false) modalAlert('Cannot start speed round: ' + res.error, { title: 'Speed round' });
    });
  });
  $startTossup.addEventListener('click', () => {
    const puzzleId = $tossupPuzzle.value;
    if (!puzzleId) { modalAlert('Pick a puzzle for the toss-up.', { title: 'Toss-up' }); return; }
    socket.emit('host:startTossup', { puzzleId }, (res) => {
      if (res && res.ok === false) modalAlert('Cannot start toss-up: ' + res.error, { title: 'Toss-up' });
    });
  });
  $endTossup.addEventListener('click', () => socket.emit('host:endTossup'));
  $startBonusRound.addEventListener('click', () => {
    const puzzleId = $bonusPuzzle.value;
    if (!puzzleId) { modalAlert('Pick a bonus puzzle.', { title: 'Bonus round' }); return; }
    socket.emit('host:startBonusRound', { puzzleId }, (res) => {
      if (res && res.ok === false) modalAlert('Cannot start bonus round: ' + res.error, { title: 'Bonus round' });
    });
  });
  $endBonusRound.addEventListener('click', () => socket.emit('host:endBonusRound'));

  function fillPuzzleSelect(state) {
    for (const sel of [$puzzleSelect, $tossupPuzzle, $bonusPuzzle]) {
      const prev = sel.value;
      sel.innerHTML = '';
      for (const p of state.puzzles) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = `[${p.category}] ${p.text}`;
        sel.appendChild(o);
      }
      if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    }
  }

  function fillSlotSelect(state) {
    $lightningSlot.innerHTML = '<option value="">(active player)</option>';
    for (let i = 0; i < state.numPlayers; i++) {
      const o = document.createElement('option');
      o.value = i;
      o.textContent = `P${i + 1} ${state.players[i].name || ''}`.trim();
      $lightningSlot.appendChild(o);
    }
  }

  function latencyBadge(ms) {
    if (ms == null) return '<span class="roster-latency" title="No latency sample yet">· ms</span>';
    const cls = ms >= 150 ? ' bad' : (ms >= 60 ? ' warn' : '');
    return `<span class="roster-latency${cls}" title="Measured one-way latency">${ms} ms</span>`;
  }

  function renderPlayersMini(state) {
    $playersMini.innerHTML = '';
    for (let i = 0; i < state.numPlayers; i++) {
      const p = state.players[i];
      const el = document.createElement('div');
      el.className = 'p' + (state.activeSlot === i ? ' active' : '') + (p.ready ? ' ready' : '');
      el.innerHTML =
        `<div class="label">Slot ${i + 1}</div>` +
        `<div>${escapeHtml(p.name || '(no name)')} ${latencyBadge(p.latencyMs)}</div>` +
        `<div class="label">${p.joined ? (p.ready ? 'ready' : 'joined') : 'waiting'}</div>`;
      el.addEventListener('click', () => socket.emit('host:setActive', { slot: i }));
      $playersMini.appendChild(el);
    }
  }

  function renderScoreGrid(state) {
    $scoreGrid.innerHTML = '';
    for (let i = 0; i < state.numPlayers; i++) {
      const p = state.players[i];
      const el = document.createElement('div');
      el.className = 'p' + (state.activeSlot === i ? ' active' : '');
      el.innerHTML =
        `<div class="name">${escapeHtml(p.name || `Player ${i + 1}`)}</div>` +
        `<div>Round: $${fmt(p.roundScore)}</div>` +
        `<div class="adjust" data-slot="${i}" data-field="round">` +
        `  <button data-delta="-100">-100</button>` +
        `  <button data-delta="100">+100</button>` +
        `  <button data-delta="-500">-500</button>` +
        `  <button data-delta="500">+500</button>` +
        `</div>` +
        `<div>Total: $${fmt(p.totalScore)}</div>` +
        `<div class="adjust" data-slot="${i}" data-field="total">` +
        `  <button data-delta="-500">-500</button>` +
        `  <button data-delta="500">+500</button>` +
        `  <button data-delta="-1000">-1000</button>` +
        `  <button data-delta="1000">+1000</button>` +
        `</div>`;
      el.querySelectorAll('.adjust').forEach((row) => {
        row.addEventListener('click', (e) => {
          const btn = e.target.closest('button');
          if (!btn) return;
          socket.emit('host:adjust', {
            slot: parseInt(row.dataset.slot, 10),
            field: row.dataset.field,
            delta: parseInt(btn.dataset.delta, 10),
          });
        });
      });
      $scoreGrid.appendChild(el);
    }
  }

  function onState(state) {
    renderLanMode(state.lanPeerMode || 'prefer');
    if (parseInt($numPlayers.value, 10) !== state.numPlayers) $numPlayers.value = state.numPlayers;
    if (parseInt($numRounds.value, 10) !== state.totalRounds) $numRounds.value = state.totalRounds;
    $curRoundNum.textContent = state.round ? state.round.roundNum : 1;
    $curTotalRounds.textContent = state.totalRounds || 3;
    // Every room is always locked now — status line just indicates current state.
    if (!$passLockStatus.classList.contains('error')) $passLockStatus.textContent = 'Locked.';
    fillPuzzleSelect(state);
    fillSlotSelect(state);
    // If the puzzle list changed (set switch, add or delete), refresh the set
    // dropdown so its counts and active marker stay in sync.
    refreshSets();
    renderPlayersMini(state);
    renderScoreGrid(state);

    $curCategory.textContent = state.current ? state.current.category : '—';
    $curRound.textContent = state.phase === 'lightning' ? 'LIGHTNING' : state.round.type;
    $curPhase.textContent = state.phase;

    const pl = state.activeSlot != null ? state.players[state.activeSlot] : null;
    $activeName.textContent = pl ? pl.name || `Player ${state.activeSlot + 1}` : '—';

    $spunValue.textContent =
      state.spunValue == null ? '—' :
      typeof state.spunValue === 'number' ? '$' + fmt(state.spunValue) :
      state.spunValue;
    $guessed.textContent = state.guessedLetters.join(' ') || '—';

    if (state.pendingSolve) {
      const who = state.players[state.pendingSolve.slot];
      const text = state.pendingSolve.text;
      const nameStr = `<strong>${escapeHtml((who && who.name) || 'Player')}</strong>`;
      $pendingSolve.innerHTML = text
        ? `${nameStr} says: <em>"${escapeHtml(text)}"</em>`
        : `${nameStr} is solving — listen for the answer, then judge.`;
      $pendingSolve.classList.add('has');
      $judgeCorrect.disabled = false;
      $judgeWrong.disabled = false;
    } else {
      $pendingSolve.textContent = 'No pending solve.';
      $pendingSolve.classList.remove('has');
      $judgeCorrect.disabled = true;
      $judgeWrong.disabled = true;
    }

    if (state.lastGuess) {
      const lg = state.lastGuess;
      $lastGuessLine.textContent =
        `Last guess: ${lg.letter} — ${lg.outcome === 'correct' ? lg.count + ' matches' : 'no match'}`;
    } else {
      $lastGuessLine.textContent = '—';
    }

    // lightning controls
    const b = state.bonus;
    const inLightning = state.phase === 'lightning' && !!b;
    if (!inLightning) {
      $lightningInfo.textContent = 'Not active.';
      $revealLightning.disabled = true;
      $judgeLightningCorrect.disabled = true;
      $judgeLightningWrong.disabled = true;
    } else {
      const cons = b.picks.filter((l) => !'AEIOU'.includes(l));
      const vows = b.picks.filter((l) => 'AEIOU'.includes(l));
      $lightningInfo.innerHTML =
        `Player picks: ${b.picks.length}/4 (${cons.length} cons + ${vows.length} vowel). ` +
        (b.picksRevealed ? '<strong>Timer running.</strong>' : 'Waiting for picks…');
      $revealLightning.disabled = b.picksRevealed || b.picks.length < 4;
      $judgeLightningCorrect.disabled = !b.picksRevealed || !!b.solved;
      $judgeLightningWrong.disabled = !b.picksRevealed || !!b.solved;
    }

    // special-round controls
    const inSpeed = state.phase === 'speed';
    const inTossup = state.phase === 'tossup';
    const inBonus = state.phase === 'bonus';
    const gameOver = state.phase === 'over' && !!state.winner;
    $startSpeedRound.disabled = inSpeed || inTossup || inBonus || !state.current || state.phase === 'lobby' || state.phase === 'over';
    $speedInfo.textContent = inSpeed && state.speed
      ? `Speed round live — $${fmt(state.speed.value)} per letter.`
      : (state.current ? '' : 'Load a puzzle first.');
    $startTossup.disabled = inSpeed || inTossup || inBonus || state.phase === 'over';
    $endTossup.hidden = !inTossup;
    $startBonusRound.disabled = !gameOver;
    $endBonusRound.hidden = !inBonus;
    if (inBonus && state.bonusRound) {
      $bonusStatus.textContent = state.bonusRound.outcome
        ? (state.bonusRound.outcome === 'win' ? 'Bonus round WON!' : 'Bonus round lost — good try.')
        : 'Bonus round live — 10s countdown.';
    } else if (inTossup && state.tossup) {
      $bonusStatus.textContent =
        state.tossup.winner != null
          ? `Toss-up solved by ${(state.players[state.tossup.winner] && state.players[state.tossup.winner].name) || 'a player'}.`
          : `Toss-up live — ${state.tossup.revealedCount}/${state.tossup.totalPositions} cells revealed.`;
    } else {
      $bonusStatus.textContent = gameOver ? 'Game over — bonus round available.' : '';
    }

    // Game-over card: three big host-only room actions at the top of the
    // page so you don't have to hunt for End/Reset/Delete in the Setup card.
    const $gameOver = document.getElementById('gameOverCard');
    if ($gameOver) {
      $gameOver.hidden = !gameOver;
      if (gameOver) {
        const w = state.winner || {};
        document.getElementById('gameOverWinnerName').textContent = w.name || '—';
        document.getElementById('gameOverWinnerScore').textContent = fmt(w.totalScore);
      }
    }
  }

  // Wire the game-over card buttons once; the visibility toggle above decides
  // when they render.
  const $endPlayAgain = document.getElementById('endPlayAgain');
  const $endDeleteRoom = document.getElementById('endDeleteRoom');
  const $endExit = document.getElementById('endExit');
  if ($endPlayAgain) $endPlayAgain.addEventListener('click', async () => {
    const ok = await modalConfirm('Reset the game to start another? Scores will be cleared.',
      { title: 'Play again', okText: 'Reset' });
    if (ok) socket.emit('host:resetGame');
  });
  if ($endDeleteRoom) $endDeleteRoom.addEventListener('click', () => {
    // Reuse the existing delete-room flow from the Setup card.
    $deleteRoom.click();
  });
  if ($endExit) $endExit.addEventListener('click', () => window.location.replace('/'));

  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }
})();
