import { beforeEach, describe, expect, it } from 'vitest';

import { ContainerNode, DeviceNode, HostNode } from '../../src/ui/nodes.js';
import { NpuTreeProvider } from '../../src/ui/treeProvider.js';
import type { CardHistoryView } from '../../src/accelerators/history.js';
import type { DevContainer, DeviceType, GpuDevice, HostRecord } from '../../src/types.js';
import { makeDevice, makeHost, makeRecord } from '../helpers/fixtures.js';
import { configurationValues, resetVscodeMock } from '../mocks/vscode.js';

function makeService(records: HostRecord[], history: Partial<Record<DeviceType, CardHistoryView[]>> = {}) {
  return {
    getRecords: () => records,
    getIdleHistory: (alias: string, _now?: number, _includeBins?: boolean, type: DeviceType = 'npu') =>
      ({ alias, retentionDays: 7, cards: history[type] ?? [] }),
    onDidChange: () => ({ dispose() {} }),
  };
}

describe('NpuTreeProvider', () => {
  beforeEach(() => {
    resetVscodeMock();
    configurationValues.set('npuMonitor.devContainers.enabled', false);
  });
  it('renders host roots and direct device leaves when container monitoring is disabled', () => {
    const device = makeDevice({ utilizationPercent: 75, hbmUsedMb: 16000, hbmTotalMb: 65536, processCount: 2 });
    const alpha = makeRecord({ subscribed: true, snapshot: { source: 'npu-smi',
      devices: [device], partial: false, collectedAt: Date.now(), durationMs: 1 } });
    const beta = makeRecord({ host: makeHost({ alias: 'beta' }) });
    const provider = new NpuTreeProvider(makeService([alpha, beta]));
    const roots = provider.getChildren();
    expect(roots).toEqual([new HostNode(alpha), new HostNode(beta)]);
    expect(roots.map(node => provider.getTreeItem(node).contextValue)).toEqual(['npuHostSubscribed', 'npuHostUnsubscribed']);
    expect(provider.getParent(roots[0]!)).toBeUndefined();
    expect(provider.getChildren(roots[1])).toEqual([]);
    const [card] = provider.getChildren(roots[0]);
    expect(card).toEqual(new DeviceNode(alpha, device));
    expect(provider.getChildren(card)).toEqual([]);
    expect(provider.getParent(card!)).toEqual(roots[0]);
    const item = provider.getTreeItem(card!);
    expect(item.contextValue).toBe('npuDevice');
    expect(item.description).toContain('75% · 16000/65536 MB');
    expect(item.description).toContain('2 processes');
    provider.dispose();
  });

  it('keeps the idle ratio and time in host description and moves source to the tooltip', () => {
    const record = makeRecord({
      state: 'idle',
      snapshot: {
        source: 'npu-smi',
        devices: [makeDevice(), makeDevice({ id: '1' })],
        partial: false,
        collectedAt: Date.now(),
        durationMs: 1,
      },
    });
    const provider = new NpuTreeProvider(makeService([record]));
    const item = provider.getTreeItem(new HostNode(record));
    expect(item.description as string).toMatch(/^\?\/2 idle NPUs · /);
    expect(item.description as string).not.toContain('2 NPU ·');
    expect(item.description as string).not.toContain('npu-smi');
    expect((item.tooltip as { value: string }).value).toContain('Status: Idle');
    expect((item.tooltip as { value: string }).value).toContain('Source: npu-smi');
    provider.dispose();
  });

  it('keeps exceptional states visible and marks retained NPU data as stale', () => {
    const record = makeRecord({
      state: 'timeout', stale: true,
      snapshot: { source: 'exporter', devices: [makeDevice()], partial: false,
        collectedAt: Date.now(), durationMs: 1 },
    });
    const provider = new NpuTreeProvider(makeService([record]));
    const item = provider.getTreeItem(new HostNode(record));
    expect(item.description as string).toMatch(/^Timed out · Stale · \?\/1 idle NPUs · /);
    expect((item.tooltip as { value: string }).value).toContain('Source: Exporter');
    record.state = 'partial';
    record.stale = false;
    expect(provider.getTreeItem(new HostNode(record)).description as string)
      .toMatch(/^Partial data · \?\/1 idle NPUs · /);
    record.state = 'idle';
    record.snapshot!.collectedAt = Date.now() - 361000;
    expect(provider.getTreeItem(new HostNode(record)).description as string)
      .toMatch(/^Idle · Stale · \?\/1 idle NPUs · /);
    provider.dispose();
  });

  it('keeps the host spinning until both accelerator collectors finish their initial scan', () => {
    const record = makeRecord({ refreshing: true });
    const provider = new NpuTreeProvider(makeService([record]));
    const item = () => provider.getTreeItem(new HostNode(record));
    expect(item().description).toContain('Refreshing');
    expect(item().iconPath).toMatchObject({ id: 'sync~spin' });
    record.refreshing = false;
    record.state = 'unsupported';
    record.gpu = { state: 'unknown', refreshing: true, stale: false, idleStreak: 0, idleNotified: false };
    expect(item().iconPath).toMatchObject({ id: 'sync~spin' });
    expect(item().description).toBe('Refreshing');
    record.gpu.refreshing = false;
    record.gpu.state = 'unsupported';
    expect(item().iconPath).toMatchObject({ id: 'error' });
    provider.dispose();
  });

  it.each(['npu', 'gpu'] as const)('requires a current matching observation to show %s card activity', type => {
    const now = Date.now();
    const gpu: GpuDevice = { ...makeDevice(), id: 'GPU-abcd', index: 0, migEnabled: false,
      memoryUsedMiB: 125, memoryTotalMiB: 256 };
    const record = makeRecord({ state: type === 'gpu' ? 'unsupported' : 'idle' });
    const snapshot = { partial: false, collectedAt: now, durationMs: 1 };
    if (type === 'gpu') {
      record.gpu = { state: 'idle', refreshing: false, stale: false, idleStreak: 1, idleNotified: false,
        snapshot: { ...snapshot, source: 'nvidia-smi', devices: [gpu] } };
    } else {
      record.snapshot = { ...snapshot, source: 'exporter', devices: [makeDevice()] };
    }
    const observation = record.gpu ?? record;
    const device = observation.snapshot!.devices[0]!;
    const history: CardHistoryView = { id: device.id, state: 'idle', observedAt: now, idleSince: now - 60000, bins: [] };
    const provider = new NpuTreeProvider(makeService([record], { [type]: [history] }));
    const item = () => provider.getTreeItem(new DeviceNode(record, device));

    // The last successful observation stays current while the next scan is running.
    observation.refreshing = true;
    expect(item().iconPath).toMatchObject({ id: 'circle-filled' });
    expect(item().description).toContain('Idle for 1 min');
    if (type === 'gpu') {
      expect(item().description).toContain('125/256 MiB');
      expect(provider.getChildren(new HostNode(record)).map(node => provider.getTreeItem(node).label)).toEqual(['GPU']);
      expect((provider.getTreeItem(new HostNode(record)).tooltip as { value: string }).value).toContain('Source: nvidia-smi');
    }
    observation.refreshing = false;
    for (const change of [
      { stale: true }, { partial: true }, { collectedAt: now - 361000, observedAt: now - 361000 },
      { observedAt: now - 1000 },
    ]) {
      observation.stale = change.stale ?? false;
      observation.snapshot!.partial = change.partial ?? false;
      observation.snapshot!.collectedAt = change.collectedAt ?? now;
      history.observedAt = change.observedAt ?? now;
      expect(item().iconPath).toMatchObject({ id: 'question' });
      expect(item().description).not.toContain('Idle for');
    }
    device.processCount = undefined;
    expect(item().description).toContain('Process count unknown');
    provider.dispose();
  });

  it('shows both observations and flags the failing accelerator on a mixed host', () => {
    const snapshot = { partial: false, collectedAt: Date.now(), durationMs: 1 };
    const record = makeRecord({ state: 'idle', snapshot: { ...snapshot, source: 'exporter', devices: [makeDevice()] },
      gpu: { state: 'timeout', refreshing: false, stale: true, idleStreak: 0, idleNotified: false,
        error: 'GPU [timed out](some-url)',
        snapshot: { ...snapshot, source: 'nvidia-smi', devices: [{ ...makeDevice(), id: 'GPU-abcd', index: 0, migEnabled: false }] } } });
    const provider = new NpuTreeProvider(makeService([record]));
    const item = provider.getTreeItem(new HostNode(record));
    expect(item.iconPath).toMatchObject({ id: 'error' });
    const tooltip = (item.tooltip as { value: string }).value;
    expect(tooltip).toContain('NPU\nStatus: Idle\nSource: Exporter');
    expect(tooltip).toContain('GPU\nStatus: Timed out\nSource: nvidia-smi');
    expect(tooltip).toContain('GPU \\[timed out\\]');
    record.gpu!.snapshot = undefined;
    expect(provider.getTreeItem(new HostNode(record)).description).toContain('GPU · Timed out');
    record.state = 'timeout';
    record.error = 'NPU scan timed out';
    expect((provider.getTreeItem(new HostNode(record)).tooltip as { value: string }).value)
      .toContain('GPU\nStatus: Timed out');
    provider.dispose();
  });

  it.each([undefined, '', '   '])('displays unknown model metadata for %j', model => {
    const record = makeRecord();
    const provider = new NpuTreeProvider(makeService([record]));
    const item = provider.getTreeItem(new DeviceNode(record, makeDevice({ model })));
    expect((item.tooltip as { value: string }).value).toContain('Model: Unknown');
    provider.dispose();
  });
});

