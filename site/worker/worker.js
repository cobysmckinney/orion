import { LEGACY_SITE, PRIMARY_SITE, siteOrigin } from '../public/install-command.js';
import { serveFilm } from './film.js';

// The project's default Pages URL, independent of both Worker domains.
const PAGES = 'https://cobysmckinney.github.io/orion';
const INSTALLERS = new Set(['/install.ps1', '/install.sh', '/install.mjs']);

// Keep one canonical URL for search. Link previews and commands shown without
// JavaScript must work even when the visitor can reach only the older site.
async function home(request, assets, origin) {
  const page = await assets.fetch(new Request(`${origin}/`));
  if (!page.ok) return page;
  const site = siteOrigin(origin);
  const html = (await page.text())
    .replaceAll(`content="${PRIMARY_SITE}/`, `content="${site}/`)
    .replaceAll(`${LEGACY_SITE}<wbr>/`, `${site}<wbr>/`);
  return new Response(request.method === 'HEAD' ? null : html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
  });
}

// Pages publishes the installers from master and the signed update files
// from release-state. Stream the large bridge archives without buffering.
async function publishedFile(request, path) {
  const mutable = INSTALLERS.has(path) || path.startsWith('/releases/') || path.startsWith('/content/channels/');
  const headers = new Headers();
  for (const name of ['Range', 'If-Range']) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  const file = await fetch(PAGES + path, {
    method: request.method, headers, redirect: 'manual', cache: mutable ? 'no-store' : undefined,
  });
  // A Pages custom domain would redirect back to us. Never follow it.
  if (file.status >= 300 && file.status < 400) {
    await file.body?.cancel();
    return new Response(null, { status: 502 });
  }
  if (!mutable) return file;
  const response = new Response(file.body, file);
  response.headers.set('Cache-Control', 'no-store');
  if (file.ok && (path === '/install.ps1' || path === '/install.sh')) {
    response.headers.set('Content-Type', 'text/plain; charset=utf-8');
  }
  return response;
}

export default {
  fetch(request, env) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const { origin, pathname } = url;
    // Keep the old HTTPS upgrade for installers even before the zone's
    // redirect rule is active. Leave local development on its own origin.
    if (url.protocol === 'http:') {
      url.protocol = 'https:';
      if (url.origin === PRIMARY_SITE || url.origin === LEGACY_SITE) return Response.redirect(url.href, 301);
    }
    if (pathname === '/') return home(request, env.ASSETS, origin);
    if (pathname.startsWith('/media/') && pathname.endsWith('.mp4')) return serveFilm(request, env.ASSETS);
    if (INSTALLERS.has(pathname) || pathname.startsWith('/releases/') || pathname.startsWith('/content/')) {
      return publishedFile(request, pathname);
    }
    return env.ASSETS.fetch(request);
  },
};
