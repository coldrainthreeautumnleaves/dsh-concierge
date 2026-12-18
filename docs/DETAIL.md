# Maintenance center

Settings → Maintenance center is split into six tabs: **Update** (app version, updates, the auto-update switch, safe mode, the update channel and launch at sign-in), **Plugins** (installed list, search, update / rollback / enable / uninstall; the lower half holds the tools: GitHub sources, install from npm, the GitHub token and folder shortcuts), **Appearance** (theme, skin, brand colour, font size, transparency, grain, background and live wallpapers, typewriter), **Memory** (prompt templates, custom prompts, global memory, injection preview, automatic memory, knowledge base, index and health check), **Image generation** (bring your own OpenAI-compatible endpoint and let the model draw in the conversation) and **Performance** (FPS, long tasks, degrade switches, offscreen skipping and the refresh-rate cap).

Versioning follows the size of the change, not a per-commit rule: a batch of user-visible bug fixes bumps the patch digit, a whole new feature or user-visible new functionality bumps the minor digit (patch back to 0). Each digit only goes up to 9 and then carries (`0.38.9` → `0.39.0`). A `feat` commit can sit unreleased; nothing is released until it has been verified in the real app. The changelog lives in `CHANGELOG.md` at the repo root.

## What it checks

- **App**: reads `app-update.yml` from the installed desktop app's `resources` directory, follows the generic update feed it names (for example `https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml`) and compares the feed's `version` with the installed app version. When a new version exists, the desktop card shows **Check again / Update / Cancel**: Update calls the shell's own updater (`window.dshDesktop.updates.open()`), and the panel itself never opens a window; Cancel only hides the card until the next check. The Web surface has no native updater and falls back to the download page. The card also links to the GitHub releases page for a manual download.
- **npm plugins**: asks the plugin manager's `listVersions` for the installed registry copy, using the same registry and compatibility checks the plugin manager uses.
- **GitHub plugins**: for a plugin installed from a Git repository, asks GitHub for the latest release tag (falling back to tags), resolves the tag to a full commit, and compares that version with the installed one.

## Updating

The **Update** button calls the plugin manager's `updateBundle`, so pnpm, the compatibility check, rollback of a failed installation and the restart outcome are owned by the plugin manager. A registry plugin updates to the exact newer version. A GitHub plugin updates to the Git spec that pins the resolved commit. The page reports when a restart is required.

**Update all** runs the same operation for every plugin that reports an update and is not ignored, one at a time.

**Auto-update** is off by default. The switch is stored on the Host in `~/.dsh/update-center/auto.json` (missing or unreadable means off); the page reads it through the Host API and writes it back there, so it is not a browser-local setting. While it is on, the Host runs the same update operation on its own timer (first pass 90 seconds after start, then every 30 minutes), whether or not the page is open. Ignored versions are skipped.

When a batch update finishes (auto-update or **Update all**), a result banner appears at the top of the page: one row per plugin with its version change and **Updated / Failed**, plus a hint to restart DSH. **Got it** dismisses it. The banner lives in the frame-wide overlay, so it survives closing the settings page until dismissed.

A single update uses the same top popup: with a restart it reads "Update finished — restart required" with a **Restart app** button; without one it reads "Update finished" with a **Reload UI** button. The detail names the plugin and its new version, and **Got it** dismisses it.

A detected update is announced as the same top banner, never as a popup: **Update available** with the version change and **Update / Got it**; only pressing Update enters the desktop shell's own update flow.

The app itself is only shown as updatable when the desktop shell reports an update (a newer feed/mirror version alone does not count), and only then does the Update button call the shell's updater.

Once the app update starts downloading, the top banner switches to a progress state: **Downloading update** with the version and percentage, and a 3px progress bar along the banner's bottom edge (light track, brand fill). Installing/starting shows a looping animation instead of a percentage, and the banner disappears when the phase ends.

Each npm-installed plugin row also has a **Rollback** button that lists every published version on the mirror (up to 100, current version marked); **Install** switches to that version. Rollback removes and reinstalls the package (the manager's update API only accepts newer versions) and restores the previous version if the install fails. GitHub plugins roll back to any of up to 100 tags; local directory and tarball installs have no version list to roll back to.

When an update needs a restart (host-module plugins), the notice and the batch result banner offer **Restart app**. The sidebar foot also carries a **Reload & restart** dropdown with **Reload UI** and **Restart app** inside it.

- **Reload UI** only reloads the page and client plugins (`location.reload()`).
- **Restart app** calls the update center's own `POST /dsh-concierge/restart`: the Host creates a PowerShell helper through WMI (outside the app's process tree), which kills the Electron main process and relaunches the app, retrying up to 3 times and logging to `~/.dsh/update-center/restart.log`. It no longer depends on dsh-desktop-restart.

