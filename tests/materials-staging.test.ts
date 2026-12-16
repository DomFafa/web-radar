import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { MaterialsMedia, MaterialsSubmission } from '../src/shared/materials';
import type { AppEnv } from '../src/worker/env';
import { createIntegrationApp } from '../src/worker/integration';
import { cleanupStagedMedia, readStagedMedia } from '../src/worker/materials-staging';
import { materialsFixture, materialsPng } from './fixtures/materials';
import { testDb } from './helpers/db';

function stagingBucket() {
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType: string }>();
  return {
    objects,
    put: vi.fn(async (key: string, bytes: Uint8Array, options: { httpMetadata: { contentType: string } }) => {
      objects.set(key, { bytes: new Uint8Array(bytes), contentType: options.httpMetadata.contentType });
    }),
    get: vi.fn(async (key: string) => {
      const o = objects.get(key);
      return o ? { size: o.bytes.length, body: new Response(o.bytes).body, httpMetadata: { contentType: o.contentType } } : null;
    }),
    list: vi.fn(async ({ prefix, limit }: { prefix: string; limit: number }) => ({
      objects: [...objects.keys()].filter(k => k.startsWith(prefix)).sort().slice(0, limit).map(key => ({ key })),
    })),
    delete: vi.fn(async (keys: string[]) => { for (const key of keys) objects.delete(key); }),
  };
}

