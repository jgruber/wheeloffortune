// Project-specific room bootstrap. All heavy lifting is in room-client.
// Preserves the pre-refactor wheeloffortune blue background and gold
// accent so nothing visible changes for hosts and players.
window.WOF = RoomClient.create({
  globalName:   'WOF',
  storagePrefix:'wof:pass:',
  defaultRoom:  'WHEEL',
  accent:       '#e9c46a',
  bgGradient:   'linear-gradient(135deg, #0f3b7a 0%, #1e5bb0 50%, #0f3b7a 100%)',
});

// QR join-token redeem on landing (same flow as picturethis / showme).
(function redeemJoinToken() {
  const u = new URL(window.location.href);
  const token = u.searchParams.get('join');
  if (!token) return;
  const room = (u.searchParams.get('room') || WOF.room || 'WHEEL').toUpperCase();
  fetch(`/api/rooms/${encodeURIComponent(room)}/redeemJoinToken`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  }).then((r) => r.json()).then((j) => {
    if (!j || !j.ok) {
      u.searchParams.delete('join');
      history.replaceState(null, '', u.toString());
      return;
    }
    try { localStorage.setItem('wof:pass:' + room, j.passphrase || ''); } catch (_) {}
    u.searchParams.delete('join');
    window.location.replace(u.toString());
  }).catch(() => {
    u.searchParams.delete('join');
    history.replaceState(null, '', u.toString());
  });
})();
