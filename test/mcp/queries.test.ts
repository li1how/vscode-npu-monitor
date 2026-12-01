import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { evaluateGpuSnapshot } from '../../src/gpu/idle.js';
import { getHistory } from '../../src/mcp/history.js';
import { inspectHost, overview, queryHosts, refreshHosts } from '../../src/mcp/queries.js';
import { byteSize, RESULT_BYTES, SnapshotPages, type QueryResult } from '../../src/mcp/results.js';
import { HISTORY_BUCKET_MS } from '../../src/accelerators/history.js';
import { getSettings } from '../../src/settings.js';
import type { GpuDevice, GpuSnapshot, HostRecord } from '../../src/types.js';
import { configurationValues, resetVscodeMock } from '../mocks/vscode.js';
import { fixture, record } from './fixtures.js';

const now = Math.floor(Date.UTC(2026, 10, 9, 12) / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
const paging = { limit: 10 };
const query = { ...paging, sort: 'name' as const };
const inspect = { ...paging, host: 'node-1', section: 'summary' as const };
let pages: SnapshotPages;

beforeEach(() => {
  resetVscodeMock(); vi.useFakeTimers(); vi.setSystemTime(now);
  pages = new SnapshotPages();
});
afterEach(() => vi.useRealTimers());

function data<Data extends Record<string, unknown>, Key extends keyof Data>(result: QueryResult<Data>, field: Key): Data[Key] {
  return result.data[field];
}

function gpuScan(devices: GpuDevice[]): NonNullable<HostRecord['gpu']> {
  const snapshot: GpuSnapshot = { source: 'nvidia-smi', devices, collectedAt: now, partial: false, durationMs: 1 };
  return { state: evaluateGpuSnapshot(snapshot, getSettings()), snapshot,
    refreshing: false, stale: false, idleStreak: 0, idleNotified: false };
}

describe('resource discovery', () => {
  it('queries both device types by default and optionally filters by type', async () => {
    const mixed = record();
    const gpuId = 'GPU-00000000-0000-0000-0000-000000000001';
    mixed.gpu = gpuScan([
      { id: gpuId, model: 'NVIDIA H20', index: 0, health: 'OK', migEnabled: false, utilizationPercent: 0,
        processCount: 0, processes: [] },
      { id: 'GPU-b', model: 'NVIDIA H20', index: 1, health: 'UNKNOWN', migEnabled: false, utilizationPercent: 0, processes: [] },
    ]);
    const { service } = fixture([mixed, record('node-2')]);
    const settings = { ...getSettings(), devContainersEnabled: false };
    const gpu = { deviceType: 'gpu' as const };
    const overviewResult = overview(service, settings, pages, paging);
    expect(overviewResult.data).toMatchObject({ npu: { deviceCount: 32 }, gpu: { deviceCount: 2, idleDevices: 1 },
      models: [{ deviceType: 'npu' }, { deviceType: 'gpu', model: 'NVIDIA H20', devices: 2 }] });
    expect(data(queryHosts(service, settings, pages, { ...query, model: 'NVIDIA H20', minIdleCards: 1 }), 'hosts')
      .map(item => item.host)).toEqual(['node-1']);
    expect(data(queryHosts(service, settings, pages, { ...query, model: 'NVIDIA H20', minIdleCards: 2 }), 'hosts'))
      .toEqual([]);
    expect(data(queryHosts(service, settings, pages, { ...query, ...gpu, minIdleCards: 1 }), 'hosts').map(item => item.host))
      .toEqual(['node-1']);
    expect(data(inspectHost(service, settings, pages, { ...inspect, ...gpu, section: 'devices' }), 'devices')
      .map(item => item.processCount)).toEqual([0, null]);
    expect(inspectHost(service, settings, pages, { ...inspect, section: 'devices' }).page?.total).toBe(18);
    expect(inspectHost(service, settings, pages, { ...inspect, ...gpu, section: 'processes' }).data)
      .toMatchObject({ processes: [], processCoverageComplete: false });
    expect(getHistory(service, settings, pages, { ...paging, host: 'node-1', cards: [gpuId], mode: 'summary' }).data.cards)
      .toMatchObject([{ cardId: gpuId, deviceType: 'gpu', current: { state: 'idle' } }]);
    expect(service.refreshAliases).not.toHaveBeenCalled();
    const refreshed = await refreshHosts(service, settings, pages, { ...paging, hosts: ['node-1'], scope: 'all' });
    expect(refreshed.data).toMatchObject({ hosts: [{ host: 'node-1', npu: { success: true }, gpu: { success: true } }] });
    expect(refreshed.data.hosts[0]).not.toHaveProperty('containers');
    expect(service.refreshAliases).toHaveBeenCalledExactlyOnceWith(['node-1'], 'all');
  });

  it('groups missing model metadata and normalizes cached names without changing cached observations', () => {
    const { service, records } = fixture([record(), record('node-2'), record('node-3')]);
    records[0]!.snapshot!.devices.forEach((device, index) => {
      device.model = index === 0 ? '' : index === 1 ? '   ' : index === 2 ? undefined : ' Ascend910 ';
    });
    records[1]!.snapshot!.devices.forEach(device => { device.model = undefined; });
    records[2]!.snapshot!.devices.forEach(device => { device.model = ''; });
    const settings = getSettings();
    expect(data(overview(service, settings, pages, paging), 'models')).toEqual([
      { deviceType: 'npu', model: null, hosts: 3, devices: 35 },
      { deviceType: 'npu', model: 'Ascend910', hosts: 1, devices: 13 },
    ]);
    const hosts = data(queryHosts(service, settings, pages, query), 'hosts');
    expect(hosts.map(host => host.models)).toEqual([['Ascend910'], [], []]);
    expect(data(queryHosts(service, settings, pages, { ...query, model: ' ascend910 ' }), 'hosts')
      .map(host => host.host)).toEqual(['node-1']);
    const devices = data(inspectHost(service, settings, pages, { ...inspect, section: 'devices' }), 'devices');
    expect(devices.slice(0, 3).map(device => device.model)).toEqual([null, null, null]);
    expect(devices[3]!.model).toBe('Ascend910');
    expect(records[0]!.snapshot!.devices[1]!.model).toBe('   ');
    expect(service.refreshAliases).not.toHaveBeenCalled();
  });

  it('intersects resource and preference conditions, searches notes and visible container metadata', () => {
    const { service, records, preference } = fixture([record('node-10'), record('node-2')]);
    preference.set('node-2', { favorite: true, note: 'Accuracy Test' });
    records[1]!.subscribed = true;
    const settings = getSettings();
    expect(data(queryHosts(service, settings, pages, { ...query, query: 'accuracy TEST', favorite: true, subscribed: true,
      model: 'ascend910', minIdleCards: 1, minIdleSeconds: 0 }), 'hosts').map(item => item.host)).toEqual(['node-2']);
    expect(new Set(service.getIdleHistory.mock.calls.map(([alias]) => alias))).toEqual(new Set(['node-2']));
    expect(data(queryHosts(service, settings, pages, { ...query, minIdleCards: 2 }), 'hosts')).toEqual([]);
    expect(data(queryHosts(service, settings, pages, { ...query, query: '10.0.0.1' }), 'hosts')).toHaveLength(2);
    for (const keyword of ['projectone', 'image:test', '/WORK/benchmark', 'docker-one']) {
      const result = queryHosts(service, settings, pages, { ...query, query: keyword });
      expect(data(result, 'hosts')).toHaveLength(2);
      expect(data(result, 'hosts')[0]!.containerMatch!.id).toHaveLength(64);
      expect(data(result, 'hosts')[0]!.matchedBy).toEqual(['container']);
    }
    expect(data(queryHosts(service, settings, pages, { ...query, query: 'private:service' }), 'hosts')).toEqual([]);
    configurationValues.set('npuMonitor.containers.filterMode', 'all');
    expect(data(queryHosts(service, getSettings(), pages, { ...query, query: 'private:service' }), 'hosts')).toHaveLength(2);
    configurationValues.set('npuMonitor.containers.filterMode', 'workspacePaths');
    configurationValues.set('npuMonitor.containers.workspacePaths', ['/other']);
    expect(data(queryHosts(service, getSettings(), pages, { ...query, query: 'projectone' }), 'hosts')).toEqual([]);
    expect(service.getIdleHistory.mock.calls.every(call => call[2] === false)).toBe(true);
    expect(service.refreshAliases).not.toHaveBeenCalled();
  });

  it('finds hosts refreshing the requested device type before the scan finishes', () => {
    const npuHost = record('node-1');
    npuHost.refreshing = true;
    const gpuHost = record('node-2');
    gpuHost.gpu = { state: 'unknown', refreshing: true, stale: false, idleStreak: 0, idleNotified: false };
    const { service } = fixture([npuHost, gpuHost, record('node-3')]);
    const refreshingHosts = (deviceType?: 'npu' | 'gpu') =>
      queryHosts(service, getSettings(), pages, { ...query, deviceType, state: 'refreshing' }).data.hosts.map(row => row.host);
    expect(refreshingHosts()).toEqual(['node-1', 'node-2']);
    expect(refreshingHosts('npu')).toEqual(['node-1']);
    expect(refreshingHosts('gpu')).toEqual(['node-2']);
  });

  it('uses current any-card state while refreshing, excludes expired and incomplete evidence', () => {
    configurationValues.set('npuMonitor.idleScope', 'allCards');
    const { service, records, history } = fixture();
    const item = records[0]!;
    item.refreshing = true;
    item.state = 'busy';
    expect(data(queryHosts(service, getSettings(), pages, { ...query, minIdleCards: 1 }), 'hosts')[0]!.npu.idleDevices).toBe(1);
    for (const change of [
      () => { item.stale = true; },
      () => { item.snapshot!.partial = true; },
      () => { item.snapshot!.collectedAt = now - 1; },
      () => { item.host.hostname = 'changed'; },
      () => { configurationValues.set('npuMonitor.idleUtilizationThresholdPercent', 10); },
    ]) {
      change();
      expect(data(queryHosts(service, getSettings(), pages, { ...query, minIdleCards: 1 }), 'hosts')).toEqual([]);
      item.stale = false; item.snapshot!.partial = false; item.snapshot!.collectedAt = now; item.host.hostname = '10.0.0.1';
      configurationValues.delete('npuMonitor.idleUtilizationThresholdPercent');
    }
    history.observe(item.host, undefined, getSettings(), now);
    expect(data(inspectHost(service, getSettings(), pages, inspect), 'summary').npu.idleDevices).toBeNull();
    vi.advanceTimersByTime(360001);
    expect(data(queryHosts(service, getSettings(), pages, query), 'hosts')[0]!.freshness.npu.outdated).toBe(true);
  });

  it('provides aggregate coverage and separates NPU validity from container observations', () => {
    const { service, records } = fixture([record(), record('node-2')]);
    records[1]!.stale = true; records[1]!.state = 'timeout';
    records[1]!.devContainers!.stale = true;
    const result = overview(service, getSettings(), pages, paging);
    expect(result.data).toMatchObject({ totalHosts: 2, npu: { observedHosts: 2, freshHosts: 1, idleHosts: 1,
      idleDevices: 1, unknownHosts: 1, errorHosts: 1 }, containers: { count: 2, observedHosts: 2, staleHosts: 1 } });
    expect(result.data).not.toHaveProperty('hosts');
    const summary = data(inspectHost(service, getSettings(), pages, inspect), 'summary');
    expect(summary.freshness.npu.validUntil).toBe(now + 360000);
    expect(summary.freshness.containers).toMatchObject({ collectedAt: now, validUntil: null, outdated: null });
    expect(JSON.stringify(result)).not.toContain('/secret');
  });

  it('counts an empty GPU scan as observed and fresh until it expires', () => {
    const withoutCards = record();
    withoutCards.gpu = gpuScan([]);
    const withoutCollector = record('node-2');
    withoutCollector.gpu = { ...withoutCards.gpu, snapshot: undefined };
    const { service } = fixture([withoutCards, withoutCollector]);
    const totals = () => overview(service, getSettings(), pages, paging).data.gpu;
    expect(totals()).toMatchObject({ deviceCount: 0, observedHosts: 1, freshHosts: 1, idleHosts: 0,
      confirmedBusyHosts: 0, unknownHosts: 1, errorHosts: 0 });
    const hostSummary = (host: string) => inspectHost(service, getSettings(), pages, { ...inspect, host }).data.summary.gpu;
    expect(hostSummary(withoutCards.host.alias)).toMatchObject({ deviceCount: 0, idleDevices: 0 });
    expect(hostSummary(withoutCollector.host.alias)).toMatchObject({ deviceCount: null, idleDevices: null });
    vi.advanceTimersByTime(360001);
    expect(totals()).toMatchObject({ observedHosts: 1, freshHosts: 0, confirmedBusyHosts: 0, unknownHosts: 2, errorHosts: 0 });
  });

  it('ranks idle counts and duration with natural name ties, keeping unknown last', () => {
    const item = record('node-3', now - 60000);
    const { service, history } = fixture([record('node-10'), record('node-2'), item]);
    item.snapshot!.collectedAt = now;
    history.observe(item.host, item.snapshot, getSettings());
    expect(data(queryHosts(service, getSettings(), pages, { ...query, sort: 'idleDuration' }), 'hosts')
      .map(row => row.host)).toEqual(['node-3', 'node-2', 'node-10']);
    item.snapshot!.devices[1]!.utilizationPercent = 0;
    item.snapshot!.devices[1]!.processCount = 0;
    item.snapshot!.devices[1]!.processes = [];
    history.observe(item.host, item.snapshot, getSettings());
    expect(data(queryHosts(service, getSettings(), pages, { ...query, sort: 'idleCards' }), 'hosts')[0]!.host).toBe('node-3');
  });
});

describe('detail sections', () => {
  it('reports cached process coverage for the requested device types and cards', () => {
    const { service, records } = fixture();
    const settings = getSettings();
    const input = { ...inspect, section: 'processes' as const };
    const npu = { ...input, deviceType: 'npu' as const };
    expect(inspectHost(service, settings, pages, npu).data.processCoverageComplete).toBe(true);
    expect(inspectHost(service, settings, pages, input).data.processCoverageComplete).toBe(false);
    const host = records[0]!;
    host.gpu = gpuScan([]);
    expect(inspectHost(service, settings, pages, input).data.processCoverageComplete).toBe(true);
    const device = host.snapshot!.devices[0]!;
    device.processCount = undefined;
    const details = inspectHost(service, settings, pages, { ...npu, section: 'devices' });
    expect(details.data.devices[0]!.processCount).toBeNull();
    expect(inspectHost(service, settings, pages, npu).data.processCoverageComplete).toBe(false);
    device.processCount = 2;
    expect(inspectHost(service, settings, pages, input).data.processCoverageComplete).toBe(false);
    expect(inspectHost(service, settings, pages, { ...input, deviceId: '0' }).data.processCoverageComplete).toBe(false);
    expect(inspectHost(service, settings, pages, { ...input, deviceId: '1' }).data.processCoverageComplete).toBe(true);
  });

  it('validates selected devices and preserves process continuation snapshots', () => {
    const { service, records } = fixture();
    const settings = getSettings();
    const empty = inspectHost(service, settings, pages, { ...inspect, section: 'processes', deviceId: '0' });
    expect(data(empty, 'processes')).toEqual([]);
    expect(empty.page).toMatchObject({ total: 0, returned: 0, nextCursor: null });
    expect(() => inspectHost(service, settings, pages, { ...inspect, section: 'processes', deviceId: '999999' }))
      .toThrow(expect.objectContaining({ code: 'UNKNOWN_CARD' }));
    records[0]!.snapshot!.devices[1]!.processes.push({ pid: '102', name: 'worker-2', memoryMb: 512 });
    const input = { ...inspect, section: 'processes' as const, deviceId: '1', limit: 1 };
    const first = inspectHost(service, settings, pages, input);
    records[0]!.snapshot!.devices = records[0]!.snapshot!.devices.filter(device => device.id !== '1');
    const continued = inspectHost(service, settings, pages, { ...input, cursor: first.page!.nextCursor! });
    expect(continued.asOf).toBe(first.asOf);
    expect(data(continued, 'processes')).toEqual([{ deviceId: '1', deviceType: 'npu', pid: '102', name: 'worker-2', memoryMb: 512 }]);
    expect(() => inspectHost(service, settings, pages, input)).toThrow(expect.objectContaining({ code: 'UNKNOWN_CARD' }));
    records[0]!.snapshot = undefined;
    expect(() => inspectHost(service, settings, pages, { ...input, deviceId: '0' }))
      .toThrow(expect.objectContaining({ code: 'UNKNOWN_CARD' }));
    expect(service.refreshAliases).not.toHaveBeenCalled();
  });

  it('discloses only the requested section, with complete IDs and no process lists in devices', () => {
    const { service } = fixture();
    const settings = getSettings();
    const summary = inspectHost(service, settings, pages, inspect);
    expect(data(summary, 'summary').sections).toContain('processes');
    expect(JSON.stringify(summary)).not.toContain('bins');
    expect(JSON.stringify(summary)).not.toContain('/work/benchmark');
    const devices = inspectHost(service, settings, pages, { ...inspect, section: 'devices' });
    expect(devices.page).toMatchObject({ total: 16, returned: 10 });
    expect(data(devices, 'devices')[1]).toHaveProperty('processCount', 1);
    expect(data(devices, 'devices')[1]).not.toHaveProperty('processes');
    const processes = inspectHost(service, settings, pages, { ...inspect, section: 'processes', deviceId: '1' });
    expect(data(processes, 'processes')).toEqual([{ deviceId: '1', deviceType: 'npu', pid: '101', name: 'worker', memoryMb: 1024 }]);
    const containers = inspectHost(service, settings, pages, { ...inspect, section: 'containers', query: 'PROJECT' });
    expect(data(containers, 'containers')[0]!.id).toHaveLength(64);
    expect(data(containers, 'containers')[0]).not.toHaveProperty('configFile');
    const container = inspectHost(service, settings, pages, { ...inspect, section: 'container', containerId: 'a'.repeat(64) });
    expect(data(container, 'container')).toMatchObject({ imageId: 'sha256:' + 'b'.repeat(64), workspaceFolder: '/work/benchmark' });
    expect(() => inspectHost(service, settings, pages, { ...inspect, section: 'container', containerId: 'c'.repeat(64) })).toThrow('visible cache');
    const connection = inspectHost(service, settings, pages, { ...inspect, section: 'connection' });
    expect(data(connection, 'connection')).toMatchObject({ alias: 'node-1', hostname: '10.0.0.1', user: 'user', port: 22, sshConfig: '/tmp/config' });
    expect(JSON.stringify(connection)).not.toContain('/secret');
    expect(() => inspectHost(service, settings, pages, { ...inspect, deviceId: '1' })).toThrow('deviceId');
    expect(() => inspectHost(service, settings, pages, { ...inspect, section: 'container' })).toThrow('containerId');
    expect(service.getIdleHistory.mock.calls.every(call => call[2] === false)).toBe(true);
    expect(service.refreshAliases).not.toHaveBeenCalled();
  });
});

describe('historical evidence', () => {
  it('summarizes mixed and missing buckets separately and pages sparse observations by card and time', () => {
    const { service } = fixture();
    service.getIdleHistory.mockImplementation((alias, _now, _includeBins, type) => ({ alias, retentionDays: 7, cards: type === 'gpu' ? [] : [
      { id: '0', state: 'idle', observedAt: now, idleSince: now - 1000,
        bins: [[now - 4 * HISTORY_BUCKET_MS, 'idle'], [now - 3 * HISTORY_BUCKET_MS, 'mixed'], [now - HISTORY_BUCKET_MS, 'unknown']] },
    ] }));
    const input = { ...paging, host: 'node-1', cards: ['0'], from: now - 4 * HISTORY_BUCKET_MS, to: now, mode: 'summary' as const };
    const summary = getHistory(service, getSettings(), pages, input);
    expect(data(summary, 'cards')[0]).toMatchObject({ counts: { idle: 1, busy: 0, mixed: 1, unknown: 1 },
      unobservedBuckets: 1, observedBuckets: 2, coverageRatio: 0.5 });
    expect(JSON.stringify(summary)).not.toContain('bins');
    const first = getHistory(service, getSettings(), pages, { ...input, mode: 'buckets', limit: 2 });
    expect(data(first, 'buckets').map(row => row.state)).toEqual(['idle', 'mixed']);
    const second = getHistory(service, getSettings(), pages, { ...input, mode: 'buckets', limit: 2, cursor: first.page!.nextCursor! });
    expect(data(second, 'buckets')).toEqual([{ cardId: '0', deviceType: 'npu', start: now - HISTORY_BUCKET_MS, state: 'unknown' }]);
    expect(() => getHistory(service, getSettings(), pages, { ...input, from: now - 8 * 86400000 })).toThrow('retention');
    expect(() => getHistory(service, getSettings(), pages, { ...input, to: now + 1 })).toThrow('retention');
    expect(() => getHistory(service, getSettings(), pages, { ...input, cards: ['missing'] })).toThrow('Unknown card');
  });
});

describe('bounded result snapshots', () => {
  it('continues host queries in the original order and binds the cursor to the filters', () => {
    const { service, records } = fixture(Array.from({ length: 15 }, (_, i) => record('node-' + i)));
    const first = queryHosts(service, getSettings(), pages, query);
    const cursor = first.page!.nextCursor!;
    records.splice(0);
    const second = queryHosts(service, getSettings(), pages, { ...query, cursor });
    expect(second.asOf).toBe(first.asOf);
    expect(data(second, 'hosts').map(row => row.host)).toEqual(['node-10', 'node-11', 'node-12', 'node-13', 'node-14']);
    expect(() => queryHosts(service, getSettings(), pages, { ...query, cursor, favorite: true })).toThrow('another query');
  });

  it('keeps 150 hosts, 16 cards and seven days of history out of ordinary responses', () => {
    const { service } = fixture(Array.from({ length: 150 }, (_, i) => record('node-' + i)));
    const bins: [number, 'idle'][] = Array.from({ length: 7 * 96 }, (_, i) => [now - (7 * 96 - i) * HISTORY_BUCKET_MS, 'idle']);
    service.getIdleHistory.mockImplementation((alias, time, includeBins, type) => ({ alias, retentionDays: 7,
      cards: type === 'gpu' ? [] : Array.from({ length: 16 }, (_, id) => ({ id: String(id), state: 'idle', observedAt: time ?? now,
        idleSince: now - 60000, bins: includeBins ? bins : [] })) }));
    const results = [overview(service, getSettings(), pages, paging), queryHosts(service, getSettings(), pages, query),
      inspectHost(service, getSettings(), pages, { ...inspect, host: 'node-0' })];
    for (const result of results) {
      expect(byteSize(result)).toBeLessThanOrEqual(RESULT_BYTES);
      expect(JSON.stringify(result)).not.toContain('bins');
    }
    expect(results[1]!.page).toMatchObject({ total: 150, returned: 10 });
    expect(service.getIdleHistory.mock.calls.every(call => call[2] === false)).toBe(true);
    const summary = getHistory(service, getSettings(), pages, { ...paging, host: 'node-0', mode: 'summary' });
    const buckets = getHistory(service, getSettings(), pages, { ...paging, host: 'node-0', mode: 'buckets', from: now - 7 * 86400000 });
    expect(summary.page!.total).toBe(16);
    expect(buckets.page!.total).toBe(16 * 7 * 96);
    expect(byteSize(summary)).toBeLessThanOrEqual(RESULT_BYTES);
    expect(byteSize(buckets)).toBeLessThanOrEqual(RESULT_BYTES);
  });
});

describe('explicit refresh', () => {
  it('deduplicates targets and only returns the selected source; continuation never repeats collection', async () => {
    const { service, records } = fixture([record(), record('node-2')]);
    const input = { hosts: ['node-1', 'node-2', 'node-1'], scope: 'containers' as const, limit: 1 };
    const first = await refreshHosts(service, getSettings(), pages, input);
    records.pop();
    configurationValues.set('npuMonitor.devContainers.enabled', false);
    const second = await refreshHosts(service, getSettings(), pages, { ...input, cursor: first.page!.nextCursor! });
    expect(service.refreshAliases).toHaveBeenCalledExactlyOnceWith(['node-1', 'node-2'], 'containers');
    expect(data(first, 'hosts')[0]).not.toHaveProperty('npu');
    expect(data(second, 'hosts')[0]).toMatchObject({ host: 'node-2', containers: { state: 'ready', success: true } });
  });

  it('returns failures independently instead of attaching all snapshots', async () => {
    const { service, records } = fixture([record(), record('node-2')]);
    service.refreshAliases.mockImplementation(async () => { records[1]!.state = 'timeout'; records[1]!.stale = true; });
    const result = await refreshHosts(service, getSettings(), pages, { ...paging, hosts: ['node-1', 'node-2'], scope: 'all' });
    expect(data(result, 'hosts')[0]).toMatchObject({ npu: { success: true } });
    expect(data(result, 'hosts')[1]).toMatchObject({ npu: { state: 'timeout', success: false } });
    expect(JSON.stringify(result)).not.toContain('devices');
    expect(records.every(item => item.subscribed === false)).toBe(true);
  });
});
