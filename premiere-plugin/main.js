// GitVid panel logic.
// Bridges HTML UI <-> ExtendScript host (Premiere) <-> backend API.
//
// CSInterface.evalScript runs ExtendScript in Premiere and returns a string.
// fetch() hits the GitVid backend (Express server on localhost:3000 by default).

(function () {
  var cs = new CSInterface();

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    backend: $('backend'),
    author: $('author'),
    message: $('message'),
    commits: $('commits'),
    log: $('log'),
    status: $('status'),
  };

  // Persist backend URL + author across panel reloads.
  try {
    if (localStorage.gitvid_backend) els.backend.value = localStorage.gitvid_backend;
    if (localStorage.gitvid_author)  els.author.value  = localStorage.gitvid_author;
    if (localStorage.gitvid_apikey)  window.__gv_api_key = localStorage.gitvid_apikey;
  } catch (e) { /* sandbox edge */ }

  function log(msg, cls) {
    var line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    var span = document.createElement('div');
    if (cls) span.className = cls;
    span.textContent = line;
    els.log.appendChild(span);
    els.log.scrollTop = els.log.scrollHeight;
  }
  function setStatus(msg) { els.status.textContent = msg; }

  function backendUrl() {
    var v = (els.backend.value || '').trim().replace(/\/+$/, '');
    try { localStorage.gitvid_backend = v; } catch (e) {}
    return v;
  }
  function author() {
    var v = (els.author.value || '').trim();
    try { localStorage.gitvid_author = v; } catch (e) {}
    return v;
  }

  function evalAsync(script) {
    return new Promise(function (resolve) {
      cs.evalScript(script, function (result) { resolve(result); });
    });
  }

  async function exportSequence() {
    var owner = author() || 'unknown';
    var raw = await evalAsync('gv_exportSequence(' + JSON.stringify(owner) + ')');
    try { return JSON.parse(raw); }
    catch (e) { return { error: 'Bad host response: ' + raw }; }
  }

  async function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (window.__gv_api_key) headers['x-api-key'] = window.__gv_api_key;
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
          window.__gv_api_key = k.trim();
          try { localStorage.gitvid_apikey = window.__gv_api_key; } catch (e) {}
          return api(path, opts);  // retry once
        }
      }
      throw new Error(json.error || ('HTTP ' + res.status));
    }
    return json;
  }

  async function doCommit() {
    if (!author()) { setStatus('Set an author first.'); return; }
    setStatus('Reading sequence from Premiere...');
    var exp = await exportSequence();
    if (exp.error) { log('Export error: ' + exp.error, 'err'); setStatus('Export failed.'); return; }
    log('Exported ' + exp.clips.length + ' clips from "' + exp.sequence + '"', 'ok');

    setStatus('Committing + sharing...');
    try {
      var resp = await api('/api/commit', {
        method: 'POST',
        body: {
          author: author(),
          message: (els.message.value || '').trim() || ('update from ' + author()),
          timeline: exp.clips.map(function (c) {
            return { id: c.id, name: c.name, start_sec: c.start_sec,
                     duration_sec: c.duration_sec, color: c.color, owner: c.owner };
          }),
        },
      });
      log('Commit ' + resp.commit.id + ' by ' + resp.commit.author + ' (shared)', 'ok');
      els.message.value = '';
      setStatus('Committed + shared as ' + resp.commit.id);
      refreshCommits();
    } catch (e) {
      log('Commit failed: ' + e.message, 'err');
      setStatus('Commit failed.');
    }
  }

  async function refreshCommits() {
    setStatus('Loading commits...');
    try {
      var resp = await api('/api/commits');
      renderCommits(resp.commits);
      setStatus(resp.commits.length + ' commits.');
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
      d.addEventListener('click', function (ev) {
        if (ev.shiftKey) checkoutCommit(c.id);
        else mergeCommit(c.id);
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
    setStatus('Merging...');
    try {
      var resp = await api('/api/merge', { method: 'POST', body: { commit_id: commit_id } });
      log('Merged: ' + resp.auto_merged + ' auto, ' + resp.conflicts_resolved + ' conflicts', 'ok');
      setStatus('Merge complete.');
      refreshCommits();
    } catch (e) {
      log('Merge failed: ' + e.message, 'err');
      setStatus('Merge failed.');
    }
  }

  async function checkoutCommit(commit_id) {
    if (!confirm('Checkout ' + commit_id + '?\nThis sets main to that commit\'s snapshot. History is preserved.')) return;
    setStatus('Checking out...');
    try {
      var resp = await api('/api/checkout', { method: 'POST', body: { commit_id: commit_id } });
      log('Checked out ' + commit_id + ' as ' + resp.checkout_commit.id, 'ok');
      setStatus('Checkout complete.');
      refreshCommits();
      doPull();
    } catch (e) {
      log('Checkout failed: ' + e.message, 'err');
      setStatus('Checkout failed.');
    }
  }

  async function doPull() {
    setStatus('Pulling main timeline...');
    try {
      var resp = await api('/api/timeline');
      var raw = await evalAsync('gv_applyTimeline(' + JSON.stringify(JSON.stringify(resp)) + ')');
      var data = JSON.parse(raw);
      if (data.error) { log('Pull apply failed: ' + data.error, 'err'); return; }
      log('Pulled ' + (data.pulled || 0) + ' clips into Premiere (logged to console)', 'ok');
      setStatus('Pull complete.');
    } catch (e) {
      log('Pull failed: ' + e.message, 'err');
      setStatus('Pull failed.');
    }
  }

  async function doReset() {
    var first = confirm('RESET --HARD: this wipes ALL commits and the main timeline. Cannot be undone.\n\nContinue?');
    if (!first) return;
    var typed = prompt('Type "reset" to confirm:');
    if (typed !== 'reset') { setStatus('Reset cancelled.'); return; }
    setStatus('Resetting...');
    try {
      await api('/api/reset', { method: 'POST' });
      log('Repo wiped.', 'warn');
      setStatus('Repo reset.');
      refreshCommits();
    } catch (e) {
      log('Reset failed: ' + e.message, 'err');
      setStatus('Reset failed.');
    }
  }

  $('btn-commit').addEventListener('click', doCommit);
  $('btn-refresh').addEventListener('click', refreshCommits);
  $('btn-pull').addEventListener('click', doPull);
  $('btn-reset').addEventListener('click', doReset);

  // Initial sequence-name probe.
  evalAsync('gv_currentSequenceName()').then(function (name) {
    if (name) log('Active sequence: ' + name);
    else log('No active sequence (open one in Premiere).', 'warn');
  });

  refreshCommits();
})();
