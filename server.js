// RIT backend — git-style version control for video timelines.
// Multi-repo: each Premiere project = own repo, keyed by project_id.
// JSON file persistence. Hardened per OWASP basics.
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
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 512 * 1024;
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const RL_READ  = Number(process.env.RATE_LIMIT_READ_PER_MIN)  || 120;
const RL_WRITE = Number(process.env.RATE_LIMIT_WRITE_PER_MIN) || 30;
const RL_RESET = Number(process.env.RATE_LIMIT_RESET_PER_HOUR) || 10;

const MAX_CLIPS_PER_TIMELINE = 500;
const MAX_NAME_LEN = 200;
const MAX_MESSAGE_LEN = 500;
const MAX_AUTHOR_LEN = 80;
const MAX_DURATION_SEC = 60 * 60 * 24;
const MAX_REPOS = 1000;
const MAX_PROJECT_NAME_LEN = 200;

// ---------- app + middleware ----------

const app = express();
app.set('trust proxy', 'loopback');
app.use(helmet());
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.includes('*')) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('CORS: origin not allowed'));
  },
  methods: ['GET', 'POST'],
  credentials: false,
}));
app.use(express.json({ limit: MAX_BODY_BYTES }));
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
  }
  next();
});

function keyByApiKeyOrIp(req) {
  const k = req.headers['x-api-key'];
  if (typeof k === 'string' && k.length > 0) {
    return 'k:' + crypto.createHash('sha256').update(k).digest('hex').slice(0, 16);
  }
  return 'ip:' + ipKeyGenerator(req.ip || 'unknown');
}

const limiterRead  = rateLimit({ windowMs: 60_000,        limit: RL_READ,  standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: keyByApiKeyOrIp, message: { error: 'Too many requests. Slow down.' } });
const limiterWrite = rateLimit({ windowMs: 60_000,        limit: RL_WRITE, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: keyByApiKeyOrIp, message: { error: 'Write rate limit exceeded.' } });
const limiterReset = rateLimit({ windowMs: 60 * 60_000,   limit: RL_RESET, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: keyByApiKeyOrIp, message: { error: 'Reset rate limit exceeded.' } });

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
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

// ---------- input schemas ----------

const HEX_ID = /^[a-f0-9]{6,32}$/i;
const PROJECT_ID = /^[a-f0-9]{8,64}$/i;

const ProjectIdField = z.string().regex(PROJECT_ID, 'invalid project_id');

const ClipSchema = z.object({
  id: z.string().regex(HEX_ID, 'invalid clip id'),
  name: z.string().min(1).max(MAX_NAME_LEN),
  start_sec: z.number().finite().min(0).max(MAX_DURATION_SEC),
  duration_sec: z.number().finite().min(0.001).max(MAX_DURATION_SEC),
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/),
  owner: z.string().min(1).max(MAX_AUTHOR_LEN),
  track: z.number().int().min(0).max(99).optional().default(0),
}).strict();

const InitRepoSchema = z.object({
  project_id: ProjectIdField,
  name: z.string().min(1).max(MAX_PROJECT_NAME_LEN),
}).strict();

const CommitBodySchema = z.object({
  project_id: ProjectIdField,
  author: z.string().min(1).max(MAX_AUTHOR_LEN),
  message: z.string().max(MAX_MESSAGE_LEN).optional().default(''),
  timeline: z.array(ClipSchema).max(MAX_CLIPS_PER_TIMELINE),
}).strict();

const ResolutionChoice = z.enum(['incoming', 'main', 'skip']);

const MergePreviewSchema = z.object({
  project_id: ProjectIdField,
  commit_id: z.string().regex(HEX_ID, 'invalid commit id'),
}).strict();

const MergeExecSchema = z.object({
  project_id: ProjectIdField,
  commit_id: z.string().regex(HEX_ID, 'invalid commit id'),
  resolutions: z.record(z.string().regex(HEX_ID), ResolutionChoice).optional().default({}),
}).strict();

const ResetSchema = z.object({
  project_id: ProjectIdField,
}).strict();

const ProjectIdQuery = z.object({
  project_id: ProjectIdField,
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

function emptyStore() {
  return { repos: {} };
}

function emptyRepo(project_id, name) {
  return {
    project_id,
    name,
    created: new Date().toISOString(),
    commits: [],
    main_timeline: [],
    head: null,
  };
}

function loadStore() {
  if (!fs.existsSync(REPO_PATH)) {
    saveStore(emptyStore());
    return emptyStore();
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(REPO_PATH, 'utf8'));
  } catch (e) {
    console.warn('[warn] repo.json corrupt — recreating');
    saveStore(emptyStore());
    return emptyStore();
  }
  // Migrate legacy single-repo shape into multi-repo.
  if (raw && raw.repos) return raw;
  if (raw && Array.isArray(raw.commits) && Array.isArray(raw.main_timeline)) {
    const legacy = {
      project_id: 'legacy0000000000',
      name: 'Legacy (pre-multi-repo)',
      created: new Date().toISOString(),
      commits: raw.commits,
      main_timeline: raw.main_timeline,
      head: raw.head || null,
    };
    const migrated = { repos: { [legacy.project_id]: legacy } };
    saveStore(migrated);
    return migrated;
  }
  return emptyStore();
}

function saveStore(store) {
  const tmp = REPO_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, REPO_PATH);
}

