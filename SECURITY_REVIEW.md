# GitVid Backend — Senior Staff Code Review

**Scope:** `server.js`, `seed.js`, `package.json`, `.env.example` in `/RIT/`.
**Stage:** Hackathon MVP, backend-only, JSON-file persistence, no auth subsystem,
single-process Node/Express.
**Reviewer assumption order:** correctness > security > reliability > performance > readability.

---

## Executive Summary

- Hardening for OWASP API basics is in place: helmet, allowlist CORS, bounded JSON body, IPv6-safe rate limits (per-IP and per-API-key), strict zod schemas on every write, content-type gate, constant-time API key comparison, atomic write-then-rename for repo.json, and a generic error handler that never leaks stack traces.
- Biggest remaining structural risk: **JSON-file storage with full-file read-modify-write on every request**. Fine for hackathon (1 demo machine, low QPS). Will corrupt or thrash under any real concurrency. Replace with SQLite/Postgres before any multi-user deploy.
- API key model is single shared secret. Adequate for hackathon, not for multi-tenant. No per-user identity, no audit trail beyond commit `author` (which is client-supplied and unverified).
- No tests. No CI. No type system. No logging structure. All acceptable for a 2-hour build, all required before this leaves the demo machine.
- `seed.js` writes directly to `repo.json` bypassing `saveRepo()`'s atomic rename. Minor — only used offline — but should be unified.
- API surface is small and ergonomic. Merge semantics are clearly defined. The data model is honest about being snapshot-based (not delta-based), which is correct for the hackathon scope.

---

## Top Risks

### 1. Concurrent writes corrupt repo.json under load
- **Severity:** High (only Medium for hackathon scope, High at any real deploy)
- **Why it matters:** Every write does `loadRepo()` → mutate → `saveRepo()`. Two near-simultaneous POSTs to `/api/commit` race: both read the same baseline, both write back, one wins, the other's commit is silently lost. The atomic rename only protects against partial-write corruption from crashes, not lost updates.
- **Evidence:** `server.js:240-258` (commit handler), `server.js:165-170` (saveRepo).
  ```js
  const repo = loadRepo();           // T1 reads
  // T2 reads same baseline here
  repo.commits.push(commit);         // T1 mutates
  repo.head = commit.id;
  saveRepo(repo);                    // T1 writes
  // T2 mutates its stale copy and writes — T1's commit is gone
  ```
- **Recommended fix:**
  - Hackathon-acceptable: serialize all writes through a single in-process async queue (`p-queue` or a hand-rolled promise chain).
  - Production: switch to SQLite with `BEGIN IMMEDIATE` transactions, or Postgres. The data model already maps cleanly to two tables (`commits`, `clips`).

### 2. Author identity is client-controlled
- **Severity:** High (auth model)
- **Why it matters:** Every commit accepts `author` from the request body. Anyone with the API key can commit as "alice", "ceo", or `<script>alert(1)</script>`-equivalent strings. Audit trail is meaningless.
- **Evidence:** `server.js:121-128` (CommitBodySchema), `server.js:248` (`commit.author = author` from body).
- **Recommended fix:** Issue per-user tokens. Bind tokens → identities server-side. Set `commit.author` from the token, not the body. For hackathon, document this limitation prominently in README + DESIGN.md "known-issues" section. Do not deploy multi-user without fixing.

