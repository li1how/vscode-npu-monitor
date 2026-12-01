import * as vscode from 'vscode';

import { readHostPreference, type HostPreference } from './hostPreferences.js';
import { DevContainerCollector } from './containers/collector.js';
import { GpuCollector } from './gpu/collector.js';
import { evaluateGpuSnapshot } from './gpu/idle.js';
import { NpuCollector } from './npu/collector.js';
import { evaluateSnapshot } from './npu/idle.js';
import { IdleHistoryStore, type HostHistoryView } from './npu/history.js';
import { getSettings } from './settings.js';
import { currentSshEnvironment, loadSshHosts } from './ssh/config.js';
import { SshRunner } from './ssh/runner.js';
import { DEVICE_TYPES } from './types.js';
import type {
  AcceleratorDevice, AcceleratorRecord, DeviceType, HostRecord, HostSnapshot, HostState, RefreshScope, ScanResult, SshHost,
} from './types.js';

const SUBSCRIPTIONS_KEY = 'npuMonitor.subscriptions';

export interface ScanProgress {
  completed: number;
  total: number;
  alias: string;
}

export class MonitorService implements vscode.Disposable {
  private readonly records = new Map<string, HostRecord>();
  private readonly inFlight = { npu: new Map<HostRecord, Promise<void>>(), gpu: new Map<HostRecord, Promise<void>>() };
  private readonly fullScanInFlight = new Map<HostRecord, Promise<void>>();
  private readonly containerInFlight = new Map<HostRecord, Promise<void>>();
  private readonly history: IdleHistoryStore;
  private readonly gpuHistory: IdleHistoryStore;
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private collector?: NpuCollector;
  private gpuCollector?: GpuCollector;
  private devContainerCollector?: DevContainerCollector;
  private pollTimer?: NodeJS.Timeout;
  private automaticScanRunning = false;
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

  public getHostPreference(alias: string): HostPreference {
    const record = this.records.get(alias);
    return record ? readHostPreference(this.context.globalState, record) : { favorite: false, note: '' };
  }

  public async refreshAliases(aliases: string[], scope: RefreshScope): Promise<void> {
    if (scope === 'containers') return this.scanContainerAliases(aliases);
    await this.reloadConfig();
    const records = [...new Set(aliases)].map(alias => this.records.get(alias));
    if (records.some(record => !record || record.state === 'missingConfig')) {
      throw new Error('Unknown or unavailable SSH host');
    }
    await this.scanRecords(records as HostRecord[], undefined, undefined, scope === 'all');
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
    await this.scanRecords(records);
    this.restartTimer();
  }

