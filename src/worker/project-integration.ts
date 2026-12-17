import { designPageSchema } from '../shared/site-brief';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, HonoEnv } from './env';
import { integrationConfig } from './product-radar';
import { currentMaterialsPrincipal, verifyMaterialsSecret } from './materials-auth';
import { ApiError, jsonBody } from './http';
import { readArchivedPreview } from './project-service-preview';
import { readProjectServiceStatus, readProjectServiceStatusBatch } from './project-service-status';

const identity = z.object({ userId: z.string().min(1).max(200), workspaceId: z.string().min(1).max(200) });
const base = z.strictObject({ principal: identity });
const version = z.number().int().positive();
const preview = base.extend({
  page: designPageSchema.optional(),
  lang: z.string().min(2).max(10).optional(),
  productId: z.string().min(1).max(200).optional(),
  expectedVersion: version.optional(),
  proxyBasePath: z.string().max(500).regex(/^\/api\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/).optional(),
});
const previewMedia = base.extend({
  expectedVersion: version,
  ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)).min(2).max(5).refine(ids => new Set(ids).size === ids.length),
});
const publish = base.extend({ requestId: z.string().min(4).max(120).regex(/^[\w-]+$/), expectedVersion: version });
const refresh = publish.extend({ expectedPublishedReleaseId: z.uuid() });
const versionedRead = base.extend({expectedVersion: version.optional()});
const publication = base.extend({ jobId: z.uuid().optional() });
const statusBatch = z.strictObject({
  principal: z.strictObject(identity.shape),
  projectIds: z.array(z.uuid()).min(1).max(24).refine(ids => new Set(ids).size === ids.length),
});

const previewEnvelope = z.strictObject({ payload: z.string(), signature: z.string().regex(/^[a-f0-9]{64}$/) });
const previewClaims = z.strictObject({
  purpose: z.literal('website-preview-media-v1'), issuedAt: z.number().int().positive(), projectId: z.uuid(),
  principal: z.strictObject(identity.shape), expectedVersion: version,
  ids: z.array(z.string().regex(/^prepared-[a-f0-9]{64}$/)).min(1).max(5).refine(ids => new Set(ids).size === ids.length),
});
const invalidGrant = () => new ApiError(401, 'invalid_preview_grant', '预览授权无效或已过期。');

// This signature authenticates one scoped read, never the user's current access.
// Verify the exact payload bytes before parsing or looking up a principal.
async function edgePreviewMedia(request: Request, env: AppEnv, projectId: string) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    throw new ApiError(400, 'invalid_json', '请提交 JSON 数据。');
  const envelope = previewEnvelope.safeParse(await jsonBody(request, 4096));
  if (!envelope.success) throw invalidGrant();
  const { payload, signature } = envelope.data;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(integrationConfig(env).secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
  if (!await crypto.subtle.verify('HMAC', key, bytes, encoder.encode(payload))) throw invalidGrant();
  let raw: unknown;
  try { raw = JSON.parse(payload); } catch { throw invalidGrant(); }
  const claims = previewClaims.safeParse(raw);
  if (!claims.success || claims.data.projectId !== projectId) throw invalidGrant();
  const age = Date.now() - claims.data.issuedAt;
  if (age > 15_000 || age < -1_000) throw invalidGrant();
  const { principal, ids, expectedVersion } = claims.data;
  return { principal, ids, expectedVersion };
}

