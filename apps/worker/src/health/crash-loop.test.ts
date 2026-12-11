import { describe, expect, it } from 'vitest';

import { isCrashLooping, leftoverContainers, type MonitoredContainer, presentDeployments, servingDeployments } from '../reconcile';
import { CRASH_LOOP_WINDOW_MS, RestartTracker, restartsInWindow } from './crash-loop';

const MIN = 60_000;
const t0 = Date.parse('2026-12-11T12:00:00Z');

describe('restartsInWindow', () => {
  it('counts growth of the restart count within the window', () => {
    const s = [0, 1, 3, 6].map((count, i) => ({ ts: t0 + i * MIN, count }));
    expect(restartsInWindow(s, t0 + 3 * MIN)).toBe(6);
  });

  it('uses the last sample before the window as the baseline', () => {
    const s = [
      { ts: t0, count: 10 },
      { ts: t0 + 15 * MIN, count: 12 },
      { ts: t0 + 18 * MIN, count: 13 },
    ];
    expect(restartsInWindow(s, t0 + 20 * MIN)).toBe(3);
  });

  it('does not count restarts from before the worker saw the container', () => {
    expect(restartsInWindow([{ ts: t0, count: 40 }], t0)).toBe(0);
  });

  it('starts over when the count goes down (started by hand)', () => {
    const s = [
      { ts: t0, count: 7 },
      { ts: t0 + MIN, count: 0 },
      { ts: t0 + 2 * MIN, count: 2 },
    ];
    expect(restartsInWindow(s, t0 + 2 * MIN)).toBe(2);
  });
});

describe('RestartTracker', () => {
  it('marks five restarts in ten minutes as crash-looping, fewer not', () => {
    const t = new RestartTracker();
    for (let i = 0; i <= 5; i++) t.observe([{ id: 'a', restartCount: i }], t0 + i * 20_000);
    expect(t.isCrashLooping('a', t0 + 100_000)).toBe(true);
    const u = new RestartTracker();
    for (let i = 0; i <= 4; i++) u.observe([{ id: 'b', restartCount: i }], t0 + i * MIN);
    expect(u.isCrashLooping('b', t0 + 4 * MIN)).toBe(false);
  });

  it('forgets old restarts once the window passed', () => {
    const t = new RestartTracker();
    for (let i = 0; i <= 6; i++) t.observe([{ id: 'a', restartCount: i }], t0 + i * 10_000);
    const later = t0 + 60_000 + CRASH_LOOP_WINDOW_MS + MIN;
    t.observe([{ id: 'a', restartCount: 6 }], later);
    expect(t.restarts('a', later)).toBe(0);
    expect(t.watchedFor('a', later)).toBeGreaterThanOrEqual(CRASH_LOOP_WINDOW_MS);
  });

  it('drops containers that are no longer listed', () => {
    const t = new RestartTracker();
    t.observe([{ id: 'a', restartCount: 0 }], t0);
    t.observe([], t0 + MIN);
    expect(t.watchedFor('a', t0 + MIN)).toBe(0);
  });
});

const c = (over: Partial<MonitoredContainer>): MonitoredContainer => ({
  id: 'x',
  state: 'running',
  status: '',
  health: null,
  restartCount: 0,
  ...over,
});

describe('reconcile container views', () => {
  it('counts a restarting container as present, not as serving', () => {
    const list = [c({ deployment: 'd1', state: 'restarting' }), c({ deployment: 'd2', state: 'exited' })];
    expect(presentDeployments(list).has('d1')).toBe(true);
    expect(presentDeployments(list).has('d2')).toBe(false);
    expect(servingDeployments(list).has('d1')).toBe(false);
  });

  it('does not count an unhealthy container as serving', () => {
    expect(servingDeployments([c({ deployment: 'd1', health: 'unhealthy' })]).has('d1')).toBe(false);
  });

  it('removes only stopped or restarting containers of deployments that ended a while ago', () => {
    const now = t0 + 60 * MIN;
    const ended = new Map([
      ['old', new Date(t0)],
      ['fresh', new Date(now - MIN)],
    ]);
    const list = [
      c({ id: '1', deployment: 'old', state: 'restarting' }),
      c({ id: '2', deployment: 'old', state: 'running' }),
      c({ id: '3', deployment: 'fresh', state: 'exited' }),
      c({ id: '4', deployment: 'live', state: 'restarting' }),
    ];
    expect(leftoverContainers(list, ended, now).map((x) => x.id)).toEqual(['1']);
  });
});

describe('isCrashLooping', () => {
  it('counts a container Docker is restarting after many failures, even when slow', () => {
    expect(isCrashLooping([c({ state: 'restarting', restartCount: 17 })], 1)).toBe(true);
    expect(isCrashLooping([c({ state: 'restarting', restartCount: 2 })], 1)).toBe(false);
    expect(isCrashLooping([c({ state: 'running', restartCount: 17 })], 0)).toBe(false);
    expect(isCrashLooping([c({ state: 'running', restartCount: 17 })], 5)).toBe(true);
  });
});
