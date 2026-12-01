import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildRemoteScanCommand, NpuCollector, parseRemoteEnvelope } from '../../src/npu/collector.js';
import { SshExecutionError } from '../../src/ssh/runner.js';
import { makeHost, makeSettings } from '../helpers/fixtures.js';

const settings = makeSettings({
  maxConcurrentHosts: 6, pollIntervalSeconds: 60, autoRefreshAllHosts: false,
  idleScope: 'allCards', devContainersEnabled: false,
});

const host = makeHost({ configPath: '/tmp/config', useAlias: false });

const NpuSmiFixture = [
  '+------------------------------------------------------------------------------------------------------------------+',
  '| npu-smi 25.6.rc1.b143                            Version: 25.6.rc1.b143                                          |',
  '+--------+------------------+---------------+----------------------------------------------------------------------+',
  '| NPU ID | Name             | Health        | Power(W)              Temp(C)                  Hugepages-Usage(page) |',
  '|        |                  | Bus-Id        | NPU Util(%)           Memory-Usage(MB)         HBM-Usage(MB)         |',
  '+========+==================+===============+======================================================================+',
  '| 0      | Ascend910        | OK            | 100.0                 40                       0     / 0             |',
  '|        |                  | NA            | 5                     0     / 0                4096 / 65536          |',
  '+========+==================+===============+======================================================================+',
  '| NPU ID                    | Process id    | Process name       | Process memory(MB)    | Process id in container |',
  '+========+==================+===============+======================================================================+',
].join('\n');

const ExporterFixture = [
  'npu_chip_info_health_status{id="0",model_name="Ascend910"} 1',
  'npu_chip_info_overall_utilization{id="0",model_name="Ascend910"} 0',
  'npu_chip_info_hbm_used_memory{id="0",model_name="Ascend910"} 1024',
  'npu_chip_info_hbm_total_memory{id="0",model_name="Ascend910"} 65536',
  'npu_chip_info_process_info_num{id="0",model_name="Ascend910"} 0',
].join('\n');

function makeRunner(responses: Array<{ stdout: string } | Error>): {
  run: () => Promise<{ stdout: string; stderr: string }>;
  callCount: number;
} {
  let callCount = 0;
  return {
    get callCount() { return callCount; },
    async run(): Promise<{ stdout: string; stderr: string }> {
      const response = responses[callCount];
      callCount += 1;
      if (!response) {
        throw new Error('Unexpected runner call');
      }
      if (response instanceof Error) {
        throw response;
      }
      return { stdout: response.stdout, stderr: '' };
    },
  };
}

function wrapInEnvelope(source: string, data: string): string {
  return [
    '__NPU_MONITOR_CAPS_BEGIN__',
    '__NPU_MONITOR_CAPS_END__',
    `__NPU_MONITOR_SOURCE__${source}`,
    '__NPU_MONITOR_DATA_BEGIN__',
    data,
    '__NPU_MONITOR_DATA_END__',
  ].join('\n');
}

