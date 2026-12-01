import { parseXml, XmlCdata, XmlElement, XmlText } from '@rgrove/parse-xml';

import type { GpuDevice, DeviceProcess } from '../types.js';

function elements(node: XmlElement, name: string): XmlElement[] {
  return node.children.filter((child): child is XmlElement => child instanceof XmlElement && child.name === name);
}

function field(node: XmlElement, ...path: string[]): string | undefined {
  let child: XmlElement | undefined = node;
  for (const name of path) {
    child = child && elements(child, name)[0];
  }
  const value = child?.text.trim();
  return value && !/^\[?(N\/A|Not Supported|Insufficient Permissions|Unknown Error)\]?$/i.test(value)
    ? value : undefined;
}

function measure(value: string | undefined, unit: string): number | undefined {
  if (!value?.endsWith(unit)) return undefined;
  const number = value.slice(0, -unit.length).trim();
  return /^-?\d+(?:\.\d+)?$/.test(number) && Number.isFinite(Number(number)) ? Number(number) : undefined;
}

function readProcesses(device: XmlElement): { processes: DeviceProcess[]; processCount?: number } {
  const section = elements(device, 'processes')[0];
  if (!section) return { processes: [] };
  const rows = elements(section, 'process_info');
  const processes = new Map<string, DeviceProcess>();
  let complete = section.children.every(child => child instanceof XmlElement
    ? child.name === 'process_info'
    : !(child instanceof XmlText || child instanceof XmlCdata) || child.text.trim() === '');
  for (const row of rows) {
    const pid = field(row, 'pid');
    if (!pid || !/^[1-9]\d*$/.test(pid)) {
      complete = false;
      continue;
    }
    processes.set(pid, {
      pid,
      name: field(row, 'process_name'),
      memoryMb: measure(field(row, 'used_memory'), 'MiB'),
    });
  }
  return { processes: [...processes.values()], processCount: complete ? processes.size : undefined };
}

export function parseNvidiaSmi(xml: string): GpuDevice[] {
  const root = parseXml(xml, {}).root;
  if (root?.name !== 'nvidia_smi_log') throw new Error('Invalid nvidia-smi XML root.');
  const ids = new Set<string>();
  const devices = elements(root, 'gpu');
  const reportedCount = field(root, 'attached_gpus');
  if (reportedCount !== undefined && Number(reportedCount) !== devices.length) {
    throw new Error('The nvidia-smi GPU count does not match the device list.');
  }
  return devices.map((device, index) => {
    const id = field(device, 'uuid');
    if (!id || !/^GPU-[\da-f-]+$/i.test(id) || ids.has(id.toLowerCase())) {
      throw new Error('Invalid or duplicate NVIDIA GPU UUID.');
    }
    ids.add(id.toLowerCase());
    const recovery = field(device, 'gpu_recovery_action');
    const utilization = measure(field(device, 'utilization', 'gpu_util'), '%');
    return {
      id, index,
      model: field(device, 'product_name'),
      busId: field(device, 'pci', 'pci_bus_id'),
      health: recovery === 'None' ? 'OK' : recovery ? 'ERROR' : 'UNKNOWN',
      utilizationPercent: utilization !== undefined && utilization >= 0 && utilization <= 100 ? utilization : undefined,
      memoryUsedMiB: measure(field(device, 'fb_memory_usage', 'used'), 'MiB'),
      memoryTotalMiB: measure(field(device, 'fb_memory_usage', 'total'), 'MiB'),
      temperatureC: measure(field(device, 'temperature', 'gpu_temp'), 'C'),
      powerW: measure(field(device, 'gpu_power_readings', 'instant_power_draw'), 'W')
        ?? measure(field(device, 'gpu_power_readings', 'power_draw'), 'W')
        ?? measure(field(device, 'power_readings', 'power_draw'), 'W')
        ?? measure(field(device, 'gpu_power_readings', 'average_power_draw'), 'W'),
      migEnabled: field(device, 'mig_mode', 'current_mig') === 'Enabled',
      ...readProcesses(device),
    };
  });
}
