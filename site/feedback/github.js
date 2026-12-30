// The Worker alone holds the GitHub App key. Request a short-lived token
// for just this repository and discard it after this one operation.
import { Buffer } from "node:buffer";
import { sign } from "node:crypto";
import { ISSUE_REPOSITORY } from "../../src/legacy-names.js";
import { ISSUES_URL } from "../../src/feedback/report.js";
import { readLimited } from "../../src/http-body.js";

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

function appJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", typ: "JWT" });
  const claims = encode({ iss: env.GITHUB_APP_CLIENT_ID, iat: now - 60, exp: now + 300 });
  const data = `${header}.${claims}`;
  const signature = sign("RSA-SHA256", Buffer.from(data), env.GITHUB_APP_PRIVATE_KEY);
  return `${data}.${signature.toString("base64url")}`;
}

async function post(path, credential, body, signal) {
  // Construct a new request. No incoming headers, URL or client credentials
  // are used, and a redirect must never receive the installation token.
  const response = await fetch(`https://api.github.com${path}`, {
    method: "POST", redirect: "manual", signal,
    headers: {
      "User-Agent": "Gizmo-Feedback", Accept: "application/vnd.github+json", "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2026-03-10", Authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    return { status: response.status };
  }
  const { bytes, truncated } = await readLimited(response, 64 * 1024);
  if (truncated) throw new Error("Incomplete GitHub receipt.");
  return { status: 201, data: JSON.parse(bytes.toString("utf8")) };
}

// 503 means there was no issue write or GitHub explicitly refused it.
// Once dispatched, a lost, malformed or ambiguous receipt stays uncertain.
export async function fileIssue({ title, body }, env) {
  const signal = AbortSignal.timeout(15_000);
  let token;
  try {
    const id = env.GITHUB_APP_INSTALLATION_ID;
    if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_PRIVATE_KEY || !/^[1-9]\d{0,19}$/.test(id)) return { status: 503 };
    const auth = await post(`/app/installations/${id}/access_tokens`, appJwt(env),
      { repositories: [ISSUE_REPOSITORY.split("/")[1]], permissions: { issues: "write" } }, signal);
    token = auth.data?.token;
    if (typeof token !== "string" || !token || signal.aborted) return { status: 503 };
  } catch { return { status: 503 }; }
  try {
    const { status, data } = await post(`/repos/${ISSUE_REPOSITORY}/issues`, token, { title, body }, signal);
    if ([400, 401, 403, 404, 410, 422, 429].includes(status)) return { status: 503 };
    const number = data?.number;
    if (status === 201 && Number.isSafeInteger(number) && number > 0 && data.html_url === `${ISSUES_URL}/${number}` &&
        data.title === title && data.body?.replaceAll("\r\n", "\n") === body) return { status: 201, number };
  } catch { /* No upstream errors, response text or secrets leave the Worker. */ }
  return { status: 502 };
}
