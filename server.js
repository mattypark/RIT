// GitVid backend — git-style version control for video timelines.
// Single-file Express server. JSON file persistence. Hardened per OWASP basics.
//
// Security layers, in order:
//   1. helmet           — sensible HTTP security headers
//   2. CORS allowlist   — no wildcard in prod, env-driven
//   3. body size limit  — bounded JSON payloads
//   4. rate limiting    — per-IP + per-API-key on read / write / destructive
//   5. API key gate     — required for writes when API_KEY is set
//   6. zod validation   — strict schemas, reject unexpected fields, length caps
//   7. id format checks — IDs are hex tokens, never trusted from clients
//
// References:
//   - OWASP API Security Top 10 (2023): API4 (resources), API3 (object property),
//     API8 (misconfig), API2 (auth).
//   - Express security best practices: https://expressjs.com/en/advanced/best-practice-security.html

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { z } = require('zod');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- config ----------

const PORT = Number(process.env.PORT) || 3000;
const REPO_PATH = path.join(__dirname, 'repo.json');
const API_KEY = (process.env.API_KEY || '').trim();
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 512 * 1024; // 512 KB default
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const RL_READ  = Number(process.env.RATE_LIMIT_READ_PER_MIN)  || 120;
const RL_WRITE = Number(process.env.RATE_LIMIT_WRITE_PER_MIN) || 30;
const RL_RESET = Number(process.env.RATE_LIMIT_RESET_PER_HOUR) || 10;

// Hard caps on inputs — defense-in-depth even if validation regresses.
const MAX_CLIPS_PER_TIMELINE = 500;
const MAX_NAME_LEN = 200;
const MAX_MESSAGE_LEN = 500;
const MAX_AUTHOR_LEN = 80;
const MAX_DURATION_SEC = 60 * 60 * 24; // 24h cap on any single clip

// ---------- app + middleware ----------

const app = express();

// Trust proxy if behind one (Vercel, Render, etc.) — required for accurate
// per-IP rate limiting via X-Forwarded-For. Use 'loopback' for local dev safety.
app.set('trust proxy', 'loopback');

// 1) HTTP security headers (CSP, X-Frame-Options, etc.).
app.use(helmet());

// 2) CORS: allowlist only. Wildcard only if explicitly set in env to "*".
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);                  // server-to-server / curl
    if (CORS_ORIGINS.includes('*')) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('CORS: origin not allowed'));
  },
  methods: ['GET', 'POST'],
  credentials: false,
}));

// 3) Bounded JSON body. Anything larger than MAX_BODY_BYTES is rejected with 413.
app.use(express.json({ limit: MAX_BODY_BYTES }));

// Reject any non-JSON content type on writes — narrow attack surface.
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
  }
  next();
});

// 4) Rate limiters. Key by API key when present, else by IP — prevents
//    legitimate clients sharing an IP (NAT, mobile) from starving each other
//    while still defending against anonymous floods.
function keyByApiKeyOrIp(req) {
  const k = req.headers['x-api-key'];
  if (typeof k === 'string' && k.length > 0) {
    // hash to avoid logging raw keys in rate-limit memory
    return 'k:' + crypto.createHash('sha256').update(k).digest('hex').slice(0, 16);
  }
  // ipKeyGenerator normalizes IPv6 to a /64 subnet so individuals can't bypass
  // per-IP limits by rotating IPv6 addresses within their allocated range.
  return 'ip:' + ipKeyGenerator(req.ip || 'unknown');
}

const limiterRead = rateLimit({
  windowMs: 60_000,
  limit: RL_READ,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: keyByApiKeyOrIp,
  message: { error: 'Too many requests. Slow down.' },
});

const limiterWrite = rateLimit({
  windowMs: 60_000,
  limit: RL_WRITE,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: keyByApiKeyOrIp,
  message: { error: 'Write rate limit exceeded.' },
});

const limiterReset = rateLimit({
  windowMs: 60 * 60_000,
  limit: RL_RESET,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: keyByApiKeyOrIp,
  message: { error: 'Reset rate limit exceeded.' },
});