## Launch at sign-in

The **Startup** card on the Update tab has a **Launch at sign-in** switch (since 1.3.3). Turning it on registers the current DeepSeek Harness desktop app in the current user's Windows Run key (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`), so signing in to Windows opens it; turning it off removes the entry. The switch reads the system setting directly instead of a plugin file, touches only its own entry, needs no administrator rights and leaves other startup items alone. Windows desktop only.

The separate **Startup boost** switch (Defender exclusions for the app, `~/.dsh` and the plugin folders) lives on the Performance tab; see "Chat performance" below.

## GitHub sources (multiple)

The plugins tab starts with a **GitHub sources** card: enter `owner/repo` or a full GitHub URL and press **Add**; any number of repos can be watched. Each source is checked against its latest release (falling back to tags):

- not installed → "latest x.y.z · not installed" with an **Install** button;
- installed → "latest · installed version", marked **update** when newer, with a **Reinstall** button;
- **Remove** only drops the watch entry, it never uninstalls the plugin.

The list lives in `~/.dsh/update-center/github-sources.json`.

Some plugins install in several steps (install, restart, configure in settings, restart again — `XRH66/dsh-memory-starter` is one). Each source row has a **Steps** button: it reads the numbered items of the repository README's quick-start / install section and shows them as a checklist with **Restart app** and **Open repo** buttons; the checklist opens automatically after installing from that row.

## Install from Git

The plugins tab has an input: paste a GitHub URL (`https://github.com/owner/repo` or `github:owner/repo`) and it installs. The install resolves the repository HEAD to a full commit first, so the plugin lands as a pinned Git install that later checks and rollbacks can recognise.

Git plugins follow "GitHub releases (falling back to tags) → download → install": updates call `updateBundle` with the pinned spec, and fall back to "remove + reinstall from the target spec" when the manager refuses the spec form. Rollback lists up to 100 tags, newest first.

## Local plugins

Local installs (`link:` / `file:`) have no registry and no release feed, so the source itself is inspected:

- a source directory's `package.json` version is compared with the installed one;
- a Git checkout records its current commit, and a changed commit or version offers a reinstall;
- `link:` installs are already live, so they only report that;
- a `.tgz` source has its inner `package.json` version read and its size+mtime remembered; a replaced tarball reports "source tarball updated" and can be reinstalled in one click (remove + install from the original spec).

## Install and uninstall

- **Install from npm**: a card on the plugins tab takes a package name (`dsh-pet`) or name plus version (`dsh-pet@0.4.9`).
- **Uninstall**: every row ends with **Uninstall**; the first click becomes **Confirm uninstall?** and only the second one removes the plugin. The maintenance center itself has no uninstall button.
- **Ignore this version**: skip an update without disabling the plugin; the row then shows "Ignored x.y.z" with an **Unignore** button. The list lives on the Host in `~/.dsh/update-center/ignore.json` and the page reads and writes it through the Host. An ignored version is skipped by update counts, the updates filter, **Update all**, the background reminder and the Host's auto-update; a newer version than the ignored one is offered again.
- **What's new**: GitHub-installed plugins with release notes get a **What's new** toggle that expands the release body.
- **Diagnosis**: common plugin-manager codes (`invalid-spec`, `incompatible-version`, `pendingBuilds`, `not-removable`, `bundle-in-use`, …) are translated into a plain-language hint and next step.

## Safe mode

When a broken plugin keeps the app from starting, the plugin itself never gets to run — so on startup it writes scripts to `~/.dsh/update-center/`:

- **`safe-mode.cmd`** backs up the profile's `package.json` and `cordis.patch.yml` into `safe-backup/`, filters `dsh.profile.bundles` down to official bundles (`@deepseek-ai/*`), then launches the app;
- **`restore-mode.cmd`** restores the backup and restarts;
- **`safe-launch.cmd`** is the automatic version: it starts the app, watches it for 30 seconds, and if the process did not survive it backs up, switches to safe mode and starts again.

Point the desktop shortcut at `safe-launch.cmd` and a failed start lands in safe mode on its own.

Once it is running through `safe-launch.cmd`, it also handles **automatic recovery**: after two consecutive starts that stay alive for the 30-second watch, it restores the backed-up plugin configuration and restarts once. It stops trying after two failed recovery attempts; running `restore-mode.cmd` by hand resets the counters.

The **Automatic safe mode** switch in the Update tab's Safety card (stored as `safeModeAuto` in `~/.dsh/update-center/settings.json`, off by default; missing or unreadable also means off) controls that behaviour: on, `safe-launch.cmd` watches the first 30 seconds and falls back; off, it only starts the app. Flipping it rewrites the scripts immediately.

