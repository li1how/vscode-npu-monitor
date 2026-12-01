export type DataSource = 'exporter' | 'npu-smi';
export const DEVICE_TYPES = ['npu', 'gpu'] as const;
export type DeviceType = typeof DEVICE_TYPES[number];
export type RefreshScope = 'devices' | 'containers' | 'all';

export class RefreshError extends Error {
  public constructor(public readonly code: 'UNKNOWN_HOST' | 'CONTAINERS_DISABLED', message: string) { super(message); }
}

export const HOST_STATES = [
  'unknown', 'refreshing', 'idle', 'busy', 'partial', 'unhealthy', 'unreachable',
  'timeout', 'authError', 'hostKeyError', 'unsupported', 'error', 'missingConfig',
] as const;

export type HostState = typeof HOST_STATES[number];

export interface SshHost {
  alias: string;
  hostname: string;
  user?: string;
  port?: number;
  identityFiles: string[];
  proxyJump?: string;
  configPath: string;
  knownHostsPath?: string;
  useAlias: boolean;
}

export interface DeviceProcess {
  pid: string;
  name?: string;
  memoryMb?: number;
}

export interface AcceleratorDevice {
  id: string;
  model?: string;
  health: 'OK' | 'ERROR' | 'UNKNOWN';
  utilizationPercent?: number;
  temperatureC?: number;
  powerW?: number;
  busId?: string;
  processCount?: number;
  processes: DeviceProcess[];
}

export interface NpuDevice extends AcceleratorDevice {
  hbmUsedMb?: number;
  hbmTotalMb?: number;
}

export interface GpuDevice extends AcceleratorDevice {
  index: number;
  memoryUsedMiB?: number;
  memoryTotalMiB?: number;
  migEnabled: boolean;
}

export interface HostSnapshot<Device = NpuDevice, Source = DataSource> {
  source: Source;
  endpoint?: string;
  devices: Device[];
  partial: boolean;
  collectedAt: number;
  durationMs: number;
}

export type GpuSnapshot = HostSnapshot<GpuDevice, 'nvidia-smi'>;

export interface AcceleratorRecord<Snapshot = HostSnapshot> {
  state: HostState;
  snapshot?: Snapshot;
  refreshing: boolean;
  idleStreak: number;
  idleNotified: boolean;
  stale: boolean;
  error?: string;
}

export interface HostRecord extends AcceleratorRecord {
  host: SshHost;
  subscribed: boolean;
  gpu?: AcceleratorRecord<GpuSnapshot>;
  devContainers?: DevContainerRecord;
}

export interface DevContainer {
  id: string;
  imageId?: string;
  isDevContainer: boolean;
  name: string;
  displayName?: string;
  image: string;
  state: string;
  createdAt: string;
  startedAt?: string;
  workspaceFolder?: string;
  containerWorkspaceFolder?: string;
  containerWorkspaceFile?: string;
  configFile?: string;
}

export type DevContainerState = 'unknown' | 'ready' | 'missingDocker' |
  'permissionDenied' | 'daemonUnavailable' | SshCollectionError;

type SshCollectionError = 'timeout' | 'authError' | 'hostKeyError' | 'unreachable' | 'error';

export interface DevContainerSnapshot {
  containers: DevContainer[];
  collectedAt: number;
  durationMs: number;
}

export interface DevContainerScanResult {
  state: DevContainerState;
  snapshot?: DevContainerSnapshot;
  error?: string;
}

export interface DevContainerRecord extends DevContainerScanResult {
  refreshing: boolean;
  stale: boolean;
}

export interface MonitorSettings {
  sshConfigPath: string;
  remoteSshConfigFile: string;
  knownHostsPath: string;
  sshExecutablePath: string;
  connectTimeoutSeconds: number;
  exporterProbeTimeoutSeconds: number;
  npuSmiTimeoutSeconds: number;
  maxConcurrentHosts: number;
  excludedHosts: string[];
  pollIntervalSeconds: number;
  autoRefreshAllHosts: boolean;
  idleHistoryRetentionDays: number;
  idleScope: 'allCards' | 'anyCard';
  idleRequireNoProcesses: boolean;
  idleUtilizationThresholdPercent: number;
  idleConsecutiveChecks: number;
  devContainersEnabled: boolean;
  devContainersTimeoutSeconds: number;
  containerFilterMode: 'all' | 'devContainers' | 'workspacePaths';
  containerWorkspacePaths: string[];
  containerWorkspaceFile: string;
}

export interface ScanResult<Snapshot = HostSnapshot> {
  snapshot?: Snapshot;
  state: HostState;
  error?: string;
}
