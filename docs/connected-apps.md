# Connected apps

Open **Settings → Accounts** and search by name or task. Select a row to explore its permissions and operations before signing in. Choose **Connected** to see your accounts and which bots can use them. A [skill](skills-and-subagents.md#optional-skills) can link here without connecting an account.

- [Microsoft 365](microsoft-365.md) uses Microsoft sign-in. Review the permissions before connecting. It can also make changes with the applicable approvals.
- [GitHub](guide/getting-started.md#connect-github) uses your installed GitHub CLI and its accounts.
- Google Workspace and the token-based apps below have read-only tools. Select the Google services you want or expand **What Gizmo can read** for a token-based app. Some services issue tokens that allow more than Gizmo uses. Choose the narrowest permissions that cover your task.

By default all bots can request data from a connected app in chat. For Google Workspace and token-based apps you can limit access to specific bots. The results can be sent to the model service handling the request and kept with the conversation. Use the account controls for credentials. Never paste tokens, client files or passwords into chat.

## Google Workspace

1. In a Google Cloud project, enable the APIs for the services you need. Configure the consent screen. If the app is in testing, include the account you plan to use as a test user.
2. [Create an OAuth client](https://developers.google.com/workspace/guides/create-credentials) of type **Desktop app** and download its JSON file. Your organization may need to approve access.
3. Open **Settings → Accounts → Google Workspace**. Select one or more of Gmail, Calendar, Drive, Docs, Sheets, Slides and Tasks. Drive searches file names and metadata. Select the corresponding document app to read the contents.
4. Click **Choose client file and sign in**, select the downloaded JSON and finish consent in your browser. Check the account and allowed services shown in Gizmo. To change accounts or permissions, disconnect and sign in again.

Try “Which messages about tomorrow’s meetings still need my reply? Link each message and event.” For a [daily brief](bots-and-schedules.md#set-up-a-daily-brief), select Gmail and Calendar and allow scheduled reads.

## Token-based apps

Open an app to see the permissions and a link to that service’s setup instructions. Paste the credential into **Access token**, then choose **Check and connect**. Paste the token alone, without a header or authorization prefix. Gizmo checks access before saving it. If your organization controls app access, use an approved token.

| App | Examples of what you can ask for |
| --- | --- |
| Airtable | List bases and tables or preview records. |
| Asana | Find a project and check its tasks. |
| Better Stack Uptime | Review incidents and a monitor’s availability over the past seven days. Use a team Incidents API token. |
| Bitbucket Cloud | List workspaces and repositories. |
| Box | Browse folders and inspect file details. |
| Calendly | Check upcoming events and booking links. |
| ClickUp | Find open tasks and read their details. |
| Cloudflare | Check a known zone or review Pages deployments for an account. Choose Zone Read or Pages Read for the relevant resources. |
| Contentful | Inspect spaces, entries and media in the master environment on the US endpoint. Use a Content Management API token with read access. |
| DatoCMS | Review models, records and uploads in the primary environment. Use a project token with a read-only role. |
| DigitalOcean | Check an App Platform deployment. Grant `app:read` and the required region, size and action read scopes. |
| Dropbox | Find files and inspect their metadata. |
| Figma | Inspect files and comments for a design. |
| GitLab.com | Look up projects, issues and merge requests. |
| HubSpot | Find contacts and deals. |
| Linear | Look up issues and check their status. |
| Miro | Find a board and read its items. |
| monday.com | Review boards and items. |
| Netlify | Check the last publish time and deployment history for a site. Use an expiring personal access token. |
| Notion | Find pages shared with the connection and read their content. |
| PagerDuty | Review service health and incident urgency with a read-only general access REST API key for a US account. |
| Raindrop.io | Search bookmarks by topic or collection. |
| Readwise Reader | Check saved documents, tags and reading progress. The Readwise access token also permits changes. |
| Render | Inspect service regions, suspension and deploy status. Use a workspace key with read access to services and deployments. |
| Sentry | Compare issue frequency and severity for a cloud organization. Use an internal integration with `org:read` and `event:read`. |
| Slack | Catch up on a public channel that the Slack bot has joined. |
| Storyblok | Look up stories and components in EU spaces. Grant Management API read access for the selected spaces and content. |
| Superhuman Docs (Coda) | Inspect selected docs, pages, tables and columns with a read-only API token. |
| [Tanium ARAD](#tanium-arad) | Summarize an existing question through Tanium Server or review a patch deployment or saved report through Gateway. On Windows, use a CAC for Gateway and optionally count cached C2C results. |
| Todoist | Review active tasks, including overdue work. |
| Toggl Track | Check recent time entries or a running timer. |
| Typeform | Inspect forms and questions with workspace and form read access on `api.typeform.com`. |
| Vercel | Check deployment status or paused traffic. Scope an expiring token to the project or team. |
| Webflow | List sites and pages. |
| Workflowy | Read outlines, shortcuts and to-dos. Create a separate API key. The key also permits changes. |
| Zeplin | Check screen details, project colors and type styles with a personal token. Leave admin rights off. |

If the check fails, verify the token type and permissions shown in the app’s setup. Some services require you to share a page, base or channel with the app separately. For an expired token, disconnect and connect with a new one.

## Tanium ARAD

An internal Tanium installation can expose the Server REST API, [Tanium Gateway](https://docs.tanium.com/en/user-guides/shared-services-and-extensions/tanium-gateway/2026h2/overview), or both on the same hostname. The console’s name alone doesn’t identify the API. Confirm that your organization permits the connection and sharing the requested summaries with your model provider.

1. Connect to the network or VPN that can reach the server. Obtain the approved API hostname and a [Tanium API token](https://docs.tanium.com/en/user-guides/core-platform/tanium-console/2026h2/managing-rbac/enabling-long-lived-sessions-through-api-tokens) with only the necessary read permissions. In Tanium Console, find tokens under **Administration → Permissions → API Tokens**. Keep the hostname and token out of chat.
2. In **Settings → Accounts → Tanium ARAD**, choose **Tanium Server (REST)** for an existing question or **Tanium Gateway (GraphQL)** for Patch and Reporting. If Gateway requires a client certificate, choose **Tanium Gateway (Windows CAC)**. Disconnect first to change an existing connection.
3. In **Tanium API host**, enter the full DNS hostname, such as `tanium.example.org`. Omit the console path. Tanium Cloud uses the API hostname ending in `-api.cloud.tanium.com`. Enter the full token, including the `token-` prefix, in **API key**.
4. Check the address. For a CAC, insert the card and choose **Choose certificate and connect**. Select your authentication certificate in Windows. Enter your PIN only in the Windows prompt. For a token alone, choose **Check and connect**.

Gizmo sends the key only to the selected host over trusted HTTPS on port 443. It checks `/api/v2/session/current` for Server or `/plugin/products/gateway/graphql` for Gateway. It never follows a redirect or switches APIs after a failed check. For token-only connections, **Remember on this computer** and **Allow scheduled reads** both start off. Secure storage keeps the key and host together if you choose to remember them.

If the check fails, the empty fields and example hostname are expected. Gizmo clears both inputs after submission. A browser sign-in page or redirect can mean the host requires interactive sign-in. Ask the administrator for the approved API address. For certificate errors, have them verify the certificate chain and any client certificate requirement. For denied access, check the token’s expiration, trusted IP addresses and permissions.

**Tanium Server (REST)** checks the current session without Gateway. Supply the numeric ID of a question you already ran in Tanium to summarize up to 25 result rows. Gizmo never issues a new question or reruns a saved one. Only use identifiers approved for the conversation.

Gizmo adds up Tanium’s built-in **Count** values when available. Otherwise, each row counts once, even if it groups several devices. The summary explains which method it used. A device can appear in more than one group and more answers may arrive. A full page with an uncertain total is marked `truncated: null`.

**Tanium Gateway** checks your identity. The server checks module access when you request data. With Patch Deployment read access, ask about the status, restart setting or maintenance window for a specific numeric deployment ID. With Reporting access, supply a saved report UUID to check its definition dates or summarize its status columns.

For saved reports, Gizmo requests up to 25 grouped rows and checks whether Gateway reports more groups. Report rows may include the same device more than once. A report’s modification date records a definition change. Check the observation time separately.

Gizmo counts recognized status and restart values locally for both APIs. Missing, multiple and unfamiliar values go into **other**. Unrecognized columns, device names and raw rows stay out of the result. If the summary is truncated, the counts describe only that sample.

**Windows CAC** uses your selected certificate and API token together. Gizmo checks that Gateway returns a name for `currentUser` and discards the name. The connection lasts until you disconnect or Gizmo exits. Scheduled reads are unavailable. Keep the card inserted for later requests. Depending on your card software, Windows may ask for the PIN again. If you change cards or the certificate expires, reconnect to choose a new one.

If Windows reports that policy restricts PowerShell certificate access, ask your administrator whether CAC connections are allowed. If the certificate appears in the picker but fails the check, verify that you chose the authentication certificate and that Windows trusts its issuer.

If your organization collects **C2C Compliance Status** in Tanium Data Service, you can turn on **Allow cached C2C compliance counts** before connecting with a CAC. Then ask “How many of the first 25 cached C2C readings are non-compliant?” Gizmo reads one page of up to 25 endpoints (10 by default). It reports compliant, non-compliant and unknown counts. Missing or ambiguous readings count as unknown. The cache may be stale. If more endpoints exist, the counts cover only the sample. This read never starts a live scan or returns device details or rule text.

The connector has no commands to deploy patches, restart computers, run custom queries or change the environment. The [Windows skills](skills-and-subagents.md#optional-skills) can also work from redacted information you provide without a Tanium account.

## Choose which bots can use an account

When connecting Google Workspace or a token-based app, choose **All bots** to include Gizmo and any bots you create later, or **Selected bots** to name the bots that can use the account. In a connected account, choose **Change bot access**. Review the bots and tasks affected, then choose **Save bot access**. The list distinguishes tasks with a known source from tasks that might use the account.

The choice applies to connected-app tools in chat, helpers, scheduled tasks, Gmail watches and Linear status triggers. Renaming a bot keeps its access. Deleting it and creating a bot with the same name does not transfer access. A restricted connection is unavailable to older versions of Gizmo. Reconnecting a saved app starts with its previous bot selection. If a check is refused or you cancel it, the form keeps your bots and other choices for the next try. Enter the token and host again. Microsoft 365, GitHub CLI and website sign-ins in the browser are separate.

## Storage and scheduled access

**Remember on this computer** saves sign-in data using Windows account encryption, macOS Keychain or the Linux desktop keyring. Leave it off for a connection that lasts only until the current Gizmo process exits. If secure storage is unavailable, only a temporary connection is offered. Reconnect apps after moving to another computer. A Gizmo data export leaves these credentials behind even when you include model keys.

Scheduled reads start off for Google Workspace and the token-based apps. For an unattended task, remember the account and turn on **Allow scheduled reads** for that app. Only the bots you chose can use it. Service permissions, blocks and approval rules still apply. Turn it off to keep using the account only in chat. Review the affected bots and tasks before confirming a change. A locked or unavailable keyring may prevent a scheduled check.

Use **Check now** to test access. If Google refreshed your sign-in while the keyring was locked, unlock it and choose **Check now** to finish removing the old credential.

Choose **Disconnect** to see which bots will lose access. **Cancel** keeps the account connected. **Confirm disconnect** removes the sign-in from Gizmo on this computer, including any credentials left from an interrupted refresh. Revoke the token or grant in the service as well to end its validity there. If deletion fails, Gizmo disables the connection. Unlock the keyring and choose **Retry disconnect**. Previous messages and reports keep their contents.
