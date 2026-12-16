import type { Asset, Project } from '../shared/model';
import { plannedPages } from '../shared/site-brief';
import { renderSite, type RenderOptions } from '../templates';
import { assetReferences, requireCondition } from './domain';
import type { AppEnv } from './env';
import { siteFilePath } from './static-site';

export interface WebsiteResult { project: Project; pages: Record<string, string>; assets: Asset[] }
const resultBase = (id: string, version: number) => `website-results/${id}/${version}`;
export const websiteResultKey = (id: string, version: number) => resultBase(id, version) + '/result.json';
export const websiteResultAssetKey = (id: string, version: number, assetId: string) => resultBase(id, version) + '/assets/' + assetId;

/** Render every delivered page before a website can be settled. No public publication occurs. */
export async function renderWebsiteResult(project: Project, render: (options: RenderOptions) => Promise<string> | string = options => renderSite(project.draft, options)): Promise<Record<string, string>> {
  const pages: Record<string, string> = {};
  const draft = project.draft;
  for (const lang of draft.languages) {
    for (const page of plannedPages(draft)) {
      const products = page === 'detail' ? draft.products : [draft.products.find(p => p.id === draft.primaryProductId) || draft.products[0]];
      for (const product of products) {
        const html = await render({projectId: project.id, lang, page, productId: product?.id,
          assetUrl: id => `/api/web-radar/projects/${project.id}/assets/${encodeURIComponent(id)}?expectedVersion=${project.version}`,
          inquiryUrl: '#', preview: true});
        requireCondition(typeof html === 'string' && /<html[\s>]/i.test(html) && html.length > 50, 502, 'website_preview_invalid', '网站预览尚未生成完整，请重试。');
        pages[siteFilePath(lang, page, product?.id)] = html;
      }
    }
  }
  requireCondition(Object.keys(pages).length > 0, 502, 'website_preview_invalid', '网站预览尚未生成完整，请重试。');
  return pages;
}

/** Only a complete, metadata-bearing listing can replace per-object HEADs.
 * Each caller uses a fresh index for its own submission or result namespace. */
export async function indexMaterialAssets(env: AppEnv, prefix: string) {
  try {
    const page = await env.MEDIA.list({prefix, include: ['customMetadata', 'httpMetadata']});
    if (page.truncated || page.objects.some(item => !item.customMetadata?.sha256 || !item.httpMetadata?.contentType)) return;
    return new Map(page.objects.map(item => [item.key, item]));
  } catch {
    // A listing failure must not prevent recovery through the original checks.
    return;
  }
}

/** The billed version owns its media so later edits/deletion cannot change its receipt. */
export async function saveWebsiteResult(env: AppEnv, project: Project, pages: Record<string, string>, assets: Asset[], staged?: ReadonlySet<string>): Promise<string> {
  const key = websiteResultKey(project.id, project.version);
  const references = new Set(assetReferences(project.draft));
  const pending = [...references].map(id => {
    const asset = assets.find(item => item.id === id);
    requireCondition(asset, 409, 'website_result_asset_missing', '网站素材尚未完整保存，请重试。');
    return asset;
  });
  // Recheck earlier ticks after all transfers settle, including the original
  // even if its independent result copy is intact.
  const [copies, originals] = staged && references.size - staged.size > 4
    ? await Promise.all([
      indexMaterialAssets(env, websiteResultAssetKey(project.id, project.version, '')),
      indexMaterialAssets(env, `projects/${project.id}/assets/`),
    ]) : [];
  const archived: Asset[] = [];
  let offset = 0;
  while (offset < pending.length) {
    const batch: Asset[] = [];
    let bytes = 0;
    // Bound buffered media as well as concurrency; existing larger assets copy alone.
    while (offset < pending.length && batch.length < 4) {
      const asset = pending[offset];
      if (batch.length && bytes + asset.size > 20 * 1024 * 1024) break;
      batch.push(asset); bytes += asset.size; offset++;
    }
    const results = await Promise.allSettled(batch.map(async asset => {
      const copy = {...asset, key: websiteResultAssetKey(project.id, project.version, asset.id)};
      if (staged?.has(copy.key)) return copy;
      // Earlier receive ticks may have copied both objects or just the project
      // asset (legacy receiver or interrupted write). Never assume a second copy.
      if (staged && asset.sha256) {
        const saved = copies ? copies.get(copy.key) : await env.MEDIA.head(copy.key);
        if (saved?.customMetadata?.sha256 === asset.sha256 && saved.size === asset.size && saved.httpMetadata?.contentType === asset.contentType) {
          const original = originals ? originals.get(asset.key) : await env.MEDIA.head(asset.key);
          requireCondition(original?.customMetadata?.sha256 === asset.sha256 && original.size === asset.size,
            409, 'website_result_asset_missing', '网站素材尚未完整保存，请重试。');
          return copy;
        }
      }
      const object = await env.MEDIA.get(asset.key);
      requireCondition(object, 409, 'website_result_asset_missing', '网站素材尚未完整保存，请重试。');
      const checksum = staged && asset.sha256 ? {sha256: asset.sha256, customMetadata: {sha256: asset.sha256}} : {};
      await env.MEDIA.put(copy.key, await object.arrayBuffer(), {httpMetadata: {contentType: asset.contentType}, ...checksum});
      return copy;
    }));
    // Settle every write before releasing the caller's lock or allowing a retry.
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      archived.push(result.value);
    }
  }
  await env.MEDIA.put(key, JSON.stringify({project, pages, assets: archived} satisfies WebsiteResult), {httpMetadata: {contentType: 'application/json'}});
  return key;
}

export async function loadWebsiteResult(env: AppEnv, projectId: string, version: number): Promise<WebsiteResult | undefined> {
  requireCondition(Number.isSafeInteger(version) && version > 0, 400, 'invalid_version', '网站版本无效。');
  const object = await env.MEDIA.get(websiteResultKey(projectId, version));
  return object ? JSON.parse(await object.text()) as WebsiteResult : undefined;
}
