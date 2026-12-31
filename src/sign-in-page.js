// Whether an address is a sign-in page's, by its host and path alone.
const SIGN_IN_HOST = /^(?:login|signin|sso|auth|accounts?)\./i;
const SIGN_IN_PATH = /\/(?:log[-_]?in|sign[-_]?in|sso|saml2?|adfs\/ls|oauth2?\/(?:v[\d.]+\/)?authori[sz]e)(?:[/.]|$)/i;

export function looksLikeSignIn(address) {
  try {
    const url = new URL(address);
    return SIGN_IN_HOST.test(url.hostname) || SIGN_IN_PATH.test(url.pathname);
  } catch { return false; }
}