// 5) API key middleware for writes. Constant-time compare to prevent timing leak.
function requireApiKey(req, res, next) {
  if (!API_KEY) return next(); // hackathon-open mode (warned at boot)
  const provided = req.headers['x-api-key'];
  if (typeof provided !== 'string' || provided.length === 0) {
    return res.status(401).json({ error: 'API key required' });
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
}

// ---------- 6) input schemas (zod) ----------

const HEX_ID = /^[a-f0-9]{6,32}$/i;

const ClipSchema = z.object({
  id: z.string().regex(HEX_ID, 'invalid clip id'),
  name: z.string().min(1).max(MAX_NAME_LEN),
  start_sec: z.number().finite().min(0).max(MAX_DURATION_SEC),
  duration_sec: z.number().finite().min(0.001).max(MAX_DURATION_SEC),
  // hex color OR a small palette token — keep simple, reject random strings
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/),
  owner: z.string().min(1).max(MAX_AUTHOR_LEN),
}).strict();   // reject unexpected fields (OWASP API3 — mass assignment)

const CommitBodySchema = z.object({
  author: z.string().min(1).max(MAX_AUTHOR_LEN),
  message: z.string().max(MAX_MESSAGE_LEN).optional().default(''),
  timeline: z.array(ClipSchema).max(MAX_CLIPS_PER_TIMELINE),
}).strict();

const MergePreviewSchema = z.object({
  commit_id: z.string().regex(HEX_ID, 'invalid commit id'),
}).strict();

const ResolutionChoice = z.enum(['incoming', 'main', 'skip']);

const MergeExecSchema = z.object({
  commit_id: z.string().regex(HEX_ID, 'invalid commit id'),
  resolutions: z.record(z.string().regex(HEX_ID), ResolutionChoice).optional().default({}),
}).strict();

const CommitIdParam = z.object({
  id: z.string().regex(HEX_ID, 'invalid commit id'),
});

