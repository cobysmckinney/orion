// Reading a fetch answer within a limit, and saying why a request failed.
// Shared by the web tools, Microsoft Graph and Gizmo feedback.

// At most `limit` bytes of the body; truncated says more was there, and the
// rest is not read.
export async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), truncated: false };
  const chunks = [];
  let size = 0, truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      chunks.push(value.subarray(0, value.length - (size - limit)));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

// A short reason for a failed fetch (ECONNREFUSED, ENOTFOUND, TimeoutError).
// A DOMException (the timeout's error, an abort) carries a legacy numeric
// `code`; its name is what says what happened.
export function networkReason(error) {
  const code = error?.cause?.code ?? (typeof error?.code === "string" ? error.code : undefined);
  return String(code ?? error?.name ?? "network error").slice(0, 80);
}

// Only for a failed connection. A timeout, reset or failure reading a
// response cannot tell us whether a write took effect.
export function failedBeforeSend(reason) {
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS/.test(reason);
}
