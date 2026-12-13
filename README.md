# Guess the Song

A small web game for friends. Each player logs in with Spotify, and the game picks songs from everyone's recent or liked tracks.
Each round one song plays and everyone guesses whose it is, within 20 seconds.
Faster correct guesses score more. Works in PC and mobile browsers, one device per player.

## Spotify setup

1. Create an app at <https://developer.spotify.com/dashboard>. Choose only **Web API**.
2. Add the redirect URI exactly: `https://guesssong.example.com/callback` (no trailing slash; it is `<PUBLIC_URL>/callback`).
3. The app starts in development mode: only allowlisted accounts can log in, max 25. Add each friend's Spotify account email under **User Management**.
4. Only the **client ID** is needed (PKCE login). There is no client secret.

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `SPOTIFY_CLIENT_ID` | yes | | Client ID of your Spotify app |
| `PUBLIC_URL` | yes | | Public https URL, e.g. `https://guesssong.example.com`. Also what the QR code and join link use, so it must be an address the players' phones can reach |
| `PORT` | no | `3000` | Port to listen on |
| `DEV_MODE` | no | unset | `1` enables test players. Local only (127.0.0.1 / localhost); never set it in Docker |
| `APP_VERSION` | no | `dev` | Version shown in the page footer. Release images set it from the git tag |

The server exits with an error if the first two are missing.

## Playing on a TV

Plug a laptop into the TV, open the game site on it, enter the room code and choose **Use as TV screen**, then click **Connect this screen** (anyone who knows the room code can do this). The laptop then shows the game and plays the music, and the host controls it from the phone. It needs no Spotify login: without one, Spotify plays 30-second previews; log in at open.spotify.com on the laptop for full tracks.

## Run locally

```sh
npm install
export SPOTIFY_CLIENT_ID=...
export PUBLIC_URL=https://guesssong.example.com
npm start
```

`npm start` is plain `node src/server.js` and reads env vars only; to load a file, run `node --env-file=.env src/server.js`. Needs Node 26 (`nvm use`).

## Local testing

Dev mode lets you play a whole game alone with your own Spotify account. The host can add "test players" in the lobby; they borrow songs from your library and guess randomly.

```sh
npm run dev      # or: bash scripts/dev.sh
```

- Open http://127.0.0.1:3000 (not `localhost`).
- Add `http://127.0.0.1:3000/callback` as a redirect URI in the Spotify app. Spotify allows plain http for the `127.0.0.1` loopback literal, but not for `localhost`.
- `scripts/dev.sh` loads your env file if present, sets `PUBLIC_URL` to `http://127.0.0.1:${PORT:-3000}` and `DEV_MODE=1`.
- The env file is read with bash syntax (`KEY=value`, quotes if a value has spaces; LF or CRLF line endings are fine). `PUBLIC_URL` there is ignored in dev mode.
- In the lobby the host can add and remove test players (up to 8 players in total). Test players take their songs from your own library and guess randomly 2-15 seconds after Play.
- The server refuses to start with `DEV_MODE=1` on any public URL, and the Docker image never sets it.
- In dev mode the URL is 127.0.0.1, so a phone cannot use the QR code; test it from a second tab or desktop browser.
- Testing the audio embed on a phone needs a tunnel and is out of scope for dev mode.

## Run with Docker

```sh
docker run -p 3000:3000 \
  -e SPOTIFY_CLIENT_ID=... -e PUBLIC_URL=https://guesssong.example.com \
  ghcr.io/<owner>/guesssong:latest
```

Replace `<owner>` with the GitHub user or org that publishes the image.

## HTTPS with a Cloudflare Tunnel

Spotify requires https for the redirect URI. Quick test (the URL is random, so set `PUBLIC_URL` and the Spotify redirect URI to it):

```sh
cloudflared tunnel --url http://localhost:3000
```

Permanent: create a named tunnel and route `guesssong.example.com` to `http://localhost:3000`
(`cloudflared tunnel route dns <tunnel> guesssong.example.com`, with `service: http://localhost:3000` in the tunnel config).

## How to play

