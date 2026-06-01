# GitVid Backend

Git-style version control for video timelines. Backend API only (frontend later).

See `DESIGN.md` for the full plan.

## Run

```bash
npm install
npm start         # http://localhost:3000
npm run seed      # populate repo.json with demo commits
```

## Endpoints

| Method | Path                  | Body                                                  | Returns |
|--------|-----------------------|-------------------------------------------------------|---------|
| GET    | /api/health           | —                                                     | health check |
| GET    | /api/repo             | —                                                     | full repo state |
| GET    | /api/timeline         | —                                                     | current main timeline |
| GET    | /api/commits          | —                                                     | commit log |
| GET    | /api/commits/:id      | —                                                     | one commit |
| POST   | /api/commit           | `{ author, message, timeline: Clip[] }`               | new commit |
| POST   | /api/merge/preview    | `{ commit_id }`                                       | merge plan (no mutation) |
| POST   | /api/merge            | `{ commit_id, resolutions: { [clip_id]: choice } }`   | merge result |
| POST   | /api/reset            | —                                                     | wipes repo |

`choice` is `'incoming'` | `'main'` | `'skip'` (default `'skip'`).

## Data model

```ts
Clip   = { id, name, start_sec, duration_sec, color, owner }
Commit = { id, author, message, timestamp, parent, timeline_snapshot: Clip[] }
Repo   = { commits: Commit[], main_timeline: Clip[], head: commit_id }
```

## Merge semantics

- Diff = clips in incoming commit not in main (by `id`).
- Two clips **conflict** if their time ranges overlap.
- Non-conflicting new clips → auto-added to main.
- Conflicting clips → require explicit resolution.
- Merge produces a new commit recording all decisions.

## Demo flow (curl)

```bash
# 1. Reset + seed
curl -X POST http://localhost:3000/api/reset
node seed.js

# 2. Inspect
curl http://localhost:3000/api/repo | jq

# 3. Preview Bob's merge (grab his commit id from /api/commits)
BOB=$(curl -s http://localhost:3000/api/commits | jq -r '.commits[] | select(.author=="bob") | .id')
curl -X POST http://localhost:3000/api/merge/preview \
  -H 'Content-Type: application/json' \
  -d "{\"commit_id\":\"$BOB\"}" | jq

# 4. Execute merge
curl -X POST http://localhost:3000/api/merge \
  -H 'Content-Type: application/json' \
  -d "{\"commit_id\":\"$BOB\"}" | jq
```

## Security

- `helmet` HTTP security headers
- CORS allowlist (set `CORS_ORIGINS` in `.env`)
- Body size cap (default 512 KB)
- Per-IP + per-API-key rate limits (IPv6-safe via `ipKeyGenerator`)
- Strict zod schemas — reject unexpected fields, type/length/range caps
- `Content-Type` enforcement on writes
- Optional `API_KEY` env gates all write endpoints (constant-time compare)
- Atomic write-then-rename for `repo.json`
- Generic error handler — no stack leakage

Copy `.env.example` → `.env`, fill in `API_KEY` for production.
See `SECURITY_REVIEW.md` for the full audit.

## Smoke test

```bash
bash test-hardening.sh
```

## Files

- `server.js`           — Express server, endpoints + merge logic + hardening
- `seed.js`             — demo data
- `repo.json`           — auto-created persistence (gitignored)
- `DESIGN.md`           — product + scope doc
- `SECURITY_REVIEW.md`  — senior-level security/code review report
- `test-hardening.sh`   — smoke test of security layers
- `.env.example`        — config template (copy to `.env`)
- `package.json`        — deps: express, cors, helmet, express-rate-limit, zod, dotenv
# RIT
