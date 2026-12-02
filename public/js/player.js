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
  $pickSlotBtn.addEventListener('click', () => {
    isReady = false;
    showSlotPicker((WOF.state && WOF.state.numPlayers) || 3);
  });
  $spinBtn.addEventListener('click', () => socket.emit('player:spin', { slot }));
  $solveBtn.addEventListener('click', () => {
    // Empty text is allowed — the player says their guess out loud and the host
    // judges. The pending-solve banner on the board shows the typed text (if any)
    // or just that this player is solving.
    const t = $solveInput.value.trim();
    if (WOF.state && WOF.state.phase === 'lightning') {
      socket.emit('player:lightningSolve', { slot, text: t });
    } else {
      socket.emit('player:solve', { slot, text: t });
    }
  });
  $clearPickBtn.addEventListener('click', () => {
    const b = WOF.state && WOF.state.bonus;
    if (!b || !b.picks.length) return;
    const last = b.picks[b.picks.length - 1];
    socket.emit('player:lightningRemovePick', { slot, letter: last });
  });

  function sendLetter(letter) {
    const s = WOF.state;
    if (!s) return;
    const L = letter.toUpperCase();
    if (s.phase === 'lightning') {
      socket.emit('player:lightningPick', { slot, letter: L });
      return;
    }
    if (VOWELS.has(L)) socket.emit('player:buyVowel', { slot, letter: L });
    else socket.emit('player:guessLetter', { slot, letter: L });
  }

  function renderLetters(state) {
    $letters.innerHTML = '';
    const isActive = state.activeSlot === slot;
    const canAct = isActive && (state.phase === 'playing' || state.phase === 'lightning');
    const spun = state.spunValue;
    const inLightning = state.phase === 'lightning';
    const b = state.bonus;
    const pickedCons = b ? b.picks.filter((l) => !VOWELS.has(l)).length : 0;
    const pickedVow = b ? b.picks.filter((l) => VOWELS.has(l)).length : 0;
    const myScore = state.players[slot] ? state.players[slot].roundScore : 0;
    const vowelCost = state.config.vowelCost;

    for (const L of ALL_LETTERS) {
      const used = state.guessedLetters.includes(L) || (b && b.picks.includes(L));
      const btn = document.createElement('button');
      btn.textContent = L;
      btn.disabled = !canAct || used;
      if (VOWELS.has(L)) btn.classList.add('vowel');
      if (used) btn.classList.add('used');

      if (!used && canAct) {
        if (inLightning) {
          if (b && b.picksRevealed) btn.disabled = true;
          else if (VOWELS.has(L) ? pickedVow >= 1 : pickedCons >= 3) btn.disabled = true;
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
    if (slot == null || slot >= state.numPlayers) {
      showSlotPicker(state.numPlayers);
      $playPanel.hidden = true;
      $miniBoardWrap.hidden = true;
      return;
    }
    $slotLabel.textContent = `Player ${slot + 1}`;
    $brand.textContent = `Player ${slot + 1}`;
    const me = state.players[slot];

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
    const inLightning = state.phase === 'lightning';
    $activeBanner.classList.toggle('active', isActive);
    $activeBanner.textContent =
      state.phase === 'lobby' ? 'Waiting for host…' :
      inLightning && !isActive ? `${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'A player'} is in the lightning round.` :
      isActive ? (inLightning ? 'Lightning round: pick your letters!' : 'YOUR TURN') :
      `${(state.players[state.activeSlot] && state.players[state.activeSlot].name) || 'Another player'}'s turn.`;

    $spinBtn.disabled = !isActive || inLightning || typeof state.spunValue === 'number' || !!state.pendingSolve || !state.current;
    $spunDisplay.textContent =
      inLightning ? '' :
      state.spunValue == null ? '—' :
      typeof state.spunValue === 'number' ? '$' + state.spunValue.toLocaleString('en-US') :
      state.spunValue;

    // Any player can attempt a solve during normal play — host hears the spoken
    // answer and judges. Between rounds (activeSlot=null) nobody can solve. In
    // the lightning round only the active lightning player may solve.
    $solveBtn.disabled =
      !state.current || state.activeSlot == null ||
      (inLightning
        ? (!isActive || !state.bonus || !state.bonus.picksRevealed || !!state.bonus.solved)
        : !!state.pendingSolve);

    $lightningCtrl.hidden = !inLightning;
    if (inLightning) renderPicks(state);

    renderLetters(state);
    renderMiniBoard(state);
  }
})();
