// Seed the repo with demo data so the live demo has something to merge.
// Run: node seed.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_PATH = path.join(__dirname, 'repo.json');
const id = () => crypto.randomBytes(4).toString('hex');

const aliceClips = [
  { id: id(), name: 'Cold open', start_sec: 0, duration_sec: 30, color: '#ff6b6b', owner: 'alice' },
  { id: id(), name: 'Title card', start_sec: 30, duration_sec: 15, color: '#ffd93d', owner: 'alice' },
  { id: id(), name: 'Interview A',   start_sec: 45, duration_sec: 120, color: '#6bcb77', owner: 'alice' },
];

const bobClips = [
  { id: id(), name: 'B-roll forest', start_sec: 200, duration_sec: 45, color: '#4d96ff', owner: 'bob' },
  { id: id(), name: 'Outro',         start_sec: 250, duration_sec: 30, color: '#9b5de5', owner: 'bob' },
];

const now = () => new Date().toISOString();

const aliceCommit = {
  id: id(),
  author: 'alice',
  message: 'intro + interview',
  timestamp: now(),
  parent: null,
  timeline_snapshot: aliceClips,
};

const bobCommit = {
  id: id(),
  author: 'bob',
  message: 'b-roll + outro',
  timestamp: now(),
  parent: aliceCommit.id,
  timeline_snapshot: [...aliceClips, ...bobClips],
};

const repo = {
  commits: [aliceCommit, bobCommit],
  main_timeline: aliceClips,  // main has alice's commit applied
  head: aliceCommit.id,
};

fs.writeFileSync(REPO_PATH, JSON.stringify(repo, null, 2));
console.log('Seeded repo with 2 commits:');
console.log(`  ${aliceCommit.id} alice — ${aliceCommit.message}`);
console.log(`  ${bobCommit.id} bob   — ${bobCommit.message}`);
console.log(`Main timeline: ${repo.main_timeline.length} clips (alice's)`);
console.log(`Try: curl -X POST http://localhost:3000/api/merge -H 'Content-Type: application/json' -d '{"commit_id":"${bobCommit.id}"}'`);
