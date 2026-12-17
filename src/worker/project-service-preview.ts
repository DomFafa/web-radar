import { canManage } from '../shared/access';
import type { DesignPage, Language, Principal, Project } from '../shared/model';
import type { ProjectServicePreview } from '../shared/project-service';
import { plannedPages } from '../shared/site-brief';
import type { RenderOptions } from '../templates';
import { assetResponse } from './asset-response';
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

// Only hint concrete GETs from this saved language and version. These hints
// are never used for authorization or in place of parsing the requested page.
function mediaHints(archive: WebsiteResult, lang: Language, homeOnly = false) {
  const { project } = archive;
  const available = new Set(archive.assets.filter(file => file.projectId === project.id && file.contentType.startsWith('image/')
    && file.size <= 4 * 1024 * 1024 && file.key === websiteResultAssetKey(project.id, project.version, file.id)).map(file => file.id));
  const hints: NonNullable<ProjectServicePreview['mediaHints']> = [];
  let remaining = 128, pages = 24;
  for (const page of plannedPages(project.draft)) {
    if (homeOnly && page !== 'home') continue;
    const products = page === 'detail' ? project.draft.products.map(p => p.id) : [undefined];
    for (const productId of products) {
      if (!remaining || !pages) return hints;
      pages--;
      const html = archive.pages[siteFilePath(lang, page, productId)];
      if (!html) continue;
      const ids = new Set<string>();
      for (const [, id, asset, version] of html.matchAll(/\/api\/web-radar\/projects\/([a-z0-9-]+)\/assets\/([A-Za-z0-9_-]{1,120})\?expectedVersion=(\d+)\b/g)) {
        if (id === project.id && version === String(project.version) && available.has(asset)) ids.add(asset);
        if (ids.size >= Math.min(12, remaining)) break;
      }
      if (ids.size) {
        hints.push({ page, lang, ...(productId ? { productId } : {}), ids: [...ids] });
        remaining -= ids.size;
      }
    }
  }
  return hints;
}

// First-page requests have no preceding document to supply the usual hints.
export function homeMediaIds(archive: WebsiteResult) {
  const ids = mediaHints(archive, archive.project.draft.languages[0], true)[0]?.ids;
  return ids?.length && ids.length <= 10 && ids.every(id => /^prepared-[a-f0-9]{64}$/.test(id)) ? ids : undefined;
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
    ...(typeof source !== 'function' ? { mediaBatchSize: 5, mediaHints: mediaHints(source, lang) } : {}),
    ...(prepareRuntime ? { prepareRuntime } : {}),
    html: projectPreviewHtml(html, proxyBasePath, origin, { page, lang, productId, expectedVersion: project.version }) };
  const result = Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
  result.headers.set('Server-Timing', `wr-render;dur=${(htmlStarted - renderStarted).toFixed(1)}, wr-html;dur=${(performance.now() - htmlStarted).toFixed(1)}`);
  return result;
}

// The integration has just refreshed this principal. Keep immutable reads here,
// before the coordinator boundary, and never use a live draft in a media batch.
export async function readArchivedPreview(env: AppEnv, principal: Principal, projectId: string, version: number,
  query: URLSearchParams, media?: { ids: string[] } | { id: string; request: Request }): Promise<Response | undefined> {
  try {
    const archive = await loadWebsiteResult(env, projectId, version);
    if (!archive && (!media || 'id' in media)) return undefined;
    requireCondition(archive && archive.project.id === projectId && canManage(archive.project, principal),
      404, 'project_not_found', '项目不存在或没有访问权限。');
    expectedVersion(archive.project, version);
    if (!media) return await projectServicePreview(archive.project, query, projectServiceOrigin(env), archive);
    const lookup = (id: string) => {
      const file = archive.assets.find(item => item.id === id);
      requireCondition(file && file.projectId === projectId && file.key === websiteResultAssetKey(projectId, version, id),
        404, 'asset_not_found', '素材不存在。');
      return file;
    };
    if ('id' in media) return await assetResponse(env, media.request, lookup(media.id));
    const files = media.ids.map(lookup);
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
