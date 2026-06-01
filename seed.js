// Seed the store with a demo repo so the live demo has something to merge.
// Run: node seed.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_PATH = path.join(__dirname, 'repo.json');
const id = () => crypto.randomBytes(4).toString('hex');

const DEMO_PROJECT_ID = 'demo' + crypto.createHash('sha256')
  .update('demo:hackathon')
  .digest('hex')
  .slice(0, 28);

const aliceClips = [
  { id: id(), name: 'Cold open', start_sec: 0, duration_sec: 30, color: '#ff6b6b', owner: 'alice' },
  { id: id(), name: 'Title card', start_sec: 30, duration_sec: 15, color: '#ffd93d', owner: 'alice' },
  { id: id(), name: 'Interview A', start_sec: 45, duration_sec: 120, color: '#6bcb77', owner: 'alice' },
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

const store = {
  repos: {
    [DEMO_PROJECT_ID]: {
      project_id: DEMO_PROJECT_ID,
      name: 'Demo Project',
      created: now(),
      commits: [aliceCommit, bobCommit],
      main_timeline: aliceClips,
      head: aliceCommit.id,
    },
  },
};

fs.writeFileSync(REPO_PATH, JSON.stringify(store, null, 2));
console.log('Seeded store with demo repo:');
console.log(`  project_id: ${DEMO_PROJECT_ID}`);
console.log(`  ${aliceCommit.id} alice — ${aliceCommit.message}`);
console.log(`  ${bobCommit.id} bob   — ${bobCommit.message}`);
console.log(`  Main timeline: ${aliceClips.length} clips (alice's)`);
