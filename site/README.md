# Let Gizmo Work

One Cloudflare Worker serves [letgizmo.work](https://letgizmo.work/) and
[agent.ascii.computer](https://agent.ascii.computer/) from the same checkout.
GitHub Pages publishes the installers and signed update files. Releases
themselves are GitHub Releases.

| URL | What | From |
| --- | --- | --- |
| `/` | the landing page | `site/public/index.html`, `styles.css`, `site.js`, `install-command.js` |
| `/media/` | the 24-second film and English captions | `site/public/media/` |
| `/demo/` | interactive replay in the real renderer with sample data | `site/public/demo/` (built) |
| `/install.ps1`, `/install.sh` | the one-line installers | Pages, from `site/public/` on `master` |
| `/install.mjs` | the bootstrap that verifies a release and runs its own installer | Pages, from `site/public/` on `master` |
| `/releases/<channel>.json` | the signed release information copies from 27.1 read | the `release-state` branch |
| `/content/` | the release tree copies up to 6.4 read (the bridge) | `release-state` and GitHub Releases |

Deploying the site and publishing a release are separate steps: see
[Deploying the site](#deploying-the-site) and
[Publishing a release](#publishing-a-release).

The [feedback service](feedback/README.md) at `feedback.ascii.computer` is a separate Cloudflare Worker. It files approved Gizmo issues through a GitHub App. Deploy it separately from Pages and keep its secrets in Cloudflare.

The layout of the release tree and the release key are in
[docs/maintaining.md](../docs/maintaining.md#releases). The app's default
update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `GIZMO_UPDATE_URL` still overrides it. From
27.1, the app and `install.mjs` first read the format-3 envelope
`/releases/<channel>.json`, with the files on GitHub Releases, and fall back
to `/content/` while there is none (`src/update/release-envelope.js`;
[docs/maintaining.md](../docs/maintaining.md#the-release-tree-and-manifests)).

## The page

The page makes no third-party requests. To preview the site from the
repository root, run `npx wrangler@4 dev --local --config site/worker/wrangler.jsonc`.
Keep `dev.host` set to `localhost` so the production HTTPS redirect leaves the
local preview alone. The installer and update paths need the Pages origin
described below. For just the static page and demo, serve `site/public/` as
the web root. The demo loads lazily. Most of its download is Gizmo's own renderer.

**Watch the film** opens the local MP4 with native video controls. The film
uses the two-eyed mark, the invoice replay with sample data and an original
instrumental score. It loads on request. The link opens the MP4 directly
without JavaScript. After playback, **Try the invoice demo** starts the
corresponding task. Keep the WebVTT captions, the text alternative and the
displayed duration in sync when replacing the film. The Worker handles
[byte ranges](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
for video playback and seeking. Keep the film small because a range request
reads the whole asset into memory. The desktop release archive leaves it out.

The page follows the system colour scheme and uses system fonts. The colours
are the custom properties at the top of `styles.css`. The desktop and website
share the artwork in `design/orion.svg`. The page and link preview also share
`site/public/bots.svg`. Run `node src/desktop/launch.js scripts/make-icon.js`
to produce the app icons, `favicon.png` and the 1200 × 630 link preview in
`og.png`, then `npm run build`.

## Two addresses for one site

Both addresses work directly. The demo, film, link preview, release link and
install commands stay on the visitor's host. The footer links to both sites.
Search engines get one canonical URL, `https://letgizmo.work/`. Only that exact
HTTPS origin selects the new address in a command. The Worker also supplies
matching commands without JavaScript. Previews and the static HTML fallback
use `https://agent.ascii.computer`.

The installer files are identical. Both scripts still download `install.mjs`
from `agent.ascii.computer`, and installed copies check that domain for updates
by default. A network that allows the older site can install and update
without reaching `letgizmo.work`. Before retiring the older address, migrate
the bootstrap, updater and release checks, and account for
installed copies that still request the old URLs.

## Deploying the site

[One Worker](worker/wrangler.jsonc) serves both addresses as Cloudflare
[custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
in the same account. It serves the page, demo and film from `site/public/`.
[`.assetsignore`](public/.assetsignore) leaves out the three installers.
Those, `/releases/` and `/content/` come from the
[default Pages address](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)
at `https://cobysmckinney.github.io/orion/`. The browser stays on the public
host. The Worker refuses redirects from Pages.

This keeps installer changes on `master` and lets a release, pause or rollback
take effect without a Worker deployment. It also keeps large downloads out
of [Workers Static Assets](https://developers.cloudflare.com/workers/platform/limits/),
which limits individual files to 25 MiB. Allow for site and update requests
in the account's Workers quota.

Run the checks from the repository root in a clean checkout of the revision
to publish. The built demo is committed.

```sh
node --import=./test/helpers/machine-guard.js --test test/site-worker.test.js test/site-demo.test.js test/site.test.js test/build-inputs.test.js
npx wrangler@4 deploy --config site/worker/wrangler.jsonc --dry-run
```

**First deployment only.** Plan a short maintenance window outside a release.
Record the existing DNS and Worker settings for rollback. Lower the old
record's TTL in advance. While DNS changes propagate, some clients may
briefly lose access to installs and updates.

1. Confirm both zones are active in Cloudflare. Check which Worker, if any,
   currently serves `letgizmo.work`. Reuse its name in the configuration if
   appropriate, or detach the old binding at cutover.
2. Remove the old Pages CNAME for `agent.ascii.computer` and
   [remove that custom domain from GitHub Pages](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site#removing-a-custom-domain).
   Leave Pages and its Actions workflow enabled. Clear conflicting records
   before attaching the Worker. Set up a [Single Redirect](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/create-dashboard/)
   for HTTP on each hostname. Use 301 to HTTPS and preserve the host, path
   and query. Scope the rule to `agent.ascii.computer` in its zone so other
   subdomains are unaffected.
   The Worker also upgrades HTTP requests that reach its script. Static
   assets can be served before the script runs.
3. Before attaching the Worker, require a direct 200 from
   `https://cobysmckinney.github.io/orion/` for each of `install.ps1`,
   `install.sh`, `install.mjs`, `releases/stable.json`, `releases/beta.json`,
   `content/channels/stable.json` and `content/channels/stable.json.sig`.
   A 301 back to `agent.ascii.computer` means the switch is unfinished. The
   Worker would return 502 for these paths even with a working homepage.

```sh
node scripts/verify-site.js --pages-only
```

**Every deployment.** Run `npx wrangler@4 deploy --config site/worker/wrangler.jsonc`
when the page, demo, film or Worker changes.

### Site release gate

After each deployment, run the following read-only check from the clean
checkout you deployed. **Wait for it to pass before sharing the site or
announcing the release.** The offline tests in `test/site-worker.test.js`
exercise the check with a stand-in Pages origin. Live routing still needs
this separate check.

```sh
node scripts/verify-site.js
```

It repeats the direct Pages checks. On **both** `letgizmo.work` and
`agent.ascii.computer` it requires all of the following.

- HTTP requests for the homepage and `/install.sh` return a 301 to HTTPS
  with the same host, path and query. All seven HTTPS files return 200
  without redirects and match Pages byte for byte.
- The homepage names `https://letgizmo.work/` as canonical. Its Open Graph
  URL, advertised PNG and install commands use the visitor's host. The
  footer links to both sites and the stable release.
- The advertised `/og.png`, page scripts and styles, `/demo/` and its built
  assets, `/media/let-gizmo-work.vtt` captions and `/media/let-gizmo-work.mp4`
  film match the checkout. The film advertises byte ranges and answers
  `Range: bytes=0-1` with 206, the right Content-Range and the first two bytes.

Open each site in a browser, play the film, try the demo and check the
copied commands. Record the revision, time and result for both hosts.
If a check fails, stop and fix the failing URL or roll back, then rerun
the gate.

To undo a site change, redeploy the previous Worker version. To reverse the
first cutover, detach the Worker domains and restore the previous bindings.
Set the Pages custom domain back to `agent.ascii.computer`, restore its
DNS-only CNAME to `cobysmckinney.github.io` and check HTTPS and the release
files there. This restores the last Pages deployment from `master`. Restoring
the Pages custom domain also re-enables its redirect, so do not leave the
Worker serving installs and updates in that configuration.

### Publishing the Pages origin

`.github/workflows/pages.yml` builds the site and deploys it to GitHub Pages:
`site/public` from `master`, plus `releases/<channel>.json` and the
`/content/` bridge from the `release-state` branch
(`scripts/release-pages.js`, which runs from `next`). The workflow runs daily,
after every release or management action, and on a push to `master` that
changes `site/public/`.
Use this command to deploy at once.

```
gh workflow run pages.yml --ref next -f dry_run=false
```

Without `-f dry_run=false` a run by hand only builds the site and keeps it as
an artifact. Pages sets no security headers and serves the installers by their
extension's type ([the GitHub Releases plan](../docs/github-releases-plan.md),
4.4), and publishes at most 1 GB, so a site over 900 MB is refused.

## Publishing a release

GitHub Actions builds, signs and publishes releases
(`.github/workflows/release.yml`;
[Releases on GitHub](../docs/maintaining.md#releases-on-github) says what each
job does). A release is a GitHub Release (`v<version>`, or
`nightly-YYYYMMDD[-<sha7>]`) with the source archive, `SHA256SUMS`, the signed
format-2 manifest and the format-3 envelope. Dependencies archives are in
`deps-<fingerprint:12>` releases, uploaded once per lockfile.

- **stable**: what installers and the app get by default, from `master`,
  by hand, after the owner approves.
- **beta**: nightly builds of `next` at 11:17 UTC, for copies set to the beta
  channel (`GIZMO_CHANNEL=beta`, or Settings, Updates). A night whose commit
  is already released publishes nothing. By hand:
  `gh workflow run release.yml -f dry_run=false`.

A run by hand is a dry run unless it is given `-f dry_run=false`: it builds,
signs, drafts and tests, then deletes its drafts.

A stable release, start to finish:

1. On `next`, assemble the release notes (`node scripts/release-notes.js
   assemble`), edit `docs/releases/<X.Y>.md` for people who use Gizmo, and
   commit it with the deleted fragments
   ([Release notes](../docs/maintaining.md#release-notes)). A stable without
   it is refused.
2. Merge `next` into `master`. Nothing is bumped: the workflow stamps the
   version ([Versions](../docs/maintaining.md#versions)). A stable is the
   first release of the line `package.json` names.
3. `gh workflow run release.yml --ref master -f channel=stable -f dry_run=false`
   (add `-f fix=true` for the live stable's next fix), then approve it in the
   `stable-approval` environment. A stable run, a dry run too, is started on
   `master`: that environment lets only `master` deploy, and GitHub checks
   the branch the run was started on.
4. After a line's first release, move `next`'s `package.json` to the following
   line ([Branches](../docs/maintaining.md#branches)).

Nothing reaches anyone before the publish job: the release is installed from
the runner first, on Linux and Windows, and a copy the old tree installed
updates itself to it. After publishing, the run waits for the website to name
the release and installs it from there. A failure at that point does not take
the release back.

`release.yml` publishes to `/releases/` only. What `/content/` serves to
copies up to 6.4 moves when the owner says so:
`gh workflow run release-manage.yml --ref master -f action=bridge-target -f tag=v27.1.0 -f dry_run=false`.

The keys and identities are in the repository's environments (plan 3.6):
`release` holds `EDITH_RELEASE_KEY_PEM` and `RELEASE_STATE_DEPLOY_KEY`,
`signing` the Azure variables for Artifact Signing, and `stable-approval` the
owner as required reviewer.

### Taking a release back

`.github/workflows/release-manage.yml` changes what the website serves without
a new release:

```
gh workflow run release-manage.yml -f action=pause -f channel=beta -f dry_run=false
gh workflow run release-manage.yml --ref master -f action=rollback -f channel=stable -f to=<commit> -f dry_run=false
```

It signs a kept manifest again (`history/` on `release-state`; a kept file is
used only when the release key signed it) and builds nothing. It acts on what
copies from 27.1 read, or with `-f tree=content` on the bridge. Stable actions
wait for the owner, so they are started on `master` (`--ref master`).

- `pause` serves the release before the newest one again with its own release
  date and a new expiry. Nobody new takes the newest release, copies already
  on it stay on it, and new installs get the one before. A new release
  replaces the pause.
- `rollback` serves the release before the newest one with today as its
  release date. Every copy on the newest release takes it as an update at its
  next check (within about 4 hours): from the copy it may still have on disk,
  otherwise by download. Use it when the newest release hurts the people who
  already have it.

Both go back one release from the newest one published, skipping a release
already paused or rolled back. Going further, or naming an older release by
its commit, needs `-f force=true`: a release is only sure to read what the
release right after it wrote. A pause can be followed by a rollback to the
same release. A beta rollback is refused when the live stable release was
published after the release it would go back to: beta copies that still have
that release on disk would switch to it and back to stable at every check.
Pause beta instead.

Installed copies and the website installer refuse a manifest 180 days after it
was signed. The same workflow renews, daily, every live manifest within 45
days of that, which keeps stable (one new release a quarter) from reaching it.

Should Actions or Pages be down when a release must be withdrawn, the pause or
rollback is signed on the owner's desktop and committed to `release-state` by
hand ([Releases on GitHub](../docs/maintaining.md#releases-on-github)); Pages
serves it at its next deployment.

## The installers

`install.sh` (macOS, Linux) finds Node.js 24 or newer and stops with
instructions if it is missing. `install.ps1` (Windows) needs no Node.js: it
first gets Gizmo's desktop runtime in PowerShell (an unpacked copy whose
electron.exe still has its recorded SHA-256, or the archive downloaded to the
temporary folder and checked against the size and SHA-256 pinned in
`install.ps1`, which must be the pin in `src/desktop/electron-runtime.json`;
`test/site.test.js` fails when they differ), requires a valid Authenticode
signature on electron.exe, and runs `install.mjs` with that runtime as Node
(`ELECTRON_RUN_AS_NODE=1`). The runtime is unpacked under
`Program Files\Wingman\electron` and Gizmo installed beside it in
`Program Files\Wingman\app`, so all of Gizmo is in one folder and no
program is kept in the user's own folders.
Where that needs an administrator, Windows asks once, and one elevated
PowerShell (`Invoke-Elevated`) runs the text of `Install-RuntimeArchive` (it
copies the archive in, checks it again and unpacks it), so that function must
use nothing else from the file, then `install.mjs` from a copy in `Program
Files\Wingman` with the SHA-256 it had when downloaded; its output is shown as it
works. What `Invoke-Elevated` runs is itself copied there and
checked the same way, since programs running as the user can change the
temporary folder. Setup (shortcuts, the `gizmo` command) runs as the user.
The PowerShell either starts is found as `src/windows-system.js` finds it
(`Get-PowerShellProgram`): PowerShell 7 from Program Files when it is
installed, else Windows PowerShell 5.1 from System32, by full path, since
some organizations block 5.1. `install.ps1` itself runs in whichever the
user has, so both scripts stay free of syntax and commands only one of
them has (`test/site.test.js` checks), and their tests run in every
PowerShell the Windows runner has. Neither installs PowerShell 7.
`GIZMO_PER_USER=1` installs both in the user's own folder and asks for
nobody; a copy already in the user's own folder is updated there.
Neither ever installs Node.js. A release from before #565 still sets itself
up with Node.js; for one of those, `install.ps1` looks for Node.js for that
step only, so the same `install.ps1` serves a stable channel that predates
it. When the runtime pin changes, deploy `install.ps1` with the release that
pins it. Both run `install.mjs`, a small bootstrap.

When you change `site/public/install.mjs`, update `$installerSha256` in
`site/public/install.ps1` in the same commit. Use the SHA-256 of the exact
LF file that Pages serves. Run `node --test test/site.test.js` to check the
pair. The elevated installer verifies the protected copy against this pin.
Publish both files together.

The bootstrap accepts only a release whose
channel manifest carries a valid Ed25519 signature from the key in
`src/update/release-key.js` and has not expired, downloads that release's
source archive (`source/<sha256>.zip`) and refuses it unless its size and
SHA-256 match the manifest, unpacks it into a temporary folder, and only then
runs the release's own `src/update/install-release.js` from it. From there the
release installs itself with the app's updater code (`src/update/updater.js`,
`versions.js`): the same archive unpacked again and every file checked
against the manifest's list, then its dependencies (the prebuilt
`node_modules` for this platform when it was built from the release's
lockfile, else `npm ci`, which is the path macOS and Linux take). A new copy is
staged next to the target folder and moved into place at the end, so a
failure leaves nothing behind. Work networks that filter the web may refuse
one client and allow another: `install.ps1` downloads `install.mjs` with
`curl.exe` from System32 (PowerShell's web client only where that fails) and
checks for the `// EDITH installer` marker to detect a filter page. Both the bootstrap
and the release's installer retry with curl when `fetch` is refused (the large
dependencies archive continues where a dropped connection stopped). A refusal
is reported in a few lines, never as the filter's page. On Windows the
installed copy's `scripts/install-orion.ps1` then verifies and test-starts the
desktop runtime and creates the shortcuts. Options are environment variables:
`GIZMO_CHANNEL=beta`, `GIZMO_INSTALL_DIR`, on Windows `GIZMO_PER_USER=1`, and
on macOS and Linux `GIZMO_BIN_DIR`. Earlier `ORION_`, `WINGMAN_` and `EDITH_`
settings still work. `test/site.test.js` covers signatures, tampering, unsafe
paths, expiry, channels and the dependencies archive.

Run again where Gizmo is installed, the same command updates that copy. The
desktop app updates itself from Settings, Updates, but a copy used from the
terminal (macOS, Linux) has no other way to get a new release. The release's
installer does what Settings, Updates does, with the same functions: it takes
the updater's staging lock, stages the newer release in `versions/<commit>`
(its dependencies are the set for its lockfile in `versions/modules`, shared
with other releases; on Windows its desktop runtime is prepared too), names
it in `versions/active.json` (a beta release that stable has overtaken stops
being beta's), and removes releases that no channel and no running Gizmo
uses. It never writes over the installed files, which a running Gizmo may
be using; the launcher starts the new release the next time Gizmo starts.
The bootstrap leaves a git checkout or a copy from before 5.2 alone without
asking the server. A copy whose channel already runs the newest release
downloads nothing beyond the manifest. For a Stable update, the bootstrap
also checks what the launcher will start after the signed installer returns.
An older installer can save Stable while leaving Beta active. In that case
setup exits with 1 and explains how to install Stable in a new empty folder.
Only the release's own installer writes the selection. Setup keeps the
copy's channel unless `GIZMO_CHANNEL` is set, and exits with 0 when
it installed or updated, 3 when there was nothing to do, 1 when it failed.
`test/installer-update.test.js` and `test/site.test.js` publish releases that
carry this checkout's installer and updater (`test/installer-release.js`), so
the installer the tests run is the app's updater, and they check that it
imports nothing but Node.js built-ins and Gizmo's own files (a release has
no `node_modules` yet when it runs).

Releases published before the shared installer (6.1.1 and earlier have no
source archive; the nightlies between #566 and #545 have no
`src/update/install-release.js`) are refused with a message, and nothing is
changed. The bootstrap ships with the website and may be
older or newer than the release it runs, so `installRelease`'s options and
result are a contract (`INSTALLER_CONTRACT` in
`src/update/install-release.js`): add to them, never change what one means.
**`install.mjs` needs a stable channel whose release contains
`src/update/install-release.js`**, so it reaches `master` only with, or after,
such a release. The release workflow runs `install.mjs` from the commit it
publishes, so its install check works for beta before the site is updated.

All of them print as one installer: a heading, one line per finished step
(`✓ Desktop runtime  Electron 44.4.5, signed by ...`), then closing lines.
On a terminal the running step is a single line that redraws, with a spinner
and, for downloads, a progress bar (`createReporter` in `install.mjs`; the
same shape in `scripts/install-orion.ps1`, which `install.ps1` runs with
`ORION_SETUP_NESTED=1` so it adds steps without a second heading).
During setup, the installer passes these options under all supported
prefixes so an older release can read them.
Output that is not a terminal gets the finished steps only, in ASCII, and
`NO_COLOR` leaves the colours out of `install.mjs` and the shell scripts.
Symbols follow the terminal: Windows Terminal and UTF-8 locales get `✓`, the
classic Windows console gets the few its font has. The `.ps1` and `.sh` files
themselves stay ASCII (a test checks), because `irm`, `curl.exe` and Windows
PowerShell each assume a different encoding for anything else. Files they
write for each other, or read from Node.js, are read with `-Encoding UTF8`:
Windows PowerShell 5.1 and PowerShell 7 write and read UTF-8 differently
by default.

## The live demo

`site/demo/` builds into `site/public/demo/`. It is the desktop renderer
(`src/desktop/renderer`, imported unchanged) with `window.orion` provided by
`site/demo/backend.js` instead of the Electron preload. The backend replays
`site/demo/recorded.json`: protocol events and page data recorded from the
real desktop app by `site/demo/record.js`, which runs each scenario in
`site/demo/scenarios.js` with scripted model responses, simulated search results
and sample files. Tools run in an isolated home folder during recording.
The interactive replay cannot access a visitor's files or accounts.
Paths are rewritten to
`C:\Users\alex` and the recorder refuses to save anything that still contains
details of the computer it ran on.

- After renderer changes: `npm run build:site`.
- A new bridge method (a table in `src/desktop/ipc/`) needs an answer in
  `site/demo/backend.js`, or its path in `DEMO_REFUSES` there;
  test/desktop-ipc-parity.test.js fails until it has one.
- After changes to the protocol, tools, their output or the scenarios, run
  `npm run site:record` on Windows (the scenarios use PowerShell), then
  `npm run build:site`. Use a writable temporary folder outside system
  directories. The recorder checks the cleanup prompt before answering it.
  It expects only the three sample builds and the recursive deletion warning.
  To exercise the recorder and its privacy checks without replacing the
  saved demo, run `npm run site:record -- --check` on Windows.
- For a new scenario, add it to `site/demo/scenarios.js` and add a task button
  to the `.tasks` row below the demo frame in `site/public/index.html`, then record
  and build.

The host page drives the demo with same-origin `postMessage` calls.
`visible` starts the first scenario once. `run` types a scenario's request
into the composer. The page starts with Research on a wide screen and
Scheduling on a narrow one. With reduced motion, it waits for the visitor
to choose a task. Both starts carry a request ID. The driver echoes it and
the scenario in its `busy` messages when typing starts and ends. The page
highlights a task only after the matching start and sends the latest queued
choice, including the film's Invoices link, when typing ends. If the frame
fails to load, takes over a minute to load once a task is chosen, or goes ten
seconds after loading without acknowledging a start, the page offers a retry.
Choosing a task reloads the frame. A frame that finishes loading after the
message appeared replaces it and plays the chosen task.

The demo takes keyboard focus only after the visitor clicks or types
in it (`site/demo/focus-gate.js`; the driver's own typing does not count), so
it never scrolls the page or steals focus. Requests that match no
recording get a short reply listing the ones that do, and anything else the
demo cannot do is refused with a message in the app.
