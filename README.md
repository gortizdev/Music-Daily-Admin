# Music Daily — Admin Dashboard

Local, read-only monitoring dashboard for the Music Daily app
(Firebase project `musicdaily-fd071`). Reads Firestore via `firebase-admin`
and serves a single-page dark-theme dashboard. It never writes to Firestore.

## Setup

Requires Node 20+.

```sh
npm install
```

### Credentials

The server looks for a Firebase service-account key at, in order:

1. `./credentials/serviceAccount.json`
2. `../Music-Daily/credentials/serviceAccount.json`

To generate one: Firebase Console → Project Settings → Service Accounts →
"Generate new private key", then save the file as
`credentials/serviceAccount.json` in this project. If no key is found the
server prints these instructions and exits.

The `credentials/` directory is gitignored — never commit the key.

## Usage

```sh
npm start
```

Then open <http://127.0.0.1:4600> (the server binds to localhost only).
Set the `PORT` env var to use a different port.

The dashboard auto-refreshes every 60 seconds; there is also a manual
Refresh button. All timestamps are rendered in Eastern Time, matching the
app's day keys (`dailyPicks` rolls at midnight ET; Soundbyte rolls at 8am ET).

### Tabs

- **Overview** — user stat tiles plus generation health (today's Daily Picks,
  today's Soundbyte, current bracket status).
- **Daily Picks** — today's picks per genre with album art, Spotify links, and
  star-rating averages (from `dailyPicks/{day}/userRatings`), plus a 7-day
  history with per-day average rating and rater counts that flags missing days.
- **Groups** — every group with member chips, invite code, playlist link, and
  health for both queues (songs daily / albums weekly): filled/buffer/missed
  counts, who's up next (live turns flagged), missed turns awaiting skip, and
  recent submissions. Health rules are ported from the app's
  `scripts/queue-inspector.js`, and so are its fixes — each queue block has
  **queue-edit actions** (the dashboard's only Firestore writes, approved as a
  scoped exception to the read-only rule): skip missed slots, rebuild the
  buffer, shift all dates, and per-slot ✕ delete on empty slots. Every action
  asks for confirmation first; filled slots (real submissions) can never be
  deleted, and writes cannot touch anything outside the two queue
  subcollections.
- **Bracket** — current bracket header with round countdown, matchup board
  (QF/SF/Final) with vote bars, submissions (bots badged), and past winners.
- **Soundbyte** — today's answer, players/solve-rate stats, guess-distribution
  chart, today's leaderboard, and a 7-day history.
- **Users** — all users in a sortable table (click column headers). Push-token
  presence is shown as a boolean only; token values are never exposed.

## API

All endpoints return JSON and are read-only:

| Endpoint | Description |
|---|---|
| `GET /api/summary` | Headline counts, generation health, current bracket |
| `GET /api/daily-picks?days=7` | Daily picks for the last N ET days |
| `GET /api/bracket` | Current bracket (submissions, matchups, votes) + history |
| `GET /api/soundbyte?days=7` | Soundbyte stats for the last N game days |
| `GET /api/users` | All users with activity/streak/connection fields |
| `GET /api/artwork?id={spotifyId}` | Album-art thumbnail URL via Spotify's public oEmbed (cached) |
| `GET /api/functions` | Scheduled Cloud Functions with last-run times inferred from Firestore |
| `GET /api/groups` | All groups with members and song/album queue health |
| `GET /api/analytics` | Firebase Analytics (GA4) realtime + 7-day reports via the GA4 Data API |
| `POST /api/queue-action` | **The one write endpoint** — queue edits scoped to `groups/{id}/queue` + `albumQueue` |

Analytics requires one manual grant: in Google Analytics → Admin → Property
access management, add the service account email (shown on the Analytics tab)
as **Viewer**. Until then the tab shows setup instructions. Realtime events
appear within minutes; standard daily reports can lag 24–48h after first setup.

The function tracker (Overview tab) knows each scheduled function's cron slot
and infers its last run from the writes it leaves (dailyPicks/dailyGame doc ids,
bracket `createdAt`/`seeds`/`roundEndsAt`, users `notifyMeta`). Functions that
leave no timestamped write (`refillQueueBuffers`, `skipMissedSubmissions`,
`syncGroupPlaylists`) are listed with a "No trace" status — their run time is
unknowable from Firestore alone.

The UI mirrors the app's spider-punk theme (`../Music-Daily/constants/theme.ts`)
and serves the app's logo from `../Music-Daily/assets/logo-mark.png` (read-only).
