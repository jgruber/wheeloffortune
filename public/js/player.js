(function () {
  const $roomCode = document.getElementById('roomCode');
  const $brand = document.getElementById('brand');
  const $slotLabel = document.getElementById('slotLabel');
  const $nameEntry = document.getElementById('nameEntry');
  const $slotPicker = document.getElementById('slotPicker');
  const $slotButtons = document.getElementById('slotButtons');
  const $pickSlotBtn = document.getElementById('pickSlotBtn');
  const $nameInput = document.getElementById('nameInput');
  const $readyBtn = document.getElementById('readyBtn');
  const $readyStatus = document.getElementById('readyStatus');
  const $playPanel = document.getElementById('playPanel');
  const $phaseLabel = document.getElementById('phaseLabel');
  const $myRound = document.getElementById('myRound');
  const $myTotal = document.getElementById('myTotal');
  const $activeBanner = document.getElementById('activeBanner');
  const $spinBtn = document.getElementById('spinBtn');
  const $spunDisplay = document.getElementById('spunDisplay');
  const $letters = document.getElementById('letters');
  const $solveInput = document.getElementById('solveInput');
  const $solveBtn = document.getElementById('solveBtn');
  const $lightningCtrl = document.getElementById('lightningCtrl');
  const $picksDisplay = document.getElementById('picksDisplay');
  const $clearPickBtn = document.getElementById('clearPickBtn');
  const $miniBoardWrap = document.getElementById('miniBoardWrap');
  const $miniCategory = document.getElementById('miniCategory');
  const $miniBoard = document.getElementById('miniBoard');

  $roomCode.textContent = WOF.room;

  const VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);
  const ALL_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

  // slot comes from URL (?slot=N); remember our own ready state locally
  let slot = parseInt(WOF.qs('slot', ''), 10);
  if (isNaN(slot) || slot < 0) slot = null;
  let isReady = false;

  const socket = WOF.connect('player', slot != null ? { slot } : {}, onState);

  // LAN-peer transport, used ONLY by the toss-up round today. Phones try a
  // direct WebRTC data channel to the board; the board stamps arrival and
  // forwards to the server. Everything else (spin, letter picks, regular
  // solve, lightning, speed, bonus) still goes straight over Socket.IO.
  // The three-mode policy (off | prefer | require) comes from state.
  const peer = (typeof LanPeer === 'object' && LanPeer.player) ? LanPeer.player(socket, {
    mode: 'prefer',
    timeoutMs: 2500,
    fallbackEmit: (msg) => {
      if (!msg) return;
      if (msg.type === 'tossupSolve') {
        socket.emit('player:tossupSolve', { slot: msg.slot, text: msg.text });
      }
    },
    onTransportChange: (t) => {
      socket.emit('player:setTransport', { transport: t });
    },
  }) : null;

  // ---- Latency chip (next to the name entry / play panel) ----
  function paintLatency(ms, transport) {
    const chip = document.getElementById('latencyChip');
    const val = document.getElementById('latencyValue');
    if (!chip || !val) return;
    if (ms == null) {
      chip.className = 'latency-chip unknown';
      val.textContent = '…';
      return;
    }
    const cls = ms >= 150 ? 'bad' : (ms >= 60 ? 'warn' : '');
    chip.className = 'latency-chip' + (cls ? ' ' + cls : '');
    val.textContent = ms + ' ms · ' + (transport === 'rtc' ? 'LAN' : 'WAN');
  }
  if (peer) {
    peer.on('latency', (ms, meta) => {
      paintLatency(ms, meta && meta.transport);
      socket.emit('player:latency', { oneWayMs: ms });
    });
  }

  // Keep lan-peer in step with the host-selected mode as state updates land.
  function syncLanPeerMode(state) {
    if (!peer || !state || !state.lanPeerMode) return;
    if (peer.mode !== state.lanPeerMode) peer.setMode(state.lanPeerMode);
  }

  function showSlotPicker(numPlayers) {
    $nameEntry.hidden = true;
    $slotPicker.hidden = false;
    $slotButtons.innerHTML = '';
    for (let i = 0; i < numPlayers; i++) {
      const b = document.createElement('button');
      b.textContent = `Player ${i + 1}`;
      b.className = 'primary';
      b.addEventListener('click', () => {
        slot = i;
        const u = new URL(window.location.href);
        u.searchParams.set('slot', String(i));
        history.replaceState(null, '', u.toString());
        $slotPicker.hidden = true;
        $nameEntry.hidden = false;
        $slotLabel.textContent = `Player ${slot + 1}`;
        $brand.textContent = `Player ${slot + 1}`;
      });
      $slotButtons.appendChild(b);
    }
  }

  $readyBtn.addEventListener('click', () => {
    if (slot == null) return;
    const name = $nameInput.value.trim() || `Player ${slot + 1}`;
    isReady = true;
    socket.emit('player:setName', { slot, name, ready: true });
  });

  // Pencil icon in the topbar: change your name without losing your seat.
  // Available whenever we're past the name-entry card; keeps ready state so
  // play continues seamlessly.
  const $editNameBtn = document.getElementById('editNameBtn');
  $editNameBtn.addEventListener('click', async () => {
    if (slot == null) return;
    const current = (WOF.state && WOF.state.players && WOF.state.players[slot] && WOF.state.players[slot].name) || '';
    const next = await window.modalPrompt('Change your name', {
      defaultValue: current,
      okText: 'Save',
      placeholder: `Player ${slot + 1}`,
      allowEmpty: true,
    });
    if (next == null) return; // cancelled
    const trimmed = String(next).trim() || `Player ${slot + 1}`;
    socket.emit('player:setName', { slot, name: trimmed, ready: true });
  });
  $pickSlotBtn.addEventListener('click', () => {
    isReady = false;
    showSlotPicker((WOF.state && WOF.state.numPlayers) || 3);
  });
  $spinBtn.addEventListener('click', () => socket.emit('player:spin', { slot }));
  $solveBtn.addEventListener('click', () => {
    const t = $solveInput.value.trim();
    const state = WOF.state || {};
    const phase = state.phase;
    if (phase === 'lightning')      socket.emit('player:lightningSolve', { slot, text: t });
    else if (phase === 'speed')     socket.emit('player:speedSolve',     { slot, text: t });
    else if (phase === 'tossup') {
      // Belt-and-braces: 'require' mode is enforced on the server too, but
      // blocking here keeps a WAN phone from even trying — otherwise the
      // player sees nothing happen when they tap Solve and gets confused.
      const mode = state.lanPeerMode || 'prefer';
      const transport = peer ? peer.transport : 'ws';
      if (mode === 'require' && transport !== 'rtc') {
        // Silent swallow is confusing; tell the player why.
        toast('LAN required — connect to the room Wi-Fi to solve.');
        $solveInput.value = '';
        return;
      }
      if (peer) peer.send({ type: 'tossupSolve', slot, text: t });
      else socket.emit('player:tossupSolve', { slot, text: t });
    }
    else if (phase === 'bonus')     socket.emit('player:bonusSolve',     { slot, text: t });
    else                             socket.emit('player:solve',          { slot, text: t });
    // Clear the input so a stale wrong solve doesn't resubmit on the next tap.
    $solveInput.value = '';
  });
  $clearPickBtn.addEventListener('click', () => {
    const state = WOF.state;
    const b = state && state.bonus;
    if (!b || !b.picks.length) return;
    const last = b.picks[b.picks.length - 1];
    if (state.phase === 'bonus') {
      socket.emit('player:bonusRemovePick', { slot, letter: last });
    } else {
      socket.emit('player:lightningRemovePick', { slot, letter: last });
    }
  });

  function sendLetter(letter) {
    const s = WOF.state;
    if (!s) return;
    const L = letter.toUpperCase();
    // Already-picked feedback: instead of silently swallowing a tap on a
    // used letter, surface a toast so the player knows why nothing happens.
    const b = s.bonus;
    const used = s.guessedLetters.includes(L) || (b && b.picks.includes(L));
    if (used) { toast(`${L} already picked.`); return; }
    if (s.phase === 'lightning') { socket.emit('player:lightningPick', { slot, letter: L }); return; }
    if (s.phase === 'bonus')     {
      // Bonus-round picks: winner picks 3 extra consonants + 1 extra vowel
      // before the 30 s timer starts. Same shape as lightning.
      const b = s.bonus;
      if (!b || b.picksRevealed) { toast('Picks already revealed.'); return; }
      socket.emit('player:bonusPick', { slot, letter: L }); return;
    }
    if (s.phase === 'speed')     { socket.emit('player:speedGuess',    { slot, letter: L }); return; }
    // toss-up auto-reveals letters — players don't pick them.
    if (s.phase === 'tossup') { toast('No picks this round.'); return; }
    if (VOWELS.has(L)) socket.emit('player:buyVowel',   { slot, letter: L });
    else               socket.emit('player:guessLetter', { slot, letter: L });
  }

  // Minimal transient toast — appears bottom-center, fades after 2s. Shared
  // by the already-picked + round-rule hints below so we don't scatter
  // alert() calls across the file.
  let toastEl = null;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'player-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  function renderLetters(state) {
    $letters.innerHTML = '';
    const isActive = state.activeSlot === slot;
    const phase = state.phase;
    const paused = !!state.solvedPause;
    const canAct = !paused && isActive && (phase === 'playing' || phase === 'lightning' || phase === 'speed' || phase === 'bonus');
    const spun = state.spunValue;
    const inLightning = phase === 'lightning';
    const inBonusPicks = phase === 'bonus';
    const inSpeed = phase === 'speed';
    const b = state.bonus;
    const pickedCons = b ? b.picks.filter((l) => !VOWELS.has(l)).length : 0;
    const pickedVow  = b ? b.picks.filter((l) => VOWELS.has(l)).length  : 0;
    const myScore = state.players[slot] ? state.players[slot].roundScore : 0;
    const vowelCost = state.config.vowelCost;

    for (const L of ALL_LETTERS) {
      const used = state.guessedLetters.includes(L) || (b && b.picks.includes(L));
      const btn = document.createElement('button');
      btn.textContent = L;
      // Leave `used` letters CLICKABLE so sendLetter() can toast
       // "already picked"; disable only when the player genuinely can't act.
       btn.disabled = !canAct;
      if (VOWELS.has(L)) btn.classList.add('vowel');
      if (used) btn.classList.add('used');

      if (!used && canAct) {
        if (inLightning || inBonusPicks) {
          if (b && b.picksRevealed) btn.disabled = true;
          else if (VOWELS.has(L) ? pickedVow >= 1 : pickedCons >= 3) btn.disabled = true;
        } else if (inSpeed) {
          // Speed round: all unused letters are free picks — no spin, no vowel
          // cost. The locked round value applies to whatever hits.
        } else if (VOWELS.has(L)) {
          if (myScore < vowelCost) btn.disabled = true;
          btn.title = `Buy vowel: $${vowelCost}`;
        } else {
          if (typeof spun !== 'number') btn.disabled = true;
        }
      }
      btn.addEventListener('click', () => sendLetter(L));
      $letters.appendChild(btn);
    }
  }

  function renderMiniBoard(state) {
    $miniBoardWrap.hidden = !state.current;
    if (!state.current) return;
    $miniCategory.textContent = state.current.category;
    $miniBoard.innerHTML = '';
    const caps = state.config.rowCaps;
    const { cache, revealed } = state.current;
    for (let r = 0; r < 4; r++) {
      const cap = caps[r];
      const colOffset = (14 - cap) / 2;
      for (let c = 0; c < 14; c++) {
        const d = document.createElement('div');
        d.className = 'cell';
        if (c < colOffset || c >= 14 - colOffset) {
          // outside this row's cap — invisible so the row reads as 12 blocks.
          d.classList.add('edge');
        } else if (cache[r][c] == null) {
          d.classList.add('blank');
        } else if (/[A-Z]/.test(cache[r][c])) {
          if (revealed[r][c]) {
            d.classList.add('revealed');
            d.textContent = cache[r][c];
          } else {
            d.classList.add('unrevealed');
          }
        } else {
          d.classList.add('revealed');
          d.textContent = cache[r][c];
        }
        $miniBoard.appendChild(d);
      }
    }
  }

  function renderPicks(state) {
    const b = state.bonus;
    $picksDisplay.innerHTML = '';
    if (!b) return;
    const cons = b.picks.filter((l) => !VOWELS.has(l));
    const vow = b.picks.filter((l) => VOWELS.has(l));
    for (let i = 0; i < 3; i++) {
      const d = document.createElement('div');
      d.className = 'tile' + (cons[i] ? '' : ' empty');
      d.textContent = cons[i] || '?';
      $picksDisplay.appendChild(d);
    }
    const v = document.createElement('div');
    v.className = 'tile vowel' + (vow[0] ? '' : ' empty');
    v.textContent = vow[0] || '?';
    $picksDisplay.appendChild(v);
  }

  function onState(state) {
    syncLanPeerMode(state);
    if (slot == null || slot >= state.numPlayers) {
      showSlotPicker(state.numPlayers);
      $playPanel.hidden = true;
      $miniBoardWrap.hidden = true;
      return;
    }
    $slotLabel.textContent = `Player ${slot + 1}`;
    const me = state.players[slot];
    // Topbar shows your chosen name (or the slot label as fallback). Pencil
    // affordance only appears once you've got a name on the server so people
    // don't try to "edit" before readying in.
    $brand.textContent = (me && me.name) ? me.name : `Player ${slot + 1}`;
    $editNameBtn.hidden = !(me && me.name);

    // If the server reset this slot (post-game auto-reset or host:resetGame),
    // forget the client-side ready flag and blank the name input so the
    // player is prompted to re-enter their name for the next game.
    if (isReady && me && !me.ready && !me.joined) {
      isReady = false;
      $nameInput.value = '';
    }

    if (!isReady && !(me && me.ready)) {
      $nameEntry.hidden = false;
      $slotPicker.hidden = true;
      $pickSlotBtn.hidden = false;
      if (me && me.name && !$nameInput.value) $nameInput.value = me.name;
      $readyStatus.textContent =
        state.phase === 'lobby'
          ? `${state.players.slice(0, state.numPlayers).filter((p) => p.ready).length}/${state.numPlayers} players ready`
          : 'Game in progress — joining as a player.';
      $playPanel.hidden = true;
      $miniBoardWrap.hidden = true;
      return;
    }

    $nameEntry.hidden = true;
    $slotPicker.hidden = true;
    $playPanel.hidden = state.phase === 'lobby';
    $miniBoardWrap.hidden = state.phase === 'lobby';

    $phaseLabel.textContent = state.phase;
    $myRound.textContent = (me.roundScore || 0).toLocaleString('en-US');
    $myTotal.textContent = (me.totalScore || 0).toLocaleString('en-US');

    const isActive = state.activeSlot === slot;
    const phase = state.phase;
    const inLightning = phase === 'lightning';
    const inSpeed    = phase === 'speed';
    const inTossup   = phase === 'tossup';
    const inBonus    = phase === 'bonus';
    const t = state.tossup;
    const myTossupLockedOut = !!(t && t.lockedOut && t.lockedOut.includes(slot));

    const bonusPicksRevealed = !!(state.bonus && state.bonus.picksRevealed);
    const paused = !!state.solvedPause;
    $activeBanner.classList.toggle('active', !paused && (isActive || (inTossup && !myTossupLockedOut)));
    $activeBanner.classList.toggle('solved', paused);
    $activeBanner.textContent =
      paused ? `CORRECT! ${state.solvedPause.solverName || 'Player'} solved it.` :
      phase === 'lobby' ? 'Waiting for host…' :
      inTossup ? (myTossupLockedOut
                    ? "You're out of this toss-up."
                    : (t && t.winner != null ? 'Toss-up solved.' : 'TOSS-UP — first to solve!')) :
      inBonus ? (isActive
                    ? (bonusPicksRevealed ? 'BONUS ROUND — 30s to solve!' : 'BONUS ROUND — pick 3 consonants + 1 vowel!')
                    : `${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'The winner'} is playing the bonus round.`) :
      inSpeed ? (isActive ? `SPEED ROUND — $${(state.speed && state.speed.value) || 0} — your turn!`
                          : `Speed round — ${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'another player'}'s turn.`) :
      inLightning && !isActive ? `${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'A player'} is in the lightning round.` :
      isActive ? (inLightning ? 'Lightning round: pick your letters!' : 'YOUR TURN') :
      `${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'Another player'}'s turn.`;

    // Spin is disabled in every non-'playing' phase (user requirement) and
    // during the usual "already-spun / someone's solving / no puzzle" states.
    $spinBtn.disabled =
      paused ||
      phase !== 'playing' ||
      !isActive ||
      typeof state.spunValue === 'number' ||
      !!state.pendingSolve ||
      !state.current;

    // Don't reveal the spin value until the wheel has visibly landed — the
    // animation runs for ~4 s on the main board. The server still sends
    // spunValue right away; we gate the UI locally.
    const wheelStart = state.wheel ? state.wheel.startedAt : 0;
    const animating = wheelStart && Date.now() < wheelStart + 4000;
    $spunDisplay.textContent =
      inLightning || inTossup || inBonus ? '' :
      inSpeed ? '$' + ((state.speed && state.speed.value) || 0).toLocaleString('en-US') :
      animating ? 'spinning…' :
      state.spunValue == null ? '—' :
      typeof state.spunValue === 'number' ? '$' + state.spunValue.toLocaleString('en-US') :
      state.spunValue;
    // After the animation ends, repaint the spun display so the value appears
    // automatically — the server doesn't re-broadcast at the exact landing
    // instant for us, but 'playing' turn-timer updates come through soon
    // after; we also schedule a one-shot timeout as a belt-and-braces path.
    if (animating) {
      const delay = Math.max(0, wheelStart + 4050 - Date.now());
      clearTimeout($spunDisplay._revealTimer);
      $spunDisplay._revealTimer = setTimeout(() => {
        if (WOF.state) onState(WOF.state);
      }, delay);
    }

    // Solve is available for: normal play (active player only), lightning
    // (active solver after reveal), speed (active player), toss-up (any
    // player not locked out and before a winner), bonus (the winner, after
    // picks revealed and before an outcome).
    $solveBtn.disabled =
      paused ||
      !state.current ||
      (inLightning ? (!isActive || !state.bonus || !state.bonus.picksRevealed || !!state.bonus.solved) :
       inSpeed     ? !isActive :
       inTossup    ? (myTossupLockedOut || (t && t.winner != null)) :
       inBonus     ? (!isActive || !bonusPicksRevealed || (state.bonusRound && state.bonusRound.outcome)) :
       (!isActive || state.activeSlot == null || !!state.pendingSolve));

    // Picks UI is shared by lightning and bonus — both pick 3 consonants +
    // 1 vowel before the host reveals them.
    $lightningCtrl.hidden = !(inLightning || inBonus);
    if (inLightning || inBonus) renderPicks(state);

    renderLetters(state);
    renderMiniBoard(state);

    // End-of-game card: shown only when the game is over. Hides the usual
    // play/mini-board panels so the player sees the winner, not stale state.
    const over = state.phase === 'over';
    const $gameOver = document.getElementById('gameOverCard');
    if ($gameOver) {
      $gameOver.hidden = !over;
      if (over) {
        const w = state.winner || {};
        document.getElementById('gameOverWinnerName').textContent = w.name || '—';
        document.getElementById('gameOverWinnerScore').textContent =
          Number(w.totalScore || 0).toLocaleString('en-US');
        $playPanel.hidden = true;
        $miniBoardWrap.hidden = true;
      }
    }
  }

  // "Exit to home" from the end-game card: replace() so Forward doesn't
  // return to a URL whose room may be gone.
  const $endExit = document.getElementById('endExit');
  if ($endExit) $endExit.addEventListener('click', () => window.location.replace('/'));

  // ---- Universal dismissals: Cancel-to-home links + Escape handler ----
  document.querySelectorAll('[data-cancel-home]').forEach((el) => {
    el.addEventListener('click', () => { window.location.href = '/'; });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$nameEntry.hidden || !$slotPicker.hidden) { e.preventDefault(); window.location.href = '/'; }
  });
})();
