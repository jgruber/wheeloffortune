// Shared client bootstrap: reads room code from URL, connects socket,
// joins with a role, and fires onState(state) on every update.
(function () {
  function qs(name, dflt) {
    const u = new URL(window.location.href);
    return u.searchParams.get(name) || dflt;
  }
  const ROOM = (qs('room', 'WHEEL') || 'WHEEL').toUpperCase();

  window.WOF = {
    room: ROOM,
    socket: null,
    state: null,
    connect(role, extra, onState) {
      const sock = io();
      this.socket = sock;
      sock.on('connect', () => {
        sock.emit('join', Object.assign({ code: ROOM, role }, extra || {}));
      });
      sock.on('state', (s) => {
        this.state = s;
        if (onState) onState(s);
      });
      return sock;
    },
    qs,
  };
})();
