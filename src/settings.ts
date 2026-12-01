import * as vscode from 'vscode';

import type { MonitorSettings } from './types.js';

function numberSetting(config: vscode.WorkspaceConfiguration, key: string, fallback: number, min: number, max: number): number {
  const value = config.get<number>(key, fallback);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function getSettings(): MonitorSettings {
  const config = vscode.workspace.getConfiguration('npuMonitor');
  const remoteSshConfig = vscode.workspace.getConfiguration('remote.SSH');
  const mode = config.get<string>('containers.filterMode', 'devContainers');
  const paths = config.get<unknown>('containers.workspacePaths', []);
  const workspaceFile = config.get<unknown>('containers.workspaceFile', '');
  return {
    sshConfigPath: config.get<string>('sshConfigPath', '').trim(),
    remoteSshConfigFile: remoteSshConfig.get<string>('configFile', '').trim(),
    knownHostsPath: config.get<string>('knownHostsPath', '').trim(),
    sshExecutablePath: config.get<string>('sshExecutablePath', '').trim(),
    connectTimeoutSeconds: numberSetting(config, 'connectTimeoutSeconds', 8, 1, 60),
    exporterProbeTimeoutSeconds: numberSetting(config, 'exporterProbeTimeoutSeconds', 2, 1, 10),
    npuSmiTimeoutSeconds: numberSetting(config, 'npuSmiTimeoutSeconds', 10, 1, 60),
    maxConcurrentHosts: Math.floor(numberSetting(config, 'maxConcurrentHosts', 8, 1, 32)),
    excludedHosts: config.get<string[]>('excludedHosts', []),
    pollIntervalSeconds: numberSetting(config, 'pollIntervalSeconds', 180, 10, 86400),
    autoRefreshAllHosts: config.get<boolean>('autoRefreshAllHosts', true),
    idleHistoryRetentionDays: Math.floor(numberSetting(config, 'idleHistoryRetentionDays', 7, 1, 30)),
    idleScope: config.get<'allCards' | 'anyCard'>('idleScope', 'anyCard'),
    idleRequireNoProcesses: config.get<boolean>('idleRequireNoProcesses', true),
    idleUtilizationThresholdPercent: numberSetting(config, 'idleUtilizationThresholdPercent', 1, 0, 100),
    idleConsecutiveChecks: Math.floor(numberSetting(config, 'idleConsecutiveChecks', 1, 1, 20)),
    devContainersEnabled: config.get<boolean>('devContainers.enabled', true),
    containerFilterMode: mode === 'all' || mode === 'workspacePaths' ? mode : 'devContainers',
    // Invalid input must not turn a requested path filter into an unfiltered list.
    containerWorkspacePaths: Array.isArray(paths)
      ? paths.map(value => typeof value === 'string' ? value : '') : [''],
    containerWorkspaceFile: typeof workspaceFile === 'string' ? workspaceFile.trim() : String(workspaceFile),
    devContainersTimeoutSeconds: Math.floor(numberSetting(config, 'devContainers.timeoutSeconds', 5, 1, 60)),
  };
}
