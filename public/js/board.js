(function () {
  document.getElementById('roomCode').textContent = WOF.room;
  const socket = WOF.connect('board', null, onState);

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

  const $lightning = document.getElementById('lightning');
  const $lightningPlayer = document.getElementById('lightningPlayer');
  const $lightningTimer = document.getElementById('lightningTimer');
  const $lightningPicks = document.getElementById('lightningPicks');
  const $lightningSolve = document.getElementById('lightningSolve');

  let wheelBuilt = false;
  let lastWheelSpinKey = null;

  const VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);

  function playerPageUrl(slot) {
    const base = window.location.origin + '/player.html';
    return base + '?room=' + encodeURIComponent(WOF.room) + '&slot=' + slot;
  }

  function renderLobby(state) {
    $lobby.hidden = false;
    $play.hidden = true;
    $scores.hidden = true;
    $lightning.hidden = true;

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
        '<div class="hint" style="font-size:0.8rem;overflow-wrap:anywhere">' + escapeHtml(url) + '</div>' +
        status;
      $qrGrid.appendChild(card);
    }
    const readyCount = state.players.slice(0, state.numPlayers).filter((p) => p.ready).length;
    $lobbyStatus.textContent = `${readyCount} of ${state.numPlayers} players ready.`;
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
          d.classList.add('blank');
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
    $category.textContent = state.current ? state.current.category : '';
    $category.style.display = state.current ? '' : 'none';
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

      // label — rotate the whole local frame to this wedge. In the rotated
      // frame, position the label along the wedge's radial axis. Rotate the
      // text +90 (CW) so it reads from the RIM inward (the $ sign ends up
      // near the outer rim, matching the real Wheel of Fortune wheel).
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('transform', `rotate(${mid})`);

      const label = typeof v === 'number' ? '$' + v : v === 'LOSE_TURN' ? 'LOSE A TURN' : v;
      const text = document.createElementNS(SVG_NS, 'text');
      text.setAttribute('x', '0');
      text.setAttribute('y', '-60'); // along the wedge axis, between hub and rim
      text.setAttribute('transform', 'rotate(90, 0, -60)');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('dominant-baseline', 'central');
      text.setAttribute('fill', textColor);
      text.setAttribute('font-family', '"Cooper Black", "Georgia Black", Impact, "Arial Black", serif');
      text.setAttribute('font-weight', '900');
      // Size by label length so BANKRUPT / LOSE A TURN fit the 15-deg wedge.
      const size = label.length > 8 ? 6.5 : label.length > 5 ? 8 : 11;
      text.setAttribute('font-size', String(size));
      text.setAttribute('letter-spacing', '0.5');
      text.textContent = label;
      g.appendChild(text);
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
    setTimeout(() => {
      const v = state.spunValue;
      $wheelValue.textContent =
        v === 'BANKRUPT' ? 'BANKRUPT' : v === 'LOSE_TURN' ? 'LOSE A TURN' : typeof v === 'number' ? '$' + fmt(v) : '';
      $wheelValue.classList.add('show');
    }, 4000);
    setTimeout(() => {
      $wheelOverlay.hidden = true;
      $wheelValue.classList.remove('show');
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
      parts.push(`${pl ? pl.name || 'Player' : 'Player'} is solving: "${state.pendingSolve.text}"`);
    }
    if (state.message) parts.push(state.message);
    $statusBanner.textContent = parts.join(' · ');
  }

  function renderLightning(state) {
    const b = state.bonus;
    if (!b || state.phase !== 'lightning') {
      $lightning.hidden = true;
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
      $lightningTimer.textContent = b.solved === 'win' ? 'WIN' : b.solved === 'lose' ? 'LOSE' : 'TIME';
      $lightningTimer.classList.toggle('warn', b.solved !== 'win');
    } else {
      $lightningTimer.textContent = '—';
      $lightningTimer.classList.remove('warn');
    }

    $lightningSolve.textContent = b.solveAttempt ? `Solving: "${b.solveAttempt}"` : '';
  }

  let lightningTimerHandle = null;
  function runLightningTimer(endAt) {
    if (lightningTimerHandle) clearInterval(lightningTimerHandle);
    function tick() {
      const left = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
      $lightningTimer.textContent = left;
      $lightningTimer.classList.toggle('warn', left <= 3);
      if (left === 0) clearInterval(lightningTimerHandle);
    }
    tick();
    lightningTimerHandle = setInterval(tick, 200);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  function onState(state) {
    if (!wheelBuilt && state.wheelLayout) buildWheel(state.wheelLayout);
    if (state.phase === 'lobby') {
      renderLobby(state);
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
  }
})();
