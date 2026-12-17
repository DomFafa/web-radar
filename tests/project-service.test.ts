import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { loadWebsiteResult, renderWebsiteResult, saveWebsiteResult, websiteResultKey } from '../src/worker/website-results';
import { createIntegrationApp } from '../src/worker/integration';
import { DomainService } from '../src/worker/domain-service';
import { DomainStore } from '../src/worker/domain-store';
import { fixtureProviders } from '../src/worker/providers/fixtures';
import { ProviderError } from '../src/worker/provider-contract';
import { materialsFixture, materialsPng } from './fixtures/materials';
import { testDb } from './helpers/db';
import { listProjectSummaries } from '../src/worker/project-queries';
import { typedMaterialsFixture } from './fixtures/materials-typed';
import { draftFromMaterials } from '../src/worker/materials-service';
import { templateMediaRequirements } from '../src/shared/template-media';
import { frozenMaterialsPreviewRuntime } from '../src/templates/releases/baseline-preview-20260922';
import { productMotionPrepareSource, productMotionSource } from '../src/templates/themes/product-motion-source';
import { ApiError } from '../src/worker/http';
import type { AppEnv } from '../src/worker/env';
import type { Asset, Job, Principal, Project, PublicMediaManifest, Release } from '../src/shared/model';

// Exercise the actual service boundary, durable receiver, renderer and publication queue.
describe('Product Radar private project service', () => {
  let env: AppEnv, domain: DomainService, store: DomainStore;
  let fixture: Awaited<ReturnType<typeof materialsFixture>>, current: Principal, revoked: boolean;
  let providers: ReturnType<typeof fixtureProviders>;
  const app = createIntegrationApp();
  const secret = 's'.repeat(40);
  const enhancedTemplates = ['auravell', 'careflow-healthcare', 'toorun-early-learning', 'lumi-business', 'mello-coffee'];
  const objects = new Map<string, { bytes: Uint8Array; options: any }>();
  beforeEach(async () => {
    fixture = await materialsFixture(2); fixture.principal.email='member@example.com'; current = structuredClone(fixture.principal); revoked = false; objects.clear();
    const db = testDb();
    for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql') && !f.startsWith('0001')).sort()) await db.exec(readFileSync('migrations/' + file, 'utf8'));
    const bucket = {
      async put(key: string, value: any, options: any) { objects.set(key, { bytes: new Uint8Array(await new Response(value).arrayBuffer()), options }); },
      async get(key: string) { const o = objects.get(key); return o ? { size: o.bytes.length, body: new Response(o.bytes.slice()).body, httpMetadata: o.options?.httpMetadata, customMetadata: o.options?.customMetadata, arrayBuffer: async () => o.bytes.slice().buffer, text: async () => new TextDecoder().decode(o.bytes) } : null; },
      async head(key: string) { return this.get(key); },
      async delete(keys: string | string[]) { for (const key of typeof keys === 'string' ? [keys] : keys) objects.delete(key); },
    };
    env = { DB: db, MEDIA: bucket, ENVIRONMENT: 'test', TEST_PROVIDERS: 'true', APP_ORIGIN: 'http://127.0.0.1:8788', PRODUCT_RADAR_BASE_URL: 'https://product.example.com', PRODUCT_RADAR_PARENT_ORIGINS: fixture.parentOrigin, PRODUCT_RADAR_INTEGRATION_SECRET: secret } as unknown as AppEnv;
    providers = fixtureProviders(env);
    vi.spyOn(providers, 'publish'); vi.spyOn(providers, 'resolveHostingTarget');
    domain = new DomainService(env, { schedule: async () => {} }, providers); store = new DomainStore(db);
    env.COORDINATOR = { getByName: () => ({ fetch: (request: Request) => domain.fetch(request) }) } as unknown as AppEnv['COORDINATOR'];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/context') ? revoked ? Response.json({}, { status: 403 }) : Response.json({ protocolVersion: 1, principal: current }) : new Response(materialsPng, { headers: { 'content-type': 'image/png' } })));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const post = (path: string, body: object = {}, key = secret) => app.request('http://127.0.0.1:8788' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Web-Radar-Secret': key }, body: JSON.stringify({ principal: { userId: current.userId, workspaceId: current.workspaceId }, ...body }) }, env);
  const call = (id: string, action: string, body = {}) => post(`/projects/${id}/${action}`, body);
  const accepted = async () => {
    expect((await post('/materials-submissions', fixture)).status).toBe(202);
    await domain.tick();
    const receipt: any = await (await post(`/materials-submissions/${fixture.submissionId}/status`, { principal: fixture.principal })).json();
    expect(receipt).toMatchObject({ state: 'accepted', autoPublish: false, nextAction: 'open-web-radar' });
    return (await store.one<Project>('projects', receipt.projectId))!;
  };
  it('wakes just the receiver on materials submission and polls, retaining full alarm recovery', async () => {
    expect((await post('/materials-submissions', fixture)).status).toBe(202);
    const prepare = vi.spyOn(env.DB, 'prepare');
    const queriesJobs = () => prepare.mock.calls.some(([sql]) => /FROM jobs\b/i.test(sql));
    await domain.tick('/internal/materials-submissions');
    await domain.tick(`/internal/materials-submissions/${fixture.submissionId}/status`);
    expect(queriesJobs()).toBe(false);
    const response = await post(`/materials-submissions/${fixture.submissionId}/status`, { principal: fixture.principal });
    expect(await response.json()).toMatchObject({ state: 'accepted', autoPublish: false });
    await domain.tick();
    expect(queriesJobs()).toBe(true);
  });
  const largeProject = async () => {
    const p = await accepted(), input = await typedMaterialsFixture('senseng-candy', 18);
    const materials = input.materials;
    for (let i = 0; materials.media.length < 110; i++) {
      const product = materials.products[i % materials.products.length], id = `extra-gallery-${i}`;
      const bytes = Buffer.concat([materialsPng, Buffer.from(id)]);
      materials.media.push({ ...materials.media[0], id, bytes: bytes.length, sha256: Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex') });
      materials.imageBindings.push({ ...materials.imageBindings.find(b => b.slotId === 'product-gallery' && b.productId === product.id)!, mediaId: id, itemIndex: product.galleryMediaIds.length });
      product.galleryMediaIds.push(id);
    }
    const assets: Record<string, Asset> = {};
    for (const media of materials.media) {
      const asset: Asset = { id: 'large-' + media.id, projectId: p.id, key: 'large/' + media.id, sha256: media.sha256,
        contentType: media.mimeType, size: media.bytes, filename: media.id, origin: 'import', createdAt: new Date().toISOString() };
      assets[media.id] = asset;
      await store.insert('assets', asset).run();
      objects.set(asset.key, { bytes: Uint8Array.from(Buffer.concat([materialsPng, Buffer.from(media.id)])), options: { httpMetadata: { contentType: media.mimeType } } });
    }
    p.draft = draftFromMaterials(input, assets);
    await store.update('projects', p).run();
    return { p, assets: Object.values(assets) };
  };
  it('queues 110 materials within the caller budget despite storage latency and deduplicates replay', async () => {
    const { p, assets } = await largeProject(); expect(assets).toHaveLength(110);
    vi.useFakeTimers();
    const pause = () => new Promise(resolve => setTimeout(resolve, 250));
    const prepare = env.DB.prepare.bind(env.DB); let assetReads = 0;
    const delayed = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...args: unknown[]) => delayed(target.bind(...args));
        if (key === 'first' || key === 'all') return async (...args: unknown[]) => {
          assetReads++; await pause(); return Reflect.apply(target[key], target, args);
        };
        return Reflect.get(target, key);
      },
    });
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => /SELECT data FROM assets\b/.test(sql) ? delayed(prepare(sql)) : prepare(sql));
    const head = env.MEDIA.head.bind(env.MEDIA); let active = 0, peak = 0;
    const heads = vi.spyOn(env.MEDIA, 'head').mockImplementation(async key => {
      active++; peak = Math.max(peak, active);
      try { await pause(); return await head(key); } finally { active--; }
    });
    const body = { requestId: crypto.randomUUID(), expectedVersion: p.version }, started = Date.now();
    const pending = call(p.id, 'publish', body);
    // Authentication uses native Web Crypto before the first simulated storage request.
    await vi.waitUntil(() => vi.getTimerCount() > 0);
    await vi.runAllTimersAsync(); const response = await pending;
    expect(response.status).toBe(200);
    const first: any = await response.json(); expect(first.publication.status).toBe('queued');
    const elapsedMs = Date.now() - started;
    expect(elapsedMs, `enqueue took ${elapsedMs} ms with ${assetReads} asset reads`).toBeLessThan(10_000);
    expect(assetReads).toBe(1); expect(heads).toHaveBeenCalledTimes(110);
    expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(4);
    const replay: any = await (await call(p.id, 'publish', body)).json();
    expect(replay.publication.jobId).toBe(first.publication.jobId);
    expect(await store.list('jobs')).toHaveLength(1); expect(await store.list('releases')).toHaveLength(1);
    expect(assetReads).toBe(1); expect(heads).toHaveBeenCalledTimes(110); expect(providers.publish).not.toHaveBeenCalled();
  });
  it.each(['missing-record', 'foreign-project', 'wrong-type', 'missing-object'] as const)('rejects %s among 110 materials before creating a publication', async failure => {
    const { p, assets } = await largeProject(), asset = assets.at(-1)!;
    if (failure === 'missing-record') await store.delete('assets', asset.id).run();
    if (failure === 'foreign-project') {
      const foreign = { ...p, id: crypto.randomUUID() }; await store.insert('projects', foreign).run();
      await store.delete('assets', asset.id).run(); await store.insert('assets', { ...asset, projectId: foreign.id }).run();
    }
    if (failure === 'wrong-type') await store.update('assets', { ...asset, contentType: 'video/mp4' }).run();
    if (failure === 'missing-object') objects.delete(asset.key);
    const response = await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version });
    expect(response.status).toBe(failure === 'wrong-type' ? 400 : failure === 'missing-object' ? 409 : 404);
    expect(await response.json()).toMatchObject({ code: failure === 'wrong-type' ? 'materials_asset_type' : failure === 'missing-object' ? 'asset_unavailable' : 'asset_not_found' });
    expect(await store.list('jobs')).toHaveLength(0); expect(await store.list('releases')).toHaveLength(0);
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('renders confirmed pages with authenticated media and navigation without generation or publication', async () => {
    fixture.principal.workspaceRole='member';current.workspaceRole='member';
    const project = await accepted();
    const state = await call(project.id, 'status'); expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ schemaVersion: 'wr-project-service-v1', projectVersion: 1, languages: ['en'], products: [{ id: 'p0' }, { id: 'p1' }], publication: { status: 'idle' } });
    const base = `/api/web-radar/projects/${project.id}`;
    for (const page of ['home', 'catalog', 'detail', 'about', 'contact']) {
      const response = await call(project.id, 'preview', { page, productId: 'p1', expectedVersion: 1, proxyBasePath: base }); expect(response.status).toBe(200);
      const data: any = await response.json();
      expect(data.html).toContain('True Brand'); expect(data.html).toContain('noindex');
      expect(data.html).not.toContain(`/api/projects/${project.id}/assets/`);
      expect(data.html).toContain(base + '/preview?');
      if (page === 'detail') expect(data.html).toContain('Actual toy 1');
      if (page === 'contact') expect(data.html).toContain(' disabled');
    }
    const id = project.draft.products[0].imageAssetId!;
    const asset = await call(project.id, 'assets/' + id); expect(asset.status).toBe(200); expect(asset.headers.get('Cache-Control')).toBe('no-store'); expect(new Uint8Array(await asset.arrayBuffer())).toEqual(materialsPng);
    expect(await store.list('jobs')).toHaveLength(0); expect(await store.list('releases')).toHaveLength(0); expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('hints only the current authorized archived homepage and tolerates unavailable optional reads', async () => {
    const p = await accepted(), key = websiteResultKey(p.id, p.version);
    const ids = ['a','b','c'].map(letter => 'prepared-' + letter.repeat(64));
    p.draft.products[0].imageAssetId = ids[0];
    await store.update('projects', p).run();
    const [file] = await store.list<Asset>('assets', 'project_id=?', [p.id]);
    const assets = ids.map(id => ({ ...file, id, key: `website-results/${p.id}/${p.version}/assets/${id}` }));
    const path = (id: string) => `/api/web-radar/projects/${p.id}/assets/${id}?expectedVersion=${p.version}`;
    const pages = { 'en/index.html': [ids[0],ids[1],ids[1]].map(path).join(' '), 'en/contact/index.html': path(ids[2]) };
    const set = (project = p) => objects.set(key, { bytes: new TextEncoder().encode(JSON.stringify({ project, assets, pages })), options: {} });
    const status = async () => {
      const response = await call(p.id, 'status');
      expect(response.status).toBe(200);
      return await response.json() as { homeMediaIds?: string[] };
    };
    set();
    const batch = vi.spyOn(env.DB, 'batch');
    expect((await status()).homeMediaIds).toEqual(ids.slice(0,2));
    expect(batch).toHaveBeenCalledTimes(2);
    set({ ...p, version: p.version + 1 }); expect((await status()).homeMediaIds).toBeUndefined();
    set({ ...p, id: crypto.randomUUID() }); expect((await status()).homeMediaIds).toBeUndefined();
    set({ ...p, workspaceId: 'different' }); expect((await status()).homeMediaIds).toBeUndefined();
    set();
    const get = vi.spyOn(env.MEDIA, 'get');
    get.mockRejectedValueOnce(new Error('optional archive unavailable'));
    expect((await status()).homeMediaIds).toBeUndefined();
    get.mockImplementationOnce(() => new Promise<never>(() => {}));
    expect((await status()).homeMediaIds).toBeUndefined();
    get.mockClear();
    revoked = true;
    expect((await call(p.id, 'status')).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
  });
  it('reads an archived contact page and original images with one live permission check per request', async () => {
    const p = await accepted(), expectedVersion = p.version;
    const assets = await store.list<Asset>('assets', 'project_id=?', [p.id]);
    await saveWebsiteResult(env, p, await renderWebsiteResult(p), assets);
    const archive = (await loadWebsiteResult(env, p.id, expectedVersion))!;
    const ids = archive.assets.slice(0, 2).map(a => a.id);
    expect(ids).toHaveLength(2);
    const coordinator = vi.spyOn(env.COORDINATOR, 'getByName');
    vi.mocked(fetch).mockClear();
    const page = await call(p.id, 'preview', { page: 'contact', productId: 'p1', expectedVersion });
    expect(page.headers.get('Server-Timing')).toContain('wr-preview-direct');
    const data = await page.json() as { mediaHints: { page: string; productId?: string; ids: string[]; lang: string }[] };
    expect(data).toMatchObject({ page: 'contact', productId: 'p1', mediaBatchSize: 5 });
    for (const product of p.draft.products) {
      const hint = data.mediaHints.find(h => h.page === 'detail' && h.productId === product.id && h.lang === 'en');
      expect(hint?.ids).toContain(product.imageAssetId);
    }
    expect(data.mediaHints.flatMap(h => h.ids).every(id => archive.assets.some(file => file.id === id))).toBe(true);
    const get = vi.spyOn(env.MEDIA, 'get');
    const read = () => call(p.id, 'preview-media', { ids, expectedVersion });
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const form = await response.formData();
    for (const id of ids) expect(new Uint8Array(await (form.get(id) as File).arrayBuffer())).toEqual(materialsPng);
    expect(get).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(2);
    const single = await call(p.id, 'assets/' + ids[0], { expectedVersion });
    expect(single.headers.get('Cache-Control')).toBe('no-store');
    expect(single.headers.get('Server-Timing')).toContain('wr-preview-direct');
    expect(new Uint8Array(await single.arrayBuffer())).toEqual(materialsPng);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((await call(p.id, 'assets/foreign', { expectedVersion })).status).toBe(404);
    for (const input of [{ ids }, { ids: [ids[0], ids[0]], expectedVersion }, { ids: [...ids,'a','b','c','d'], expectedVersion }])
      expect((await call(p.id, 'preview-media', input)).status).toBe(400);
    expect((await call(p.id, 'preview-media', { ids: [ids[0], 'foreign'], expectedVersion })).status).toBe(404);
    expect((await call(p.id, 'preview-media', { ids, expectedVersion: 2 })).status).toBe(404);
    const record = objects.get(websiteResultKey(p.id, expectedVersion))!;
    archive.assets[0].size = 4 * 1024 * 1024;
    record.bytes = new TextEncoder().encode(JSON.stringify(archive));
    expect((await read()).status).toBe(413);
    archive.assets[0].key = 'other-project';
    record.bytes = new TextEncoder().encode(JSON.stringify(archive));
    expect((await read()).status).toBe(404);
    get.mockClear();
    revoked = true;
    expect((await read()).status).toBe(403);
    expect((await call(p.id, 'assets/' + ids[0], { expectedVersion })).status).toBe(403);
    expect((await call(p.id, 'preview', { page: 'contact', expectedVersion })).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
    expect(coordinator).not.toHaveBeenCalled();
    expect(providers.publish).not.toHaveBeenCalled();
  });
  it('avoids a redundant context round trip while measuring private preview phases', async () => {
    const p = await accepted(); vi.mocked(fetch).mockClear();
    const response = await call(p.id, 'preview'); expect(response.status).toBe(200);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/context'))).toHaveLength(2);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-auth;dur=[\d.]+/);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-coordinator;dur=[\d.]+/);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-render;dur=[\d.]+/);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-html;dur=[\d.]+/);
  });
  it.each(['status', 'publication-status'])('measures %s reads without changing the response, permissions or publication', async action => {
    const p = await accepted();
    const queued = await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version });
    const expected = await queued.json() as any;
    expect(queued.headers.get('Server-Timing')).not.toContain('wr-status-');
    const records = { project: await store.one('projects', p.id), jobs: await store.list('jobs'), releases: await store.list('releases') };
    vi.mocked(providers.resolveHostingTarget).mockClear();
    const coordinator = vi.spyOn(env.COORDINATOR, 'getByName');
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const context = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockClear().mockImplementation(async (...args) => {
      const response = await context(...args);
      if (String(args[0]).endsWith('/context')) clock += 19;
      return response;
    });
    const originalOne = DomainStore.prototype.one, originalList = DomainStore.prototype.list;
    const one = vi.spyOn(DomainStore.prototype, 'one').mockImplementation(async function(this: DomainStore, table, id) {
      const result = await originalOne.call(this, table, id);
      clock += table === 'projects' ? 23 : table === 'releases' ? 41 : 0;
      return result;
    });
    const list = vi.spyOn(DomainStore.prototype, 'list').mockImplementation(async function(this: DomainStore, ...args) {
      const result = await originalList.apply(this, args);
      if (args[0] === 'jobs') clock += 31;
      return result;
    });
    const response = await call(p.id, action);
    expect(response.status).toBe(200); expect(await response.json()).toEqual(expected);
    expect(coordinator).not.toHaveBeenCalled();
    const header = response.headers.get('Server-Timing')!;
    expect(header).toMatch(/^[a-z-]+;dur=\d+\.\d(?:,\s*[a-z-]+;dur=\d+\.\d)*$/);
    const timings = Object.fromEntries(header.split(/,\s*/).map(value => {
      const [name, duration] = value.split(';dur='); return [name, Number(duration)];
    }));
    expect(timings).toEqual({ 'wr-status-principal': 19, 'wr-status-project': 23,
      'wr-status-jobs': 31, 'wr-status-releases': 41, 'wr-status-assemble': 0,
      'wr-status-serialize': 0, 'wr-status-total': 114, 'wr-auth': 19, 'wr-status-direct': 114 });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/context'))).toHaveLength(2);
    expect(one.mock.calls.map(([table]) => table)).toEqual(['projects', 'releases']);
    expect(list.mock.calls.map(([table]) => table)).toEqual(['jobs']);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect({ project: await store.one('projects', p.id), jobs: await store.list('jobs'), releases: await store.list('releases') }).toEqual(records);
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('measures archived status without reading the live project or publication', async () => {
    const p = await accepted(), originalName = p.name;
    p.name = 'Changed live name'; p.version++; await store.update('projects', p).run();
    const one = vi.spyOn(DomainStore.prototype, 'one'), list = vi.spyOn(DomainStore.prototype, 'list'), coordinator = vi.spyOn(env.COORDINATOR, 'getByName');
    const response = await call(p.id, 'status', { expectedVersion: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ projectVersion: 1, name: originalName, publication: { status: 'idle' } });
    expect(response.headers.get('Server-Timing')).toMatch(/wr-status-project;dur=[\d.]+/);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-status-total;dur=[\d.]+/);
    expect(one).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
    expect(coordinator).not.toHaveBeenCalled();
    expect(providers.publish).not.toHaveBeenCalled();
  });
  it.each(['status', 'publication-status'])('keeps the second live identity check for direct %s reads', async action => {
    const p = await accepted(), records = { jobs: await store.list('jobs'), releases: await store.list('releases') };
    const coordinator = vi.spyOn(env.COORDINATOR, 'getByName'), one = vi.spyOn(DomainStore.prototype, 'one');
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json({ protocolVersion: 1, principal: current })).mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const response = await call(p.id, action);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(JSON.stringify({ message: '当前账号或工作区权限已失效。', code: 'product_radar_unavailable' }));
    expect(fetch).toHaveBeenCalledTimes(2); expect(one).not.toHaveBeenCalled(); expect(coordinator).not.toHaveBeenCalled();
    expect({ jobs: await store.list('jobs'), releases: await store.list('releases') }).toEqual(records);
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('preserves status bodies and errors across direct and internal reads without publication side effects', async () => {
    const p = await accepted();
    const cases = [
      { action: 'status', options: {}, status: 200 },
      { action: 'status', options: { expectedVersion: 1 }, status: 200 },
      { action: 'status', options: { expectedVersion: 2 }, status: 409 },
      { action: 'publication-status', options: { jobId: crypto.randomUUID() }, status: 404 },
    ];
    const coordinator = vi.spyOn(env.COORDINATOR, 'getByName');
    for (const item of cases) {
      const url = new URL(`https://coordinator.internal/internal/product-radar-projects/${p.id}/${item.action}`);
      for (const [name, value] of Object.entries(item.options)) url.searchParams.set(name, String(value));
      const internal = await domain.fetch(new Request(url, { headers: { 'X-WR-Principal': encodeURIComponent(JSON.stringify(current)) } }));
      const response = await call(p.id, item.action, item.options);
      expect(response.status).toBe(item.status); expect(await response.text()).toBe(await internal.text());
    }
    expect(coordinator).not.toHaveBeenCalled();
    expect(await store.list('jobs')).toEqual([]); expect(await store.list('releases')).toEqual([]);
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('reads 24 current statuses with one live principal check at the status owner and unchanged business records', async () => {
    const p = await accepted();
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version });
    const projects = [p];
    for (let i = 1; i < 24; i++) {
      const next = { ...p, id: crypto.randomUUID(), name: `Project ${i}` };
      await store.insert('projects', next).run(); projects.push(next);
    }
    const expected = await Promise.all(projects.map(async project => (await call(project.id, 'status')).json()));
    const records = { projects: await store.list('projects'), jobs: await store.list('jobs'), releases: await store.list('releases') };
    const coordinator = vi.spyOn(env.COORDINATOR, 'getByName');
    vi.mocked(fetch).mockClear(); vi.mocked(providers.resolveHostingTarget).mockClear();
    const reads = vi.spyOn(env.DB, 'prepare'), batch = vi.spyOn(env.DB, 'batch');
    const response = await post('/projects/status-batch', { projectIds: projects.map(project => project.id) });
    const statusSql = reads.mock.calls.map(([sql]) => sql).filter(sql => /SELECT .*FROM (projects|jobs|releases)\b/s.test(sql));
    expect(statusSql.filter(sql => /FROM projects\b/.test(sql))).toHaveLength(1);
    expect(statusSql.filter(sql => /FROM jobs\b/.test(sql))).toHaveLength(1);
    expect(statusSql.filter(sql => /FROM releases\b/.test(sql))).toHaveLength(1);
    expect(statusSql).toHaveLength(2);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(2);
    expect(response.headers.get('Server-Timing')).toMatch(/wr-status-publications;dur=[\d.]+/);
    expect(response.headers.get('Server-Timing')).not.toMatch(/wr-status-(jobs|releases);/);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schemaVersion: 'wr-project-status-batch-v1', items: projects.map((project, index) => ({ projectId: project.id, status: 200, value: expected[index] })) });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/context'))).toHaveLength(1);
    expect(coordinator).not.toHaveBeenCalled(); expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
    expect({ projects: await store.list('projects'), jobs: await store.list('jobs'), releases: await store.list('releases') }).toEqual(records);
  });
  it('keeps binding-heavy unpublished rows small and reads full published drafts for comparison', async () => {
    const { p } = await largeProject();
    const published = { ...p, id: crypto.randomUUID(), publishedReleaseId: crypto.randomUUID() };
    await store.insert('projects', published).run();
    const rows = await store.statusProjects([p.id, published.id]);
    expect(JSON.stringify(rows.get(p.id)).length).toBeLessThan(JSON.stringify(p).length / 2);
    expect(rows.get(published.id)).toEqual({ value: published });
    const expected = await (await call(p.id, 'status')).json();
    const result: any = await (await post('/projects/status-batch', { projectIds: [p.id] })).json();
    expect(result.items).toEqual([{projectId: p.id, status: 200, value: expected}]);
    expect(await store.one<Project>('projects', p.id)).toEqual(p);
  });
  it('keeps batch project ACL, materials and read failures per item without dropping successful peers', async () => {
    const p = await accepted(); current.workspaceRole = 'member';
    const foreign = { ...p, id: crypto.randomUUID(), workspaceId: 'foreign-workspace' };
    const colleague = { ...p, id: crypto.randomUUID(), ownerId: 'colleague' };
    const unconfirmed = { ...p, id: crypto.randomUUID(), materials: undefined, draft: { ...p.draft, materials: undefined } };
    for (const project of [foreign, colleague, unconfirmed]) await store.insert('projects', project).run();
    const missing = crypto.randomUUID(), failed = crypto.randomUUID(), ids = [foreign.id, p.id, unconfirmed.id, failed, colleague.id, missing];
    const expected = await (await call(p.id, 'status')).json();
    const original = DomainStore.prototype.statusProjects;
    vi.spyOn(DomainStore.prototype, 'statusProjects').mockImplementation(async function(this: DomainStore, ids) {
      const rows = await original.call(this, ids);
      rows.set(failed, { error: new ApiError(503, 'read_unavailable', 'Temporary read failure') });
      return rows;
    });
    const jobs = vi.spyOn(DomainStore.prototype, 'statusPublications');
    const response = await post('/projects/status-batch', { projectIds: ids });
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.items.map((item: any) => [item.projectId, item.status])).toEqual(ids.map((id, i) => [id, [404, 200, 409, 503, 404, 404][i]]));
    expect(body.items[1]).toEqual({ projectId: p.id, status: 200, value: expected });
    expect(body.items[0].error).toEqual({ code: 'project_not_found', message: '项目不存在或没有访问权限。' });
    expect(body.items[2].error.code).toBe('materials_receipt_required'); expect(body.items[3].error.code).toBe('read_unavailable');
    expect(jobs).toHaveBeenCalledExactlyOnceWith([p.id], []);
    expect(await store.list('jobs')).toEqual([]); expect(await store.list('releases')).toEqual([]);
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('fails the whole batch when its live owner identity check is revoked', async () => {
    const p = await accepted(), one = vi.spyOn(DomainStore.prototype, 'statusProjects');
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const response = await post('/projects/status-batch', { projectIds: [p.id, crypto.randomUUID()] });
    expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: 'product_radar_unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1); expect(one).not.toHaveBeenCalled();
    expect(providers.publish).not.toHaveBeenCalled(); expect(providers.resolveHostingTarget).not.toHaveBeenCalled();
  });
  it('checks the current local role and stops before reading projects on a disabled or missing member', async () => {
    const p = await accepted(), peer = { ...p, id: crypto.randomUUID(), ownerId: 'peer' };
    await store.insert('projects', peer).run();
    current = { ...current, systemRole: 'user', workspaceRole: 'member' };
    const request = () => post('/projects/status-batch', { projectIds: [peer.id] });
    const member = env.DB.prepare('UPDATE wr_members SET role=?,status=? WHERE workspace_id=? AND user_id=?');
    await member.bind('analyst', 'active', current.workspaceId, current.userId).run();
    expect((await (await request()).json() as any).items[0].status).toBe(200);
    await member.bind('member', 'active', current.workspaceId, current.userId).run();
    expect((await (await request()).json() as any).items[0].status).toBe(404);
    const projects = vi.spyOn(DomainStore.prototype, 'statusProjects');
    await member.bind('admin', 'disabled', current.workspaceId, current.userId).run();
    expect((await request()).status).toBe(403);
    const empty = await env.DB.prepare('SELECT role,status FROM wr_members WHERE 0').all();
    vi.spyOn(env.DB, 'batch').mockResolvedValueOnce([empty, empty]);
    expect((await request()).status).toBe(503);
    expect(projects).not.toHaveBeenCalled();
  });
  it('uses the current owner principal for every item and preserves super-admin cross-workspace access', async () => {
    const p = await accepted();
    const foreign = { ...p, id: crypto.randomUUID(), workspaceId: 'foreign-workspace' }; await store.insert('projects', foreign).run();
    const request = () => post('/projects/status-batch', { projectIds: [p.id, foreign.id] });
    current = { ...current, systemRole: 'user', workspaceRole: 'member' };
    expect((await (await request()).json() as any).items.map((item: any) => item.status)).toEqual([200, 404]);
    current = { ...current, systemRole: 'super_admin' };
    expect((await (await request()).json() as any).items.map((item: any) => item.status)).toEqual([200, 200]);
  });
  it('reads only the latest publication job and keeps a newer failure ahead of an older success', async () => {
    const p = await accepted();
    const initial: any = await (await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version })).json();
    const first = (await store.one<Job>('jobs', initial.publication.jobId))!;
    await store.update('jobs', { ...first, status: 'succeeded' }).run();
    const latest: Job = { ...first, id: crypto.randomUUID(), status: 'failed', error: 'Latest publication failed' };
    await store.insert('jobs', latest).run();
    const list = vi.spyOn(DomainStore.prototype, 'statusPublications');
    const response = await post('/projects/status-batch', { projectIds: [p.id] });
    const body: any = await response.json();
    expect(body.items[0].value.publication).toMatchObject({ jobId: latest.id, status: 'failed', phase: 'failed', retryable: true, error: latest.error });
    expect(list).toHaveBeenCalledExactlyOnceWith([p.id], []);
    const { jobs: read } = await list.mock.results[0].value;
    expect(read.size).toBe(1); expect(read.get(p.id)).toMatchObject({ value: { id: latest.id } });
  });
  it('compares a distinct active draft, reports the latest job release and isolates malformed jobs and releases', async () => {
    const p = await accepted();
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version });
    const [job] = await store.list<Job>('jobs'), [release] = await store.list<Release>('releases');
    const active: Release = { ...release, id: crypto.randomUUID(), status: 'succeeded' };
    await store.insert('releases', active).run();
    p.publishedReleaseId = active.id;
    await store.update('projects', p).run();
    const badJob = { ...p, id: crypto.randomUUID() }, badRelease = { ...p, id: crypto.randomUUID(), publishedReleaseId: crypto.randomUUID() };
    await store.insert('projects', badJob).run();
    await store.insert('projects', badRelease).run();
    await store.insert('jobs', { ...job, id: crypto.randomUUID(), projectId: badJob.id }).run();
    await store.insert('releases', { ...active, id: badRelease.publishedReleaseId, projectId: badRelease.id }).run();
    await env.DB.prepare("UPDATE jobs SET data='{' WHERE project_id=?").bind(badJob.id).run();
    await env.DB.prepare("UPDATE releases SET data='{' WHERE id=?").bind(badRelease.publishedReleaseId).run();
    const expected = await (await call(p.id, 'status')).json();
    expect(expected).toMatchObject({ hasUnpublishedChanges: false, publishedVersion: active.draftVersion, publication: { releaseId: release.id } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await post('/projects/status-batch', { projectIds: [badJob.id, p.id, badRelease.id] });
    const body: any = await response.json();
    expect(body.items.map((item: any) => item.status)).toEqual([500, 200, 500]);
    expect(body.items[1].value).toEqual(expected);
  });
  it('reads a bounded project cohort in one read without increasing concurrent storage requests', async () => {
    const p = await accepted(), ids = Array.from({ length: 24 }, () => crypto.randomUUID());
    for (const id of ids) await store.insert('projects', { ...p, id }).run();
    let release!: () => void, active = 0, peak = 0;
    const gate = new Promise<void>(resolve => { release = resolve; }), original = DomainStore.prototype.statusProjects;
    const projects = vi.spyOn(DomainStore.prototype, 'statusProjects').mockImplementation(async function(this: DomainStore, input) {
      active++; peak = Math.max(peak, active);
      try { await gate; return await original.call(this, input); } finally { active--; }
    });
    const jobs = vi.spyOn(DomainStore.prototype, 'statusPublications');
    const pending = post('/projects/status-batch', { projectIds: ids });
    await vi.waitFor(() => expect(projects).toHaveBeenCalledExactlyOnceWith(ids));
    expect(jobs).not.toHaveBeenCalled(); release();
    const response = await pending; expect(response.status).toBe(200);
    expect((await response.json() as any).items.map((item: any) => item.projectId)).toEqual(ids);
    expect(peak).toBe(1); expect(jobs).toHaveBeenCalledExactlyOnceWith(ids, []);
  });
  it('isolates malformed persisted project data before reading jobs for authorized peers', async () => {
    const p = await accepted(), broken = { ...p, id: crypto.randomUUID() };
    await store.insert('projects', broken).run();
    await env.DB.prepare('UPDATE projects SET data=? WHERE id=?').bind(JSON.stringify({ ...broken, draft: undefined }), broken.id).run();
    const jobs = vi.spyOn(DomainStore.prototype, 'statusPublications');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await post('/projects/status-batch', { projectIds: [broken.id, p.id] });
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.items.map((item: any) => item.status)).toEqual([500, 200]);
    expect(body.items[0].error.code).toBe('internal_error');
    expect(jobs).toHaveBeenCalledExactlyOnceWith([p.id], []);
  });
  it('returns a fixed trusted runtime independent of customer content or page scripts', async () => {
    const p = await accepted();
    const first: any = await (await call(p.id, 'preview')).json();
    p.draft.company.name = 'CUSTOMER_CODE_MUST_NOT_ENTER_RUNTIME';
    await store.update('projects', p).run();
    const second: any = await (await call(p.id, 'preview', { page: 'detail' })).json();
    expect(first.runtime).toBe(frozenMaterialsPreviewRuntime);
    expect(first.runtime).toBe(second.runtime); expect(second.runtime).not.toContain(p.draft.company.name);
    expect(first.runtime).toContain('const __name='); expect(first.runtime).toContain('data-wr-banner');
    expect(first.runtime).not.toContain('<script'); expect(first.runtime).not.toContain(secret);
    expect(first).not.toHaveProperty('prepareRuntime'); expect(second).not.toHaveProperty('prepareRuntime');
    expect(() => new Function(first.runtime)).not.toThrow();
  });
  it.each(enhancedTemplates)('returns fixed head preparation and body motion for explicit %s v3 materials', async template => {
    const p = await accepted(), input = await typedMaterialsFixture(template, 2, `2026-10-03.${template}-materials.3`);
    p.draft = draftFromMaterials(input, Object.fromEntries(input.materials.media.map(m => [m.id, { id: 'stored-' + m.id } as Asset])));
    await store.update('projects', p).run();
    const response = await call(p.id, 'preview', { page: 'home' }); expect(response.status).toBe(200);
    const first: any = await response.json();
    expect(first.prepareRuntime).toBe(productMotionPrepareSource);
    expect(first.prepareRuntime.length).toBeGreaterThan(0);
    expect(first.runtime).toContain(productMotionSource);
    p.draft.company.name = 'CUSTOMER_CODE_MUST_NOT_ENTER_PREPARATION';
    await store.update('projects', p).run();
    const changed = await call(p.id, 'preview', { page: 'detail', productId: 'p1' }); expect(changed.status).toBe(200);
    const second: any = await changed.json();
    expect(second.prepareRuntime).toBe(first.prepareRuntime);
    expect(second.runtime).toBe(first.runtime);
    expect(second.prepareRuntime).not.toContain(p.draft.company.name);
    expect(second.prepareRuntime).not.toContain(secret);
    expect(second.prepareRuntime).not.toContain('<script');
    expect(() => new Function(second.prepareRuntime)).not.toThrow();
  });
  it.each(enhancedTemplates)('omits head preparation for default and v2 %s materials', async template => {
    const p = await accepted();
    for (const revision of [undefined, `2026-10-02.${template}-materials.2`]) {
      const input = await typedMaterialsFixture(template, 2, revision);
      p.draft = draftFromMaterials(input, Object.fromEntries(input.materials.media.map(m => [m.id, { id: 'stored-' + m.id } as Asset])));
      await store.update('projects', p).run();
      const response = await call(p.id, 'preview'); expect(response.status).toBe(200);
      const result: any = await response.json();
      expect(result).not.toHaveProperty('prepareRuntime');
      expect(result.runtime).not.toContain(productMotionSource);
    }
  });
  it('omits head preparation for Pawfect materials', async () => {
    const p = await accepted(), input = await typedMaterialsFixture('pawfect-groom', 2);
    p.draft = draftFromMaterials(input, Object.fromEntries(input.materials.media.map(m => [m.id, { id: 'stored-' + m.id } as Asset])));
    await store.update('projects', p).run();
    const response = await call(p.id, 'preview'); expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('prepareRuntime');
  });
  it('rejects stale versions, unknown page/product/language and unsafe proxy prefixes', async () => {
    const p = await accepted();
    for (const body of [{ page: 'missing' }, { lang: 'de' }, { productId: 'foreign' }, { proxyBasePath: '//evil.test' }, { proxyBasePath: '/api/../admin' }]) expect((await call(p.id, 'preview', body)).status).toBe(400);
    expect((await call(p.id, 'preview', { expectedVersion: 2 })).status).toBe(409);
    expect((await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: 2 })).status).toBe(409);
  });
  it('refreshes roles for every surface and enforces ownership and current workspace', async () => {
    const p = await accepted(), asset = p.draft.products[0].imageAssetId!;
    const actions: [string, object][] = [['status', {}], ['preview', {}], ['assets/' + asset, {}], ['publication-status', {}], ['publish', { requestId: crypto.randomUUID(), expectedVersion: p.version }]];
    const check = async (status: number) => { for (const [action, body] of actions) expect((await call(p.id, action, body)).status, action).toBe(status); };
    await check(200); // queues publication; all later denial paths must remain side-effect free
    current.workspaceId = 'other-workspace'; await check(404);
    current.systemRole = 'super_admin'; expect((await call(p.id, 'status')).status).toBe(200);
    current.systemRole = 'user'; current.workspaceId = p.workspaceId; current.userId = 'company-admin'; current.workspaceRole = 'admin'; expect((await call(p.id, 'status')).status).toBe(200);
    current.workspaceRole = 'member'; await check(404);
    current.userId = p.ownerId; current.email = 'changed@example.com'; await check(200);
    current.email = fixture.principal.email; revoked = true; await check(403);
    expect(providers.publish).not.toHaveBeenCalled();
    expect((await post(`/projects/${p.id}/status`, {}, 'wrong')).status).toBe(401);
  });
  it('scopes project lists to the current company even when the same user owns both', async () => {
    const p = await accepted();
    const foreign = { ...p, id: crypto.randomUUID(), workspaceId: 'another-company' }; await store.insert('projects', foreign).run();
    const list = (principal: Principal) => listProjectSummaries(env.DB, principal, new URL('https://wr.invalid/api/projects'));
    expect((await list(current)).projects.map(p => p.id)).toEqual([p.id]);
    expect((await list({ ...current, workspaceRole: 'member' })).projects.map(p => p.id)).toEqual([p.id]);
    expect((await list({ ...current, userId: 'colleague', workspaceRole: 'member' })).total).toBe(0);
    expect((await list({ ...current, userId: 'company-admin' })).total).toBe(1);
    expect((await list({ ...current, systemRole: 'super_admin' })).total).toBe(2);
  });
  it('rechecks refreshed role at the legacy project, asset and deletion boundaries', async () => {
    const p = await accepted();
    const stale = { ...current, userId: 'company-admin', workspaceRole: 'admin' as const };
    current = { ...stale, workspaceRole: 'member' };
    const request = (suffix = '', method = 'GET') => domain.fetch(new Request(`https://coordinator.internal/api/projects/${p.id}${suffix}`, { method, headers: { 'X-WR-Principal': encodeURIComponent(JSON.stringify(stale)) } }));
    expect((await request()).status).toBe(404);
    expect((await request('/assets/' + p.draft.products[0].imageAssetId)).status).toBe(404);
    expect((await request('', 'DELETE')).status).toBe(404);
    expect(await store.one('projects', p.id)).toBeTruthy();
  });
  it.each(Object.keys(templateMediaRequirements))('preserves media and navigation hooks for current %s materials', async template => {
    const p = await accepted(), input = await typedMaterialsFixture(template, 2);
    p.draft = draftFromMaterials(input, Object.fromEntries(input.materials.media.map(m => [m.id, { id: 'stored-' + m.id } as any])));
    if (template.startsWith('single-')) p.draft.primaryProductId='p1';
    await store.update('projects', p).run();
    for (const page of ['home', 'catalog', 'detail', 'about', 'contact']) {
      const response = await call(p.id, 'preview', { page, productId: 'p1' }); expect(response.status).toBe(200);
      const { html } = await response.json() as any;
      expect(html).toContain('data-wr-page='); expect(html).toContain(`/api/web-radar/projects/${p.id}/preview?`);
      expect(html).not.toContain('/api/projects/');
      expect(html).not.toMatch(/(?:src|poster|srcset)=["']\/templates\//);
      if (page === 'detail') expect(html).toContain(`/api/web-radar/projects/${p.id}/assets/stored-m1`);
    }
    expect(await store.list('jobs')).toHaveLength(0);
  });
  it('does not accept claimed roles and rejects foreign assets and jobs', async () => {
    const p = await accepted(); current.userId = 'other-member'; current.workspaceRole = 'member';
    expect((await call(p.id, 'status', { principal: { ...current, systemRole: 'super_admin', workspaceRole: 'admin' } })).status).toBe(404);
    current = structuredClone(fixture.principal);
    expect((await call(p.id, 'assets/foreign')).status).toBe(404);
    expect((await call(p.id, 'publication-status', { jobId: crypto.randomUUID() })).status).toBe(404);
  });
  it('publishes explicitly, deduplicates replay and returns a sanitized terminal URL', async () => {
    const p = await accepted(), body = { requestId: crypto.randomUUID(), expectedVersion: p.version };
    const first: any = await (await call(p.id, 'publish', body)).json();
    expect(first.publication.status).toBe('queued');
    const replay: any = await (await call(p.id, 'publish', body)).json(); expect(replay.publication.jobId).toBe(first.publication.jobId);
    await domain.tick();
    const done: any = await (await call(p.id, 'publication-status', { jobId: first.publication.jobId })).json(); expect(done.publication).toMatchObject({ status: 'succeeded', phase: 'complete' }); expect(done.publication.url).toBeTruthy(); expect(done.projectVersion).toBeGreaterThan(p.version); expect(done.publishedUrl).toBe(done.publication.url);
    expect(JSON.stringify(done)).not.toMatch(/"draft"|"principal"|"hostingTarget"/); expect(providers.publish).toHaveBeenCalledTimes(1);
    expect((await call(p.id, 'publish', body)).status).toBe(200); expect(await store.list('jobs')).toHaveLength(1);
    expect((await call(p.id, 'publish', { ...body, expectedVersion: 999 })).status).toBe(409);
  });
  it('distinguishes content changes from publication record versions using the active release', async () => {
    const p = await accepted(), body = { requestId: crypto.randomUUID(), expectedVersion: p.version };
    const draft: any = await (await call(p.id, 'status')).json();
    expect(draft.hasUnpublishedChanges).toBe(true); expect(draft.publishedVersion).toBeUndefined();
    await call(p.id, 'publish', body); await domain.tick();
    for (const [action, request] of [['status', {}], ['publication-status', {}], ['publish', body]] as const) {
      const state: any = await (await call(p.id, action, request)).json();
      expect(state).toMatchObject({ projectVersion: 2, publishedVersion: 1, hasUnpublishedChanges: false });
    }
    const current = (await store.one<Project>('projects', p.id))!;
    const active = (await store.one<Release>('releases', current.publishedReleaseId!))!;
    const previousJob = (await store.list<Job>('jobs'))[0];
    const failed = { ...active, id: crypto.randomUUID(), status: 'failed' as const, draft: structuredClone(active.draft) };
    failed.draft.company.description = 'A newer failed publication';
    await store.insert('releases', failed).run();
    await store.insert('jobs', { ...previousJob, id: crypto.randomUUID(), status: 'failed', input: { ...previousJob.input, releaseId: failed.id }, createdAt: '2099-01-01T00:00:00Z' }).run();
    expect(await (await call(p.id, 'status')).json()).toMatchObject({ publishedVersion: 1, hasUnpublishedChanges: false, publication: { status: 'failed' } });
    current.draft.company.description = 'A real draft edit'; current.version++;
    await store.update('projects', current).run();
    expect(await (await call(p.id, 'status')).json()).toMatchObject({ projectVersion: 3, publishedVersion: 1, hasUnpublishedChanges: true });
    for (const offline of [false, true]) {
      current.offline = offline; await store.update('projects', current).run();
      const expected = await (await call(p.id, 'status')).json();
      const response: any = await (await post('/projects/status-batch', { projectIds: [p.id] })).json();
      expect(response.items).toEqual([{ projectId: p.id, status: 200, value: expected }]);
    }
  });
  const publishedProject = async () => {
    const p = await accepted();
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version }); await domain.tick();
    const current = (await store.one<Project>('projects', p.id))!;
    return { current, active: (await store.one<Release>('releases', current.publishedReleaseId!))! };
  };
  it('refreshes only the confirmed publication, preserving unconfirmed edits and prepared media', async () => {
    const { current, active } = await publishedProject();
    active.publicMedia = { policy: 'webp82-v1', ready: true, assets: {} }; await store.update('releases', active).run();
    current.draft.company.description = 'UNCONFIRMED EDIT MUST STAY PRIVATE'; current.version++;
    await store.update('projects', current).run(); const savedDraft = structuredClone(current.draft);
    const body = { requestId: crypto.randomUUID(), expectedVersion: current.version, expectedPublishedReleaseId: active.id };
    const response = await call(current.id, 'refresh-publication', body); expect(response.status).toBe(200);
    const queued: any = await response.json();
    const release = (await store.one<Release>('releases', queued.publication.releaseId))!;
    expect(release.draft).toEqual(active.draft); expect(release.draftVersion).toBe(active.draftVersion); expect(release.publicMedia).toEqual(active.publicMedia);
    expect((await store.one<Project>('projects', current.id))!.draft).toEqual(savedDraft);
    await domain.tick();
    const final = (await store.one<Project>('projects', current.id))!;
    expect(final.draft).toEqual(savedDraft); expect(final.publishedReleaseId).toBe(release.id);
    expect(await (await call(current.id, 'status')).json()).toMatchObject({ publishedVersion: 1, hasUnpublishedChanges: true, publication: { status: 'succeeded' } });
    const replay: any = await (await call(current.id, 'refresh-publication', body)).json();
    expect(replay.publication.jobId).toBe(queued.publication.jobId); expect(await store.list('jobs')).toHaveLength(2);
  });
  it.each(['before-dispatch', 'before-activation'] as const)('stops a publication refresh conflict %s', async when => {
    const { current, active } = await publishedProject(), savedDraft = structuredClone(current.draft);
    const queued: any = await (await call(current.id, 'refresh-publication', { requestId: crypto.randomUUID(), expectedVersion: current.version, expectedPublishedReleaseId: active.id })).json();
    expect(queued.publication?.jobId).toBeTruthy();
    const newer = { ...active, id: crypto.randomUUID() }; await store.insert('releases', newer).run();
    const replace = async () => { const p = (await store.one<Project>('projects', current.id))!; p.publishedReleaseId = newer.id; await store.update('projects', p).run(); };
    vi.mocked(providers.publish).mockClear();
    if (when === 'before-dispatch') await replace();
    else vi.mocked(providers.publish).mockImplementationOnce(async () => { await replace(); return { deploymentId: 'accepted-refresh', url: active.url!, testMode: true }; });
    await domain.tick();
    expect((await store.one<Job>('jobs', queued.publication.jobId))!.status).toBe('failed');
    expect((await store.one<Project>('projects', current.id))!).toMatchObject({ publishedReleaseId: newer.id, draft: savedDraft });
    expect(providers.publish).toHaveBeenCalledTimes(when === 'before-dispatch' ? 0 : 1);
  });
  it('preserves an inline legacy clone snapshot and its unconfirmed current draft exactly', async () => {
    const { current: p, active } = await publishedProject();
    active.draft.buildBranch = 'clone';
    active.draft.materials = undefined;
    active.draft.cloneConfig = { generatedHtml: '<!doctype html><html><head><title>Confirmed clone</title></head><body><main>Confirmed clone</main></body></html>' };
    p.draft = structuredClone(active.draft); p.draft.company.description = 'Private clone edit'; p.materials = undefined;
    await store.update('releases', active).run(); await store.update('projects', p).run();
    const result = await call(p.id, 'refresh-publication', { requestId: crypto.randomUUID(), expectedVersion: p.version, expectedPublishedReleaseId: active.id });
    expect(result.status, await result.clone().text()).toBe(200);
    const queued: any = await result.json();
    expect((await store.one<Release>('releases', queued.publication.releaseId))!.draft).toEqual(active.draft);
    await domain.tick();
    expect((await store.one<Job>('jobs', queued.publication.jobId))!.status).toBe('succeeded');
    expect((await store.one<Project>('projects', p.id))!.draft).toEqual(p.draft);
  });
  it('keeps publication refresh version, release, owner and workspace boundaries', async () => {
    const { current: p, active } = await publishedProject();
    const body = { requestId: crypto.randomUUID(), expectedVersion: p.version, expectedPublishedReleaseId: active.id };
    expect((await call(p.id, 'refresh-publication', { ...body, expectedVersion: p.version + 1 })).status).toBe(409);
    expect((await call(p.id, 'refresh-publication', { ...body, expectedPublishedReleaseId: crypto.randomUUID() })).status).toBe(409);
    current.workspaceId = 'foreign'; expect((await call(p.id, 'refresh-publication', body)).status).toBe(404);
    current = structuredClone(fixture.principal); revoked=true; expect((await call(p.id, 'refresh-publication', body)).status).toBe(403);revoked=false;
    current = { ...fixture.principal, userId: 'unrelated-member', workspaceRole: 'member' }; expect((await call(p.id, 'refresh-publication', body)).status).toBe(404);
    expect(await store.list('jobs')).toHaveLength(1);
    current = structuredClone(fixture.principal);
    p.materials = undefined; await store.update('projects', p).run(); // Existing non-materials sites use the maintenance entry only.
    expect((await call(p.id, 'refresh-publication', body)).status).toBe(200);
  });
  it.each([
    { name: 'not yet prepared', completed: [[], []], expected: 0 },
    { name: 'partially prepared', completed: [[320], []], expected: 1 },
    { name: 'all prepared', completed: [[320, 640], [320]], expected: 3 },
    { name: 'duplicate and unrelated variants', completed: [[320, 320, 1280], [320, 999]], expected: 2 },
  ])('reports real media progress for $name on every publication response', async ({ completed, expected }) => {
    const p = await accepted(), body = { requestId: crypto.randomUUID(), expectedVersion: p.version };
    const initial: any = await (await call(p.id, 'publish', body)).json();
    const release = (await store.one<Release>('releases', initial.publication.releaseId))!;
    release.publicMedia = { policy: 'test-progress', ready: false, assets: Object.fromEntries([[320, 640, 320], [320]].map((widths, i) => [
      'asset-' + i, { sourceKey: 'PRIVATE_SOURCE_KEY', sourceIdentity: 'PRIVATE_IDENTITY', widths,
        variants: completed[i].map(requestedWidth => ({ requestedWidth, width: 100, height: 100, bytes: 123, sha256: 'PRIVATE_HASH', key: 'PRIVATE_VARIANT_KEY' })) },
    ])) };
    await store.update('releases', release).run();
    const head = vi.spyOn(env.MEDIA, 'head'), get = vi.spyOn(env.MEDIA, 'get');
    for (const [action, request] of [['status', {}], ['publication-status', { jobId: initial.publication.jobId }], ['publish', body]] as const) {
      const response = await call(p.id, action, request); expect(response.status).toBe(200);
      const state: any = await response.json();
      expect(state.publication.mediaProgress).toEqual({ completed: expected, total: 3 });
      expect(state.publication.status).toBe('queued');
      expect(JSON.stringify(state)).not.toMatch(/PRIVATE_|sourceKey|sourceIdentity|variants|sha256/);
    }
    expect(head).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(providers.publish).not.toHaveBeenCalled();
    expect(await store.list('jobs')).toHaveLength(1); expect(await store.list('releases')).toHaveLength(1);
    const other = { ...p, id: crypto.randomUUID() }; await store.insert('projects', other).run();
    expect((await call(other.id, 'publication-status', { jobId: initial.publication.jobId })).status).toBe(404);
    current.workspaceId = 'another-workspace';
    expect((await call(p.id, 'status')).status).toBe(404);
  });
  it('omits media progress for drafts, legacy releases and manifests without requested widths', async () => {
    const p = await accepted(), body = { requestId: crypto.randomUUID(), expectedVersion: p.version };
    expect((await (await call(p.id, 'status')).json() as any).publication).not.toHaveProperty('mediaProgress');
    const initial: any = await (await call(p.id, 'publish', body)).json();
    const release = (await store.one<Release>('releases', initial.publication.releaseId))!;
    for (const publicMedia of [undefined, { policy: 'test-progress', ready: false, assets: {} }, {
      policy: 'test-progress', ready: true, assets: { unused: { sourceKey: 'private', sourceIdentity: 'private', widths: [], variants: [] } },
    }] as (PublicMediaManifest | undefined)[]) {
      release.publicMedia = publicMedia; await store.update('releases', release).run();
      const state: any = await (await call(p.id, 'publication-status', { jobId: initial.publication.jobId })).json();
      expect(state.publication).not.toHaveProperty('mediaProgress');
    }
  });
  it('does not dispatch when a company administrator is demoted after queueing', async () => {
    const p = await accepted(); current = { ...current, userId: 'company-admin' };
    expect((await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version })).status).toBe(200);
    current.workspaceRole = 'member'; await domain.tick();
    expect(providers.publish).not.toHaveBeenCalled(); expect((await store.list<Job>('jobs'))[0].status).toBe('failed');
  });
  it('exposes an uncertain saved result without replacing the publication on replay', async () => {
    const p = await accepted();
    await env.DB.exec("CREATE TRIGGER reject_activation BEFORE UPDATE ON projects WHEN json_extract(NEW.data, '$.publishedReleaseId') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'activation failed'); END");
    const body = { requestId: crypto.randomUUID(), expectedVersion: p.version };
    await call(p.id, 'publish', body); await domain.tick();
    const status: any = await (await call(p.id, 'publication-status')).json();
    expect(status.publication).toMatchObject({ status: 'unknown', phase: 'recovering', retryable: false });
    expect(status.publication.url).toBeUndefined(); expect(status.publishedUrl).toBeUndefined();
    const replay: any = await (await call(p.id, 'publish', body)).json();
    expect(replay.publication.jobId).toBe(status.publication.jobId); expect(providers.publish).toHaveBeenCalledTimes(1);
    expect(await store.list('releases')).toHaveLength(1);
  });
  it('blocks a queued publish after role revocation and allows a fresh request after a known failure', async () => {
    const p = await accepted();
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version });
    revoked = true; await domain.tick();
    expect(providers.publish).not.toHaveBeenCalled(); expect((await store.list<Job>('jobs'))[0].status).toBe('failed');
    revoked = false; current = structuredClone(fixture.principal);
    vi.mocked(providers.publish).mockRejectedValueOnce(new ProviderError('unavailable', 'Temporary provider failure', false));
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version }); await domain.tick();
    const failed: any = await (await call(p.id, 'publication-status')).json(); expect(failed.publication).toMatchObject({ status: 'failed', retryable: true });
    await call(p.id, 'publish', { requestId: crypto.randomUUID(), expectedVersion: p.version }); await domain.tick();
    expect((await (await call(p.id, 'publication-status')).json() as any).publication.status).toBe('succeeded');
  });
});
