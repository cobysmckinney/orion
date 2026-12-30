// Workers Static Assets returns the whole file for Range requests. Safari
// starts with a two-byte probe. Stream ordinary playback without buffering.
export async function serveFilm(request, assets) {
  const head = request.method === 'HEAD';
  const asset = await assets.fetch(head ? new Request(request, { method: 'GET' }) : request);
  const headers = new Headers(asset.headers);
  if (asset.status === 200) headers.set('Accept-Ranges', 'bytes');
  if (head) {
    // The binding can omit Content-Length, even for a GET.
    if (asset.ok && !headers.has('Content-Length')) {
      headers.set('Content-Length', String((await asset.arrayBuffer()).byteLength));
    } else {
      await asset.body?.cancel();
    }
    return new Response(null, { status: asset.status, headers });
  }
  if (asset.status !== 200) return asset;
  const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') ?? '');
  const validator = request.headers.get('If-Range');
  if (!range || (!range[1] && !range[2]) ||
      (validator && validator !== headers.get('ETag') && validator !== headers.get('Last-Modified'))) {
    return new Response(asset.body, { headers });
  }

  const bytes = await asset.arrayBuffer();
  const size = bytes.byteLength;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  const chunk = new Uint8Array(bytes, start, end - start + 1);
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(chunk.byteLength));
  return new Response(chunk, { status: 206, headers });
}