  public async reloadConfig(showError = true): Promise<void> {
    const settings = getSettings();
    try {
      const environment = currentSshEnvironment(vscode.env.remoteName);
      const loaded = loadSshHosts(settings, environment);
      const nextAliases = new Set(loaded.hosts.map(host => host.alias));
      for (const host of loaded.hosts) {
        const previous = this.records.get(host.alias);
        const existing = previous?.host.hostname === host.hostname && previous.host.user === host.user &&
          previous.host.port === host.port && previous.host.configPath === host.configPath ? previous : undefined;
        this.records.set(host.alias, existing
          ? Object.assign(existing, {
              host,
              subscribed: this.subscriptions.has(host.alias),
              state: existing.state === 'missingConfig' ? 'unknown' : existing.state,
              error: existing.state === 'missingConfig' ? undefined : existing.error,
            })
          : this.newRecord(host));
      }
      for (const [alias, record] of this.records) {
        if (!nextAliases.has(alias)) {
          if (record.subscribed) {
            record.state = 'missingConfig';
            record.error = vscode.l10n.t('The host is no longer present in the SSH configuration.');
            record.refreshing = false;
            if (record.gpu) {
              record.gpu.state = 'missingConfig';
              record.gpu.stale = Boolean(record.gpu.snapshot);
            }
          } else {
            this.records.delete(alias);
          }
        }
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
      this.log('Configuration error: ' + message);
      if (showError) {
        void vscode.window.showErrorMessage(
          vscode.l10n.t('Unable to load SSH configuration: {0}', message),
        );
      }
    }
    this.changeEmitter.fire();
  }

  public async scanAll(
    token?: vscode.CancellationToken,
    onProgress?: (progress: ScanProgress) => void,
  ): Promise<void> {
    await this.reloadConfig();
    await this.scanRecords(
      this.getRecords().filter(record => record.state !== 'missingConfig'),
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
    await this.scanRecords(records, token, onProgress);
  }

  public async scanContainerAliases(aliases: string[]): Promise<void> {
    await this.reloadConfig();
    const records = [...new Set(aliases)].map(alias => this.records.get(alias));
    if (!getSettings().devContainersEnabled) throw new Error('Dev Container collection is disabled');
    if (records.some(record => !record || record.state === 'missingConfig')) {
      throw new Error('Unknown or unavailable SSH host');
    }
    let cursor = 0;
    const workers = Math.min(getSettings().maxConcurrentHosts, records.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < records.length) {
        const record = records[cursor++];
        if (record) await this.scanContainers(record);
      }
    }));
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
    await this.scanRecords([record]);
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
    if (this.subscriptions.size === 0 && !getSettings().autoRefreshAllHosts) {
      return;
    }
    const intervalMs = getSettings().pollIntervalSeconds * 1000;
    this.pollTimer = setInterval(() => {
      void this.runAutomaticScan();
    }, intervalMs);
  }

  public dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    this.changeEmitter.dispose();
  }

  private newRecord(host: SshHost): HostRecord {
    return {
      host,
      state: 'unknown',
      refreshing: false,
      subscribed: this.subscriptions.has(host.alias),
      idleStreak: 0,
      idleNotified: false,
      stale: false,
    };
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
      await this.scanRecords(records, undefined, undefined, false);
    } finally {
      this.automaticScanRunning = false;
    }
  }

  private async scanRecords(
    records: HostRecord[],
    token?: vscode.CancellationToken,
    onProgress?: (progress: ScanProgress) => void,
    includeContainers = true,
  ): Promise<void> {
    const total = records.length;
    let completed = 0;
    let cursor = 0;
    const workerCount = Math.min(getSettings().maxConcurrentHosts, total);
    const worker = async (): Promise<void> => {
      while (cursor < total && !token?.isCancellationRequested) {
        const index = cursor;
        cursor += 1;
        const record = records[index];
        if (!record) {
          continue;
        }
        if (includeContainers) {
          await this.scanAllResources(record, token);
        } else {
          await Promise.all(DEVICE_TYPES.map(type => this.scanAccelerator(record, type, token)));
        }
        completed += 1;
        onProgress?.({ completed, total, alias: record.host.alias });
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
    try {
      const settings = getSettings();
      await Promise.all([this.history.persist(settings), this.gpuHistory.persist(settings)]);
    } catch (error) {
      this.log('Idle history persistence failed: ' + String(error));
    }
  }

  private async scanAllResources(record: HostRecord, token?: vscode.CancellationToken): Promise<void> {
    const existing = this.fullScanInFlight.get(record);
    if (existing) return existing;
    const task = (async () => {
      await Promise.all(DEVICE_TYPES.map(type => this.scanAccelerator(record, type, token)));
      if (!token?.isCancellationRequested) await this.scanContainers(record, token);
    })();
    this.fullScanInFlight.set(record, task);
    try {
      await task;
    } finally {
      this.fullScanInFlight.delete(record);
    }
  }

  private async scanAccelerator(
    record: HostRecord,
    type: DeviceType,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    const tasks = this.inFlight[type];
    const existing = tasks.get(record);
    if (existing) return existing;
    const task = this.performScan(record, type, token);
    tasks.set(record, task);
    try {
      await task;
    } finally {
      tasks.delete(record);
    }
  }

  private async performScan(
    record: HostRecord,
    type: DeviceType,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    const isCurrent = () => !token?.isCancellationRequested && this.records.get(record.host.alias) === record &&
      record.state !== 'missingConfig';
    if (!isCurrent()) return;
    if (type === 'gpu') {
      if (!this.gpuCollector) return;
      const gpu = record.gpu ??= { state: 'unknown', refreshing: false, idleStreak: 0, idleNotified: false, stale: false };
      gpu.refreshing = true;
      this.changeEmitter.fire();
      try {
        const result = await this.gpuCollector.scan(record.host, token);
        if (!isCurrent()) return;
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
        if (!isCurrent()) return;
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

  private async scanContainers(record: HostRecord, token?: vscode.CancellationToken): Promise<void> {
    const collector = this.devContainerCollector;
    if (!collector || !getSettings().devContainersEnabled || token?.isCancellationRequested) return;
    const alias = record.host.alias;
    const existing = this.containerInFlight.get(record);
    if (existing) return existing;
    const task = (async () => {
      const previous = record.devContainers;
      record.devContainers = {
        state: previous?.state ?? 'unknown',
        snapshot: previous?.snapshot,
        refreshing: true,
        stale: previous?.stale ?? false,
      };
      this.changeEmitter.fire();
      const containers = await collector.scan(record.host, token);
      if (!token?.isCancellationRequested) {
        record.devContainers = {
          ...containers,
          snapshot: containers.snapshot ?? previous?.snapshot,
          refreshing: false,
          stale: !containers.snapshot && Boolean(previous?.snapshot),
        };
        this.log(alias + ': Dev Containers ' + containers.state +
          (containers.snapshot ? ' (' + containers.snapshot.containers.length + ')' : '') +
          (containers.error ? ' - ' + containers.error : ''));
      } else {
        record.devContainers = previous;
      }
      this.changeEmitter.fire();
    })();
    this.containerInFlight.set(record, task);
    try {
      await task;
    } finally {
      this.containerInFlight.delete(record);
    }
  }

  private async notifyIdle(record: HostRecord, type: DeviceType): Promise<void> {
    const show = vscode.l10n.t('Show NPU Monitor');
    const unsubscribe = vscode.l10n.t('Unsubscribe');
    const choice = await vscode.window.showInformationMessage(
      type === 'gpu' ? vscode.l10n.t('{0} has idle GPUs.', record.host.alias)
        : vscode.l10n.t('{0} is idle.', record.host.alias),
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
