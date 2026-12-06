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
