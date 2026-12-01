import { beforeEach, describe, expect, it } from 'vitest';

import { HISTORY_BUCKET_MS, IdleHistoryStore } from '../../src/accelerators/history.js';
import { getSettings } from '../../src/settings.js';
import type { HostSnapshot, NpuDevice, SshHost } from '../../src/types.js';
import { createMemento } from '../helpers/fixtures.js';
import { configurationValues, resetVscodeMock } from '../mocks/vscode.js';

const host: SshHost = {
  alias: 'alpha', hostname: '10.0.0.1', configPath: '/tmp/ssh', identityFiles: [], useAlias: true,
};
const start = Math.floor(Date.UTC(2026, 8, 23, 12) / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;

function device(id: string, utilizationPercent = 0): NpuDevice {
  return { id, health: 'OK', utilizationPercent, processCount: 0, processes: [] };
}
function snapshot(time: number, devices = [device('0'), device('1')], partial = false): HostSnapshot {
  return { source: 'npu-smi', devices, partial, collectedAt: time, durationMs: 1 };
}

beforeEach(() => resetVscodeMock());

describe('per-card idle history', () => {
  it('reads current card state without history bins while preserving full timeline access', () => {
    const settings = getSettings();
    const history = new IdleHistoryStore(createMemento());
    history.observe(host, snapshot(start), settings);
    const complete = history.getHistory(host.alias, settings, start, host);
    const current = history.getHistory(host.alias, settings, start, host, false);
    expect(complete.cards.every(card => card.bins.length > 0)).toBe(true);
    expect(current.cards).toEqual(complete.cards.map(card => ({ ...card, bins: [] })));
    expect(history.getHistory(host.alias, settings, start, host)).toEqual(complete);
  });

  it('persists continuous per-card idle time independently of notification scope', async () => {
    const settings = getSettings();
    const state = createMemento();
    const history = new IdleHistoryStore(state);
    history.observe(host, snapshot(start), settings);
    history.observe(host, snapshot(start + 60000, [device('0'), device('1', 50)]), settings);
    history.observe(host, snapshot(start + 120000, [device('0'), device('1')]), settings);
    await history.persist(settings, start + 120000);
    const restored = new IdleHistoryStore(state);
    const view = restored.getHistory(host.alias, settings, start + 120000, host);
    expect(view.cards.map(card => card.idleSince)).toEqual([start, start + 120000]);
    configurationValues.set('npuMonitor.idleScope', 'allCards');
    expect(restored.getHistory(host.alias, getSettings(), start + 120000, host).cards)
      .toEqual(view.cards);
  });

  it('breaks idle runs on gaps, failures, partial data and missing devices', () => {
    configurationValues.set('npuMonitor.pollIntervalSeconds', 60);
    const settings = getSettings();
    const history = new IdleHistoryStore(createMemento());
    history.observe(host, snapshot(start), settings);
    history.observe(host, snapshot(start + 3 * 60000), settings);
    expect(history.getHistory(host.alias, settings, start + 3 * 60000).cards[0]?.idleSince)
      .toBe(start + 3 * 60000);
    history.observe(host, undefined, settings, start + 4 * 60000);
    expect(history.getHistory(host.alias, settings, start + 4 * 60000).cards[0]?.idleSince).toBeNull();
    history.observe(host, snapshot(start + 5 * 60000, [device('0')], true), settings);
    expect(history.getHistory(host.alias, settings, start + 5 * 60000).cards.every(card => card.state === 'unknown')).toBe(true);
    history.observe(host, snapshot(start + 6 * 60000, [device('0')]), settings);
    const cards = history.getHistory(host.alias, settings, start + 6 * 60000).cards;
    expect(cards[0]?.idleSince).toBe(start + 6 * 60000);
    expect(cards[1]?.state).toBe('unknown');
    expect(history.getHistory(host.alias, settings, start + 9 * 60000).cards
      .every(card => card.state === 'unknown' && card.idleSince === null)).toBe(true);
  });

  it('records process-backed faults as busy, including partial scans, without extending idle', () => {
    const settings = getSettings();
    settings.pollIntervalSeconds = 900;
    const history = new IdleHistoryStore(createMemento());
    const faulty = { ...device('0'), health: 'ERROR' as const, processCount: 1,
      processes: [{ pid: '42' }] };
    history.observe(host, snapshot(start, [device('0')]), settings);

    const faultTime = start + HISTORY_BUCKET_MS;
    history.observe(host, snapshot(faultTime, [{ ...faulty, processes: [] }]), settings);
    expect(history.getHistory(host.alias, settings, faultTime).cards[0]).toMatchObject({
      state: 'busy', idleSince: null, bins: [[start, 'idle'], [faultTime, 'busy']],
    });

    const partialTime = faultTime + HISTORY_BUCKET_MS;
    history.observe(host, snapshot(partialTime, [
      { ...faulty, utilizationPercent: undefined },
    ], true), settings);
    expect(history.getHistory(host.alias, settings, partialTime).cards[0]?.state).toBe('busy');

    const unknownTime = partialTime + HISTORY_BUCKET_MS;
    history.observe(host, snapshot(unknownTime, [
      { ...faulty, processCount: 0, processes: [] },
    ], true), settings);
    expect(history.getHistory(host.alias, settings, unknownTime).cards[0]?.state).toBe('unknown');
    history.observe(host, snapshot(unknownTime + 60000, [
      { ...faulty, processCount: 0 },
    ], true), settings);
    const card = history.getHistory(host.alias, settings, unknownTime + 60000).cards[0];
    expect(card?.state).toBe('busy');
    expect(card?.idleSince).toBeNull();
    expect(card?.bins).toContainEqual([unknownTime, 'busy']);
  });

  it('records failed scans until a complete inventory confirms removal, then resumes when the card returns', async () => {
    const settings = getSettings();
    const state = createMemento();
    const history = new IdleHistoryStore(state);
    history.observe(host, snapshot(start), settings);
    await history.persist(settings, start);
    // Prior v1 records have no missing-card marker.
    expect(state.get<{ hosts: Record<string, { cards: Record<string, unknown> }> }>('npuMonitor.idleHistory.v1')
      ?.hosts.alpha?.cards['1']).not.toHaveProperty('missing');
    const restored = new IdleHistoryStore(state);
    const time = (n: number) => start + n * HISTORY_BUCKET_MS;
    restored.observe(host, undefined, settings, time(1));
    restored.observe(host, snapshot(time(2), [device('0')], true), settings);
    restored.observe(host, snapshot(time(3), [device('0')]), settings);
    await restored.persist(settings, time(3));
    const next = new IdleHistoryStore(state);
    next.observe(host, snapshot(time(4), [device('0')]), settings);
    const missing = next.getHistory(host.alias, settings, time(4)).cards[1];
    expect(missing).toMatchObject({ state: 'unknown', idleSince: null, observedAt: time(3) });
    expect(missing?.bins.slice(-3)).toEqual([1, 2, 3].map(n => [time(n), 'unknown']));
    next.observe(host, snapshot(time(5)), settings);
    expect(next.getHistory(host.alias, settings, time(5)).cards[1]).toMatchObject({ state: 'idle', idleSince: time(5) });
    next.observe(host, undefined, settings, time(6));
    expect(next.getHistory(host.alias, settings, time(6)).cards[1]?.observedAt).toBe(time(6));
  });

  it('expires retired cards and unscanned hosts when the last bucket ends, before and after persistence', async () => {
    const settings = { ...getSettings(), idleHistoryRetentionDays: 1 };
    const state = createMemento();
    const history = new IdleHistoryStore(state);
    const last = start + HISTORY_BUCKET_MS;
    const expired = last + 86400000 + HISTORY_BUCKET_MS;
    history.observe(host, snapshot(start), settings);
    history.observe(host, snapshot(last, [device('0')]), settings);
    history.observe({ ...host, alias: 'retired' }, snapshot(last), settings);
    history.observe(host, snapshot(expired - 1, [device('0')]), settings);
    expect(history.getHistory(host.alias, settings, expired - 1).cards[1]?.bins).toEqual([[last, 'unknown']]);
    for (const bins of [false, true]) {
      expect(history.getHistory(host.alias, settings, expired, host, bins).cards.map(card => card.id)).toEqual(['0']);
      expect(history.getHistory('retired', settings, expired, undefined, bins).cards).toEqual([]);
    }
    await history.persist(settings, expired);
    const stored = state.get<{ hosts: Record<string, { cards: Record<string, unknown> }> }>('npuMonitor.idleHistory.v1')!;
    expect(Object.keys(stored.hosts)).toEqual([host.alias]);
    expect(Object.keys(stored.hosts[host.alias]!.cards)).toEqual(['0']);
  });

  it('prunes retained bins, rejects reused aliases, and resets history when idle rules change', async () => {
    const settings = getSettings();
    settings.idleHistoryRetentionDays = 1;
    const state = createMemento();
    const history = new IdleHistoryStore(state);
    history.observe(host, snapshot(start - 2 * 86400000), settings);
    history.observe(host, snapshot(start), settings);
    await history.persist(settings, start);
    expect(new IdleHistoryStore(state).getHistory(host.alias, settings, start, host).cards[0]?.bins)
      .toEqual([[start, 'idle']]);
    const changedHost = { ...host, hostname: '10.0.0.2' };
    expect(history.getHistory(host.alias, settings, start, changedHost).cards).toEqual([]);
    expect(history.getHistory(host.alias, { ...settings, idleUtilizationThresholdPercent: 2 }, start).cards).toEqual([]);
    history.observe(changedHost, snapshot(start + 60000), settings);
    expect(history.getHistory(host.alias, settings, start + 60000, changedHost).cards[0]?.idleSince)
      .toBe(start + 60000);
  });
});
