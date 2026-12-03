// イベント → DB の行への変換（純粋な関数）。repository_id は ingest_event が、リポジトリの登録と同じトランザクションで付ける。
import type { TorusEvent } from "./event.ts";

export interface EventRow {
  event_id: string;
  org_id: string;
  type: string;
  occurred_at: string;
  tool_version: string;
  branch: string | null;
  commit: string | null;
  total: number;
  blocking: number;
  waived: number;
  invalid_allows: number;
  delta_total: number | null;
  by_principle: Record<string, number>;
}
export interface AllowRow {
  principle: string;
  rule_id: string;
  file: string;
  line: number;
  reason: string | null;
}
export interface RepositoryRow {
  org_id: string;
  project_id: string;
  name: string;
  github_repo: string | null;
}

export function toRepositoryRow(e: TorusEvent, orgId: string): RepositoryRow {
  return { org_id: orgId, project_id: e.project.id, name: e.project.name, github_repo: e.project.repo };
}

export function toEventRow(e: TorusEvent, orgId: string): EventRow {
  const s = e.summary;
  return {
    event_id: e.event_id,
    org_id: orgId,
    type: e.type,
    occurred_at: e.occurred_at,
    tool_version: e.tool.version,
    branch: e.project.branch,
    commit: e.project.commit,
    total: s.total,
    blocking: s.blocking,
    waived: s.waived,
    invalid_allows: s.invalid_allows,
    delta_total: s.delta_total,
    by_principle: s.by_principle,
  };
}

export function toAllowRows(e: TorusEvent): AllowRow[] {
  return e.allows.map((a) => ({
    principle: a.principle,
    rule_id: a.rule_id,
    file: a.file,
    line: a.line,
    reason: a.reason,
  }));
}
