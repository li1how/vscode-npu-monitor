import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { GpuCollector } from '../../src/gpu/collector.js';
import { evaluateGpuSnapshot, gpuActivity } from '../../src/gpu/idle.js';
import { parseNvidiaSmi } from '../../src/gpu/nvidiaSmi.js';
import { SshExecutionError } from '../../src/ssh/runner.js';
import { makeHost, makeSettings } from '../helpers/fixtures.js';

const processInfo = '<process_info><pid>100</pid><process_name>worker &amp; helper</process_name><used_memory>90399 MiB</used_memory></process_info>';

function xml(processContent?: string): string {
  return '<?xml version="1.0"?>\n<!DOCTYPE nvidia_smi_log SYSTEM "nvsmi_device_v13.dtd">\n' +
    '<nvidia_smi_log><attached_gpus>1</attached_gpus><gpu id="00000000:17:00.0">' +
    '<product_name>NVIDIA H20</product_name><uuid>GPU-00000000-0000-0000-0000-000000000001</uuid>' +
    '<fb_memory_usage><total>97871 MiB</total><used>90399 MiB</used></fb_memory_usage>' +
    '<utilization><gpu_util>0 %</gpu_util></utilization><temperature><gpu_temp>39 C</gpu_temp></temperature>' +
    '<gpu_power_readings><instant_power_draw>123.87 W</instant_power_draw></gpu_power_readings>' +
    '<mig_mode><current_mig>Disabled</current_mig></mig_mode><gpu_recovery_action>None</gpu_recovery_action>' +
    (processContent === undefined ? '' : '<processes>' + processContent + '</processes>') +
    '</gpu></nvidia_smi_log>';
}

function response(payload: string, status = '0') {
  return { stdout: 'Remote login banner\n__NPU_MONITOR_GPU_BEGIN__\n' + payload +
    '\n__NPU_MONITOR_GPU_EXIT__' + status + '\n', stderr: '' };
}

describe('NVIDIA GPU collection', () => {
  it('reads the XML metrics and process list through one command', async () => {
    const run = vi.fn().mockResolvedValue(response(xml(processInfo)));
    const collector = new GpuCollector({ run }, makeSettings());
    const result = await collector.scan(makeHost());
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toContain('nvidia-smi -q -x');
    expect(result.snapshot?.devices).toEqual([expect.objectContaining({
      id: 'GPU-00000000-0000-0000-0000-000000000001', index: 0, model: 'NVIDIA H20', health: 'OK',
      utilizationPercent: 0, memoryUsedMiB: 90399, memoryTotalMiB: 97871, temperatureC: 39, powerW: 123.87,
      migEnabled: false, processCount: 1, processes: [{ pid: '100', name: 'worker & helper', memoryMb: 90399 }],
    })]);
    expect(evaluateGpuSnapshot(result.snapshot!, makeSettings({ idleRequireNoProcesses: true }))).toBe('busy');
  });

  it.skipIf(process.platform === 'win32' || spawnSync('zsh', ['--version']).status !== 0)(
    'reports both successful and unavailable nvidia-smi commands under zsh', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gpu-zsh-'));
      try {
        const collector = new GpuCollector({ run: async (_host, command) => {
          const { stdout, stderr } = spawnSync('zsh', ['-f', '-c', 'export PATH="$GPU_TEST_COMMAND_PATH"\n' + command], {
            encoding: 'utf8', env: { ...process.env, GPU_TEST_COMMAND_PATH: dir },
          });
          return { stdout, stderr };
        } }, makeSettings());
        expect(await collector.scan(makeHost())).toEqual({ state: 'unsupported' });
        writeFileSync(join(dir, 'nvidia-smi'), `#!/bin/sh\nprintf '%s\\n' '${xml('')}'\n`, { mode: 0o700 });
        expect((await collector.scan(makeHost())).snapshot?.devices).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('distinguishes zero processes, unknown processes, MIG, and recovery actions', () => {
    const settings = makeSettings({ idleRequireNoProcesses: true });
    const card = parseNvidiaSmi(xml(''))[0]!;
    expect(card.processCount).toBe(0);
    expect(gpuActivity(card, settings)).toBe('idle');
    for (const content of [undefined, 'N/A', 'Unidentified processes found', '<process_info/>']) {
      const unknown = parseNvidiaSmi(xml(content))[0]!;
      expect(unknown.processCount).toBeUndefined();
      expect(gpuActivity(unknown, settings)).toBe('unknown');
    }
    expect(gpuActivity({ ...card, migEnabled: true }, settings)).toBe('unknown');
    expect(gpuActivity({ ...card, health: 'ERROR' }, settings)).toBe('unknown');
    expect(gpuActivity({ ...card, utilizationPercent: undefined }, settings)).toBe('unknown');
  });

  it('reports a GPU fault even when another card is idle', () => {
    const settings = makeSettings({ idleScope: 'anyCard' });
    const idle = parseNvidiaSmi(xml(''))[0]!;
    const faulty = { ...idle, id: 'GPU-abcd', index: 1, health: 'ERROR' as const };
    expect(gpuActivity(idle, settings)).toBe('idle');
    expect(evaluateGpuSnapshot({
      source: 'nvidia-smi', devices: [idle, faulty], partial: false, collectedAt: 0, durationMs: 0,
    }, settings)).toBe('unhealthy');
  });

  it('separates missing commands, no devices, driver errors, malformed responses, and timeouts', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce(response('', 'missing'))
      .mockResolvedValueOnce(response('No devices were found', '6'))
      .mockResolvedValueOnce(response('Driver/library version mismatch', '9'))
      .mockResolvedValueOnce(response(xml('').replace('</gpu>', '')))
      .mockResolvedValueOnce(response('', '124'))
      .mockRejectedValueOnce(new SshExecutionError('unreachable', 'Connection refused', ''));
    const collector = new GpuCollector({ run }, makeSettings());
    const host = makeHost();
    expect(await collector.scan(host)).toEqual({ state: 'unsupported' });
    expect(await collector.scan(host)).toMatchObject({ state: 'unsupported', snapshot: { devices: [] } });
    expect(await collector.scan(host)).toMatchObject({ state: 'error', error: 'Driver/library version mismatch' });
    expect(await collector.scan(host)).toMatchObject({ state: 'error' });
    expect(await collector.scan(host)).toMatchObject({ state: 'timeout' });
    expect(await collector.scan(host)).toMatchObject({ state: 'unreachable' });
  });
});
