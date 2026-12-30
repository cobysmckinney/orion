// Read-only cutover checks for the revision deployed to both Worker domains.
// Run with --pages-only before attaching the domains, then without it before
// sharing the site. The tests supply the Worker and a stand-in Pages origin.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { installCommand, LEGACY_SITE, PRIMARY_SITE } from "../site/public/install-command.js";
import { isMain } from "./cli.js";

const PAGES = "https://cobysmckinney.github.io/orion";
const PUBLISHED = [
  "/install.ps1", "/install.sh", "/install.mjs", "/releases/stable.json", "/releases/beta.json",
  "/content/channels/stable.json", "/content/channels/stable.json.sig",
];
const FILM = "/media/let-gizmo-work.mp4";
const CAPTIONS = "/media/let-gizmo-work.vtt";

// Never follow a redirect, even to another host that also serves Gizmo.
function reader(fetchImpl, log) {
  return async (url, { method = "GET", status = 200, headers } = {}) => {
    log(`${method} ${url}${headers?.Range ? ` ${headers.Range}` : ""}`);
    try {
      const response = await fetchImpl(url, {
        method, headers, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== status) {
        await response.body?.cancel();
        throw new Error(`expected HTTP ${status}, got ${response.status}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (method === "GET" && response.ok && !bytes.length) throw new Error("empty response");
      return { headers: response.headers, bytes };
    } catch (error) {
      throw new Error(`${url} — ${error.message}`, { cause: error });
    }
  };
}

function checkHome(site, html) {
  const image = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
  if (image !== `${site}/og.png`) throw new Error(`${site}/ — expected og:image on this host at /og.png`);
  for (const part of [
    `<link rel="canonical" href="${PRIMARY_SITE}/"`, `<meta property="og:url" content="${site}/"`,
    '<iframe src="demo/"', `class="watch" href="${FILM.slice(1)}"`, `<track kind="captions" src="${CAPTIONS.slice(1)}"`,
  ]) {
    if (!html.includes(part)) throw new Error(`${site}/ — missing ${part}`);
  }
  const footer = html.match(/<footer>([\s\S]*?)<\/footer>/)?.[1];
  for (const link of [`${PRIMARY_SITE}/`, `${LEGACY_SITE}/`, "/releases/stable.json"]) {
    if (!footer?.includes(`href="${link}"`)) throw new Error(`${site}/ — missing footer link to ${link}`);
  }
  const commands = [...html.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)].map(match => match[1]).join("").replaceAll("<wbr>", "");
  for (const os of ["windows", "macos", "linux"]) {
    if (!commands.includes(installCommand(os, site))) throw new Error(`${site}/ — wrong ${os} install command`);
  }
}

async function checkAssets(site, read) {
  const demo = JSON.parse(readFileSync(new URL("../site/demo-inputs.json", import.meta.url), "utf8"));
  const files = ["/og.png", CAPTIONS, "/site.js", "/install-command.js", "/styles.css",
    ...Object.keys(demo.outputs).map(file => `/demo/${file}`), FILM];
  for (const file of files) {
    const url = site + (file === "/demo/index.html" ? "/demo/" : file);
    const expected = readFileSync(new URL(`../site/public${file}`, import.meta.url));
    const { bytes } = await read(url);
    if (!bytes.equals(expected)) throw new Error(`${url} differs from this checkout`);
    if (file === FILM) await checkFilm(url, bytes, read);
  }
}

async function checkFilm(url, bytes, read) {
  const { headers } = await read(url, { method: "HEAD" });
  if (headers.get("accept-ranges") !== "bytes" || headers.get("content-length") !== String(bytes.length)) {
    throw new Error(`${url} — expected byte ranges and a length of ${bytes.length}`);
  }
  const probe = await read(url, { status: 206, headers: { Range: "bytes=0-1" } });
  if (probe.headers.get("content-range") !== `bytes 0-1/${bytes.length}` || !probe.bytes.equals(bytes.subarray(0, 2))) {
    throw new Error(`${url} — invalid response to bytes=0-1`);
  }
}

export async function verifySite({ pagesOnly = false, fetchImpl = fetch, log = console.log } = {}) {
  const read = reader(fetchImpl, log);
  const published = new Map();
  for (const path of PUBLISHED) {
    const { bytes, headers } = await read(PAGES + path);
    if (/^text\/html/i.test(headers.get("content-type")) || /^\s*</.test(bytes.toString("utf8", 0, 256))) {
      throw new Error(`${PAGES + path} returned a web page`);
    }
    published.set(path, bytes);
  }
  log(`All ${published.size} files are available directly from Pages.`);
  if (pagesOnly) return;
  for (const site of [PRIMARY_SITE, LEGACY_SITE]) {
    for (const [method, path] of [["HEAD", "/install.sh"], ["GET", "/?ref=cutover"]]) {
      const http = site.replace("https:", "http:") + path;
      const { headers } = await read(http, { method, status: 301 });
      if (headers.get("location") !== site + path) throw new Error(`${http} must redirect to ${site + path}`);
    }
    for (const [path, expected] of published) {
      const { bytes } = await read(site + path);
      if (!bytes.equals(expected)) throw new Error(`${site + path} differs from Pages`);
    }
    const home = await read(`${site}/`);
    checkHome(site, home.bytes.toString("utf8"));
    await checkAssets(site, read);
  }
  log("Both sites passed the cutover checks.");
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { "pages-only": { type: "boolean" } } });
  verifySite({ pagesOnly: values["pages-only"] }).catch(error => {
    console.error(`Site verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}