export function registerProjectIntegration(app: Hono<HonoEnv>) {
  app.post('/projects/status-batch', async c => {
    const entryStarted = performance.now();
    await verifyMaterialsSecret(c.req.raw, c.env);
    const parsed = statusBatch.safeParse(await jsonBody(c.req.raw, 4096));
    if (!parsed.success) throw new ApiError(400, 'invalid_project_service', '项目服务参数无效。');
    const readStarted = performance.now();
    // This direct read has one live identity owner; no coordinator boundary
    // separates this validated input from its per-project access checks.
    const response = await readProjectServiceStatusBatch(c.env, parsed.data.principal, parsed.data.projectIds);
    const result = new Response(response.body, response);
    const finished = performance.now();
    result.headers.append('Server-Timing', `wr-status-pre;dur=${(readStarted - entryStarted).toFixed(1)}, wr-status-direct;dur=${(finished - readStarted).toFixed(1)}, wr-status-entry;dur=${(finished - entryStarted).toFixed(1)}`);
    result.headers.set('Cache-Control', 'no-store');
    result.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return result;
  });
  for (const action of ['status', 'preview', 'preview-media', 'publish', 'refresh-publication', 'publication-status', 'assets/:assetId'] as const) {
    app.post('/projects/:projectId/' + action, async c => {
      const marker = c.req.header('X-WR-Private-Preview');
      if (marker === undefined) await verifyMaterialsSecret(c.req.raw, c.env);
      else if (action !== 'preview-media' || marker !== 'v1' || c.req.raw.headers.has('X-Web-Radar-Secret')
        || c.req.raw.headers.has('Authorization') || c.req.raw.headers.has('Cookie')) throw invalidGrant();
      const projectId = c.req.param('projectId')!;
      const assetId = c.req.param('assetId');
      if (!z.uuid().safeParse(projectId).success || (assetId && !/^[A-Za-z0-9_-]{1,200}$/.test(assetId)))
        throw new ApiError(400, 'invalid_project_service', '项目或素材标识无效。');
      const schema = action === 'preview-media' ? previewMedia : action === 'preview' ? preview : action === 'publish' ? publish : action === 'refresh-publication' ? refresh : action === 'publication-status' ? publication : assetId || action === 'status' ? versionedRead : base;
      const parsed = marker === 'v1'
        ? { success: true as const, data: await edgePreviewMedia(c.req.raw, c.env, projectId) }
        : schema.safeParse(await jsonBody(c.req.raw, 4096));
      if (!parsed.success) throw new ApiError(400, 'invalid_project_service', '项目服务参数无效。');
      const { principal: identity, ...options } = parsed.data;
      const authStarted = performance.now();
      const versionedPreview = (action === 'preview' || action === 'preview-media' || assetId) && 'expectedVersion' in options && typeof options.expectedVersion === 'number'
        ? options.expectedVersion : undefined;
      const principal = await currentMaterialsPrincipal(c.env, identity, versionedPreview || action === 'status' ? 'batch' : undefined);
      const coordinatorStarted = performance.now();
      const url = new URL(`https://coordinator.internal/internal/product-radar-projects/${projectId}/${assetId ? 'assets/' + assetId : action}`);
      const headers = new Headers({ 'X-WR-Principal': encodeURIComponent(JSON.stringify(principal)), 'Content-Type': 'application/json' });
      if (assetId && c.req.header('Range')) headers.set('Range', c.req.header('Range')!);
      // Read operations stay GET internally, so preview/status never start background work.
      const mutating = action === 'publish' || action === 'refresh-publication';
      if (!mutating && action !== 'preview-media') for (const [key, value] of Object.entries(options)) url.searchParams.set(key, String(value));
      const statusRead = action === 'status' || action === 'publication-status';
      const media = assetId ? { id: assetId, request: new Request(url, { headers }) }
        : 'ids' in options && Array.isArray(options.ids) ? { ids: options.ids } : undefined;
      const direct = versionedPreview ? await readArchivedPreview(c.env, principal, projectId, versionedPreview, url.searchParams, media) : undefined;
      const response = direct ?? (statusRead ? await readProjectServiceStatus(c.env, principal, projectId, action, url.searchParams)
        : await c.env.COORDINATOR.getByName('global').fetch(new Request(url, {
        method: mutating ? 'POST' : 'GET', headers,
        body: mutating ? JSON.stringify(options) : undefined,
      })));
      const result = new Response(response.body, response);
      result.headers.append('Server-Timing', `wr-auth;dur=${(coordinatorStarted - authStarted).toFixed(1)}, ${direct ? 'wr-preview-direct' : statusRead ? 'wr-status-direct' : 'wr-coordinator'};dur=${(performance.now() - coordinatorStarted).toFixed(1)}`);
      result.headers.set('Cache-Control', 'no-store');
      result.headers.set('X-Robots-Tag', 'noindex, nofollow');
      return result;
    });
  }
}