describe('Dev Container tree', () => {
  it('groups NPU and containers, including hosts without NPU data', () => {
    resetVscodeMock();
    const record = makeRecord();
    const provider = new NpuTreeProvider(makeService([record]));
    const groups = provider.getChildren(new HostNode(record));
    expect(groups.map(x => provider.getTreeItem(x).label)).toEqual(['NPU', 'Dev Containers']);
    expect(provider.getChildren(groups[1]).map(x => provider.getTreeItem(x).label)).toEqual(['Not scanned']);
    provider.dispose();
  });

  it('shows container metadata, stale state and distinct identities across hosts', () => {
    resetVscodeMock();
    const container = { id: 'a'.repeat(64), isDevContainer: true, name: 'random_docker_name', displayName: 'vllm-ascend-dev', image: 'test:dev', state: 'running',
      createdAt: '2026-09-13', workspaceFolder: '/space dir/[link](command:bad)' };
    const record = makeRecord({ devContainers: { state: 'timeout', error: 'Timed out', stale: true,
      refreshing: false, snapshot: { containers: [container], collectedAt: Date.now(), durationMs: 1 } } });
    const second = { ...record, host: { ...record.host, alias: 'beta' } };
    const provider = new NpuTreeProvider(makeService([record, second]));
    const groups = provider.getChildren(new HostNode(record));
    const children = provider.getChildren(groups[1]);
    expect(provider.getTreeItem(children[0]!).label).toBe('Timed out');
    const item = provider.getTreeItem(children[1]!);
    expect(item.label).toBe('vllm-ascend-dev');
    expect((item.tooltip as { value: string }).value).toContain('Docker name: random');
    expect(item.description).toBe('Running · Stale');
    expect(item.contextValue).toBe('npuDevContainer');
    expect((item.tooltip as { value: string }).value).toContain('test:dev');
    expect((item.tooltip as { value: string }).value).not.toContain('[link](command:bad)');
    const otherGroups = provider.getChildren(new HostNode(second));
    const otherItem = provider.getTreeItem(provider.getChildren(otherGroups[1])[1]!);
    expect(otherItem.id).not.toBe(item.id);
    expect(provider.getTreeItem(new HostNode(record)).description).toContain('1 Dev Containers');
    provider.dispose();
  });

  it('distinguishes an empty successful scan from a Docker error', () => {
    resetVscodeMock();
    const record = makeRecord({ devContainers: { state: 'ready', stale: false, refreshing: false,
      snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } } });
    const provider = new NpuTreeProvider(makeService([record]));
    const group = provider.getChildren(new HostNode(record))[1];
    expect(provider.getTreeItem(provider.getChildren(group)[0]!).label).toBe('No Dev Containers found');
    record.devContainers = { state: 'missingDocker', stale: false, refreshing: false };
    expect(provider.getTreeItem(provider.getChildren(group)[0]!).label).toBe('Docker is not installed');
    provider.dispose();
  });

  it('updates groups, counts and empty messages from the same snapshot across view modes', () => {
    resetVscodeMock();
    const dev = { id: 'a'.repeat(64), isDevContainer: true, name: 'random', image: 'image', state: 'exited',
      workspaceFolder: '/home/user/project', createdAt: 'now' };
    const ordinary = { ...dev, id: 'b'.repeat(64), isDevContainer: false, name: 'service' };
    const record = makeRecord({ devContainers: { state: 'ready', stale: false, refreshing: false,
      snapshot: { containers: [dev, ordinary], collectedAt: 0, durationMs: 1 } } });
    const provider = new NpuTreeProvider(makeService([record]));
    const group = provider.getChildren(new HostNode(record))[1]!;
    const identity = provider.getTreeItem(new ContainerNode(record, dev)).id;
    expect(provider.getTreeItem(group).description).toBe('1');
    configurationValues.set('npuMonitor.containers.workspacePaths', ['/missing']);
    configurationValues.set('npuMonitor.containers.filterMode', 'all');
    expect(provider.getTreeItem(group).label).toBe('Containers');
    expect(provider.getTreeItem(group).description).toBe('2');
    expect(provider.getTreeItem(new HostNode(record)).description).toContain('2 Containers');
    expect(provider.getChildren(group).map(node => provider.getTreeItem(node).label)).toEqual(['project', 'service']);
    configurationValues.set('npuMonitor.containers.filterMode', 'workspacePaths');
    expect(provider.getTreeItem(group).description).toBe('0');
    expect(provider.getTreeItem(provider.getChildren(group)[0]!).label).toBe('No containers match the current filter');
    configurationValues.set('npuMonitor.containers.workspacePaths', ['/home/user', 'relative']);
    expect(provider.getTreeItem(group).description).toBe('1');
    expect(provider.getTreeItem(provider.getChildren(group)[0]!).label).toContain('Invalid workspace paths: 1');
    expect(provider.getTreeItem(new ContainerNode(record, dev)).id).toBe(identity);
    record.devContainers!.stale = true;
    record.devContainers!.state = 'timeout';
    expect(provider.getChildren(group).filter(node => node instanceof ContainerNode)).toHaveLength(1);
    expect(provider.getTreeItem(new HostNode(record)).description).toContain('1 Dev Containers · Stale');
    configurationValues.set('npuMonitor.containers.filterMode', 'all');
    record.devContainers = { state: 'ready', stale: false, refreshing: false,
      snapshot: { containers: [], collectedAt: 1, durationMs: 1 } };
    expect(provider.getTreeItem(provider.getChildren(group)[0]!).label).toBe('No containers found');
    provider.dispose();
  });
});

