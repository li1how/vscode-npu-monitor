import type * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpController } from '../../src/mcp/controller.js';
import { NpuTreeProvider } from '../../src/ui/treeProvider.js';
import { McpNode } from '../../src/ui/nodes.js';
import { fixture } from './fixtures.js';
import {
  clipboardFailures, clipboardWrites, configurationValues, errorMessages, EventEmitter,
  informationMessages, quickPickRequests, resetVscodeMock, window,
} from '../mocks/vscode.js';

const http = vi.hoisted(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}) }));
vi.mock('../../src/mcp/server.js', () => ({ MonitorHttpServer: class { start = http.start; stop = http.stop; } }));
const service = { ...fixture([]).service, onDidChange: new EventEmitter<void>().event };
const secrets = new Map<string, string>();
const testPort = 49261;
const testUrl = 'http://127.0.0.1:49261/mcp';
const testToken = '0123456789abcdef'.repeat(4);

function controller() {
  return new McpController({ secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); } } } as unknown as vscode.ExtensionContext,
    service, { error: vi.fn(), show: vi.fn() } as unknown as vscode.LogOutputChannel);
}

async function runningController() {
  configurationValues.set('npuMonitor.mcp.enabled', true);
  configurationValues.set('npuMonitor.mcp.port', testPort);
  secrets.set('npuMonitor.mcp.token', testToken);
  const c = controller();
  await c.configure();
  return c;
}

function selectCopyAction() {
  return vi.spyOn(window, 'showQuickPick')
    .mockImplementationOnce(async items => items.find(item => item.action === 'copy'));
}

afterEach(() => {
  vi.restoreAllMocks();
  resetVscodeMock();
  http.start.mockReset();
  http.stop.mockReset();
  secrets.clear();
});

describe('MCP panel and lifecycle', () => {
  it('starts disabled, restarts serially and reuses its secret', async () => {
    const c = controller(); await c.configure(); expect(http.start).not.toHaveBeenCalled();
    configurationValues.set('npuMonitor.mcp.enabled', true);
    await Promise.all([c.configure(), c.configure()]);
    expect(http.start).toHaveBeenCalledTimes(2);
    expect(http.start.mock.calls[0]).toEqual(http.start.mock.calls[1]);
    expect(c.state).toBe('Running');
    configurationValues.set('npuMonitor.mcp.enabled', false); await c.configure();
    expect(c.state).toBe('Disabled'); c.dispose();
  });
  it('stops a pending startup when disposed', async () => {
    configurationValues.set('npuMonitor.mcp.enabled', true);
    let completeStartup!: () => void;
    http.start.mockImplementationOnce(() => new Promise<void>(resolve => { completeStartup = resolve; }));
    const c = controller();
    const pending = c.configure();
    await vi.waitFor(() => expect(http.start).toHaveBeenCalledOnce());
    c.dispose();
    completeStartup();
    await pending;
    await vi.waitFor(() => expect(http.stop).toHaveBeenCalledTimes(2));
  });
  it('shows an occupied port without disrupting the monitor', async () => {
    configurationValues.set('npuMonitor.mcp.enabled', true);
    http.start.mockRejectedValueOnce(Object.assign(new Error('hidden'), { code: 'EADDRINUSE' }));
    const c = controller(); await c.configure();
    expect(c.state).toBe('MCP port is already in use');
    const provider = new NpuTreeProvider(service, c);
    const node = provider.getChildren()[0]; expect(node).toBeInstanceOf(McpNode);
    const item = provider.getTreeItem(node!);
    expect(item.id).toBe('npu-monitor:mcp');
    expect(item.command?.command).toBe('npuMonitor.mcpMenu');
    expect(provider.getChildren(node)).toEqual([]);
    expect(c.tooltip).not.toContain('hidden'); provider.dispose(); c.dispose();
  });
  it.each([
    ['general', `Name: npu-monitor\nURL: ${testUrl}\nAuthorization: Bearer ${testToken}`],
    ['claude', `claude mcp add --transport http --scope user npu-monitor ${testUrl} --header "Authorization: Bearer ${testToken}"`],
    ['codex', `[mcp_servers.npu-monitor]\nurl = "${testUrl}"\nhttp_headers = { Authorization = "Bearer ${testToken}" }`],
  ])('copies the %s format with the running endpoint and token', async (action, expectedText) => {
    const c = await runningController();
    selectCopyAction();
    window.quickPickAction = action;
    await c.showMenu();
    expect(clipboardWrites).toEqual([expectedText]);
    expect(c.tooltip).not.toContain(testToken);
    expect(informationMessages).toEqual(['Copied MCP configuration. It contains an access token.']);
    c.dispose();
  });

  it('lists the copy formats in order and writes nothing when cancelled', async () => {
    const c = await runningController();
    selectCopyAction();
    await c.showMenu();
    expect(quickPickRequests[0]?.items).toEqual([
      { label: 'General Connection Information', action: 'general' },
      { label: 'Claude Code Add Command', action: 'claude' },
      { label: 'Codex Configuration (TOML)', action: 'codex' },
    ]);
    expect(clipboardWrites).toEqual([]);
    expect(informationMessages).toEqual([]);
    c.dispose();
  });

  it('asks the user to start MCP before copying when disabled', async () => {
    const c = controller();
    window.quickPickAction = 'copy';
    await c.showMenu();
    expect(quickPickRequests).toHaveLength(1);
    expect(clipboardWrites).toEqual([]);
    expect(informationMessages).toEqual(['Start MCP before copying connection settings.']);
    c.dispose();
  });

  it('does not copy if MCP stops while the formats are open', async () => {
    const c = await runningController();
    selectCopyAction().mockImplementationOnce(async items => {
      configurationValues.set('npuMonitor.mcp.enabled', false);
      await c.configure();
      return items.find(item => item.action === 'general');
    });
    await c.showMenu();
    expect(clipboardWrites).toEqual([]);
    expect(informationMessages).toEqual(['Start MCP before copying connection settings.']);
    c.dispose();
  });

  it('reports a clipboard failure without exposing its details', async () => {
    const c = await runningController();
    selectCopyAction();
    window.quickPickAction = 'general';
    clipboardFailures.push(new Error(testToken));
    await c.showMenu();
    expect(clipboardWrites).toEqual([]);
    expect(informationMessages).toEqual([]);
    expect(errorMessages).toEqual(['Unable to update or copy MCP settings.']);
    c.dispose();
  });
});
