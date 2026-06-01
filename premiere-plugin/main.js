// RIT panel logic.
// Bridges HTML UI <-> ExtendScript host (Premiere) <-> backend API.
//
// Per-project repos: each Premiere project file = own RIT repository.
// We derive a stable project_id from the project path (or name if unsaved).

(function () {
  var cs = new CSInterface();

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    body: document.body,
    backend: $('backend'),
    author: $('author'),
    message: $('message'),
    commits: $('commits'),
    log: $('log'),
    status: $('status'),
    repoName: $('repo-name'),
    repoMeta: $('repo-meta'),
    repoCard: $('repo-card'),
    btnInit: $('btn-init'),
    btnCommit: $('btn-commit'),
    btnRefresh: $('btn-refresh'),
    btnPull: $('btn-pull'),
    btnReset: $('btn-reset'),
    btnReconnect: $('btn-reconnect'),
    btnForget: $('btn-forget'),
  };

  // Per-panel session state.
  var state = {
    projectName: '',
    projectPath: '',
    projectId: null,        // hex string sent to backend
    repoExists: false,
    selectedCommit: null,   // commit id selected for Reset --hard
  };

  // Restore persisted prefs (backend URL, name).
  try {
    if (localStorage.rit_backend) els.backend.value = localStorage.rit_backend;
    if (localStorage.rit_author)  els.author.value  = localStorage.rit_author;
    if (localStorage.rit_apikey)  window.__rit_api_key = localStorage.rit_apikey;
  } catch (e) {}

  function log(msg, cls) {
    var line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    var span = document.createElement('div');
    if (cls) span.className = cls;
    span.textContent = line;
    els.log.appendChild(span);
    els.log.scrollTop = els.log.scrollHeight;
  }
  function setStatus(msg) { els.status.textContent = msg; }
  function setBodyState(s) { els.body.setAttribute('data-state', s); }

  function backendUrl() {
    var v = (els.backend.value || '').trim().replace(/\/+$/, '');
    try { localStorage.rit_backend = v; } catch (e) {}
    return v;
  }
  function author() {
    var v = (els.author.value || '').trim();
    try { localStorage.rit_author = v; } catch (e) {}
    return v;
  }

  function evalAsync(script) {
    return new Promise(function (resolve) {
      cs.evalScript(script, function (result) { resolve(result); });
    });
  }

  // ---------- project id derivation ----------

  // Stable 32-char hex id from a string. Uses SubtleCrypto (available in CEP's Chromium).
  async function hashHex(input) {
    var buf = new TextEncoder().encode(input);
    var hash = await crypto.subtle.digest('SHA-256', buf);
    var arr = Array.from(new Uint8Array(hash));
    return arr.map(function (b) { return b.toString(16).padStart(2, '0'); }).join('').slice(0, 32);
  }

  async function deriveProjectId(name, path) {
    // Prefer path (stable across renames); fall back to name with prefix to namespace.
    var seed = path && path.length ? ('path:' + path) : ('name:' + (name || 'untitled'));
    return await hashHex(seed);
  }

  // Inline ExtendScript using a simple delimiter (no JSON dependency in
  // ExtendScript). Returns "OK\x01<name>\x01<path>" or "ERR\x01<reason>".
  var PROJECT_INFO_JSX =
    '(function(){' +
      'try{' +
        'if(typeof app==="undefined")return "ERR\\u0001app undefined";' +
        'var p=app.project;' +
        'if(!p)return "ERR\\u0001no project";' +
        'var n="Untitled";try{n=String(p.name||"Untitled")}catch(e1){}' +
        'var pa="";try{pa=String(p.path||"")}catch(e2){pa=""}' +
        'return "OK\\u0001"+n+"\\u0001"+pa;' +
      '}catch(e){' +
        'return "ERR\\u0001"+(e&&e.toString?e.toString():"unknown");' +
      '}' +
    '})()';

  async function loadProjectInfo() {
    var raw = await evalAsync(PROJECT_INFO_JSX);
    log('host raw: ' + (raw === '' ? '<empty>' : raw), 'warn');
    if (raw == null || raw === '' || raw === 'EvalScript error.' || raw === 'undefined') {
      return { error: 'ExtendScript returned nothing. Restart Premiere.' };
    }
    var parts = String(raw).split('\u0001');
    if (parts[0] === 'OK') {
      return { ok: true, name: parts[1] || 'Untitled', path: parts[2] || '' };
    }
    if (parts[0] === 'ERR') {
      return { error: parts[1] || 'unknown ExtendScript error' };
    }
    return { error: 'Unrecognized host response: ' + raw };
  }

  // ---------- api ----------

  async function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (window.__rit_api_key) headers['x-api-key'] = window.__rit_api_key;
    Object.assign(headers, opts.headers || {});
    var res = await fetch(backendUrl() + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    var json = await res.json().catch(function () { return { error: 'Non-JSON response' }; });
    if (!res.ok) {
      if (res.status === 401) {
        var k = prompt('Backend requires API key. Paste it:');
        if (k) {
          window.__rit_api_key = k.trim();
          try { localStorage.rit_apikey = window.__rit_api_key; } catch (e) {}
          return api(path, opts);
        }
      }
      var err = new Error(json.error || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  function requireProjectId() {
    if (!state.projectId) throw new Error('No project loaded');
    return state.projectId;
  }

  // ---------- bootstrap ----------

  async function boot() {
    setStatus('Reading project from Premiere…');
    var info = await loadProjectInfo();
    if (info.error) {
      setBodyState('no-project');
      els.repoName.textContent = 'No project open';
      els.repoMeta.textContent = info.error;
      setStatus('Open a Premiere project to continue.');
      log('No active project: ' + info.error, 'warn');
      return;
    }
    state.projectName = info.name;
    state.projectPath = info.path;
    state.projectId = await deriveProjectId(info.name, info.path);

    log('Project: ' + info.name + (info.path ? ' (' + info.path + ')' : ' (unsaved)'));

    await checkRepo();
  }

  async function checkRepo() {
    setStatus('Checking repository…');
    els.repoName.textContent = state.projectName;
    els.repoMeta.textContent = 'id ' + state.projectId.slice(0, 8) + '…';

    try {
      var listResp = await api('/api/repos');
      var found = (listResp.repos || []).find(function (r) { return r.project_id === state.projectId; });
      if (found) {
        state.repoExists = true;
        els.repoCard.classList.remove('missing');
        els.btnInit.style.display = 'none';
        els.repoMeta.textContent = found.commit_count + ' commits · id ' + state.projectId.slice(0, 8) + '…';
        setBodyState('ready');
        setStatus('Repository ready.');
        refreshCommits();
      } else {
        state.repoExists = false;
        els.repoCard.classList.add('missing');
        els.btnInit.style.display = '';
        els.repoMeta.textContent = 'No repository yet for this project.';
        setBodyState('no-repo');
        setStatus('No repository — create one to start.');
      }
    } catch (e) {
      setStatus('Cannot reach backend. Check Settings ⚙.');
      log('Backend error: ' + e.message, 'err');
    }
  }

  // ---------- actions ----------

  async function doInit() {
    if (!state.projectId) { log('No project to initialize.', 'err'); return; }
    setStatus('Creating repository…');
    els.btnInit.disabled = true;
    try {
      var resp = await api('/api/repos/init', {
        method: 'POST',
        body: { project_id: state.projectId, name: state.projectName },
      });
      log('Repository created: ' + resp.repo.name + (resp.existed ? ' (already existed)' : ''), 'ok');
      await checkRepo();
    } catch (e) {
      log('Init failed: ' + e.message, 'err');
      setStatus('Init failed.');
    } finally {
      els.btnInit.disabled = false;
    }
  }

  // Inline ExtendScript to read active sequence's clips. Delimiter format:
  //   OK\u0001<seqName>\u0002<name>\u0001<start>\u0001<dur>\u0001<track>\u0002...
  // or ERR\u0001<reason>. No JSON dependency in ExtendScript.
  var EXPORT_JSX =
    '(function(){' +
      'try{' +
        'if(typeof app==="undefined")return "ERR\\u0001app undefined";' +
        'var p=app.project;if(!p)return "ERR\\u0001no project";' +
        'var s=p.activeSequence;' +
        'if(!s)return "ERR\\u0001No active sequence (open one in Premiere)";' +
        'var T=254016000000;' +
        'var sn="sequence";try{sn=String(s.name||"sequence")}catch(eN){}' +
        'var out="OK\\u0001"+sn;' +
        'var vt=s.videoTracks;' +
        'var nt=vt.numTracks;' +
        'for(var t=0;t<nt;t++){' +
          'var tr=vt[t];' +
          'var ni=tr.clips.numItems;' +
          'for(var c=0;c<ni;c++){' +
            'var cl=tr.clips[c];' +
            'var st=Number(cl.start.ticks)/T;' +
            'var en=Number(cl.end.ticks)/T;' +
            'var nm="Clip "+(c+1);' +
            'try{if(cl.projectItem&&cl.projectItem.name)nm=String(cl.projectItem.name)}catch(eC){}' +
            'nm=nm.replace(/[\\u0001\\u0002]/g,"_");' +
            'out+="\\u0002"+nm+"\\u0001"+st+"\\u0001"+(en-st)+"\\u0001"+t;' +
          '}' +
        '}' +
        'return out;' +
      '}catch(e){return "ERR\\u0001"+(e&&e.toString?e.toString():"unknown")}' +
    '})()';

  // Stable color for an owner (hash → palette).
  function colorForOwner(owner) {
    var palette = ['#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#9b5de5', '#f49cbb'];
    var h = 0;
    for (var i = 0; i < owner.length; i++) h = (h * 31 + owner.charCodeAt(i)) & 0xffff;
    return palette[h % palette.length];
  }
  // Deterministic short id (djb2) — same seed = same id.
  function shortId(seed) {
    var h = 5381;
    for (var i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) & 0xffffffff;
    var hex = (h >>> 0).toString(16);
    while (hex.length < 8) hex = '0' + hex;
    return hex;
  }

  async function exportSequence() {
    var owner = author() || 'unknown';
    var raw = await evalAsync(EXPORT_JSX);
    log('export raw: ' + (raw === '' ? '<empty>' : raw.slice(0, 200)), 'warn');
    if (raw == null || raw === '' || raw === 'EvalScript error.' || raw === 'undefined') {
      return { error: 'ExtendScript returned nothing. Open a sequence and try again.' };
    }
    var parts = String(raw).split('\u0002');
    var head = parts[0].split('\u0001');
    if (head[0] === 'ERR') return { error: head[1] || 'unknown ExtendScript error' };
    if (head[0] !== 'OK') return { error: 'Unrecognized host response: ' + raw };
    var sequence = head[1] || 'sequence';
    var clips = [];
    for (var i = 1; i < parts.length; i++) {
      var f = parts[i].split('\u0001');
      var name = f[0] || 'Clip';
      var start = parseFloat(f[1]) || 0;
      var dur = parseFloat(f[2]) || 0.001;
      var track = parseInt(f[3], 10) || 0;
      clips.push({
        id: shortId(owner + '|' + track + '|' + name + '|' + start.toFixed(3)),
        name: name,
        start_sec: start,
        duration_sec: Math.max(0.001, dur),
        color: colorForOwner(owner),
        owner: owner,
        track: track,
      });
    }
    return { ok: true, sequence: sequence, clips: clips };
  }

  async function doCommit() {
    if (!state.repoExists) { setStatus('Create a repository first.'); return; }
    if (!author()) { setStatus('Set your name first.'); return; }
    setStatus('Reading sequence from Premiere…');
    var exp = await exportSequence();
    if (exp.error) { log('Export error: ' + exp.error, 'err'); setStatus('Export failed.'); return; }
    log('Exported ' + exp.clips.length + ' clips from "' + exp.sequence + '"', 'ok');

    setStatus('Committing…');
    try {
      var resp = await api('/api/commit', {
        method: 'POST',
        body: {
          project_id: requireProjectId(),
          author: author(),
          message: (els.message.value || '').trim() || ('update from ' + author()),
          timeline: exp.clips.map(function (c) {
            return { id: c.id, name: c.name, start_sec: c.start_sec,
                     duration_sec: c.duration_sec, color: c.color, owner: c.owner,
                     track: (typeof c.track === 'number' ? c.track : 0) };
          }),
        },
      });
      log('Commit ' + resp.commit.id + ' by ' + resp.commit.author, 'ok');
      els.message.value = '';
      setStatus('Committed ' + resp.commit.id);
      refreshCommits();
    } catch (e) {
      log('Commit failed: ' + e.message, 'err');
      setStatus('Commit failed.');
    }
  }

  async function refreshCommits() {
    if (!state.repoExists) return;
    setStatus('Loading commits…');
    try {
      var resp = await api('/api/commits?project_id=' + encodeURIComponent(requireProjectId()));
      renderCommits(resp.commits);
      setStatus(resp.commits.length + ' commits.');
      // refresh count in repo meta too
      els.repoMeta.textContent = resp.commits.length + ' commits · id ' + state.projectId.slice(0, 8) + '…';
    } catch (e) {
      log('Refresh failed: ' + e.message, 'err');
      setStatus('Cannot reach backend.');
    }
  }

  function renderCommits(commits) {
    els.commits.innerHTML = '';
    if (!commits.length) {
      els.commits.innerHTML = '<div class="meta" style="padding:8px">No commits yet. Hit Commit.</div>';
      return;
    }
    commits.slice().reverse().forEach(function (c) {
      var d = document.createElement('div');
      d.className = 'commit';
      d.innerHTML =
        '<div><span class="author">' + escapeHtml(c.author) + '</span> ' +
        '<span class="meta">' + c.id + '</span></div>' +
        '<div>' + escapeHtml(c.message || '(no message)') + '</div>' +
        '<div class="meta">' + new Date(c.timestamp).toLocaleString() +
        ' · ' + (c.timeline_snapshot ? c.timeline_snapshot.length : 0) + ' clips</div>';
      if (c.id === state.selectedCommit) d.classList.add('selected');
      d.addEventListener('click', function () {
        state.selectedCommit = (state.selectedCommit === c.id) ? null : c.id;
        renderCommits(commits); // re-render to reflect highlight
        setStatus(state.selectedCommit
          ? 'Selected ' + state.selectedCommit + ' — press Reset --hard to roll back.'
          : 'Selection cleared.');
      });
      els.commits.appendChild(d);
    });
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, function (ch) {
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch];
    });
  }

  async function mergeCommit(commit_id) {
    if (!confirm('Merge commit ' + commit_id + ' into main?')) return;
    setStatus('Merging…');
    try {
      var resp = await api('/api/merge', {
        method: 'POST',
        body: { project_id: requireProjectId(), commit_id: commit_id },
      });
      log('Merged: ' + resp.auto_merged + ' auto, ' + resp.conflicts_resolved + ' conflicts', 'ok');
      setStatus('Merge complete. Applying to Premiere…');
      refreshCommits();
      doPull();
    } catch (e) {
      log('Merge failed: ' + e.message, 'err');
      setStatus('Merge failed.');
    }
  }

  async function checkoutCommit(commit_id) {
    if (!confirm('Checkout ' + commit_id + '?\nThis sets main to that commit\'s snapshot. History is preserved.')) return;
    setStatus('Checking out…');
    try {
      var resp = await api('/api/checkout', {
        method: 'POST',
        body: { project_id: requireProjectId(), commit_id: commit_id },
      });
      log('Checked out ' + commit_id + ' as ' + resp.checkout_commit.id, 'ok');
      setStatus('Checkout complete.');
      refreshCommits();
      doPull();
    } catch (e) {
      log('Checkout failed: ' + e.message, 'err');
      setStatus('Checkout failed.');
    }
  }

  // Inline ExtendScript: mutate the active sequence to match a clip list.
  // Wipes clips on every track touched (plus V0), then inserts pulled clips by
  // matching projectItem.name. Returns: OK\u0001<ins>\u0001<rem>\u0001<skip>[\u0001<errs>]
  function buildApplyJsx(clips) {
    var payload = clips.map(function (c) {
      var nm = String(c.name || '').replace(/[\u0001\u0002]/g, '_');
      var t = (typeof c.track === 'number' && c.track >= 0) ? c.track : 0;
      return nm + '\u0001' + (c.start_sec || 0) + '\u0001' + (c.duration_sec || 0) + '\u0001' + t;
    }).join('\u0002');
    var payloadLiteral = JSON.stringify(payload);
    return (
      '(function(){' +
        'try{' +
          'if(typeof app==="undefined")return "ERR\\u0001app undefined";' +
          'var s=app.project.activeSequence;' +
          'if(!s)return "ERR\\u0001No active sequence (open one in Premiere)";' +
          'var payload=' + payloadLiteral + ';' +
          'var rec=payload.length?payload.split("\\u0002"):[];' +
          'var map={};' +
          'function walk(it){' +
            'try{' +
              'if(it&&it.name)map[String(it.name)]=it;' +
              'if(it&&it.children&&it.children.numItems){' +
                'for(var i=0;i<it.children.numItems;i++)walk(it.children[i]);' +
              '}' +
            '}catch(eW){}' +
          '}' +
          'walk(app.project.rootItem);' +
          // Wipe EVERY video track — reset/pull is full timeline replacement.
          'var removed=0;' +
          'var nVT=s.videoTracks.numTracks;' +
          'for(var t=0;t<nVT;t++){' +
            'var tr2=s.videoTracks[t];' +
            'var n=tr2.clips.numItems;' +
            'for(var k=n-1;k>=0;k--){' +
              'try{tr2.clips[k].remove(false,true);removed++}catch(eR){}' +
            '}' +
          '}' +
          'var inserted=0;var skipped=0;var errs=[];' +
          'var TPS=254016000000;' +
          'for(var r2=0;r2<rec.length;r2++){' +
            'if(!rec[r2])continue;' +
            'var ff=rec[r2].split("\\u0001");' +
            'var nm=ff[0];var st=parseFloat(ff[1])||0;var tk2=parseInt(ff[3],10)||0;' +
            'var pi=map[nm];' +
            'if(!pi){skipped++;errs.push("no media: "+nm);continue}' +
            'if(tk2>=s.videoTracks.numTracks){skipped++;errs.push("no track "+tk2);continue}' +
            'try{' +
              'var tm=new Time();tm.ticks=String(Math.round(st*TPS));' +
              's.videoTracks[tk2].insertClip(pi,tm);' +
              'inserted++;' +
            '}catch(eI){skipped++;errs.push(nm+": "+eI.toString())}' +
          '}' +
          'return "OK\\u0001"+inserted+"\\u0001"+removed+"\\u0001"+skipped+(errs.length?"\\u0001"+errs.join("; "):"");' +
        '}catch(e){return "ERR\\u0001"+(e&&e.toString?e.toString():"unknown")}' +
      '})()'
    );
  }

  async function applyClipsToPremiere(clips) {
    var raw = await evalAsync(buildApplyJsx(clips || []));
    log('apply raw: ' + (raw === '' ? '<empty>' : String(raw).slice(0, 200)), 'warn');
    if (raw == null || raw === '' || raw === 'EvalScript error.' || raw === 'undefined') {
      return { error: 'ExtendScript returned nothing.' };
    }
    var parts = String(raw).split('\u0001');
    if (parts[0] === 'ERR') return { error: parts[1] || 'unknown' };
    if (parts[0] !== 'OK')  return { error: 'Unrecognized: ' + raw };
    return {
      ok: true,
      inserted: parseInt(parts[1], 10) || 0,
      removed:  parseInt(parts[2], 10) || 0,
      skipped:  parseInt(parts[3], 10) || 0,
      errs:     parts[4] || '',
    };
  }

  async function doPull() {
    if (!state.repoExists) { setStatus('Create a repository first.'); return; }
    setStatus('Pulling main timeline…');
    try {
      var resp = await api('/api/timeline?project_id=' + encodeURIComponent(requireProjectId()));
      var clips = resp.timeline || resp.clips || (Array.isArray(resp) ? resp : []);
      var result = await applyClipsToPremiere(clips);
      if (result.error) { log('Pull apply failed: ' + result.error, 'err'); setStatus('Pull failed.'); return; }
      log('Pulled into Premiere: ' + result.inserted + ' inserted, ' + result.removed + ' removed, ' + result.skipped + ' skipped', 'ok');
      if (result.errs) log('  ' + result.errs, 'warn');
      setStatus('Pull complete.');
    } catch (e) {
      log('Pull failed: ' + e.message, 'err');
      setStatus('Pull failed.');
    }
  }

  async function doReset() {
    if (!state.selectedCommit) {
      setStatus('Click a commit first, then press Reset --hard.');
      log('No commit selected. Click one in the list to choose where to reset.', 'warn');
      return;
    }
    var target = state.selectedCommit;
    if (!confirm('RESET --HARD to commit ' + target + '?\n\nThis drops every commit AFTER it and overwrites your Premiere timeline.')) return;
    setStatus('Resetting to ' + target + '…');
    try {
      var resp = await api('/api/reset-to-commit', {
        method: 'POST',
        body: { project_id: requireProjectId(), commit_id: target },
      });
      log('HEAD reset to ' + resp.head + ' (' + resp.dropped + ' commits dropped)', 'warn');
      state.selectedCommit = null;
      await refreshCommits();
      var apply = await applyClipsToPremiere(resp.timeline || []);
      if (apply.error) log('Apply failed: ' + apply.error, 'err');
      else log('Premiere updated: ' + apply.inserted + ' in, ' + apply.removed + ' out', 'ok');
      setStatus('Reset complete.');
    } catch (e) {
      log('Reset failed: ' + e.message, 'err');
      setStatus('Reset failed.');
    }
  }

  // ---------- wiring ----------

  els.btnInit.addEventListener('click', doInit);
  els.btnCommit.addEventListener('click', doCommit);
  els.btnRefresh.addEventListener('click', refreshCommits);
  els.btnPull.addEventListener('click', doPull);
  els.btnReset.addEventListener('click', doReset);
  els.btnReconnect.addEventListener('click', function () { boot(); });
  els.btnForget.addEventListener('click', function () {
    if (!confirm('Forget repo link? You can re-create or re-link by reopening this project.')) return;
    state.repoExists = false;
    setBodyState('no-repo');
    els.btnInit.style.display = '';
    setStatus('Repo link forgotten (server data not deleted).');
  });

  boot();
})();
