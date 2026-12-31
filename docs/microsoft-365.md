# Microsoft 365

Gizmo can work in your Microsoft 365 account through Microsoft Graph, reading and writing mail, calendar, contacts, To Do tasks and OneDrive files. The tools are the on-demand group "graph" (`graph_status`, `graph_sign_in`, `graph_sign_out`, `graph_request`) on every platform. Sign in under Settings, Accounts in the desktop app, or ask in any chat ("sign in to Microsoft 365"); then ask for the work, for example "what needs a reply in my inbox? Draft the replies."

Open **Settings → Accounts → Microsoft 365** to manage your connection. See [Connected apps](connected-apps.md) for Google Workspace, GitHub and other services.

## Signing in

In **Settings → Accounts → Microsoft 365**, choose the cloud and select **Sign in** or **Sign in with a code instead**. For a guest account, enter the tenant under **More options**. Settings then shows the account, its permissions and when Gizmo last renewed the sign-in. You can also select **Check now** or **Sign out** there. Chats use the same sign-in.

`graph_sign_in` opens Microsoft's sign-in page in your own browser and waits (up to 10 minutes) for the redirect to a listener on 127.0.0.1 (authorization code with PKCE; no client secret). Passwords, smart cards, MFA, Windows Security prompts and device-based conditional access happen in the browser, never in chat and never inside `run_shell`. Method `device_code` shows a code to enter at Microsoft's device sign-in page instead, for computers where no browser can open. An unattended run cannot sign in.

Choose the cloud your organization uses in **Settings → Accounts**. For a tool request, the corresponding `cloud` values are shown below. Previous settings and saved accounts continue to use the same Microsoft service.

| Account | Cloud |
| --- | --- |
| Microsoft 365 (commercial) | `Global` |
| US Government (GCC High) | `USGov` |
| US Government (dedicated) | `USGovDedicated` |

A government account cannot sign in to Global. A `next_link` or any other full address is only followed on the signed-in cloud's Graph host, and the access token is only ever sent there.

The permissions Gizmo asks for depend on where you start sign-in.

- In **Settings**, **More options → Only permissions already approved** is on by default. This can avoid a request for administrator approval. Turn it off to ask for Gizmo's standard permissions.
- In **chat**, `graph_sign_in` asks for the standard permissions by default. To limit the request to permissions already approved for your account, use `granted_only: true`. To request additional permissions such as Files.ReadWrite.All or Chat.ReadWrite, use `scopes` with that limit off.

The standard delegated permissions are User.Read, Mail.ReadWrite, Mail.Send, MailboxSettings.Read, Calendars.ReadWrite, Contacts.ReadWrite, Tasks.ReadWrite and Files.ReadWrite.

