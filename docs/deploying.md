# Deploying Gizmo in an organization

<!-- help: administrators -->

How an organization's IT installs Gizmo on Windows computers: on one computer at the desk, or silently from a deployment tool such as Microsoft Intune (a Win32 app) or Configuration Manager; how the tool detects it; how it is updated and removed. On macOS and Linux, see [Installing and updating](installing.md).

Administrators can set [machine policy](#machine-policy) for Gizmo on Windows. Each user's settings, chats, keys and data are their own, in `%USERPROFILE%\.orion`. The desktop runtime includes Node.js. Gizmo starts PowerShell by its full path from `Program Files\PowerShell\7` or `System32`.

## Machine policy

Deploy a UTF-8 JSON file at `C:\Program Files\Wingman\policy.json` using the system's Program Files directory. Keep the directory and file writable only by administrators and SYSTEM, and readable by users. Use a regular file and directory. Replace the file atomically and restart all Gizmo processes, including the tray app and any scheduler. Each process reads the policy once. It applies to every user of a build that supports it, including per-user installs.

This policy requires approval for each remote command and prevents custom JavaScript tools from loading.

```json
{
  "version": 1,
  "disabledTools": ["run_shell_elevated"],
  "requireApproval": ["run_remote"],
  "disableCustomTools": true,
  "disableScheduledRuns": true
}
```

Only `version` is required. Omitted switches are off and omitted lists are empty.

| Setting | Effect |
| --- | --- |
| `disabledTools` | Hides the named tools and blocks their use in chat, delegated and unattended calls. A block wins over an approval requirement. |
| `requireApproval` | Asks every time, including in Auto and with a saved allow rule. Unattended runs refuse these calls. User rules can still deny them. |
| `disableCustomTools` | Prevents Gizmo from importing user JavaScript tools. A disabled tool name alone does not prevent a module from loading. |
| `disableScheduledRuns` | Pauses scheduled tasks, bots and direct jobs. Disables **Run once in background**. Existing schedules stay on disk. Review overdue jobs before lifting the restriction. |
| `disableLabs` | Keeps every experimental feature in [Labs](desktop.md#labs) off, whatever a user chose. See [Turn off Labs](#turn-off-labs) before you add it. |
| `windowsSignInHosts` | The only sites Gizmo's browser may sign in to with the user's Windows account. It replaces the user's own list, and an empty list allows no site. See [Windows sign-in in Gizmo's browser](#windows-sign-in-in-gizmos-browser) before you add it. |

Use the exact case-sensitive tool names from the deployed build, up to 256 per list. Names accept ASCII letters, digits and underscores, start with a letter or underscore, and are at most 64 characters. There are no wildcards. A valid name that matches no tool has no effect. The file limit is 32 KiB. A missing file leaves the normal settings in force. An unreadable file, invalid field, unknown setting or unsupported version pauses agent tools, scheduled runs and custom JavaScript. The desktop displays an alert. Fix the file and restart Gizmo.

Open **Managed by your organization** above the workspace to review the active restrictions. These controls apply to Gizmo's named capabilities. A shell, script, custom extension or another application can perform similar work. Use Windows application control, user rights and network policy to enforce isolation. Apply the same review when rolling back to an older build that may predate these settings.

To turn off public Gizmo issue reports, include `submit_gizmo_issue` in `disabledTools`. The optional feedback service uses HTTPS to `feedback.ascii.computer` only after an interactive, one-time approval. Installation and updates work without this host.

### Turn off Labs

`"disableLabs": true` keeps every experimental feature in Labs off for everyone on the computer. Their choices are kept and apply again if you lift the restriction. A feature that has left Labs is no longer an experiment, so this setting does not affect it. The oldest version that accepts the setting is `27.3.0-beta.20261230.2`. The first beta of that day, `27.3.0-beta.20261230`, does not accept it, and Gizmo shows both as **Gizmo 27.3 beta (Dec 30)**, so check the full version recorded for [detection](#detection-rule). Gizmo 27.2, its fixes and the earlier 27.3 betas read the policy but reject this setting: they treat the whole file as invalid and pause agent tools, scheduled runs and custom JavaScript. Gizmo 27.1 and earlier do not read the policy at all.

Do not add `disableLabs` while any computer that receives the policy runs one of those older builds, which includes stable 27.2. Update every computer first, check the full version each one records for detection, and only then deploy the changed file. Do the same check before you roll a computer back.

### Windows sign-in in Gizmo's browser

Gizmo's browser can sign in to intranet sites with the user's Windows account (Kerberos or NTLM). No site may until it is listed. Without this setting, users keep their own list in the Browser panel's options. With it, your list applies to everyone, users see it as managed, and they cannot add or remove sites.

```json
{
  "version": 1,
  "windowsSignInHosts": ["intranet", "portal.example.com"]
}
```

Each entry is one exact host name, up to 100. `portal.example.com` does not cover `sub.portal.example.com`, `example.com` or `portal.example.com.` with a dot at the end. It covers every port and both `http` and `https` on that host. Wildcards, suffixes such as `.example.com`, addresses, ports, paths and IP addresses make the whole policy invalid. Enter a name with letters outside ASCII in its `xn--` form. A policy that is invalid allows no site.

- A listed site signs the user in without asking, for every bot and scheduled task. List only sites your organization controls, and prefer `https`.
- Gizmo does not use Windows' Local intranet zone. Versions without this setting did, and signed in to single-word host names such as `intranet` by themselves. List such sites if people rely on that.
- A site that is not listed, and a proxy that uses Basic or Digest, asks for a name and password in the Browser panel.
- **Proxies are not covered.** A proxy set in Windows that asks for Kerberos or NTLM gets the user's Windows account without a prompt, as in Edge and Chrome. Electron has no setting for this. Control it through the proxy settings you deploy.
- Gizmo does not turn on Kerberos delegation.

<!-- TODO(coordinator, #1606): name the oldest version that accepts windowsSignInHosts once a release has it, as "Turn off Labs" does. -->
The oldest version that accepts the setting is not named here yet, because no release has it. Every older build that reads the policy rejects it: it treats the whole file as invalid and pauses agent tools, scheduled runs and custom JavaScript. Do not add `windowsSignInHosts` while any computer that receives the policy runs one of those builds. Update every computer first, check the full version each one records for [detection](#detection-rule), and only then deploy the changed file. Do the same check before you roll a computer back.

These have not been tested with Gizmo's browser: Kerberos and NTLM on a domain-joined computer, security keys, Windows Hello, and device-based conditional access. Check them in your pilot.

### Settings an older version does not know

A setting Gizmo does not know always makes the whole policy invalid, in this and later versions. It could be a misspelled restriction, or one that only a newer build can enforce, and Gizmo will not keep running as if that restriction were in place. Each new setting is therefore accepted by a release before it is needed, and this page names the oldest version that accepts it.

## Pilot checks

Before broad deployment, use a managed test computer and a disposable account with your organization's usual policies. Record the build, policy, runtime and result for each check. Use test data. Keep credentials, account names, conversation content, card details, checklist findings, host names and screenshots of internal sites out of test reports. File each failure as its own issue.

**Not yet tested on a real managed computer:** the Windows sign-in row and the rows from Start folder to Files behind links. Windows sign-in has been checked only against test servers on one computer, never with Kerberos or a real domain account. Security keys, Windows Hello and sites that require a managed device have not been tested at all, so it is not known whether they work in Gizmo's browser. Until you have checked them, finish such a sign-in in your usual browser. The other rows have been checked only with stand-ins. Never type a PIN for someone else, and never make Gizmo's browser report itself as a different one to pass a check.

| Check | Passing result |
| --- | --- |
| Fresh install and upgrade | An ordinary user can launch the approved runtime. The version reported to deployment tools agrees with the active release. Existing chats and settings survive an upgrade. |
| Restrictions | A blocked tool stays unavailable. A required approval still appears with Auto and an allow rule. An unattended call is refused. Removing a restriction takes effect after restart. |
| Windows sign-in | On a domain-joined computer, open sites that use Kerberos and sites that use NTLM, with hosts that are and are not on the allowed list, directly and through the company proxy. Only listed hosts get the Windows sign-in; the proxy itself may get it too, as in Edge. Any other host, also a subdomain or one a listed site redirects to, asks for a name and password. |
| Microsoft 365 | Use a test tenant to check the configured cloud and permissions. Verify the recipient list and file before any share and confirm that denying it leaves the item private. |
| Recovery | Stop an in-progress task, reopen the app and inspect uncertain effects before continuing. Exercise signed rollback and verify the older build can open the same data. |
| Start folder | Sign out and in, then open a chat from the tray. It works in the home folder, also after an update restart. |
| Security keys and Windows Hello | In Gizmo's browser, register and sign in with a USB security key with a PIN, with Windows Hello (PIN, then fingerprint or face) and with a passkey on a phone. Try a site that requires a managed device and one that accepts only certain browsers. Cancel a prompt, and let one appear in a scheduled run. Each works or fails with a clear message; nothing hangs. |
| Runs that wait for a sign-in | Let a scheduled run stop at a sign-in, a smart card PIN and an MFA prompt, then continue it. It goes on once and repeats nothing. |
| Expired Microsoft 365 sign-in | Let the sign-in of a scheduled task expire. The report and the run's notification name the cause, and the report offers **Sign in**. A separate notice appears at most once until you sign in again. |
| Mail and calendar requests | With a test account connected, ask in a new chat to send a mail to a test address, and in another to create a calendar event. Gizmo uses the right tools on the first request, without being told which, and asks before it sends the mail. |
| Several bots together | Ask three bots together with a real provider. The steps on screen match what each bot did. |
| Office and STIG files | Open documents and workbooks Gizmo changed in Word and Excel: no repair prompt. Open updated `.ckl` and `.cklb` files in STIG Viewer 2 and 3. |
| Read scanned pages (a Lab) | On a computer with application whitelisting, turn on the Lab and read real scanned documents: a fax, a stamped page and an invoice. Compare every name, date and amount with the page. They agree, or Gizmo marks the word or lists the page. Record any text that was missed or misread without a mark. |
| Files behind links | Use memory sources behind a junction, on a mapped drive and in OneDrive. Changes to the source are noticed. |
| Support | Verify accessibility with the assistive technologies in use, review local diagnostic contents and confirm how to collect a report with the user's consent. |

## Hosts to allow

The websites [letgizmo.work](https://letgizmo.work/) and [agent.ascii.computer](https://agent.ascii.computer/) offer the same installation scripts. The commands below and installed copies work without access to `letgizmo.work`.

A network that filters the web must allow these hosts, over HTTPS, for installs and updates:

- `agent.ascii.computer`: the install script, the installer and the signed release information;
- `github.com`: the releases and the desktop runtime (GitHub Releases);
- `release-assets.githubusercontent.com` and `objects.githubusercontent.com`: where `github.com` sends those downloads.

Everything downloaded is checked before it is used: the release information's Ed25519 signature, and each file's size and SHA-256 from it; the desktop runtime's SHA-256 against its pin and its digital signature.

## Where Gizmo goes

The install script (`install.ps1`) picks the mode:

- **For every user** when the account running it is an administrator: it runs as one (an elevated window, or SYSTEM from a deployment tool), or Windows can ask for one (UAC). Everything is in `C:\Program Files\Wingman`: the desktop runtime in `electron`, Gizmo in `app`. Run as an administrator or SYSTEM, the shortcuts are every user's (the Public Desktop and the Start Menu for all users).
- **For this user alone** when the account cannot be an administrator: `%LOCALAPPDATA%\Programs\Orion`, with the desktop runtime in `%LOCALAPPDATA%\edith-electron`. No administrator is needed.

`GIZMO_PER_USER=1` forces an install for this user alone; `GIZMO_PER_USER=0` forces one for every user, and Windows then asks for an administrator's name and password.

Where a policy allows programs only from Program Files and Windows (AppLocker's or Software Restriction Policies' default rules), a desktop runtime in a user's own folder cannot start. The install script then removes it and stops with:

```
Your organization only allows programs from Program Files.
Ask IT to run, in PowerShell as an administrator:
  irm https://agent.ascii.computer/install.ps1 | iex
```

Where App Control for Business blocks it, the message asks IT to allow the runtime by its publisher (its digital signature), or to run the same command.

## On one computer

In PowerShell, run as an administrator:

```
irm https://agent.ascii.computer/install.ps1 | iex
```

It installs for every user, with every user's shortcuts. Where the network refuses PowerShell's web client, `curl.exe -fsSL https://agent.ascii.computer/install.ps1 | Out-String | iex` works the same way.

## Silent install from a deployment tool

Download `https://agent.ascii.computer/install.ps1` into the package's folder (for Intune, the folder you wrap as a `.intunewin` file). The script needs nothing else: it downloads the rest when it runs. It must run as SYSTEM (Intune: Install behavior **System**), in 64-bit PowerShell: a 32-bit PowerShell sees `Program Files (x86)` and the 32-bit registry, so the script stops there and says so.

Intune runs install commands as a 32-bit program, so the command starts 64-bit Windows PowerShell through `Sysnative`:

```
%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Configuration Manager (with "Run installation and uninstall program as 32-bit process on 64-bit clients" off):

```
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Where Windows PowerShell 5.1 is blocked, use PowerShell 7 from its own folder (from either tool):

```
"%ProgramW6432%\PowerShell\7\pwsh.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Options are environment variables, so a command that sets one starts the script itself, for example the beta channel:

```
%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$env:GIZMO_CHANNEL = 'beta'; & .\install.ps1; exit $LASTEXITCODE"
```

The exit code is **0** when Gizmo is installed, updated or already up to date, and **1** when it is not, or when the desktop runtime would not start once installed; the reason is in the output. Nothing is left half installed: a copy is moved into place in one step.

As SYSTEM it installs Gizmo and its runtime under `C:\Program Files\Wingman`, creates the shortcuts for every user, records the version for detection and sets up the [update task](#updates). Each user's data folder is made the first time they open Gizmo. The `gizmo` terminal command, a maintenance tool, is not created for each user.

## Detection rule

A copy installed for every user records the version it runs in the registry:

- Key: `HKEY_LOCAL_MACHINE\SOFTWARE\Wingman` (`HKLM\SOFTWARE\Wingman`), the 64-bit registry
- Value: `Version` (a string such as `27.1.0`)

In Intune, use a registry detection rule on that key and value with "Value exists" (or a string comparison when a deployment must bring a given version). In Configuration Manager, a Registry setting in HKEY_LOCAL_MACHINE, key `SOFTWARE\Wingman`, value `Version`, without "associated with a 32-bit application on 64-bit systems".

The install script writes it after it installs or updates a copy under Program Files, or finds one already up to date; the scheduled update task (below) writes it after each run that installs a release or finds the copy up to date, an update installed from Settings, Updates writes it too, and uninstalling removes it. A copy in a user's own folder has none. A copy installed before 27.1, or last updated by one, has no value until the install script, the update task or an update from 27.1 or later runs on it.

## Updates

The Windows update task and elevated Gizmo updates for machine installations keep the outgoing channel's predecessor through one additional update. This gives the boot guard another option if two consecutive releases fail. Allow disk space for that release and any dependencies it needs. The update process uses the install's channel records and does not read a user's fallback history.

A copy for every user keeps itself up to date with the scheduled update task (`\Wingman\Update`): it runs as SYSTEM every day at 03:00 (within four hours; a missed run runs when the computer is next on) and 15 minutes after anyone signs in, and installs each new release with no prompt for anyone. The newer release is installed beside the running one and starts the next time Gizmo does, so nobody's open window is interrupted; Settings, Updates offers Restart to update. The task checks the release information's signature and every file's SHA-256 exactly as the install script does, keeps the channel the copy follows, and records the version for detection after each run. It needs SYSTEM to reach the [hosts above](#hosts-to-allow); where a proxy lets only signed-in users through, a user's Gizmo downloads the release into the task's inbox (`%ProgramData%\Wingman\inbox`) and the task checks it there. [Installing and updating](installing.md#automatic-updates-under-program-files) describes the task and the inbox in full.

The install script creates a missing task when run as an administrator or as SYSTEM. Repairs and unattended reinstalls use `--keep-disabled` to leave a disabled task off, even when the copy is already up to date. An older release that ignores this option can turn the task back on during setup. To turn it on explicitly, run this command as an administrator or SYSTEM:

```
%SystemRoot%\System32\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe" "%ProgramW6432%\Wingman\app\src\main.js" update-task on --runtime-dir "%ProgramW6432%\Wingman\electron""
```

`update-task off` removes the task. A computer without the task needs the install command, run again as SYSTEM, to update, or an administrator's approval in Settings, Updates. To keep the task in place but disable it, use `schtasks /change /tn \Wingman\Update /disable`. `update-task status` prints the task, its last run and its inbox.

## Silent uninstall

As SYSTEM (or as an administrator), the copy for every user removes itself:

```
%SystemRoot%\System32\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe" "%ProgramW6432%\Wingman\app\src\main.js" uninstall --yes"
```

It runs Gizmo's own `uninstall` on the desktop runtime under Program Files (the folder name holds the runtime's version and the start of its SHA-256). It removes the install folder, the desktop runtime under Program Files, every user's shortcuts, the scheduled update task and its inbox, and the detection value, a few seconds after it ends. Each user's data in `%USERPROFILE%\.orion` is kept. While any Gizmo runs on the computer it removes nothing and exits with 1, so run it again later. A copy a user installed in their own folder is theirs: it stays.

## Without the website

For a computer that cannot reach the hosts above, the vendored bundle carries Gizmo's source and its desktop runtime; it still needs Node.js and the npm registry for its dependencies. It is set up with `scripts\install-orion.cmd` from an administrator prompt and has no detection value. See [Maintaining Gizmo](maintaining.md#vendored-bundle).
