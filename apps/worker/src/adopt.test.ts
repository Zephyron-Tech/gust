import { describe, expect, it } from 'vitest';

import { exitCode, stackProblems } from './adopt';

const c = (name: string, state: string, status: string, health: string | null = null) => ({ name, state, status, health });

describe('exitCode', () => {
  it('reads the code from Docker status text', () => {
    expect(exitCode('Exited (0) 3 weeks ago')).toBe(0);
    expect(exitCode('Exited (137) 1 minute ago')).toBe(137);
    expect(exitCode('Up 2 hours')).toBeNull();
  });
});

describe('stackProblems', () => {
  it('has nothing to say about a healthy stack', () => {
    expect(stackProblems([c('api', 'running', 'Up 2 days', 'healthy'), c('db', 'running', 'Up 2 days')])).toEqual([]);
  });

  it('does not count one-shot jobs or containers stopped on purpose', () => {
    expect(
      stackProblems([
        c('migrate', 'exited', 'Exited (0) 3 weeks ago'),
        c('old', 'exited', 'Exited (137) 1 hour ago'),
        c('x', 'exited', 'Exited (143) 1 hour ago'),
      ]),
    ).toEqual([]);
  });

  it('reports restarting, dead, failed and unhealthy containers', () => {
    expect(
      stackProblems([
        c('a', 'restarting', 'Restarting (1) 5 seconds ago'),
        c('b', 'dead', 'Dead'),
        c('c', 'exited', 'Exited (1) 2 minutes ago'),
        c('d', 'running', 'Up 1 hour (unhealthy)', 'unhealthy'),
      ]),
    ).toEqual(['a keeps restarting', 'b is dead', 'c exited with code 1', 'd fails its health check']);
  });
});
