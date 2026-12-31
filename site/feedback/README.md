# Gizmo issue relay

Gizmo posts to `https://feedback.ascii.computer/v1/issues` after the person in
the chat approves the exact title and body. This Cloudflare Worker creates
the issue in [Gizmo’s tracker](https://github.com/cobysmckinney/orion/issues)
using a dedicated GitHub App. A webhook receiver, GitHub sign-in on the
client and changes to GitHub Pages are unnecessary.

## Set up the GitHub App

1. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
   under the account that owns the repository. Use a recognizable bot name
   and `https://agent.ascii.computer` as its homepage. Disable the webhook
   and leave user authorization off. Allow installation only on that account.
2. Grant the **Issues** repository permission **Read and write**. Keep the
   mandatory metadata read permission. Install the app on **Only select
   repositories** and select just `cobysmckinney/orion`. Check that Issues
   are enabled and the tracker is intended to be public.
3. Record the app's **Client ID** and the numeric **installation ID** from
   the installation's settings URL. Generate a private key. Keep the
   downloaded PEM outside this checkout, the website and the release system.
   The Worker uses it to obtain a [short-lived installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
   for [creating the issue](https://docs.github.com/en/rest/issues/issues#create-an-issue).

## Deploy on Cloudflare

Use the Cloudflare account managing the `ascii.computer` zone. Reserve
`feedback.ascii.computer` as a [Worker custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
Wrangler creates the domain and the SQLite-backed Durable Object using
[wrangler.jsonc](wrangler.jsonc). The Pages host stays as it is.

Run these checks from the repository root. Neither needs a real key or
creates a GitHub issue.

```sh
node --import=./test/helpers/machine-guard.js --test test/feedback.test.js test/feedback-worker.test.js
cd site/feedback
npx wrangler@4.177.0 deploy --dry-run
```

For the first deployment, prepare a private JSON file outside the checkout
with the following three **string** values. Use a JSON serializer for the
multiline PEM so its line breaks are preserved.

| [Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/) | Value |
| --- | --- |
| `GITHUB_APP_CLIENT_ID` | App client ID |
| `GITHUB_APP_INSTALLATION_ID` | Numeric installation ID, as a string |
| `GITHUB_APP_PRIVATE_KEY` | Complete PEM including the BEGIN and END lines |

From `site/feedback`, sign in and deploy with that file. Only use this
command when ready to accept public requests. Keep credentials out of
command arguments, source, debug output and build artifacts.

```sh
npx wrangler@4.177.0 login
npx wrangler@4.177.0 deploy --secrets-file /secure/path/gizmo-feedback-secrets.json
```

Subsequent releases can use `npx wrangler@4.177.0 deploy` with the saved
secrets. Rotate the key with `npx wrangler@4.177.0 secret put GITHUB_APP_PRIVATE_KEY < /secure/path/new-key.pem`,
then retire the previous key. To stop submissions, suspend the GitHub App
installation or disable the Worker route.

To check routing without filing anything, send an empty JSON object. Expect
HTTP 400 and `{"error":"invalid"}`. A valid request can create a public issue.

```sh
curl -i -H 'Content-Type: application/json' --data '{}' https://feedback.ascii.computer/v1/issues
```

## Privacy and abuse controls

- [The shared schema and formatter](../../src/feedback/report.js) accept
  predefined choices and a validated Gizmo release. A bug can also carry
  [technical facts](../../src/feedback/technical.js) that Gizmo maps to
  fixed words. The Worker checks them against the same closed lists. It
  rejects unknown fields, noncanonical envelopes, browser origins and bodies
  larger than 4 KiB. It reconstructs the issue and compares a SHA-256 checksum of
  the destination, title and body with what Gizmo displayed. Deploy support
  for new choices before releasing a client that sends them. An older Worker
  refuses the new reports and files nothing. Keep existing wording stable
  for older clients.
- Approval happens in Gizmo. Anyone can construct a request to this public
  service. The checksum detects a change to the preview and provides no
  caller authentication. Keep the repository fixed and keep free text out
  of both the request and the issue. Consider an additional Cloudflare
  firewall rule if the service attracts abuse.
- The Worker does not log requests. The Durable Object receives the body
  alone. It constructs new GitHub API requests with its own headers.
  Cloudflare handles [network metadata](https://developers.cloudflare.com/fundamentals/reference/http-headers/)
  including the connecting address. Keep [request logging](https://developers.cloudflare.com/workers/observability/logs/workers-logs/),
  tracing and body capture off. Never forward incoming headers.
- A single [Durable Object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
  reserves each new submission before contacting GitHub. Global caps are
  five attempts in any ten minutes and forty in any 24 hours. Storage holds at most
  forty timestamps with report checksums and confirmed issue numbers where
  available. Entries expire from consideration after 24 hours and are
  pruned on the next reservation. No sender identifier is needed.
- A new issue returns 201. A recent issue with the same choices and release
  returns 200 with the existing number, even at the limit. Technical facts
  don't count, because they can change between two tries. A pending or uncertain write returns
  502 and keeps its reservation to prevent duplicates. Check the tracker
  before attempting another post. A changed preview returns 409.
- An unavailable installation or definite GitHub refusal returns 503. Only
  the timestamp remains, so the attempt counts against both limits and
  the same report can be submitted again with fresh approval.
- A full window returns 429 with `Retry-After` set to the seconds until
  both limits allow a new attempt, rounded up. This response consumes no
  attempts. The next opening is shared, so another sender may use it first.
  Gizmo shows the wait and never schedules a retry.