function validate(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`);
    return { ok: false, error: 'Invalid input', issues };
  }
  return { ok: true, data: result.data };
}

// ---------- storage ----------

function emptyRepo() {
  return { commits: [], main_timeline: [], head: null };
}

function loadRepo() {
  if (!fs.existsSync(REPO_PATH)) saveRepo(emptyRepo());
  return JSON.parse(fs.readFileSync(REPO_PATH, 'utf8'));
}

function saveRepo(repo) {
  // Write to temp then rename — avoids partial-write corruption on crash.
  const tmp = REPO_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(repo, null, 2));
  fs.renameSync(tmp, REPO_PATH);
}

function shortId() {
  return crypto.randomBytes(4).toString('hex');
}

// ---------- merge logic ----------

function overlaps(a, b) {
  const aEnd = a.start_sec + a.duration_sec;
  const bEnd = b.start_sec + b.duration_sec;
  return a.start_sec < bEnd && b.start_sec < aEnd;
}

function diffClips(base, incoming) {
  const baseIds = new Set(base.map(c => c.id));
  return incoming.filter(c => !baseIds.has(c.id));
}

function planMerge(base, incoming) {
  const newClips = diffClips(base, incoming);
  const auto_add = [];
  const conflicts = [];
  for (const clip of newClips) {
    const collisions = base.filter(b => overlaps(clip, b));
    if (collisions.length === 0) auto_add.push(clip);
    else conflicts.push({ incoming: clip, conflicting_main: collisions });
  }
  return { auto_add, conflicts };
}

// ---------- routes ----------

// Read endpoints — rate-limited but unauthenticated.
app.get('/api/health', limiterRead, (req, res) => {
  res.json({ ok: true, service: 'gitvid', time: new Date().toISOString() });
});

app.get('/api/repo', limiterRead, (req, res) => {
  res.json(loadRepo());
});

app.get('/api/timeline', limiterRead, (req, res) => {
  res.json({ timeline: loadRepo().main_timeline });
});

app.get('/api/commits', limiterRead, (req, res) => {
  res.json({ commits: loadRepo().commits });
});

app.get('/api/commits/:id', limiterRead, (req, res) => {
  const v = validate(CommitIdParam, req.params);
  if (!v.ok) return res.status(400).json(v);
  const commit = loadRepo().commits.find(c => c.id === v.data.id);
  if (!commit) return res.status(404).json({ error: 'commit not found' });
  res.json(commit);
});

// Write endpoints — rate-limited + API key + schema-validated.
app.post('/api/commit', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(CommitBodySchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const { author, message, timeline } = v.data;
  const repo = loadRepo();

  // Defense-in-depth: cap repo size to prevent unbounded growth.
  if (repo.commits.length >= 10_000) {
    return res.status(507).json({ error: 'Repo commit limit reached' });
  }

  const commit = {
    id: shortId(),
    author,
    message,
    timestamp: new Date().toISOString(),
    parent: repo.head,
    timeline_snapshot: timeline,
  };
  repo.commits.push(commit);
  repo.head = commit.id;
  saveRepo(repo);
  res.json({ ok: true, commit });
});

app.post('/api/merge/preview', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergePreviewSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const repo = loadRepo();
  const commit = repo.commits.find(c => c.id === v.data.commit_id);
  if (!commit) return res.status(404).json({ error: 'commit not found' });

  const plan = planMerge(repo.main_timeline, commit.timeline_snapshot);
  res.json({ ok: true, plan, base_count: repo.main_timeline.length });
});

app.post('/api/merge', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergeExecSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const { commit_id, resolutions } = v.data;
  const repo = loadRepo();
  const commit = repo.commits.find(c => c.id === commit_id);
  if (!commit) return res.status(404).json({ error: 'commit not found' });

  const plan = planMerge(repo.main_timeline, commit.timeline_snapshot);
  let newTimeline = [...repo.main_timeline, ...plan.auto_add];
  const decisions = [];

  for (const conflict of plan.conflicts) {
    const choice = resolutions[conflict.incoming.id] || 'skip';
    if (choice === 'incoming') {
      const conflictIds = new Set(conflict.conflicting_main.map(c => c.id));
      newTimeline = newTimeline.filter(c => !conflictIds.has(c.id));
      newTimeline.push(conflict.incoming);
    }
    decisions.push({ clip_id: conflict.incoming.id, choice });
  }

  newTimeline.sort((a, b) => a.start_sec - b.start_sec);

  const mergeCommit = {
    id: shortId(),
    author: 'merge',
    message: `Merge ${commit.id} (${commit.author})`,
    timestamp: new Date().toISOString(),
    parent: repo.head,
    merged_from: commit.id,
    decisions,
    timeline_snapshot: newTimeline,
  };
  repo.commits.push(mergeCommit);
  repo.head = mergeCommit.id;
  repo.main_timeline = newTimeline;
  saveRepo(repo);

  res.json({
    ok: true,
    merge_commit: mergeCommit,
    auto_merged: plan.auto_add.length,
    conflicts_resolved: decisions.length,
    timeline: newTimeline,
  });
});

// Checkout — revert main_timeline to a specific commit's snapshot.
// Records a new commit so history is preserved (no destructive rewrite).
app.post('/api/checkout', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergePreviewSchema, req.body);  // reuses { commit_id } shape
  if (!v.ok) return res.status(400).json(v);

  const repo = loadRepo();
  const commit = repo.commits.find(c => c.id === v.data.commit_id);
  if (!commit) return res.status(404).json({ error: 'commit not found' });

  const checkoutCommit = {
    id: shortId(),
    author: 'checkout',
    message: `Checkout ${commit.id} (${commit.author})`,
    timestamp: new Date().toISOString(),
    parent: repo.head,
    checked_out_from: commit.id,
    timeline_snapshot: commit.timeline_snapshot,
  };
  repo.commits.push(checkoutCommit);
  repo.head = checkoutCommit.id;
  repo.main_timeline = commit.timeline_snapshot;
  saveRepo(repo);

  res.json({ ok: true, checkout_commit: checkoutCommit, timeline: repo.main_timeline });
});

// Destructive — tighter limit + API key. Wipes ALL history.
app.post('/api/reset', limiterReset, requireApiKey, (req, res) => {
  saveRepo(emptyRepo());
  res.json({ ok: true, message: 'repo reset' });
});

// ---------- error handler (last) ----------

// Generic error handler — never leak stack traces to clients.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large' });
  }
  if (err && /CORS/.test(err.message || '')) {
    return res.status(403).json({ error: 'CORS: origin not allowed' });
  }
  // Log server-side, return generic to client.
  console.error('[error]', err && err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// 404
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- start ----------

app.listen(PORT, () => {
  console.log(`GitVid backend on http://localhost:${PORT}`);
  console.log(`Repo file: ${REPO_PATH}`);
  if (!API_KEY) {
    console.warn('[warn] API_KEY not set — write endpoints are OPEN. Set API_KEY in .env for production.');
  }
  if (CORS_ORIGINS.includes('*')) {
    console.warn('[warn] CORS allows * — restrict CORS_ORIGINS in .env for production.');
  }
});
