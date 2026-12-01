import type * as vscode from 'vscode';

import { SshExecutionError, type SshRunner } from '../ssh/runner.js';
import type { GpuSnapshot, MonitorSettings, ScanResult, SshHost } from '../types.js';
import { parseNvidiaSmi } from './nvidiaSmi.js';

const GPU_QUERY_TIMEOUT_SECONDS = 10;
const BEGIN = '__NPU_MONITOR_GPU_BEGIN__';
const EXIT = '__NPU_MONITOR_GPU_EXIT__';
const command = [
  'export LC_ALL=C',
  'printf "' + BEGIN + '\\n"',
  'if ! command -v nvidia-smi >/dev/null 2>&1; then',
  '  smi_status=missing',
  'else',
  '  if command -v timeout >/dev/null 2>&1; then',
  '    timeout ' + GPU_QUERY_TIMEOUT_SECONDS + 's nvidia-smi -q -x',
  '  else',
  '    nvidia-smi -q -x',
  '  fi',
  '  smi_status=$?',
  'fi',
  'printf "\\n' + EXIT + '%s\\n" "$smi_status"',
].join('\n');

export class GpuCollector {
  public constructor(
    private readonly runner: Pick<SshRunner, 'run'>,
    private readonly settings: Pick<MonitorSettings, 'connectTimeoutSeconds'>,
  ) {}

  public async scan(host: SshHost, token?: vscode.CancellationToken): Promise<ScanResult<GpuSnapshot>> {
    const startedAt = Date.now();
    try {
      const timeout = (this.settings.connectTimeoutSeconds + GPU_QUERY_TIMEOUT_SECONDS + 3) * 1000;
      const { stdout, stderr } = await this.runner.run(host, command, timeout, token);
      const lines = stdout.split(/\r?\n/);
      const begin = lines.indexOf(BEGIN);
      const end = lines.findIndex((line, index) => index > begin && line.startsWith(EXIT));
      if (begin < 0 || end <= begin) throw new Error('Incomplete nvidia-smi response.');
      const status = lines[end]!.slice(EXIT.length);
      if (status === 'missing') return { state: 'unsupported' };
      if (status === '124') return { state: 'timeout', error: 'nvidia-smi timed out.' };
      const output = lines.slice(begin + 1, end).join('\n').trim();
      const empty = [output, stderr.trim()].some(value => /^No devices were found[.!]?$/i.test(value));
      if (status !== '0' && !empty) {
        return { state: 'error', error: (stderr.trim() || output || 'nvidia-smi exited with code ' + status).slice(0, 512) };
      }
      const devices = empty ? [] : parseNvidiaSmi(output);
      const collectedAt = Date.now();
      return {
        state: devices.length ? 'unknown' : 'unsupported',
        snapshot: { source: 'nvidia-smi', devices, partial: false, collectedAt, durationMs: collectedAt - startedAt },
      };
    } catch (error) {
      if (error instanceof SshExecutionError) return { state: error.kind, error: error.message };
      // Parser errors may include excerpts from process names or other unused XML fields.
      return { state: 'error', error: 'Invalid or incomplete nvidia-smi response.' };
    }
  }
}
