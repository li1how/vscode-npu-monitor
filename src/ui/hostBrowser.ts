import * as vscode from 'vscode';

import { HOST_PREFERENCES_KEY, hostPreferenceKey, readHostPreference, type HostPreference } from '../hostPreferences.js';
import { acceleratorObservation, currentAcceleratorState } from '../accelerators/current.js';
import { isObservationCurrent, observationMaxAgeMs } from '../accelerators/freshness.js';
import type { MonitorService } from '../monitorService.js';
import type { HostHistoryView } from '../accelerators/history.js';
import { getSettings } from '../settings.js';
import type { DeviceType, HostRecord, HostState } from '../types.js';
import { formatDuration, hostStateText } from './formatters.js';

export type HostFilter = 'all' | 'favorites' | 'subscribed' | 'idle' | 'idleGpu' | 'errors' | 'stale';
export const HOST_FILTERS: readonly HostFilter[] = ['all', 'favorites', 'subscribed', 'idle', 'idleGpu', 'errors', 'stale'];
type BrowserService = Pick<MonitorService, 'getRecords' | 'getIdleHistory' | 'onDidChange'>;

export function hostFilterLabel(filter: HostFilter): string {
  switch (filter) {
    case 'all': return vscode.l10n.t('All hosts');
    case 'favorites': return vscode.l10n.t('Favorite hosts');
    case 'subscribed': return vscode.l10n.t('Subscribed hosts');
    case 'idle': return vscode.l10n.t('Hosts with idle NPUs');
    case 'idleGpu': return vscode.l10n.t('Hosts with idle GPUs');
    case 'errors': return vscode.l10n.t('Device errors');
    case 'stale': return vscode.l10n.t('Stale device data');
  }
}

export interface AcceleratorSummary {
  outdated: boolean;
  idleCount: number | null;
  longestIdleMs: number | null;
  description: string[];
}

export function summarizeAccelerator(record: HostRecord, history: HostHistoryView, now: number, type: DeviceType): AcceleratorSummary {
  const accelerator = acceleratorObservation(record, type);
  const snapshot = accelerator?.snapshot;
  const { outdated, idleCount, longestIdleMs } = currentAcceleratorState(accelerator, history, getSettings(), now);
  const description: string[] = [];
  if (accelerator && (accelerator.refreshing || outdated || (accelerator.state !== 'idle' && accelerator.state !== 'busy'))) {
    if (!snapshot?.devices.length && showNpu(record) && showGpu(record)) description.push(type.toUpperCase());
    description.push(hostStateText(accelerator.refreshing ? 'refreshing' : accelerator.state));
  }
  if (outdated) description.push(vscode.l10n.t('Stale'));
  if (snapshot?.devices.length) {
    description.push(type === 'gpu'
      ? vscode.l10n.t('{0}/{1} idle GPUs', idleCount ?? '?', snapshot.devices.length)
      : vscode.l10n.t('{0}/{1} idle NPUs', idleCount ?? '?', snapshot.devices.length));
    if (longestIdleMs !== null) description.push(vscode.l10n.t('Longest idle: {0}', formatDuration(longestIdleMs)));
    description.push(new Date(snapshot.collectedAt).toLocaleTimeString());
  }
  return { outdated, idleCount, longestIdleMs, description };
}

export function showGpu(record: HostRecord): boolean {
  const gpu = record.gpu;
  if (!gpu) return false;
  return Boolean(gpu.snapshot?.devices.length || gpu.state === 'error' ||
    (gpu.refreshing && gpu.state === 'unknown' && record.state === 'unsupported') ||
    (gpu.error && (gpu.state !== record.state || gpu.error !== record.error)));
}

export function showNpu(record: HostRecord): boolean {
  return Boolean(record.snapshot || record.state !== 'unsupported' || !showGpu(record));
}

export function isDeviceError(state: HostState): boolean {
  return state !== 'unknown' && state !== 'refreshing' && state !== 'idle' && state !== 'busy';
}

