import { LEGACY_SITE, PRIMARY_SITE, siteOrigin } from '../public/install-command.js';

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

// agent.ascii.computer is a Worker route over the existing GitHub Pages
// origin. Keep the signed files live across releases, pauses and rollbacks.
// Stream the bridge archives, which are too large for Workers Static Assets.
async function releaseFile(request, path) {
  const manifest = path.startsWith('/releases/') || path.startsWith('/content/channels/');
  const headers = new Headers();
  for (const name of ['Range', 'If-Range']) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  const file = await fetch(LEGACY_SITE + path, {
    method: request.method, headers, redirect: 'manual', cache: manifest ? 'no-store' : undefined,
  });
  if (file.status >= 300 && file.status < 400) return new Response(null, { status: 502 });
  if (!manifest) return file;
  const response = new Response(file.body, file);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export default {
  fetch(request, env) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const { origin, pathname } = new URL(request.url);
    if (pathname === '/') return home(request, env.ASSETS, origin);
    if (pathname.startsWith('/releases/') || pathname.startsWith('/content/')) return releaseFile(request, pathname);
    return env.ASSETS.fetch(request);
  },
};
