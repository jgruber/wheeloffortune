(function () {
  document.getElementById('roomCode').textContent = WOF.room;
  const socket = WOF.connect('board', null, onState);

  // Register as the LAN race judge for this room. Phones solving the toss-up
  // round try to reach us over a WebRTC data channel; whichever message we
  // receive first wins. We stamp Date.now() at receipt and forward to the
  // server, which runs the same correctness check as the Socket.IO fallback.
  const peer = (typeof LanPeer === 'object' && LanPeer.board) ? LanPeer.board(socket) : null;
  if (peer) {
    peer.on('message', (fromSocketId, msg) => {
      if (!msg || msg.type !== 'tossupSolve') return;
      socket.emit('peer:tossupSolveForward', {
        fromSocketId,
        slot: msg.slot,
        text: msg.text,
      });
    });
  }

  const $lobby = document.getElementById('lobby');
  const $qrGrid = document.getElementById('qrGrid');
  const $lobbyStatus = document.getElementById('lobbyStatus');

  const $play = document.getElementById('play');
  const $category = document.getElementById('category');
  const $boardGrid = document.getElementById('boardGrid');
  const $lastLetter = document.getElementById('lastLetter');
  const $statusBanner = document.getElementById('statusBanner');
  const $scores = document.getElementById('scores');

  const $wheelOverlay = document.getElementById('wheelOverlay');
  const $wheel = document.getElementById('wheel');
  const $wheelValue = document.getElementById('wheelValue');

  const $turnTimer = document.getElementById('turnTimer');
  const $turnTimerPie = document.getElementById('turnTimerPie');
  const $turnTimerSec = document.getElementById('turnTimerSec');

  const $winner = document.getElementById('winner');
  const $winnerName = document.getElementById('winnerName');
  const $winnerScore = document.getElementById('winnerScore');

  const $solvedOverlay = document.getElementById('solvedOverlay');
  const $solvedWho = document.getElementById('solvedWho');
  const $solvedAnswer = document.getElementById('solvedAnswer');
  const $solvedScores = document.getElementById('solvedScores');

  const $lightning = document.getElementById('lightningInline');
  const $lightningPlayer = document.getElementById('lightningPlayer');
  const $lightningPie = document.getElementById('lightningPie');
  const $lightningSec = document.getElementById('lightningSec');
  const $lightningPicks = document.getElementById('lightningPicks');
  const $lightningSolve = document.getElementById('lightningSolve');

  let wheelBuilt = false;
  let lastWheelSpinKey = null;
  let lastGuessKey = null;
  let lastSpunOutcome = null; // 'BANKRUPT' | 'LOSE_TURN' | null — only plays once per spin
  let lastPuzzleId = null;
  let lastSolveMsg = null;
  let lastTossupKey = null;

  const VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);

  // ---------- audio ----------
  // All SFX are mp3 files served from /sounds. HTMLAudioElement needs a user
  // gesture to unlock in modern browsers; a banner prompts the host to click
  // once if autoplay isn't permitted.
  const SFX = {
    reveal:    new Audio('/sounds/Puzzle_reveal.mp3'),
    ding:      new Audio('/sounds/Ding.mp3'),
    buzzer:    new Audio('/sounds/Buzzer.mp3'),
    solve:     new Audio('/sounds/Puzzle_solve.mp3'),
    letters:   new Audio('/sounds/Choose_letters.mp3'),
    bad:       new Audio('/sounds/Bad.mp3'),
    cheer:     new Audio('/sounds/cheer.mp3'),
    wheelSpin: new Audio('/sounds/Wheel_spinning.mp3'),
  };
  Object.values(SFX).forEach((a) => { a.preload = 'auto'; });

  let audioUnlocked = false;
  let audioBanner = null;

  function unlockAudio() {
    // Unlock each HTMLAudioElement by touching play()/pause() under the gesture.
    if (!audioUnlocked) {
      Object.values(SFX).forEach((a) => {
        const was = a.volume;
        a.volume = 0;
        const p = a.play();
        if (p && p.then) p.then(() => { a.pause(); a.currentTime = 0; a.volume = was; })
                          .catch(() => { a.volume = was; });
      });
      audioUnlocked = true;
    }
    if (audioBanner) { audioBanner.remove(); audioBanner = null; }
    return true;
  }

  function showAudioHint() {
    if (audioBanner) return;
    audioBanner = document.createElement('div');
    audioBanner.textContent = 'Click anywhere on the board to enable sound';
    Object.assign(audioBanner.style, {
      position: 'fixed', top: '12px', right: '12px',
      background: '#e9c46a', color: '#211a04', padding: '8px 14px',
      borderRadius: '8px', fontWeight: '700', cursor: 'pointer',
      zIndex: '50', boxShadow: '0 2px 8px rgba(0,0,0,0.4)',
    });
    audioBanner.addEventListener('click', unlockAudio);
    document.body.appendChild(audioBanner);
  }

  ['click', 'keydown', 'touchstart'].forEach((ev) => {
    window.addEventListener(ev, unlockAudio, { passive: true });
  });
  window.addEventListener('load', () => {
    // Can't actually force autoplay; show the hint so the host knows to click.
    showAudioHint();
  });

  function playSfx(key) {
    const a = SFX[key];
    if (!a) return;
    try { a.currentTime = 0; } catch (_) {}
    const p = a.play();
    if (p && p.catch) p.catch(() => {});
  }

  function playDing()     { playSfx('ding'); }
  function playBuzzer()   { playSfx('buzzer'); }
  function playReveal()   { playSfx('reveal'); }
  function playSolve()    { playSfx('solve'); }
  function playLetters()  { playSfx('letters'); }
  function playBankrupt() { playSfx('bad'); }
  function playLoseTurn() { playSfx('bad'); }
  function playCheer()    { playSfx('cheer'); }
  function playWheelSpin() { playSfx('wheelSpin'); }
  function stopWheelSpin() {
    const a = SFX.wheelSpin;
    try { a.pause(); a.currentTime = 0; } catch (_) {}
  }

  // One-shot join-token cache (same as picturethis/showme). Mints a token
  // and swaps it into the QR URL so the plaintext passphrase never shows
  // up on the big board.
  let joinToken = null;
  let joinTokenExpiresAt = 0;
  let joinTokenInFlight = null;
  async function ensureJoinToken() {
    const pass = WOF.getPassphrase ? WOF.getPassphrase() : '';
    if (!pass) return '';
    const now = Date.now();
    if (joinToken && now < joinTokenExpiresAt - 60000) return joinToken;
    if (joinTokenInFlight) return joinTokenInFlight;
    joinTokenInFlight = fetch(`/api/rooms/${encodeURIComponent(WOF.room)}/joinToken`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: pass }),
    }).then((r) => r.json()).then((j) => {
      joinTokenInFlight = null;
      if (!j || !j.ok) return '';
      joinToken = j.token; joinTokenExpiresAt = j.expiresAt; return joinToken;
    }).catch(() => { joinTokenInFlight = null; return ''; });
    return joinTokenInFlight;
  }
  function playerPageUrl(slot) {
    const base = window.location.origin + '/player.html';
    const pass = WOF.getPassphrase ? WOF.getPassphrase() : '';
    let url = base + '?room=' + encodeURIComponent(WOF.room) + '&slot=' + slot;
    if (joinToken) url += '&join=' + encodeURIComponent(joinToken);
    else if (pass) url += '&pass=' + encodeURIComponent(pass);
    return url;
  }

  let qrTokenInUse = null;
  function renderLobby(state) {
    $lobby.hidden = false;
    $play.hidden = true;
    $scores.hidden = true;
    $lightning.hidden = true;

    const pass = WOF.getPassphrase ? WOF.getPassphrase() : '';
    if (pass) ensureJoinToken().then((tk) => {
      if (tk && tk !== qrTokenInUse && !$lobby.hidden) renderLobby(state);
    });
    qrTokenInUse = joinToken;
    $qrGrid.innerHTML = '';
    for (let i = 0; i < state.numPlayers; i++) {
      const p = state.players[i];
      const url = playerPageUrl(i);
      const card = document.createElement('div');
      card.className = 'qr-card';
      const status = p && p.ready
        ? '<div class="status ready">Ready</div>'
        : p && p.joined
        ? '<div class="status joined">' + escapeHtml(p.name || '(no name)') + '</div>'
        : '<div class="status">waiting…</div>';
      card.innerHTML =
        '<h3>Player ' + (i + 1) + '</h3>' +
        '<img src="/qr?data=' + encodeURIComponent(url) + '" alt="QR for player ' + (i + 1) + '" />' +
        '<a class="join-link" href="' + escapeHtml(url) + '" target="_blank" rel="noopener">Join</a>' +
        status;
      $qrGrid.appendChild(card);
    }
    const readyCount = state.players.slice(0, state.numPlayers).filter((p) => p.ready).length;
    $lobbyStatus.textContent = readyCount < state.numPlayers
      ? `${readyCount} of ${state.numPlayers} players ready.`
      : '';
  }

  function cellIsPunctuation(ch) {
    return ch && !/[A-Z]/.test(ch);
  }

  function renderBoard(state) {
    const caps = state.config.rowCaps;
    $boardGrid.innerHTML = '';
    const cache = state.current ? state.current.cache : null;
    const revealed = state.current ? state.current.revealed : null;
    for (let r = 0; r < 4; r++) {
      const cap = caps[r];
      const colOffset = (14 - cap) / 2;
      for (let c = 0; c < 14; c++) {
        const d = document.createElement('div');
        d.className = 'cell';
        if (c < colOffset || c >= 14 - colOffset) {
          // outside this row's cap — the board stays 14 wide so cell sizes line up,
          // but these end cells are invisible so rows 1 & 4 read as 12 blocks.
          d.classList.add('edge');
        } else if (!cache) {
          d.classList.add('blank');
        } else {
          const ch = cache[r][c];
          if (ch == null) {
            d.classList.add('blank');
          } else if (cellIsPunctuation(ch)) {
            d.classList.add('punctuation');
            d.textContent = ch;
          } else if (revealed[r][c]) {
            d.classList.add('revealed');
            d.textContent = ch;
          } else {
            d.classList.add('unrevealed');
          }
        }
        $boardGrid.appendChild(d);
      }
    }
    // Category is always visible — even in lobby or between puzzles it shows
    // a placeholder. The round type prefixes it so the main board always
    // signals which round is in play.
    let catText = state.current ? state.current.category : 'WHEEL OF FORTUNE';
    if (state.current) {
      if (state.phase === 'speed' && state.speed) catText = `SPEED ROUND · $${state.speed.value.toLocaleString('en-US')} · ` + catText;
      else if (state.phase === 'tossup') catText = 'TOSS-UP · ' + catText;
      else if (state.phase === 'bonus') catText = 'BONUS ROUND · ' + catText;
      else if (state.phase === 'lightning') catText = 'LIGHTNING · ' + catText;
    }
    $category.textContent = catText;
    $category.style.display = '';
  }

  function renderScores(state) {
    $scores.hidden = false;
    $scores.innerHTML = '';
    for (let i = 0; i < state.numPlayers; i++) {
      const p = state.players[i];
      const card = document.createElement('div');
      card.className = 'score-card' + (state.activeSlot === i ? ' active' : '');
      card.innerHTML =
        '<div class="name">' + escapeHtml(p.name || `Player ${i + 1}`) + '</div>' +
        '<div class="round">$' + fmt(p.roundScore) + '</div>' +
        '<div class="total">Total: $' + fmt(p.totalScore) + '</div>';
      $scores.appendChild(card);
    }
  }

  function fmt(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function buildWheel(values) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    $wheel.innerHTML = '';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '-100 -100 200 200');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    const n = values.length;
    const degPer = 360 / n;
    // Vivid flat palette inspired by the classic Wheel of Fortune board.
    const palette = [
      '#f9d422', // yellow
      '#e23b3b', // red
      '#30c0d6', // cyan
      '#f28a1a', // orange
      '#b36df2', // purple
      '#2fb64b', // green
      '#f49bbf', // pink
      '#3b7fe4', // blue
    ];
    // Outer rim
    const rim = document.createElementNS(SVG_NS, 'circle');
    rim.setAttribute('cx', '0');
    rim.setAttribute('cy', '0');
    rim.setAttribute('r', '99');
    rim.setAttribute('fill', '#111');
    svg.appendChild(rim);

    for (let i = 0; i < n; i++) {
      const start = (i - 0.5) * degPer;
      const end = (i + 0.5) * degPer;
      const mid = i * degPer; // 0 at top, increasing clockwise
      const v = values[i];

      // wedge color
      let fill;
      let textColor = '#111';
      if (v === 'BANKRUPT') { fill = '#111'; textColor = '#fff'; }
      else if (v === 'LOSE_TURN') { fill = '#ffffff'; textColor = '#111'; }
      else if (v === 5000) { fill = '#d9d9d9'; textColor = '#111'; } // silver sliver
      else fill = palette[i % palette.length];

      // wedge path (slightly inset so we see the rim as an outer ring)
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', wedgePath(96, start, end));
      path.setAttribute('fill', fill);
      // thin white gap between wedges
      path.setAttribute('stroke', '#ffffff');
      path.setAttribute('stroke-width', '0.8');
      svg.appendChild(path);

      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('transform', `rotate(${mid})`);

      if (typeof v === 'number') {
        drawMoneyLabel(g, v, textColor);
      } else if (v === 'BANKRUPT') {
        drawBankruptLabel(g, textColor);
      } else if (v === 'LOSE_TURN') {
        drawLoseTurnLabel(g, textColor);
      }
      svg.appendChild(g);
    }

    // Big teal hub
    const hub = document.createElementNS(SVG_NS, 'circle');
    hub.setAttribute('cx', '0');
    hub.setAttribute('cy', '0');
    hub.setAttribute('r', '26');
    hub.setAttribute('fill', '#3cc7a7');
    hub.setAttribute('stroke', '#111');
    hub.setAttribute('stroke-width', '1');
    svg.appendChild(hub);

    $wheel.appendChild(svg);
    wheelBuilt = true;
  }

  // Labels on the classic WoF wheel are stacked along the radial axis, each
  // character UPRIGHT in the wedge's local frame (top of the character points
  // outward to the rim). In code that means we place each glyph at (0, y) with
  // NO per-character rotation — the group's rotate(mid) already orients it to
  // the wedge direction, and the glyph's natural "up" becomes "outward".

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const WHEEL_FONT = '"Cooper Black", "Georgia Black", Impact, "Arial Black", serif';

  function wedgeChar(g, ch, x, y, size, color, letterSpacing) {
    const t = document.createElementNS(SVG_NS, 'text');
    t.setAttribute('x', String(x));
    t.setAttribute('y', String(y));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('dominant-baseline', 'central');
    t.setAttribute('fill', color);
    t.setAttribute('font-family', WHEEL_FONT);
    t.setAttribute('font-weight', '900');
    t.setAttribute('font-size', String(size));
    if (letterSpacing != null) t.setAttribute('letter-spacing', String(letterSpacing));
    t.textContent = ch;
    g.appendChild(t);
  }

  // Stack characters radially from near-rim to near-hub, upright in wedge frame.
  function stackRadial(g, chars, textColor, rimY, hubY, size) {
    const n = chars.length;
    const step = n > 1 ? (hubY - rimY) / (n - 1) : 0;
    for (let i = 0; i < n; i++) {
      wedgeChar(g, chars[i], 0, rimY + step * i, size, textColor);
    }
  }

  // Label layout constants. The wheel viewBox is -100..100; wedge rim is at r=96,
  // hub at r=26. All wedges use the SAME font sizes and per-character gaps —
  // shorter labels naturally leave extra margin near the hub, matching the
  // reference wheel where a 3-digit $500 has more empty space at the hub than
  // a 4-digit $5000 (while the per-digit spacing stays constant).
  const DOLLAR_SIZE = 7;
  const DOLLAR_Y    = -89;   // just inside the rim
  const DIGIT_SIZE  = 12;
  const DIGIT_GAP   = 13;    // center-to-center along the radial axis
  const DIGIT_FIRST_Y = -73; // first digit, same rim offset for every money wedge

  const WORD_SIZE  = 8;      // BANKRUPT letters
  const WORD_GAP   = 7.5;
  const WORD_FIRST_Y = -85;

  const TURN_SIZE = 10;
  const TURN_GAP  = 10.5;

  // Money: "$" at the rim, then each digit stacked radially upright.
  function drawMoneyLabel(g, amount, textColor) {
    const digits = String(amount).split('');
    wedgeChar(g, '$', 0, DOLLAR_Y, DOLLAR_SIZE, textColor);
    for (let i = 0; i < digits.length; i++) {
      wedgeChar(g, digits[i], 0, DIGIT_FIRST_Y + i * DIGIT_GAP, DIGIT_SIZE, textColor);
    }
  }

  // BANKRUPT: 8 letters stacked radially, uniform size, consistent gap.
  function drawBankruptLabel(g, textColor) {
    const letters = ['B','A','N','K','R','U','P','T'];
    for (let i = 0; i < letters.length; i++) {
      wedgeChar(g, letters[i], 0, WORD_FIRST_Y + i * WORD_GAP, WORD_SIZE, textColor);
    }
  }

  // LOSE A TURN: "LOSE" small horizontal across the wedge near the rim, tiny
  // "A" below it, then big T-U-R-N stacked radially down the wedge.
  function drawLoseTurnLabel(g, textColor) {
    wedgeChar(g, 'LOSE', 0, -88, 5.5, textColor, 0.3);
    wedgeChar(g, 'A', 0, -79, 5, textColor);
    const letters = ['T','U','R','N'];
    const firstY = -67; // 4 letters at TURN_SIZE 10 with TURN_GAP 10.5 end at
                        // y = -67 + 3*10.5 = -35.5 (bottom edge ~ -30.5, hub at -26)
    for (let i = 0; i < letters.length; i++) {
      wedgeChar(g, letters[i], 0, firstY + i * TURN_GAP, TURN_SIZE, textColor);
    }
  }

  function wedgePath(r, startDeg, endDeg) {
    const a1 = ((startDeg - 90) * Math.PI) / 180;
    const a2 = ((endDeg - 90) * Math.PI) / 180;
    const x1 = Math.cos(a1) * r;
    const y1 = Math.sin(a1) * r;
    const x2 = Math.cos(a2) * r;
    const y2 = Math.sin(a2) * r;
    const large = endDeg - startDeg > 180 ? 1 : 0;
    return `M 0 0 L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
  }

  function runWheel(state) {
    if (!wheelBuilt) buildWheel(state.wheelLayout);
    if (!state.wheel) {
      $wheelOverlay.hidden = true;
      return;
    }
    if (state.wheel.startedAt === lastWheelSpinKey) return; // already animating
    lastWheelSpinKey = state.wheel.startedAt;
    lastSpunOutcome = null; // allow bankrupt/lose-turn sound once the spin resolves

    $wheelOverlay.hidden = false;
    $wheelValue.classList.remove('show');
    $wheelValue.textContent = '';
    // reset rotation without transition
    $wheel.style.transition = 'none';
    $wheel.style.transform = 'rotate(0deg)';
    // force reflow
    void $wheel.offsetWidth;
    $wheel.style.transition = 'transform 4s cubic-bezier(0.17, 0.75, 0.2, 1)';
    $wheel.style.transform = `rotate(${state.wheel.targetDeg}deg)`;
    playWheelSpin();
    setTimeout(() => {
      stopWheelSpin();
      const v = state.spunValue;
      $wheelValue.textContent =
        v === 'BANKRUPT' ? 'BANKRUPT' : v === 'LOSE_TURN' ? 'LOSE A TURN' : typeof v === 'number' ? '$' + fmt(v) : '';
      $wheelValue.classList.add('show');
      // Show the spinner name alongside the value — the room wants a beat
      // to see who got what before letters start flying.
      const ann = document.getElementById('wheelAnnounce');
      if (ann) {
        const pl = state.players[state.activeSlot];
        const name = pl ? pl.name || `Player ${state.activeSlot + 1}` : '';
        const valueLabel = v === 'BANKRUPT' ? 'hit BANKRUPT!'
          : v === 'LOSE_TURN' ? 'lost the turn.'
          : typeof v === 'number' ? `spins $${fmt(v)}` : '';
        ann.textContent = name ? `${name} ${valueLabel}` : '';
        ann.classList.add('show');
      }
    }, 4000);
    setTimeout(() => {
      $wheelOverlay.hidden = true;
      $wheelValue.classList.remove('show');
      const ann = document.getElementById('wheelAnnounce');
      if (ann) { ann.classList.remove('show'); ann.textContent = ''; }
    }, 5500);
  }

  function renderLastLetter(state) {
    if (!state.lastGuess) {
      $lastLetter.textContent = '';
      $lastLetter.className = 'last-letter';
      return;
    }
    const lg = state.lastGuess;
    $lastLetter.innerHTML =
      `Last guess: <span class="letter">${escapeHtml(lg.letter)}</span> · ${
        lg.outcome === 'correct' ? `${lg.count} match${lg.count === 1 ? '' : 'es'}` : 'no match'
      }`;
    $lastLetter.className = 'last-letter ' + (lg.outcome === 'correct' ? 'correct' : 'wrong');
  }

  function renderStatus(state) {
    const parts = [];
    if (state.pendingSolve) {
      const pl = state.players[state.pendingSolve.slot];
      const name = pl ? pl.name || 'Player' : 'Player';
      const t = state.pendingSolve.text;
      parts.push(t ? `${name} is solving: "${t}"` : `${name} is solving…`);
    }
    if (state.message) parts.push(state.message);
    $statusBanner.textContent = parts.join(' · ');
  }

  function renderLightning(state) {
    const b = state.bonus;
    if (!b || state.phase !== 'lightning') {
      $lightning.hidden = true;
      stopLightningTimer();
      return;
    }
    $lightning.hidden = false;
    const pl = state.players[state.activeSlot];
    $lightningPlayer.textContent = pl ? pl.name || `Player ${state.activeSlot + 1}` : '';

    // picks (3 consonant slots + 1 vowel slot)
    $lightningPicks.innerHTML = '';
    const consonants = b.picks.filter((l) => !VOWELS.has(l));
    const vowels = b.picks.filter((l) => VOWELS.has(l));
    for (let i = 0; i < 3; i++) {
      const el = document.createElement('div');
      el.className = 'tile' + (consonants[i] ? '' : ' empty');
      el.textContent = consonants[i] || '?';
      $lightningPicks.appendChild(el);
    }
    const v = document.createElement('div');
    v.className = 'tile vowel' + (vowels[0] ? '' : ' empty');
    v.textContent = vowels[0] || '?';
    $lightningPicks.appendChild(v);

    if (b.picksRevealed && b.timerEnd && !b.solved) {
      runLightningTimer(b.timerEnd);
    } else if (b.solved) {
      stopLightningTimer();
      const label = b.solved === 'win' ? 'WIN' : b.solved === 'lose' ? 'LOSE' : 'TIME';
      $lightningSec.textContent = label;
      $lightningSec.classList.toggle('warn', b.solved !== 'win');
      $lightningPie.style.background = b.solved === 'win'
        ? 'conic-gradient(#2a6f3d 0deg 360deg)'
        : 'conic-gradient(#6b2020 0deg 360deg)';
    } else {
      stopLightningTimer();
      $lightningSec.textContent = '—';
      $lightningSec.classList.remove('warn');
      $lightningPie.style.background = 'conic-gradient(#fff 0deg 360deg)';
    }

    $lightningSolve.textContent = b.solveAttempt ? `Solving: "${b.solveAttempt}"` : '';
  }

  // Lightning countdown pie: same conic-gradient trick as the pick-a-letter
  // turn-timer, but on its own element so the two can run simultaneously
  // (though lightning never overlaps a spin).
  let lightningRAF = null;
  let lightningExpiryKey = null;
  function stopLightningTimer() {
    if (lightningRAF) { cancelAnimationFrame(lightningRAF); lightningRAF = null; }
    lightningExpiryKey = null;
  }
  function runLightningTimer(endAt) {
    if (endAt === lightningExpiryKey && lightningRAF) return;
    lightningExpiryKey = endAt;
    $lightningSec.classList.remove('warn');
    function tick() {
      const remaining = Math.max(0, endAt - Date.now());
      const fraction = remaining / 10000;
      const whiteDeg = Math.max(0, Math.min(360, fraction * 360));
      $lightningPie.style.background =
        `conic-gradient(#fff 0deg ${whiteDeg}deg, #000 ${whiteDeg}deg 360deg)`;
      const secs = Math.ceil(remaining / 1000);
      $lightningSec.textContent = String(secs);
      $lightningSec.classList.toggle('warn', secs <= 3 && remaining > 0);
      if (remaining <= 0) { lightningRAF = null; return; }
      lightningRAF = requestAnimationFrame(tick);
    }
    if (lightningRAF) cancelAnimationFrame(lightningRAF);
    tick();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  function onState(state) {
    if (!wheelBuilt && state.wheelLayout) buildWheel(state.wheelLayout);
    if (state.phase === 'lobby') {
      renderLobby(state);
      $solvedOverlay.hidden = true;
      return;
    }
    $lobby.hidden = true;
    $play.hidden = false;
    renderBoard(state);
    renderScores(state);
    renderLastLetter(state);
    renderStatus(state);
    renderLightning(state);
    runWheel(state);
    renderTurnTimer(state);
    renderWinner(state);
    renderSolvedOverlay(state);
    playOutcomeSounds(state);
  }

  function renderSolvedOverlay(state) {
    if (!state.solvedPause) { $solvedOverlay.hidden = true; return; }
    const sp = state.solvedPause;
    $solvedWho.textContent = sp.solverName || 'Player';
    $solvedAnswer.textContent = sp.answer || '—';
    $solvedScores.innerHTML = '';
    state.players.slice(0, state.numPlayers).forEach((pl, i) => {
      const chip = document.createElement('div');
      chip.className = 'solved-score' + (i === sp.solverSlot ? ' winner' : '');
      const n = document.createElement('div'); n.className = 'n'; n.textContent = pl.name || `Player ${i + 1}`;
      const v = document.createElement('div'); v.className = 'v';
      v.textContent = '$' + Number(pl.totalScore || 0).toLocaleString('en-US');
      chip.appendChild(n); chip.appendChild(v);
      $solvedScores.appendChild(chip);
    });
    $solvedOverlay.hidden = false;
  }

  let lastWinnerSlot = null;
  function renderWinner(state) {
    if (state.phase === 'over' && state.winner) {
      $winner.hidden = false;
      $winnerName.textContent = state.winner.name;
      $winnerScore.textContent = '$' + Number(state.winner.totalScore || 0).toLocaleString('en-US');
      if (state.winner.slot !== lastWinnerSlot) {
        lastWinnerSlot = state.winner.slot;
        playCheer();
      }
    } else {
      $winner.hidden = true;
      lastWinnerSlot = null;
    }
  }

  // Pick-a-letter 10s countdown pie. The server sets state.turnTimer when a spin
  // resolves on a money value; clears it on any guess/vowel/solve or on expiry.
  // Client animates locally against expiresAt (server's absolute timestamp);
  // the buzzer at expiry is driven by the "Time's up!" broadcast message (see
  // playOutcomeSounds) rather than by this RAF, which the broadcast cancels.
  let turnTimerRAF = null;
  let turnTimerExpiryKey = null;
  function renderTurnTimer(state) {
    const tt = state.turnTimer;
    if (!tt) {
      $turnTimer.hidden = true;
      if (turnTimerRAF) { cancelAnimationFrame(turnTimerRAF); turnTimerRAF = null; }
      turnTimerExpiryKey = null;
      return;
    }
    if (tt.expiresAt !== turnTimerExpiryKey) {
      turnTimerExpiryKey = tt.expiresAt;
    }
    $turnTimer.hidden = false;
    function tick() {
      const remaining = Math.max(0, tt.expiresAt - Date.now());
      const fraction = remaining / 10000;
      const whiteDeg = Math.max(0, Math.min(360, fraction * 360));
      $turnTimerPie.style.background =
        `conic-gradient(#fff 0deg ${whiteDeg}deg, #000 ${whiteDeg}deg 360deg)`;
      $turnTimerSec.textContent = String(Math.ceil(remaining / 1000));
      if (remaining <= 0) return;
      turnTimerRAF = requestAnimationFrame(tick);
    }
    if (turnTimerRAF) cancelAnimationFrame(turnTimerRAF);
    tick();
  }

  // Trigger ding/buzzer/reveal/solve on state transitions.
  function playOutcomeSounds(state) {
    // Puzzle reveal: new puzzle just loaded.
    const puzzleId = state.current ? state.current.puzzleId : null;
    if (puzzleId && puzzleId !== lastPuzzleId) playReveal();
    lastPuzzleId = puzzleId;

    // Puzzle solve / win / lose messages — buzz on wrong, cheer-ish on win.
    const msg = state.message || '';
    if (msg !== lastSolveMsg) {
      if (/solved|wins the (toss-up|lightning) round|solved the bonus/i.test(msg)) playSolve();
      else if (/wrong solve|bonus lost|lightning round failed/i.test(msg)) playBuzzer();
      else if (/time'?s up/i.test(msg)) playBuzzer();
      else if (/no one solved/i.test(msg)) playBuzzer();
      lastSolveMsg = msg;
    }

    // Toss-up: each auto-revealed cell triggers the reveal sound. Keyed on
    // revealedCount so we don't replay for the same cell.
    if (state.tossup) {
      const key = `${state.current && state.current.puzzleId}|${state.tossup.revealedCount}`;
      if (lastTossupKey !== key && state.tossup.revealedCount > 0) playReveal();
      lastTossupKey = key;
    } else {
      lastTossupKey = null;
    }

    // Letter guesses.
    const lg = state.lastGuess;
    const key = lg ? `${lg.letter}|${lg.count}|${lg.outcome}` : null;
    if (key && key !== lastGuessKey) {
      if (lg.outcome === 'correct') playDing();
      else playBuzzer();
    }
    lastGuessKey = key;

    // BANKRUPT / LOSE_TURN after the wheel visibly stops.
    if (state.spunValue === 'BANKRUPT' && lastSpunOutcome !== 'BANKRUPT') {
      lastSpunOutcome = 'BANKRUPT';
      setTimeout(playBankrupt, 4000);
    } else if (state.spunValue === 'LOSE_TURN' && lastSpunOutcome !== 'LOSE_TURN') {
      lastSpunOutcome = 'LOSE_TURN';
      setTimeout(playLoseTurn, 4000);
    }
  }
})();
