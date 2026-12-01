import * as vscode from 'vscode';

import { acceleratorObservation, currentCardObservation } from '../accelerators/current.js';
import { isObservationCurrent } from '../accelerators/freshness.js';
import { normalizeModelName } from '../accelerators/model.js';
import { filterContainers, invalidWorkspacePathCount } from '../containers/filter.js';
import { devContainerDisplayName } from '../containers/metadata.js';
import type { McpController } from '../mcp/controller.js';
import type { MonitorService } from '../monitorService.js';
import { getSettings } from '../settings.js';
import { DEVICE_TYPES } from '../types.js';
import type { DevContainer, DevContainerState, GpuDevice, HostRecord, HostState, NpuDevice } from '../types.js';
import { McpNode, ContainerNode, DeviceNode, GroupNode, HostNode, StatusNode, type MonitorNode } from './nodes.js';
import { type HostBrowser, isDeviceError, showGpu, showNpu, summarizeAccelerator } from './hostBrowser.js';
import { formatDuration, hostStateText as stateText } from './formatters.js';

type TreeService = Pick<MonitorService, 'getRecords' | 'getIdleHistory' | 'onDidChange'>;
type McpStatus = Pick<McpController, 'state' | 'tooltip'>;
type BrowserView = Pick<HostBrowser, 'records' | 'preference' | 'onDidChange'>;

function visibleContainers(record: HostRecord): DevContainer[] {
  return filterContainers(record.devContainers?.snapshot?.containers ?? [], getSettings());
}

function containerGroupLabel(): string {
  return getSettings().containerFilterMode === 'all' ? vscode.l10n.t('Containers') : 'Dev Containers';
}

function containerStateText(state: DevContainerState): string {
  switch (state) {
    case 'ready': return vscode.l10n.t('Scan succeeded');
    case 'missingDocker': return vscode.l10n.t('Docker is not installed');
    case 'permissionDenied': return vscode.l10n.t('Docker access denied');
    case 'daemonUnavailable': return vscode.l10n.t('Docker daemon unavailable');
    default: return stateText(state);
  }
}

function runtimeStateText(state: string): string {
  switch (state) {
    case 'running': return vscode.l10n.t('Running');
    case 'exited': return vscode.l10n.t('Exited');
    case 'created': return vscode.l10n.t('Created');
    case 'paused': return vscode.l10n.t('Paused');
    case 'restarting': return vscode.l10n.t('Restarting');
    case 'removing': return vscode.l10n.t('Removing');
    case 'dead': return vscode.l10n.t('Dead');
    default: return state;
  }
}

function stateIcon(state: HostState, refreshing: boolean): vscode.ThemeIcon {
  if (refreshing) {
    return new vscode.ThemeIcon('sync~spin');
  }
  switch (state) {
    case 'idle':
      return new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'));
    case 'busy':
      return new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.yellow'));
    case 'partial':
    case 'unhealthy':
      return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
    case 'unknown':
      return new vscode.ThemeIcon('question');
    default:
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'));
  }
}

function formatNumber(value: number | undefined, suffix = ''): string {
  return value === undefined ? '-' : Math.round(value * 10) / 10 + suffix;
}

function acceleratorDetails(record: HostRecord | HostRecord['gpu']): string[] {
  const state = record?.refreshing ? 'refreshing' : record?.state ?? 'unknown';
  const lines = [vscode.l10n.t('Status: {0}', stateText(state))];
  const snapshot = record?.snapshot;
  if (snapshot) {
    lines.push(vscode.l10n.t('Source: {0}', snapshot.source === 'exporter' ? 'Exporter' : snapshot.source),
      vscode.l10n.t('Updated: {0}', new Date(snapshot.collectedAt).toLocaleString()));
  }
  if (record?.error) lines.push(record.error);
  return lines;
}