describe('private product media staging', () => {
  const app = createIntegrationApp();
  const secret = 's'.repeat(40);
  let env: AppEnv, input: MaterialsSubmission, media: MaterialsMedia, bucket: ReturnType<typeof stagingBucket>;
  const metadata = (changes = {}) => encodeURIComponent(JSON.stringify({
    userId: input.principal.userId, workspaceId: input.principal.workspaceId, ...input.source, media, ...changes,
  }));
  const post = (headers = {}, body: BodyInit | null = materialsPng) => app.request('/materials-stage', {
    method: 'POST', body,
    headers: { 'Content-Type': media.mimeType, 'X-Web-Radar-Secret': secret, 'X-Web-Radar-Stage': metadata(), ...headers },
  }, env);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-16T23:59:59Z'));
    input = await materialsFixture();
    input.confirmation.confirmedAt = new Date().toISOString();
    media = input.materials.media[0];
    media.sourceAssetId = media.id;
    media.sourceVersion = media.sha256;
    bucket = stagingBucket();
    env = {
      DB: testDb(), MEDIA: bucket, PRODUCT_RADAR_BASE_URL: 'https://product.example.com',
      PRODUCT_RADAR_INTEGRATION_SECRET: secret, APP_ORIGIN: 'https://web-radar.net',
    } as unknown as AppEnv;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ protocolVersion: 1, principal: input.principal })));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('writes an opaque, repeatable key and returns no project, URL or object data', async () => {
    const result = await post();
    expect(result.status).toBe(204);
    expect(await result.text()).toBe('');
    expect((await post()).status).toBe(204);
    expect([...bucket.objects.keys()]).toEqual([expect.stringMatching(/^materials-stage\/v1\/2026-12-16T23\/[a-f0-9]{64}$/)]);
    expect(bucket.put).toHaveBeenCalledWith(expect.any(String), materialsPng, {
      sha256: media.sha256, httpMetadata: { contentType: media.mimeType },
    });
    expect(await readStagedMedia(env, input, media)).toEqual(materialsPng);
    expect(bucket.list).not.toHaveBeenCalled();
  });

  it('rejects a bad secret, malformed envelope, mutable version and unverified or read-only identity before writing', async () => {
    expect((await post({ 'X-Web-Radar-Secret': 'bad' })).status).toBe(401);
    for (const value of ['%', metadata({ revision: 2 }), metadata({ media: { ...media, sourceVersion: '1' } }),
      metadata({ media: { ...media, sourceAssetId: 'different' } }), metadata({ extra: true })])
      expect((await post({ 'X-Web-Radar-Stage': value })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect((await post({ 'X-Web-Radar-Stage': metadata({ workspaceId: 'other' }) })).status).toBe(403);
    expect((await post({}, null)).status).toBe(400);
    await env.DB.prepare("UPDATE wr_members SET role='viewer' WHERE user_id=?").bind(input.principal.userId).run();
    expect((await post()).status).toBe(403);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('checks MIME, size, dimensions and digest before writing', async () => {
    expect((await post({ 'Content-Type': 'image/jpeg' })).status).toBe(409);
    expect((await post({}, materialsPng.slice(1))).status).toBe(409);
    expect((await post({ 'X-Web-Radar-Stage': metadata({ media: { ...media, height: 2 } }) })).status).toBe(409);
    const modified = materialsPng.slice();
    modified[modified.length - 1] ^= 1;
    expect((await post({}, modified)).status).toBe(409);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('does not expose storage failure details to the sender', async () => {
    bucket.put.mockRejectedValueOnce(new Error('materials-stage/v1/private-object ' + secret));
    const failed = await post();
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toMatch(/private-object|s{40}/);
    expect(bucket.objects.size).toBe(0);
  });

  it('scopes each lookup to an initial create, owner, workspace, task and exact media descriptor', async () => {
    expect((await post()).status).toBe(204);
    const { principal, source } = input;
    expect(await readStagedMedia(env, { ...input, source: { ...source, revision: 2 } }, media)).toBeUndefined();
    expect(await readStagedMedia(env, { ...input, target: { mode: 'update', projectId: 'p', expectedVersion: 1 } }, media)).toBeUndefined();
    expect(await readStagedMedia(env, input, { ...media, sourceVersion: '1' })).toBeUndefined();
    expect(bucket.get).not.toHaveBeenCalled();
    expect(await readStagedMedia(env, { ...input, principal: { ...principal, userId: 'other' } }, media)).toBeUndefined();
    expect(await readStagedMedia(env, { ...input, principal: { ...principal, workspaceId: 'other' } }, media)).toBeUndefined();
    expect(await readStagedMedia(env, { ...input, source: { ...source, materialsId: 'other' } }, media)).toBeUndefined();
    expect(await readStagedMedia(env, input, { ...media, width: 2 })).toBeUndefined();
    expect(await readStagedMedia(env, input, { ...media, id: 'other', sourceAssetId: 'other' })).toBeUndefined();
  });

  it('treats damaged, failed and stalled reads as cache misses', async () => {
    expect((await post()).status).toBe(204);
    const [saved] = bucket.objects.values();
    saved.bytes[saved.bytes.length - 1] ^= 1;
    expect(await readStagedMedia(env, input, media)).toBeUndefined();
    bucket.get.mockRejectedValueOnce(new Error('unavailable'));
    expect(await readStagedMedia(env, input, media)).toBeUndefined();
    bucket.get.mockImplementationOnce(() => new Promise(() => {}));
    const pending = readStagedMedia(env, input, media);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await pending).toBeUndefined();
  });

  it('retains the previous UTC hour, expires before cleanup and only deletes old staging objects', async () => {
    expect((await post()).status).toBe(204);
    const [oldKey] = bucket.objects.keys();
    vi.setSystemTime(new Date('2026-12-17T00:59:59Z'));
    expect(await readStagedMedia(env, input, media)).toEqual(materialsPng);
    await cleanupStagedMedia(env);
    expect(bucket.delete).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-12-17T01:00:00Z'));
    expect(await readStagedMedia(env, input, media)).toBeUndefined();
    expect((await post()).status).toBe(204);
    for (const key of ['other/' + oldKey, oldKey + '.json']) bucket.objects.set(key, bucket.objects.get(oldKey)!);
    await cleanupStagedMedia(env);
    expect(bucket.delete).toHaveBeenCalledWith([oldKey]);
    expect(bucket.objects.size).toBe(3);
    expect(await readStagedMedia(env, input, media)).toEqual(materialsPng);
  });

  it('retries an interrupted cleanup in bounded batches without a persistent cursor', async () => {
    const stored = { bytes: materialsPng, contentType: media.mimeType };
    for (let i = 0; i < 1001; i++)
      bucket.objects.set('materials-stage/v1/2026-12-16T20/' + i.toString(16).padStart(64, '0'), stored);
    bucket.delete.mockRejectedValueOnce(new Error('retry'));
    await expect(cleanupStagedMedia(env)).rejects.toThrow('retry');
    expect(bucket.objects.size).toBe(1001);
    await cleanupStagedMedia(env);
    expect(bucket.objects.size).toBe(1);
    await cleanupStagedMedia(env);
    expect(bucket.objects.size).toBe(0);
  });
});
