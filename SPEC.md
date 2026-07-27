# Build Spec: Music Daily Admin Dashboard

Local admin monitoring Web UI for the Music Daily app. Reads Firestore with
firebase-admin, serves a single-page dashboard. Read-only — never write to
Firestore, never modify the app repo at `../Music-Daily` — with one approved
exception (2026-07-23): queue-edit actions on `groups/{id}/queue` and
`groups/{id}/albumQueue` via `POST /api/queue-action` (skip missed / rebuild
buffer / shift dates / delete empty slot, ported from the app's
`scripts/queue-inspector.js`).

All facts below come from a recon of `../Music-Daily` on 2026-07-22
(primarily `functions/src/index.ts`, `types/index.ts`, `lib/firestore.ts`,
`lib/daily-picks.ts`, `scripts/`).

## Deliverables

- `package.json` — private, `"start": "node server.js"`, dependency: `firebase-admin ^12` (Node 20)
- `server.js` — HTTP server using Node's built-in `http` module (no express)
- `public/index.html` — single-page dashboard (self-contained: inline CSS/JS, no CDNs; external images like album art / profile photos are fine)
- `README.md` — setup + usage
- `.gitignore` — `node_modules/`, `credentials/`

## Firebase auth

Project ID: `musicdaily-fd071`. Same pattern as the app's admin scripts
(see `../Music-Daily/scripts/retention-report.js` lines 11-19):

```js
const admin = require('firebase-admin');
const sa = require(saPath);
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
```

