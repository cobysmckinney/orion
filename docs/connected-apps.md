# Connected apps

Open **Settings → Accounts** and search for the app or the kind of work you want to do. Choose **Set up**. Use the **Connected** filter to find accounts you have already added.

- [Microsoft 365](microsoft-365.md) uses Microsoft sign-in. Review the permissions before connecting. It can also make changes with the applicable approvals.
- [GitHub](guide/getting-started.md#connect-github) uses your installed GitHub CLI and its accounts.
- Google Workspace and the token-based apps below have read-only tools. Select the Google services you want or expand **What Gizmo can read** for a token-based app. Some services issue tokens that allow more than Gizmo uses. Choose the narrowest permissions that cover your task.

Any bot can request data from a connected app in chat. The results can be sent to the model service handling the request and kept with the conversation. Use the account controls for credentials. Never paste tokens, client files or passwords into chat.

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
| Bitbucket Cloud | List workspaces and repositories. |
| Box | Browse folders and inspect file details. |
| Calendly | Check upcoming events and booking links. |
| ClickUp | Find open tasks and read their details. |
| Dropbox | Find files and inspect their metadata. |
| Figma | Inspect files and comments for a design. |
| GitLab.com | Look up projects, issues and merge requests. |
| HubSpot | Find contacts and deals. |
| Linear | Look up issues and check their status. |
| Miro | Find a board and read its items. |
| monday.com | Review boards and items. |
| Notion | Find pages shared with the connection and read their content. |
| Raindrop.io | Search bookmarks by topic or collection. |
| Slack | Catch up on a public channel that the Slack bot has joined. |
| Todoist | Review active tasks, including overdue work. |
| Toggl Track | Check recent time entries or a running timer. |
| Webflow | List sites and pages. |

If the check fails, verify the token type and permissions shown in the app’s setup. Some services require you to share a page, base or channel with the app separately. For an expired token, disconnect and connect with a new one.

## Storage and scheduled access

**Remember on this computer** saves sign-in data using Windows account encryption, macOS Keychain or the Linux desktop keyring. Leave it off for a connection that lasts only until the current Gizmo process exits. If secure storage is unavailable, only a temporary connection is offered. Reconnect apps after moving to another computer. A Gizmo data export leaves these credentials behind even when you include model keys.

Scheduled reads start off for Google Workspace and the token-based apps. For an unattended task, remember the account and turn on **Allow scheduled reads** for that app. This permits scheduled tasks across your bots to use its read operations. Turn it off to keep using the account only in chat. A locked or unavailable keyring may prevent a scheduled check.

Use **Check now** to test access. If Google refreshed your sign-in while the keyring was locked, unlock it and choose **Check now** to finish removing the old credential.

**Disconnect** removes the sign-in from Gizmo on this computer, including any credentials left from an interrupted refresh. Revoke the token or grant in the service as well to end its validity there. If deletion fails, Gizmo disables the connection. Unlock the keyring and choose **Retry disconnect**. Previous messages and reports keep their contents.
