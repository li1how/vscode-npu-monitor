import * as vscode from 'vscode';

import { HOST_PREFERENCES_KEY, hostPreferenceKey, readHostPreference } from '../../src/hostPreferences.js';
import type { MonitorService as ProductionService } from '../../src/monitorService.js';
import type { HostHistoryView, HistoryState } from '../../src/npu/history.js';
import type { DeviceType, HostRecord } from '../../src/types.js';

export const CAPTURE_TIME = Date.UTC(2026, 10, 9, 2, 30);
const BUCKET_MS = 15 * 60 * 1000;
const hosts = [
  { alias: 'ascend-a3-01', type: 'npu', idle: 4, model: 'Ascend910B', note: 'Inference pool', minutes: 210 },
  { alias: 'ascend-a3-02', type: 'npu', idle: 2, model: 'Ascend910B', note: 'Training / evaluation', minutes: 45 },
  { alias: 'ascend-a5-01', type: 'npu', idle: 0, model: 'Ascend950', note: 'Model serving', minutes: 0 },
  { alias: 'ascend-a5-02', type: 'npu', idle: 8, model: 'Ascend950', note: 'Available for experiments', minutes: 95 },
  { alias: 'nvidia-h20-01', type: 'gpu', idle: 3, model: 'NVIDIA H20', note: 'GPU inference pool', minutes: 125 },
] as const;

// This module replaces the service only in the screenshot build. No SSH config,
// collectors, timers or real subscriptions are used by this backend.
export class MonitorService implements Pick<ProductionService, keyof ProductionService> {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.emitter.event;
  private readonly records: HostRecord[] = hosts.map((spec, index): HostRecord => {
    const isGpu = spec.type === 'gpu';
    const activity = {
      state: spec.idle ? 'idle' : 'busy',
      refreshing: false, idleStreak: 1, idleNotified: false, stale: false,
    } as const;
    const snapshot = { partial: false, collectedAt: CAPTURE_TIME, durationMs: 120 };
    const devices = Array.from({ length: 8 }, (_, id) => {
      const idle = id < spec.idle;
      return {
        model: spec.model, health: 'OK' as const,
        utilizationPercent: idle || (isGpu && id === 7) ? 0 : 76 + id,
        temperatureC: idle ? 37 : 62, powerW: idle ? 85 : 287,
        processCount: idle ? 0 : 1,
        processes: idle ? [] : [{ pid: String(12000 + id), name: 'python', memoryMb: isGpu ? 84000 : 42200 }],
      };
    });
    const containers = isGpu ? ['vllm-gpu-dev'] : ['vllm-ascend-dev', 'benchmark'].slice(0, index === 2 ? 1 : 2);
    return {
      host: {
        alias: spec.alias, hostname: `192.0.2.${index + 10}`, user: 'demo', port: 22,
        identityFiles: [], configPath: '/demo/ssh-config', useAlias: true,
      },
      ...activity, subscribed: index < 2,
      ...(isGpu ? {
        state: 'unsupported',
        gpu: {
          ...activity,
          snapshot: {
            ...snapshot, source: 'nvidia-smi',
            devices: devices.map((device, id) => ({
              ...device, id: 'GPU-00000000-0000-0000-0000-' + String(id + 1).padStart(12, '0'),
              index: id, migEnabled: false,
              memoryUsedMiB: id < spec.idle ? 512 : 85000 + id * 100, memoryTotalMiB: 97871,
            })),
          },
        },
      } : {
        snapshot: {
          ...snapshot, source: 'exporter',
          devices: devices.map((device, id) => ({
            ...device, id: String(id), hbmUsedMb: id < spec.idle ? 512 : 43200 + id * 100, hbmTotalMb: 65536,
          })),
        },
      }),
      devContainers: {
        state: 'ready', refreshing: false, stale: false,
        snapshot: {
          collectedAt: CAPTURE_TIME, durationMs: 80,
          containers: containers.map((name, id) => ({
            id: String(index + 1).repeat(63) + id, isDevContainer: true,
            name, displayName: name, image: isGpu ? 'demo/nvidia:latest' : 'demo/ascend:latest', state: 'running',
            createdAt: '2026-11-08T00:00:00Z', workspaceFolder: `/home/demo/${name}`,
            containerWorkspaceFolder: `/workspaces/${name}`,
          })),
        },
      },
    };
  });

  public constructor(private readonly context: vscode.ExtensionContext) {}

  public async initialize(): Promise<void> {
    await this.context.globalState.update(HOST_PREFERENCES_KEY, Object.fromEntries(
      this.records.map((record, index) => [hostPreferenceKey(record), {
        favorite: index === 0, note: hosts[index]!.note,
      }]),
    ));
    this.emitter.fire();
  }

  public getRecords(): HostRecord[] { return this.records; }
  public getRecord(alias: string): HostRecord | undefined {
    return this.records.find(record => record.host.alias === alias);
  }
  public getHostPreference(alias: string) {
    const record = this.getRecord(alias);
    return record ? readHostPreference(this.context.globalState, record) : { favorite: false, note: '' };
  }

  public getIdleHistory(alias: string, now = CAPTURE_TIME, includeBins = true, type: DeviceType = 'npu'): HostHistoryView {
    const spec = hosts.find(host => host.alias === alias);
    const record = this.getRecord(alias);
    const snapshot = type === 'gpu' ? record?.gpu?.snapshot : record?.snapshot;
    if (!spec || !snapshot) return { alias, retentionDays: 2, cards: [] };
    const end = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    return {
      alias, retentionDays: 2,
      cards: snapshot.devices.map((device, id) => {
        const idle = id < spec.idle;
        const minutes = spec.minutes + id * 5;
        const stateAt = (index: number): HistoryState => {
          if (idle && index > 191 - Math.ceil(minutes / 15)) return 'idle';
          if (!idle && index >= 184) return 'busy';
          const phase = (index + id * 7) % 37;
          return phase < 16 ? 'busy' : phase < 33 ? 'idle' : (index + id) % 3 ? 'mixed' : 'unknown';
        };
        return {
          id: device.id, ...('index' in device ? { index: device.index } : {}),
          state: idle ? 'idle' : 'busy', observedAt: CAPTURE_TIME,
          idleSince: idle ? CAPTURE_TIME - minutes * 60000 : null,
          bins: includeBins ? Array.from({ length: 192 }, (_, index) =>
            [end - (191 - index) * BUCKET_MS, stateAt(index)] as [number, HistoryState]) : [],
        };
      }),
    };
  }

  public reloadConfig(): Promise<void> { return Promise.resolve(); }
  public restartTimer(): void { /* Screenshot data does not poll. */ }
  public dispose(): void { this.emitter.dispose(); }

  private async rejectCollection(): Promise<never> {
    throw new Error('SSH collection is disabled in README capture.');
  }
  public scanAll: ProductionService['scanAll'] = () => this.rejectCollection();
  public scanAliases: ProductionService['scanAliases'] = () => this.rejectCollection();
  public scanContainerAliases: ProductionService['scanContainerAliases'] = () => this.rejectCollection();
  public refreshAliases: ProductionService['refreshAliases'] = () => this.rejectCollection();
  public subscribe: ProductionService['subscribe'] = () => this.rejectCollection();
  public unsubscribe: ProductionService['unsubscribe'] = () => this.rejectCollection();
}
