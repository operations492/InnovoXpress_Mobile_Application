import type { ConsignmentStatus, DriverRoute } from '@/api/types';
import { furthest, nextActionFor, SERVER_STATUS_LABELS } from '@/features/tasks/statusFlow';
import { isBatchPickup, isProof, isStep, isWaiting, orderIdsOf, type OutboxEntry } from './outbox';

/**
 * Where each order will be once everything waiting on this phone has been sent.
 *
 * A delivery proof is left out on purpose. The driver is done with the stop, and the
 * list says "Sending", but nobody may read Delivered before dispatch has the evidence.
 */
export function queuedStatuses(
  entries: readonly OutboxEntry[],
): ReadonlyMap<string, ConsignmentStatus> {
  const at = new Map<string, ConsignmentStatus>();
  for (const entry of entries) {
    if (!isWaiting(entry)) continue;
    const to = isStep(entry)
      ? entry.status
      : isBatchPickup(entry) || (isProof(entry) && entry.leg === 'PICKUP')
        ? 'PICKED_UP'
        : null;
    if (!to) continue;
    for (const id of orderIdsOf(entry)) at.set(id, furthest(at.get(id) ?? to, to));
  }
  return at;
}

/**
 * A job, or a route's stop, as the driver left it: the server's status, or the one still
 * to be sent when that is further on. The same object when nothing is waiting for it.
 */
export function withQueuedStatus<T extends { status: string }>(
  row: T,
  queued: ConsignmentStatus | undefined,
): T {
  if (!queued) return row;
  const status = furthest(row.status, queued);
  if (status === row.status) return row;
  return {
    ...row,
    status,
    ...('nextAction' in row ? { nextAction: nextActionFor(queued) } : {}),
    ...('statusLabel' in row ? { statusLabel: SERVER_STATUS_LABELS[queued] } : {}),
  } as T;
}

/** What the server confirmed while a read was on its way, one map per read. */
const reads = new Set<Map<string, ConsignmentStatus>>();

/** The server moved these orders. For the reads that may have left before it did. */
export function noteMoved(ids: readonly string[], status: ConsignmentStatus): void {
  for (const moves of reads) {
    for (const id of ids) moves.set(id, furthest(moves.get(id) ?? status, status));
  }
}

/**
 * Read a list or a job, and put on it what the server confirmed meanwhile.
 *
 * The answer may have been made before the order moved. Shown as it came, it would take the
 * order a step back until the next read, and the load scan would forget its parcels.
 */
export async function readWithMoves<T>(
  read: () => Promise<T>,
  apply: (value: T, movedTo: (id: string) => ConsignmentStatus | undefined) => T,
): Promise<T> {
  const moves = new Map<string, ConsignmentStatus>();
  reads.add(moves);
  try {
    const value = await read();
    return moves.size > 0 ? apply(value, (id) => moves.get(id)) : value;
  } finally {
    reads.delete(moves);
  }
}

/** Every stop of every route where `movedTo` says it is. */
export function routesWithStatus(
  routes: DriverRoute[],
  movedTo: (id: string) => ConsignmentStatus | undefined,
): DriverRoute[] {
  return routes.map((r) => ({
    ...r,
    stops: r.stops.map((s) => withQueuedStatus(s, movedTo(s.consignmentId))),
  }));
}
