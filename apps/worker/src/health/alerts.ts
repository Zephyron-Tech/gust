// Discord alerts that say a thing once: when it starts, and once more when it is
// over. Each alert has a key (engine.down, disk.usage, down:demo/api …). A
// condition must hold for `forMs` before it fires, so one slow answer is not an
// alert. The state is kept in memory and in alert_states, so a worker restart
// neither repeats a firing alert nor forgets to send its recovery. When
// Postgres is down the memory copy carries on and the row is written later.

export type StoredAlert = {
  key: string;
  firing: boolean;
  since: Date;
  notifiedAt: Date | null;
  message: string;
  detail: Record<string, unknown> | null;
};

export interface AlertStore {
  load(): Promise<StoredAlert[]>;
  save(alert: StoredAlert): Promise<void>;
}

export type Condition = {
  active: boolean;
  /** How long `active` must hold before the alert fires. */
  forMs?: number;
  /** How long it must be over before the recovery is sent, so a flapping subject sends no pairs. */
  resolveForMs?: number;
  /** The message when it fires. */
  fire: string;
  /** The message when it is over. */
  resolve: string;
  detail?: Record<string, unknown>;
};

export type Transition = 'fired' | 'resolved' | null;

export class Alerter {
  private readonly states = new Map<string, StoredAlert>();
  private readonly pendingSince = new Map<string, number>();
  private readonly unsaved = new Set<string>();

  constructor(
    private readonly store: AlertStore,
    private readonly send: (text: string) => Promise<boolean>,
    private readonly log: (line: string) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  /** Loads the alerts that were firing before a restart. Returns false when the store could not be read. */
  async init(): Promise<boolean> {
    try {
      for (const a of await this.store.load()) if (!this.states.has(a.key)) this.states.set(a.key, a);
      return true;
    } catch (e) {
      this.log(`alerts: could not load state: ${(e as Error).message}`);
      return false;
    }
  }

  get(key: string): StoredAlert | undefined {
    return this.states.get(key);
  }

  isFiring(key: string): boolean {
    return this.states.get(key)?.firing ?? false;
  }

  firingKeys(prefix = ''): string[] {
    return [...this.states.values()].filter((a) => a.firing && a.key.startsWith(prefix)).map((a) => a.key);
  }

  async update(key: string, c: Condition): Promise<Transition> {
    const now = this.now();
    const state = this.states.get(key);
    if (c.active) {
      if (state?.firing) {
        this.pendingSince.delete(key);
        // The first send failed (Discord down): try again until it goes through.
        if (!state.notifiedAt && (await this.send(state.message))) {
          state.notifiedAt = new Date(now);
          await this.persist(state);
        }
        return null;
      }
      const since = this.pendingSince.get(key) ?? now;
      this.pendingSince.set(key, since);
      if (now - since < (c.forMs ?? 0)) return null;
      this.pendingSince.delete(key);
      const next: StoredAlert = {
        key,
        firing: true,
        since: new Date(since),
        notifiedAt: null,
        message: c.fire,
        detail: c.detail ?? null,
      };
      this.states.set(key, next);
      if (await this.send(c.fire)) next.notifiedAt = new Date(now);
      await this.persist(next);
      return 'fired';
    }
    if (!state?.firing) {
      this.pendingSince.delete(key);
      return null;
    }
    // While firing, pendingSince is when it stopped: it must stay stopped for resolveForMs.
    const clearSince = this.pendingSince.get(key) ?? now;
    this.pendingSince.set(key, clearSince);
    if (now - clearSince < (c.resolveForMs ?? 0)) return null;
    this.pendingSince.delete(key);
    return this.close(state, c.resolve);
  }

  /** Ends a firing alert whose subject is gone (a service stopped or deleted). */
  async resolve(key: string, text: string): Promise<Transition> {
    this.pendingSince.delete(key);
    const state = this.states.get(key);
    return state?.firing ? this.close(state, text) : null;
  }

  /** Ends firing alerts under `prefix` whose key is not in `present`. */
  async resolveMissing(prefix: string, present: ReadonlySet<string>, text: (key: string) => string): Promise<void> {
    for (const key of this.firingKeys(prefix)) if (!present.has(key)) await this.resolve(key, text(key));
    for (const key of this.pendingSince.keys()) if (key.startsWith(prefix) && !present.has(key)) this.pendingSince.delete(key);
  }

  private async close(state: StoredAlert, text: string): Promise<Transition> {
    const wasSent = state.notifiedAt !== null;
    state.firing = false;
    state.since = new Date(this.now());
    state.message = text;
    // No recovery for an alert nobody heard about.
    if (wasSent) await this.send(text);
    await this.persist(state);
    return 'resolved';
  }

  private async persist(state: StoredAlert): Promise<void> {
    this.unsaved.add(state.key);
    for (const key of [...this.unsaved]) {
      const s = this.states.get(key);
      if (!s) continue;
      try {
        await this.store.save(s);
        this.unsaved.delete(key);
      } catch (e) {
        this.log(`alerts: could not save ${key}: ${(e as Error).message}`);
        return;
      }
    }
  }

  /** Writes rows that could not be saved earlier (Postgres was down). */
  async flush(): Promise<void> {
    const first = [...this.unsaved][0];
    const s = first ? this.states.get(first) : undefined;
    if (s) await this.persist(s);
  }
}

/** For tests and as a fallback: keeps alerts in memory only. */
export class MemoryStore implements AlertStore {
  readonly rows = new Map<string, StoredAlert>();
  async load() {
    return [...this.rows.values()].map((r) => ({ ...r }));
  }
  async save(a: StoredAlert) {
    this.rows.set(a.key, { ...a });
  }
}
