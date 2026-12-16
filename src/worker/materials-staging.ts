import { z } from 'zod';
import { writeBusiness } from '../shared/access';
import { materialsMediaSchema, materialsPrincipalSchema, materialsSubmissionSchema, type MaterialsMedia, type MaterialsSubmission } from '../shared/materials';
import type { AppEnv } from './env';
import { ApiError, canonical, sha256 } from './http';
import { currentMaterialsPrincipal, verifyMaterialsSecret } from './materials-auth';
import { checkedMaterialsMedia } from './materials-media';
import { prepareMaterialsPair } from './materials-preparation';

const stageSchema = materialsSubmissionSchema.shape.source.extend({
  userId: materialsPrincipalSchema.shape.userId,
  workspaceId: materialsPrincipalSchema.shape.workspaceId,
  media: materialsMediaSchema,
});
const prefix = 'materials-stage/v1/';
const hour = 3_600_000;
const bucket = (time: number) => prefix + new Date(time).toISOString().slice(0, 13) + '/';
const eligible = (media: MaterialsMedia) => media.id === media.sourceAssetId && media.sourceVersion === media.sha256;

/** Private media only. No project, receipt or quota exists at this point. */
export async function stageMaterialsMedia(env: AppEnv, request: Request): Promise<void> {
  await verifyMaterialsSecret(request, env);
  const encoded = request.headers.get('X-Web-Radar-Stage');
  let raw: unknown;
  try {
    if (encoded && encoded.length <= 16_384) raw = JSON.parse(decodeURIComponent(encoded));
  } catch { /* Invalid metadata is rejected below without echoing the header. */ }
  const parsed = stageSchema.safeParse(raw);
  const paired = request.headers.get('X-Web-Radar-Prepare') === 'paired-v1';
  if (!parsed.success || (!paired && parsed.data.revision !== 1) || !eligible(parsed.data.media))
    throw new ApiError(400, 'invalid_materials_stage', '预传素材信息无效。');
  const { userId, workspaceId, media } = parsed.data;
  const principal = await currentMaterialsPrincipal(env, { userId, workspaceId });
  if (!writeBusiness(principal)) throw new ApiError(403, 'read_only_role', '当前角色不能接收项目资料。');
  if (!request.body) throw new ApiError(400, 'missing_media', '缺少预传图片。');
  const bytes = await checkedMaterialsMedia(new Response(request.body, { headers: request.headers }), media);
  if (paired) return prepareMaterialsPair(env, parsed.data, bytes);
  const digest = await sha256(canonical(parsed.data));
  await env.MEDIA.put(bucket(Date.now()) + digest, bytes, {
    sha256: media.sha256, httpMetadata: { contentType: media.mimeType },
  });
}

/** The confirmed submission determines the entire key. A cache miss never blocks normal delivery. */
export async function readStagedMedia(env: AppEnv, input: MaterialsSubmission, media: MaterialsMedia): Promise<Uint8Array | undefined> {
  if (input.target.mode !== 'create' || input.source.revision !== 1 || !eligible(media)) return;
  const { userId, workspaceId } = input.principal;
  const now = Date.now();
  const read = async () => {
    const digest = await sha256(canonical({ userId, workspaceId, ...input.source, media }));
    for (const time of [now, now - hour]) {
      const object = await env.MEDIA.get(bucket(time) + digest);
      if (!object) continue;
      const headers = { 'Content-Length': String(object.size), 'Content-Type': object.httpMetadata?.contentType ?? '' };
      return checkedMaterialsMedia(new Response(object.body, { headers }), media);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 2000);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** UTC-hour keys sort oldest first. Re-list the first batch on each cron even after an interrupted delete. */
export async function cleanupStagedMedia(env: AppEnv): Promise<void> {
  const cutoff = bucket(Date.now() - hour);
  const { objects } = await env.MEDIA.list({ prefix, limit: 1000 });
  const keys = objects.map(o => o.key).filter(key =>
    key.startsWith(prefix) && key < cutoff && /^\d{4}-\d{2}-\d{2}T\d{2}\/[a-f0-9]{64}$/.test(key.slice(prefix.length)));
  if (keys.length) await env.MEDIA.delete(keys);
}
