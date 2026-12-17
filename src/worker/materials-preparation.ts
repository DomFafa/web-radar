import type { MaterialsMedia, MaterialsSubmission } from '../shared/materials';
import type { Asset } from '../shared/model';
import type { AppEnv } from './env';
import { ApiError, canonical, sha256 } from './http';
import { checkedMaterialsMedia } from './materials-media';
import { websiteResultAssetKey } from './website-results';

const hour = 3_600_000;
const prefix = 'materials-stage:';
const assetPrefix = 'prepared-';
const stageScope = async (userId: string, workspaceId: string) => prefix + await sha256(canonical([userId, workspaceId]));

// The namespace is random, private and specific to this owner's draft. It grants
// no project access or quota. Revisions may reuse only an identical descriptor.
export async function preparedAssetId(projectId: string, media: MaterialsMedia) {
  return assetPrefix + await sha256(canonical([projectId, media]));
}

export async function prepareMaterialsPair(env: AppEnv, input: {
  userId: string; workspaceId: string; materialsId: string; media: MaterialsMedia;
}, bytes: Uint8Array) {
  const { userId, workspaceId, materialsId, media } = input;
  const scope = await stageScope(userId, workspaceId);
  const now = Date.now();
  await env.DB.prepare('INSERT OR IGNORE INTO idempotency(scope,request_id,fingerprint,result) VALUES(?,?,?,?)')
    .bind(scope, materialsId, crypto.randomUUID(), JSON.stringify({ expiresAt: now + 24 * hour })).run();
  const row = await env.DB.prepare(`SELECT fingerprint FROM idempotency WHERE scope=? AND request_id=?
    AND json_extract(result,'$.expiresAt')>? AND json_extract(result,'$.submissionId') IS NULL`)
    .bind(scope, materialsId, now).first<{fingerprint: string}>();
  if (!row) throw new ApiError(409, 'materials_stage_closed', '资料已提交或已过期。');
  const projectId = row.fingerprint;
  const id = await preparedAssetId(projectId, media);
  const keys = [`projects/${projectId}/assets/${id}`, websiteResultAssetKey(projectId, 1, id)];
  const results = await Promise.allSettled(keys.map(key => env.MEDIA.put(key, bytes, {
    sha256: media.sha256, httpMetadata: { contentType: media.mimeType },
    customMetadata: { sha256: media.sha256, deliverySource: 'prepared' },
  })));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Only the same submission can retry a claim. Competing creates use fresh IDs.
export async function claimPreparedProject(env: AppEnv, input: MaterialsSubmission) {
  const {userId, workspaceId} = input.principal;
  const scope = await stageScope(userId, workspaceId);
  const row = await env.DB.prepare(`UPDATE idempotency SET result=json_set(result,'$.submissionId',?)
    WHERE scope=? AND request_id=? AND json_extract(result,'$.expiresAt')>?
    AND (json_extract(result,'$.submissionId') IS NULL OR json_extract(result,'$.submissionId')=?)
    RETURNING fingerprint`).bind(input.submissionId, scope, input.source.materialsId, Date.now(), input.submissionId)
    .first<{fingerprint: string}>();
  return row?.fingerprint;
}

// R2 enforces sha256 at PUT. User metadata alone cannot attest to the bytes.
// Older listings without the native checksum fall back to a bounded byte check.
export async function matchesPreparedMedia(env: AppEnv, key: string, media: MaterialsMedia, index?: Map<string, R2Object>) {
  try {
    const saved = index ? index.get(key) : await env.MEDIA.head(key);
    if (!saved || saved.size !== media.bytes || saved.httpMetadata?.contentType !== media.mimeType ||
      saved.customMetadata?.sha256 !== media.sha256 || saved.customMetadata.deliverySource !== 'prepared') return false;
    const digest = saved.checksums?.sha256;
    if (digest) return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('') === media.sha256;
    const object = await env.MEDIA.get(key);
    if (!object) return false;
    await checkedMaterialsMedia(new Response(object.body, { headers: {
      'Content-Length': String(object.size), 'Content-Type': object.httpMetadata?.contentType ?? '',
    }}), media);
    return true;
  } catch {
    return false;
  }
}

// A closed reservation may still own a retryable transfer. Retain its marker
// until the durable receipt settles. Never infer billing from project existence:
// a deleted project can still have an independent paid result.
export async function cleanupPreparedMedia(env: AppEnv) {
  const rows = await env.DB.prepare(`SELECT s.scope,s.request_id,s.fingerprint,o.result AS operation
    FROM idempotency s LEFT JOIN idempotency o ON o.scope='materials:' || substr(s.scope,?)
      AND o.request_id=json_extract(s.result,'$.submissionId')
    WHERE s.scope GLOB 'materials-stage:*' AND json_extract(s.result,'$.expiresAt')<?
      AND (o.result IS NULL OR json_extract(o.result,'$.cleaned')=1 OR json_extract(o.result,'$.receipt.state')='accepted')
    ORDER BY json_extract(s.result,'$.expiresAt') LIMIT 20`)
    .bind(prefix.length + 1, Date.now() - hour).all<{scope:string; request_id:string; fingerprint:string; operation:string|null}>();
  for (const row of rows.results) {
    const projectId = row.fingerprint;
    const operation = row.operation && JSON.parse(row.operation);
    const retained = new Set<string>();
    if (operation?.projectId === projectId && operation.receipt.state === 'accepted') {
      for (const asset of Object.values(operation.assets) as Asset[]) {
        retained.add(asset.key);
        retained.add(websiteResultAssetKey(projectId, 1, asset.id));
      }
    }
    await discardUnusedPairs(env, projectId, retained);
    await env.DB.prepare('DELETE FROM idempotency WHERE scope=? AND request_id=? AND fingerprint=?')
      .bind(row.scope, row.request_id, projectId).run();
  }
}

export async function discardUnusedPairs(env: AppEnv, projectId: string, retained = new Set<string>()) {
  for (const path of [`projects/${projectId}/assets/${assetPrefix}`, websiteResultAssetKey(projectId, 1, assetPrefix)]) {
    let cursor: string | undefined;
    do {
      const page = await env.MEDIA.list({prefix: path, cursor});
      const keys = page.objects.map(o => o.key).filter(key => key.startsWith(path) && !retained.has(key));
      if (keys.length) await env.MEDIA.delete(keys);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
}