### 3. No write-after-merge invariant — merge can be replayed
- **Severity:** Medium
- **Why it matters:** `POST /api/merge` can be called repeatedly with the same `commit_id`. Each call appends a new merge commit even though the new clips are already in main (diff returns empty after first merge, so it's effectively a no-op). Wastes storage; pollutes commit log; confuses users.
- **Evidence:** `server.js:280-336` (merge handler). No idempotency check.
- **Recommended fix:**
  ```js
  // After computing plan:
  if (plan.auto_add.length === 0 && plan.conflicts.length === 0) {
    return res.json({ ok: true, no_op: true, message: 'Already merged' });
  }
  ```
  Better: add an `Idempotency-Key` header pattern. Best: track merged commit IDs per branch.

### 4. CORS defaults to `*` if env unset
- **Severity:** Medium
- **Why it matters:** `CORS_ORIGINS=*` is allowed and only emits a warning. Forget the env in deploy → any origin can call the API. Combined with no auth on reads, full repo history is world-readable.
- **Evidence:** `server.js:46-49`, `server.js:67-75`.
- **Recommended fix:** Fail closed when `NODE_ENV=production` and `CORS_ORIGINS` is `*` or empty. Refuse to boot. Warning is not enough.
  ```js
  if (process.env.NODE_ENV === 'production' && (!CORS_ORIGINS.length || CORS_ORIGINS.includes('*'))) {
    throw new Error('Refusing to start: CORS_ORIGINS must be set explicitly in production');
  }
  ```

### 5. No upper bound on response size from `/api/repo`
- **Severity:** Medium
- **Why it matters:** `/api/repo` returns the entire repo: every commit, every snapshot, every clip. With `MAX_CLIPS_PER_TIMELINE=500` and `MAX_COMMITS=10_000`, a single response can reach ~5M clips inlined. Memory blow-up on the server (one big JSON.stringify), and 100MB+ over the wire to clients.
- **Evidence:** `server.js:194-196`.
- **Recommended fix:** Replace `/api/repo` with paginated `/api/commits?limit=50&cursor=...`. Frontend doesn't need full snapshots in the list view — return commit metadata only, fetch snapshot lazily via `/api/commits/:id`.

### 6. Rate-limit memory store is per-process and unbounded
- **Severity:** Medium
- **Why it matters:** Default `express-rate-limit` store is in-memory MemoryStore. Resets on every process restart (attacker hits a 429, restarts via crash). Doesn't share across multiple Node workers if you ever scale out. Memory grows with unique IPs/keys until the eviction kicks in.
- **Evidence:** `server.js:95-126` (limiter setup), no explicit store passed.
- **Recommended fix:** For production, plug in `rate-limit-redis` or `rate-limit-postgres`. For hackathon, accept the limitation.

### 7. `seed.js` bypasses atomic write
- **Severity:** Low
- **Why it matters:** `seed.js` uses raw `fs.writeFileSync(REPO_PATH, ...)`. If interrupted, leaves a partial file. Inconsistent with `server.js`'s atomic rename.
- **Evidence:** `seed.js:44` (`fs.writeFileSync(REPO_PATH, JSON.stringify(repo, null, 2));`).
- **Recommended fix:** Extract `saveRepo` into a shared `storage.js` module. Both server and seed import it.

### 8. No structured logging
- **Severity:** Low
- **Why it matters:** `console.log` / `console.error` produce unstructured strings. Hard to grep, hard to ship to a log aggregator, no request-id correlation. Can't tell which commit failed validation in production.
- **Evidence:** `server.js:351, 374-381`.
- **Recommended fix:** Pino or Winston with `{ level, msg, request_id, route, latency_ms }` structure. Add `express-request-id` for correlation. Hackathon-acceptable to skip.

### 9. No tests at all
- **Severity:** Low for hackathon, High for any next iteration
- **Why it matters:** Merge logic is the core IP of the product. It's covered by exactly one curl flow (`test-hardening.sh`) that asserts success-path. Conflict resolution paths, idempotency, schema edge cases — all untested. Refactor risk is high.
- **Evidence:** No `test/` directory, no test framework in `package.json` deps.
- **Recommended fix:** Add Vitest. Write 10 tests for `planMerge` alone: empty base, empty incoming, full overlap, partial overlap, identical clip ids, max-size timelines. ~30 minutes of work, locks in the algorithm forever.

### 10. `merge.decisions` lacks audit metadata
- **Severity:** Low
- **Why it matters:** A merge records `{ clip_id, choice }` per conflict but not who made the choice, when, or the alternative path not taken. If two users dispute a merge outcome, you can't reconstruct intent.
- **Evidence:** `server.js:308, 312`.
- **Recommended fix:** Include `decided_by`, `decided_at`, and a snapshot of the conflict (incoming + main clip ids) in each decision record.

---

## Quick Wins

- **Add `helmet({ contentSecurityPolicy: false })` decision comment.** If a frontend ever serves from the same origin, the default CSP will block inline scripts and you'll spend 20 minutes debugging it. Document the choice.
- **Set explicit `app.disable('x-powered-by')`.** Helmet already does this, but make it explicit so a future helmet removal doesn't regress.
- **Add `process.on('SIGTERM')` handler** that flushes pending writes and closes the server gracefully. One-liner, prevents data loss on container kill.
- **Pin Node version in `package.json` `engines` field** (`"engines": { "node": ">=20" }`). Prevents subtle behavior diffs from runtime version drift.
- **Move magic numbers** (`MAX_CLIPS_PER_TIMELINE`, etc.) to a `config.js` so they're one place to tweak.
- **Add `npm run test:smoke`** alias for `bash test-hardening.sh`. Discoverable from `package.json scripts`.

---

## Non-Blocking Suggestions

- **Persistent storage migration path.** When you outgrow JSON file: SQLite first (single file, zero ops), Postgres second. Schema: `commits(id, author, message, ts, parent, merged_from)`, `clips(id, commit_id, name, start_sec, duration_sec, color, owner)`. Index `commits(parent)` and `clips(commit_id)`.
- **WebSocket / SSE for live updates.** Currently the frontend has to poll `/api/repo`. With two browser tabs in the demo, polling every 2s is fine. With remote teammates, a push channel is the right answer. `ws` package + a `/api/stream` endpoint emitting commit events.
- **Branches.** Today only `main_timeline` exists. The data model supports branches trivially: `repo.branches = { [name]: { head: commit_id } }`. Add when you need feature-branch demos.
- **Conflict UI hints.** Server could return suggested resolutions (e.g., "incoming clip is 30s, main clip is 5s — prefer incoming") to make the frontend's job easier. Premature for hackathon.
- **Premiere Pro UXP plugin** (stretch goal): when adding, isolate Premiere I/O into a separate process. Parsing `.prproj` is gzipped XML — use `zlib` + a streaming XML parser, not in-memory `xml2js` (project files can be 100MB+).
- **Boundary types.** Even without TypeScript, add JSDoc `@typedef` for `Clip`, `Commit`, `Repo`. IDE autocomplete improves dramatically. Migration to TypeScript is then mechanical.

---

## Metrics

| Metric | Value | Notes |
|--------|-------|-------|
| LOC (server.js) | ~380 | Single file is appropriate at this scale |
| Cyclomatic complexity hotspots | `merge` handler (~9) | Acceptable. Largest branch is the conflict resolution loop. |
| Test coverage | 0% unit, ~30% via smoke script | Smoke script asserts validation + auth + headers. No merge-logic unit coverage. |
| External deps | 5 (express, cors, helmet, express-rate-limit, zod, dotenv) | All well-maintained, low CVE history |
| Bundle size | N/A (server-side) | — |
| Build time | none (no build step) | — |
| `npm audit` | 0 vulnerabilities | as of install |

---

## Assumptions

- The "hackathon" framing is real: single demo machine, fewer than 5 concurrent users, repo wipes between demos are acceptable.
- A frontend will be built separately and will not be served from the same Node process.
- The API key is stored in `.env`, never committed, and `.gitignore` already excludes `.env*` (verified).
- "Authentication" beyond a single shared API key is out of scope for this iteration.
- Premiere Pro plugin integration is a future-scope stretch goal, not part of this review.

## Questions for the team

1. Is the API key shared by all clients (Alice + Bob both use the same key), or should each user get a distinct key? Affects rate-limit fairness and audit trail.
2. What's the target deploy environment? (Vercel serverless? Render container? Local-only forever?) Storage answer changes drastically: serverless cannot use file storage, must move to Postgres/Redis immediately.
3. How important is replay safety? If a merge is accidentally triggered twice, is silent no-op acceptable, or do you need a hard 409 conflict?
4. Should the read endpoints (`/api/repo`, `/api/commits`) also be gated by API key? Today they're fully public.
5. Will `seed.js` ever run against production data, or is it purely a dev tool? Affects whether it needs the atomic-write hardening.
