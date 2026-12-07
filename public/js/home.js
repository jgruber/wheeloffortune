(function () {
  const DEFAULT_ROOM = 'WHEEL';
  const STORAGE_KEY = 'wof:lastRoom';

  const $roomInput = document.getElementById('roomInput');
  const $passphraseInput = document.getElementById('joinSecret');
  const $roomFormSubmit = document.getElementById('roomFormSubmit');
  const $activeDisplay = document.getElementById('activeRoomDisplay');
  const $roomList = document.getElementById('roomList');
  const $refresh = document.getElementById('refreshRooms');

  const ROLES = ['board', 'host', 'designer', 'player'];

  function sanitize(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
  }

  function urlRoom() {
    const u = new URL(window.location.href);
    return sanitize(u.searchParams.get('room'));
  }

  function currentRoom() {
    return urlRoom() || sanitize(localStorage.getItem(STORAGE_KEY)) || DEFAULT_ROOM;
  }

  function setActiveRoom(code, { reflectInUrl = true } = {}) {
    const room = sanitize(code) || DEFAULT_ROOM;
    try { localStorage.setItem(STORAGE_KEY, room); } catch (_) {}
    $activeDisplay.textContent = room;
    $roomInput.value = room;
    for (const role of ROLES) {
      const a = document.getElementById(`link-${role}`);
      if (!a) continue;
      a.href = `/${role}.html?room=${encodeURIComponent(room)}`;
    }
    if (reflectInUrl) {
      const u = new URL(window.location.href);
      u.searchParams.set('room', room);
      history.replaceState(null, '', u.toString());
    }
    highlightActive(room);
  }

  // For a locked room, ask once up-front and stash the passphrase under the
  // per-room key client.js reads on each page.
  async function promptAndStorePassphrase(code) {
    const p = await modalPrompt(`Room "${code}" is locked. Enter the passphrase:`, {
      title: 'Room passphrase',
      inputType: 'password',
      okText: 'Join',
    });
    if (p == null) return false;
    try { localStorage.setItem('wof:pass:' + code, p); } catch (_) {}
    return true;
  }

  function highlightActive(room) {
    [...$roomList.querySelectorAll('li')].forEach((li) => {
      li.classList.toggle('active', li.dataset.code === room);
    });
  }

  async function handleRoomFormSubmit() {
    const room = sanitize($roomInput.value);
    if (!room) return;
    const pass = $passphraseInput.value;

    // Does the room already exist on the server? If not, this submit is a
    // "create room" request — humans only, via POST /api/rooms. Rooms are no
    // longer created implicitly on first join.
    let exists = false;
    try {
      const r = await fetch('/api/rooms');
      const j = await r.json();
      exists = (j.rooms || []).some((row) => row.code === room);
    } catch (_) {}

    if (!exists) {
      if (!pass) {
        await modalAlert(`Room "${room}" doesn't exist yet. Enter a passphrase to create it.`, { title: 'Passphrase required' });
        $passphraseInput.focus();
        return;
      }
      try {
        const r = await fetch('/api/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: room, passphrase: pass }),
        });
        const j = await r.json();
        if (!j.ok) {
          modalAlert(`Could not create room: ${j.error || 'unknown error'}`, { title: 'Create failed' });
          return;
        }
      } catch (err) {
        modalAlert(`Could not create room: ${err.message}`, { title: 'Create failed' });
        return;
      }
    }

    if (pass) {
      try { localStorage.setItem('wof:pass:' + room, pass); } catch (_) {}
    }
    setActiveRoom(room);
    $passphraseInput.value = '';
    loadRooms();
  }

  $roomFormSubmit.addEventListener('click', handleRoomFormSubmit);
  // Convenience: Enter in either field triggers the handler. We avoid using a
  // <form>+submit event because that's what trips Chrome's "Save password?"
  // prompt on the passphrase input.
  for (const el of [$roomInput, $passphraseInput]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); handleRoomFormSubmit(); }
    });
  }

  $refresh.addEventListener('click', loadRooms);

  function renderRooms(rooms) {
    $roomList.innerHTML = '';
    if (!rooms.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = 'No active rooms yet. Type a name above to create one.';
      $roomList.appendChild(empty);
      return;
    }
    for (const r of rooms) {
      const li = document.createElement('li');
      li.dataset.code = r.code;
      li.dataset.locked = r.hasPassphrase ? '1' : '';
      const main = document.createElement('div');
      main.className = 'room-info';
      const lockIcon = r.hasPassphrase ? '<span class="lock" title="passphrase required">🔒</span> ' : '';
      main.innerHTML =
        `<span class="code">${lockIcon}${r.code}</span>` +
        `<span class="meta">${r.phase} · ${r.playersJoined}/${r.numPlayers} players · round ${r.round}/${r.totalRounds}</span>`;
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'primary small';
      useBtn.textContent = 'Use';
      useBtn.addEventListener('click', async () => {
        // Every room is locked. Use a stored passphrase if we have one;
        // otherwise prompt and stash it.
        const have = (() => { try { return localStorage.getItem('wof:pass:' + r.code); } catch (_) { return null; }})();
        if (!have && !(await promptAndStorePassphrase(r.code))) return;
        setActiveRoom(r.code);
      });
      li.appendChild(main);
      li.appendChild(useBtn);
      $roomList.appendChild(li);
    }
    highlightActive(currentRoom());
  }

  async function loadRooms() {
    try {
      const res = await fetch('/api/rooms');
      const j = await res.json();
      renderRooms(j.rooms || []);
    } catch (_) {
      renderRooms([]);
    }
  }

  // init
  setActiveRoom(currentRoom(), { reflectInUrl: !!urlRoom() });
  loadRooms();
})();
