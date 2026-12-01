import type { GpuDevice, GpuSnapshot, HostState, MonitorSettings } from '../types.js';

export function gpuActivity(device: GpuDevice, settings: MonitorSettings): 'idle' | 'busy' | 'unknown' {
  if (device.migEnabled || device.health === 'ERROR') return 'unknown';
  const utilization = device.utilizationPercent;
  if (utilization !== undefined && utilization > settings.idleUtilizationThresholdPercent ||
      settings.idleRequireNoProcesses && (device.processes.length > 0 || (device.processCount ?? 0) > 0)) {
    return 'busy';
  }
  if (utilization === undefined || settings.idleRequireNoProcesses && device.processCount !== 0) {
    return 'unknown';
  }
  return 'idle';
}

export function evaluateGpuSnapshot(snapshot: GpuSnapshot, settings: MonitorSettings): HostState {
  if (snapshot.devices.length === 0) return 'unsupported';
  if (snapshot.devices.some(device => device.health === 'ERROR')) return 'unhealthy';
  const states = snapshot.devices.map(device => gpuActivity(device, settings));
  const idle = settings.idleScope === 'allCards'
    ? states.every(state => state === 'idle') : states.includes('idle');
  if (idle) return 'idle';
  if (states.includes('unknown')) return 'partial';
  return 'busy';
}
