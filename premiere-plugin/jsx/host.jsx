// RIT ExtendScript host — runs inside Premiere Pro.
// Provides functions the CEP panel can call via CSInterface.evalScript().
//
// Premiere's DOM:
//   app.project.activeSequence       — current sequence
//   sequence.videoTracks[i].clips[j] — TrackItem objects
//   clip.start.ticks / end.ticks     — time in ticks (254016000000 / sec)
//   clip.projectItem.name            — clip name

#target premierepro

var TICKS_PER_SECOND = 254016000000;

function _ticksToSec(ticks) {
    // ticks is a string from ExtendScript; convert carefully.
    return Number(ticks) / TICKS_PER_SECOND;
}

function _colorForOwner(owner) {
    // Stable color from owner name hash — same author = same color.
    var palette = ['#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#9b5de5', '#f49cbb'];
    var h = 0;
    for (var i = 0; i < owner.length; i++) h = (h * 31 + owner.charCodeAt(i)) & 0xffff;
    return palette[h % palette.length];
}

function _shortId(seed) {
    // Deterministic short id from seed string — same clip in same position = same id.
    var h = 5381;
    for (var i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) & 0xffffffff;
    var hex = (h >>> 0).toString(16);
    while (hex.length < 8) hex = '0' + hex;
    return hex;
}

/**
 * Serialize active sequence into RIT Clip[] JSON.
 * Returns JSON string (panel parses it).
 */
function gv_exportSequence(owner) {
    if (!owner) owner = 'unknown';
    var seq = app.project.activeSequence;
    if (!seq) return JSON.stringify({ error: 'No active sequence' });

    var clips = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
            var clip = track.clips[c];
            var start = _ticksToSec(clip.start.ticks);
            var end   = _ticksToSec(clip.end.ticks);
            var name  = (clip.projectItem && clip.projectItem.name) ? clip.projectItem.name : ('Clip ' + (c + 1));
            clips.push({
                id: _shortId(owner + '|' + t + '|' + name + '|' + start.toFixed(3)),
                name: name,
                start_sec: start,
                duration_sec: Math.max(0.001, end - start),
                color: _colorForOwner(owner),
                owner: owner,
                track: t
            });
        }
    }
    return JSON.stringify({ ok: true, sequence: seq.name, clips: clips });
}

/**
 * Read the current sequence name (used by panel to show context).
 */
function gv_currentSequenceName() {
    var seq = app.project.activeSequence;
    return seq ? seq.name : '';
}

/**
 * Read the current Premiere project (name + path) — used by panel to
 * scope repos per-project. If no project is open, returns { error: ... }.
 */
function gv_projectInfo() {
    try {
        var proj = app.project;
        if (!proj) return JSON.stringify({ error: 'No project open' });
        var name = proj.name || 'Untitled';
        var path = '';
        try { path = proj.path || ''; } catch (e) { path = ''; }
        return JSON.stringify({ ok: true, name: name, path: path });
    } catch (e) {
        return JSON.stringify({ error: String(e) });
    }
}

/**
 * Apply pulled timeline back into Premiere.
 * MVP: log to console + return summary. Real apply (creating clips from media)
 * is post-hackathon — requires importing source media + insertClip API.
 */
function gv_applyTimeline(jsonStr) {
    try {
        var data = JSON.parse(jsonStr);
        var seq = app.project.activeSequence;
        if (!seq) return JSON.stringify({ error: 'No active sequence' });
        // Log to ExtendScript console for now. Hackathon scope.
        $.writeln('[RIT] Pulled ' + (data.clips ? data.clips.length : 0) + ' clips for ' + seq.name);
        return JSON.stringify({ ok: true, pulled: data.clips ? data.clips.length : 0 });
    } catch (e) {
        return JSON.stringify({ error: String(e) });
    }
}
