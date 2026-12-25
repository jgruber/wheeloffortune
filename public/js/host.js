(function () {
  document.getElementById('roomCode').textContent = WOF.room;
  document.getElementById('boardLink').href = '/board.html?room=' + encodeURIComponent(WOF.room);
  const socket = WOF.connect('host', null, onState);

  const $numPlayers = document.getElementById('numPlayers');
  const $puzzleSet = document.getElementById('puzzleSet');
  const $regularRounds = document.getElementById('regularRounds');
  const $startGame = document.getElementById('startGame');
  const $setupCard = document.getElementById('setupCard');
  const $roundCard = document.getElementById('roundCard');
  const $roundHeading = document.getElementById('roundHeading');
  const $solvedCard = document.getElementById('solvedCard');
  const $solvedWho = document.getElementById('solvedWho');
  const $solvedAnswer = document.getElementById('solvedAnswer');
  const $solvedScores = document.getElementById('solvedScores');
  const $nextPuzzle = document.getElementById('nextPuzzle');
  const $solveCard = document.getElementById('solveCard');
  const $lightningCard = document.getElementById('lightningCard');
  const $bonusCard = document.getElementById('bonusCard');
  const $resetGame = document.getElementById('resetGame');
  const $endGame = document.getElementById('endGame');
  const $deleteRoom = document.getElementById('deleteRoom');
  if (WOF.room === 'WHEEL') $deleteRoom.hidden = true;
  const $roomPassphrase = document.getElementById('roomPassphrase');
  const $setPassphrase = document.getElementById('setPassphrase');
  const $passLockStatus = document.getElementById('passLockStatus');
  const $playersMini = document.getElementById('playersMini');
  const $curCategory = document.getElementById('curCategory');
  const $curAnswer = document.getElementById('curAnswer');
  const $activeName = document.getElementById('activeName');
  const $prevTurn = document.getElementById('prevTurn');
  const $nextTurn = document.getElementById('nextTurn');
  const $spunValue = document.getElementById('spunValue');
  const $guessed = document.getElementById('guessed');
  const $pendingSolve = document.getElementById('pendingSolve');
  const $judgeCorrect = document.getElementById('judgeCorrect');
  const $judgeWrong = document.getElementById('judgeWrong');
  const $grantSolve = document.getElementById('grantSolve');
  const $lastGuessLine = document.getElementById('lastGuessLine');
  const $lightningInfo = document.getElementById('lightningInfo');
  const $revealLightning = document.getElementById('revealLightning');
  const $judgeLightningCorrect = document.getElementById('judgeLightningCorrect');
  const $judgeLightningWrong = document.getElementById('judgeLightningWrong');
  const $endLightning = document.getElementById('endLightning');
  const $bonusInfo = document.getElementById('bonusInfo');
  const $revealBonus = document.getElementById('revealBonus');
  const $judgeBonusCorrect = document.getElementById('judgeBonusCorrect');
  const $judgeBonusWrong = document.getElementById('judgeBonusWrong');
  const $endBonusRound = document.getElementById('endBonusRound');
  const $startBonusRoundTop = document.getElementById('startBonusRoundTop');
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
  try {
    const saved = localStorage.getItem(LAN_MODE_KEY);
    if (saved) socket.emit('host:setLanPeerMode', { mode: saved });
  } catch (_) {}

  $numPlayers.addEventListener('change', () => {
    socket.emit('host:setPlayers', { numPlayers: parseInt($numPlayers.value, 10) });
  });
  $puzzleSet.addEventListener('change', () => {
    socket.emit('host:setStartSet', { setId: $puzzleSet.value || null });
  });
  $regularRounds.addEventListener('change', () => {
    socket.emit('host:setRegularRounds', { regularRounds: parseInt($regularRounds.value, 10) });
  });

  // The one-click start: picks puzzles from the chosen set, builds the scripted
  // sequence, kicks off round 1 automatically. No more per-puzzle selection.
  $startGame.addEventListener('click', () => {
    socket.emit('host:startGame', {
      setId: $puzzleSet.value || null,
      regularRounds: parseInt($regularRounds.value, 10),
    }, (res) => {
      if (res && res.ok === false) {
        modalAlert('Could not start game: ' + (res.error || 'unknown error'), { title: 'Start game' });
      }
    });
  });

  // Populate the puzzle-set dropdown from state.sets. Preserves the host's
  // in-progress selection across state pushes.
  function renderPuzzleSets(state) {
    const sets = Array.isArray(state.sets) ? state.sets : [];
    const desired = $puzzleSet.value || state.startSetId || null;
    const want = sets.some((s) => s.id === desired) ? desired : null;
    // Only rebuild if the option list actually changed.
    const current = Array.from($puzzleSet.options).map((o) => o.value + '|' + o.textContent).join('\n');
    const next = sets.map((s) => `${s.id}|${s.name} (${s.count})`).join('\n');
    if (current !== next) {
      $puzzleSet.innerHTML = '';
      sets.forEach((s) => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = `${s.name} (${s.count})`;
        $puzzleSet.appendChild(opt);
      });
    }
    if (want && $puzzleSet.value !== want) $puzzleSet.value = want;
  }

  $resetGame.addEventListener('click', async () => {
    const ok = await modalConfirm("Reset entire game (clears puzzle, scores, players' ready state)?",
      { title: 'Reset room', okText: 'Reset', danger: true });
    if (ok) socket.emit('host:resetGame');
  });
  $endGame.addEventListener('click', async () => {
    const ok = await modalConfirm('End the game now? The room will clear back to the lobby and players will have to re-enter their names.',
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
      try { localStorage.setItem('wof:pass:' + WOF.room, val); } catch (_) {}
      $roomPassphrase.value = '';
    });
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
  $grantSolve.addEventListener('click', () => socket.emit('host:grantSolve'));
  $nextPuzzle.addEventListener('click', () => socket.emit('host:nextPuzzle'));
  $revealLightning.addEventListener('click', () => socket.emit('host:revealLightning'));
  $judgeLightningCorrect.addEventListener('click', () => socket.emit('host:judgeLightning', { outcome: 'correct' }));
  $judgeLightningWrong.addEventListener('click', () => socket.emit('host:judgeLightning', { outcome: 'wrong' }));
  $endLightning.addEventListener('click', () => socket.emit('host:endLightning'));
  $revealBonus.addEventListener('click', () => socket.emit('host:revealBonus'));
  $judgeBonusCorrect.addEventListener('click', () => socket.emit('host:judgeBonus', { outcome: 'correct' }));
  $judgeBonusWrong.addEventListener('click', () => socket.emit('host:judgeBonus', { outcome: 'wrong' }));
  $endBonusRound.addEventListener('click', () => socket.emit('host:endBonusRound'));

  function startBonus() {
    socket.emit('host:startBonusRound', {}, (res) => {
      if (res && res.ok === false) {
        modalAlert('Cannot start bonus round: ' + res.error, { title: 'Bonus round' });
      }
    });
  }
  if ($startBonusRoundTop) $startBonusRoundTop.addEventListener('click', startBonus);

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

  // host:extra carries the full puzzle answer (so the host sees what the
  // players don't) plus the raw spin value. Server emits it alongside every
  // state update to any socket joined as role='host'.
  let hostExtra = { answer: null, spunValueRaw: null };
  socket.on('host:extra', (payload) => {
    hostExtra = payload || { answer: null, spunValueRaw: null };
    if (WOF.state) applyExtra(WOF.state);
  });

  function applyExtra(state) {
    if (state.current) {
      $curAnswer.textContent = hostExtra.answer || '—';
    } else {
      $curAnswer.textContent = '—';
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
    renderPuzzleSets(state);
    if (state.regularRounds && parseInt($regularRounds.value, 10) !== state.regularRounds) {
      $regularRounds.value = state.regularRounds;
    }
    if (!$passLockStatus.classList.contains('error')) $passLockStatus.textContent = 'Locked.';
    renderPlayersMini(state);
    renderScoreGrid(state);

    // Visibility: setup card only in lobby; round/solve/lightning/bonus cards
    // only when their phase is active. When a correct solve is pending the
    // host's "Next Puzzle" click, swap every other round card for solvedCard.
    const inLobby = state.phase === 'lobby';
    const over = state.phase === 'over' && !!state.winner;
    const paused = !!state.solvedPause;
    $setupCard.hidden = !inLobby;
    $solvedCard.hidden = !paused;
    $roundCard.hidden = inLobby || over || paused;
    $solveCard.hidden = state.phase !== 'playing' || paused;
    $lightningCard.hidden = state.phase !== 'lightning' || paused;
    $bonusCard.hidden = state.phase !== 'bonus' || paused;

    if (paused) {
      const sp = state.solvedPause;
      $solvedWho.textContent = sp.solverName || 'Player';
      $solvedAnswer.textContent = sp.answer || '—';
      $nextPuzzle.textContent = sp.nextLabel || 'Next Puzzle';
      // Totals strip: every player with their current bank.
      $solvedScores.innerHTML = '';
      state.players.slice(0, state.numPlayers).forEach((pl, i) => {
        const chip = document.createElement('div');
        chip.className = 'solved-score' + (i === sp.solverSlot ? ' winner' : '');
        chip.innerHTML = `<div class="n">${escapeHtml(pl.name || 'Player ' + (i + 1))}</div>` +
                        `<div class="v">$${fmt(pl.totalScore || 0)}</div>`;
        $solvedScores.appendChild(chip);
      });
    }
    $startGame.disabled = state.players.slice(0, state.numPlayers).every((p) => !p.joined);

    // Round heading: "Round 2 of 5 · Regular" / "Speed" / "Lightning" / "Bonus"
    if (state.current || state.phase !== 'lobby') {
      let label = 'Round —';
      if (state.phase === 'bonus') label = 'Bonus round';
      else if (state.plannedRounds && state.plannedRounds.length) {
        const type = (state.round && state.round.type) || 'regular';
        label = `Round ${state.round.roundNum} of ${state.plannedRounds.length} · ${type.charAt(0).toUpperCase() + type.slice(1)}`;
      } else {
        label = `Round ${state.round.roundNum} · ${state.round.type}`;
      }
      $roundHeading.textContent = label;
    }

    $curCategory.textContent = state.current ? state.current.category : '—';
    applyExtra(state);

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
      $pendingSolve.textContent = state.phase === 'playing' && state.activeSlot != null
        ? 'No pending solve. Use "Grant" if the active player says the answer.'
        : 'No pending solve.';
      $pendingSolve.classList.remove('has');
      $judgeCorrect.disabled = true;
      $judgeWrong.disabled = true;
    }
    $grantSolve.disabled = state.phase !== 'playing' || state.activeSlot == null;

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
      const leader = state.players[state.activeSlot];
      $lightningInfo.innerHTML =
        `Leader: <strong>${escapeHtml((leader && leader.name) || `P${(state.activeSlot||0)+1}`)}</strong> · ` +
        `Picks: ${b.picks.length}/4 (${cons.length}c + ${vows.length}v). ` +
        (b.picksRevealed ? '<strong>Timer running.</strong>' : 'Waiting for picks…');
      $revealLightning.disabled = b.picksRevealed || b.picks.length < 4;
      $judgeLightningCorrect.disabled = !b.picksRevealed || !!b.solved;
      $judgeLightningWrong.disabled = !b.picksRevealed || !!b.solved;
    }

    // bonus controls
    const inBonus = state.phase === 'bonus' && !!b;
    if (!inBonus) {
      $bonusInfo.textContent = 'Not active.';
      $revealBonus.disabled = true;
      $judgeBonusCorrect.disabled = true;
      $judgeBonusWrong.disabled = true;
    } else {
      const cons = b.picks.filter((l) => !'AEIOU'.includes(l));
      const vows = b.picks.filter((l) => 'AEIOU'.includes(l));
      const winner = state.winner || {};
      const outcome = state.bonusRound && state.bonusRound.outcome;
      $bonusInfo.innerHTML =
        `Winner: <strong>${escapeHtml(winner.name || 'Winner')}</strong> · ` +
        `Picks: ${b.picks.length}/4 (${cons.length}c + ${vows.length}v). ` +
        (outcome ? `<strong>${outcome === 'win' ? 'SOLVED' : 'DONE'}</strong>` :
         b.picksRevealed ? '<strong>Timer running — 30s.</strong>' : 'Waiting for picks…') +
        (b.solveAttempt ? ` · attempt: "${escapeHtml(b.solveAttempt)}"` : '');
      $revealBonus.disabled = b.picksRevealed || b.picks.length < 4;
      $judgeBonusCorrect.disabled = !b.picksRevealed || !!outcome;
      $judgeBonusWrong.disabled = !b.picksRevealed || !!outcome;
    }

    const $gameOver = document.getElementById('gameOverCard');
    if ($gameOver) {
      $gameOver.hidden = !over;
      if (over) {
        const w = state.winner || {};
        document.getElementById('gameOverWinnerName').textContent = w.name || '—';
        document.getElementById('gameOverWinnerScore').textContent = fmt(w.totalScore);
      }
    }
  }

  const $endPlayAgain = document.getElementById('endPlayAgain');
  const $endDeleteRoom = document.getElementById('endDeleteRoom');
  const $endExit = document.getElementById('endExit');
  if ($endPlayAgain) $endPlayAgain.addEventListener('click', async () => {
    const ok = await modalConfirm('Reset the game to start another? Scores will be cleared.',
      { title: 'Play again', okText: 'Reset' });
    if (ok) socket.emit('host:resetGame');
  });
  if ($endDeleteRoom) $endDeleteRoom.addEventListener('click', () => {
    $deleteRoom.click();
  });
  if ($endExit) $endExit.addEventListener('click', () => window.location.replace('/'));

  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }
})();
