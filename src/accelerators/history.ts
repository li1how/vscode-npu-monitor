import { createHash } from 'node:crypto';

import type * as vscode from 'vscode';

import { gpuActivity } from '../gpu/idle.js';
import { isDeviceIdle } from '../npu/idle.js';
import { isObservationCurrent, observationMaxAgeMs } from './freshness.js';
import type { GpuSnapshot, HostSnapshot, MonitorSettings, SshHost } from '../types.js';

const HISTORY_KEY = 'npuMonitor.idleHistory.v1';
export const HISTORY_BUCKET_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type HistoryState = 'idle' | 'busy' | 'mixed' | 'unknown';

type Bin = [number, HistoryState];

interface StoredCard {
  index?: number;
  missing?: boolean;
  state: Exclude<HistoryState, 'mixed'>;
  observedAt: number;
  idleSince: number | null;
  bins: Bin[];
}

interface StoredHost {
  identity: string;
  policy: string;
  cards: Record<string, StoredCard>;
}

interface StoredHistory {
  version: 1;
  hosts: Record<string, StoredHost>;
}

export interface CardHistoryView {
  id: string;
  index?: number;
  state: Exclude<HistoryState, 'mixed'>;
  observedAt: number | null;
  idleSince: number | null;
  bins: Bin[];
}

export interface HostHistoryView {
  alias: string;
  retentionDays: number;
  cards: CardHistoryView[];
}

function identity(host: SshHost): string {
  return createHash('sha256').update(JSON.stringify([
    host.alias, host.hostname, host.user, host.port, host.configPath,
  ])).digest('hex');
}

function policy(settings: MonitorSettings): string {
  return JSON.stringify([settings.idleRequireNoProcesses, settings.idleUtilizationThresholdPercent]);
}

function validStore(value: unknown): value is StoredHistory {
  return typeof value === 'object' && value !== null &&
    (value as StoredHistory).version === 1 &&
    typeof (value as StoredHistory).hosts === 'object' &&
    (value as StoredHistory).hosts !== null;
}

function combine(previous: HistoryState, next: HistoryState): HistoryState {
  if (previous === next) return previous;
  if (previous === 'mixed' || next === 'mixed') return 'mixed';
  if (previous === 'busy' && next === 'unknown' ||
    previous === 'unknown' && next === 'busy') return 'busy';
  if (previous === 'unknown' || next === 'unknown') return 'unknown';
  return 'mixed';
}

