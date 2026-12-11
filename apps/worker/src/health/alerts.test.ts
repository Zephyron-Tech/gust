import { describe, expect, it } from 'vitest';

import { Alerter, MemoryStore } from './alerts';

function setup(store = new MemoryStore()) {
  let now = Date.parse('2026-12-11T12:00:00Z');
  const sent: string[] = [];
  let up = true;
  const alerter = new Alerter(
    store,
    async (text) => {
      if (!up) return false;
      sent.push(text);
      return true;
    },
    () => {},
    () => now,
  );
  return {
    alerter,
    sent,
    store,
    tick: (ms: number) => {
      now += ms;
    },
    discord: (ok: boolean) => {
      up = ok;
    },
  };
}

const cond = (active: boolean, forMs = 0) => ({ active, forMs, fire: 'down', resolve: 'up' });

describe('Alerter', () => {
  it('sends once while firing and once on recovery', async () => {
    const { alerter, sent } = setup();
    expect(await alerter.update('k', cond(true))).toBe('fired');
    expect(await alerter.update('k', cond(true))).toBeNull();
    expect(await alerter.update('k', cond(true))).toBeNull();
    expect(await alerter.update('k', cond(false))).toBe('resolved');
    expect(await alerter.update('k', cond(false))).toBeNull();
    expect(sent).toEqual(['down', 'up']);
  });

  it('waits forMs before firing, and a blip resets the wait', async () => {
    const { alerter, sent, tick } = setup();
    await alerter.update('k', cond(true, 120_000));
    tick(60_000);
    await alerter.update('k', cond(false, 120_000));
    tick(60_000);
    await alerter.update('k', cond(true, 120_000));
    tick(60_000);
    expect(await alerter.update('k', cond(true, 120_000))).toBeNull();
    tick(60_000);
    expect(await alerter.update('k', cond(true, 120_000))).toBe('fired');
    expect(sent).toEqual(['down']);
  });

  it('does not repeat a firing alert after a restart, and still sends its recovery', async () => {
    const first = setup();
    await first.alerter.update('k', cond(true));
    const second = setup(first.store);
    await second.alerter.init();
    expect(await second.alerter.update('k', cond(true))).toBeNull();
    expect(await second.alerter.update('k', cond(false))).toBe('resolved');
    expect(second.sent).toEqual(['up']);
  });

  it('retries a fire message Discord did not take, and sends no recovery for one never sent', async () => {
    const { alerter, sent, discord } = setup();
    discord(false);
    await alerter.update('k', cond(true));
    await alerter.update('k2', cond(true));
    discord(true);
    await alerter.update('k', cond(true));
    expect(sent).toEqual(['down']);
    await alerter.update('k2', cond(false));
    expect(sent).toEqual(['down']);
  });

  it('closes alerts of subjects that are gone', async () => {
    const { alerter, sent } = setup();
    await alerter.update('down:a', cond(true));
    await alerter.update('down:b', cond(true));
    await alerter.resolveMissing('down:', new Set(['down:a']), (k) => `gone ${k}`);
    expect(alerter.firingKeys('down:')).toEqual(['down:a']);
    expect(sent).toEqual(['down', 'down', 'gone down:b']);
  });

  it('keeps working when the store fails, and saves later', async () => {
    const store = new MemoryStore();
    let broken = true;
    const save = store.save.bind(store);
    store.save = async (a) => {
      if (broken) throw new Error('postgres down');
      await save(a);
    };
    const { alerter, sent } = setup(store);
    await alerter.update('k', cond(true));
    expect(store.rows.size).toBe(0);
    broken = false;
    await alerter.flush();
    expect(store.rows.get('k')?.firing).toBe(true);
    expect(sent).toEqual(['down']);
  });

  it('waits resolveForMs before the recovery, and a relapse keeps it firing', async () => {
    const { alerter, sent, tick } = setup();
    const c = (active: boolean) => ({ active, resolveForMs: 120_000, fire: 'down', resolve: 'up' });
    await alerter.update('k', c(true));
    tick(10_000);
    expect(await alerter.update('k', c(false))).toBeNull();
    tick(10_000);
    await alerter.update('k', c(true));
    tick(10_000);
    await alerter.update('k', c(false));
    tick(119_000);
    expect(await alerter.update('k', c(false))).toBeNull();
    tick(1_000);
    expect(await alerter.update('k', c(false))).toBe('resolved');
    expect(sent).toEqual(['down', 'up']);
  });
});