1. One person creates a room and shares the 4-letter room code. Everyone logs in with Spotify and joins.
2. The host sets: song source (top tracks, recently played, liked songs, or a mix that takes an equal share of all three), songs per person (1-25, default 4), removals per person (default 1, always fewer than songs per person), number of rounds (blank plays every song; fewer draws songs at random, so players get uneven counts), and whether the host plays (guesses) too.
3. Start the game. Everyone is dealt the same number of songs (songs per person, or the smallest pool if that is lower). Each player may remove up to the removal limit of their own songs and then readies up. Removals are mandatory: everyone ends with songs per person minus removals (default 4 songs, 1 removal = 3 each). Anyone who removed fewer has random songs dropped when the game starts. Removed songs are not replaced.
4. Each round lasts 20 seconds. The host's device plays the song; everyone else guesses whose it is. The song's owner does not guess their own song.
5. A correct guess scores 1000 down to 500 by speed, dropping fastest in the first few seconds; wrong or no guess scores 0. After each round you see the reveal and scoreboard.

6. After the last round everyone stays on the final scores and the host can press **New game**. During a game the host can press **Stop game** (with a confirmation). Both return the room to the lobby with the same code and settings; scores and songs are reset and new people can join. Nobody has to log in again: the server keeps each player's Spotify access in memory for as long as the room exists (a server restart forgets it). Only someone whose access stops working is sent back to log in. Players who are disconnected when the game ends or is stopped are removed. In the new lobby, a player who stays away for 30 seconds keeps their seat but no longer blocks Start.

Songs dealt per player = min(songs per person, smallest player pool after removing duplicates); each player keeps that minus the removals.

No timer: the host can turn the round timer off. Rounds then end when everyone has guessed or the host presses "Reveal now", and a correct guess scores a flat 1000.

Pause: while the host pauses the music, the round timer is paused too. The countdown freezes, paused time does not count against anyone's speed, and guesses are still accepted. Resuming restarts the timer (test players in dev mode keep guessing while paused).

Streaks: players with 2 or more correct guesses in a row get a 🔥 next to their name. Wrong or missing guesses reset it; the song's owner and a non-playing host keep their streak. Streaks are display only and never change scoring.

## Releasing

Pushes to `main` and pull requests run the tests. Pushing an `X.Y.Z` git tag runs the tests first and publishes the image to ghcr.io (for amd64 and arm64) only if they pass. Only integer `X.Y.Z` tags release (for example `0.1.0`, `10.0.14`), with no `v` prefix. The tagged commit must also be on `main`: a tag on any other branch fails the release before anything is built or pushed.

```sh
git tag 0.1.0 && git push origin 0.1.0
```

To also block merging on failing tests, enable branch protection on `main` and require the `Test / test`, `Test / e2e` and `Test / docker` status checks. This is a GitHub repo setting and cannot be done from the repo files.

## Tests

```sh
npm test
```

Browser tests (`playwright install` is needed once, and again after a Playwright upgrade):

```sh
npx playwright install chromium
npm run test:e2e
```

## Known limits

- State is in memory only. A server restart ends all games.
- Max 8 players per room.
- Liked songs are sampled from up to 5 random pages of 50. Recents is at most 50 tracks.
- Latency compensation: the server measures each player's round-trip time from its own websocket pings (capped at 1 s) and subtracts it from a guess's elapsed time.
- The round stays open up to about 1.1 s past the nominal deadline so in-flight guesses of high-ping players still count; it still ends at once when everyone has guessed.
- A player who deliberately delays their ping replies can claim up to the 1 s cap.
- The host's embed shows the song title to the host.
- The Spotify embed plays the full track only if the host's browser is logged in to Spotify; otherwise a 30 s preview.

## Manual test checklist

Not automated; run with a PC host and a phone player, both on allowlisted accounts.

- [ ] Lobby, settings, start, remove a song, ready.
- [ ] Host taps Play on a phone and audio starts. Also test a phone as host, and iOS Safari if available.
- [ ] Guess, reveal and scoreboard are correct, and faster guesses score higher.
- [ ] Reload a player's page mid-game and the state restores.
- [ ] Start a round, pause, reload the host page, press Resume, and check the music restarts (same after disconnecting the TV screen while paused).
- [ ] The node process stays well under 100 MB in `top`/`ps`.