All scripts need the app closed and no administrator rights; the `.ps1` files carry a UTF-8 BOM so Windows PowerShell 5.1 reads the Chinese text correctly. Each script also has a `.vbs` silent twin that starts it without leaving a console window.

## GitHub token

The update tab takes a GitHub token (`ghp_…` / `github_pat_…`), stored in `~/.dsh/update-center/settings.json`:

- without one the GitHub API allows 60 requests/hour per IP, which a few sources exhaust;
- with one it is 5,000 requests/hour per account.

A public-repo read-only token is enough. The `GITHUB_TOKEN` / `GH_TOKEN` environment variables take precedence. Saving applies immediately, no restart.

## Background check

The client plugin stays loaded and checks for updates every 10 minutes; when plugins can be updated (ignored versions are skipped) it shows a top banner ("N plugin update(s) available"), at most once an hour, dismissible with **Got it**.

## Enable, disable and roll back

Every plugin row also carries **Enable / Disable**, which goes through the plugin manager's `setPluginEnabled` and applies immediately (a few plugins need a restart). Registry plugins can roll back to any published version (up to 100); GitHub plugins roll back to any of up to 100 tags in the repository; local directory or tarball installs have no version list to roll back to.

If a plugin failed to load after the last update, the Host disables it on the next start and the page shows a banner ("N plugins failed to load and were disabled") with **Enable all**.

The plugins tab header has **Open plugins folder** and **Open config**, which open the profile's `node_modules` and `cordis.patch.yml`.

## Chat performance

Four numbers: FPS (5-second average, shown as "current / screen refresh" — the ceiling follows the display refresh rate, detected among 60/75/90/100/120/144/165/240 or set by hand in the **Refresh rate** row), rendered chat rows, long-task count and total blocking time over the last 10 seconds, plus an 80-second bar history of long tasks and its peak. Switches:

- **Auto degrade** (off by default): when the average FPS stays below 50% of the refresh rate (never below 30 FPS) for 3 consecutive seconds, `<html>` gets `data-dsh-perf="low"`, which zeroes animations and transitions in the conversation region; it restores after 5 consecutive seconds above 65% of the refresh rate (at least 5 FPS above the low threshold). Flips are at least 15 seconds apart. It is off by default because the flapping itself reads as stutter.
- **Long-chat lite** (off by default): above 60 rows, `data-dsh-perf="long"` drops animations and transitions in the chat flow; it stays on until the row count falls to 50 or below.
- **Force lite**: always low mode, ignoring FPS.
- **Sidebar resize shield** (on by default): when the conversation region changes width by more than 6px (sidebar collapse, window resize), only visible chat rows take part in reflow for 600ms (`content-visibility` on rows, layout/paint containment on the sidebar).
- **No collapse animation** (off by default): removes the 0.3-second sidebar width transition so collapsing reflows once.
- **Skip offscreen rows** (off by default): pure CSS `content-visibility: auto` with `contain-intrinsic-size: auto 120px` keeps offscreen chat rows out of layout and paint, and also covers the dsh-better-sidebar explorer and task trees. There is no per-row measuring or idle scanning any more; Chromium may re-estimate row heights on scroll, so turn it off if scrolling jumps or flashes.
- **Startup boost**: adds the app folder, `~/.dsh` and the plugin folders to Windows Defender exclusions. The Host has no administrator rights, so switching it on writes a script and asks for UAC elevation; the result is written to `~/.dsh/update-center/startup-boost.json` and the page polls that file for the status.

The conversation area no longer uses `backdrop-filter` at all: it sits on a static pre-blurred copy of the wallpaper (`#dsh-concierge-frost`), which is rasterised once and then only composited. Streaming therefore costs no extra blur work, and there is no runtime toggle to drop.


## Prompts, memory and the knowledge base

The Memory tab covers three areas: prompt templates / custom prompts / global memory, automatic memory, and the knowledge base with its index.