export class NpuTreeProvider implements vscode.TreeDataProvider<MonitorNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<MonitorNode | undefined>();
  private readonly serviceSubscription: vscode.Disposable;

  public readonly onDidChangeTreeData = this.changeEmitter.event;

  public constructor(
    private readonly service: TreeService,
    private readonly mcp?: McpStatus,
    private readonly browser?: BrowserView,
  ) {
    this.serviceSubscription = (browser ?? service).onDidChange(() => this.changeEmitter.fire(undefined));
  }

  public refresh(): void { this.changeEmitter.fire(undefined); }

  public getChildren(element?: MonitorNode): MonitorNode[] {
    if (!element) {
      return [...(this.mcp ? [new McpNode(this.mcp.state, this.mcp.tooltip)] : []),
        ...(this.browser?.records() ?? this.service.getRecords()).map(record => new HostNode(record))];
    }
    if (element instanceof HostNode) {
      const { record } = element;
      const containers = getSettings().devContainersEnabled;
      const gpu = showGpu(record);
      if (containers || gpu) {
        const groups: MonitorNode[] = [];
        if (showNpu(record)) groups.push(new GroupNode(record, 'npu'));
        if (gpu) groups.push(new GroupNode(record, 'gpu'));
        if (containers) groups.push(new GroupNode(record, 'containers'));
        return groups;
      }
      return (element.record.snapshot?.devices ?? []).map(
        device => new DeviceNode(element.record, device),
      );
    }
    if (element instanceof GroupNode) {
      if (element.kind !== 'containers') {
        const record = acceleratorObservation(element.record, element.kind);
        const devices = record?.snapshot?.devices ?? [];
        return devices.length ? devices.map(device => new DeviceNode(element.record, device))
          : [new StatusNode(stateText(record?.state ?? 'unknown'))];
      }
      const record = element.record.devContainers;
      const containers = visibleContainers(element.record);
      const nameCounts = new Map<string, number>();
      for (const container of containers) {
        const name = devContainerDisplayName(container);
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      }
      const children: MonitorNode[] = containers.map(container => new ContainerNode(
        element.record, container, (nameCounts.get(devContainerDisplayName(container)) ?? 0) > 1,
      ));
      if (!record || record.state !== 'ready') {
        children.unshift(new StatusNode(containerStateText(record?.state ?? 'unknown')));
      } else if (!children.length) {
        const settings = getSettings();
        const unfiltered = record.snapshot?.containers ?? [];
        const hasDevContainers = unfiltered.some(container => container.isDevContainer);
        children.push(new StatusNode(settings.containerFilterMode === 'all'
          ? vscode.l10n.t('No containers found')
          : hasDevContainers ? vscode.l10n.t('No containers match the current filter')
          : vscode.l10n.t('No Dev Containers found')));
      }
      const invalidPaths = invalidWorkspacePathCount(getSettings());
      if (invalidPaths) {
        children.unshift(new StatusNode(vscode.l10n.t(
          'Invalid workspace paths: {0}. Use absolute Linux paths.', invalidPaths)));
      }
      return children;
    }
    return [];
  }

  public getParent(element: MonitorNode): MonitorNode | undefined {
    if (element instanceof GroupNode) return new HostNode(element.record);
    if (element instanceof DeviceNode) {
      if ('index' in element.device) return new GroupNode(element.record, 'gpu');
      return getSettings().devContainersEnabled || showGpu(element.record)
        ? new GroupNode(element.record, 'npu') : new HostNode(element.record);
    }
    if (element instanceof ContainerNode) return new GroupNode(element.record, 'containers');
    return undefined;
  }

  public getTreeItem(element: MonitorNode): vscode.TreeItem {
    if (element instanceof McpNode) {
      const item = new vscode.TreeItem('MCP');
      item.id = 'npu-monitor:mcp';
      item.contextValue = 'npuMonitorMcp';
      item.description = element.state;
      item.tooltip = element.tooltip;
      item.iconPath = new vscode.ThemeIcon('plug');
      item.command = { command: 'npuMonitor.mcpMenu', title: 'MCP' };
      return item;
    }
    if (element instanceof GroupNode) {
      return this.groupTreeItem(element);
    }
    if (element instanceof ContainerNode) {
      return this.containerTreeItem(element);
    }
    if (element instanceof StatusNode) {
      return new vscode.TreeItem(element.text);
    }
    return element instanceof HostNode
      ? this.hostTreeItem(element.record)
      : this.deviceTreeItem(element.record, element.device);
  }

  private groupTreeItem(node: GroupNode): vscode.TreeItem {
    const item = new vscode.TreeItem(node.kind === 'containers' ? containerGroupLabel() : node.kind.toUpperCase(),
      vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'group:' + node.record.host.alias + ':' + node.kind;
    item.contextValue = 'npuMonitorGroup';
    if (node.kind !== 'containers') {
      const record = acceleratorObservation(node.record, node.kind);
      const snapshot = record?.snapshot;
      const stale = record?.stale || snapshot && !isObservationCurrent(snapshot.collectedAt, getSettings(), Date.now());
      item.description = stateText(record?.refreshing ? 'refreshing' : record?.state ?? 'unknown') +
        (stale ? ' · ' + vscode.l10n.t('Stale') : '');
      item.iconPath = new vscode.ThemeIcon('circuit-board');
      item.tooltip = new vscode.MarkdownString().appendText(acceleratorDetails(record).join('\n'));
      return item;
    }
    const record = node.record.devContainers;
    item.description = record?.refreshing ? stateText('refreshing')
      : record?.state === 'ready' ? String(visibleContainers(node.record).length)
      : containerStateText(record?.state ?? 'unknown');
    if (record?.stale) {
      item.description += ' · ' + vscode.l10n.t('Stale');
    }
    item.iconPath = new vscode.ThemeIcon(record?.refreshing ? 'sync~spin'
      : record && record.state !== 'ready' && record.state !== 'unknown' ? 'warning' : 'package');
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(containerStateText(record?.state ?? 'unknown'));
    if (record?.snapshot) {
      tooltip.appendText('\n' + vscode.l10n.t('Updated: {0}', new Date(record.snapshot.collectedAt).toLocaleString()));
    }
    if (record?.error) {
      tooltip.appendText('\n' + record.error);
    }
    item.tooltip = tooltip;
    return item;
  }

  private containerTreeItem(node: ContainerNode): vscode.TreeItem {
    const container = node.container;
    const name = devContainerDisplayName(container);
    const item = new vscode.TreeItem(name);
    item.id = 'container:' + node.record.host.alias + ':' + container.id;
    item.contextValue = container.state === 'running' &&
      node.record.devContainers?.state === 'ready' && !node.record.devContainers.stale
      ? 'npuDevContainerRunning' : 'npuDevContainer';
    item.description = runtimeStateText(container.state) +
      (node.record.devContainers?.stale ? ' · ' + vscode.l10n.t('Stale') : '');
    if (node.duplicateName) {
      item.description += ' · ' + container.id.slice(0, 12);
    }
    item.iconPath = new vscode.ThemeIcon(container.state === 'running' ? 'vm-running' : 'vm-outline');
    const tooltip = new vscode.MarkdownString();
    const fields = [
      vscode.l10n.t('Docker name: {0}', container.name),
      vscode.l10n.t('Container ID: {0}', container.id),
      vscode.l10n.t('Type: {0}', container.isDevContainer ? 'Dev Container' : vscode.l10n.t('Docker container')),
      vscode.l10n.t('Status: {0}', runtimeStateText(container.state)),
      vscode.l10n.t('Image: {0}', container.image),
      vscode.l10n.t('Workspace folder: {0}', container.workspaceFolder ?? '-'),
      vscode.l10n.t('Container workspace folder: {0}', container.containerWorkspaceFolder ?? '-'),
      vscode.l10n.t('Configuration file: {0}', container.configFile ?? '-'),
      vscode.l10n.t('Created: {0}', container.createdAt),
      vscode.l10n.t('Started: {0}', container.startedAt ?? '-'),
    ];
    if (node.record.devContainers?.snapshot) {
      fields.push(vscode.l10n.t('Updated: {0}',
        new Date(node.record.devContainers.snapshot.collectedAt).toLocaleString()));
    }
    tooltip.appendText(fields.join('\n'));
    item.tooltip = tooltip;
    return item;
  }

  public dispose(): void {
    this.serviceSubscription.dispose();
    this.changeEmitter.dispose();
  }

  private hostTreeItem(record: HostRecord): vscode.TreeItem {
    const gpu = showGpu(record);
    const npu = showNpu(record);
    const preference = this.browser?.preference(record);
    const item = new vscode.TreeItem(
      (preference?.favorite ? '★ ' : '') + record.host.alias,
      getSettings().devContainersEnabled || record.snapshot?.devices.length || gpu
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    const primary = npu && (record.snapshot || !gpu) ? record : record.gpu ?? record;
    const types = DEVICE_TYPES.filter(type => type === 'gpu' ? gpu : npu);
    const observations = types.map(type => acceleratorObservation(record, type));
    const now = Date.now();
    const description = types.flatMap(type =>
      summarizeAccelerator(record, this.service.getIdleHistory(record.host.alias, now, false, type), now, type).description);
    if (preference?.note) description.unshift(preference.note);
    if (getSettings().devContainersEnabled && record.devContainers?.snapshot) {
      description.push(visibleContainers(record).length + ' ' + containerGroupLabel() +
        (record.devContainers.stale ? ' · ' + vscode.l10n.t('Stale') : ''));
    }
    item.description = description.join(' · ');
    item.iconPath = stateIcon(observations.find(observation => observation && isDeviceError(observation.state))?.state ?? primary.state,
      record.refreshing || Boolean(record.gpu?.refreshing));
    item.contextValue = (record.subscribed ? 'npuHostSubscribed' : 'npuHostUnsubscribed') +
      (preference?.favorite ? 'Favorite' : '');
    item.id = 'host:' + record.host.alias;
    const target = record.host.user
      ? record.host.user + '@' + record.host.hostname
      : record.host.hostname;
    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown('**').appendText(record.host.alias).appendMarkdown('**  \n');
    const lines = [vscode.l10n.t('Target: {0}', target),
      vscode.l10n.t('Subscribed: {0}', record.subscribed ? vscode.l10n.t('Yes') : vscode.l10n.t('No'))];
    for (const type of types) {
      if (types.length > 1) lines.push(type.toUpperCase());
      lines.push(...acceleratorDetails(acceleratorObservation(record, type)));
    }
    if (preference?.note) lines.push(vscode.l10n.t('Note: {0}', preference.note));
    tooltip.appendText(lines.join('\n'));
    item.tooltip = tooltip;
    return item;
  }

  private deviceTreeItem(record: HostRecord, device: NpuDevice | GpuDevice): vscode.TreeItem {
    const gpu = 'index' in device;
    const type = gpu ? 'gpu' : 'npu';
    const label = gpu ? 'GPU ' + device.index : 'NPU ' + device.id;
    const item = new vscode.TreeItem(label);
    if (gpu) item.id = 'gpu:' + record.host.alias + ':' + device.id;
    const processCount = device.processCount;
    const now = Date.now();
    const accelerator = acceleratorObservation(record, type);
    const history = this.service.getIdleHistory(record.host.alias, now, false, type).cards.find(card => card.id === device.id);
    const current = currentCardObservation(accelerator, history, getSettings(), now);
    const memoryUsed = gpu ? device.memoryUsedMiB : device.hbmUsedMb;
    const memoryTotal = gpu ? device.memoryTotalMiB : device.hbmTotalMb;
    const memoryUnit = gpu ? ' MiB' : ' MB';
    const details = [
      formatNumber(device.utilizationPercent, '%'),
      memoryUsed !== undefined && memoryTotal !== undefined
        ? Math.round(memoryUsed) + '/' + Math.round(memoryTotal) + memoryUnit
        : undefined,
      formatNumber(device.temperatureC, '°C'),
      processCount === undefined ? vscode.l10n.t('Process count unknown') : vscode.l10n.t('{0} processes', processCount),
      current?.state === 'idle' && current.idleSince !== null
        ? vscode.l10n.t('Idle for {0}', formatDuration(now - current.idleSince)) : undefined,
    ].filter((value): value is string => Boolean(value));
    item.description = details.join(' · ');
    item.contextValue = gpu ? 'gpuDevice' : 'npuDevice';
    const activity = current?.state ?? 'unknown';
    item.iconPath = device.health === 'ERROR'
      ? new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'))
      : activity === 'idle' ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconPassed'))
        : activity === 'unknown' ? new vscode.ThemeIcon('question')
        : new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.yellow'));
    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown('**' + label + '**  \n');
    tooltip.appendText(vscode.l10n.t('Model: {0}', normalizeModelName(device.model) ?? vscode.l10n.t('Unknown')));
    tooltip.appendMarkdown('  \n');
    tooltip.appendMarkdown(vscode.l10n.t('Health: {0}', device.health) + '  \n');
    tooltip.appendMarkdown(vscode.l10n.t(
      'Utilization: {0}',
      formatNumber(device.utilizationPercent, '%'),
    ));
    if (device.powerW !== undefined) tooltip.appendText('\n' + vscode.l10n.t('Power: {0}', formatNumber(device.powerW, ' W')));
    if (accelerator?.snapshot) {
      tooltip.appendMarkdown('  \n' + vscode.l10n.t('Updated: {0}',
        new Date(accelerator.snapshot.collectedAt).toLocaleString()));
    }
    if (device.processes.length > 0) {
      tooltip.appendMarkdown('  \n\n' + vscode.l10n.t('Processes:') + '  \n');
      for (const process of device.processes) {
        tooltip.appendText(
          '- ' + process.pid + ' ' + (process.name ?? '') +
          (process.memoryMb === undefined ? '' : ' (' + process.memoryMb + memoryUnit + ')') + '\n',
        );
      }
    }
    item.tooltip = tooltip;
    return item;
  }
}
