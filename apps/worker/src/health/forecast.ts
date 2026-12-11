// When the disk fills up at the pace of the last day: a least-squares line over
// the host's samples (metrics.jsonl, one a minute). Same method as Kotva's
// forecast rules: points down-sampled to at most 120, at least half the
// lookback covered, and a minimum growth so a flat disk with noise is not "filling".

export type Point = { ts: number; value: number };

export const MAX_POINTS = 120;
export const MIN_COVERAGE = 0.5;

/** Averages consecutive groups so at most `max` points remain. */
export function downsample(points: readonly Point[], max = MAX_POINTS): Point[] {
  if (points.length <= max) return [...points];
  const size = Math.ceil(points.length / max);
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += size) {
    const group = points.slice(i, i + size);
    out.push({
      ts: group.reduce((a, p) => a + p.ts, 0) / group.length,
      value: group.reduce((a, p) => a + p.value, 0) / group.length,
    });
  }
  return out;
}

export type ForecastInput = {
  /** Oldest first, any spacing. */
  points: readonly Point[];
  now: number;
  lookbackMs: number;
  /** Spacing of the samples, for the coverage check. */
  intervalMs: number;
  /** The value at which it is full (disk size). */
  limit: number;
  /** Growth over the lookback below which it does not count as growing. */
  minGrowth: number;
};

export type Forecast = {
  /** Units per second. */
  slope: number;
  current: number;
  /** Seconds until the line reaches the limit; Infinity when it does not grow. */
  secondsToLimit: number;
};

/** The forecast, or null when there is too little data (fewer than 2 points or under half the lookback). */
export function forecast(input: ForecastInput): Forecast | null {
  const from = input.now - input.lookbackMs;
  const inRange = input.points.filter((p) => p.ts > from && p.ts <= input.now);
  if (inRange.length < 2) return null;
  if ((inRange.length * input.intervalMs) / input.lookbackMs < MIN_COVERAGE) return null;
  const pts = downsample(inRange);
  const n = pts.length;
  const t0 = (pts[0] as Point).ts;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const p of pts) {
    const x = (p.ts - t0) / 1000;
    sx += x;
    sy += p.value;
    sxx += x * x;
    sxy += x * p.value;
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return null;
  const slope = (n * sxy - sx * sy) / denom;
  const current = (inRange[inRange.length - 1] as Point).value;
  const grows = slope > 0 && slope * (input.lookbackMs / 1000) >= input.minGrowth;
  return {
    slope,
    current,
    secondsToLimit: grows ? Math.max(0, input.limit - current) / slope : Number.POSITIVE_INFINITY,
  };
}

export type DiskSample = { ts: number; usedGb: number; totalGb: number };

/** One line of metrics.jsonl as the host writes it (infra/prod/gust sample_metrics), or null. */
export function parseDiskLine(line: string): DiskSample | null {
  try {
    const v = JSON.parse(line) as { at?: unknown; diskUsedGb?: unknown; diskTotalGb?: unknown };
    const ts = typeof v.at === 'string' ? Date.parse(v.at) : Number.NaN;
    if (!Number.isFinite(ts) || typeof v.diskUsedGb !== 'number' || typeof v.diskTotalGb !== 'number' || v.diskTotalGb <= 0) return null;
    return { ts, usedGb: v.diskUsedGb, totalGb: v.diskTotalGb };
  } catch {
    return null;
  }
}

export const DISK_LOOKBACK_MS = 24 * 60 * 60_000;
export const DISK_MIN_GROWTH_GB = 0.5;

/** Hours until the disk is full at the pace of the last 24 hours: Infinity when not filling, null without enough data. */
export function diskHoursToFull(samples: readonly DiskSample[], now: number): number | null {
  const last = samples[samples.length - 1];
  if (!last) return null;
  const f = forecast({
    points: samples.map((s) => ({ ts: s.ts, value: s.usedGb })),
    now,
    lookbackMs: DISK_LOOKBACK_MS,
    intervalMs: 60_000,
    limit: last.totalGb,
    minGrowth: DISK_MIN_GROWTH_GB,
  });
  return f ? f.secondsToLimit / 3600 : null;
}
