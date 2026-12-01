import { describe, expect, it } from 'vitest';

import { currentAcceleratorState } from '../../src/accelerators/current.js';
import { isObservationCurrent, observationMaxAgeMs } from '../../src/accelerators/freshness.js';
import type { AcceleratorRecord, GpuSnapshot } from '../../src/types.js';
import { makeSettings } from '../helpers/fixtures.js';

describe('accelerator observation freshness', () => {
  const settings = { pollIntervalSeconds: 180 };
  const collectedAt = 1000;

  it('expires observations only after twice the polling interval', () => {
    expect(observationMaxAgeMs(settings)).toBe(360000);
    expect(isObservationCurrent(collectedAt, settings, collectedAt)).toBe(true);
    expect(isObservationCurrent(collectedAt, settings, collectedAt + 360000)).toBe(true);
    expect(isObservationCurrent(collectedAt, settings, collectedAt + 360001)).toBe(false);
  });

  it('rejects observations from the future and follows polling interval changes', () => {
    expect(isObservationCurrent(collectedAt, settings, collectedAt - 1)).toBe(false);
    expect(isObservationCurrent(collectedAt, { pollIntervalSeconds: 10 }, collectedAt + 20001)).toBe(false);
  });

  it('reports zero idle cards only when a complete, current scan found no GPUs', () => {
    const snapshot: GpuSnapshot = { devices: [], source: 'nvidia-smi', collectedAt, durationMs: 1, partial: false };
    const gpu: AcceleratorRecord<GpuSnapshot> = {
      state: 'unsupported', refreshing: false, stale: false, idleStreak: 0, idleNotified: false, snapshot,
    };
    const history = { alias: 'alpha', cards: [], retentionDays: 7 };
    const count = (record: AcceleratorRecord<GpuSnapshot> | undefined, now = collectedAt) =>
      currentAcceleratorState(record, history, makeSettings(settings), now).idleCount;

    expect(count(gpu)).toBe(0);
    expect(count(gpu, collectedAt + observationMaxAgeMs(settings) + 1)).toBeNull();
    expect(count({ ...gpu, stale: true, state: 'timeout' })).toBeNull();
    expect(count({ ...gpu, snapshot: { ...snapshot, partial: true } })).toBeNull();
    expect(count({ ...gpu, snapshot: undefined })).toBeNull();
    expect(count(undefined)).toBeNull();
  });
});
