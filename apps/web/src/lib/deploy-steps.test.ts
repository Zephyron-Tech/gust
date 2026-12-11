import { describe, expect, it } from 'vitest';

import { failedStep } from './deploy-steps';

const at = (...phases: string[]) => phases.map((phase) => ({ ts: '12:00:00', phase, line: '' }));

describe('failedStep', () => {
  it('marks the step the log reached last', () => {
    expect(failedStep(at('queue', 'fail'))).toBe(0);
    expect(failedStep(at('queue', 'pull', 'fail'))).toBe(1);
    expect(failedStep(at('queue', 'pull', 'start', 'fail'))).toBe(2);
    expect(failedStep(at('queue', 'pull', 'start', 'health', 'health', 'fail'))).toBe(3);
    expect(failedStep(at('queue', 'pull', 'start', 'health', 'route', 'fail'))).toBe(4);
  });

  it('does not count the preview host line as the switch-over', () => {
    expect(failedStep(at('route', 'queue', 'fail'))).toBe(0);
    expect(failedStep(at('route', 'fail'))).toBe(0);
  });

  it('is the first step when nothing was logged', () => {
    expect(failedStep([])).toBe(0);
  });
});
