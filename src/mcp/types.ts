import type { HostPreference } from '../hostPreferences.js';
import type { HostHistoryView } from '../accelerators/history.js';
import type { DeviceType, HostRecord, RefreshScope } from '../types.js';

export interface MonitorReader {
  getRecords(): HostRecord[];
  getRecord(alias: string): HostRecord | undefined;
  getIdleHistory(alias: string, now?: number, includeBins?: boolean, type?: DeviceType): HostHistoryView;
  getHostPreference(alias: string): HostPreference;
}

export interface MonitorRefresher {
  refreshAliases(aliases: string[], scope: RefreshScope): Promise<void>;
}

export type MonitorMcpService = MonitorReader & MonitorRefresher;