export class HostBrowser implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly serviceSubscription: vscode.Disposable;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private pending: Promise<void> = Promise.resolve();
  private currentFilter: HostFilter = 'all';
  private disposed = false;
  public readonly onDidChange = this.changeEmitter.event;

  public constructor(private readonly service: BrowserService, private readonly state: vscode.Memento) {
    this.serviceSubscription = service.onDidChange(() => this.refresh());
    this.scheduleExpiry();
  }

  public get filter(): HostFilter { return this.currentFilter; }

  public setFilter(filter: HostFilter): void {
    this.currentFilter = filter;
    this.refresh();
  }

  public preference(record: HostRecord): HostPreference {
    return readHostPreference(this.state, record);
  }

  public setFavorite(records: readonly HostRecord[], favorite: boolean): Promise<void> {
    return this.save(records, { favorite });
  }

  public setNote(record: HostRecord, note: string): Promise<void> {
    return this.save([record], { note: note.trim() });
  }

  private save(records: readonly HostRecord[], patch: Partial<HostPreference>): Promise<void> {
    this.pending = this.pending.catch(() => {}).then(async () => {
      const saved = { ...this.state.get<Record<string, HostPreference>>(HOST_PREFERENCES_KEY) };
      for (const record of records) {
        const key = hostPreferenceKey(record);
        const next = { ...this.preference(record), ...patch };
        if (!next.favorite && !next.note) delete saved[key];
        else saved[key] = next;
      }
      await this.state.update(HOST_PREFERENCES_KEY, saved);
      if (!this.disposed) this.refresh();
    });
    return this.pending;
  }

  public summary(record: HostRecord, now = Date.now()): AcceleratorSummary {
    const npu = this.acceleratorSummary(record, now, 'npu');
    if (!showGpu(record)) return npu;
    const gpu = this.acceleratorSummary(record, now, 'gpu');
    return showNpu(record) ? { ...npu, description: [...npu.description, ...gpu.description] } : gpu;
  }

  private acceleratorSummary(record: HostRecord, now: number, type: DeviceType): AcceleratorSummary {
    return summarizeAccelerator(record, this.service.getIdleHistory(record.host.alias, now, false, type), now, type);
  }

  public records(filter: HostFilter = this.filter, now = Date.now()): HostRecord[] {
    const summaries = new Map<HostRecord, AcceleratorSummary>();
    const settings = getSettings();
    const summary = (record: HostRecord): AcceleratorSummary => {
      if (!summaries.has(record)) summaries.set(record, this.acceleratorSummary(record, now, filter === 'idleGpu' ? 'gpu' : 'npu'));
      return summaries.get(record)!;
    };
    return this.service.getRecords().filter(record => {
      switch (filter) {
        case 'all': return true;
        case 'favorites': return this.preference(record).favorite;
        case 'subscribed': return record.subscribed;
        case 'idle':
        case 'idleGpu': return (summary(record).idleCount ?? 0) > 0;
        case 'errors': {
          return showNpu(record) && isDeviceError(record.state) ||
            Boolean(record.gpu && isDeviceError(record.gpu.state) &&
              (record.gpu.state !== 'unsupported' || record.gpu.stale));
        }
        case 'stale': return [record, record.gpu].some(observation => observation?.snapshot &&
          (observation.stale || !isObservationCurrent(observation.snapshot.collectedAt, settings, now)));
      }
    }).sort((left, right) => {
      if (filter === 'idle' || filter === 'idleGpu') {
        return (summary(right).longestIdleMs! - summary(left).longestIdleMs!) ||
          (summary(right).idleCount! - summary(left).idleCount!) || this.compareNames(left, right);
      }
      return Number(this.preference(right).favorite) - Number(this.preference(left).favorite) ||
        this.compareNames(left, right);
    });
  }

  public get message(): string {
    const count = this.records().length;
    const summary = vscode.l10n.t('{0} · {1} / {2} hosts', hostFilterLabel(this.filter), count, this.service.getRecords().length);
    return count ? summary : summary + '\n' + (this.filter === 'all'
      ? vscode.l10n.t('No configured hosts.')
      : vscode.l10n.t('No matching hosts. Clear the filter to show all hosts.'));
  }

  private compareNames(left: HostRecord, right: HostRecord): number {
    return left.host.alias.localeCompare(right.host.alias, undefined, { numeric: true });
  }

  private refresh(): void {
    if (this.disposed) return;
    this.scheduleExpiry();
    this.changeEmitter.fire();
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiryTimer);
    const now = Date.now();
    const maxAgeMs = observationMaxAgeMs(getSettings());
    const boundaries = this.service.getRecords().flatMap(record => [record, record.gpu]).flatMap(record => {
      if (!record) return [];
      const snapshot = record.snapshot;
      if (!snapshot || record.stale) return [];
      return [snapshot.collectedAt, snapshot.collectedAt + maxAgeMs + 1]
        .filter(time => time > now);
    });
    if (boundaries.length) {
      this.expiryTimer = setTimeout(() => this.refresh(), Math.min(Math.min(...boundaries) - now, 2_147_483_647));
      this.expiryTimer.unref();
    }
  }

  public dispose(): void {
    this.disposed = true;
    clearTimeout(this.expiryTimer);
    this.serviceSubscription.dispose();
    this.changeEmitter.dispose();
  }
}
