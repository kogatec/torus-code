// 違反の推移の集計（純粋な関数）。

export interface TrendEvent {
  occurred_at: string;
  total: number;
  blocking: number;
  invalid_allows: number;
  by_principle: Record<string, number>;
}
export interface TrendPoint {
  /** UTC の日付 YYYY-MM-DD */
  day: string;
  total: number;
  blocking: number;
  invalid_allows: number;
  /** 前の日の値との差。最初の日は null */
  delta_total: number | null;
}
export interface Trend {
  points: TrendPoint[];
  /** 最新の時点の、原則ごとの件数（多い順） */
  latest_by_principle: { principle: string; count: number }[];
}

/** 1日につき最後のイベントを、その日の値にする。日付の昇順 */
export function buildTrend(events: TrendEvent[]): Trend {
  const sorted = [...events].sort((x, y) => Date.parse(x.occurred_at) - Date.parse(y.occurred_at));
  const byDay = new Map<string, TrendEvent>();
  for (const e of sorted) byDay.set(new Date(e.occurred_at).toISOString().slice(0, 10), e);

  const points: TrendPoint[] = [];
  let previous: number | null = null;
  for (const [day, e] of byDay) {
    points.push({
      day,
      total: e.total,
      blocking: e.blocking,
      invalid_allows: e.invalid_allows,
      delta_total: previous === null ? null : e.total - previous,
    });
    previous = e.total;
  }

  const last = sorted.at(-1);
  const latest = Object.entries(last?.by_principle ?? {})
    .map(([principle, count]) => ({ principle, count }))
    .sort((x, y) => y.count - x.count || x.principle.localeCompare(y.principle));
  return { points, latest_by_principle: latest };
}
