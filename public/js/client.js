// Shared client bootstrap: reads room code from URL, connects socket,
// joins with a role, and fires onState(state) on every update.
(function () {
  function qs(name, dflt) {
    const u = new URL(window.location.href);
    return u.searchParams.get(name) || dflt;
  }
  const ROOM = (qs('room', 'WHEEL') || 'WHEEL').toUpperCase();
  const PASS_KEY = 'wof:pass:' + ROOM;

  function getPassphrase() {
    try { return localStorage.getItem(PASS_KEY) || ''; } catch (_) { return ''; }
  }
  function setPassphrase(v) {
    try {
      if (v) localStorage.setItem(PASS_KEY, v);
      else localStorage.removeItem(PASS_KEY);
    } catch (_) {}
  }

  // If the page landed here with ?pass=XYZ (from a QR code), stash it under
  // this room's key so the user never sees the passphrase prompt. Scrub the
  // param from the URL afterwards so the passphrase doesn't linger in the
  // browser history or get copy-pasted inadvertently.
  (function absorbPassphraseFromUrl() {
    const u = new URL(window.location.href);
    const fromUrl = u.searchParams.get('pass');
    if (fromUrl) {
      setPassphrase(fromUrl);
      u.searchParams.delete('pass');
      history.replaceState(null, '', u.toString());
    }
  })();

  function showLockedScreen(errorText) {
    // Replace page body with a prompt for the passphrase, offering retry or
    // going back home. Used when the join call is rejected.
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    Object.assign(overlay.style, {
      position: 'fixed', inset: '0', zIndex: '9999',
      background: 'linear-gradient(135deg, #0f3b7a 0%, #1e5bb0 50%, #0f3b7a 100%)',
      color: '#f1f1f1', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px',
    });
    // No <form> here, and the input is plain type="text" with a non-password
    // name: that combination avoids Chrome's "Save password?" prompt.
    overlay.innerHTML =
      '<div style="max-width:420px;width:100%;background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.18);border-radius:14px;padding:28px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,0.35);">' +
      '  <h2 style="margin-top:0">Room “' + ROOM + '” is locked</h2>' +
      '  <p id="wofLockMsg" style="margin:8px 0 18px;color:rgba(255,255,255,0.85)">Enter the passphrase to join.</p>' +
      '  <div id="wofLockForm" style="display:flex;flex-direction:column;gap:10px">' +
      '    <input id="wofLockInput" name="joinSecret" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other" placeholder="passphrase" style="padding:10px 12px;font-size:1rem;border-radius:6px;border:1px solid rgba(255,255,255,0.3);background:rgba(0,0,0,0.3);color:#fff" />' +
      '    <button id="wofLockSubmit" type="button" class="primary" style="padding:10px 16px;font-size:1rem;background:#e9c46a;color:#211a04;border:none;border-radius:6px;font-weight:700;cursor:pointer">Unlock</button>' +
      '  </div>' +
      '  <p style="margin-top:14px"><a href="/" style="color:#e9c46a">← back to room picker</a></p>' +
      '</div>';
    document.body.appendChild(overlay);
    const input = overlay.querySelector('#wofLockInput');
    const msg = overlay.querySelector('#wofLockMsg');
    if (errorText) msg.textContent = errorText;
    input.focus();
    function submit() {
      const val = input.value;
      if (!val) return;
      setPassphrase(val);
      overlay.remove();
      window.location.reload();
    }
    overlay.querySelector('#wofLockSubmit').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  }

  window.WOF = {
    room: ROOM,
    socket: null,
    state: null,
    connect(role, extra, onState) {
      const sock = io();
      this.socket = sock;
      sock.on('connect', () => {
        const payload = Object.assign({ code: ROOM, role, passphrase: getPassphrase() }, extra || {});
        sock.emit('join', payload, (reply) => {
          if (!reply || reply.ok !== false) return;
          if (reply.error === 'passphrase_required') {
            setPassphrase('');
            showLockedScreen('Wrong passphrase. Try again.');
          } else if (reply.error === 'room_not_found') {
            setPassphrase('');
            // Not a passphrase problem — the room simply doesn't exist. Send
            // the user back to the home page where they can create it.
            alert('Room "' + ROOM + '" does not exist. Create it from the home page.');
            window.location.href = '/';
          }
        });
      });
      sock.on('state', (s) => {
        this.state = s;
        if (onState) onState(s);
      });
      return sock;
    },
    qs,
    getPassphrase,
    setPassphrase,
  };
})();
