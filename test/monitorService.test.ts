import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DevContainerScanResult, GpuSnapshot, MonitorSettings, ScanResult, SshHost } from '../src/types.js';
import {
  cancelProgress,
  informationMessages,
  progressToken,
  resetVscodeMock,
  window,
} from './mocks/vscode.js';

import { createMemento, makeSettings } from './helpers/fixtures.js';

type ScanHandler = (
  host: SshHost,
  token?: vscode.CancellationToken,
) => Promise<ScanResult>;

const containersState = vi.hoisted((): {
  aliases: string[];
  handler: (host: SshHost) => Promise<DevContainerScanResult>;
} => ({
  aliases: [],
  handler: async () => ({ state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } }),
}));
vi.mock('../src/containers/collector.js', () => ({
  DevContainerCollector: class {
    public async scan(host: SshHost): Promise<DevContainerScanResult> {
      containersState.aliases.push(host.alias);
      return containersState.handler(host);
    }
  },
}));

const settingsState = vi.hoisted(() => ({
  value: undefined as MonitorSettings | undefined,
}));
const collectorState = vi.hoisted(() => ({
  aliases: [] as string[],
  handler: undefined as ScanHandler | undefined,
}));
const gpuState = vi.hoisted(() => ({
  aliases: [] as string[],
  handler: async (): Promise<ScanResult<GpuSnapshot>> => ({ state: 'unsupported' }),
}));

vi.mock('../src/gpu/collector.js', () => ({
  GpuCollector: class {
    public async scan(host: SshHost): Promise<ScanResult<GpuSnapshot>> {
      gpuState.aliases.push(host.alias);
      return gpuState.handler();
    }
  },
}));

vi.mock('../src/settings.js', () => ({
  getSettings: (): MonitorSettings => {
    if (!settingsState.value) {
      throw new Error('Test settings were not initialized.');
    }
    return settingsState.value;
  },
}));

vi.mock('../src/npu/collector.js', () => ({
  NpuCollector: class {
    public async scan(
      host: SshHost,
      token?: vscode.CancellationToken,
    ): Promise<ScanResult> {
      collectorState.aliases.push(host.alias);
      if (!collectorState.handler) {
        throw new Error('Test collector was not initialized.');
      }
      return collectorState.handler(host, token);
    }
  },
}));

import { MonitorService } from '../src/monitorService.js';
import { refreshHosts } from '../src/mcp/queries.js';
import { SnapshotPages } from '../src/mcp/results.js';
import { HostBrowser } from '../src/ui/hostBrowser.js';

function snapshot(utilizationPercent: number, processCount: number): ScanResult {
  return {
    state: 'unknown',
    snapshot: {
      source: 'npu-smi',
      devices: [{
        id: '0',
        health: 'OK',
        utilizationPercent,
        processCount,
        processes: [],
      }],
      partial: false,
      collectedAt: Date.now(),
      durationMs: 1,
    },
  };
}

function idleGpu(): ScanResult<GpuSnapshot> {
  return {
    state: 'unknown',
    snapshot: {
      source: 'nvidia-smi', collectedAt: Date.now(), durationMs: 1, partial: false,
      devices: [{ id: 'GPU-abcd', index: 0, health: 'OK', migEnabled: false,
        utilizationPercent: 0, processCount: 0, processes: [] }],
    },
  };
}

function createContext(subscriptions: string[] = []): vscode.ExtensionContext {
  return {
    globalState: createMemento(),
    workspaceState: createMemento({ 'npuMonitor.subscriptions': subscriptions }),
  } as unknown as vscode.ExtensionContext;
}

function createService(subscriptions: string[] = [], context = createContext(subscriptions)): MonitorService {
  const output = { appendLine: vi.fn() } as unknown as vscode.OutputChannel;
  return new MonitorService(context, output);
}

const directories: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  resetVscodeMock();
  collectorState.aliases.length = 0;
  containersState.aliases.length = 0;
  gpuState.aliases.length = 0;
  gpuState.handler = async () => ({ state: 'unsupported' });
});

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryConfig(prefix: string, text: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  const configPath = path.join(directory, 'config');
  writeFileSync(configPath, text);
  return configPath;
}

