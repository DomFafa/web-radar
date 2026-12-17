import type { Asset } from '../shared/model';
import { requireCondition } from './domain';
import type { AppEnv } from './env';

export async function assetResponse(env: AppEnv, request: Request, asset: Asset): Promise<Response> {
  const headers = new Headers({
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Type': asset.contentType,
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `inline; filename="${asset.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
  });
  let range: { offset: number; length: number } | undefined;
  const requested = request.headers.get('Range');
  if (requested) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(requested);
    if (!match || (!match[1] && !match[2]))
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${asset.size}` },
      });
    const start = match[1] ? Number(match[1]) : Math.max(0, asset.size - Number(match[2]));
    const end =
      match[1] && match[2] ? Math.min(Number(match[2]), asset.size - 1) : asset.size - 1;
    if (start >= asset.size || end < start)
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${asset.size}` },
      });
    range = { offset: start, length: end - start + 1 };
    headers.set('Content-Range', `bytes ${start}-${end}/${asset.size}`);
  }
  const object = await env.MEDIA.get(asset.key, range ? { range } : undefined);
  requireCondition(object, 404, 'asset_unavailable', '素材文件不存在。');
  headers.set('Content-Length', String(range?.length ?? asset.size));
  return new Response(request.method === 'HEAD' ? null : object.body, {
    status: range ? 206 : 200,
    headers,
  });
}
