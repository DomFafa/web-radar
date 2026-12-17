import{afterEach,beforeEach,describe,expect,it,vi}from'vitest';
import{createHash}from'node:crypto';
import{readFileSync}from'node:fs';
import{testDb}from'./helpers/db';
import{cleanupPreparedMedia}from'../src/worker/materials-preparation';
import{stageMaterialsMedia}from'../src/worker/materials-staging';
import{MaterialsService}from'../src/worker/materials-service';
import{DomainStore}from'../src/worker/domain-store';
import{materialsFixture,materialsPng}from'./fixtures/materials';
import{typedMaterialsFixture}from'./fixtures/materials-typed';
import{ACTIVE_TEMPLATE_IDS}from'../src/shared/template-availability';
import * as templates from '../src/templates';
import{ApiError,canonical,sha256}from'../src/worker/http';
import type{AppEnv}from'../src/worker/env';
import type{Project}from'../src/shared/model';

describe('durable confirmed materials receiver',()=>{
  let env:AppEnv, service:MaterialsService, store:DomainStore, fixture:Awaited<ReturnType<typeof materialsFixture>>;
  let failAsset=false,revoked=false,fetches=0,respond:((assetId:string)=>Promise<Response>)|undefined;
  const verify=vi.fn(async(_body:unknown)=>new Response(null,{status:204}));
  const schedule=vi.fn(async(_time:number)=>{});
  let quotaExhausted=false,quotaCommitUnavailable=false;
  const websiteCalls:string[]=[];
  const websiteBodies:Array<{action:string;body:Record<string,unknown>}>=[];
  const websiteClaims=new Map<string,{projectId:string;reservationId:string;status:string}>();
  const objects=new Map<string,{bytes:Uint8Array;options:any}>();
  beforeEach(async()=>{
    verify.mockClear();
    fixture=await materialsFixture(2);failAsset=false;revoked=false;fetches=0;respond=undefined;objects.clear();schedule.mockClear();
    const db=testDb();await db.exec(readFileSync('migrations/0002_business.sql','utf8'));
    const bucket={async put(key:string,value:any,options:any){const bytes=typeof value==='string'?new TextEncoder().encode(value):new Uint8Array(value);objects.set(key,{bytes,options});},async get(key:string){const o=objects.get(key);return o?{body:new Response(new Uint8Array(o.bytes)).body,size:o.bytes.length,httpMetadata:o.options?.httpMetadata,customMetadata:o.options?.customMetadata,arrayBuffer:async()=>o.bytes.buffer.slice(o.bytes.byteOffset,o.bytes.byteOffset+o.bytes.length),text:async()=>new TextDecoder().decode(o.bytes)}:null;},async head(key:string){return this.get(key);},async delete(key:string|string[]){for(const k of typeof key==='string'?[key]:key)objects.delete(k);}};
    env={DB:db,MEDIA:bucket,PRODUCT_RADAR_BASE_URL:'https://product.example.com',PRODUCT_RADAR_INTEGRATION_SECRET:'s'.repeat(40)}as unknown as AppEnv;
    store=new DomainStore(db);service=createService();
    websiteClaims.clear();websiteCalls.length=0;websiteBodies.length=0;quotaExhausted=false;quotaCommitUnavailable=false;
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input).includes('/website-quota/')){
        const body=JSON.parse(String(init?.body)),action=String(input).split('/').pop()!;websiteCalls.push(action);websiteBodies.push({action,body});let row=websiteClaims.get(body.projectId);
        if(action==='reserve'&&quotaExhausted)return Response.json({message:'本月建站额度不足。'},{status:429});
        if(action==='commit'&&quotaCommitUnavailable)return Response.json({message:'暂时不可用。'},{status:503});
        if(action==='status'&&!row)return Response.json({message:'Missing'},{status:404});
        if(action==='reserve'&&(!row||row.status==='released')){row={projectId:body.projectId,reservationId:crypto.randomUUID(),status:'reserved'};websiteClaims.set(body.projectId,row);}
        if(action==='commit')row!.status='charged';
        if(action==='release'&&row?.status!=='charged')row!.status='released';
        return Response.json(row);
      }
      if(String(input).endsWith('/context'))return revoked?Response.json({}, {status:403}):Response.json({protocolVersion:1,principal:fixture.principal});
      if(String(input).endsWith('/material-assets/verify'))return verify(JSON.parse(String(init?.body)));
      const body=JSON.parse(String(init?.body));fetches++;
      if(respond)return respond(body.assetId);
      if(failAsset&&body.assetId==='source-1')return Response.json({}, {status:503});
      return new Response(materialsPng,{headers:{'content-type':'image/png','content-length':String(materialsPng.length)}});
    }));
  });
  afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
  const createService=()=>{
    let serial:Promise<unknown>=Promise.resolve();
    return new MaterialsService(env,store,{lock:fn=>{const next=serial.then(fn,fn);serial=next.catch(()=>{});return next;},schedule});
  };
  const imageResponse=()=>new Response(materialsPng,{headers:{'content-type':'image/png','content-length':String(materialsPng.length)}});
  const deferred=()=>{let resolve!:(response:Response)=>void;const promise=new Promise<Response>(r=>{resolve=r;});return{promise,resolve};};
  const progress=()=>service.status(fixture.principal,fixture.submissionId);
  const finish=async(limit=5)=>{for(let i=0;i<limit;i++){await service.tick();const receipt=await service.status(fixture.principal,fixture.submissionId);if(receipt.state!=='receiving')return receipt;}throw Error('did not finish');};
  const sources=()=>[...objects].filter(([key])=>key.startsWith('projects/')).map(([,o])=>o.options.customMetadata.deliverySource);
  function withListings(checksums=false){
    const list=vi.fn(async({prefix,include}:R2ListOptions)=>{
      const entries=[...objects].filter(([key])=>key.startsWith(prefix!));
      return {truncated:false,objects:entries.map(([key,o])=>({
        key,size:o.bytes.length,httpMetadata:include?.includes('httpMetadata')?o.options.httpMetadata:undefined,
        checksums:checksums&&o.options.sha256?{sha256:createHash('sha256').update(o.bytes).digest()}:undefined,
        customMetadata:include?.includes('customMetadata')?o.options.customMetadata:undefined,
      }))};
    });
    Object.assign(env.MEDIA,{list});
    return list;
  }
  async function stageGallery(count:number,paired=false){
    const {userId,workspaceId}=fixture.principal;
    for(const media of fixture.materials.media){media.sourceAssetId=media.id;media.sourceVersion=media.sha256;}
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    for(const media of fixture.materials.media.slice(0,count)){
      const metadata=encodeURIComponent(JSON.stringify({userId,workspaceId,...fixture.source,media}));
      await stageMaterialsMedia(env,new Request('https://web.example.test/',{method:'POST',body:materialsPng,
        headers:{'Content-Type':media.mimeType,'X-Web-Radar-Secret':'s'.repeat(40),'X-Web-Radar-Stage':metadata,...(paired?{'X-Web-Radar-Prepare':'paired-v1'}:{})}}));
    }
    expect(websiteCalls).toEqual([]);
  }
  async function submitPairs(count:number,prepared=count){
    fixture=await materialsFixture(Math.max(4,Math.ceil(count/11)));
    const {products,media}=fixture.materials;
    for(let i=media.length;i<count;i++){
      const id=`m${i}`,product=products[i%products.length];
      fixture.materials.imageBindings.push({slotId:'product-gallery',productId:product.id,mediaId:id,itemIndex:product.galleryMediaIds.length,fit:'contain',focalPoint:{x:.5,y:.5},alt:{en:product.name}});
      product.galleryMediaIds.push(id);
      media.push({...media[0],id});
    }
    withListings(true);
    await stageGallery(prepared,true);
    await service.submit(fixture.principal,fixture);
  }
  it('checks private quota while waiting for live access but reads no prepared objects before permission',async()=>{
    await submitPairs(9);
    const hold=deferred(),list=withListings(true),read=vi.spyOn(env.MEDIA,'get');
    vi.mocked(fetch).mockImplementationOnce(()=>hold.promise);
    const find=vi.spyOn(service.websiteQuota,'find');
    const tick=service.tick();
    try{
      await vi.waitFor(()=>expect(find).toHaveBeenCalledTimes(1),{timeout:500});
      expect(read).not.toHaveBeenCalled();expect(list).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    }finally{hold.resolve(Response.json({protocolVersion:1,principal:fixture.principal}));await tick;}
    expect(find).toHaveBeenCalledTimes(2); // Fresh claim under the commit lock.
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:9});
  });
  it('keeps a live reservation with its receiver without queuing extra work on the shared lock',async()=>{
    await submitPairs(9);
    const lock=vi.fn(async(fn:()=>Promise<unknown>)=>fn());
    await service.websiteQuota.reconcile(fn=>lock(fn) as ReturnType<typeof fn>);
    expect(lock).not.toHaveBeenCalled();
    expect(websiteCalls).toEqual(['reserve']);
    await service.tick();
    expect(await progress()).toMatchObject({state:'accepted'});
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('reconciles orphaned reservations after an interrupted prepared submission and reuses the intent on restart',async()=>{
    withListings(true);await stageGallery(2,true);
    vi.spyOn(env.MEDIA,'put').mockRejectedValueOnce(Error('snapshot write failed'));
    await expect(service.submit(fixture.principal,fixture)).rejects.toThrow('snapshot write failed');
    service=createService();
    await service.websiteQuota.reconcile(fn=>fn());
    expect(websiteCalls).toEqual(['reserve','release']);
    await expect(service.submit(fixture.principal,{...fixture,target:{...fixture.target,name:'changed'}})).rejects.toMatchObject({status:409});
    await service.submit(fixture.principal,fixture);await service.tick();
    expect(await progress()).toMatchObject({state:'accepted'});
    expect(websiteCalls).toEqual(['reserve','release','reserve','commit']);
    expect(websiteClaims.size).toBe(1);
  });
  it('uses the durable atomic commit marker even if the charge response is unavailable',async()=>{
    await submitPairs(9);
    await env.DB.exec(`CREATE TRIGGER reject_duplicate_marker BEFORE UPDATE ON idempotency
      WHEN OLD.scope LIKE 'website-quota:%' AND json_extract(OLD.result,'$.state')='commit'
        AND json_extract(NEW.result,'$.state')='commit' BEGIN SELECT RAISE(ABORT,'duplicate marker'); END;`);
    quotaCommitUnavailable=true;
    const read=vi.spyOn(store,'one');
    await service.tick();
    expect(websiteCalls).toEqual(['reserve','commit']);
    expect(read).not.toHaveBeenCalled();
    quotaCommitUnavailable=false;service=createService();
    expect(await progress()).toMatchObject({state:'accepted'});
    expect(websiteCalls).toEqual(['reserve','commit','commit']);
    expect(websiteClaims.size).toBe(1);
    expect((await store.list('projects')).length).toBe(1);
  });
  it('checks prepared indexes while reading the snapshot, then uses one role batch per live check',async()=>{
    await submitPairs(9);
    const hold=deferred(),list=withListings(true),read=env.MEDIA.get.bind(env.MEDIA);
    vi.spyOn(env.MEDIA,'get').mockImplementationOnce(async key=>{
      expect(key).toContain('/confirmed.json');
      await hold.promise;
      return read(key);
    });
    const batch=vi.spyOn(env.DB,'batch');
    const tick=service.tick();
    try{
      await vi.waitFor(()=>expect(list).toHaveBeenCalledTimes(2),{timeout:600});
      expect(verify).not.toHaveBeenCalled();
      expect(websiteCalls).toEqual(['reserve']);
    }finally{hold.resolve(new Response());await tick;}
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:9});
    expect(batch.mock.calls.filter(([queries])=>queries.length===2)).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(2);
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('rechecks local suspension after verifying prepared media and before commit',async()=>{
    await submitPairs(9);
    verify.mockImplementationOnce(async()=>{
      await env.DB.prepare("UPDATE wr_members SET status='disabled' WHERE workspace_id=? AND user_id=?")
        .bind(fixture.principal.workspaceId,fixture.principal.userId).run();
      return new Response(null,{status:204});
    });
    await service.tick();
    expect(await progress()).toMatchObject({state:'failed',retryable:false,error:{code:'user_disabled'}});
    expect(websiteCalls).toEqual(['reserve','release']);
    expect(await store.list('projects')).toEqual([]);
  });
  it.each([40,41])('checks two groups in parallel, persists the faster one immediately and receives 41 images with %i pairs in one tick',async prepared=>{
    await submitPairs(41,prepared);
    const slow=deferred();
    verify.mockImplementationOnce(()=>slow.promise);
    const tick=service.tick();
    try{
      await vi.waitFor(async()=>expect(await progress()).toMatchObject({state:'receiving',receivedMedia:20}));
      expect(verify).toHaveBeenCalledTimes(2);
      expect(websiteCalls).toEqual(['reserve']);
    }finally{slow.resolve(new Response(null,{status:204}));await tick;}
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:41});
    const groups=verify.mock.calls.map(([body])=>(body as {mediaIds:string[]}).mediaIds);
    expect(groups.map(group=>group.length)).toEqual([21,prepared-21]);
    expect(groups.flat()).toEqual(fixture.materials.media.slice(0,prepared).map(media=>media.id));
    expect(fetches).toBe(41-prepared);expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('limits a native-checksum tick to two subsets of 24 and resumes the remainder',async()=>{
    await submitPairs(49);
    await service.tick();
    expect(await progress()).toMatchObject({state:'receiving',receivedMedia:48});
    expect(verify.mock.calls.map(([body])=>(body as {mediaIds:string[]}).mediaIds.length)).toEqual([24,24]);
    service=createService();await service.tick();
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:49});
    expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({mediaIds:['m48']}));
    expect(fetches).toBe(0);expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('verifies the same frozen pairs in smaller subsets when an older sender rejects larger groups',async()=>{
    await submitPairs(41);
    const ids:string[]=[];
    verify.mockImplementation(async raw=>{
      const body=raw as {mediaIds:string[]};
      expect(body).toMatchObject({prepared:true,...fixture.source,submissionId:fixture.submissionId,contentSha256:fixture.confirmation.contentSha256});
      if(body.mediaIds.length>8)return new Response(null,{status:400});
      ids.push(...body.mediaIds);
      return new Response(null,{status:204});
    });
    try{
      await service.tick();
      expect(await progress()).toMatchObject({state:'accepted',receivedMedia:41});
      expect(verify).toHaveBeenCalledTimes(8);
      expect(ids.sort()).toEqual(fixture.materials.media.map(m=>m.id).sort());
      expect(fetches).toBe(0);expect(websiteCalls).toEqual(['reserve','commit']);
    }finally{verify.mockImplementation(async()=>new Response(null,{status:204}));}
  });
  it('never retries a denied large subset as smaller groups or authenticated transfers',async()=>{
    await submitPairs(41);
    verify.mockResolvedValueOnce(new Response(null,{status:403}));
    await service.tick();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(await progress()).toMatchObject({state:'failed',retryable:false});
    expect(fetches).toBe(0);expect(websiteCalls).toEqual(['reserve','release']);
    expect(objects.size).toBe(0);expect(await store.list('projects')).toHaveLength(0);
  });
  it.each([204,409])('receives a missing pair during live verification and settles both before handling %i',async status=>{
    await submitPairs(9,8);
    const slow=deferred();
    verify.mockImplementationOnce(()=>slow.promise);
    const tick=service.tick();
    try{
      await vi.waitFor(async()=>expect(await progress()).toMatchObject({state:'receiving',receivedMedia:1}));
      expect(verify).toHaveBeenCalledTimes(1);
      expect(websiteCalls).toEqual(['reserve']);
      expect(await store.list('projects')).toEqual([]);
    }finally{slow.resolve(new Response(null,{status}));await tick;}
    expect(fetches).toBe(1);
    if(status===409){
      expect(await progress()).toMatchObject({state:'failed',retryable:false});
      expect(objects.size).toBe(0);expect(websiteCalls).toEqual(['reserve','release']);
      expect(await store.list('projects')).toEqual([]);
    }else{
      expect(await progress()).toMatchObject({state:'accepted',receivedMedia:9});
      expect(websiteCalls).toEqual(['reserve','commit']);
    }
  });
  it('keeps a full callback wave together when it cannot fit beside both verification groups',async()=>{
    await submitPairs(16,12);
    const slow=deferred();
    verify.mockImplementationOnce(()=>slow.promise);
    const tick=service.tick();
    try{
      await vi.waitFor(async()=>expect((await progress()).receivedMedia).toBe(4));
      expect(fetches).toBe(0);
    }finally{slow.resolve(new Response(null,{status:204}));await tick;}
    expect(fetches).toBe(4);
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:16});
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('starts no new verification group after the tick deadline and resumes only missing IDs',async()=>{
    await submitPairs(17);
    let now=Date.now();
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    // The sender rejects our first nine IDs. The second group of eight and
    // the first legacy subset finish, but no new subset may start past expiry.
    verify.mockResolvedValueOnce(new Response(null,{status:400}))
      .mockResolvedValueOnce(new Response(null,{status:204}))
      .mockImplementationOnce(async()=>{now+=60_000;return new Response(null,{status:204});});
    await service.tick();
    expect(await progress()).toMatchObject({state:'receiving',receivedMedia:16});
    expect(verify).toHaveBeenCalledTimes(3);
    service=createService();await service.tick();
    expect((await progress()).state).toBe('accepted');
    expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({mediaIds:['m8']}));
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it.each([204,409])('settles a concurrent verification (%i) before handling a rate limit',async status=>{
    await submitPairs(17);
    const slow=deferred();
    verify.mockResolvedValueOnce(new Response(null,{status:429})).mockImplementationOnce(()=>slow.promise);
    const tick=service.tick();
    try{
      await vi.waitFor(()=>expect(verify).toHaveBeenCalledTimes(2));
      expect((await progress()).state).toBe('receiving');
      expect(websiteCalls).toEqual(['reserve']);
    }finally{slow.resolve(new Response(null,{status}));await tick;}
    expect(fetches).toBe(0);expect(await store.list('projects')).toHaveLength(0);
    if(status===409){
      expect(await progress()).toMatchObject({state:'failed',receivedMedia:0,retryable:false});
      expect(objects.size).toBe(0);expect(websiteCalls).toEqual(['reserve','release']);
      return;
    }
    expect(await progress()).toMatchObject({state:'failed',receivedMedia:8,retryable:true});
    service=createService();await service.submit(fixture.principal,fixture);await service.tick();
    expect((await progress()).state).toBe('accepted');
    const retried=verify.mock.calls.slice(2).flatMap(([body])=>(body as {mediaIds:string[]}).mediaIds);
    expect(retried).toEqual(fixture.materials.media.slice(0,9).map(media=>media.id));
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('keeps the transfer budget when a previous sender rejects prepared verification',async()=>{
    await submitPairs(41);
    verify.mockImplementation(async()=>new Response(null,{status:404}));
    try{
      await service.tick();
      expect(await progress()).toMatchObject({state:'receiving',receivedMedia:32});
      expect(fetches).toBe(32);
      service=createService();await service.tick();
      expect((await progress()).state).toBe('accepted');
      expect(fetches).toBe(41);expect(websiteCalls).toEqual(['reserve','commit']);
    }finally{verify.mockImplementation(async()=>new Response(null,{status:204}));}
  });
  it('adopts both private files across edits only after checking the current frozen revision',async()=>{
    fixture=await materialsFixture(9);
    withListings();
    await stageGallery(9,true);
    expect(await store.list('projects')).toHaveLength(0);
    expect(await store.list('assets')).toHaveLength(0);
    expect(objects.size).toBe(18);
    expect([...objects.keys()].every(key=>/\/assets\/prepared-[0-9a-f]{64}$/.test(key))).toBe(true);
    fixture.source.revision=9;
    fixture.materials.media.reverse();
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    const put=vi.spyOn(env.MEDIA,'put');
    await service.submit(fixture.principal,fixture);
    const accepted=await finish();
    expect(accepted.state).toBe('accepted');
    expect(verify.mock.calls.map(([arg])=>{
      const body=arg as {prepared:boolean;revision:number;mediaIds:string[]};
      return [body.prepared,body.revision,body.mediaIds.length];
    })).toEqual([[true,9,8],[true,9,1]]);
    expect(fetches).toBe(0);
    expect(put.mock.calls.map(([key])=>key.split('/').at(-1))).toEqual(['confirmed.json','result.json']);
    expect(await service.submit(fixture.principal,fixture)).toEqual(accepted);
    expect(websiteCalls).toEqual(['reserve','commit']);
    await env.DB.prepare("UPDATE idempotency SET result=json_set(result,'$.expiresAt',0) WHERE scope GLOB 'materials-stage:*'").run();
    await cleanupPreparedMedia(env);
    expect(objects.size).toBe(20);
    expect([...objects.keys()].filter(key=>key.includes('/assets/')).every(key=>key.includes('/'+accepted.projectId+'/'))).toBe(true);
  });
  it.each(['missing','corrupt','callback'])('pulls only the affected image when an earlier file is %s',async reason=>{
    await stageGallery(2,true);
    const [key,o]=[...objects].find(([k])=>k.startsWith('website-results/'))!;
    if(reason==='missing')objects.delete(key);
    if(reason==='corrupt')o.bytes[o.bytes.length-1]^=1;
    if(reason==='callback')o.options.customMetadata.deliverySource='callback';
    const put=vi.spyOn(env.MEDIA,'put');
    await service.submit(fixture.principal,fixture);
    expect((await finish()).state).toBe('accepted');
    expect(fetches).toBe(1);
    expect(put.mock.calls.filter(([k])=>k.includes('/assets/'))).toHaveLength(2);
    expect(sources().sort()).toEqual(['callback','prepared']);
  });
  it('does not trust prewritten files when the source revokes access',async()=>{
    withListings();
    await stageGallery(2,true);
    verify.mockResolvedValueOnce(new Response(null,{status:403}));
    await service.submit(fixture.principal,fixture);
    expect(await finish()).toMatchObject({state:'failed',receivedMedia:0,retryable:false});
    expect(objects.size).toBe(0);
    expect(websiteCalls).toEqual(['reserve','release']);
  });
  it('binds a prepared namespace to one submission and keeps it through a retry',async()=>{
    withListings();
    await stageGallery(2,true);
    const other={...fixture,submissionId:crypto.randomUUID()};
    await service.submit(fixture.principal,fixture);
    await service.submit(fixture.principal,other);
    const reserved=websiteBodies.filter(call=>call.action==='reserve').map(call=>call.body.projectId);
    expect(new Set(reserved).size).toBe(2);
    await env.DB.prepare("UPDATE idempotency SET result=json_set(result,'$.expiresAt',0) WHERE scope GLOB 'materials-stage:*'").run();
    await cleanupPreparedMedia(env);
    expect(objects.size).toBe(6);
    await service.tick();await service.tick();
    expect((await progress()).projectId).toBe(reserved[0]);
    expect((await service.status(fixture.principal,other.submissionId)).projectId).toBe(reserved[1]);
    expect(fetches).toBe(2);
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it('retries cleanup of a half-written pair without touching another draft',async()=>{
    withListings();
    vi.spyOn(env.MEDIA,'put').mockRejectedValueOnce(Error('interrupted'));
    await expect(stageGallery(1,true)).rejects.toThrow('interrupted');
    expect(objects.size).toBe(1);
    await env.DB.prepare("UPDATE idempotency SET result=json_set(result,'$.expiresAt',0) WHERE scope GLOB 'materials-stage:*'").run();
    fixture.source.materialsId='other';
    await stageGallery(1,true);
    vi.spyOn(env.MEDIA,'delete').mockRejectedValueOnce(Error('retry'));
    await expect(cleanupPreparedMedia(env)).rejects.toThrow('retry');
    expect(objects.size).toBe(3);
    await cleanupPreparedMedia(env);
    expect(objects.size).toBe(2);
    expect(await store.list('projects')).toHaveLength(0);
    expect(websiteCalls).toEqual([]);
  });
  it.each([1,2])('verifies the frozen gallery once and pulls only the missing images after %i uploads',async count=>{
    await stageGallery(count);
    await service.submit(fixture.principal,fixture);
    expect((await finish()).state).toBe('accepted');
    expect(verify).toHaveBeenCalledExactlyOnceWith({userId:fixture.principal.userId,workspaceId:fixture.principal.workspaceId,
      ...fixture.source,submissionId:fixture.submissionId,contentSha256:fixture.confirmation.contentSha256,mediaIds:["m0","m1"]});
    expect(fetches).toBe(2-count);
    expect(sources().sort()).toEqual(count===1?['callback','staged']:['staged','staged']);
    for(const [key,o] of objects)if(!key.startsWith('projects/'))expect(o.options?.customMetadata?.deliverySource).toBeUndefined();
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it.each([403,409])('rejects staged assets when the confirmed source fails verification with %i',async status=>{
    await stageGallery(2);
    verify.mockResolvedValueOnce(new Response(null,{status}));
    await service.submit(fixture.principal,fixture);
    expect(await finish()).toMatchObject({state:'failed',receivedMedia:0,retryable:false});
    expect(fetches).toBe(0);expect(await store.list('projects')).toHaveLength(0);
    expect(websiteCalls).not.toContain('commit');
  });
  it('scopes verification to pending gallery IDs per batch and rejects a later revoked subset',async()=>{
    fixture=await materialsFixture(12);
    await stageGallery(12);
    verify.mockResolvedValueOnce(new Response(null,{status:204})).mockResolvedValueOnce(new Response(null,{status:403}));
    await service.submit(fixture.principal,fixture);
    expect(await finish()).toMatchObject({state:'failed',receivedMedia:4,retryable:false});
    const ids=fixture.materials.media.map(m=>m.id);
    expect(verify.mock.calls.map(([r])=>(r as {mediaIds:string[]}).mediaIds)).toEqual([ids.slice(0,4),ids.slice(4,8)]);
    expect(fetches).toBe(0);expect(websiteCalls).not.toContain('commit');
  });
  it.each([200,400,404,503])('requires ordinary authenticated transfers if batch verification returns %i',async status=>{
    await stageGallery(2);
    verify.mockResolvedValueOnce(new Response(null,{status}));
    await service.submit(fixture.principal,fixture);
    expect((await finish()).state).toBe('accepted');
    expect(verify).toHaveBeenCalledTimes(1);expect(fetches).toBe(2);
    expect(sources()).toEqual(['callback','callback']);
  });
  it.each([3,20,24])('receives and replays all %i products with the original quota count',async count=>{
    fixture=await materialsFixture(count);
    const receipt=await service.submit(fixture.principal,fixture);expect(receipt.state).toBe('receiving');
    const accepted=await finish();expect(accepted.state).toBe('accepted');
    const project=await store.one<Project>('projects',accepted.projectId!);
    expect(project!.draft.products.map(p=>p.id)).toEqual(fixture.materials.products.map(p=>p.id));
    expect(websiteBodies.find(call=>call.action==='reserve')!.body.productCount).toBe(count);
    expect(websiteBodies.find(call=>call.action==='commit')!.body.productCount).toBe(count);
    expect(await service.submit(fixture.principal,fixture)).toEqual(accepted);
    expect(websiteCalls.filter(action=>action==='reserve')).toHaveLength(1);
    expect(websiteCalls.filter(action=>action==='commit')).toHaveLength(1);
  });
  it('rejects twenty-five products before account checks, media transfer or quota reservation',async()=>{
    fixture=await materialsFixture(25);
    await expect(service.submit(fixture.principal,fixture)).rejects.toMatchObject({status:400,code:'invalid_materials'});
    expect(fetches).toBe(0);expect(websiteCalls).toEqual([]);expect(objects.size).toBe(0);
  });
  it.each(ACTIVE_TEMPLATE_IDS.filter(id=>['auravell','careflow-healthcare','toorun-early-learning','lumi-business','pawfect-groom','mello-coffee'].includes(id)))('creates all 24 product pages for current .5 %s materials',async templateId=>{
    fixture=await typedMaterialsFixture(templateId,24,`2026-10-03.${templateId}-materials.5`);
    // Extend the existing synthetic fixture to the full eleven-image product gallery.
    for (const product of fixture.materials.products) {
      const originalBinding = fixture.materials.imageBindings.find(b => b.slotId === 'product-gallery' && b.productId === product.id)!;
      for (let index = 2; index <= 10; index++) {
        const id = `gallery-${product.id}-${index}`;
        const bytes = Buffer.concat([materialsPng, Buffer.from(id)]);
        fixture.materials.media.push({id,sourceAssetId:`test-${id}`,sourceVersion:'1',sha256:[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join(''),mimeType:'image/png',bytes:bytes.length,width:1,height:1});
        product.galleryMediaIds.push(id);
        fixture.materials.imageBindings.push({...originalBinding,mediaId:id,itemIndex:index});
      }
    }
    for (const kind of ['logo','favicon'] as const) {
      const id = `brand-${kind}`, bytes = Buffer.concat([materialsPng, Buffer.from(id)]);
      fixture.materials.media.push({id,sourceAssetId:`test-${id}`,sourceVersion:'1',sha256:[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join(''),mimeType:'image/png',bytes:bytes.length,width:1,height:1});
      fixture.materials.brand[kind === 'logo' ? 'logoMediaId' : 'faviconMediaId'] = id;
    }
    expect(fixture.materials.media.length).toBeLessThanOrEqual(300);
    // This receiver fixture serves actual 1x1 PNGs rather than render-only metadata.
    for(const media of fixture.materials.media){media.width=1;media.height=1;}
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    respond=async assetId=>{
      const media=fixture.materials.media.find(item=>item.sourceAssetId===assetId)!;
      const bytes=Buffer.concat([materialsPng,Buffer.from(media.id)]);
      return new Response(bytes,{headers:{'content-type':'image/png','content-length':String(bytes.length)}});
    };
    expect((await service.submit(fixture.principal,fixture)).state).toBe('receiving');
    const receipt=await finish(20);expect(receipt.state,JSON.stringify(receipt)).toBe('accepted');
    const saved=objects.get(`website-results/${receipt.projectId}/1/result.json`)!;
    const result=JSON.parse(new TextDecoder().decode(saved.bytes));
    expect(result.project.draft.materials.contractRevision).toBe(fixture.materials.template.contractRevision);
    expect(result.project.draft.products.map((p:any)=>p.id)).toEqual(fixture.materials.products.map(p=>p.id));
    expect(result.project.draft.products.every((p:any)=>p.gallery.length === 11)).toBe(true);
    expect(Object.keys(result.pages)).toHaveLength(28);
    for (const product of fixture.materials.products) { expect(result.pages[`en/products/${product.id}/index.html`]).toContain(product.name); }
    expect(websiteBodies.find(call=>call.action==='reserve')!.body.productCount).toBe(24);
    expect(websiteBodies.find(call=>call.action==='commit')!.body.productCount).toBe(24);
    expect(result.assets).toHaveLength(fixture.materials.media.length);
    for(const path of ['en/index.html','en/products/index.html','en/products/p1/index.html','en/about/index.html','en/contact/index.html']){
      expect(result.pages[path],path).toContain('<html');
    }
    if(templateId==='toorun-early-learning'){
      expect(result.pages['en/index.html']).toContain('class="tr-hero"');
      expect(result.pages['en/index.html']).not.toContain('class="wr-confirmed-hero"');
    }
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
    expect((await service.submit(fixture.principal,fixture)).projectId).toBe(receipt.projectId);
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
  });
  it.each(ACTIVE_TEMPLATE_IDS)('creates a durable five-page result for advertised %s materials',async templateId=>{
    fixture=await typedMaterialsFixture(templateId,2);
    // This receiver fixture serves actual 1x1 PNGs rather than render-only metadata.
    for(const media of fixture.materials.media){media.width=1;media.height=1;}
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    respond=async assetId=>{
      const media=fixture.materials.media.find(item=>item.sourceAssetId===assetId)!;
      const bytes=Buffer.concat([materialsPng,Buffer.from(media.id)]);
      return new Response(bytes,{headers:{'content-type':'image/png','content-length':String(bytes.length)}});
    };
    expect((await service.submit(fixture.principal,fixture)).state).toBe('receiving');
    const receipt=await finish();expect(receipt.state,JSON.stringify(receipt)).toBe('accepted');
    const saved=objects.get(`website-results/${receipt.projectId}/1/result.json`)!;
    const result=JSON.parse(new TextDecoder().decode(saved.bytes));
    expect(result.project.draft.materials.contractRevision).toBe(fixture.materials.template.contractRevision);
    expect(result.project.draft.products).toHaveLength(2);
    for(const path of ['en/index.html','en/products/index.html','en/products/p1/index.html','en/about/index.html','en/contact/index.html']){
      expect(result.pages[path],path).toContain('<html');
    }
    if(templateId==='toorun-early-learning'){
      expect(result.pages['en/index.html']).toContain('class="tr-hero"');
      expect(result.pages['en/index.html']).not.toContain('class="wr-confirmed-hero"');
    }
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
    expect((await service.submit(fixture.principal,fixture)).projectId).toBe(receipt.projectId);
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
  });
  it('accepts Product Radar code-unit hashes for product identities and still rejects changed content',async()=>{
    const identity={version:1 as const,family:'toy' as const,composition:'single' as const,packCount:1,packagingBox:'present' as const,subjectVisible:true,geometry:'concept' as const,parts:[],shape:'round hamster',colors:['orange'],features:['acorn']};
    fixture.materials.products[0].productIdentity=identity;
    // The wire contract uses JSON keys in code-unit order, not locale collation.
    const wire=JSON.stringify({source:fixture.source,materials:fixture.materials},(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value);
    fixture.confirmation.contentSha256=await sha256(wire);
    expect(fixture.confirmation.contentSha256).not.toBe(await sha256(canonical({source:fixture.source,materials:fixture.materials})));
    const tampered=structuredClone(fixture);tampered.materials.products[0].productIdentity!.packagingBox='absent';
    await expect(service.submit(fixture.principal,tampered)).rejects.toMatchObject({status:409,code:'content_hash_conflict'});
    expect(objects.size).toBe(0);expect(websiteCalls).toHaveLength(0);
    expect(await service.submit(fixture.principal,fixture)).toMatchObject({state:'receiving'});
    const receipt=await finish();expect(receipt.state).toBe('accepted');
    expect((await store.one<Project>('projects',receipt.projectId!))?.draft.products[0].productIdentity).toEqual(identity);
    expect((await service.submit(fixture.principal,fixture)).projectId).toBe(receipt.projectId);
    expect(websiteCalls.filter(call=>call==='reserve')).toHaveLength(1);
  });
  it('accepts only after all copied assets and snapshot are durable, without generation or publication',async()=>{
    const first=await service.submit(fixture.principal,fixture);expect(first.state).toBe('receiving');expect((await store.list<Project>('projects'))).toHaveLength(0);
    const receipt=await finish();expect(receipt.state).toBe('accepted');expect(receipt.receivedMedia).toBe(2);expect(receipt.autoPublish).toBe(false);
    expect(websiteCalls.filter(c=>c==='reserve')).toHaveLength(1);expect(websiteCalls.filter(c=>c==='commit')).toHaveLength(1);
    const p=await store.one<Project>('projects',receipt.projectId!);expect(p?.draft.products).toHaveLength(2);expect(p?.materials?.contentSha256).toBe(fixture.confirmation.contentSha256);expect(p?.publishedReleaseId).toBeUndefined();
    expect(p?.draft.materials?.imageBindings[0].assetId).toBeTruthy();expect((await store.list('jobs'))).toHaveLength(0);
    for(const asset of await store.list<any>('assets'))expect(asset.sha256).toBe(fixture.materials.media.find(media=>asset.id===`materials-${fixture.submissionId}-${fixture.materials.media.indexOf(media)}`)?.sha256);
    const replay=await service.submit(fixture.principal,fixture);expect(replay.projectId).toBe(p?.id);expect(fetches).toBe(2);
  });

  it('reserves actual product count and commits the immutable rendered version',async()=>{
    await service.submit(fixture.principal,fixture);const receipt=await finish();
    expect(websiteBodies.find(call=>call.action==='reserve')?.body).toMatchObject({productCount:2});
    expect(websiteBodies.find(call=>call.action==='commit')?.body).toMatchObject({productCount:2,resultVersion:1});
    const object=objects.get(`website-results/${receipt.projectId}/1/result.json`)!;
    const result=JSON.parse(new TextDecoder().decode(object.bytes));
    expect(result.project.version).toBe(1);expect(result.pages['en/index.html']).toContain('<html');
    expect(result.assets.every((asset:any)=>asset.key.startsWith('website-results/'))).toBe(true);
    const project=(await store.one<Project>('projects',receipt.projectId!))!;
    project.version++;project.draft.company.name='Changed later';await store.update('projects',project).run();
    service=createService();await service.submit(fixture.principal,fixture);
    expect(websiteBodies.filter(call=>call.action==='commit')).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(objects.get(`website-results/${receipt.projectId}/1/result.json`)!.bytes)).project.draft.company.name).not.toBe('Changed later');
  });
  it('stores only referenced result copies from the same verified buffers without a second read or more than four writes',async()=>{
    fixture=await materialsFixture(4);
    fixture.materials.media.push({...fixture.materials.media[0],id:'unused',sourceAssetId:'unused'});
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    await service.submit(fixture.principal,fixture);
    // The fixture normally implements head via get. Keep metadata requests
    // separate here so a byte read during finalization is observable.
    const get=env.MEDIA.get.bind(env.MEDIA),put=env.MEDIA.put.bind(env.MEDIA);
    vi.spyOn(env.MEDIA,'head').mockImplementation(key=>get(key));
    const reads=vi.spyOn(env.MEDIA,'get'),gate=deferred();
    let active=0,peak=0;
    const writes=vi.spyOn(env.MEDIA,'put').mockImplementation(async(...args:Parameters<typeof env.MEDIA.put>)=>{
      peak=Math.max(peak,++active);
      try{await gate.promise;return await put(...args);}finally{active--;}
    });
    const tick=service.tick();
    try{
      await vi.waitFor(()=>expect(active).toBe(4));
      expect((await progress()).receivedMedia).toBe(0);
      expect(writes.mock.calls.slice(0,4).filter(([key])=>key.startsWith('website-results/'))).toHaveLength(2);
    }finally{gate.resolve(imageResponse());await tick;}
    const receipt=await progress();
    expect(receipt).toMatchObject({state:'accepted',receivedMedia:5});expect(peak).toBe(4);
    expect(reads.mock.calls.map(([key])=>key)).toEqual([expect.stringMatching(/\/confirmed\.json$/)]);
    expect(writes).toHaveBeenCalledTimes(10); // Five project assets, four independent copies, one manifest.
    const base=`website-results/${receipt.projectId}/1/`;
    const result=JSON.parse(new TextDecoder().decode(objects.get(base+'result.json')!.bytes));
    expect(result.assets).toHaveLength(4);
    for(const asset of result.assets){
      const projectKey=`projects/${receipt.projectId}/assets/${asset.id}`;
      expect(writes.mock.calls.find(([key])=>key===asset.key)![1]).toBe(writes.mock.calls.find(([key])=>key===projectKey)![1]);
      objects.delete(projectKey);
      expect(objects.get(asset.key)?.bytes).toEqual(materialsPng);
    }
    expect(objects.has(base+'assets/materials-'+fixture.submissionId+'-4')).toBe(false);
    expect(objects.has(`projects/${receipt.projectId}/assets/materials-${fixture.submissionId}-4`)).toBe(true);
  });
  it('repairs just the missing copy after a split write failure and restart without downloading the project media again',async()=>{
    await service.submit(fixture.principal,fixture);
    const put=env.MEDIA.put.bind(env.MEDIA);
    const fail=vi.spyOn(env.MEDIA,'put').mockImplementation(async(...args:Parameters<typeof env.MEDIA.put>)=>{
      if(args[0].startsWith('website-results/')&&args[0].endsWith('-0'))throw Error('archive unavailable');
      return put(...args);
    });
    await service.tick();
    expect(await progress()).toMatchObject({state:'failed',receivedMedia:1,retryable:true});
    expect(websiteCalls).not.toContain('commit');
    expect([...objects.keys()].filter(key=>key.startsWith('projects/'))).toHaveLength(2);
    expect([...objects.keys()].filter(key=>key.startsWith('website-results/'))).toHaveLength(1);
    fail.mockRestore();const repaired=vi.spyOn(env.MEDIA,'put');
    service=createService();await service.submit(fixture.principal,fixture);
    const receipt=await finish();
    expect(receipt.state).toBe('accepted');expect(fetches).toBe(2);
    const base=`website-results/${receipt.projectId}/1/`;
    expect(repaired.mock.calls.map(([key])=>key)).toEqual([base+'assets/materials-'+fixture.submissionId+'-0',base+'result.json']);
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
  });
  it('does not settle a resumed receipt when only the archived copy survives',async()=>{
    failAsset=true;await service.submit(fixture.principal,fixture);
    expect(await finish()).toMatchObject({state:'failed',retryable:true,receivedMedia:1});
    for(const key of objects.keys())if(key.startsWith('projects/'))objects.delete(key);
    failAsset=false;service=createService();await service.submit(fixture.principal,fixture);
    expect(await finish()).toMatchObject({state:'failed',retryable:false,error:{code:'website_result_asset_missing'}});
    expect(objects.size).toBe(0);expect(websiteCalls).toEqual(['reserve','release']);
  });
  it('keeps a late receiver from replacing a result that has already settled',async()=>{
    await service.submit(fixture.principal,fixture);
    const gate=deferred(),get=env.MEDIA.get.bind(env.MEDIA);
    const read=vi.spyOn(env.MEDIA,'get').mockImplementationOnce(async key=>{await gate.promise;return get(key);});
    const late=service.tick();
    await vi.waitFor(()=>expect(read).toHaveBeenCalled());
    service=createService();const accepted=await finish();
    expect(accepted.state).toBe('accepted');
    const put=vi.spyOn(env.MEDIA,'put'),remove=vi.spyOn(env.MEDIA,'delete');
    gate.resolve(imageResponse());await late;
    expect(put).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();
    expect(await progress()).toEqual(accepted);expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it.each([false,true])('removes an expired uncommitted manifest and both sets of media after a lost response (prepared=%s)',async prepared=>{
    if(prepared){withListings();await stageGallery(2,true);}
    await service.submit(fixture.principal,fixture);
    const put=env.MEDIA.put.bind(env.MEDIA);
    vi.spyOn(env.MEDIA,'put').mockImplementation(async(...args:Parameters<typeof env.MEDIA.put>)=>{
      const result=await put(...args);
      if(args[0].endsWith('/result.json'))throw Error('lost manifest response');
      return result;
    });
    await service.tick();
    expect(await progress()).toMatchObject({state:'failed',retryable:true});expect(objects.size).toBe(6);
    expect(websiteCalls).not.toContain('commit');
    await env.DB.prepare("UPDATE idempotency SET result=json_set(result,'$.expiresAt',0) WHERE scope LIKE 'materials:%' AND request_id=?").bind(fixture.submissionId).run();
    service=createService();await service.tick();
    expect(await progress()).toMatchObject({state:'failed',retryable:false,error:{code:'submission_expired'}});
    expect(objects.size).toBe(0);expect(websiteCalls).toEqual(['reserve','release']);
  });
  it('does not accept or charge materials until every preview page renders successfully',async()=>{
    const renderer=vi.spyOn(templates,'renderSite').mockImplementationOnce(()=>{throw Error('Renderer failed');});
    await service.submit(fixture.principal,fixture);await service.tick();
    expect((await progress()).state).toBe('failed');expect(websiteCalls).not.toContain('commit');
    expect(await store.list('projects')).toHaveLength(0);
    renderer.mockRestore();await service.submit(fixture.principal,fixture);expect((await finish()).state).toBe('accepted');
    expect(websiteCalls.filter(call=>call==='commit')).toHaveLength(1);
  });
  it('rejects exhausted creation before saving a materials snapshot or copying any media',async()=>{
    quotaExhausted=true;await expect(service.submit(fixture.principal,fixture)).rejects.toMatchObject({status:429,message:'本月网站创建额度已用完，请联系管理员调整账号或工作区额度。'});
    expect(objects.size).toBe(0);expect(fetches).toBe(0);expect(await store.list('projects')).toHaveLength(0);
  });
  it('keeps accepted media and resumes quota commit after an unavailable response',async()=>{
    await service.submit(fixture.principal,fixture);quotaCommitUnavailable=true;await service.tick();
    await expect(progress()).rejects.toMatchObject({status:503});expect(await store.list('projects')).toHaveLength(1);
    for(const asset of await store.list<any>('assets'))expect(objects.has(asset.key)).toBe(true);
    quotaCommitUnavailable=false;service=createService();expect(await progress()).toMatchObject({state:'accepted'});
    expect([...websiteClaims.values()][0].status).toBe('charged');expect(websiteCalls).not.toContain('release');
  });
  it('accepts ordinary accounts and keeps submissions and update targets isolated',async()=>{
    fixture.principal={...fixture.principal,email:'member@example.com',workspaceRole:'member'};
    await service.submit(fixture.principal,fixture);const receipt=await finish();
    expect(receipt.state).toBe('accepted');
    const project=(await store.one<Project>('projects',receipt.projectId!))!;
    expect(project.ownerId).toBe(fixture.principal.userId);expect(project.workspaceId).toBe(fixture.principal.workspaceId);
    for(const foreign of [{...fixture.principal,userId:'another-member'},{...fixture.principal,userId:'outside-admin',workspaceId:'another-workspace',workspaceRole:'admin' as const}]){
      await expect(service.status(foreign,fixture.submissionId)).rejects.toMatchObject({status:404});
      await expect(service.submit(foreign,{...fixture,principal:foreign,submissionId:crypto.randomUUID(),target:{mode:'update',projectId:project.id,expectedVersion:project.version}})).rejects.toMatchObject({status:404});
    }
    await expect(service.submit({...fixture.principal,userId:'forged'},fixture)).rejects.toMatchObject({status:403,code:'principal_mismatch'});
    expect(await store.list('projects')).toHaveLength(1);expect(await store.list('jobs')).toHaveLength(0);
  });
  it('keeps confirmed display groups through a source update and drops a group when its member is removed',async()=>{
    await service.submit(fixture.principal,fixture);const first=await finish();
    let project=(await store.one<Project>('projects',first.projectId!))!;
    expect(project.draft.productDisplayGroups).toBeUndefined();
    project.draft.productDisplayGroups=[['p0','p1']];await store.update('projects',project).run();
    for(const [revision,count]of [[2,2],[3,1]]){
      fixture.submissionId=crypto.randomUUID();fixture.source.revision=revision;fixture.target={mode:'update',projectId:project.id,expectedVersion:project.version};
      fixture.materials=(await materialsFixture(count)).materials;
      fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
      await service.submit(fixture.principal,fixture);expect((await finish()).state).toBe('accepted');
      project=(await store.one<Project>('projects',project.id))!;
      expect(project.draft.productDisplayGroups).toEqual(count===2?[['p0','p1']]:undefined);
      expect(websiteCalls.filter(c=>c==='reserve')).toHaveLength(1);expect(websiteCalls.filter(c=>c==='commit')).toHaveLength(1);
      expect(project.draft.products).toHaveLength(count);
    }
  });
  it('resumes a partial failed copy with the same ID and reuses verified media',async()=>{
    failAsset=true;await service.submit(fixture.principal,fixture);const failed=await finish();expect(failed.state).toBe('failed');expect(failed.receivedMedia).toBe(1);expect(failed.retryable).toBe(true);expect((await store.list('projects'))).toHaveLength(0);
    failAsset=false;await service.submit(fixture.principal,fixture);expect((await finish()).state).toBe('accepted');expect(fetches).toBe(3);
  });
  it('copies multiple batches in one tick with at most four transfers and durable out-of-order progress',async()=>{
    fixture=await materialsFixture(8);
    const pending=new Map<string,ReturnType<typeof deferred>>();let active=0,peak=0;
    respond=async id=>{const gate=deferred();pending.set(id,gate);peak=Math.max(peak,++active);try{return await gate.promise;}finally{active--;}};
    await service.submit(fixture.principal,fixture);const tick=service.tick();expect(service.tick()).toBe(tick);
    await vi.waitFor(()=>expect(pending.size).toBe(4));expect((await store.list('projects'))).toHaveLength(0);
    for(const [index,id]of ['source-2','source-0','source-3'].entries()){
      pending.get(id)!.resolve(imageResponse());
      await vi.waitFor(async()=>expect((await progress()).receivedMedia).toBe(index+1));
    }
    expect(pending.size).toBe(4);expect((await progress()).state).toBe('receiving');
    pending.get('source-1')!.resolve(imageResponse());
    await vi.waitFor(()=>expect(pending.size).toBe(8));
    expect((await progress()).receivedMedia).toBe(4);expect((await store.list('projects'))).toHaveLength(0);
    for(const id of ['source-7','source-5','source-4','source-6'])pending.get(id)!.resolve(imageResponse());
    await tick;
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:8});expect(peak).toBe(4);expect(fetches).toBe(8);
    expect(await store.list('assets')).toHaveLength(8);expect(schedule).toHaveBeenCalledTimes(4); // Receiver plus quota reserve/commit recovery alarms.
  });
  it('settles retryable failures after concurrent successes and resumes them after receiver restart',async()=>{
    fixture=await materialsFixture(8);
    const pending=new Map<string,ReturnType<typeof deferred>>();
    respond=async id=>{if(id==='source-0')return Response.json({}, {status:503});const gate=deferred();pending.set(id,gate);return gate.promise;};
    await service.submit(fixture.principal,fixture);const tick=service.tick();
    await vi.waitFor(()=>expect(pending.size).toBe(3));
    for(const id of ['source-3','source-1'])pending.get(id)!.resolve(imageResponse());
    await vi.waitFor(async()=>expect(await progress()).toMatchObject({state:'receiving',receivedMedia:2}));
    pending.get('source-2')!.resolve(imageResponse());await tick;
    expect(await progress()).toMatchObject({state:'failed',retryable:true,receivedMedia:3});expect(fetches).toBe(4);
    expect(await store.list('projects')).toHaveLength(0);expect(objects.size).toBe(7);
    expect([...objects.keys()].filter(key=>key.startsWith('projects/'))).toHaveLength(3);
    expect([...objects.keys()].filter(key=>key.startsWith('website-results/')&&key.includes('/assets/'))).toHaveLength(3);
    service=createService();respond=undefined;await service.submit(fixture.principal,fixture);await service.tick();
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:8});expect(fetches).toBe(9);
  });
  it('waits for in-flight writes before permanent cleanup and does not hide a conflict behind a transient error',async()=>{
    fixture=await materialsFixture(8);
    const pending=new Map<string,ReturnType<typeof deferred>>();
    respond=async id=>{if(id==='source-0')return Response.json({}, {status:503});const gate=deferred();pending.set(id,gate);return gate.promise;};
    const put=env.MEDIA.put.bind(env.MEDIA),write=deferred();let writing=false;
    vi.spyOn(env.MEDIA,'put').mockImplementation(async(...args:Parameters<typeof env.MEDIA.put>)=>{if(args[0].endsWith('-3')){writing=true;await write.promise;}return put(...args);});
    await service.submit(fixture.principal,fixture);const tick=service.tick();
    await vi.waitFor(()=>expect(pending.size).toBe(3));
    pending.get('source-1')!.resolve(Response.json({}, {status:409}));
    pending.get('source-2')!.resolve(imageResponse());pending.get('source-3')!.resolve(imageResponse());
    await vi.waitFor(async()=>{expect(writing).toBe(true);expect(await progress()).toMatchObject({state:'receiving',receivedMedia:1});});
    expect(objects.size).toBe(3);expect(fetches).toBe(4);expect(await store.list('projects')).toHaveLength(0);
    expect([...objects.keys()].filter(key=>key.endsWith('-2'))).toHaveLength(2);
    write.resolve(imageResponse());await tick;
    expect(await progress()).toMatchObject({state:'failed',retryable:false,receivedMedia:2});
    expect(objects.size).toBe(0);expect(await store.list('projects')).toHaveLength(0);expect(await store.list('assets')).toHaveLength(0);
  });
  it('coalesces completed writes queued on the same lock into one durable checkpoint',async()=>{
    fixture=await materialsFixture(4);
    await env.DB.exec(`CREATE TABLE checkpoints(n INTEGER);
      CREATE TRIGGER progress AFTER UPDATE ON idempotency
      WHEN NEW.scope LIKE 'materials:%' AND json_extract(NEW.result,'$.receipt.state')='receiving'
      BEGIN INSERT INTO checkpoints VALUES(json_extract(NEW.result,'$.receipt.receivedMedia')); END;`);
    const gate=deferred();let serial:Promise<unknown>=gate.promise,waiting=0;
    service=new MaterialsService(env,store,{lock:fn=>{waiting++;const next=serial.then(fn,fn);serial=next.catch(()=>{});return next;},schedule});
    await service.submit(fixture.principal,fixture);const tick=service.tick();
    await vi.waitFor(()=>expect(waiting).toBe(4));
    expect((await progress()).receivedMedia).toBe(0);
    gate.resolve(imageResponse());await tick;
    expect((await progress()).state).toBe('accepted');
    expect((await env.DB.prepare('SELECT n FROM checkpoints').all()).results).toEqual([{n:4}]);
    expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it.each(['intact','lost copy','lost original'])('indexes both namespaces on restart with %s',async scenario=>{
    fixture=await materialsFixture(16);const list=withListings(),head=vi.spyOn(env.MEDIA,'head');
    let now=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>now);
    respond=async()=>{if(fetches===8)now+=20_000;return imageResponse();};
    await service.submit(fixture.principal,fixture);await service.tick();
    expect(await progress()).toMatchObject({state:'receiving',receivedMedia:8});
    const key=[...objects.keys()].find(k=>k.startsWith(scenario==='lost original'?'projects/':'website-results/')&&k.endsWith('-1'))!;
    if(scenario!=='intact')expect(objects.delete(key)).toBe(true);
    const put=vi.spyOn(env.MEDIA,'put');service=createService();
    const receipt=await finish();
    expect(head).not.toHaveBeenCalled();expect(list).toHaveBeenCalledTimes(4);expect(fetches).toBe(16);
    if(scenario==='lost original'){
      expect(receipt).toMatchObject({state:'failed',retryable:false,error:{code:'website_result_asset_missing'}});
      expect(websiteCalls).toEqual(['reserve','release']);expect(objects.size).toBe(0);
    }else{
      expect(receipt.state).toBe('accepted');expect(websiteCalls).toEqual(['reserve','commit']);
      expect(put.mock.calls.filter(([k])=>k===key)).toHaveLength(scenario==='lost copy'?1:0);
      expect(objects.get(key)?.bytes).toEqual(materialsPng);
    }
  });
  it.each(['network','truncated','missing metadata'])('uses per-object checks for a %s listing',async reason=>{
    fixture=await materialsFixture(8);const list=withListings(),head=vi.spyOn(env.MEDIA,'head');
    if(reason==='network')list.mockRejectedValueOnce(new Error('unavailable'));
    else list.mockResolvedValueOnce({truncated:reason==='truncated',objects:reason==='truncated'?[]:[
      {key:'incomplete',size:1,httpMetadata:undefined,customMetadata:undefined,checksums:undefined},
    ]});
    await service.submit(fixture.principal,fixture);
    expect((await finish()).state).toBe('accepted');
    expect(head).toHaveBeenCalledTimes(8);expect(fetches).toBe(8);expect(websiteCalls).toEqual(['reserve','commit']);
  });
  it('bounds work per tick and resumes a large submission without refetching completed media',async()=>{
    for(let i=2;i<115;i++)fixture.materials.media.push({...fixture.materials.media[0],id:`m${i}`,sourceAssetId:`source-${i}`});
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    await service.submit(fixture.principal,fixture);await service.tick();
    const first=await progress();expect(first.state).toBe('receiving');expect(first.receivedMedia).toBeGreaterThan(4);expect(first.receivedMedia).toBeLessThan(115);
    expect(await store.list('projects')).toHaveLength(0);
    service=createService();expect((await finish()).state).toBe('accepted');expect(fetches).toBe(115);
  });
  it('stops starting new batches when the tick time budget is spent',async()=>{
    fixture=await materialsFixture(8);const started=Date.now();let now=started;
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    respond=async()=>{now=started+60_000;return imageResponse();};
    await service.submit(fixture.principal,fixture);await service.tick();
    expect(await progress()).toMatchObject({state:'receiving',receivedMedia:4});expect(fetches).toBe(4);
    respond=undefined;await service.tick();expect((await progress()).state).toBe('accepted');
  });
  it('limits buffered bytes when several individually valid large images are pending',async()=>{
    const bytes=new Uint8Array(12*1024*1024);bytes.set(materialsPng);
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
    for(const media of fixture.materials.media){media.bytes=bytes.length;media.sha256=hash;}
    fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    const first=deferred();
    respond=async id=>id==='source-0'?first.promise:new Response(bytes,{headers:{'content-type':'image/png','content-length':String(bytes.length)}});
    await service.submit(fixture.principal,fixture);const tick=service.tick();
    await vi.waitFor(()=>expect(fetches).toBe(1));
    expect((await progress()).receivedMedia).toBe(0);
    first.resolve(new Response(bytes,{headers:{'content-type':'image/png','content-length':String(bytes.length)}}));await tick;
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:2});expect(fetches).toBe(2);
  });
  it('reuses a copied R2 object after its progress checkpoint is lost on receiver restart',async()=>{
    await service.submit(fixture.principal,fixture);
    const row=await env.DB.prepare("SELECT scope,result FROM idempotency WHERE scope LIKE 'materials:%' AND request_id=?").bind(fixture.submissionId).first<{scope:string;result:string}>();
    const operation=JSON.parse(row!.result),assetId=`materials-${fixture.submissionId}-0`;
    await env.MEDIA.put(`projects/${operation.projectId}/assets/${assetId}`,materialsPng,{httpMetadata:{contentType:'image/png'},customMetadata:{sha256:fixture.materials.media[0].sha256}});
    service=createService();await service.tick();
    expect(await progress()).toMatchObject({state:'accepted',receivedMedia:2});expect(fetches).toBe(1);expect(await store.list('assets')).toHaveLength(2);
  });
  it('rechecks revoked access after concurrent transfers and before accepting the project',async()=>{
    respond=async()=>{revoked=true;return imageResponse();};
    await service.submit(fixture.principal,fixture);await service.tick();
    expect(await progress()).toMatchObject({state:'failed',retryable:false,receivedMedia:2});
    expect(await store.list('projects')).toHaveLength(0);expect(await store.list('assets')).toHaveLength(0);expect(objects.size).toBe(0);
  });
  it('retains an accepted project and media when the final database response is uncertain',async()=>{
    const batch=store.batch.bind(store);vi.spyOn(store,'batch').mockImplementationOnce(async statements=>{await batch(statements);throw new ApiError(409,'response_lost','Database response lost after commit');});
    await service.submit(fixture.principal,fixture);const receipt=await finish();
    expect(receipt.state).toBe('accepted');
    const p=await store.one<Project>('projects',receipt.projectId!);expect(p).toBeTruthy();
    for(const asset of await store.list<any>('assets'))expect(objects.has(asset.key)).toBe(true);
  });
  it('does not let fifty retained failures starve a new receiving submission',async()=>{
    for(let i=0;i<50;i++)await store.remember('materials:failed',String(i),'same',{receipt:{state:'failed'},expiresAt:Date.now()+86400000}).run();
    await service.submit(fixture.principal,fixture);expect((await finish()).state).toBe('accepted');
  });
  it('rejects hash mismatches and changed submission identity without creating projects',async()=>{
    fixture.materials.media[0].sha256='0'.repeat(64);fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));await service.submit(fixture.principal,fixture);
    const receipt=await finish();expect(receipt.state).toBe('failed');expect(receipt.error?.code).toBe('media_hash_conflict');expect(receipt.retryable).toBe(false);
    fixture.target={mode:'create',name:'Changed'};await expect(service.submit(fixture.principal,fixture)).rejects.toMatchObject({status:409,code:'submission_payload_conflict'});
  });
  it('rechecks account access during background receiving and keeps ordinary projects untouched',async()=>{
    fixture.principal={...fixture.principal,email:'member@example.com',workspaceRole:'member'};
    await service.submit(fixture.principal,fixture);revoked=true;const receipt=await service.tick().then(()=>service.status(fixture.principal,fixture.submissionId));expect(receipt.state).toBe('failed');expect((await store.list('projects'))).toHaveLength(0);
  });
  it('preserves a newer project edit if an update finishes after expectedVersion changes',async()=>{
    await service.submit(fixture.principal,fixture);const first=await finish();const p=(await store.one<Project>('projects',first.projectId!))!;
    const archived=[...objects.entries()].filter(([key])=>key.startsWith('website-results/'));
    const writes=vi.spyOn(env.MEDIA,'put');
    fixture.submissionId=crypto.randomUUID();fixture.source.revision=2;fixture.target={mode:'update',projectId:p.id,expectedVersion:p.version};fixture.confirmation.contentSha256=await sha256(canonical({source:fixture.source,materials:fixture.materials}));
    await service.submit(fixture.principal,fixture);p.version++;p.name='Edited meanwhile';await store.update('projects',p).run();
    const receipt=await finish();expect(receipt.state).toBe('failed');expect(receipt.error?.code).toBe('version_conflict');expect((await store.one<Project>('projects',p.id))?.name).toBe('Edited meanwhile');
    expect(writes.mock.calls.some(([key])=>key.startsWith('website-results/'))).toBe(false);
    expect([...objects.entries()].filter(([key])=>key.startsWith('website-results/'))).toEqual(archived);
  });
});