function getRepo(store, project_id) {
  return store.repos[project_id] || null;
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

app.get('/api/health', limiterRead, (req, res) => {
  res.json({ ok: true, service: 'rit', time: new Date().toISOString() });
});

// List all repos (summaries only).
app.get('/api/repos', limiterRead, (req, res) => {
  const store = loadStore();
  const list = Object.values(store.repos).map(r => ({
    project_id: r.project_id,
    name: r.name,
    created: r.created,
    commit_count: r.commits.length,
    head: r.head,
  }));
  res.json({ repos: list });
});

// Create a repo for a project. Idempotent: returns existing if already there.
app.post('/api/repos/init', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(InitRepoSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const store = loadStore();
  if (Object.keys(store.repos).length >= MAX_REPOS && !store.repos[v.data.project_id]) {
    return res.status(507).json({ error: 'Repo limit reached' });
  }
  if (store.repos[v.data.project_id]) {
    return res.json({ ok: true, repo: store.repos[v.data.project_id], existed: true });
  }
  const repo = emptyRepo(v.data.project_id, v.data.name);
  store.repos[v.data.project_id] = repo;
  saveStore(store);
  res.json({ ok: true, repo, existed: false });
});

// Get one repo's full state.
app.get('/api/repo', limiterRead, (req, res) => {
  const v = validate(ProjectIdQuery, req.query);
  if (!v.ok) return res.status(400).json(v);
  const repo = getRepo(loadStore(), v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  res.json(repo);
});

app.get('/api/timeline', limiterRead, (req, res) => {
  const v = validate(ProjectIdQuery, req.query);
  if (!v.ok) return res.status(400).json(v);
  const repo = getRepo(loadStore(), v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  res.json({ timeline: repo.main_timeline });
});

app.get('/api/commits', limiterRead, (req, res) => {
  const v = validate(ProjectIdQuery, req.query);
  if (!v.ok) return res.status(400).json(v);
  const repo = getRepo(loadStore(), v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  res.json({ commits: repo.commits });
});

app.post('/api/commit', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(CommitBodySchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const { project_id, author, message, timeline } = v.data;
  const store = loadStore();
  const repo = getRepo(store, project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found — initialize first' });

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
  saveStore(store);
  res.json({ ok: true, commit });
});

app.post('/api/merge/preview', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergePreviewSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const store = loadStore();
  const repo = getRepo(store, v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  const commit = repo.commits.find(c => c.id === v.data.commit_id);
  if (!commit) return res.status(404).json({ error: 'commit not found' });

  const plan = planMerge(repo.main_timeline, commit.timeline_snapshot);
  res.json({ ok: true, plan, base_count: repo.main_timeline.length });
});

app.post('/api/merge', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergeExecSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const { project_id, commit_id, resolutions } = v.data;
  const store = loadStore();
  const repo = getRepo(store, project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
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
  saveStore(store);

  res.json({
    ok: true,
    merge_commit: mergeCommit,
    auto_merged: plan.auto_add.length,
    conflicts_resolved: decisions.length,
    timeline: newTimeline,
  });
});

app.post('/api/checkout', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergePreviewSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const store = loadStore();
  const repo = getRepo(store, v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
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
  saveStore(store);

  res.json({ ok: true, checkout_commit: checkoutCommit, timeline: repo.main_timeline });
});

// Reset wipes ONE repo's commits + timeline. Repo itself remains.
app.post('/api/reset-to-commit', limiterWrite, requireApiKey, (req, res) => {
  const v = validate(MergePreviewSchema, req.body);
  if (!v.ok) return res.status(400).json(v);
  const store = loadStore();
  const repo = getRepo(store, v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  const idx = repo.commits.findIndex(c => c.id === v.data.commit_id);
  if (idx === -1) return res.status(404).json({ error: 'commit not found' });
  const target = repo.commits[idx];
  const dropped = repo.commits.length - (idx + 1);
  repo.commits = repo.commits.slice(0, idx + 1);
  repo.head = target.id;
  repo.main_timeline = target.timeline_snapshot;
  saveStore(store);
  res.json({ ok: true, head: target.id, dropped, timeline: repo.main_timeline });
});

app.post('/api/reset', limiterReset, requireApiKey, (req, res) => {
  const v = validate(ResetSchema, req.body);
  if (!v.ok) return res.status(400).json(v);

  const store = loadStore();
  const repo = getRepo(store, v.data.project_id);
  if (!repo) return res.status(404).json({ error: 'repo not found' });

  repo.commits = [];
  repo.main_timeline = [];
  repo.head = null;
  saveStore(store);
  res.json({ ok: true, message: 'repo reset' });
});

// ---------- error handler ----------

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large' });
  }
  if (err && /CORS/.test(err.message || '')) {
    return res.status(403).json({ error: 'CORS: origin not allowed' });
  }
  console.error('[error]', err && err.message);
  res.status(500).json({ error: 'Internal server error' });
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => {
  console.log(`RIT backend on http://localhost:${PORT}`);
  console.log(`Repo file: ${REPO_PATH}`);
  if (!API_KEY) {
    console.warn('[warn] API_KEY not set — write endpoints are OPEN. Set API_KEY in .env for production.');
  }
  if (CORS_ORIGINS.includes('*')) {
    console.warn('[warn] CORS allows * — restrict CORS_ORIGINS in .env for production.');
  }
});
