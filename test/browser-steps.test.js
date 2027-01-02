// The record of what a run changed on sites in the browser (#1609): the only
// guard against sending a form twice after a wait.
import test from "node:test";
import assert from "node:assert/strict";
import { browserStepsText, createBrowserSteps } from "../src/browser-steps.js";

const PORTAL = "https://portal.example/orders", SIGN_IN = "https://login.portal.example/signin";
const page = (url, more) => ({ ok: true, tab: "t1", url, ...more });
const open = (url, result = page(url)) => [{ operation: "open", url }, result];
const act = (operation, result, args) => [{ operation, tab: "t1", ...args }, result];

function record(steps, earlier) {
  const browser = createBrowserSteps(earlier);
  for (const [args, result] of steps) browser.observe({ name: "browser", args }, result);
  return browser;
}
// "click on portal.example", with "?" for one that is uncertain.
const lines = steps => record(steps).lines().map(({ operation, site, uncertain, count }) => `${operation} on ${site}${uncertain ? "?" : ""}${count > 1 ? ` x${count}` : ""}`);

test("a change that ends at a sign-in is uncertain, and named by the site it was made on", () => {
  assert.deepEqual(lines([open(PORTAL), act("click", page(SIGN_IN), { ref: "e3" })]), ["click on portal.example?"]);
  // The page moves on only after the click has returned.
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), act("snapshot", page(SIGN_IN, { content: "Sign in" }))]), ["click on portal.example?"]);
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), open("https://portal.example/list", page(SIGN_IN))]), ["click on portal.example?"]);
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL, { certificate_request: { site: "portal.example" } }))]), ["click on portal.example?"]);
  for (const request of [{ site: "portal.example" }, { site: "sso.example:8443" }, { proxy: "proxy.example:3128" }]) {
    assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), act("snapshot", page(PORTAL, { sign_in_request: request }))]), ["click on portal.example?"]);
  }
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), act("show", { not_executed: true, error: "nobody", tab: "t1", needs_user: { site: "portal.example" } }, { wait: true })]),
    ["click on portal.example?"]);
  // The site's own sign-in, although the run then found a page that needs none.
  assert.deepEqual(lines([open(PORTAL), act("click", page("https://portal.example/login")), open("https://portal.example/"), open(PORTAL, page("https://portal.example/login"))]), ["click on portal.example?"]);
  // In a window the click opened.
  for (const url of [SIGN_IN, "about:blank"]) {
    assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL, { opened_tabs: [{ tab: "t2", url }] })), [{ operation: "snapshot", tab: "t2" }, { ok: true, tab: "t2", url: SIGN_IN, content: "Sign in" }]]),
      ["click on portal.example?"], url);
  }
});

test("a change whose site went on is sure, also when another site asks for a sign-in", () => {
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), act("read", page(PORTAL, { total_chars: 900 })), open(PORTAL, page(SIGN_IN))]), ["click on portal.example"]);
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), open("https://other.example/", page("https://login.other.example/signin"))]), ["click on portal.example"]);
  assert.deepEqual(lines([open(PORTAL), act("click", page("https://pay.example/")), act("click", page("https://pay.example/done"))]), ["click on portal.example", "click on pay.example"]);
  assert.deepEqual(lines([open("https://accounts.example/"), act("click", page("https://accounts.example/paid"))]), ["click on accounts.example"]);
});

test("steps are counted, sending is said, and a failed one is uncertain", () => {
  assert.deepEqual(lines([open(PORTAL), act("click", page(PORTAL)), act("fill", page(PORTAL), { fields: [], submit_ref: "e9" }), act("type", page(PORTAL), { submit: true }), act("type", page(PORTAL)),
    act("click", page(PORTAL)), act("click", { error: "The connection closed." }), act("click", { error: "No such ref.", not_executed: true }), act("scroll", page(PORTAL))]),
  ["fill and send on portal.example", "type and send on portal.example", "type on portal.example", "click on portal.example x2", "click on portal.example?"]);
});

test("the parts before are kept, and a list that is not whole says so", () => {
  const earlier = [{ operation: "click", site: "portal.example", uncertain: false, count: 2 }];
  const second = record([open(PORTAL), act("click", page(PORTAL))], earlier);
  assert.deepEqual(second.lines(), [{ operation: "click", site: "portal.example", uncertain: false, count: 3 }]);
  assert.equal(second.complete(), true);
  const many = Array.from({ length: 61 }, (_, index) => [open(`https://s${index}.example/`), act("click", page(`https://s${index}.example/`))]).flat();
  assert.equal(record(many).complete(), false);
  assert.equal(record([act("click", { ok: true, get url() { throw new Error("no"); } })]).complete(), false);
});

test("the run is told which steps are done and which may not be", () => {
  const text = browserStepsText(record([open(PORTAL), act("click", page(PORTAL)), act("snapshot", page(PORTAL)), act("fill", page(SIGN_IN), { submit_ref: "e9" })]).lines());
  assert.match(text, /^In the browser, latest last: click on portal\.example\. Uncertain, .*: fill and send on portal\.example\. What was typed/);
  assert.equal(browserStepsText([]), "");
});