describe('NpuCollector scan', () => {
  it('returns a snapshot from npu-smi output', async () => {
    const runner = makeRunner([{ stdout: wrapInEnvelope('npu-smi', NpuSmiFixture) }]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('unknown');
    expect(result.snapshot?.source).toBe('npu-smi');
    expect(result.snapshot?.devices).toHaveLength(1);
    expect(result.snapshot?.devices[0]?.id).toBe('0');
  });

  it('returns a snapshot from exporter output', async () => {
    const runner = makeRunner([{ stdout: wrapInEnvelope('exporter|http://127.0.0.1:8080/metrics', ExporterFixture) }]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('unknown');
    expect(result.snapshot?.source).toBe('exporter');
    expect(result.snapshot?.endpoint).toBe('http://127.0.0.1:8080/metrics');
    expect(result.snapshot?.devices).toHaveLength(1);
  });

  it('returns unsupported state when source is none', async () => {
    const runner = makeRunner([{ stdout: wrapInEnvelope('none', 'No usable NPU tool found.') }]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('unsupported');
    expect(result.snapshot).toBeUndefined();
    expect(result.error).toBe('No usable NPU tool found.');
  });

  it('maps SSH timeout error to timeout state', async () => {
    const runner = makeRunner([new SshExecutionError('timeout', 'Connection timed out', '')]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('timeout');
    expect(result.snapshot).toBeUndefined();
  });

  it('maps SSH auth error to authError state', async () => {
    const runner = makeRunner([new SshExecutionError('authError', 'Permission denied', '')]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('authError');
  });

  it('maps SSH unreachable error to unreachable state', async () => {
    const runner = makeRunner([new SshExecutionError('unreachable', 'No route to host', '')]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('unreachable');
  });

  it('returns error state for unexpected exceptions', async () => {
    const runner = makeRunner([new Error('Unexpected failure')]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('error');
    expect(result.error).toBe('Unexpected failure');
  });

  it.skipIf(process.platform === 'win32').each([
    { path: 'direct', exitCode: 124, state: 'timeout' },
    { path: 'exporter fallback', exitCode: 124, state: 'timeout' },
    { path: 'direct', exitCode: 7, state: 'error' },
    { path: 'exporter fallback', exitCode: 0, state: 'unknown' },
  ])('handles npu-smi exit $exitCode on the $path path', async ({ path, exitCode, state }) => {
    const dir = mkdtempSync(join(tmpdir(), 'npu-smi-exit-'));
    try {
      writeFileSync(join(dir, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      writeFileSync(join(dir, 'npu-smi'), '#!/bin/sh\nprintf "%s\\n" "$NPU_TABLE"\nexit "$NPU_EXIT"\n', { mode: 0o700 });
      const fullTable = readFileSync(join(__dirname, '..', 'fixtures', 'npu-smi-a5.txt'), 'utf8');
      // Both cards have zero utilization. A timeout after the process header hides their workers.
      const truncatedTable = fullTable.slice(0, fullTable.indexOf('| 0 ', fullTable.indexOf('Process id')));
      let firstCall = true;
      const collector = new NpuCollector({ run: async (_host, command) => {
        if (path === 'exporter fallback' && firstCall) {
          firstCall = false;
          return { stdout: wrapInEnvelope('exporter', 'invalid metrics'), stderr: '' };
        }
        const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', command], {
          encoding: 'utf8',
          env: {
            ...process.env, PATH: exitCode === 0 ? dir : dir + delimiter + process.env.PATH,
            NPU_TABLE: exitCode === 0 ? fullTable : truncatedTable, NPU_EXIT: String(exitCode),
          },
        });
        if (status !== 0) throw new Error(stderr);
        return { stdout, stderr };
      } }, settings, () => {});
      const result = await collector.scan(host);
      expect(result.state).toBe(state);
      if (exitCode === 0) {
        expect(result.snapshot?.devices.map(card => card.processCount)).toEqual([1, 1]);
      } else {
        expect(result.snapshot).toBeUndefined();
        expect(result.error).toMatch(exitCode === 124 ? /timed out/i : /code 7/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to npu-smi when exporter parsing fails', async () => {
    const badExporterOutput = wrapInEnvelope('exporter|http://127.0.0.1:9200/metrics', 'not valid prometheus');
    const npuSmiFallbackOutput = wrapInEnvelope('npu-smi', NpuSmiFixture);
    const logs: string[] = [];
    const runner = makeRunner([
      { stdout: badExporterOutput },
      { stdout: npuSmiFallbackOutput },
    ]);
    const collector = new NpuCollector(runner, settings, msg => logs.push(msg));
    const result = await collector.scan(host);
    expect(result.snapshot?.source).toBe('npu-smi');
    expect(logs.some(l => l.includes('Exporter parsing failed'))).toBe(true);
    expect(runner.callCount).toBe(2);
  });

  it('returns partial state when the parsed snapshot is partial', async () => {
    // A minimal A5-format with unknown health → partial result
    const partialSmi = [
      '+--------+------------------+---------------+------+',
      '| NPU ID | Name             | Health        | Info |',
      '+========+==================+===============+======+',
      '| 0      | Ascend910        |               | 0    |',
      '|        |                  | NA            | 0 / 0|',
      '+========+==================+===============+======+',
      '| NPU ID                    | Process id    | Process name       | Process memory(MB)    |',
    ].join('\n');
    const runner = makeRunner([{ stdout: wrapInEnvelope('npu-smi', partialSmi) }]);
    const collector = new NpuCollector(runner, settings, () => { /* noop */ });
    const result = await collector.scan(host);
    expect(result.state).toBe('partial');
    expect(result.snapshot?.partial).toBe(true);
  });
});

describe('NPU scan command and protocol', () => {
  it('uses a cheap exact-name preflight and excludes expensive discovery', () => {
    const command = buildRemoteScanCommand(settings);
    expect(command).toContain('$2=="npu-exporter" || $2=="npu_exporter"');
    expect(command).toContain('command -v npu-smi');
    expect(command).not.toMatch(/systemctl|find \/|docker|kubectl|ss -/);
    expect(command).toContain(' - now + probe_started');
  });

  it.skipIf(process.platform === 'win32')('probes each Exporter candidate without shell word splitting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'npu-exporter-probe-'));
    try {
      const first = 'http://127.0.0.1:19090/metrics';
      const second = 'http://10.0.0.5:19091/metrics';
      const requests = join(dir, 'requests');
      writeFileSync(join(dir, 'ps'), [
        '#!/bin/sh',
        'printf "%s\\n" "1 npu-exporter --ip 127.0.0.1 --port 19090" "2 npu-exporter --ip 10.0.0.5 --port 19091"',
      ].join('\n'), { mode: 0o700 });
      writeFileSync(join(dir, 'curl'), [
        '#!/bin/sh',
        'for arg do url="$arg"; done',
        'printf "%s\\n" "$url" >> "$NPU_PROBE_TEST_REQUESTS"',
        '[ "$url" = "' + second + '" ] || exit 7',
        "printf '%s\\n' '" + ExporterFixture + "'",
      ].join('\n'), { mode: 0o700 });

      const command = buildRemoteScanCommand(settings);
      const shells = [{ executable: '/bin/sh', args: ['-c', 'IFS=\n' + command] }];
      if (spawnSync('zsh', ['--version']).status === 0) {
        shells.push({ executable: 'zsh', args: ['-f', '-c', command] });
      }
      for (const { executable, args } of shells) {
        writeFileSync(requests, '');
        const result = spawnSync(executable, args, {
          encoding: 'utf8',
          env: { ...process.env, PATH: dir + delimiter + process.env.PATH, NPU_PROBE_TEST_REQUESTS: requests },
        });
        expect(result.status, executable).toBe(0);
        expect(readFileSync(requests, 'utf8').trim().split('\n'), executable).toEqual([first, second]);
        expect(parseRemoteEnvelope(result.stdout), executable).toMatchObject({ source: 'exporter', endpoint: second });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses framed remote output', () => {
    const envelope = parseRemoteEnvelope([
      '__NPU_MONITOR_CAPS_BEGIN__',
      '__NPU_MONITOR_CAPS_END__',
      '__NPU_MONITOR_SOURCE__npu-smi',
      '__NPU_MONITOR_DATA_BEGIN__',
      'npu-smi data',
      '__NPU_MONITOR_DATA_END__',
    ].join('\n'));
    expect(envelope).toEqual({
      source: 'npu-smi',
      endpoint: undefined,
      data: 'npu-smi data',
    });
  });

  it('parses exporter source with endpoint URL from remote output', () => {
    const envelope = parseRemoteEnvelope([
      '__NPU_MONITOR_SOURCE__exporter|http://127.0.0.1:8080/metrics',
      '__NPU_MONITOR_DATA_BEGIN__',
      'metrics here',
      '__NPU_MONITOR_DATA_END__',
    ].join('\n'));
    expect(envelope).toEqual({
      source: 'exporter',
      endpoint: 'http://127.0.0.1:8080/metrics',
      data: 'metrics here',
    });
  });

  it('throws when remote output has no source marker', () => {
    expect(() => parseRemoteEnvelope('no marker here')).toThrow(
      'did not contain a source marker',
    );
  });

  it('throws when remote output has an unknown source', () => {
    expect(() => parseRemoteEnvelope([
      '__NPU_MONITOR_SOURCE__badvalue',
      '__NPU_MONITOR_DATA_BEGIN__',
      'data',
      '__NPU_MONITOR_DATA_END__',
    ].join('\n'))).toThrow('unknown source');
  });

  it('throws when remote output has no data section', () => {
    expect(() => parseRemoteEnvelope('__NPU_MONITOR_SOURCE__npu-smi\nno data markers')).toThrow(
      'did not contain a complete data section',
    );
  });
});