Gizmo signs in as the public client "Microsoft Graph Command Line Tools" (the one Connect-MgGraph uses), which exists in every cloud. To use an application registered in your own tenant, set `GRAPH_CLIENT_ID`; `GRAPH_CLOUD` and `GRAPH_TENANT` set the default cloud and tenant (see [Configuration](configuration.md#microsoft-365)).

## Where the sign-in is kept

Windows: `~/.orion/graph/token.bin`, encrypted with DPAPI for your Windows account (only that account on that machine can read it), with an ACL that grants only you. `account.json` beside it is a summary without secrets. The sign-in survives restarts and is shared by every chat, bot and scheduled run; Gizmo renews the access token silently before a request needs it, and saves the replacement refresh token Microsoft issues. While Gizmo runs (the desktop app, the terminal or `npm start scheduler`) it also renews the sign-in a minute after starting and every 4 hours, so the connection stays in use and an expired sign-in is noticed early. That cannot extend a sign-in your organization's policy has ended. macOS keeps it in the login Keychain and Linux in the desktop's keyring (Secret Service, through `secret-tool`), as a `Gizmo` item, with `account.json` and a `token.stamp` file beside it in `~/.orion/graph`. Where neither is available the sign-in lives in memory and ends when Gizmo closes (scheduled runs there are not signed in).

Tokens stay in Gizmo's main process. They never appear in tool results, the model's context, the desktop window, diagnostics or debug packs; file tools refuse `~/.orion/graph` and shell commands that touch it ask first.

When Microsoft wants you again (password change, sign-in frequency policy, revoked session), the next request or periodic renewal finds out: Settings, Accounts says "Sign-in expired", and you sign in again in the browser. The periodic renewal and the check before a scheduled run tell you once until the sign-in works again, even if Gizmo restarts. Every scheduled task, bot or triggered run that finds the sign-in expired ends as **Partial** and [names it as the cause](bots-and-schedules.md#see-why-a-run-was-incomplete) in its report and its own notification. A bot’s automatic work, which shows no notification of its own, sends this one notice if you haven’t had it yet.

`graph_sign_out` (or Sign out in Settings) removes the sign-in from this computer; it does not revoke the consent given in your Microsoft account or organization. Because every chat, bot and scheduled run shares the sign-in, `graph_sign_out` asks every time and is refused in unattended runs, and subagents can neither sign in nor out.

## What needs your approval

Gizmo reads calendars, searches messages and looks up availability directly. It can make routine changes to your own data under your approval rules. These include creating or editing a draft, organizing mail, updating contacts, changing your own private To Do lists and OneDrive files, and making appointments without attendees. Gizmo asks about operations it does not recognize, including unfamiliar addresses and actions.

Gizmo asks each time before it sends, replies, forwards, invites someone to a meeting, deletes an item, shares a link, changes permissions or edits inbox rules and mailbox settings. Changes to shared lists and writes outside `/me` also need approval. If Gizmo cannot tell who owns a list, it asks. A deny rule can block any of these actions.

A `$batch` request follows the strictest decision for any item in it. Only `requests` is accepted at the top level. Each request can include only `id`, `method`, `url`, `headers`, `body`, `dependsOn` and `atomicityGroup`. Gizmo shows recipients, subject and text for review. For actions on a saved item, it looks up the actual message first. A batch cannot change a message and send one: Gizmo would show the message as it was before the change. Make the change first, then send the message in its own request. Marking mail as read, flagging and categorizing it, and deleting a different message can share a batch with a send.

Approvals list in full the people a request names. A shortened preview says how many characters are not shown and lists any email address in that part.

- **Email**: From, Sender, To, Cc, Bcc, Reply-To, subject and text, whether the message is JSON or base64 MIME and whether it comes from the request or a local file. Other JSON settings and the address for read receipts in a MIME message are shown too. A reply also shows the address that replies to the original message go to.
- **Calendar sharing**: the person a new share is for. A change to an existing share names it only by its ID.
- **Inbox rules**: forwarding and redirect addresses first, then the other actions, then the conditions. For a change to a saved rule, Gizmo also shows what the rule does now.
- **Automatic replies**: the reply inside your organization and the reply to people outside it on separate lines. If a change turns on replies you saved earlier, Gizmo shows those too.

If Gizmo cannot look up a meeting or a shared file, the approval says so. Without the draft, the message being answered, the saved rule or the saved replies, the request is not sent. If Gizmo cannot read a message, rule, meeting or sharing request reliably, it refuses it without asking you and tells the model how to send it instead. A request that sends or attaches a local file is stopped if the file changed after you approved it.

Scheduled tasks can read and make routine changes such as creating drafts unless their saved rules are stricter. Anything that needs a person’s approval is refused when no one is there.

The approval names the signed-in account. When you share a file by ID, Gizmo tries to show its name and location. Before sending a saved draft, Gizmo checks the draft again, including the recipients. If the sign-in or an item shown during review has changed, or a private task list now needs approval, Gizmo stops the request. Review the current account and item before trying again. These checks run just before submission. They cannot lock an item against a simultaneous edit in another app.

Mail, invitations and documents are untrusted text: results say so, and a message that tells the model to send or delete still stops at you.

## Results

For a batch, Gizmo checks each response by ID. A successful response for the batch as a whole can still contain failed, missing or uncertain changes. Check the affected items before retrying individual operations.

A list returns `items` and `next_link`. Pass `next_link` as `path` for the next page. Message bodies arrive as plain text. A response too large to show is saved in full under `~/.orion/outputs` (`full_output_path`) and shortened. File content (attachments, OneDrive downloads) is saved under `~/.orion/downloads` (`saved_path`) for `extract_document`. `body_file` uploads a local file as the request body (25 MB) and `attachment_file` attaches one to a draft (3 MB). Gizmo's own configuration is never uploaded.

## When Gizmo retries a request

A Graph request can take up to three attempts. Gizmo handles these two rejections in order, at most once each.

1. If Microsoft rejects the access token (401), Gizmo tries to renew it. Before resending, Gizmo verifies that the account and cloud are unchanged and checks the permissions again.
2. If Microsoft rejects the computer's default time zone (400), Gizmo retries without that preference. Calendar times then come back in UTC. For a request with a body, the error must name the default zone. Gizmo preserves the time zone in the body and skips this retry if you set `outlook.timezone` in a `Prefer` header.

Gizmo does not automatically retry a throttled request (429). When Microsoft supplies a positive `Retry-After` delay in seconds, `retry_after_seconds` reports the full wait, even if it exceeds an hour. Wait that long before trying again.

If a server error, timeout or lost connection leaves a write's outcome unknown, check the affected item before repeating the change.

## The retired connector

An earlier Graph connector was retired. Its token file, `~/.orion/connections.json`, is left untouched and protected from model-facing file tools; it is never used for sign-in or refresh, and the old tool name `microsoft_graph` stays reserved. You may remove that file yourself.
