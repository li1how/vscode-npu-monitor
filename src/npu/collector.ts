import type * as vscode from 'vscode';

import { parseNpuSmiInfo } from './parsers/npuSmi.js';
import { parsePrometheusMetrics } from './parsers/prometheus.js';
import { SshExecutionError } from '../ssh/runner.js';
import type { SshRunner } from '../ssh/runner.js';
import type {
  HostSnapshot,
  MonitorSettings,
  ScanResult,
  SshHost,
} from '../types.js';

const SOURCE_MARKER = '__NPU_MONITOR_SOURCE__';
const DATA_BEGIN = '__NPU_MONITOR_DATA_BEGIN__';
const DATA_END = '__NPU_MONITOR_DATA_END__';
const FIND_NPU_SMI = 'npu_smi_path="$(command -v npu-smi 2>/dev/null || true)"';

function collectNpuSmi(timeoutSeconds: number): string {
  const timeout = Math.max(1, Math.floor(timeoutSeconds));
  return [
    'if [ -z "$npu_smi_path" ]; then',
    '  printf "' + SOURCE_MARKER + 'none\\n' + DATA_BEGIN + '\\nnpu-smi was not found.\\n' + DATA_END + '\\n"',
    '  exit 0',
    'fi',
    'if command -v timeout >/dev/null 2>&1; then',
    '  npu_output="$(timeout ' + timeout + 's "$npu_smi_path" info 2>&1)"',
    'else',
    '  npu_output="$("$npu_smi_path" info 2>&1)"',
    'fi',
    'smi_exit=$?',
    'if [ "$smi_exit" -ne 0 ]; then npu_output=""; fi',
    'printf "' + SOURCE_MARKER + 'npu-smi|%s\\n' + DATA_BEGIN + '\\n%s\\n' + DATA_END + '\\n" "$smi_exit" "$npu_output"',
  ].join('\n');
}

export function buildRemoteScanCommand(settings: MonitorSettings): string {
  const probeTimeout = Math.max(1, Math.floor(settings.exporterProbeTimeoutSeconds));
  const lines = [
    'export LC_ALL=C',
    'exporter_lines="$(ps -eo pid=,comm=,args= 2>/dev/null | awk \'$2=="npu-exporter" || $2=="npu_exporter"\')"',
    FIND_NPU_SMI,
    'printf "__NPU_MONITOR_CAPS_BEGIN__\\n%s\\n__NPU_MONITOR_NPU_SMI__%s\\n__NPU_MONITOR_CAPS_END__\\n" "$exporter_lines" "$npu_smi_path"',
    'endpoints="$(printf \'%s\\n\' "$exporter_lines" | awk \'{ ip="127.0.0.1"; port=""; for(i=3;i<=NF;i++){ token=$i; if(token ~ /^--?ip=/){ sub(/^--?ip=/,"",token); ip=token } else if((token=="-ip" || token=="--ip") && i<NF){ ip=$(i+1) } if(token ~ /^--?port=/){ sub(/^--?port=/,"",token); port=token } else if((token=="-port" || token=="--port") && i<NF){ port=$(i+1) } } if(port ~ /^[0-9]+$/ && port>0 && port<65536){ priority=2; connect_ip=ip; if(ip=="127.0.0.1" || ip=="localhost"){ priority=0 } else if(ip=="0.0.0.0" || ip=="::" || ip=="*"){ priority=1; connect_ip="127.0.0.1" } print priority "|" connect_ip "|" port } }\' | sort -t"|" -k1,1n -u | head -n 2)"',
    'if [ -n "$endpoints" ] && command -v curl >/dev/null 2>&1; then',
    '  probe_started="$(date +%s)"',
    '  while IFS= read -r endpoint; do',
    '    now="$(date +%s)"',
    '    remaining=$(( ' + probeTimeout + ' - now + probe_started ))',
    '    if [ "$remaining" -le 0 ]; then break; fi',
    '    rest="${endpoint#*|}"; connect_ip="${rest%%|*}"; port="${rest##*|}"',
    '    url="http://${connect_ip}:${port}/metrics"',
    '    metrics="$(curl -fsS --connect-timeout 1 --max-time "$remaining" "$url" 2>/dev/null || true)"',
    '    if printf \'%s\\n\' "$metrics" | grep -q "^npu_chip_info_health_status{" && printf \'%s\\n\' "$metrics" | grep -Eq "^npu_chip_info_(overall_)?utilization{" && printf \'%s\\n\' "$metrics" | grep -q "^npu_chip_info_process_info_num{"; then',
    '      printf "' + SOURCE_MARKER + 'exporter|%s\\n' + DATA_BEGIN + '\\n%s\\n' + DATA_END + '\\n" "$url" "$metrics"',
    '      exit 0',
    '    fi',
    '  done <<NPU_MONITOR_EXPORTER_ENDPOINTS',
    '$endpoints',
    'NPU_MONITOR_EXPORTER_ENDPOINTS',
    'fi',
    collectNpuSmi(settings.npuSmiTimeoutSeconds),
  ];
  return lines.join('\n');
}

