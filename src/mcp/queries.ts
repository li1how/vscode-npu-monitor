import { filterContainers } from '../containers/filter.js';
import { currentAcceleratorState } from '../npu/current.js';
import { npuMaxAgeMs } from '../npu/freshness.js';
import { normalizeNpuModel } from '../npu/model.js';
import { DEVICE_TYPES } from '../types.js';
import type {
  DevContainer, DeviceType, GpuDevice, HostRecord, HostState, MonitorSettings, NpuDevice, NpuProcess, RefreshScope,
} from '../types.js';
import { bounded, QueryError, type QueryResult, type SnapshotPages } from './results.js';
import type { MonitorMcpService, MonitorReader } from './types.js';

export const SECTIONS = ['summary', 'devices', 'processes', 'containers', 'container', 'connection'] as const;
export type Section = typeof SECTIONS[number];
export interface PageInput { limit: number; cursor?: string }
export interface DevicePageInput extends PageInput { deviceType?: DeviceType }
export interface HostQuery extends DevicePageInput {
  query?: string; model?: string; minIdleCards?: number; minIdleSeconds?: number;
  state?: HostState; favorite?: boolean; subscribed?: boolean;
  sort: 'name' | 'idleCards' | 'idleDuration';
}
export interface InspectQuery extends DevicePageInput {
  host: string; section: Section; deviceId?: string; query?: string; containerId?: string;
}

export function queryKey<T extends PageInput>(tool: string, input: T): string {
  const conditions = Object.entries(input).filter(([key]) => key !== 'cursor' && key !== 'limit')
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([tool, conditions]);
}

function observation(collectedAt: number | undefined, stale: boolean, now: number, ttl?: number) {
  return {
    collectedAt: collectedAt ?? null, stale,
    ageSeconds: collectedAt === undefined ? null : Math.max(0, now - collectedAt) / 1000,
    validUntil: collectedAt === undefined || ttl === undefined ? null : collectedAt + ttl,
    outdated: ttl === undefined ? null : collectedAt === undefined || now < collectedAt || now - collectedAt > ttl,
  };
}

export function visibleContainers(record: HostRecord, settings: MonitorSettings): DevContainer[] {
  return settings.devContainersEnabled ? filterContainers(record.devContainers?.snapshot?.containers ?? [], settings) : [];
}

export function freshness(record: HostRecord, settings: MonitorSettings, now: number) {
  return {
    npu: observation(record.snapshot?.collectedAt, record.stale, now, npuMaxAgeMs(settings)),
    gpu: observation(record.gpu?.snapshot?.collectedAt, record.gpu?.stale ?? false, now, npuMaxAgeMs(settings)),
    containers: observation(record.devContainers?.snapshot?.collectedAt, record.devContainers?.stale ?? false, now),
  };
}

function acceleratorSummary(service: MonitorReader, record: HostRecord, settings: MonitorSettings, now: number, type: DeviceType) {
  const accelerator = type === 'gpu' ? record.gpu : record;
  const current = currentAcceleratorState(accelerator, service.getIdleHistory(record.host.alias, now, false, type), settings, now);
  return {
    state: accelerator?.state ?? 'unknown', refreshing: accelerator?.refreshing ?? false,
    deviceCount: accelerator?.snapshot?.devices.length ?? null,
    idleDevices: current.idleCount, longestIdleSeconds: current.longestIdleMs === null ? null : current.longestIdleMs / 1000,
  };
}

function devicesOf(record: HostRecord, type: DeviceType): readonly (NpuDevice | GpuDevice)[] {
  return (type === 'gpu' ? record.gpu?.snapshot : record.snapshot)?.devices ?? [];
}

export function hostSummary(service: MonitorReader, record: HostRecord, settings: MonitorSettings, now: number) {
  const models = [...new Set(DEVICE_TYPES.flatMap(type => devicesOf(record, type).flatMap(device => {
    const model = normalizeNpuModel(device.model);
    return model ? [model] : [];
  })))].sort();
  return {
    host: record.host.alias,
    models: models.slice(0, 50), modelCount: models.length,
    favorite: service.getHostPreference(record.host.alias).favorite, subscribed: record.subscribed,
    npu: acceleratorSummary(service, record, settings, now, 'npu'),
    gpu: acceleratorSummary(service, record, settings, now, 'gpu'),
    containers: { enabled: settings.devContainersEnabled, state: record.devContainers?.state ?? 'unknown',
      refreshing: record.devContainers?.refreshing ?? false, count: visibleContainers(record, settings).length },
    freshness: freshness(record, settings, now),
  };
}

