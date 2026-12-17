import type { Asset, Inquiry, Job, Project, Quota, Release } from '../shared/model';
import { DomainError } from './domain';

type Table = 'projects' | 'assets' | 'jobs' | 'releases' | 'inquiries';
type Entity = Project | Asset | Job | Release | Inquiry;
export type StatusReadResult<T> = { value: T } | { error: unknown };
function statusRow<T>(data: string): StatusReadResult<T> {
  try { return { value: JSON.parse(data) as T }; }
  catch (error) { return { error }; }
}
export class DomainStore {
  constructor(readonly db: D1Database) {}
  /** Fixed status-read stages; malformed rows fail only their requested item. */
  private async statusRows<T>(ids: readonly string[], sql: string, values: readonly string[]): Promise<Map<string, StatusReadResult<T>>> {
    const result = new Map<string, StatusReadResult<T>>();
    if (!ids.length) return result;
    try {
      const rows = await this.db.prepare(sql).bind(...values).all<{ id: string; data: string }>();
      for (const row of rows.results) result.set(row.id, statusRow<T>(row.data));
    } catch (error) { for (const id of ids) result.set(id, { error }); }
    return result;
  }
  statusProjects(ids: readonly string[]): Promise<Map<string, StatusReadResult<Project>>> {
    // Only published projects compare the complete draft against an active release.
    // Leave all access, receipt and page-planning fields intact for every status read.
    return this.statusRows(ids, `SELECT id, CASE
      WHEN NOT json_valid(data) THEN data
      WHEN json_extract(data, '$.publishedReleaseId') IS NOT NULL THEN data
      ELSE json_replace(data, '$.draft.materials.imageBindings', json('[]'), '$.draft.materials.textBindings', json('[]'))
      END AS data FROM projects WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  }
  async statusPublications(projectIds: readonly string[], activeIds: readonly string[]) {
    const jobs = new Map<string, StatusReadResult<Job>>(), releases = new Map<string, StatusReadResult<Release>>();
    if (!projectIds.length) return { jobs, releases };
    // The two release sources can differ after a failed or in-progress re-publication.
    // Keep malformed JSON local to its item, and fetch each release at most once.
    const latest = "(SELECT rowid FROM jobs WHERE project_id=? AND kind='publish' ORDER BY created_at DESC,rowid DESC LIMIT 1)";
    const sql = `WITH latest AS (
      SELECT project_id AS id,data FROM jobs WHERE rowid IN (${projectIds.map(() => latest).join(',')})
    )
    SELECT 'job' AS kind,id,data FROM latest
    UNION ALL
    SELECT 'release',id,data FROM releases WHERE id IN (
      SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.input.releaseId') END FROM latest
      UNION ALL SELECT value FROM json_each(?)
    )`;
    try {
      const rows = await this.db.prepare(sql).bind(...projectIds, JSON.stringify(activeIds)).all<{ kind: 'job' | 'release'; id: string; data: string }>();
      for (const row of rows.results) {
        if (row.kind === 'job') jobs.set(row.id, statusRow<Job>(row.data));
        else releases.set(row.id, statusRow<Release>(row.data));
      }
    } catch (error) { for (const id of projectIds) jobs.set(id, { error }); }
    return { jobs, releases };
  }
  private serialize(value: Entity): string {
    const body = JSON.stringify(value);
    if (new TextEncoder().encode(body).length > 1_900_000) throw new DomainError(413, 'record_too_large', '资料超过数据库单条容量，请减少重复产品资料；生成页面应保存到对象存储。');
    return body;
  }
  async one<T extends Entity>(table: Table, id: string): Promise<T | undefined> {
    const row = await this.db
      .prepare(`SELECT data FROM ${table} WHERE id=?`)
      .bind(id)
      .first<{ data: string }>();
    return row ? (JSON.parse(row.data) as T) : undefined;
  }
  async list<T extends Entity>(
    table: Table,
    where = '',
    values: unknown[] = [],
    order = '',
    limit?: number,
    offset = 0,
  ): Promise<T[]> {
    const rows = await this.db
      .prepare(
        `SELECT data FROM ${table}${where ? ` WHERE ${where}` : ''}${order ? ` ORDER BY ${order}` : ''}${limit === undefined ? '' : ` LIMIT ${Math.max(1, Math.min(1000, Math.floor(limit)))} OFFSET ${Math.max(0, Math.floor(offset))}`}`,
      )
      .bind(...values)
      .all<{ data: string }>();
    return rows.results.map((r) => JSON.parse(r.data) as T);
  }
  insert(table: Table, value: Entity): D1PreparedStatement {
    if (table === 'projects') {
      const p = value as Project;
      return this.db
        .prepare('INSERT INTO projects(id,owner_id,workspace_id,version,data) VALUES(?,?,?,?,?)')
        .bind(p.id, p.ownerId, p.workspaceId, p.version, this.serialize(p));
    }
    if (table === 'jobs') {
      const j = value as Job;
      return this.db
        .prepare(
          'INSERT INTO jobs(id,project_id,user_id,kind,status,created_at,data) VALUES(?,?,?,?,?,?,?)',
        )
        .bind(j.id, j.projectId, j.userId, j.kind, j.status, j.createdAt, this.serialize(j));
    }
    if (table === 'inquiries') {
      const i = value as Inquiry;
      return this.db
        .prepare(
          'INSERT INTO inquiries(id,project_id,request_id,created_at,data) VALUES(?,?,?,?,?)',
        )
        .bind(i.id, i.projectId, i.requestId, i.createdAt, JSON.stringify(i));
    }
    if (table === 'releases') {
      const r = value as Release;
      return this.db
        .prepare('INSERT INTO releases(id,project_id,created_at,data) VALUES(?,?,?,?)')
        .bind(r.id, r.projectId, r.createdAt, this.serialize(r));
    }
    const a = value as Asset;
    return this.db
      .prepare('INSERT INTO assets(id,project_id,data) VALUES(?,?,?)')
      .bind(a.id, a.projectId, JSON.stringify(a));
  }
  update(table: Table, value: Entity): D1PreparedStatement {
    if (table === 'projects') {
      const p = value as Project;
      return this.db
        .prepare('UPDATE projects SET version=?, data=? WHERE id=?')
        .bind(p.version, this.serialize(p), p.id);
    }
    if (table === 'jobs') {
      const j = value as Job;
      return this.db
        .prepare('UPDATE jobs SET status=?,data=? WHERE id=?')
        .bind(j.status, this.serialize(j), j.id);
    }
    return this.db
      .prepare(`UPDATE ${table} SET data=? WHERE id=?`)
      .bind(this.serialize(value), value.id);
  }
  delete(table: Table, id: string): D1PreparedStatement {
    return this.db.prepare(`DELETE FROM ${table} WHERE id=?`).bind(id);
  }
  deleteByProject(
    table: 'assets' | 'jobs' | 'releases' | 'inquiries',
    projectId: string,
  ): D1PreparedStatement {
    return this.db.prepare(`DELETE FROM ${table} WHERE project_id=?`).bind(projectId);
  }
  deleteProjectStatements(projectId: string): D1PreparedStatement[] {
    return [
      this.db
        .prepare(
          'DELETE FROM quota_ledger WHERE job_id IN (SELECT id FROM jobs WHERE project_id=?)',
        )
        .bind(projectId),
      this.db
        .prepare(
          'DELETE FROM provider_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id=?)',
        )
        .bind(projectId),
      this.db.prepare('DELETE FROM source_reviews WHERE project_id=?').bind(projectId),
      this.db.prepare('DELETE FROM inquiries WHERE project_id=?').bind(projectId),
      this.db.prepare('DELETE FROM releases WHERE project_id=?').bind(projectId),
      this.db.prepare('DELETE FROM assets WHERE project_id=?').bind(projectId),
      this.db.prepare('DELETE FROM jobs WHERE project_id=?').bind(projectId),
      this.db.prepare('DELETE FROM projects WHERE id=?').bind(projectId),
    ];
  }
  async quota(userId: string): Promise<Quota> {
    const q = await this.db.prepare('SELECT * FROM quotas WHERE user_id=?').bind(userId).first<{
      user_id: string;
      unlimited: number;
      image_limit: number;
      video_limit: number;
      image_used: number;
      video_used: number;
      image_reserved: number;
      video_reserved: number;
    }>();
    return q
      ? {
          userId: q.user_id,
          unlimited: q.unlimited === 1,
          imageLimit: q.image_limit,
          videoLimit: q.video_limit,
          imageUsed: q.image_used,
          videoUsed: q.video_used,
          imageReserved: q.image_reserved,
          videoReserved: q.video_reserved,
        }
      : {
          userId,
          unlimited: false,
          imageLimit: 0,
          videoLimit: 0,
          imageUsed: 0,
          videoUsed: 0,
          imageReserved: 0,
          videoReserved: 0,
        };
  }
  async quotas(): Promise<Quota[]> {
    const result = await this.db
      .prepare('SELECT user_id FROM quotas ORDER BY user_id')
      .all<{ user_id: string }>();
    return Promise.all(result.results.map((q) => this.quota(q.user_id)));
  }
  async idempotent<T>(
    scope: string,
    requestId: string,
    fingerprint: string,
  ): Promise<T | undefined> {
    const row = await this.db
      .prepare('SELECT fingerprint,result FROM idempotency WHERE scope=? AND request_id=?')
      .bind(scope, requestId)
      .first<{ fingerprint: string; result: string }>();
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint)
      throw new DomainError(409, 'request_conflict', '相同请求标识不能用于不同内容。');
    return JSON.parse(row.result) as T;
  }
  remember(
    scope: string,
    requestId: string,
    fingerprint: string,
    result: unknown,
  ): D1PreparedStatement {
    return this.db
      .prepare('INSERT INTO idempotency(scope,request_id,fingerprint,result) VALUES(?,?,?,?)')
      .bind(scope, requestId, fingerprint, JSON.stringify(result));
  }
  async settlement(job: Job, success: boolean): Promise<D1PreparedStatement[]> {
    if (job.kind !== 'image' && job.kind !== 'video') return [];
    const ledger = await this.db
      .prepare('SELECT state FROM quota_ledger WHERE job_id=?')
      .bind(job.id)
      .first<{ state: string }>();
    if (ledger?.state !== 'reserved') return [];
    const kind = job.kind;
    return [
      this.db
        .prepare(
          `UPDATE quotas SET ${kind}_reserved=${kind}_reserved-1,${kind}_used=${kind}_used+? WHERE user_id=?`,
        )
        .bind(success ? 1 : 0, job.userId),
      this.db
        .prepare('UPDATE quota_ledger SET state=?,updated_at=? WHERE job_id=? AND state=?')
        .bind(success ? 'committed' : 'released', new Date().toISOString(), job.id, 'reserved'),
    ];
  }
  async batch(statements: D1PreparedStatement[]): Promise<void> {
    if (statements.length) await this.db.batch(statements);
  }
}
