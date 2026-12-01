import * as vscode from 'vscode';

import { readHostPreference, type HostPreference } from './hostPreferences.js';
import { HostScanQueue } from './hostScanQueue.js';
import { DevContainerCollector } from './containers/collector.js';
import { GpuCollector } from './gpu/collector.js';
import { evaluateGpuSnapshot } from './gpu/idle.js';
import { NpuCollector } from './npu/collector.js';
import { evaluateSnapshot } from './npu/idle.js';
import { IdleHistoryStore, type HostHistoryView } from './accelerators/history.js';
import { getSettings } from './settings.js';
import { currentSshEnvironment, loadSshHosts } from './ssh/config.js';
import { SshRunner } from './ssh/runner.js';
import { DEVICE_TYPES, RefreshError } from './types.js';
import type {
  AcceleratorDevice, AcceleratorRecord, DeviceType, GpuSnapshot, HostRecord, HostSnapshot, HostState,
  MonitorSettings, RefreshScope, ScanResult, SshHost,
} from './types.js';

const SUBSCRIPTIONS_KEY = 'npuMonitor.subscriptions';

function unscannedDevice<Snapshot>(snapshot?: Snapshot, error?: string): AcceleratorRecord<Snapshot> {
  return {
    state: error ? 'missingConfig' : 'unknown', snapshot, stale: Boolean(snapshot), error,
    refreshing: false, idleStreak: 0, idleNotified: false,
  };
}

export interface ScanProgress {
  completed: number;
  total: number;
  alias: string;
}

export class MonitorService implements vscode.Disposable {
  private readonly records = new Map<string, HostRecord>();
  private readonly queue = new HostScanQueue();
  private readonly inFlight = {
    all: new Map<HostRecord, Promise<boolean>>(),
    npu: new Map<HostRecord, Promise<boolean>>(),
    gpu: new Map<HostRecord, Promise<boolean>>(),
    containers: new Map<HostRecord, Promise<boolean>>(),
  };
  private readonly history: IdleHistoryStore;
  private readonly gpuHistory: IdleHistoryStore;
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private collector?: NpuCollector;
  private gpuCollector?: GpuCollector;
  private devContainerCollector?: DevContainerCollector;
  private pollTimer?: NodeJS.Timeout;
  private automaticScanRunning = false;
  private disposed = false;
  private subscriptions = new Set<string>();

