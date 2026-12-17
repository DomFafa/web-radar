import { createHmac } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/worker/http';
import { websiteResultAssetKey, websiteResultKey } from '../src/worker/website-results';
import { Hono } from 'hono';
import type { HonoEnv } from '../src/worker/env';
import { registerProjectIntegration } from '../src/worker/project-integration';
import { readProjectServiceStatus, readProjectServiceStatusBatch } from '../src/worker/project-service-status';
import { currentMaterialsPrincipal, verifyMaterialsSecret } from '../src/worker/materials-auth';
vi.mock('../src/worker/materials-auth', () => ({verifyMaterialsSecret:vi.fn(async()=>{}),currentMaterialsPrincipal:vi.fn(async(_env,identity)=>({...identity,systemRole:'user',workspaceRole:'member'}))}));
vi.mock('../src/worker/project-service-status', () => ({readProjectServiceStatus:vi.fn(async()=>Response.json({ok:true})),readProjectServiceStatusBatch:vi.fn(async()=>Response.json({schemaVersion:'wr-project-status-batch-v1',items:[]}))}));
let app:Hono<HonoEnv>;
const forwarded:Request[]=[];
const env={MEDIA:{get:async()=>null},COORDINATOR:{getByName:()=>({fetch:async(request:Request)=>{forwarded.push(request);return Response.json({ok:true});}})}};
beforeEach(()=>{vi.clearAllMocks();forwarded.length=0;app=new Hono<HonoEnv>();app.onError((error,c)=>c.json({message:error.message},('status'in error?error.status:500) as 400));registerProjectIntegration(app);});
const send=(action:string,body:Record<string,unknown>)=>app.request(`https://web.example/projects/11111111-1111-4111-8111-111111111111/${action}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({principal:{userId:'owner',workspaceId:'workspace'},...body})},env);
it('forwards unarchived fixed-version preview and asset POST contracts as read-only coordinator GET requests',async()=>{
  expect((await send('preview',{expectedVersion:7,proxyBasePath:'/api/web-radar/projects/example'})).status).toBe(200);
  expect((await send('assets/image-1',{expectedVersion:7})).status).toBe(200);
  expect(forwarded.map(request=>request.method)).toEqual(['GET','GET']);
  expect(forwarded.map(request=>new URL(request.url).searchParams.get('expectedVersion'))).toEqual(['7','7']);
  expect(new URL(forwarded[1].url).pathname).toContain('/assets/image-1');
});
it('dispatches only the two status reads directly with the validated version and job options',async()=>{
  const jobId='22222222-2222-4222-8222-222222222222';
  for(const [action,options] of [['status',{expectedVersion:7}],['publication-status',{jobId}]] as const){
    const response=await send(action,options);expect(response.status).toBe(200);
    expect(response.headers.get('Server-Timing')).toContain('wr-status-direct;dur=');
    expect(response.headers.get('Server-Timing')).not.toContain('wr-coordinator');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  }
  expect(forwarded).toHaveLength(0);
  const calls=vi.mocked(readProjectServiceStatus).mock.calls;
  expect(calls.map(call=>call[3])).toEqual(['status','publication-status']);
  expect(calls[0][4].get('expectedVersion')).toBe('7');expect(calls[1][4].get('jobId')).toBe(jobId);
});
it('keeps publication mutations on the coordinator',async()=>{
  const body={requestId:'test-request',expectedVersion:7};
  expect((await send('publish',body)).status).toBe(200);
  expect((await send('refresh-publication',{...body,expectedPublishedReleaseId:'22222222-2222-4222-8222-222222222222'})).status).toBe(200);
  expect(forwarded.map(request=>request.method)).toEqual(['POST','POST']);
  expect(await forwarded[0].json()).toEqual(body);expect(readProjectServiceStatus).not.toHaveBeenCalled();
});
it.each([0,-1,1.5,'7'])('rejects invalid archived asset version %s',async version=>{
  expect((await send('assets/image-1',{expectedVersion:version})).status).toBe(400);expect(forwarded).toHaveLength(0);
});
it('keeps current unversioned asset reads compatible',async()=>{
  expect((await send('assets/image-1',{})).status).toBe(200);expect(new URL(forwarded[0].url).searchParams.has('expectedVersion')).toBe(false);
});
const batch=(body:Record<string,unknown>)=>app.request('https://web.example/projects/status-batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({principal:{userId:'owner',workspaceId:'workspace'},...body})},env);
const batchIds=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'];
it('dispatches a bounded status batch to its live identity owner without a duplicate outer lookup',async()=>{
  const response=await batch({projectIds:batchIds});
  expect(response.status).toBe(200);
  expect(readProjectServiceStatusBatch).toHaveBeenCalledExactlyOnceWith(env,{userId:'owner',workspaceId:'workspace'},batchIds);
  expect(verifyMaterialsSecret).toHaveBeenCalledTimes(1);expect(currentMaterialsPrincipal).not.toHaveBeenCalled();
  expect(forwarded).toEqual([]);expect(readProjectServiceStatus).not.toHaveBeenCalled();
  expect(response.headers.get('Cache-Control')).toBe('no-store');expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  expect(response.headers.get('Server-Timing')).toMatch(/wr-status-direct;dur=[\d.]+/);
});
it.each([
  {projectIds:[]}, {projectIds:Array.from({length:25},()=>crypto.randomUUID())}, {projectIds:[batchIds[0],batchIds[0]]},
  {projectIds:['not-a-uuid']}, {projectIds:batchIds,expectedVersion:1}, {projectIds:batchIds,jobId:batchIds[0]},
  {projectIds:batchIds,principal:{userId:'owner',workspaceId:'workspace',systemRole:'super_admin'}},
  {projectIds:[{id:batchIds[0],workspaceId:'other'}]},
])('rejects an invalid status batch before live identity or project reads: %j',async body=>{
  expect((await batch(body)).status).toBe(400);
  expect(verifyMaterialsSecret).toHaveBeenCalledTimes(1);expect(currentMaterialsPrincipal).not.toHaveBeenCalled();
  expect(readProjectServiceStatusBatch).not.toHaveBeenCalled();expect(forwarded).toEqual([]);
});
it('retains the 4 KiB body limit for status batches',async()=>{
  expect((await batch({projectIds:batchIds,extra:'x'.repeat(4096)})).status).toBe(413);
  expect(currentMaterialsPrincipal).not.toHaveBeenCalled();expect(readProjectServiceStatusBatch).not.toHaveBeenCalled();
});

it('accounts for entry validation separately from the direct status read using numeric-only timings', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.mocked(verifyMaterialsSecret).mockImplementationOnce(async () => { now += 5; });
  vi.mocked(readProjectServiceStatusBatch).mockImplementationOnce(async () => { now += 11; return Response.json({ schemaVersion: 'wr-project-status-batch-v1', items: [] }); });
  try {
    const response = await batch({ projectIds: batchIds });
    expect(response.headers.get('Server-Timing')).toBe('wr-status-pre;dur=5.0, wr-status-direct;dur=11.0, wr-status-entry;dur=16.0');
    expect(await response.json()).toEqual({ schemaVersion: 'wr-project-status-batch-v1', items: [] });
  } finally { clock.mockRestore(); }
});

const key = 'p'.repeat(40);
const preparedIds = [...'abcde'].map(c => 'prepared-' + c.repeat(64));
const actor = { userId: 'owner', workspaceId: 'workspace' };
function grant(values: Record<string, unknown> = {}) {
  const payload = JSON.stringify({ purpose: 'website-preview-media-v1', issuedAt: Date.now(), projectId: batchIds[0],
    principal: actor, expectedVersion: 7, ids: [preparedIds[0]], ...values });
  return { payload, signature: createHmac('sha256', key).update(payload).digest('hex') };
}
function edgeFixture() {
  const project = { id: batchIds[0], workspaceId: actor.workspaceId, ownerId: actor.userId, version: 7 };
  const assets = preparedIds.map(id => ({ id, projectId: project.id, size: 1, contentType: 'image/png',
    key: websiteResultAssetKey(project.id, project.version, id) }));
  const get = vi.fn(async (path: string) => {
    if (path === websiteResultKey(project.id, project.version)) return { text: async () => JSON.stringify({ project, assets }) };
    const index = assets.findIndex(asset => asset.key === path);
    return index < 0 ? null : { size: 1, arrayBuffer: async () => Uint8Array.of(index).buffer };
  });
  const bindings = { ...env, PRODUCT_RADAR_BASE_URL: 'https://pr.example', PRODUCT_RADAR_INTEGRATION_SECRET: key, MEDIA: { get } };
  const post = (body: unknown, path = 'preview-media', headers: Record<string, string> = {}) =>
    app.request('https://web.example/projects/' + project.id + '/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WR-Private-Preview': 'v1', ...headers },
      body: JSON.stringify(body),
    }, bindings);
  return { get, post };
}

it.each([1, 5])('delivers %i signed archived images as multipart using the current role and exact version', async count => {
  const { post, get } = edgeFixture(), ids = preparedIds.slice(0, count).reverse(), ticket = grant({ ids });
  const result = await post(ticket);
  expect(result.status).toBe(200);
  expect(result.headers.get('Cache-Control')).toBe('no-store');
  expect(result.headers.get('Content-Type')).toMatch(/^multipart\/form-data;/);
  const data = await result.formData();
  expect([...data.keys()]).toEqual(ids);
  for (const id of ids) expect(await (data.get(id) as Blob).arrayBuffer()).toEqual(Uint8Array.of(preparedIds.indexOf(id)).buffer);
  expect(get).toHaveBeenCalledTimes(count + 1);
  expect(verifyMaterialsSecret).not.toHaveBeenCalled();
  expect(currentMaterialsPrincipal).toHaveBeenCalledWith(expect.anything(), actor, 'batch');
  vi.mocked(currentMaterialsPrincipal).mockRejectedValueOnce(new ApiError(403, 'user_disabled', 'disabled'));
  expect((await post(ticket)).status).toBe(403);
  expect(get).toHaveBeenCalledTimes(count + 1);
  expect(forwarded).toEqual([]);
});

it('rejects invalid signed scope, altered bytes, and expired or future tickets before touching private state', async () => {
  const { post, get } = edgeFixture(), ticket = grant();
  for (const invalid of [
    { ...ticket, payload: ticket.payload + ' ' }, { ...ticket, signature: '0'.repeat(64) },
    grant({ projectId: batchIds[1] }), grant({ issuedAt: Date.now() - 15001 }), grant({ issuedAt: Date.now() + 5000 }),
  ]) expect((await post(invalid)).status).toBe(401);
  for (const bad of [
    { ...ticket, other: 1 }, grant({ purpose: 'other' }), grant({ issuedAt: 1.1 }),
    grant({ principal: { ...actor, systemRole: 'super_admin' } }), grant({ expectedVersion: undefined }),
    grant({ expectedVersion: 0 }), grant({ ids: [] }), grant({ ids: [...preparedIds, 'prepared-' + 'f'.repeat(64)] }),
    grant({ ids: [preparedIds[0], preparedIds[0]] }), grant({ ids: ['legacy-asset'] }), grant({ another: true }),
  ]) expect((await post(bad)).status).toBe(401);
  expect((await post({ ...ticket, payload: '文'.repeat(1500) })).status).toBe(413);
  expect((await post(ticket, 'preview-media', { 'Content-Type': 'text/plain' })).status).toBe(400);
  const incompatible: Record<string, string>[] = [
    { 'X-WR-Private-Preview': 'v2' }, { 'X-Web-Radar-Secret': key }, { Authorization: 'Bearer token' }, { Cookie: 'session=token' },
  ];
  for (const headers of incompatible) expect((await post(ticket, 'preview-media', headers)).status).toBe(401);
  for (const path of ['status', 'preview', 'assets/' + preparedIds[0], 'publish', 'refresh-publication', 'publication-status'])
    expect((await post(ticket, path)).status).toBe(401);
  expect(currentMaterialsPrincipal).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(forwarded).toEqual([]);
});

it('never treats a valid ticket as project permission or access to other versions and assets', async () => {
  const { post, get } = edgeFixture();
  for (const options of [{ principal: { ...actor, workspaceId: 'elsewhere' } }, { principal: { ...actor, userId: 'another' } },
    { expectedVersion: 8 }, { ids: ['prepared-' + 'f'.repeat(64)] }])
    expect((await post(grant(options))).status).toBe(404);
  expect(get.mock.calls.every(([path]) => path.endsWith('/result.json'))).toBe(true);
  expect(forwarded).toEqual([]);
});

it('retains the existing integration secret and two-image minimum without edge negotiation', async () => {
  expect((await send('preview-media', { ids: preparedIds.slice(0, 1), expectedVersion: 7 })).status).toBe(400);
  expect((await send('preview-media', { ids: ['legacy-a', 'legacy-b'], expectedVersion: 7 })).status).toBe(404);
  expect(verifyMaterialsSecret).toHaveBeenCalledTimes(2);
  expect(currentMaterialsPrincipal).toHaveBeenCalledTimes(1);
});