function match(query: string, values: Array<string | undefined>): boolean {
  const text = values.filter(Boolean).join('\n').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}

function containerFields(container: DevContainer): Array<string | undefined> {
  return [container.name, container.displayName, container.image, container.workspaceFolder, container.containerWorkspaceFolder];
}

function natural(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true });
}

export function queryHosts(service: MonitorReader, settings: MonitorSettings, pages: SnapshotPages, input: HostQuery) {
  return pages.page(queryKey('query_hosts', input), input.limit, input.cursor, asOf => {
    const types = input.deviceType ? [input.deviceType] : DEVICE_TYPES;
    const model = input.model?.trim().toLowerCase();
    const sortField = input.sort === 'idleCards' ? 'idleDevices' : 'longestIdleSeconds';
    const rows = service.getRecords().flatMap(record => {
      const summary = hostSummary(service, record, settings, asOf);
      const preference = service.getHostPreference(record.host.alias);
      if (input.favorite !== undefined && preference.favorite !== input.favorite ||
          input.subscribed !== undefined && record.subscribed !== input.subscribed) return [];
      const matchingTypes = types.filter(type => {
        const selected = summary[type];
        const devices = devicesOf(record, type);
        return (!input.deviceType || input.state !== undefined || devices.length > 0) &&
          (input.state === undefined || selected.state === input.state) &&
          (model === undefined || devices.some(device => normalizeNpuModel(device.model)?.toLowerCase() === model)) &&
          (input.minIdleCards === undefined || (selected.idleDevices ?? -1) >= input.minIdleCards) &&
          (input.minIdleSeconds === undefined || (selected.longestIdleSeconds ?? -1) >= input.minIdleSeconds);
      });
      if (!matchingTypes.length) return [];
      const matchedBy: string[] = [];
      let containerMatch: { id: string; name: string; matchedBy: string } | undefined;
      if (input.query) {
        const nodeFields = [record.host.alias, record.host.hostname, preference.note];
        if (match(input.query, nodeFields)) matchedBy.push('host');
        else {
          const container = visibleContainers(record, settings).find(item => match(input.query!, [...nodeFields, ...containerFields(item)]));
          if (!container) return [];
          matchedBy.push('container');
          containerMatch = { id: container.id, name: container.displayName ?? container.name, matchedBy: 'name/image/workspace' };
        }
      }
      for (const field of ['deviceType', 'model', 'minIdleCards', 'minIdleSeconds', 'state', 'favorite', 'subscribed'] as const) {
        if (input[field] !== undefined) matchedBy.push(field);
      }
      return [{ row: { ...summary, matchedBy, ...(containerMatch ? { containerMatch } : {}) },
        rank: Math.max(...matchingTypes.map(type => summary[type][sortField] ?? -1)) }];
    }).sort((a, b) => {
      return (input.sort === 'name' ? 0 : b.rank - a.rank) || natural(a.row.host, b.row.host);
    });
    return { data: { totalHosts: service.getRecords().length }, rows: rows.map(item => item.row), field: 'hosts' };
  });
}

export function overview(service: MonitorReader, settings: MonitorSettings, pages: SnapshotPages, input: DevicePageInput) {
  return pages.page(queryKey('get_overview', input), input.limit, input.cursor, asOf => {
    const records = service.getRecords();
    const models = new Map<string, { deviceType: DeviceType; model: string | null; hosts: number; devices: number }>();
    const npu = { deviceCount: 0, observedHosts: 0, freshHosts: 0, idleHosts: 0, idleDevices: 0, confirmedBusyHosts: 0, unknownHosts: 0, errorHosts: 0 };
    const gpu = { ...npu };
    const containers = { enabled: settings.devContainersEnabled, observedHosts: 0, staleHosts: 0, errorHosts: 0, count: 0 };
    for (const record of records) {
      const summary = hostSummary(service, record, settings, asOf);
      for (const type of DEVICE_TYPES) {
        const totals = type === 'gpu' ? gpu : npu;
        const { deviceCount, state, idleDevices } = summary[type];
        const observed = type === 'npu' ? deviceCount !== null : Boolean(deviceCount);
        totals.deviceCount += deviceCount ?? 0;
        if (observed) totals.observedHosts++;
        if (observed && !summary.freshness[type].outdated && !summary.freshness[type].stale) totals.freshHosts++;
        if (idleDevices === null) totals.unknownHosts++;
        else if (idleDevices > 0) { totals.idleHosts++; totals.idleDevices += idleDevices; }
        else totals.confirmedBusyHosts++;
        if (!['idle', 'busy', 'unknown', 'refreshing'].includes(state) && (state !== 'unsupported' || observed)) {
          totals.errorHosts++;
        }
        if (!input.deviceType || type === input.deviceType) {
          const counts = new Map<string | null, number>();
          for (const device of devicesOf(record, type)) {
            const model = normalizeNpuModel(device.model) ?? null;
            counts.set(model, (counts.get(model) ?? 0) + 1);
          }
          for (const [model, count] of counts) {
            const key = JSON.stringify([type, model]);
            const entry = models.get(key) ?? { deviceType: type, model, hosts: 0, devices: 0 };
            entry.hosts++;
            entry.devices += count;
            models.set(key, entry);
          }
        }
      }
      if (settings.devContainersEnabled) {
        if (record.devContainers?.snapshot) containers.observedHosts++;
        if (record.devContainers?.stale) containers.staleHosts++;
        if (record.devContainers && !['ready', 'unknown', 'refreshing'].includes(record.devContainers.state)) containers.errorHosts++;
        containers.count += summary.containers.count;
      }
    }
    return { data: { totalHosts: records.length, npu, gpu, containers }, field: 'models',
      rows: [...models.values()].sort((a, b) => natural(a.model ?? '', b.model ?? '') || natural(a.deviceType, b.deviceType)) };
  });
}

