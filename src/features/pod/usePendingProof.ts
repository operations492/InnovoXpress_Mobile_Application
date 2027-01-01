import { useMemo, useSyncExternalStore } from 'react';

import type { ConsignmentStatus, PodLeg } from '@/api/types';
import * as outbox from './outbox';
import type { OutboxEntry, PendingShiftStep, RefusedEntry } from './outbox';
import { queuedStatuses } from './queuedStatus';

/**
 * What the screens read off the outbox. All of it comes from the one copy the outbox keeps
 * in memory, so a tap shows at once and no two screens can disagree.
 */
function useOutbox(): readonly OutboxEntry[] {
  return useSyncExternalStore(outbox.subscribe, outbox.snapshot, outbox.snapshot);
}

/** Order id to the status it reaches once everything waiting is sent. See `queuedStatuses`. */
export function useQueuedStatuses(): ReadonlyMap<string, ConsignmentStatus> {
  const entries = useOutbox();
  return useMemo(() => queuedStatuses(entries), [entries]);
}

/** Orders whose DELIVERY proof is on this phone and not at the server yet: the "Sending" mark. */
export function usePendingProofIds(): ReadonlySet<string> {
  const entries = useOutbox();
  return useMemo(
    () =>
      new Set(
        entries
          .filter(outbox.isProof)
          .filter((e) => outbox.isWaiting(e) && e.leg === 'DELIVERY')
          .map((e) => e.consignmentId),
      ),
    [entries],
  );
}

/** Whether this stop's proof is on this phone, on its way. A route's pickup counts for each of its orders. */
export function usePendingProof(consignmentId: string | undefined, leg: PodLeg): boolean {
  return useOutbox().some(
    (e) =>
      outbox.isWaiting(e) &&
      (outbox.isBatchPickup(e) ? leg === 'PICKUP' : outbox.isProof(e) && e.leg === leg) &&
      outbox.orderIdsOf(e).some((id) => id === consignmentId),
  );
}

/** Starts and ends of customer shifts that are on this phone and not at the server yet, oldest first. */
export function useQueuedShiftTaps(): PendingShiftStep[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter(outbox.isShiftStep), [entries]);
}

/** How many steps and proofs are on their way. */
export function useWaitingCount(): number {
  return useOutbox().filter(outbox.isWaiting).length;
}

/** What the server would not take: the "Needs attention" rows on the More tab. */
export function useNeedsAttention(): RefusedEntry[] {
  const entries = useOutbox();
  return useMemo(() => outbox.needsAttention(entries), [entries]);
}

/** The badge on the More tab. */
export function useRefusedProofCount(): number {
  return useNeedsAttention().length;
}
