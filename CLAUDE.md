# Music Daily — Admin Dashboard

Standalone local Web UI that monitors the Music Daily app (Daily Picks, Bracket,
Soundbyte, Users) by reading Firestore directly with firebase-admin.

The main app repo lives at `../Music-Daily` — treat it as READ-ONLY reference.
Never modify files there. Firestore access is read-only with ONE deliberate
exception (approved 2026-07-23): queue-edit actions on
`groups/{id}/queue` and `groups/{id}/albumQueue` only (skip missed, rebuild
buffer, shift dates, delete an empty slot — mirroring the app's
`scripts/queue-inspector.js` fixes, via `POST /api/queue-action`). Everything
else stays strictly read-only; never widen the write surface without asking.

**Start here:** `SPEC.md` contains the complete build spec — Firestore data
model (collections, doc shapes, day-key rules), service-account auth pattern,
server API design, and UI requirements. It was produced from a full recon of
the app repo on 2026-07-22; verify against `../Music-Daily/functions/src/index.ts`
if anything looks stale.

Run: `npm start` → http://localhost:4600 (once built).
Credentials: `./credentials/serviceAccount.json` (or reuse
`../Music-Daily/credentials/serviceAccount.json`). Never commit credentials.
