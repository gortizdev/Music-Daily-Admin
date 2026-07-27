/**
 * Music Daily — Admin Dashboard server.
 *
 * Read-only Firestore monitor for the Music Daily app (project musicdaily-fd071).
 * Serves public/index.html at / and JSON under /api/*. Never writes to Firestore.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// ─── Firebase auth (same pattern as ../Music-Daily/scripts) ─────────────────
const admin = require('firebase-admin');

const SA_PATHS = [
  path.join(__dirname, 'credentials', 'serviceAccount.json'),
  path.join(__dirname, '..', 'Music-Daily', 'credentials', 'serviceAccount.json'),
];
const saPath = SA_PATHS.find((p) => fs.existsSync(p));
if (!saPath) {
  console.error('Service account key not found. Looked in:');
  for (const p of SA_PATHS) console.error(`  - ${p}`);
  console.error('');
  console.error('To set one up:');
  console.error('  1. Firebase Console -> Project Settings -> Service Accounts');
  console.error('  2. Click "Generate new private key"');
  console.error('  3. Save the file as credentials/serviceAccount.json in this project');
  process.exit(1);
}
const sa = require(saPath);
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();

// ─── Day keys (copied verbatim from ../Music-Daily/functions/src/index.ts, ──
// TypeScript annotations removed; logic unchanged)

// Eastern (America/New_York) YYYY-MM-DD — the canonical day across the app.
function etDayKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
}

// The guess game rolls at 8am ET, not midnight: 12am–8am ET still belongs to
// the previous day. Mirrors the client's gameDayKey() so generated docs land on
// exactly the key the client reads.
const GAME_ROLLOVER_HOUR = 8;
function previousDateKey(key) {
  const [y, m, day] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, day));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}
function gameDayKey(d = new Date()) {
  const key = etDayKey(d);
  const etHour = parseInt(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(d),
    10,
  ) % 24;
  return etHour < GAME_ROLLOVER_HOUR ? previousDateKey(key) : key;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// Timestamps in Firestore may be unix ms numbers or Timestamp objects.
function toMillis(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return null;
}

// Last N ET day keys, newest first, starting from `startKey`.
function lastDayKeys(startKey, n) {
  const keys = [startKey];
  while (keys.length < n) keys.push(previousDateKey(keys[keys.length - 1]));
  return keys;
}

function parseDays(searchParams, fallback = 7) {
  const n = parseInt(searchParams.get('days'), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, 1), 31);
}

// One users fetch shared by /api/summary and /api/users.
async function fetchUsersWithSummary() {
  const snap = await db.collection('users').get();
  const todayKey = etDayKey(new Date());
  const last7 = new Set(lastDayKeys(todayKey, 7));
  let activeToday = 0;
  let active7d = 0;
  let newLast7d = 0;
  const docs = [];
  for (const doc of snap.docs) {
    const u = doc.data();
    const opened = toMillis(u.lastOpenedAt);
    const created = toMillis(u.createdAt);
    if (opened != null) {
      const openedKey = etDayKey(new Date(opened));
      if (openedKey === todayKey) activeToday++;
      if (last7.has(openedKey)) active7d++;
    }
    if (created != null && last7.has(etDayKey(new Date(created)))) newLast7d++;
    docs.push({ id: doc.id, data: u });
  }
  return {
    summary: { total: snap.size, activeToday, active7d, newLast7d },
    docs,
  };
}

// Batched display-name lookup. Returns Map<userId, displayName|null>.
async function resolveDisplayNames(userIds) {
  const ids = [...new Set(userIds)].filter((id) => id && !id.startsWith('bot_'));
  const names = new Map();
  if (ids.length === 0) return names;
  const refs = ids.map((id) => db.collection('users').doc(id));
  const snaps = await db.getAll(...refs);
  for (const s of snaps) {
    names.set(s.id, s.exists ? (s.data().displayName ?? null) : null);
  }
  return names;
}

// ─── API endpoints ──────────────────────────────────────────────────────────

async function apiSummary() {
  const now = Date.now();
  const etDay = etDayKey(new Date());
  const gameDay = gameDayKey();

  const [{ summary: users }, picksDoc, gameDoc, bracketSnap] = await Promise.all([
    fetchUsersWithSummary(),
    db.collection('dailyPicks').doc(etDay).get(),
    db.collection('dailyGame').doc(gameDay).get(),
    db.collection('brackets').orderBy('createdAt', 'desc').limit(1).get(),
  ]);

  let bracket = null;
  if (!bracketSnap.empty) {
    const b = bracketSnap.docs[0].data();
    bracket = {
      id: bracketSnap.docs[0].id,
      status: b.status ?? null,
      prompt: b.prompt ?? null,
      currentRound: b.currentRound ?? null,
      winnerId: b.winnerId ?? null,
    };
  }

  return {
    now,
    etDay,
    gameDay,
    users,
    picksGeneratedToday: picksDoc.exists,
    soundbyteGeneratedToday: gameDoc.exists,
    bracket,
  };
}

// Per-day rating aggregates from dailyPicks/{day}/userRatings/{uid} docs
// ({ ratings: {genreId: stars 1-5}, updatedAt }) — same math as the app's
// fetchDailyRatings in lib/daily-picks.ts.
function aggregateRatings(snap) {
  const genres = {};
  let raters = 0, sum = 0, n = 0;
  for (const doc of snap.docs) {
    const entries = Object.entries(doc.data().ratings ?? {})
      .filter(([, stars]) => typeof stars === 'number');
    if (entries.length > 0) raters++;
    for (const [genreId, stars] of entries) {
      const e = genres[genreId] ?? { avg: 0, count: 0 };
      e.avg = (e.avg * e.count + stars) / (e.count + 1);
      e.count++;
      genres[genreId] = e;
      sum += stars;
      n++;
    }
  }
  return { raters, count: n, avg: n > 0 ? sum / n : null, genres };
}

async function apiDailyPicks(searchParams) {
  const days = parseDays(searchParams);
  const keys = lastDayKeys(etDayKey(new Date()), days);
  const [snaps, ratingSnaps] = await Promise.all([
    db.getAll(...keys.map((k) => db.collection('dailyPicks').doc(k))),
    Promise.all(keys.map((k) =>
      db.collection('dailyPicks').doc(k).collection('userRatings').get())),
  ]);
  return keys.map((day, i) => ({
    day,
    exists: snaps[i].exists,
    picks: snaps[i].exists ? snaps[i].data() : null,
    ratings: aggregateRatings(ratingSnaps[i]),
  }));
}

async function apiBracket() {
  const snap = await db.collection('brackets').orderBy('createdAt', 'desc').limit(6).get();
  if (snap.empty) return { current: null, history: [] };

  const [currentDoc, ...historyDocs] = snap.docs;
  const bracketRef = currentDoc.ref;
  const [subsSnap, matchupsSnap, votesCount] = await Promise.all([
    bracketRef.collection('submissions').get(),
    bracketRef.collection('matchups').get(),
    bracketRef.collection('votes').count().get(),
  ]);

  const submissions = subsSnap.docs.map((d) => d.data());
  const matchups = matchupsSnap.docs.map((d) => d.data());

  const idsToResolve = [];
  for (const s of submissions) idsToResolve.push(s.userId);
  for (const m of matchups) idsToResolve.push(m.topUserId, m.botUserId);
  for (const h of historyDocs) idsToResolve.push(h.data().winnerId);
  const names = await resolveDisplayNames(idsToResolve);

  const nameFor = (id, sub) =>
    names.get(id) ?? sub?.submittedByName ?? (id && id.startsWith('bot_') ? 'Bot' : null);
  const subById = new Map(submissions.map((s) => [s.userId, s]));

  return {
    current: {
      doc: { id: currentDoc.id, ...currentDoc.data() },
      submissions: submissions.map((s) => ({
        ...s,
        displayName: nameFor(s.userId, s),
      })),
      matchups: matchups.map((m) => ({
        ...m,
        topName: nameFor(m.topUserId, subById.get(m.topUserId)),
        botName: nameFor(m.botUserId, subById.get(m.botUserId)),
      })),
      totalVotes: votesCount.data().count,
    },
    history: historyDocs.map((d) => {
      const b = d.data();
      return {
        id: d.id,
        status: b.status ?? null,
        prompt: b.prompt ?? null,
        winnerId: b.winnerId ?? null,
        winnerName: nameFor(b.winnerId, null),
        createdAt: toMillis(b.createdAt),
      };
    }),
  };
}

async function apiSoundbyte(searchParams) {
  const days = parseDays(searchParams);
  const todayGameKey = gameDayKey();
  const keys = lastDayKeys(todayGameKey, days);

  const out = await Promise.all(
    keys.map(async (day) => {
      const ref = db.collection('dailyGame').doc(day);
      const [doc, resultsSnap] = await Promise.all([ref.get(), ref.collection('results').get()]);
      const game = doc.exists ? doc.data() : null;

      const results = resultsSnap.docs.map((d) => d.data());
      const players = results.length;
      const solvedResults = results.filter((r) => r.solved);
      const solved = solvedResults.length;
      const guessDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, fail: players - solved };
      for (const r of solvedResults) {
        const g = r.guessCount;
        if (g >= 1 && g <= 5) guessDistribution[g]++;
      }

      const entry = {
        day,
        puzzleNumber: game ? game.puzzleNumber ?? null : null,
        song: game && game.song
          ? { title: game.song.title, artist: game.song.artist, albumArt: game.song.albumArt }
          : null,
        players,
        solved,
        solveRate: players > 0 ? solved / players : null,
        guessDistribution,
      };

      if (day === todayGameKey) {
        entry.results = results
          .map((r) => ({
            uid: r.uid,
            displayName: r.displayName ?? null,
            photoURL: r.photoURL ?? null,
            guessCount: r.guessCount ?? null,
            solved: !!r.solved,
            finishedAt: toMillis(r.finishedAt),
          }))
          .sort(
            (a, b) =>
              (b.solved - a.solved) ||
              ((a.guessCount ?? 99) - (b.guessCount ?? 99)) ||
              ((a.finishedAt ?? Infinity) - (b.finishedAt ?? Infinity)),
          );
      }
      return entry;
    }),
  );
  return out;
}

async function apiUsers() {
  const { summary, docs } = await fetchUsersWithSummary();
  const users = docs.map(({ id, data: u }) => ({
    id,
    displayName: u.displayName ?? null,
    username: u.username ?? null,
    email: u.email ?? null,
    photoURL: u.photoURL ?? null,
    musicPlatform: u.musicPlatform ?? null,
    spotifyConnected: !!u.spotifyConnected,
    appleMusicConnected: !!u.appleMusicConnected,
    createdAt: toMillis(u.createdAt),
    lastOpenedAt: toMillis(u.lastOpenedAt),
    streakCount: u.streak?.count ?? 0,
    streakLongest: u.streak?.longest ?? 0,
    lastActionDay: u.streak?.lastActionDay ?? null,
    bracketWins: u.bracketWins ?? 0,
    hasOnboarded: !!u.hasOnboarded,
    hasPushToken: !!u.expoPushToken, // boolean only — never expose the token
  }));
  return { summary, users };
}

// ─── Scheduled-function tracker ─────────────────────────────────────────────
// The app's scheduled functions (functions/src/index.ts) leave no run log, so
// "last run" is inferred read-only from the Firestore writes each one makes.

// Wall-clock parts of a timestamp in ET.
function etParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  return { y: g('year'), m: g('month'), d: g('day'), hour: g('hour') % 24, min: g('minute') };
}

// UTC ms of an ET wall time (handles EST/EDT by correcting an initial guess).
function etWallToMs(key, hour, min = 0) {
  const [y, m, d] = key.split('-').map(Number);
  let ms = Date.UTC(y, m - 1, d, hour, min) + 5 * 3600000;
  for (let i = 0; i < 3; i++) {
    const p = etParts(new Date(ms));
    const diff = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.min) - Date.UTC(y, m - 1, d, hour, min);
    if (diff === 0) break;
    ms -= diff;
  }
  return ms;
}

function weekdayOfKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// Most recent scheduled fire time <= now for a daily run at hour:min ET.
function lastDailyRun(now, hour, min = 0) {
  let key = etDayKey(new Date(now));
  let ms = etWallToMs(key, hour, min);
  if (ms > now) { key = previousDateKey(key); ms = etWallToMs(key, hour, min); }
  return { key, ms };
}

// Most recent scheduled fire time <= now for a weekly run (0=Sun..6=Sat).
function lastWeeklyRun(now, weekday, hour) {
  let key = etDayKey(new Date(now));
  while (weekdayOfKey(key) !== weekday) key = previousDateKey(key);
  let ms = etWallToMs(key, hour, 0);
  if (ms > now) {
    do { key = previousDateKey(key); } while (weekdayOfKey(key) !== weekday);
    ms = etWallToMs(key, hour, 0);
  }
  return { key, ms };
}

const RUN_SLACK_MS = 30 * 60 * 1000; // scheduler jitter tolerance
const DAY_MS = 24 * 60 * 60 * 1000;

async function apiFunctions() {
  const now = Date.now();

  // listDocuments + JS sort: ordering by __name__ desc would need a composite
  // index, and creating one is a write to the project (off-limits here).
  const [picksRefs, gameRefs, bracketSnap, usersSnap] = await Promise.all([
    db.collection('dailyPicks').listDocuments(),
    db.collection('dailyGame').listDocuments(),
    db.collection('brackets').orderBy('createdAt', 'desc').limit(1).get(),
    db.collection('users').get(),
  ]);

  const newestPicksDay = picksRefs.map((r) => r.id).sort().pop() ?? null;
  const newestGameDay = gameRefs.map((r) => r.id).sort().pop() ?? null;

  const bracket = bracketSnap.empty
    ? null
    : { id: bracketSnap.docs[0].id, ...bracketSnap.docs[0].data() };

  let newestNotifyDay = null;
  for (const doc of usersSnap.docs) {
    const day = doc.data().notifyMeta?.day;
    if (day && (!newestNotifyDay || day > newestNotifyDay)) newestNotifyDay = day;
  }

  const out = [];

  // generateDailyPicks — daily midnight ET → dailyPicks/{etDay}
  {
    const exp = lastDailyRun(now, 0);
    out.push({
      name: 'generateDailyPicks', schedule: 'Daily 12:00 AM ET',
      lastRunDay: newestPicksDay, lastRunAt: null, expectedAt: exp.ms,
      status: newestPicksDay >= exp.key ? 'ok' : 'late',
      note: 'Inferred from newest dailyPicks doc',
    });
  }

  // generateDailyGame — daily 8am ET → dailyGame/{gameDayKey}
  {
    const exp = lastDailyRun(now, 8);
    const expKey = gameDayKey(new Date(now));
    out.push({
      name: 'generateDailyGame', schedule: 'Daily 8:00 AM ET',
      lastRunDay: newestGameDay, lastRunAt: null, expectedAt: exp.ms,
      status: newestGameDay >= expKey ? 'ok' : 'late',
      note: 'Inferred from newest dailyGame doc',
    });
  }

  // createWeeklyBracket — Monday 8am ET → brackets createdAt
  {
    const exp = lastWeeklyRun(now, 1, 8);
    const created = bracket ? toMillis(bracket.createdAt) : null;
    out.push({
      name: 'createWeeklyBracket', schedule: 'Mon 8:00 AM ET',
      lastRunAt: created, expectedAt: exp.ms,
      status: created != null && created >= exp.ms - RUN_SLACK_MS ? 'ok' : 'late',
      note: 'Inferred from newest bracket createdAt',
    });
  }

  // seedBracket — Wednesday 8am ET. Seeding sets bracket.seeds, leaves matchups
  // inactive, and stamps roundEndsAt = seedTime + 24h; the QF round opens at the
  // NEXT daily advance, which then overwrites roundEndsAt. So the exact seed
  // time is only recoverable while currentRound is still null.
  {
    const exp = lastWeeklyRun(now, 3, 8);
    const roundEndsAt = bracket ? toMillis(bracket.roundEndsAt) : null;
    let status, lastRunAt = null, note;
    if (!bracket) {
      status = 'late'; note = 'No bracket to seed';
    } else if (toMillis(bracket.createdAt) > exp.ms) {
      status = 'not-due'; note = 'Current bracket is newer than the last Wed 8am slot';
    } else if (bracket.seeds && bracket.currentRound === null && roundEndsAt != null) {
      lastRunAt = roundEndsAt - DAY_MS;
      status = lastRunAt >= exp.ms - RUN_SLACK_MS ? 'ok' : 'late';
      note = 'Inferred from bracket seeds + roundEndsAt';
    } else if (bracket.seeds) {
      status = 'ok'; note = 'Seeded — exact time not recoverable once a round opens';
    } else {
      status = 'late'; note = 'Bracket unseeded past its Wed 8am slot (or <2 submissions)';
    }
    out.push({ name: 'seedBracket', schedule: 'Wed 8:00 AM ET',
      lastRunAt, expectedAt: exp.ms, status, note });
  }

  // advanceBracketMatchup — daily 8am ET. Each time it acts it stamps
  // roundEndsAt = now + 24h, so its last ACTION is roundEndsAt - 24h; while the
  // bracket is freshly seeded (currentRound null) its runs are deliberate no-ops
  // until the round window closes.
  {
    const exp = lastDailyRun(now, 8);
    const roundEndsAt = bracket ? toMillis(bracket.roundEndsAt) : null;
    let status, lastRunAt = null, note;
    if (!bracket || bracket.status !== 'active') {
      status = 'not-due';
      note = bracket ? `No-op — bracket is in '${bracket.status}'` : 'No bracket';
    } else if (bracket.currentRound === null) {
      status = 'not-due';
      note = roundEndsAt != null
        ? `QF opens at the first 8am advance after ${new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York', month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit',
          }).format(roundEndsAt - RUN_SLACK_MS)} ET`
        : 'Awaiting first round open';
    } else if (roundEndsAt != null) {
      lastRunAt = roundEndsAt - DAY_MS;
      status = now - lastRunAt <= DAY_MS + RUN_SLACK_MS ? 'ok' : 'late';
      note = 'Inferred from roundEndsAt (stamped at each round advance)';
    } else {
      status = 'late';
      note = 'Active round with no roundEndsAt — cannot infer last advance';
    }
    out.push({ name: 'advanceBracketMatchup', schedule: 'Daily 8:00 AM ET',
      lastRunAt, expectedAt: exp.ms, status, note });
  }

  // sendDailyNotifications — 9am/2pm/8pm ET → users.notifyMeta.day (day only,
  // and only when a push was actually sent — absence is not proof of failure)
  {
    const expDay = etParts(new Date(now)).hour >= 9
      ? etDayKey(new Date(now)) : previousDateKey(etDayKey(new Date(now)));
    out.push({
      name: 'sendDailyNotifications', schedule: '9 AM / 2 PM / 8 PM ET',
      lastRunDay: newestNotifyDay, lastRunAt: null, expectedAt: null,
      status: newestNotifyDay >= expDay ? 'ok' : 'warn',
      note: 'Only traceable when a push was sent (users.notifyMeta)',
    });
  }

  // No Firestore trace exists for these — schedule shown, run time unknowable.
  for (const [name, schedule] of [
    ['refillQueueBuffers', 'Daily 8:00 AM ET'],
    ['skipMissedSubmissions', 'Daily 8:00 AM ET'],
    ['syncGroupPlaylists', 'Daily 8:15 AM ET'],
  ]) {
    out.push({ name, schedule, lastRunAt: null, expectedAt: null,
      status: 'no-trace', note: 'Leaves no timestamped Firestore write' });
  }

  return { now, functions: out };
}

// ─── Groups ─────────────────────────────────────────────────────────────────
// Queue-health analysis ported (read-only) from the app's
// scripts/queue-inspector.js: a group queue is filled history plus a buffer of
// empty slots in memberOrder; an empty slot whose whole window elapsed is a
// missed turn awaiting skipMissedSubmissions.

const WEEK_MS = 7 * DAY_MS;

function analyzeQueue(entries, memberOrder, unit) {
  const now = Date.now();
  const key = unit === WEEK_MS ? 'album' : 'song';
  const at = (e) => toMillis(e.availableAt) ?? 0;
  const sorted = [...entries].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const filled = sorted.filter((e) => e[key] != null);
  const empty = sorted.filter((e) => e[key] == null);
  const missed = empty.filter((e) => at(e) + unit <= now);
  const buffer = empty.filter((e) => at(e) + unit > now);
  const live = buffer.filter((e) => at(e) <= now);

  const bufferAsc = buffer.every((e, i) => i === 0 || at(e) > at(buffer[i - 1]));
  const maxFilled = filled.length ? Math.max(...filled.map(at)) : -Infinity;
  const bufferAfterReal = buffer.length === 0 || Math.min(...buffer.map(at)) > maxFilled;

  const owners = buffer.map((e) => e.submittedBy);
  let bufferInOrder = true;
  if (owners.length > 1 && memberOrder.length > 0) {
    let idx = memberOrder.indexOf(owners[0]);
    for (let i = 1; i < owners.length && bufferInOrder; i++) {
      idx = (idx + 1) % memberOrder.length;
      if (memberOrder[idx] !== owners[i]) bufferInOrder = false;
    }
  }

  const issues = [];
  if (!bufferAsc || !bufferAfterReal) issues.push('OUT_OF_ORDER');
  if (!bufferInOrder) issues.push('BUFFER_DISORDER');
  if (missed.length > 0) issues.push('MISSED');
  if (buffer.length === 0) issues.push('NO_BUFFER');

  const item = (e) => ({
    title: e[key]?.title ?? e[key]?.name ?? null,
    artist: e[key]?.artist ?? null,
    albumArt: e[key]?.albumArt ?? null,
    by: e.submittedBy ?? null,
    availableAt: toMillis(e.availableAt),
  });
  const slot = (e) => ({
    docId: e.docId ?? null,
    by: e.submittedBy ?? null,
    availableAt: toMillis(e.availableAt),
    live: at(e) <= now,
  });

  return {
    counts: { filled: filled.length, buffer: buffer.length, missed: missed.length, live: live.length },
    issues,
    recent: filled.slice(-3).map(item),
    upcoming: buffer.map(slot),
    missedSlots: missed.map(slot),
  };
}

async function apiGroups() {
  const snap = await db.collection('groups').get();
  const groups = await Promise.all(snap.docs.map(async (g) => {
    const data = g.data();
    const memberOrder = data.memberOrder ?? [];
    const memberData = data.memberData ?? {};
    const nameOf = (id) => memberData[id]?.displayName ?? (id ? id.slice(0, 8) : '(none)');

    const [qSnap, aSnap] = await Promise.all([
      g.ref.collection('queue').get(),
      g.ref.collection('albumQueue').get(),
    ]);
    const withId = (d) => ({ docId: d.id, ...d.data() });
    const songs = analyzeQueue(qSnap.docs.map(withId), memberOrder, DAY_MS);
    const albums = analyzeQueue(aSnap.docs.map(withId), memberOrder, WEEK_MS);

    // Resolve member ids to names for the client.
    for (const q of [songs, albums]) {
      for (const list of [q.recent, q.upcoming, q.missedSlots]) {
        for (const e of list) e.byName = nameOf(e.by);
      }
    }

    return {
      id: g.id,
      name: data.name ?? g.id,
      emoji: data.emoji ?? null,
      createdAt: toMillis(data.createdAt),
      inviteCode: data.inviteCode ?? null,
      spotifyPlaylistId: data.spotifyPlaylistId ?? null,
      members: memberOrder.map((id) => ({
        id,
        displayName: nameOf(id),
        photoURL: memberData[id]?.photoURL ?? null,
      })),
      songs,
      albums,
      hasIssues: songs.issues.length > 0 || albums.issues.length > 0,
    };
  }));

  groups.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return { count: groups.length, groups };
}

// ─── Queue edits (the ONE write exception — approved 2026-07-23) ────────────
// Ports the fixes from the app's scripts/queue-inspector.js. Writes are scoped
// to groups/{id}/queue and groups/{id}/albumQueue only; filled slots (real
// submissions) are never modified except for shift_dates, which only re-dates.

// Most recent 8am-Eastern unlock boundary (same math as unlockTimeET in the
// app's lib/queue.ts, copied from scripts/queue-inspector.js).
function unlockTimeET(ts, dayOffset = 0) {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })
    .format(new Date(ts)).split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d + dayOffset, 13));
  const easternHour = parseInt(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false })
      .format(probe),
    10,
  ) % 24;
  return Date.UTC(y, m - 1, d + dayOffset, 8 + (13 - easternHour), 0, 0);
}
function recentUnlock(now = Date.now()) {
  const today = unlockTimeET(now);
  return today <= now ? today : unlockTimeET(now, -1);
}

async function queueAction(body) {
  const { groupId, queue, action } = body ?? {};
  if (typeof groupId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(groupId)) {
    const e = new Error('Invalid groupId'); e.statusCode = 400; throw e;
  }
  if (queue !== 'queue' && queue !== 'albumQueue') {
    const e = new Error("queue must be 'queue' or 'albumQueue'"); e.statusCode = 400; throw e;
  }

  const groupSnap = await db.collection('groups').doc(groupId).get();
  if (!groupSnap.exists) { const e = new Error('Group not found'); e.statusCode = 404; throw e; }
  const memberOrder = groupSnap.data().memberOrder ?? [];

  const isAlbum = queue === 'albumQueue';
  const unit = isAlbum ? WEEK_MS : DAY_MS;
  const key = isAlbum ? 'album' : 'song';
  const idFor = (pos) => (isAlbum ? `${groupId}_album_${pos}` : `${groupId}_${pos}`);
  const col = db.collection('groups').doc(groupId).collection(queue);
  const now = Date.now();

  const all = (await col.get()).docs
    .map((d) => ({ ref: d.ref, docId: d.id, ...d.data() }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  if (action === 'skip_missed') {
    const missed = all.filter((e) => e[key] == null && (toMillis(e.availableAt) ?? 0) + unit <= now);
    if (missed.length === 0) return { message: 'No missed slots — nothing to skip' };
    const batch = db.batch();
    missed.forEach((e) => batch.delete(e.ref));
    await batch.commit();
    return { message: `Skipped (deleted) ${missed.length} missed empty slot(s): pos ${missed.map((e) => e.position).join(', ')}` };
  }

  if (action === 'delete_slot') {
    const { slotId } = body;
    if (typeof slotId !== 'string' || slotId.length > 256) {
      const e = new Error('Invalid slotId'); e.statusCode = 400; throw e;
    }
    const target = all.find((e) => e.docId === slotId);
    if (!target) { const e = new Error('Slot not found'); e.statusCode = 404; throw e; }
    if (target[key] != null) {
      const e = new Error('Refusing to delete a filled slot — it holds a real submission');
      e.statusCode = 400; throw e;
    }
    await target.ref.delete();
    return { message: `Deleted empty slot pos ${target.position} (${target.submittedBy ?? 'unowned'})` };
  }

  if (action === 'shift_dates') {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 60) {
      const e = new Error('days must be a non-zero number between -60 and 60'); e.statusCode = 400; throw e;
    }
    if (all.length === 0) return { message: 'No entries to shift' };
    const shiftMs = Math.round(days * DAY_MS);
    const batch = db.batch();
    all.forEach((e) => batch.update(e.ref, { availableAt: (toMillis(e.availableAt) ?? 0) + shiftMs }));
    await batch.commit();
    return { message: `Shifted ${all.length} entries by ${days > 0 ? '+' : ''}${days} day(s)` };
  }

  if (action === 'rebuild') {
    const N = memberOrder.length;
    if (N === 0) return { message: 'Group has no members — nothing to do' };
    const filled = all.filter((e) => e[key] != null); // already sorted by position

    // New cycle starts strictly after the last real submission, never in the past.
    const todayUnlock = recentUnlock(now);
    const maxFilledDate = filled.length
      ? Math.max(...filled.map((e) => toMillis(e.availableAt) ?? 0))
      : todayUnlock - unit;
    const firstDate = Math.max(todayUnlock, maxFilledDate + unit);

    // Continue rotation from the last submitter so no member doubles at the seam.
    const lastFilled = filled.length ? filled[filled.length - 1].submittedBy : null;
    const lastIdx = lastFilled ? memberOrder.indexOf(lastFilled) : -1;
    const startIdx = lastIdx === -1 ? 0 : (lastIdx + 1) % N;

    // Renumber filled to contiguous 0..f-1, then a fresh memberOrder cycle.
    const target = [];
    filled.forEach((e, i) => {
      const { ref, docId, ...data } = e;
      target.push({ pos: i, data: { ...data, position: i, id: idFor(i) } });
    });
    for (let j = 0; j < N; j++) {
      const pos = filled.length + j;
      const entry = {
        id: idFor(pos), groupId, position: pos,
        submittedBy: memberOrder[(startIdx + j) % N],
        listenedBy: [], createdAt: now, availableAt: firstDate + j * unit,
      };
      entry[key] = null;
      target.push({ pos, data: entry });
    }
    const targetMax = target.length - 1;

    // Sets cover 0..targetMax; deletes cover everything above — never the same doc.
    const batch = db.batch();
    target.forEach((t) => batch.set(col.doc(idFor(t.pos)), t.data));
    all.filter((e) => e.position > targetMax).forEach((e) => batch.delete(e.ref));
    await batch.commit();
    return { message: `Compacted: kept ${filled.length} ${key}(s) at 0..${Math.max(0, filled.length - 1)}, rebuilt ${N}-slot memberOrder buffer at ${filled.length}..${targetMax}` };
  }

  const e = new Error(`Unknown action '${action}'`); e.statusCode = 400; throw e;
}

// ─── Firebase Analytics (GA4) ───────────────────────────────────────────────
// The app logs events via @react-native-firebase/analytics; they land in the
// project's Google Analytics property, not Firestore. Read them with the GA4
// Data API using a token minted from the same service account. Requires the SA
// email to be granted Viewer on the GA property (Admin → Property access
// management) — until then this endpoint reports configured:false.

const { JWT } = require('google-auth-library');
let gaJwt = null;
function gaToken() {
  if (!gaJwt) {
    gaJwt = new JWT({
      email: sa.client_email,
      key: sa.private_key,
      scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
    });
  }
  return gaJwt.getAccessToken().then((r) => r.token);
}

async function gaFetch(url, body) {
  const token = await gaToken();
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error?.message || `GA API ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Property discovery (cached 1h): first GA4 property the SA can see.
let gaProperty = { value: null, at: 0 };
async function findGaProperty() {
  if (gaProperty.value && Date.now() - gaProperty.at < 3600000) return gaProperty.value;
  const json = await gaFetch('https://analyticsadmin.googleapis.com/v1beta/accountSummaries');
  const props = (json.accountSummaries ?? []).flatMap((a) => a.propertySummaries ?? []);
  if (props.length === 0) return null;
  gaProperty = {
    value: { id: props[0].property, name: props[0].displayName ?? props[0].property },
    at: Date.now(),
  };
  return gaProperty.value;
}

async function apiAnalytics() {
  let prop;
  try {
    prop = await findGaProperty();
  } catch (err) {
    if (err.status === 403 || err.status === 401) {
      return { configured: false, serviceAccountEmail: sa.client_email,
        reason: `GA API refused the service account (${err.status}). Grant it Viewer on the property.` };
    }
    throw err;
  }
  if (!prop) {
    return { configured: false, serviceAccountEmail: sa.client_email,
      reason: 'The service account can see no Google Analytics property.' };
  }

  const base = `https://analyticsdata.googleapis.com/v1beta/${prop.id}`;
  const [daily, events, realtime] = await Promise.all([
    gaFetch(`${base}:runReport`, {
      dateRanges: [{ startDate: '6daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'date' }],
      metrics: [{ name: 'activeUsers' }, { name: 'eventCount' }],
      orderBys: [{ dimension: { dimensionName: 'date' } }],
    }),
    gaFetch(`${base}:runReport`, {
      dateRanges: [{ startDate: '6daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'eventName' }],
      metrics: [{ name: 'eventCount' }, { name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
      limit: 25,
    }),
    // Realtime = last 30 min; shows life within minutes of setup, while
    // standard reports can lag 24-48h.
    gaFetch(`${base}:runRealtimeReport`, {
      dimensions: [{ name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
    }).catch(() => null),
  ]);

  const rows = (r) => r?.rows ?? [];
  return {
    configured: true,
    property: prop,
    daily: rows(daily).map((r) => ({
      date: r.dimensionValues[0].value,                      // YYYYMMDD
      activeUsers: Number(r.metricValues[0].value),
      eventCount: Number(r.metricValues[1].value),
    })),
    events: rows(events).map((r) => ({
      name: r.dimensionValues[0].value,
      count: Number(r.metricValues[0].value),
      users: Number(r.metricValues[1].value),
    })),
    realtime: realtime == null ? null : {
      events: rows(realtime).map((r) => ({
        name: r.dimensionValues[0].value,
        count: Number(r.metricValues[0].value),
      })),
      total: rows(realtime).reduce((a, r) => a + Number(r.metricValues[0].value), 0),
    },
  };
}

// Album artwork for daily picks (their Firestore docs carry no albumArt).
// Spotify's public oEmbed endpoint needs no auth; thumbnails cached in memory.
const artworkCache = new Map();
async function apiArtwork(searchParams) {
  const id = searchParams.get('id');
  if (!id || !/^[A-Za-z0-9]{1,64}$/.test(id)) return { thumbnail: null };
  if (artworkCache.has(id)) return artworkCache.get(id);
  try {
    const trackUrl = `https://open.spotify.com/track/${id}`;
    const res = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`);
    if (!res.ok) return { thumbnail: null };
    const json = await res.json();
    const out = { thumbnail: json.thumbnail_url || null };
    artworkCache.set(id, out);
    return out;
  } catch {
    return { thumbnail: null };
  }
}

// ─── HTTP server ────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT, 10) || 4600;
const HOST = '127.0.0.1';

const ROUTES = {
  '/api/summary': apiSummary,
  '/api/daily-picks': apiDailyPicks,
  '/api/bracket': apiBracket,
  '/api/soundbyte': apiSoundbyte,
  '/api/users': apiUsers,
  '/api/artwork': apiArtwork,
  '/api/functions': apiFunctions,
  '/api/groups': apiGroups,
  '/api/analytics': apiAnalytics,
};

// App logo, read (never written) from the main app repo; 404 if absent.
const LOGO_PATH = path.join(__dirname, '..', 'Music-Daily', 'assets', 'logo-mark.png');

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    // Read from disk per request so edits show on reload.
    fs.readFile(path.join(__dirname, 'public', 'index.html'), (err, html) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Failed to read public/index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    return;
  }

  if (url.pathname === '/api/queue-action') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 10240) { req.destroy(); }
    });
    req.on('end', async () => {
      try {
        const result = await queueAction(JSON.parse(raw || '{}'));
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        console.error('/api/queue-action failed:', err.message);
        sendJson(res, err.statusCode || 500, { error: err.message || String(err) });
      }
    });
    return;
  }

  if (url.pathname === '/logo.png') {
    fs.readFile(LOGO_PATH, (err, buf) => {
      if (err) { sendJson(res, 404, { error: 'Not found' }); return; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' });
      res.end(buf);
    });
    return;
  }

  const handler = ROUTES[url.pathname];
  if (handler) {
    try {
      sendJson(res, 200, await handler(url.searchParams));
    } catch (err) {
      console.error(`${url.pathname} failed:`, err);
      sendJson(res, 500, { error: err.message || String(err) });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Music Daily admin dashboard: http://${HOST}:${PORT}`);
});
