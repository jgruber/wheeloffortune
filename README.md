# Wheel of Fortune — web edition

A multi-screen web port of the classic Wheel of Fortune PowerPoint game.
One small Node.js + Socket.IO server; the different "screens" (big board,
host controls, each player's device, puzzle designer) are separate URLs
that all sync in real time.

## Screens

| Role           | URL                                  | Who opens it                                               |
| -------------- | ------------------------------------ | ---------------------------------------------------------- |
| Landing        | `/`                                  | Anybody — pick a role                                      |
| Main board     | `/board.html`                        | TV / projector / shared display                            |
| Host           | `/host.html`                         | Game host (laptop or tablet)                               |
| Player         | `/player.html?slot=N`                | Each player on their phone (via QR code from the board)    |
| Puzzle editor  | `/designer.html`                     | Whoever makes the puzzles                                  |

All pages read `?room=ABCD` from the URL and default to room `WHEEL`.
Everyone in the same room sees the same game state.

## Run

### Local (Node)

```bash
npm install
npm start           # http://localhost:3000
PORT=8080 npm start # different port
```

To exercise the end-to-end flow headlessly:

```bash
npm run smoke
```

### Docker / Docker Compose

```bash
docker compose up -d --build   # http://localhost:3000
docker compose logs -f
docker compose down            # keep puzzles
docker compose down -v         # wipe puzzles volume
```

The container exposes `:3000`, runs as non-root (`node`), and keeps
`puzzles.json` on a named volume (`wheel_data` → `/app/data`). The seed
puzzles are copied in on first boot; edits from the designer persist
across restarts.

To build and run without compose:

```bash
docker build -t wheeloffortune .
docker run -d --name wheel -p 3000:3000 -v wheel_data:/app/data wheeloffortune
```

### Pre-built image (GHCR)

Every push to `main` builds and publishes a multi-arch
(`linux/amd64` + `linux/arm64`) image via GitHub Actions:

```bash
docker pull ghcr.io/jgruber/wheeloffortune:latest
docker run -d -p 3000:3000 -v wheel_data:/app/data \
  ghcr.io/jgruber/wheeloffortune:latest
```

Tagged releases publish `vX.Y.Z` and `vX.Y` tags too.

## Game flow

1. **Host** opens `/host.html` and picks 2–4 players.
2. **Main board** (`/board.html`) now shows one QR per slot.
3. Each **player** scans their slot's QR → lands on `/player.html?slot=N`,
   types a name, taps **Ready**.
4. Host loads a puzzle with **Load as regular** (or jumps straight into
   **lightning**).
5. On their turn each player taps **SPIN** on their device. The main board
   plays the wheel animation; the landed value appears below.
6. The player taps a **consonant** (adds `wedge × count` to round score), or
   **A E I O U** to buy a vowel (`$250`), or types a solve attempt.
7. The **host** confirms a solve attempt **Correct** (reveals the board and
   banks the round score) or **Wrong** (turn passes).
8. **Lightning round:** host picks a player + puzzle, hits **Start as
   lightning**. R, S, T, L, N, E are pre-revealed. The player's device shows
   a reduced letter grid — pick 3 consonants + 1 vowel. Host taps **Reveal
   picks & start 10s**; a 10‑second timer runs on the board. Player types
   their solve attempt; host judges. A win adds a flat **$10,000** bonus.

## Puzzle designer

`/designer.html` saves puzzles to `puzzles.json` on the server. Puzzles are
laid out on the standard 4‑row board with row widths `[12, 14, 14, 12]`;
words don't split across rows.

## What's modelled (and what isn't)

Modelled: the core four‑player game with spin / consonant / vowel / solve,
score accumulation per turn and per round, bankrupt and lose‑a‑turn
auto‑handling, a 24‑wedge wheel, host judging, and a lightning / bonus
round with RSTLNE pre‑reveal, 3 + 1 letter picks, and a 10‑second solve
timer.

Deliberately out of scope for this MVP (easy to add later): Toss‑Up and
Triple Toss‑Up rounds, Mystery / Express / Fourth‑round wheel variants, the
Wild Card, Gift Tag, Free Play wedge, $5,000 sliver, blue‑tile letter
reveal, puzzle swapping in setup, Spanish Ñ, and shot‑clock / house
minimum / vowel-price configuration.

## Internals

- `server.js` — Express + Socket.IO, in‑memory rooms, puzzle layout,
  wheel spin, game state machine.
- `puzzles.json` — persisted puzzle definitions.
- `public/` — static HTML/CSS/JS for each role.
- `test/smoke.js` — headless end‑to‑end test.

The server never ships "I think you spun $700" — spins happen server‑side
so the board/host/player always agree on the outcome.