describe('visible container name disambiguation', () => {
  const first: DevContainer = {
    id: 'a'.repeat(64), isDevContainer: true, name: 'docker-a', displayName: 'project',
    image: 'dev', state: 'running', workspaceFolder: '/home/alice/project', createdAt: 'now',
  };
  const second: DevContainer = {
    ...first, id: 'b'.repeat(64), name: 'docker-b', state: 'exited', workspaceFolder: '/home/bob/project',
  };

  function recordFor(containers: DevContainer[], alias = 'alpha'): HostRecord {
    return makeRecord({
      host: { ...makeRecord().host, alias },
      devContainers: { state: 'ready', stale: false, refreshing: false,
        snapshot: { containers, collectedAt: 0, durationMs: 1 } },
    });
  }

  beforeEach(() => resetVscodeMock());

  it('adds short IDs only to duplicate visible names, including ordinary and stopped containers', () => {
    configurationValues.set('npuMonitor.containers.filterMode', 'all');
    const ordinary = { ...first, id: 'c'.repeat(64), isDevContainer: false, name: 'project' };
    const unique = { ...first, id: 'd'.repeat(64), displayName: 'other' };
    const record = recordFor([first, second, ordinary, unique]);
    const provider = new NpuTreeProvider(makeService([record]));
    const group = provider.getChildren(new HostNode(record))[1]!;
    const items = provider.getChildren(group).map(node => provider.getTreeItem(node));
    expect(items.map(item => item.label)).toEqual(['project', 'project', 'project', 'other']);
    expect(items.map(item => item.description)).toEqual([
      'Running · ' + first.id.slice(0, 12), 'Exited · ' + second.id.slice(0, 12),
      'Running · ' + ordinary.id.slice(0, 12), 'Running',
    ]);
    expect(provider.getTreeItem(group).description).toBe('4');
    provider.dispose();
  });

  it('recalculates duplicate names when workspace filters change, preserving snapshot and IDs', () => {
    const record = recordFor([first, second]);
    const snapshot = record.devContainers!.snapshot;
    const provider = new NpuTreeProvider(makeService([record]));
    const group = provider.getChildren(new HostNode(record))[1]!;
    const items = () => provider.getChildren(group).map(node => provider.getTreeItem(node));
    const initial = items();
    expect(initial[0]?.description).toBe('Running · ' + first.id.slice(0, 12));
    configurationValues.set('npuMonitor.containers.filterMode', 'workspacePaths');
    configurationValues.set('npuMonitor.containers.workspacePaths', ['/home/alice']);
    expect(items().map(item => item.description)).toEqual(['Running']);
    expect(items()[0]?.id).toBe(initial[0]?.id);
    expect(provider.getTreeItem(group).description).toBe('1');
    expect(provider.getTreeItem(new HostNode(record)).description).toContain('1 Dev Containers');
    configurationValues.set('npuMonitor.containers.filterMode', 'devContainers');
    expect(items().map(item => item.description)).toEqual(initial.map(item => item.description));
    expect(record.devContainers!.snapshot).toBe(snapshot);
    provider.dispose();
  });

  it('recalculates names after snapshot replacement, stale recovery and container removal', () => {
    const record = recordFor([first, second]);
    const provider = new NpuTreeProvider(makeService([record]));
    const group = provider.getChildren(new HostNode(record))[1]!;
    const items = () => provider.getChildren(group).filter(node => node instanceof ContainerNode)
      .map(node => provider.getTreeItem(node));
    const initialIds = items().map(item => item.id);
    record.devContainers!.state = 'timeout';
    record.devContainers!.stale = true;
    expect(items()[0]?.description).toBe('Running · Stale · ' + first.id.slice(0, 12));
    record.devContainers = recordFor([first, { ...second, displayName: 'renamed' }]).devContainers;
    expect(items().map(item => item.description)).toEqual(['Running', 'Exited']);
    expect(items().map(item => item.label)).toEqual(['project', 'renamed']);
    expect(items().map(item => item.id)).toEqual(initialIds);
    record.devContainers = recordFor([first, second]).devContainers;
    expect(items()[0]?.description).toBe('Running · ' + first.id.slice(0, 12));
    record.devContainers = recordFor([first]).devContainers;
    expect(items().map(item => item.description)).toEqual(['Running']);
    expect(provider.getTreeItem(group).description).toBe('1');
    provider.dispose();
  });

  it('keeps duplicate-name detection local to each host even when IDs and names coincide', () => {
    const alpha = recordFor([first, second]);
    const beta = recordFor([first], 'beta');
    const provider = new NpuTreeProvider(makeService([alpha, beta]));
    const firstItem = (record: HostRecord) => provider.getTreeItem(
      provider.getChildren(provider.getChildren(new HostNode(record))[1]!)[0]!,
    );
    expect(firstItem(alpha).description).toBe('Running · ' + first.id.slice(0, 12));
    expect(firstItem(beta).description).toBe('Running');
    expect(firstItem(alpha).id).toBe('container:alpha:' + first.id);
    expect(firstItem(beta).id).toBe('container:beta:' + first.id);
    provider.dispose();
  });
});
