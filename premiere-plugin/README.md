# GitVid — Premiere Pro Extension

CEP panel that runs **inside** Premiere Pro. Appears under
**Window > Extensions > GitVid** (macOS) or **Window > Extensions > GitVid** (Windows).

## What it does

| Button | Action |
|--------|--------|
| **Commit + share** | Reads the active sequence's video clips, posts to the backend as a new commit. Other Premiere instances pointed at the same backend see it immediately. |
| **Refresh** | Reloads the commit list from the backend. |
| **Pull main** | Fetches the merged main timeline from the backend, logs to ExtendScript console. (Full re-create of clips in Premiere is a post-hackathon TODO.) |
| **Reset --hard** | Wipes the entire repo on the backend. Double-confirmed (alert + type "reset"). |
| Click a commit | Merges that commit into main. |
| Shift-click a commit | Checkout — sets main to that commit's snapshot. History preserved. |

## Install (macOS)

1. **Enable CEP debug mode** (required because the panel isn't signed):

   ```bash
   # CEP 11 (Premiere 2022+)
   defaults write com.adobe.CSXS.11 PlayerDebugMode 1
   # Earlier versions: also run for 9 and 10
   defaults write com.adobe.CSXS.10 PlayerDebugMode 1
   defaults write com.adobe.CSXS.9  PlayerDebugMode 1
   ```

2. **Symlink (or copy) this folder** into Premiere's extensions dir:

   ```bash
   mkdir -p ~/Library/Application\ Support/Adobe/CEP/extensions/
   ln -s "$PWD" ~/Library/Application\ Support/Adobe/CEP/extensions/com.gitvid.panel
   ```

   Use the absolute path to `premiere-plugin/` for `$PWD`.

3. **Restart Premiere Pro.**

4. Open it: **Window > Extensions > GitVid**. The panel docks like any other Premiere panel.

## Install (Windows)

1. Enable debug mode in the registry:

   ```
   HKEY_CURRENT_USER\Software\Adobe\CSXS.11  →  PlayerDebugMode = 1  (REG_SZ)
   ```

2. Copy/symlink the `premiere-plugin/` folder to:

   ```
   %APPDATA%\Adobe\CEP\extensions\com.gitvid.panel
   ```

3. Restart Premiere. **Window > Extensions > GitVid**.

## Use

1. Start backend in another terminal:

   ```bash
   cd /path/to/RIT
   npm start
   ```

2. Open Premiere, open any project with a sequence.
3. Open the GitVid panel (**Window > Extensions > GitVid**).
4. Set author name. Hit **Commit + share**.
5. Other Premiere users pointed at the same backend URL see your commit when they hit **Refresh**.

## Sharing across machines

For a real demo with two laptops:

- Run the backend on one machine, expose via [ngrok](https://ngrok.com) or local IP.
- Both Premiere panels set the **Backend** field to the public URL.
- Set `API_KEY` in the backend's `.env` and the panel will prompt for it on first request.

## Files

- `CSXS/manifest.xml` — CEP manifest (declares panel + Premiere host + sizes)
- `index.html` — panel UI
- `main.js` — panel logic (commit, merge, checkout, reset, pull)
- `CSInterface.js` — minimal Adobe CEP shim (replace with official for production)
- `jsx/host.jsx` — ExtendScript that reads Premiere's sequence

## Limitations (hackathon scope)

- **Video tracks only.** Audio/effects tracks not serialized yet.
- **Pull doesn't reconstruct clips in Premiere** — logs to ExtendScript console only.
  Real apply needs `projectItem` import via `app.project.importFiles` + `sequence.videoTracks[i].insertClip()`.
- **No conflict resolution UI in panel.** Conflicts are skipped by default
  (backend supports `resolutions` param but UI doesn't surface it yet).
- **No branches.** Single `main` only.

## Outside-Premiere preview

Open `index.html` in Chrome to dev the panel UI. `CSInterface.js` falls back
to a stub that returns an error from `evalScript` — panel still renders so you
can iterate on layout/CSS without Premiere open.
