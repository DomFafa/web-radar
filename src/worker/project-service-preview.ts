import { canManage } from '../shared/access';
import type { DesignPage, Language, Principal, Project } from '../shared/model';
import type { ProjectServicePreview } from '../shared/project-service';
import { plannedPages } from '../shared/site-brief';
import type { RenderOptions } from '../templates';
import { DomainError, expectedVersion, requireCondition } from './domain';
import { domainErrorResponse } from './domain-error-response';
import { testMode, type AppEnv } from './env';
import { projectPreviewHtml, projectPreviewPrepareForDraft, projectPreviewRuntimeForDraft } from './project-preview';
import { siteFilePath } from './static-site';
import { loadWebsiteResult, websiteResultAssetKey, type WebsiteResult } from './website-results';

export function projectServiceOrigin(env: AppEnv): string {
  let url: URL;
  try {
    url = new URL(env.APP_ORIGIN ?? '');
  } catch {
    throw new DomainError(503, 'origin_unconfigured', '尚未配置 Web Radar 公开地址。');
  }
  requireCondition(
    url.origin === env.APP_ORIGIN &&
      (url.protocol === 'https:' ||
        (testMode(env) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))),
    503,
    'origin_unconfigured',
    'Web Radar 公开地址配置无效。',
  );
  return url.origin;
}

export async function projectServicePreview(project: Project, query: URLSearchParams, origin: string,
  source: WebsiteResult | ((options: RenderOptions) => Promise<string>)): Promise<Response> {
  const draft = project.draft, lang = (query.get('lang') || draft.languages[0]) as Language;
  const page = (query.get('page') || 'home') as DesignPage;
  const productId = query.get('productId') || draft.primaryProductId;
  requireCondition(draft.languages.includes(lang), 400, 'invalid_language', '没有配置这种网站语言。');
  requireCondition(plannedPages(draft).includes(page), 400, 'invalid_page', '页面不存在。');
  requireCondition(draft.products.some(p => p.id === productId), 400, 'invalid_product', '没有配置这个产品。');
  const proxyBasePath = query.get('proxyBasePath') || `/api/web-radar/projects/${project.id}`;
  const renderStarted = performance.now();
  const html = typeof source === 'function' ? await source({ projectId: project.id, page, lang, productId,
    assetUrl: id => `${proxyBasePath}/assets/${encodeURIComponent(id)}`, inquiryUrl: '#', preview: true }) : source.pages[siteFilePath(lang, page, productId)];
  const htmlStarted = performance.now();
  const prepareRuntime = projectPreviewPrepareForDraft(draft);
  const response: ProjectServicePreview = { schemaVersion: 'wr-project-service-v1', projectId: project.id,
    projectVersion: project.version, page, lang, productId, proxyBasePath, assetBaseUrl: origin, runtime: projectPreviewRuntimeForDraft(draft),
    ...(typeof source !== 'function' ? { mediaBatchSize: 5 } : {}),
    ...(prepareRuntime ? { prepareRuntime } : {}),
    html: projectPreviewHtml(html, proxyBasePath, origin, { page, lang, productId, expectedVersion: project.version }) };
  const result = Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
  result.headers.set('Server-Timing', `wr-render;dur=${(htmlStarted - renderStarted).toFixed(1)}, wr-html;dur=${(performance.now() - htmlStarted).toFixed(1)}`);
  return result;
}

// The integration has just refreshed this principal. Keep immutable reads here,
// before the coordinator boundary, and never use a live draft in a media batch.
export async function readArchivedPreview(env: AppEnv, principal: Principal, projectId: string, version: number,
  query: URLSearchParams, ids?: string[]): Promise<Response | undefined> {
  try {
    const archive = await loadWebsiteResult(env, projectId, version);
    if (!archive && !ids) return undefined;
    requireCondition(archive && archive.project.id === projectId && canManage(archive.project, principal),
      404, 'project_not_found', '项目不存在或没有访问权限。');
    expectedVersion(archive.project, version);
    if (!ids) return await projectServicePreview(archive.project, query, projectServiceOrigin(env), archive);
    const files = ids.map(id => {
      const file = archive.assets.find(item => item.id === id);
      requireCondition(file && file.projectId === projectId && file.key === websiteResultAssetKey(projectId, version, id),
        404, 'asset_not_found', '素材不存在。');
      return file;
    });
    requireCondition(files.every(f => /^image\/(jpeg|png|webp|avif|gif|svg\+xml)$/.test(f.contentType) && Number.isSafeInteger(f.size) && f.size > 0)
      && files.reduce((size, f) => size + f.size, 0) <= 4 * 1024 * 1024, 413, 'single_media_required', '请逐个加载这些素材。');
    const blobs = await Promise.all(files.map(async file => {
      const object = await env.MEDIA.get(file.key);
      requireCondition(object && object.size === file.size, 404, 'asset_unavailable', '素材文件不存在或不完整。');
      return new Blob([await object.arrayBuffer()], { type: file.contentType });
    }));
    const form = new FormData();
    files.forEach((file, i) => form.append(file.id, blobs[i], file.id));
    return new Response(form, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return domainErrorResponse(error);
  }
}
