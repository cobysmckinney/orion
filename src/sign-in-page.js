// Whether a page asks for a sign-in instead of showing what was asked for.
const SIGN_IN_HOST = /^(?:login|signin|sso|auth|accounts?)\./i;
const SIGN_IN_PATH = /\/(?:log[-_]?in|sign[-_]?in|sso|saml2?|adfs\/ls|oauth2?\/(?:v[\d.]+\/)?authori[sz]e)(?:[/.]|$)/i;
// A page with less text than this is short: a fetched one may be a sign-in
// page, but so may an invoice or an account's balance.
export const SHORT_PAGE_TEXT = 2_000;
// With less than this it has next to nothing on it.
export const BARE_PAGE_TEXT = 400;
// The field for a password or a one-time code, as a page's outline shows it
// (src/browser/page-agent.js).
const SIGN_IN_FIELD = /\] (?:textbox|spinbutton) "[^"\n]*\b(?:password|passcode|passwort|contraseña|mot de passe|verification code|security code|one-time code)\b/i;

export const hasSignInField = outline => SIGN_IN_FIELD.test(outline);

export function hasSignInPath(address) {
  try { return SIGN_IN_PATH.test(new URL(address).pathname); } catch { return false; }
}

// By the address's host and path alone.
export function looksLikeSignIn(address) {
  try {
    const url = new URL(address);
    return SIGN_IN_HOST.test(url.hostname) || SIGN_IN_PATH.test(url.pathname);
  } catch { return false; }
}

// An address alone does not say so: a guide to single sign-on has one like
// it too. The page was reached by a redirect from the one asked for, or has
// next to nothing on it. short: whether it does; false when that is unknown.
export function asksForSignIn({ requestedUrl, finalUrl, short = false }) {
  return looksLikeSignIn(finalUrl) && (short || !looksLikeSignIn(requestedUrl));
}