function putBin(card: StoredCard, time: number, state: HistoryState): void {
  const start = Math.floor(time / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
  const last = card.bins.at(-1);
  if (last?.[0] === start) {
    last[1] = combine(last[1], state);
  } else if (!last || last[0] < start) {
    card.bins.push([start, state]);
  }
}

function currentCard(card: StoredCard, settings: MonitorSettings, now: number): boolean {
  return card.state === 'idle' && card.idleSince !== null &&
    isObservationCurrent(card.observedAt, settings, now);
}

function retained(card: StoredCard, cutoff: number): boolean {
  const last = card.bins.at(-1);
  return card.observedAt >= cutoff || Boolean(last && last[0] + HISTORY_BUCKET_MS > cutoff);
}

export class IdleHistoryStore {
  private readonly data: StoredHistory;
  private pending: Promise<void> = Promise.resolve();

  public constructor(private readonly state: vscode.Memento, private readonly key = HISTORY_KEY) {
    const saved = state.get<unknown>(key);
    this.data = validStore(saved) ? structuredClone(saved) : { version: 1, hosts: {} };
  }

  public observe(
    host: SshHost,
    snapshot: HostSnapshot | GpuSnapshot | undefined,
    settings: MonitorSettings,
    now = snapshot?.collectedAt ?? Date.now(),
  ): void {
    if (!Number.isFinite(now) || now < 0) return;
    const hostIdentity = identity(host);
    const hostPolicy = policy(settings);
    let entry = this.data.hosts[host.alias];
    if (!entry || entry.identity !== hostIdentity || entry.policy !== hostPolicy) {
      entry = { identity: hostIdentity, policy: hostPolicy, cards: {} };
      this.data.hosts[host.alias] = entry;
    }
    const usable = snapshot && !snapshot.partial && snapshot.devices.length > 0;
    const devices = new Map(snapshot?.devices.map(device => [device.id, device]) ?? []);
    const ids = new Set([...Object.keys(entry.cards), ...devices.keys()]);
    const cutoff = now - settings.idleHistoryRetentionDays * DAY_MS;
    for (const id of ids) {
      const device = devices.get(id);
      let card = entry.cards[id];
      if (card && now < card.observedAt) continue;
      // A complete scan reports a card's removal once. Later scans cannot
      // extend the retired card's history unless they see the card again.
      if (!device && card && (card.missing || !retained(card, cutoff))) continue;
      const hasProcesses = (device?.processCount ?? 0) > 0 || (device?.processes.length ?? 0) > 0;
      const gpu = device && 'index' in device ? device : undefined;
      const next: StoredCard['state'] = gpu ? gpuActivity(gpu, settings) : usable && device?.health === 'OK' &&
        device.utilizationPercent !== undefined
        ? isDeviceIdle(device, settings) ? 'idle' : 'busy'
        : hasProcesses ? 'busy' : 'unknown';
      if (!card) {
        card = { state: 'unknown', observedAt: now, idleSince: null, bins: [] };
        entry.cards[id] = card;
      }
      if (device) delete card.missing;
      else if (snapshot && !snapshot.partial) card.missing = true;
      if (gpu) card.index = gpu.index;
      if (now - card.observedAt > observationMaxAgeMs(settings)) {
        putBin(card, card.observedAt + observationMaxAgeMs(settings), 'unknown');
        card.idleSince = null;
      }
      card.idleSince = next === 'idle'
        ? card.state === 'idle' && card.idleSince !== null ? card.idleSince : now
        : null;
      card.state = next;
      card.observedAt = now;
      putBin(card, now, next);
    }
  }

  public getHistory(alias: string, settings: MonitorSettings, now = Date.now(), host?: SshHost, includeBins = true): HostHistoryView {
    const saved = this.data.hosts[alias];
    const entry = saved && (!host || saved.identity === identity(host)) && saved.policy === policy(settings)
      ? saved : undefined;
    const cutoff = now - settings.idleHistoryRetentionDays * DAY_MS;
    return {
      alias,
      retentionDays: settings.idleHistoryRetentionDays,
      cards: Object.entries(entry?.cards ?? {}).filter(([, card]) => retained(card, cutoff))
        .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
        .map(([id, card]) => ({
          id,
          ...(card.index === undefined ? {} : { index: card.index }),
          state: isObservationCurrent(card.observedAt, settings, now) ? card.state : 'unknown',
          observedAt: card.observedAt,
          idleSince: currentCard(card, settings, now) ? card.idleSince : null,
          bins: includeBins ? card.bins.filter(([start]) => start + HISTORY_BUCKET_MS > cutoff).map(bin => [...bin] as Bin) : [],
        })),
    };
  }

  public persist(settings: MonitorSettings, now = Date.now()): Promise<void> {
    this.prune(settings, now);
    const copy = structuredClone(this.data);
    this.pending = this.pending.catch(() => {}).then(() => this.state.update(this.key, copy));
    return this.pending;
  }

  private prune(settings: MonitorSettings, now: number): void {
    const cutoff = now - settings.idleHistoryRetentionDays * DAY_MS;
    for (const [alias, host] of Object.entries(this.data.hosts)) {
      for (const [id, card] of Object.entries(host.cards)) {
        if (!retained(card, cutoff)) {
          delete host.cards[id];
        } else if (card.bins[0] && card.bins[0][0] + HISTORY_BUCKET_MS <= cutoff) {
          card.bins = card.bins.filter(([start]) => start + HISTORY_BUCKET_MS > cutoff);
        }
      }
      if (Object.keys(host.cards).length === 0) delete this.data.hosts[alias];
    }
  }
}
