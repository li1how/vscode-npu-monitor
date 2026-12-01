import type { CardHistoryView, HostHistoryView } from './history.js';
import { isObservationCurrent } from './freshness.js';
import type { AcceleratorDevice, AcceleratorRecord, DeviceType, HostRecord, HostSnapshot, MonitorSettings } from '../types.js';

export function acceleratorObservation(record: HostRecord, type: DeviceType) {
  return type === 'gpu' ? record.gpu : record;
}

type Observation = AcceleratorRecord<HostSnapshot<AcceleratorDevice, string>>;

export function currentCardObservation(record: Observation | undefined, card: CardHistoryView | undefined,
  settings: MonitorSettings, now: number): CardHistoryView | undefined {
  const snapshot = record?.snapshot;
  if (!snapshot || snapshot.partial || record.stale || record.state === 'missingConfig' ||
      card?.observedAt !== snapshot.collectedAt || !isObservationCurrent(snapshot.collectedAt, settings, now)) return undefined;
  if (card.state === 'idle' && (card.idleSince === null || card.idleSince > snapshot.collectedAt)) return undefined;
  return card;
}

export function currentAcceleratorState(record: Observation | undefined,
  history: HostHistoryView, settings: MonitorSettings, now: number) {
  const snapshot = record?.snapshot;
  const fresh = snapshot && !record.stale && record.state !== 'missingConfig' &&
    isObservationCurrent(snapshot.collectedAt, settings, now);
  const cards = new Map(history.cards.map(card => [card.id, card]));
  const currentCards = snapshot?.devices.map(device => currentCardObservation(record, cards.get(device.id), settings, now)) ?? [];
  const idleTimes = currentCards.flatMap(card => card?.state === 'idle' && card.idleSince !== null ? [card.idleSince] : []);
  const allKnown = fresh && !snapshot.partial && currentCards.every(card => card && card.state !== 'unknown');
  return {
    outdated: Boolean(snapshot && !fresh),
    idleCount: idleTimes.length > 0 || allKnown ? idleTimes.length : null,
    longestIdleMs: idleTimes.length ? now - Math.min(...idleTimes) : null,
  };
}