function requireHost(service: MonitorReader, host: string): HostRecord {
  const record = service.getRecord(host);
  if (!record) throw new QueryError('UNKNOWN_HOST', 'Unknown SSH alias.');
  return record;
}

type InspectionFreshness = ReturnType<typeof freshness>['npu'];
type DeviceFreshness = Pick<ReturnType<typeof freshness>, DeviceType>;
type DeviceInspection<Device> = Omit<Device, 'processes' | 'model' | 'processCount'> & {
  deviceType: DeviceType; model: string | null; processCount: number | null;
};
type InspectionData = {
  summary: { summary: ReturnType<typeof hostSummary> & {
    note: string; npuError: string | null; gpuError: string | null; containerError: string | null; sections: Section[];
  } };
  connection: { host: string; connection: { alias: string; hostname: string; user: string | null; port: number; sshConfig: string } };
  container: { host: string; freshness: InspectionFreshness; container: DevContainer };
  devices: { host: string; freshness: DeviceFreshness;
    devices: Array<DeviceInspection<NpuDevice> | DeviceInspection<GpuDevice>> };
  processes: { host: string; freshness: DeviceFreshness; processCoverageComplete?: boolean;
    processes: Array<NpuProcess & { deviceId: string; deviceType: DeviceType }> };
  containers: { host: string; freshness: InspectionFreshness;
    containers: Array<Pick<DevContainer, 'id' | 'name' | 'state' | 'image'> & { displayName: string | null }> };
};