- **Prompts and global memory**: each entry has its own switch, scope ("every turn" / "manual only"), order and tags. Enabled entries whose scope is not "manual only" are assembled every turn into a separate `concierge:user-context` system-prompt context (registered through `systemPrompt.context()`, without touching the host's prompt assembly object); with nothing enabled nothing is injected at all, not even an empty heading. Bodies support `{{date}}`, `{{time}}`, `{{datetime}}` and `{{weekday}}`; any other `{{...}}` is left as written, and an entry body is never interpolated as a template a second time. Changes apply on the next turn, no restart.
- **Budget**: prompts and global memory share a 32,000-character budget, split between the two groups in proportion to their lengths with at least 800 characters per group. Over budget, whole entries are kept in order of most recently updated and the rest are skipped as whole entries, with a closing note naming what was omitted. Injection preview shows the exact text and budget use; export/import is JSON.
- **Built-in templates**: Concise answer, Code first, Step by step, Chinese style, No guessing, Read before editing, Small steps. Templates are read-only; **Add** copies one into your own entries.
- **Knowledge base**: paste text or read in a file, and it is chunked and saved. Before the first step of every turn the user's latest question is used to retrieve relevant chunks once; hits are attached to that turn's messages as reference material, at most 5 chunks, with a 300ms budget and a 4,000-character cap; on timeout or failure it skips quietly. Without an embedding service it falls back to keyword search; with one it uses hybrid BM25 + vector ranking (RRF) and retries vectors after a 60-second cooldown if the vector call fails. Retrieval has a minimum-score gate, so nothing is injected when nothing is relevant.
- **Index**: the embedding address, model and key are entered on the page, and **Test connection** tells immediately whether they work. The index can be rebuilt or cleared by hand, and the page shows how many chunks exist and how many are missing. Rebuild after changing the embedding model.
- **Automatic memory**: off by default; turn it on in the Memory tab, and it also obeys the master **Memory** switch. After the configured silence period (default 30 minutes, adjustable 1–1440) the raw conversation is archived under `~/.dsh/dsh-concierge/archive/`, then the model decides what is worth keeping and distils it into the knowledge base. The turn limit per segment is adjustable too (default 40, 1–200). The last result and any failure reason are shown on the card; **Run now** processes the sessions that are currently being timed without waiting for the silence period.
- **Model-writable tools**: `concierge_remember` stores a fact or preference and `concierge_add_knowledge` adds a document to the knowledge base; with the master Memory switch off neither tool is registered or executed.


## Image generation

DSH has no text-to-image of its own (the official surface only takes images in), so this tab adds the output side.

- **One endpoint is enough**: fill in the address, key and model, then press **Try one** to learn immediately whether it works. An address ending at `/v1` is enough; the rest is appended automatically.
- **No typing model names**: once the address and key are in, press **Fetch** to pull the server's model list and keep the image ones.
- **Both protocols are supported**: `POST /images/generations` (OpenAI Images) and `POST /responses` with the `image_generation` tool (some relays only offer the latter). A 404/405 on the first switches to the second automatically.
- **Draw from the conversation**: say "draw a ..." and the model calls `generate_image`; the picture appears in the conversation. It costs money and takes a dozen seconds, so the model only calls it when the user clearly asks, and asks back when unsure.
- **Pictures are kept**: one copy goes to a configurable directory (empty means `~/.dsh/dsh-concierge/images`) and one into the DSH attachment library, so old conversations still show it. An unwritable directory falls back to the default instead of wasting the generation.
- **GIF output**: `generate_image` accepts `output_format` (png / jpeg / webp / gif), `frame_count` (2–16 frames) and `frame_duration_ms` (20–2000 ms). Text-to-image and reference-image edits both ask the image model for one complete looping animation; **Try one** has a "GIF" checkbox.
- **Reference edits, multiple images, quality and seed**: `referenceImages` (1–5 local paths or data URLs, sent through the image-edit endpoint), `quality` (auto / low / medium / high), `n` (1–4) and `seed`; several results are shown side by side.
- **Recent generations**: the Image generation tab keeps a history gallery with prompt, model, size, quality and reference count, and a **Show more** button. Deleting one entry or clearing all asks for confirmation first and optionally removes the matching local files (unchecked by default, so only the records are removed).

## Typewriter

The Appearance tab has a **Typewriter** card: a reveal switch (on by default), a **stream throttle** switch (on by default, 33ms) and a speed slider (10–240 characters per second, 60 by default).

- **Reveal**: only paces the streaming text block; reasoning, tool rows and images stay native. While it is active the inner render commits at most every 50ms and stands down at low frame rates; a single block longer than 6000 characters is rendered natively.
- **Stream throttle**: batches the app's "one render per token" updates. With reveal turned off it commits at most every 33ms; pause, finish and error status changes render immediately instead of waiting for the window.

## Limits

- The app itself is never replaced from this page.
- GitHub requests use the token from settings (`GITHUB_TOKEN` / `GH_TOKEN` in the Host environment take precedence); with neither, they are anonymous and share GitHub's anonymous rate limit (60/hour).
- Plugins installed from a local directory or tarball are checked from their source (see "Local plugins") but have no version list to roll back to.
- Results are cached for five minutes; **Check for updates** bypasses the cache.