describe('monitor scan orchestration', () => {
  beforeEach(() => {
    containersState.handler = async () => ({ state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } });
    collectorState.handler = async () => snapshot(20, 1);
    const configPath = temporaryConfig('npu-monitor-service-', 'Host alpha beta gamma\n  User root\n  Port 22\n');
    settingsState.value = makeSettings({
      sshConfigPath: configPath, sshExecutablePath: '/usr/bin/ssh', maxConcurrentHosts: 2,
      pollIntervalSeconds: 3600, autoRefreshAllHosts: false, idleScope: 'allCards',
      devContainersEnabled: false,
    });
  });

  it('suspends scans while the selected SSH file is unreadable and resumes on its recovered targets', async () => {
    const service = createService(['alpha']);
    const settings = settingsState.value!;
    settings.devContainersEnabled = true;
    const configPath = settings.sshConfigPath;
    try {
      await service.scanAliases(['alpha']);
      const oldSnapshot = service.getRecord('alpha')!.snapshot;
      settings.sshConfigPath = configPath + '.missing';
      settings.excludedHosts = ['BETA'];
      await service.scanAll();
      await service.scanAliases(['alpha']);
      await expect(service.refreshAliases(['alpha'], 'containers')).rejects.toThrow('unavailable');
      expect(service.getRecord('alpha')).toMatchObject({ state: 'missingConfig', snapshot: oldSnapshot, stale: true,
        subscribed: true, devContainers: { stale: true } });
      expect(service.getRecord('beta')).toBeUndefined();
      expect([collectorState.aliases, gpuState.aliases, containersState.aliases]).toEqual([['alpha'], ['alpha'], ['alpha']]);

      settings.sshConfigPath = configPath;
      writeFileSync(configPath, 'Host alpha\n  HostName replacement.example\n');
      const result = await refreshHosts(service, settings, new SnapshotPages(), { hosts: ['alpha'], scope: 'devices', limit: 1 });
      expect(result.data.hosts).toMatchObject([{ host: 'alpha', npu: { success: true } }]);
      expect(service.getRecord('alpha')).toMatchObject({ host: { hostname: 'replacement.example' }, state: 'busy', stale: false });
      expect(collectorState.aliases).toEqual(['alpha', 'alpha']);
    } finally {
      service.dispose();
    }
  });

  it('restores and automatically scans only subscribed hosts', async () => {
    const service = createService(['alpha']);
    await service.initialize();
    expect(collectorState.aliases).toEqual(['alpha']);

    collectorState.aliases.length = 0;
    await service.subscribe('beta');
    expect(collectorState.aliases).toEqual(['beta']);

    collectorState.aliases.length = 0;
    await (service as unknown as { runAutomaticScan: () => Promise<void> })
      .runAutomaticScan();
    expect(collectorState.aliases.sort()).toEqual(['alpha', 'beta']);
    service.dispose();
  });

  it('scans all, one, or multiple hosts without changing subscriptions', async () => {
    const service = createService(['alpha']);
    await service.reloadConfig(false);

    await service.scanAll();
    expect(collectorState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);

    collectorState.aliases.length = 0;
    await service.scanAliases(['beta']);
    expect(collectorState.aliases).toEqual(['beta']);

    collectorState.aliases.length = 0;
    await service.scanAliases(['gamma', 'alpha']);
    expect(collectorState.aliases.sort()).toEqual(['alpha', 'gamma']);
    expect(service.getRecord('alpha')?.subscribed).toBe(true);
    expect(service.getRecord('beta')?.subscribed).toBe(false);
    service.dispose();
  });

  it('keeps full scans and subscriptions independent of local browsing preferences and filters', async () => {
    settingsState.value!.devContainersEnabled = true;
    const context = createContext(['alpha']);
    const service = createService(['alpha'], context);
    await service.reloadConfig(false);
    const browser = new HostBrowser(service, context.globalState);
    try {
      await browser.setFavorite([service.getRecord('beta')!], true);
      await browser.setNote(service.getRecord('beta')!, 'Favorite benchmark host');
      expect(service.getHostPreference('beta')).toEqual({ favorite: true, note: 'Favorite benchmark host' });
      browser.setFilter('favorites');
      expect(browser.records().map(record => record.host.alias)).toEqual(['beta']);
      expect(collectorState.aliases).toEqual([]);
      expect(containersState.aliases).toEqual([]);
      await service.scanAll();
      expect(collectorState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
      expect(containersState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
      expect(service.getRecords().filter(record => record.subscribed).map(record => record.host.alias)).toEqual(['alpha']);
    } finally {
      browser.dispose();
      service.dispose();
    }
  });

  it.each(['devices', 'containers', 'all'] as const)('refreshes only the requested %s sources without changing subscriptions', async scope => {
    settingsState.value!.devContainersEnabled = true;
    const service = createService(['alpha']);
    try {
      await service.scanAliases(['alpha']);
      const npu = service.getRecord('alpha')!.snapshot;
      const containers = service.getRecord('alpha')!.devContainers!.snapshot;
      collectorState.aliases.length = 0;
      gpuState.aliases.length = 0;
      containersState.aliases.length = 0;
      await service.refreshAliases(['alpha', 'alpha'], scope);
      expect(collectorState.aliases).toEqual(scope === 'containers' ? [] : ['alpha']);
      expect(gpuState.aliases).toEqual(scope === 'containers' ? [] : ['alpha']);
      expect(containersState.aliases).toEqual(scope === 'devices' ? [] : ['alpha']);
      if (scope === 'containers') expect(service.getRecord('alpha')!.snapshot).toBe(npu);
      if (scope === 'devices') expect(service.getRecord('alpha')!.devContainers!.snapshot).toBe(containers);
      expect(service.getRecord('alpha')!.subscribed).toBe(true);
    } finally { service.dispose(); }
  });

  it('keeps successful refresh targets available when another target fails', async () => {
    const service = createService();
    collectorState.handler = async host => host.alias === 'beta'
      ? { state: 'timeout', error: 'Timed out' } : snapshot(0, 0);
    try {
      await service.refreshAliases(['alpha', 'beta'], 'all');
      expect(service.getRecord('alpha')!.state).toBe('idle');
      expect(service.getRecord('beta')!.state).toBe('timeout');
      expect(containersState.aliases).toEqual([]);
      await expect(service.refreshAliases(['alpha', 'missing'], 'devices')).rejects.toMatchObject({ code: 'UNKNOWN_HOST' });
      await expect(service.refreshAliases(['alpha'], 'containers')).rejects.toMatchObject({ code: 'CONTAINERS_DISABLED' });
      expect(collectorState.aliases).toEqual(['alpha', 'beta']);
    } finally { service.dispose(); }
  });

  it('stops taking queued hosts after cancellation', async () => {
    const service = createService();
    await service.reloadConfig(false);
    if (!settingsState.value) {
      throw new Error('Test settings were not initialized.');
    }
    settingsState.value.maxConcurrentHosts = 1;
    collectorState.handler = async () => {
      cancelProgress();
      return snapshot(20, 1);
    };

    const progress = vi.fn();
    await service.scanAliases(['alpha', 'beta', 'gamma'], progressToken, progress);
    expect(collectorState.aliases).toEqual(['alpha']);
    expect(progress).not.toHaveBeenCalled();
    service.dispose();
  });

  it('notifies once while idle and notifies again after becoming busy', async () => {
    const service = createService(['alpha']);
    collectorState.handler = async () => snapshot(0, 0);
    await service.initialize();
    await service.scanAliases(['alpha']);
    expect(informationMessages).toEqual(['alpha has idle NPUs.']);

    collectorState.handler = async () => snapshot(30, 1);
    await service.scanAliases(['alpha']);
    collectorState.handler = async () => snapshot(0, 0);
    await service.scanAliases(['alpha']);
    expect(informationMessages).toEqual(['alpha has idle NPUs.', 'alpha has idle NPUs.']);
    service.dispose();
  });
});

describe('Dev Container scan orchestration', () => {
  beforeEach(() => {
    collectorState.handler = async () => snapshot(0, 0);
    containersState.handler = async () => ({ state: 'ready', snapshot: {
      containers: [{ id: 'a'.repeat(64), isDevContainer: true, name: 'dev', image: 'image', state: 'running', createdAt: 'now' }],
      collectedAt: Date.now(), durationMs: 1,
    } });
    const configPath = temporaryConfig('npu-container-service-', 'Host alpha beta gamma\n  User root\n');
    settingsState.value = makeSettings({
      sshConfigPath: configPath, sshExecutablePath: '/usr/bin/ssh', maxConcurrentHosts: 2,
      pollIntervalSeconds: 60, autoRefreshAllHosts: false, idleScope: 'allCards',
    });
  });

  it('publishes NPU state before Docker completes and does not wait for idle notification dismissal', async () => {
    vi.spyOn(window, 'showInformationMessage').mockImplementation(() => new Promise(() => {}));
    const service = createService(['alpha']);
    containersState.handler = async () => {
      expect(service.getRecord('alpha')?.state).toBe('idle');
      expect(service.getRecord('alpha')?.snapshot).toBeDefined();
      return { state: 'permissionDenied', error: 'socket permission denied' };
    };
    await service.initialize();
    expect(service.getRecord('alpha')?.state).toBe('idle');
    expect(service.getRecord('alpha')?.devContainers?.state).toBe('permissionDenied');
    expect(service.getRecord('alpha')?.refreshing).toBe(false);
    expect(informationMessages).toHaveLength(0); // the unresolved notification mock intercepted it
    service.dispose();
  });

  it('collects containers even without an NPU collector on the remote host', async () => {
    const service = createService();
    collectorState.handler = async () => ({ state: 'unsupported' });
    await service.scanAliases(['alpha']);
    expect(service.getRecord('alpha')?.state).toBe('unsupported');
    expect(service.getRecord('alpha')?.devContainers?.snapshot?.containers).toHaveLength(1);
    service.dispose();
  });

  it('keeps GPU history and freshness independent from NPU collection and scoped refresh', async () => {
    const service = createService(['alpha']);
    collectorState.handler = async () => ({ state: 'timeout' });
    gpuState.handler = async () => idleGpu();
    await service.initialize();
    expect(service.getRecord('alpha')?.state).toBe('timeout');
    expect(service.getRecord('alpha')?.gpu?.state).toBe('idle');
    expect(informationMessages).toEqual(['alpha has idle GPUs.']);
    expect(service.getIdleHistory('alpha', undefined, false, 'gpu').cards[0]).toMatchObject({ id: 'GPU-abcd', state: 'idle' });
    expect(service.getIdleHistory('alpha').cards).toEqual([]);

    gpuState.handler = async () => ({ state: 'timeout' });
    collectorState.handler = async () => snapshot(20, 1);
    await service.refreshAliases(['alpha'], 'devices');
    expect(service.getRecord('alpha')?.state).toBe('busy');
    expect(service.getRecord('alpha')?.gpu).toMatchObject({ state: 'timeout', stale: true });
    expect(service.getRecord('alpha')?.gpu?.snapshot?.devices).toHaveLength(1);
    expect(service.getIdleHistory('alpha', undefined, false, 'gpu').cards[0]?.state).toBe('unknown');

    gpuState.handler = async () => ({
      state: 'unsupported',
      snapshot: { source: 'nvidia-smi', collectedAt: Date.now(), durationMs: 1, partial: false, devices: [] },
    });
    await service.refreshAliases(['alpha'], 'devices');
    expect(service.getRecord('alpha')?.gpu).toMatchObject({ state: 'unsupported', stale: false, snapshot: { devices: [] } });
    service.dispose();
  });

  it('announces filter changes without scans, snapshot replacement or subscription changes', async () => {
    const service = createService(['alpha']);
    await service.initialize();
    const previous = service.getRecord('alpha')?.devContainers?.snapshot;
    collectorState.aliases.length = 0;
    containersState.aliases.length = 0;
    const changed = vi.fn();
    service.onDidChange(changed);
    for (const mode of ['all', 'workspacePaths', 'devContainers'] as const) {
      settingsState.value!.containerFilterMode = mode;
      settingsState.value!.containerWorkspacePaths = ['/home/user', '/mnt/work'];
      await service.reloadConfig(false);
      expect(service.getRecord('alpha')?.devContainers?.snapshot).toBe(previous);
      expect(service.getRecords().filter(record => record.subscribed).map(record => record.host.alias)).toEqual(['alpha']);
    }
    expect(changed).toHaveBeenCalledTimes(3);
    expect(collectorState.aliases).toEqual([]);
    expect(containersState.aliases).toEqual([]);
    service.dispose();
  });

  it('keeps failed data stale and clears it after a successful empty response', async () => {
    const service = createService();
    await service.scanAliases(['alpha']);
    containersState.handler = async () => ({ state: 'timeout', error: 'timeout' });
    await service.scanAliases(['alpha']);
    expect(service.getRecord('alpha')?.devContainers?.stale).toBe(true);
    expect(service.getRecord('alpha')?.devContainers?.snapshot?.containers).toHaveLength(1);
    containersState.handler = async () => ({ state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } });
    await service.scanAliases(['alpha']);
    expect(service.getRecord('alpha')?.devContainers?.stale).toBe(false);
    expect(service.getRecord('alpha')?.devContainers?.snapshot?.containers).toEqual([]);
    service.dispose();
  });

  it('scans all accelerators and containers initially, then only accelerators periodically', async () => {
    settingsState.value!.autoRefreshAllHosts = true;
    const service = createService(['alpha']);
    await service.initialize();
    expect(collectorState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(gpuState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(containersState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
    collectorState.aliases.length = 0;
    gpuState.aliases.length = 0;
    containersState.aliases.length = 0;
    await (service as unknown as { runAutomaticScan: () => Promise<void> }).runAutomaticScan();
    expect(collectorState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(gpuState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(containersState.aliases).toEqual([]);
    service.dispose();
  });

  it('adds a container scan when a manual refresh overlaps an NPU-only automatic scan', async () => {
    settingsState.value!.autoRefreshAllHosts = true;
    const service = createService();
    await service.reloadConfig(false);
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    collectorState.handler = async host => {
      if (host.alias === 'beta') { entered(); await blocked; }
      return snapshot(0, 0);
    };
    const automatic = (service as unknown as { runAutomaticScan: () => Promise<void> }).runAutomaticScan();
    await started;
    const manual = service.scanAliases(['beta']);
    finish();
    await Promise.all([automatic, manual]);
    expect(collectorState.aliases.filter(alias => alias === 'beta')).toHaveLength(1);
    expect(containersState.aliases).toEqual(['beta']);
    service.dispose();
  });

  it('scans subscribed containers initially but not periodically when all-host refresh is disabled', async () => {
    const service = createService(['alpha']);
    await service.initialize();
    expect(containersState.aliases).toEqual(['alpha']);
    containersState.aliases.length = 0;
    await service.scanAliases(['beta', 'gamma']);
    expect(containersState.aliases.sort()).toEqual(['beta', 'gamma']);
    expect(service.getRecord('beta')?.subscribed).toBe(false);
    containersState.aliases.length = 0;
    await (service as unknown as { runAutomaticScan: () => Promise<void> }).runAutomaticScan();
    expect(containersState.aliases).toEqual([]);
    service.dispose();
  });

  it('does not launch Docker after cancellation and restores previous data if cancelled during Docker', async () => {
    const service = createService();
    collectorState.handler = async () => {
      cancelProgress();
      return snapshot(0, 0);
    };
    await service.scanAliases(['alpha'], progressToken);
    expect(containersState.aliases).toEqual([]);
    collectorState.handler = async () => snapshot(0, 0);
    await service.scanAliases(['alpha']);
    const previous = service.getRecord('alpha')?.devContainers;
    progressToken.isCancellationRequested = false;
    containersState.handler = async () => {
      cancelProgress();
      return { state: 'error' };
    };
    await service.scanAliases(['alpha'], progressToken);
    expect(service.getRecord('alpha')?.devContainers).toBe(previous);
    expect(service.getRecord('alpha')?.refreshing).toBe(false);
    service.dispose();
  });

  it('shares a collection failure across overlapping requests and preserves the record through configuration reloads', async () => {
    const service = createService();
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    containersState.handler = async () => {
      entered();
      await blocked;
      return { state: 'permissionDenied', error: 'Docker socket access denied' };
    };
    const first = service.scanAliases(['alpha']);
    await started;
    const record = service.getRecord('alpha');
    const second = service.scanAliases(['alpha']);
    await Promise.resolve();
    finish();
    await Promise.all([first, second]);
    expect(collectorState.aliases).toEqual(['alpha']);
    expect(containersState.aliases).toEqual(['alpha']);
    expect(service.getRecord('alpha')).toBe(record);
    expect(record?.devContainers?.state).toBe('permissionDenied');
    service.dispose();
  });

  it.each([
    { scope: 'devices', npuCalls: 2, containerCalls: 0 },
    { scope: 'all', npuCalls: 2, containerCalls: 1 },
    { scope: 'containers', npuCalls: 1, containerCalls: 2 },
  ] as const)('completes an overlapping $scope refresh when the original manual scan is cancelled',
    async ({ scope, npuCalls, containerCalls }) => {
      const service = createService();
      const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
      let finish!: () => void;
      const blocked = new Promise<void>(resolve => { finish = resolve; });
      try {
        await service.scanAliases(['alpha']);
        const cached = service.getRecord('alpha')!;
        const previousNpu = cached.snapshot;
        const previousContainers = cached.devContainers!.snapshot;
        collectorState.aliases.length = 0;
        containersState.aliases.length = 0;
        collectorState.handler = async () => {
          if (scope !== 'containers' && collectorState.aliases.length === 1) await blocked;
          return snapshot(50, 1);
        };
        containersState.handler = async () => {
          if (scope === 'containers' && containersState.aliases.length === 1) await blocked;
          return { state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } };
        };
        const manual = service.scanAliases(['alpha'], token);
        await new Promise(resolve => setImmediate(resolve));
        const refresh = service.refreshAliases(['alpha'], scope);
        const concurrent = service.refreshAliases(['alpha'], scope);
        await new Promise(resolve => setImmediate(resolve));
        token.isCancellationRequested = true;
        finish();
        await Promise.all([manual, refresh, concurrent]);
        expect(collectorState.aliases).toHaveLength(npuCalls);
        expect(containersState.aliases).toHaveLength(containerCalls);
        if (scope !== 'containers') {
          expect(cached.state).toBe('busy');
          expect(cached.snapshot).not.toBe(previousNpu);
        }
        if (scope !== 'devices') expect(cached.devContainers?.snapshot).not.toBe(previousContainers);
      } finally {
        finish();
        service.dispose();
      }
    });

  it('scans containers on the new host when an alias is repointed during a refresh', async () => {
    const service = createService();
    const config = settingsState.value!.sshConfigPath!;
    writeFileSync(config, 'Host alpha\n  HostName old.example.test\n');
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const scan = vi.fn(async (host: SshHost): Promise<DevContainerScanResult> => {
      if (host.hostname === 'old.example.test') {
        entered();
        await blocked;
      }
      return { state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } };
    });
    containersState.handler = scan;
    const first = service.refreshAliases(['alpha'], 'containers');
    await started;
    const previous = service.getRecord('alpha');
    writeFileSync(config, 'Host alpha\n  HostName new.example.test\n');
    const second = service.refreshAliases(['alpha'], 'containers');
    finish();
    await Promise.all([first, second]);
    expect(scan.mock.calls.map(([host]) => host.hostname)).toEqual(['old.example.test', 'new.example.test']);
    expect(service.getRecord('alpha')).not.toBe(previous);
    expect(service.getRecord('alpha')?.devContainers?.state).toBe('ready');
    service.dispose();
  });

  it('hides excluded aliases throughout scans and restores their subscriptions when included again', async () => {
    const service = createService(['alpha']);
    try {
      await service.reloadConfig();
      settingsState.value!.excludedHosts = ['ALPHA'];
      await service.scanAll();
      expect(service.getRecord('alpha')).toBeUndefined();
      for (const targets of [collectorState, gpuState, containersState]) {
        expect(targets.aliases.sort()).toEqual(['beta', 'gamma']);
      }
      await expect(service.refreshAliases(['alpha'], 'containers')).rejects.toThrow('Unknown');
      settingsState.value!.excludedHosts = [];
      await service.reloadConfig();
      expect(service.getRecord('alpha')?.subscribed).toBe(true);
    } finally { service.dispose(); }
  });

  it('keeps all caches stale across host removal and restoration until a new scan succeeds', async () => {
    const service = createService(['alpha']);
    const config = settingsState.value!.sshConfigPath;
    gpuState.handler = async () => idleGpu();
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    try {
      await service.scanAliases(['alpha']);
      const old = service.getRecord('alpha')!;
      containersState.handler = async () => {
        await blocked;
        return { state: 'ready', snapshot: { containers: [], collectedAt: Date.now(), durationMs: 1 } };
      };
      const pending = service.refreshAliases(['alpha'], 'containers');
      await new Promise(resolve => setImmediate(resolve));
      writeFileSync(config, 'Host beta\n  User root\n');
      await service.reloadConfig();
      const missing = service.getRecord('alpha')!;
      expect(missing).toMatchObject({ state: 'missingConfig', stale: true, idleStreak: 0,
        gpu: { state: 'missingConfig', stale: true }, devContainers: { stale: true, refreshing: false } });
      for (const type of ['npu', 'gpu'] as const) {
        expect(service.getIdleHistory('alpha', undefined, false, type).cards[0])
          .toMatchObject({ state: 'unknown', idleSince: null });
      }
      writeFileSync(config, 'Host alpha beta\n  User root\n');
      await service.reloadConfig();
      finish();
      await pending;
      const restored = service.getRecord('alpha')!;
      expect(restored).toMatchObject({ subscribed: true, state: 'unknown', stale: true,
        gpu: { state: 'unknown', stale: true }, devContainers: { state: 'unknown', stale: true } });
      expect(restored.snapshot).toBe(old.snapshot);
      expect(restored.gpu?.snapshot).toBe(old.gpu?.snapshot);
      expect(restored.devContainers?.snapshot).toBe(old.devContainers?.snapshot);
      await service.scanAliases(['alpha']);
      expect(restored).toMatchObject({ stale: false, gpu: { stale: false }, devContainers: { stale: false } });
    } finally {
      finish();
      service.dispose();
    }
  });

  it('shares the host limit across automatic, manual and MCP scans while reusing the active host', async () => {
    settingsState.value!.maxConcurrentHosts = 1;
    const service = createService(['alpha']);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    collectorState.handler = async () => {
      await blocked;
      return snapshot(20, 1);
    };
    const automatic = (service as unknown as { runAutomaticScan: () => Promise<void> }).runAutomaticScan();
    const manual = service.scanAliases(['beta']);
    const mcp = service.refreshAliases(['gamma'], 'containers');
    const sameHost = service.refreshAliases(['alpha'], 'containers');
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(collectorState.aliases).toEqual(['alpha']);
      expect(containersState.aliases).toEqual(['alpha']);
      settingsState.value!.maxConcurrentHosts = 2;
      await service.reloadConfig();
      await new Promise(resolve => setImmediate(resolve));
      expect(collectorState.aliases).toEqual(['alpha', 'beta']);
      expect(containersState.aliases).toEqual(['alpha']);
    } finally {
      finish();
      await Promise.all([automatic, manual, mcp, sameHost]);
      service.dispose();
    }
    expect(collectorState.aliases).toEqual(['alpha', 'beta']);
    expect(containersState.aliases.sort()).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('cancels waiting requests before admission while allowing other requests for the same host to continue', async () => {
    settingsState.value!.maxConcurrentHosts = 1;
    const service = createService();
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    collectorState.handler = async host => {
      if (host.alias === 'alpha') await blocked;
      return snapshot(20, 1);
    };
    const active = service.refreshAliases(['alpha'], 'devices');
    let cancelled = false;
    const manual = service.scanAliases(['beta', 'gamma'], progressToken).then(() => { cancelled = true; });
    const shared = service.refreshAliases(['beta'], 'devices');
    try {
      await new Promise(resolve => setImmediate(resolve));
      cancelProgress();
      await new Promise(resolve => setImmediate(resolve));
      expect(cancelled).toBe(true);
      expect(collectorState.aliases).toEqual(['alpha']);
    } finally {
      finish();
      await Promise.all([active, manual, shared]);
      service.dispose();
    }
    expect(collectorState.aliases).toEqual(['alpha', 'beta']);
    expect(containersState.aliases).toEqual([]);
  });

  it('stops startup work and polling when disposed during collection', async () => {
    settingsState.value!.autoRefreshAllHosts = true;
    settingsState.value!.maxConcurrentHosts = 1;
    const service = createService(['alpha']);
    const interval = vi.spyOn(globalThis, 'setInterval');
    collectorState.handler = async () => {
      service.dispose();
      return snapshot(0, 0);
    };
    await service.initialize();
    expect(collectorState.aliases).toEqual(['alpha']);
    expect(containersState.aliases).toEqual([]);
    expect(informationMessages).toEqual([]);
    expect(interval).not.toHaveBeenCalled();
  });
});