export function inspectHost<Selected extends Section>(
  service: MonitorReader, settings: MonitorSettings, pages: SnapshotPages, input: InspectQuery & { section: Selected },
): QueryResult<InspectionData[Selected]>;
export function inspectHost(service: MonitorReader, settings: MonitorSettings, pages: SnapshotPages, input: InspectQuery): QueryResult {
  if (input.deviceId !== undefined && input.section !== 'processes' ||
      input.query !== undefined && input.section !== 'containers' ||
      input.containerId !== undefined && input.section !== 'container' ||
      input.section === 'container' && !input.containerId) {
    throw new QueryError('INVALID_SECTION_ARGUMENT', 'Use deviceId with processes, query with containers, and containerId with container.');
  }
  if (['summary', 'container', 'connection'].includes(input.section)) {
    if (input.cursor) throw new QueryError('INVALID_CURSOR', 'This section has no continuation.');
    const record = requireHost(service, input.host);
    const asOf = Date.now();
    let data: InspectionData['summary' | 'connection' | 'container'];
    if (input.section === 'summary') {
      data = { summary: { ...hostSummary(service, record, settings, asOf),
        note: service.getHostPreference(input.host).note,
        npuError: record.error ?? null, gpuError: record.gpu?.error ?? null, containerError: record.devContainers?.error ?? null,
        sections: [...SECTIONS] } };
    } else if (input.section === 'connection') {
      data = { host: input.host, connection: { alias: record.host.alias, hostname: record.host.hostname,
        user: record.host.user ?? null, port: record.host.port ?? 22, sshConfig: record.host.configPath } };
    } else {
      const container = visibleContainers(record, settings).find(item => item.id === input.containerId);
      if (!container) throw new QueryError('UNKNOWN_CONTAINER', 'Container is not in the configured visible cache.');
      data = { host: input.host, freshness: freshness(record, settings, asOf).containers, container };
    }
    return bounded({ asOf, data });
  }
  return pages.page(queryKey('inspect_host', input), input.limit, input.cursor, asOf => {
    const record = requireHost(service, input.host);
    const types = input.deviceType ? [input.deviceType] : DEVICE_TYPES;
    const devices = types.flatMap(deviceType => devicesOf(record, deviceType).map(device => ({ deviceType, device })));
    let processCoverageComplete: boolean | undefined;
    let rows: Array<InspectionData['devices']['devices'][number] |
      InspectionData['processes']['processes'][number] | InspectionData['containers']['containers'][number]>;
    if (input.section === 'devices') {
      rows = devices.map(({ deviceType, device: { processes, ...device } }) => ({
        ...device, deviceType, model: normalizeNpuModel(device.model) ?? null,
        processCount: device.processCount ?? (deviceType === 'gpu' ? null : processes.length),
      }));
    } else if (input.section === 'processes') {
      if (input.deviceId !== undefined && !devices.some(({ device }) => device.id === input.deviceId)) {
        throw new QueryError('UNKNOWN_CARD', 'Unknown card ID.');
      }
      const selected = devices.filter(({ device }) => input.deviceId === undefined || device.id === input.deviceId);
      const gpus = selected.filter(({ deviceType }) => deviceType === 'gpu');
      if (gpus.length || input.deviceType === 'gpu') {
        processCoverageComplete = Boolean(record.gpu?.snapshot) && gpus.every(({ device }) => device.processCount !== undefined);
      }
      rows = selected.flatMap(({ deviceType, device }) => device.processes.map(process => ({
        deviceId: device.id, deviceType, ...process,
      })));
    } else {
      rows = visibleContainers(record, settings).filter(container => !input.query || match(input.query, containerFields(container)))
        .map(container => ({ id: container.id, name: container.name, displayName: container.displayName ?? null,
          state: container.state, image: container.image }));
    }
    const { containers, ...deviceFreshness } = freshness(record, settings, asOf);
    return { data: { host: input.host, freshness: input.section === 'containers' ? containers : deviceFreshness,
      ...(processCoverageComplete === undefined ? {} : { processCoverageComplete }) },
      field: input.section, rows };
  });
}

export async function refreshHosts(service: MonitorMcpService, settings: MonitorSettings, pages: SnapshotPages,
  input: PageInput & { hosts: string[]; scope: RefreshScope }) {
  const hosts = [...new Set(input.hosts)];
  const key = queryKey('refresh_hosts', { ...input, hosts });
  if (!input.cursor && hosts.some(host => !service.getRecord(host) || service.getRecord(host)?.state === 'missingConfig')) {
    throw new QueryError('UNKNOWN_HOST', 'Unknown or unavailable SSH alias.');
  }
  const includeContainers = input.scope === 'containers' || input.scope === 'all' && settings.devContainersEnabled;
  if (!input.cursor && input.scope === 'containers' && !settings.devContainersEnabled) {
    throw new QueryError('CONTAINERS_DISABLED', 'Container monitoring is disabled.');
  }
  if (!input.cursor) await service.refreshAliases(hosts, input.scope);
  return pages.page(key, input.limit, input.cursor, () => {
    if (input.cursor) throw new QueryError('CURSOR_EXPIRED', 'Repeat refresh without a cursor.');
    return {
      data: { scope: input.scope }, field: 'hosts',
      rows: hosts.map(host => {
        const record = service.getRecord(host);
        if (!record) return { host, error: 'Host removed' };
        const outcome = (state: string, collectedAt: number | undefined, stale: boolean) => ({
          state, collectedAt: collectedAt ?? null, success: !stale && ['idle', 'busy', 'partial', 'unhealthy', 'ready'].includes(state),
        });
        return { host,
          ...(input.scope !== 'containers' ? {
            npu: outcome(record.state, record.snapshot?.collectedAt, record.stale),
            gpu: {
              ...outcome(record.gpu?.state ?? 'unknown', record.gpu?.snapshot?.collectedAt, record.gpu?.stale ?? false),
              success: Boolean(record.gpu?.snapshot && !record.gpu.stale),
            },
          } : {}),
          ...(includeContainers ? { containers: outcome(record.devContainers?.state ?? 'unknown', record.devContainers?.snapshot?.collectedAt, record.devContainers?.stale ?? false) } : {}),
        };
      }),
    };
  });
}