interface RemoteEnvelope {
  source: 'exporter' | 'npu-smi' | 'none';
  endpoint?: string;
  data: string;
}

export function parseRemoteEnvelope(stdout: string): RemoteEnvelope {
  const sourceLine = stdout.split(/\r?\n/).find(line => line.startsWith(SOURCE_MARKER));
  if (!sourceLine) {
    throw new Error('Remote scan output did not contain a source marker.');
  }
  const sourceValue = sourceLine.slice(SOURCE_MARKER.length);
  const separator = sourceValue.indexOf('|');
  const sourceText = separator >= 0 ? sourceValue.slice(0, separator) : sourceValue;
  const detail = separator >= 0 ? sourceValue.slice(separator + 1) : undefined;
  if (sourceText !== 'exporter' && sourceText !== 'npu-smi' && sourceText !== 'none') {
    throw new Error('Remote scan reported an unknown source: ' + sourceText);
  }
  const begin = stdout.indexOf(DATA_BEGIN);
  const end = stdout.indexOf(DATA_END, begin + DATA_BEGIN.length);
  if (begin < 0 || end < 0) {
    throw new Error('Remote scan output did not contain a complete data section.');
  }
  if (sourceText === 'npu-smi' && detail !== undefined && detail !== '0') {
    if (detail === '124') throw new SshExecutionError('timeout', 'npu-smi info timed out.', '');
    throw new Error('npu-smi info exited with code ' + detail + '.');
  }
  const data = stdout.slice(begin + DATA_BEGIN.length, end)
    .replace(/^\r?\n/, '')
    .trimEnd();
  return {
    source: sourceText,
    endpoint: sourceText === 'exporter' ? detail : undefined,
    data,
  };
}

export class NpuCollector {
  public constructor(
    private readonly runner: Pick<SshRunner, 'run'>,
    private readonly settings: MonitorSettings,
    private readonly log: (message: string) => void,
  ) {}

  public async scan(
    host: SshHost,
    cancellationToken?: vscode.CancellationToken,
  ): Promise<ScanResult> {
    const startedAt = Date.now();
    const totalTimeoutMs = (
      this.settings.connectTimeoutSeconds +
      this.settings.exporterProbeTimeoutSeconds +
      this.settings.npuSmiTimeoutSeconds +
      5
    ) * 1000;
    try {
      const result = await this.runner.run(
        host,
        buildRemoteScanCommand(this.settings),
        totalTimeoutMs,
        cancellationToken,
      );
      let envelope = parseRemoteEnvelope(result.stdout);
      if (envelope.source === 'none') {
        return { state: 'unsupported', error: envelope.data };
      }

      let parsed: ReturnType<typeof parsePrometheusMetrics>;
      if (envelope.source === 'exporter') {
        try {
          parsed = parsePrometheusMetrics(envelope.data);
        } catch (error) {
          this.log(host.alias + ': Exporter parsing failed, falling back to npu-smi: ' +
            (error instanceof Error ? error.message : String(error)));
          const fallback = await this.runner.run(
            host,
            ['export LC_ALL=C', FIND_NPU_SMI, collectNpuSmi(this.settings.npuSmiTimeoutSeconds)].join('\n'),
            (this.settings.connectTimeoutSeconds + this.settings.npuSmiTimeoutSeconds + 3) * 1000,
            cancellationToken,
          );
          envelope = parseRemoteEnvelope(fallback.stdout);
          if (envelope.source !== 'npu-smi') {
            return { state: 'unsupported', error: envelope.data };
          }
          parsed = parseNpuSmiInfo(envelope.data);
        }
      } else {
        parsed = parseNpuSmiInfo(envelope.data);
      }

      const snapshot: HostSnapshot = {
        source: envelope.source,
        endpoint: envelope.endpoint,
        devices: parsed.devices,
        partial: parsed.partial,
        collectedAt: Date.now(),
        durationMs: Date.now() - startedAt,
      };
      return { snapshot, state: parsed.partial ? 'partial' : 'unknown' };
    } catch (error) {
      if (error instanceof SshExecutionError) {
        return { state: error.kind, error: error.message };
      }
      return {
        state: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
