import { describe, expect, it } from 'vitest';

import { diskConditions } from './checks';
import { type DiskSample, diskHoursToFull, downsample, forecast, parseDiskLine } from './forecast';

const HOUR = 3_600_000;
const now = Date.parse('2026-12-11T12:00:00Z');

/** One sample a minute over `hours`, used growing by `gbPerHour`. */
function samples(hours: number, startGb: number, gbPerHour: number, totalGb = 100): DiskSample[] {
  const out: DiskSample[] = [];
  for (let m = hours * 60; m >= 0; m--) {
    const ts = now - m * 60_000;
    out.push({ ts, usedGb: startGb + gbPerHour * (hours - m / 60), totalGb });
  }
  return out;
}

describe('forecast', () => {
  it('fits a straight line exactly', () => {
    const points = Array.from({ length: 11 }, (_, i) => ({ ts: now - (10 - i) * 1000, value: 10 + i }));
    const f = forecast({ points, now, lookbackMs: 10_000, intervalMs: 1000, limit: 30, minGrowth: 1 });
    expect(f?.slope).toBeCloseTo(1);
    expect(f?.current).toBe(20);
    expect(f?.secondsToLimit).toBeCloseTo(10);
  });

  it('needs at least half the lookback covered', () => {
    const points = [
      { ts: now - 2000, value: 1 },
      { ts: now, value: 2 },
    ];
    expect(forecast({ points, now, lookbackMs: 60_000, intervalMs: 1000, limit: 10, minGrowth: 0 })).toBeNull();
  });

  it('is Infinity when shrinking or growing less than the minimum', () => {
    const points = Array.from({ length: 60 }, (_, i) => ({ ts: now - (59 - i) * 1000, value: 50 - i * 0.001 }));
    expect(forecast({ points, now, lookbackMs: 60_000, intervalMs: 1000, limit: 100, minGrowth: 0.5 })?.secondsToLimit).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it('down-samples to at most 120 points, keeping the mean', () => {
    const points = Array.from({ length: 1440 }, (_, i) => ({ ts: i, value: i }));
    const d = downsample(points);
    expect(d.length).toBeLessThanOrEqual(120);
    expect(d[0]?.value).toBeCloseTo(5.5);
  });
});

describe('disk', () => {
  it('reads metrics.jsonl lines and skips broken ones', () => {
    expect(parseDiskLine('{"diskUsedGb":40.5,"diskTotalGb":80,"at":"2026-12-11T12:00:00Z"}')).toEqual({
      ts: now,
      usedGb: 40.5,
      totalGb: 80,
    });
    expect(parseDiskLine('{"diskUsedGb":1}')).toBeNull();
    expect(parseDiskLine('not json')).toBeNull();
  });

  it('forecasts hours to full at the pace of the last day', () => {
    // 50 GB used of 100, 1 GB an hour: full in 50 hours.
    expect(diskHoursToFull(samples(24, 26, 1), now)).toBeCloseTo(50, 0);
  });

  it('is not filling when flat', () => {
    expect(diskHoursToFull(samples(24, 40, 0), now)).toBe(Number.POSITIVE_INFINITY);
  });

  it('fires the forecast under 48 h and keeps it until over 72 h', () => {
    const fast = samples(24, 40, 1.5); // 76 used at the end, 24 left at 1.5 GB/h: 16 h
    expect(diskConditions(fast, now, { usage: false, forecast: false })?.forecastActive).toBe(true);
    const slow = samples(24, 10, 1); // 34 used, 66 left at 1 GB/h: 66 h
    expect(diskConditions(slow, now, { usage: false, forecast: false })?.forecastActive).toBe(false);
    expect(diskConditions(slow, now, { usage: false, forecast: true })?.forecastActive).toBe(true);
  });

  it('fires usage over 85 % and resolves under 80 %', () => {
    expect(diskConditions(samples(1, 86, 0), now, { usage: false, forecast: false })?.usageActive).toBe(true);
    expect(diskConditions(samples(1, 82, 0), now, { usage: false, forecast: false })?.usageActive).toBe(false);
    expect(diskConditions(samples(1, 82, 0), now, { usage: true, forecast: false })?.usageActive).toBe(true);
    expect(diskConditions(samples(1, 79, 0), now, { usage: true, forecast: false })?.usageActive).toBe(false);
  });

  it('says nothing from a stale sample', () => {
    expect(diskConditions(samples(1, 90, 0), now + HOUR, { usage: false, forecast: false })).toBeNull();
  });
});
