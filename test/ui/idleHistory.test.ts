import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HISTORY_BUCKET_MS, IdleHistoryStore } from '../../src/accelerators/history.js';
import { getSettings } from '../../src/settings.js';
import { renderIdleHistory, showIdleHistory } from '../../src/ui/idleHistory.js';
import { createMemento, makeDevice, makeHost } from '../helpers/fixtures.js';
import { configurationValues, EventEmitter, resetVscodeMock, window } from '../mocks/vscode.js';

beforeEach(() => resetVscodeMock());
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('idle history chart', () => {
  it('shows the newest day section first while keeping each day chronological', () => {
    const now = Math.floor(Date.UTC(2026, 8, 23, 12) / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
    const html = renderIdleHistory({ alias: 'alpha', retentionDays: 3, cards: [] }, now);
    const dayStart = now - (3 * 24 * 60 * 60 * 1000 - HISTORY_BUCKET_MS);
    const headings = [...html.matchAll(/<section><h2>(.*?)<\/h2>/g)].map(match => match[1]);
    expect(headings).toHaveLength(3);
    for (let day = 0; day < 3; day += 1) {
      const start = dayStart + (2 - day) * 24 * 60 * 60 * 1000;
      expect(headings[day]).toContain(new Date(start).toLocaleString());
    }
  });

  it('renders each card, observed states, unknown gaps and a restrictive CSP', () => {
    const now = Math.floor(Date.UTC(2026, 8, 23, 12) / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
    const html = renderIdleHistory({
      alias: '<alpha>', retentionDays: 1,
      cards: [{ id: '0', state: 'idle', observedAt: now, idleSince: now - 60000,
        bins: [[now - 2 * HISTORY_BUCKET_MS, 'busy'], [now - HISTORY_BUCKET_MS, 'mixed'], [now, 'idle']] }],
    }, now, 'nonce');
    expect(html).toContain('Idle history: &lt;alpha&gt;');
    expect(html).toContain('NPU 0');
    expect(html).toContain('class="cell busy"');
    expect(html).toContain('class="cell idle"');
    expect(html).toContain('class="cell unknown"');
    expect(html).toContain('<span class="cell mixed"');
    expect(html).toContain('<i class="cell mixed"></i>');
    expect(html).toContain('.cell.mixed{background:repeating-linear-gradient(135deg,var(--vscode-testing-iconPassed) 0 4px,var(--vscode-charts-yellow) 4px 8px)}');
    expect(html).toContain("default-src 'none'; style-src 'nonce-nonce'");
    expect(html).not.toContain('<script');
  });

  it('distinguishes retained GPUs that shared an index after replacement', () => {
    const card = { state: 'unknown' as const, observedAt: null, idleSince: null, bins: [] };
    const html = renderIdleHistory({ alias: 'alpha', retentionDays: 1, cards: [
      { ...card, id: 'GPU-aaaa', index: 0 }, { ...card, id: 'GPU-bbbb', index: 0 },
      { ...card, id: 'GPU-cccc', index: 1 },
    ] });
    for (const label of ['GPU 0 (GPU-aaaa)', 'GPU 0 (GPU-bbbb)', 'GPU 1']) {
      expect(html).toContain('<li>' + label + ': Unknown');
      expect(html).toContain('<div class="name">' + label + '</div>');
    }
  });

  it('reloads cached observations when shown and expires them while visible', () => {
    vi.useFakeTimers();
    configurationValues.set('npuMonitor.pollIntervalSeconds', 10);
    configurationValues.set('npuMonitor.idleHistoryRetentionDays', 1);
    const settings = getSettings();
    const store = new IdleHistoryStore(createMemento());
    const host = makeHost();
    const changed = new EventEmitter<void>();
    const panel = window.createWebviewPanel();
    vi.spyOn(window, 'createWebviewPanel').mockReturnValueOnce(panel);
    showIdleHistory({
      onDidChange: changed.event,
      getIdleHistory: (alias, now, _, type) => type === 'gpu' ? { alias, retentionDays: 1, cards: [] }
        : store.getHistory(alias, settings, now, host),
    }, host.alias);
    expect(panel.webview.html).toContain('No observations');
    panel.setVisible(false);
    store.observe(host, { collectedAt: Date.now(), source: 'npu-smi',
      devices: [makeDevice()], durationMs: 1, partial: false }, settings);
    changed.fire();
    vi.advanceTimersByTime(250);
    expect(panel.webview.html).toContain('No observations');
    panel.setVisible(true);
    expect(panel.webview.html).toContain('<li>NPU 0: Idle for');
    vi.advanceTimersByTime(20_000);
    expect(panel.webview.html).toContain('<li>NPU 0: Unknown');
    changed.fire();
    panel.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