Service-account resolution order:
1. `./credentials/serviceAccount.json`
2. `../Music-Daily/credentials/serviceAccount.json` (already exists for the app's scripts)

If neither exists: print instructions (Firebase Console → Project Settings →
Service Accounts → generate key → save to `credentials/serviceAccount.json`)
and exit(1).

## Timezone / day keys (all America/New_York)

- `dailyPicks` docs are keyed by ET calendar date `YYYY-MM-DD` (rolls at midnight ET).
- `dailyGame` (Soundbyte) is keyed by `gameDayKey`: ET date that rolls at **8am ET**
  (before 8am ET it is still the previous day's key).

Copy the exact `easternDateKey()` / `gameDayKey()` implementations from
`../Music-Daily/functions/src/index.ts` — do not re-derive.

## Firestore data model

### dailyPicks/{YYYY-MM-DD}
`{ [genreId]: { title, artist, spotifyId } }`
Genres: pop, hiphop, rnb, rock, electronic, jazz, latin, indie, country, metal,
classical, soul, afrobeats, kpop. Generated daily at midnight ET by the
`generateDailyPicks` scheduled function.

### brackets/{bracket-YYYY-Www}
Weekly 8-seed song tournament (QF → SF → Final).

```
{ id, prompt, status: 'submission'|'active'|'completed', submissionsCloseAt,
  createdAt, seeds: string[]|null, currentRound: 'qf'|'sf'|'final'|null,
  roundEndsAt, winnerId }            // all times unix ms
```

Subcollections:
- `submissions/{userId}` → `{ userId, song: Song, submittedAt, isBot?, submittedByName? }`
  (bot autofill docs use ids `bot_1`, `bot_2`, …)
- `matchups/{qf0..qf3|sf0..sf1|f0}` → `{ id, round, roundIndex, topUserId, botUserId,
  topVotes, botVotes, winner: 'top'|'bot'|null, activeFrom, activeUntil }`
  ⚠️ `botUserId` means the BOTTOM slot of the matchup, not a robot.
- `votes/{matchupId}_{userId}` → `{ matchupId, userId, pick: 'top'|'bot', votedAt }`

Lifecycle: created Monday 8am ET (`createWeeklyBracket`), seeded Wednesday 8am ET
(`seedBracket`, bot-fills to 8), advances one round daily 8am ET
(`advanceBracketMatchup`).

Do NOT compute the current bracket ID from the date — query `brackets` ordered by
`createdAt` desc, limit 6; newest = current, rest = history.

### dailyGame/{gameDayKey}  (Soundbyte)
`{ date, song: Song, puzzleNumber }` — Heardle-style daily puzzle, max 5 attempts,
puzzle number anchored to a 2026-06-01 epoch. Generated daily 8am ET
(`generateDailyGame`).

Subcollection `results/{userId}` →
`{ uid, displayName, photoURL, guessCount, solved, finishedAt }`

(Per-user private progress also lives at `users/{uid}/dailyGame/{gameDayKey}` —
not needed for the dashboard; the `results` subcollection is the leaderboard.)

### users/{uid}
```
{ id, displayName, username, email, photoURL?, musicPlatform?: 'spotify'|'apple_music',
  spotifyConnected, appleMusicConnected, createdAt, expoPushToken?, hasOnboarded?,
  bracketWins?, streak?: { count, longest, lastActionDay, freezesAvailable? },
  lastOpenedAt? }
```

### Song type
`{ title, artist, album, albumArt, previewUrl?, spotifyId?, source }`

## Server spec (server.js)

- Bind **127.0.0.1**, port 4600 (`PORT` env override). Read-only Firestore.
- Serve `public/index.html` at `/` (read from disk per request so edits show on reload).
- One startup log line with the URL.
- JSON endpoints, each try/catch → status 500 `{ error }`:

| Endpoint | Returns |
|---|---|
| `GET /api/summary` | `{ now, etDay, gameDay, users: { total, activeToday, active7d, newLast7d }, picksGeneratedToday, soundbyteGeneratedToday, bracket: { id, status, prompt, currentRound, winnerId } \| null }` — activeToday/active7d from users' `lastOpenedAt` vs ET-day boundaries; newLast7d from `createdAt` |
| `GET /api/daily-picks?days=7` | array (newest first) of `{ day, exists, picks }` for the last N ET days |
| `GET /api/bracket` | `{ current: { doc, submissions (each with resolved submitter displayName), matchups (with resolved names for topUserId/botUserId), totalVotes }, history: [{ id, status, prompt, winnerId, winnerName, createdAt }] }` — resolve names via one batched users fetch (`db.getAll`) |
| `GET /api/soundbyte?days=7` | array (newest first) of `{ day, puzzleNumber, song: { title, artist, albumArt } \| null, players, solved, solveRate, guessDistribution: { "1".."5", fail } }`; for today also `results` sorted solved desc, guessCount asc, finishedAt asc |
| `GET /api/users` | `{ summary: { total, activeToday, active7d, newLast7d }, users: [...] }` with per-user: id, displayName, username, email, photoURL, musicPlatform, spotifyConnected, appleMusicConnected, createdAt, lastOpenedAt, streakCount, streakLongest, lastActionDay, bracketWins, hasOnboarded, **hasPushToken (boolean only — never expose the token value)** |

## UI spec (public/index.html)

Vanilla JS fetching the /api endpoints. Dark theme. Header: "Music Daily — Admin",
last-refreshed timestamp, manual Refresh button, auto-refresh every 60s.
Tabs: Overview, Daily Picks, Bracket, Soundbyte, Users.

- **Overview** — stat tiles (total users, active today, active 7d, new 7d) +
  generation-health row: Daily Picks generated today?, Soundbyte generated today?,
  current bracket status — status pills with icon + label (never color alone).
- **Daily Picks** — today's picks as genre cards (genre, title, artist, link to
  `https://open.spotify.com/track/{spotifyId}`); 7-day history table with a
  warning row for any missing day.
- **Bracket** — current bracket header (prompt, status, current round, round-ends
  countdown, winner). Matchup board grouped by round (QF/SF/Final): entrants'
  names + songs, vote counts as small horizontal bars, winner check icon.
  Submissions table (submitter, song, bot badge if `isBot`). History list with
  winner names.
- **Soundbyte** — today's answer card (album art, title/artist, puzzle #), stat
  tiles (players, solve rate, avg guesses among solvers), guess-distribution bar
  chart (1,2,3,4,5,X) in plain HTML/SVG, today's results table (rank, player,
  guesses, solved, finish time ET). 7-day history table (day, puzzle #, song,
  players, solve rate).
- **Users** — stat tiles + table of all users, sortable by clicking column
  headers (default `lastOpenedAt` desc): user (photo+name+username), email,
  platform, connected, streak (current/longest), bracket wins, joined, last
  opened, onboarded, push (✓/—). Show the profile photo when `photoURL` exists;
  otherwise a colored circle with the user's first initial.

Design notes: before writing chart/dashboard code, load the `dataviz` skill and
follow it (validated dark palette, thin bars with 4px rounded data-ends anchored
to the baseline, 2px gaps, direct value labels in text color not series color,
per-bar hover tooltips, no dual axes, icon+label status pills). Human-formatted
numbers/dates; render timestamps in ET.

## Testing checklist

1. `npm install` succeeds; `node --check server.js` passes.
2. With credentials present: start server, hit `/` and every `/api/*` endpoint,
   confirm 200 + sane JSON, kill server. Without: verify the friendly
   missing-credentials error.
3. Palette passes the dataviz validator in dark mode.

## Useful extras in the app repo

- Existing diagnostics to crib from: `scripts/bracket-inspector.js`,
  `scripts/queue-inspector.js`, `scripts/retention-report.js` (the `activity`
  collection tracks DAU per ET day).
- Dev HTTP triggers exist in functions (generatePicksNow, generateGameNow,
  advanceBracketNow, …) — a possible v2 "actions" feature, but v1 stays read-only.