  public readonly onDidChange = this.changeEmitter.event;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    this.history = new IdleHistoryStore(context.globalState);
    this.gpuHistory = new IdleHistoryStore(context.globalState, 'npuMonitor.gpuIdleHistory.v1');
    this.subscriptions = new Set(
      context.workspaceState.get<string[]>(SUBSCRIPTIONS_KEY, []),
    );
  }

  public getRecords(): HostRecord[] {
    return [...this.records.values()].sort((left, right) =>
      left.host.alias.localeCompare(right.host.alias, undefined, { numeric: true }),
    );
  }

  public getRecord(alias: string): HostRecord | undefined {
    return this.records.get(alias);
  }

  public notifySettingsChanged(): void {
    this.changeEmitter.fire();
  }

  public getHostPreference(alias: string): HostPreference {
    const record = this.records.get(alias);
    return record ? readHostPreference(this.context.globalState, record) : { favorite: false, note: '' };
  }

  public async refreshAliases(aliases: string[], scope: RefreshScope): Promise<void> {
    await this.reloadConfig();
    const records = [...new Set(aliases)].map(alias => {
      const record = this.records.get(alias);
      if (!record || record.state === 'missingConfig') {
        throw new RefreshError('UNKNOWN_HOST', 'Unknown or unavailable SSH alias.');
      }
      return record;
    });
    if (scope === 'containers' && !getSettings().devContainersEnabled) {
      throw new RefreshError('CONTAINERS_DISABLED', 'Container monitoring is disabled.');
    }
    await this.scanRecords(records, scope);
  }

  public getIdleHistory(alias: string, now = Date.now(), includeBins = true, type: DeviceType = 'npu'): HostHistoryView {
    const history = type === 'gpu' ? this.gpuHistory : this.history;
    return history.getHistory(alias, getSettings(), now, this.records.get(alias)?.host, includeBins);
  }

  public async initialize(): Promise<void> {
    await this.reloadConfig(false);
    const settings = getSettings();
    const records = this.getRecords().filter(record =>
      record.state !== 'missingConfig' && (settings.autoRefreshAllHosts || record.subscribed),
    );
    await this.scanRecords(records, 'all');
    this.restartTimer();
  }

  public async reloadConfig(showError = true): Promise<void> {
    const settings = getSettings();
    this.queue.setLimit(settings.maxConcurrentHosts);
    const excluded = new Set<string>();
    let historyChanged = false;
    try {
      for (const alias of settings.excludedHosts) excluded.add(alias.toLowerCase());
      const environment = currentSshEnvironment(vscode.env.remoteName);
      const loaded = loadSshHosts(settings, environment);
      const nextAliases = new Set(loaded.hosts.map(host => host.alias));
      for (const host of loaded.hosts) {
        const previous = this.records.get(host.alias);
        const existing = previous?.host.hostname === host.hostname && previous.host.user === host.user &&
          previous.host.port === host.port && previous.host.configPath === host.configPath ? previous : undefined;
        if (existing && existing.state !== 'missingConfig') {
          existing.host = host;
        } else {
          this.records.set(host.alias, this.newRecord(host, existing));
        }
      }
      for (const [alias, record] of this.records) {
        if (nextAliases.has(alias)) continue;
        const reason = vscode.l10n.t('The host is no longer present in the SSH configuration.');
        const remove = !record.subscribed || excluded.has(alias.toLowerCase());
        if (this.markUnavailable(record, reason, settings, remove)) historyChanged = true;
      }
      const runner = new SshRunner({
        executablePath: loaded.sshExecutablePath,
        connectTimeoutSeconds: settings.connectTimeoutSeconds,
      });
      this.devContainerCollector = settings.devContainersEnabled
        ? new DevContainerCollector(runner, settings) : undefined;
      this.collector = new NpuCollector(
        runner,
        settings,
        message => this.log(message),
      );
      this.gpuCollector = new GpuCollector(runner, settings);
      this.log('SSH config: ' + loaded.configPath);
      this.log('SSH executable: ' + loaded.sshExecutablePath);
      for (const warning of loaded.warnings) {
        this.log('Warning: ' + warning);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = vscode.l10n.t('Unable to load SSH configuration: {0}', message);
      this.collector = undefined;
      this.gpuCollector = undefined;
      this.devContainerCollector = undefined;
      for (const record of this.records.values()) {
        if (this.markUnavailable(record, reason, settings, excluded.has(record.host.alias.toLowerCase()))) historyChanged = true;
      }
      this.log('Configuration error: ' + message);
      if (showError) void vscode.window.showErrorMessage(reason);
    }
    this.changeEmitter.fire();
    if (historyChanged) await this.persistHistory(settings);
  }

  public async scanAll(
    token?: vscode.CancellationToken,
    onProgress?: (progress: ScanProgress) => void,
  ): Promise<void> {
    await this.reloadConfig();
    await this.scanRecords(
      this.getRecords().filter(record => record.state !== 'missingConfig'),
      'all',
      token,
      onProgress,
    );
  }

  public async scanAliases(
    aliases: string[],
    token?: vscode.CancellationToken,
    onProgress?: (progress: ScanProgress) => void,
  ): Promise<void> {
    await this.reloadConfig();
    const unique = [...new Set(aliases)];
    const records = unique
      .map(alias => this.records.get(alias))
      .filter((record): record is HostRecord =>
        record !== undefined && record.state !== 'missingConfig',
      );
    await this.scanRecords(records, 'all', token, onProgress);
  }

  public async subscribe(alias: string): Promise<void> {
    const record = this.records.get(alias);
    if (!record) {
      return;
    }
    record.subscribed = true;
    record.idleNotified = false;
    record.idleStreak = 0;
    if (record.gpu) {
      record.gpu.idleNotified = false;
      record.gpu.idleStreak = 0;
    }
    this.subscriptions.add(alias);
    await this.persistSubscriptions();
    this.restartTimer();
    this.changeEmitter.fire();
    await this.scanRecords([record], 'all');
  }

  public async unsubscribe(alias: string): Promise<void> {
    const record = this.records.get(alias);
    if (record) {
      record.subscribed = false;
      record.idleNotified = false;
      record.idleStreak = 0;
      if (record.gpu) {
        record.gpu.idleNotified = false;
        record.gpu.idleStreak = 0;
      }
    }
    this.subscriptions.delete(alias);
    await this.persistSubscriptions();
    this.restartTimer();
    this.changeEmitter.fire();
  }

  public restartTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.disposed || this.subscriptions.size === 0 && !getSettings().autoRefreshAllHosts) {
      return;
    }
    const intervalMs = getSettings().pollIntervalSeconds * 1000;
    this.pollTimer = setInterval(() => {
      void this.runAutomaticScan();
    }, intervalMs);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    this.changeEmitter.dispose();
  }

  private newRecord(host: SshHost, previous?: HostRecord, error?: string): HostRecord {
    return {
      ...unscannedDevice(previous?.snapshot, error),
      host,
      subscribed: this.subscriptions.has(host.alias),
      gpu: previous?.gpu && unscannedDevice(previous.gpu.snapshot, error),
      devContainers: previous?.devContainers && {
        state: 'unknown', snapshot: previous.devContainers.snapshot, error,
        refreshing: false, stale: Boolean(previous.devContainers.snapshot),
      },
    };
  }

  private markUnavailable(record: HostRecord, reason: string, settings: MonitorSettings, remove = false): boolean {
    const changed = record.state !== 'missingConfig';
    if (changed) {
      this.history.observe(record.host, undefined, settings);
      this.gpuHistory.observe(record.host, undefined, settings);
    }
    const alias = record.host.alias;
    if (remove) this.records.delete(alias);
    else if (changed || record.error !== reason) this.records.set(alias, this.newRecord(record.host, record, reason));
    return changed;
  }

  private async runAutomaticScan(): Promise<void> {
    if (this.automaticScanRunning) {
      this.log('Automatic scan skipped because the previous scan is still running.');
      return;
    }
    this.automaticScanRunning = true;
    try {
      await this.reloadConfig(false);
      const settings = getSettings();
      const records = this.getRecords().filter(record =>
        record.state !== 'missingConfig' && (settings.autoRefreshAllHosts || record.subscribed),
      );
      await this.scanRecords(records, 'devices');
    } finally {
      this.automaticScanRunning = false;
    }
  }

  private async scanRecords(
    records: HostRecord[],
    scope: RefreshScope,
    token?: vscode.CancellationToken,
    onProgress?: (progress: ScanProgress) => void,
  ): Promise<void> {
    let completed = 0;
    await Promise.all(records.map(record => this.queue.run(record, async () => {
      if (!this.canScan(record, token)) return;
      if (scope === 'all') {
        await this.scanAllResources(record, token);
      } else if (scope === 'containers') {
        await this.scanContainers(record, token);
      } else {
        await Promise.all(DEVICE_TYPES.map(type => this.scanAccelerator(record, type, token)));
      }
      if (this.canScan(record, token)) {
        onProgress?.({ completed: ++completed, total: records.length, alias: record.host.alias });
      }
    }, token)));
    if (scope !== 'containers') await this.persistHistory(getSettings());
  }

  private async persistHistory(settings: MonitorSettings): Promise<void> {
    try {
      await Promise.all([this.history.persist(settings), this.gpuHistory.persist(settings)]);
    } catch (error) {
      this.log('Idle history persistence failed: ' + String(error));
    }
  }

  private canScan(record: HostRecord, token?: vscode.CancellationToken): boolean {
    return !this.disposed && !token?.isCancellationRequested && record.state !== 'missingConfig' &&
      this.records.get(record.host.alias) === record;
  }

  private async shareScan(
    scope: DeviceType | 'all' | 'containers', record: HostRecord, token: vscode.CancellationToken | undefined,
    scan: () => Promise<void>,
  ): Promise<void> {
    const tasks = this.inFlight[scope];
    while (this.canScan(record, token)) {
      const existing = tasks.get(record);
      if (existing) {
        // A cancelled owner discards its results. Live waiters share the next
        // attempt, including its outcome if collection itself fails.
        if (await existing) return;
      } else {
        const task = scan().then(() => !token?.isCancellationRequested).finally(() => tasks.delete(record));
        tasks.set(record, task);
        await task;
        return;
      }
    }
  }

  private scanAllResources(record: HostRecord, token?: vscode.CancellationToken): Promise<void> {
    return this.shareScan('all', record, token, async () => {
      await Promise.all(DEVICE_TYPES.map(type => this.scanAccelerator(record, type, token)));
      await this.scanContainers(record, token);
    });
  }

  private scanAccelerator(
    record: HostRecord,
    type: DeviceType,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    return this.shareScan(type, record, token, () => this.performScan(record, type, token));
  }

  private async performScan(
    record: HostRecord,
    type: DeviceType,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    if (type === 'gpu') {
      if (!this.gpuCollector) return;
      const gpu = record.gpu ??= unscannedDevice<GpuSnapshot>();
      gpu.refreshing = true;
      this.changeEmitter.fire();
      try {
        const result = await this.gpuCollector.scan(record.host, token);
        if (!this.canScan(record, token)) return;
        const settings = getSettings();
        this.gpuHistory.observe(record.host, result.snapshot, settings);
        this.applyScan(record, gpu, result, result.snapshot ? evaluateGpuSnapshot(result.snapshot, settings) : result.state, 'gpu');
      } finally {
        gpu.refreshing = false;
        this.changeEmitter.fire();
      }
    } else if (this.collector) {
      record.refreshing = true;
      record.error = undefined;
      this.changeEmitter.fire();
      this.log(record.host.alias + ': scan started');
      try {
        const result = await this.collector.scan(record.host, token);
        if (!this.canScan(record, token)) return;
        const settings = getSettings();
        this.history.observe(record.host, result.snapshot, settings);
        this.applyScan(record, record, result,
          result.snapshot ? evaluateSnapshot(result.snapshot, settings).state : result.state, 'npu');
      } finally {
        record.refreshing = false;
        this.changeEmitter.fire();
      }
    }
  }

  private applyScan<Snapshot extends HostSnapshot<AcceleratorDevice, string>>(
    record: HostRecord, observation: AcceleratorRecord<Snapshot>, result: ScanResult<Snapshot>, state: HostState, type: DeviceType,
  ): void {
    if (result.snapshot) {
      observation.snapshot = result.snapshot;
      observation.stale = false;
    } else {
      observation.stale = Boolean(observation.snapshot);
    }
    observation.error = result.error;
    observation.idleStreak = state === 'idle' ? observation.idleStreak + 1 : 0;
    if (state !== 'idle') observation.idleNotified = false;
    observation.state = state === 'idle' && observation.idleStreak < getSettings().idleConsecutiveChecks ? 'busy' : state;
    if (result.snapshot || result.error) {
      const detail = result.snapshot ? ' via ' + result.snapshot.source + ' in ' + result.snapshot.durationMs + ' ms'
        : ' - ' + result.error;
      this.log(record.host.alias + ': ' + type.toUpperCase() + ' ' + observation.state + detail);
    }
    if (record.subscribed && observation.state === 'idle' && !observation.idleNotified) {
      observation.idleNotified = true;
      void this.notifyIdle(record, type).catch(error => this.log('Idle notification failed: ' + String(error)));
    }
  }

  private scanContainers(record: HostRecord, token?: vscode.CancellationToken): Promise<void> {
    return this.shareScan('containers', record, token, async () => {
      const collector = this.devContainerCollector;
      if (!collector || !getSettings().devContainersEnabled) return;
      const previous = record.devContainers;
      record.devContainers = {
        state: previous?.state ?? 'unknown',
        snapshot: previous?.snapshot,
        refreshing: true,
        stale: previous?.stale ?? false,
      };
      this.changeEmitter.fire();
      const containers = await collector.scan(record.host, token);
      if (this.canScan(record, token)) {
        record.devContainers = {
          ...containers,
          snapshot: containers.snapshot ?? previous?.snapshot,
          refreshing: false,
          stale: !containers.snapshot && Boolean(previous?.snapshot),
        };
        this.log(record.host.alias + ': Dev Containers ' + containers.state +
          (containers.snapshot ? ' (' + containers.snapshot.containers.length + ')' : '') +
          (containers.error ? ' - ' + containers.error : ''));
      } else {
        record.devContainers = previous;
      }
      this.changeEmitter.fire();
    });
  }

  private async notifyIdle(record: HostRecord, type: DeviceType): Promise<void> {
    const show = vscode.l10n.t('Show NPU Monitor');
    const unsubscribe = vscode.l10n.t('Unsubscribe');
    const choice = await vscode.window.showInformationMessage(
      type === 'gpu' ? vscode.l10n.t('{0} has idle GPUs.', record.host.alias)
        : vscode.l10n.t('{0} has idle NPUs.', record.host.alias),
      show,
      unsubscribe,
    );
    if (choice === show) {
      await vscode.commands.executeCommand('npuMonitor.hosts.focus');
    } else if (choice === unsubscribe) {
      await this.unsubscribe(record.host.alias);
    }
  }

  private async persistSubscriptions(): Promise<void> {
    await this.context.workspaceState.update(
      SUBSCRIPTIONS_KEY,
      [...this.subscriptions].sort(),
    );
  }

  private log(message: string): void {
    this.output.appendLine(new Date().toISOString() + ' ' + message);
  }
}
