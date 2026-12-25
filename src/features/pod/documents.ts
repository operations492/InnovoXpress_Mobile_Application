import { useCallback, useEffect, useRef, useState } from 'react';

import * as endpoints from '@/api/endpoints';
import type { OrderDocument, PodLeg, StopDocuments } from '@/api/types';
import * as outbox from './outbox';

/**
 * The paperwork for one stop, and what is still unsigned there.
 *
 * Not a TanStack query, deliberately. Every `url` in the response is a signed
 * link that expires within minutes, so a cached list is a list of dead links —
 * the opposite of what a cache is for. This fetches once when the screen opens
 * and again whenever a signature lands, which is exactly when the contents
 * change.
 */

/** Does this document have to be signed at this stop? */
export function mustSignHere(doc: OrderDocument, leg: PodLeg): boolean {
  return leg === 'PICKUP' ? doc.signAtPickup : doc.signAtDelivery;
}

/** Has it been signed here already, according to the server? */
export function signedHere(doc: OrderDocument, leg: PodLeg): boolean {
  return doc.signatures.some((s) => s.leg === leg);
}

export interface StopPaperwork {
  documents: OrderDocument[];
  /**
   * Documents that must be signed here and are not yet — counting a signature
   * sitting in the outbox as done.
   *
   * That last part matters offline: the driver captured the signature, it is on
   * the device, and refusing to let them finish the stop over a request that has
   * not left the phone would strand them at the door. The server checks again on
   * arrival and is the real gate; this one only decides what the button does.
   */
  outstanding: OrderDocument[];
  loading: boolean;
  error: unknown;
  /** Signed here on this phone, and not yet in a list read from the server. */
  queuedKinds: ReadonlySet<string>;
  refresh: () => Promise<void>;
}

export function useStopPaperwork(
  consignmentId: string | undefined,
  leg: PodLeg,
  enabled: boolean,
): StopPaperwork {
  const [data, setData] = useState<StopDocuments | null>(null);
  const [queuedKinds, setQueuedKinds] = useState<ReadonlySet<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** The newest read. An answer that arrives after a newer one was asked for is left out. */
  const newest = useRef(0);

  const refresh = useCallback(async () => {
    if (!consignmentId || !enabled) return;

    const mine = ++newest.current;
    setLoading(true);
    try {
      /*
       * First, and not with the request: without signal that one fails, and a paper signed on
       * this phone would go on blocking the stop. Only added to until the list has been read: a
       * signature that has just left the queue is nowhere else on this phone.
       */
      const queued = (await outbox.waiting())
        .filter(outbox.isDocSignature)
        .filter((e) => e.consignmentId === consignmentId && e.leg === leg)
        .map((e) => e.document);
      setQueuedKinds((kinds) => new Set([...kinds, ...queued]));

      const list = await endpoints.getStopDocuments(consignmentId, leg);
      if (mine !== newest.current) return;
      setData(list);
      setQueuedKinds(new Set(queued));
      setError(null);
    } catch (e) {
      /*
       * Keep whatever was already on screen.
       *
       * A driver who opened this with signal and lost it at the door still needs
       * to see which documents they were told to get signed. Replacing the list
       * with an error would take that away at the worst moment.
       */
      if (mine === newest.current) setError(e);
    } finally {
      if (mine === newest.current) setLoading(false);
    }
  }, [consignmentId, leg, enabled]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async: setState runs after an await
    void refresh();
  }, [refresh]);

  const documents = data?.documents ?? [];

  return {
    documents,
    outstanding: documents.filter(
      (d) => mustSignHere(d, leg) && !signedHere(d, leg) && !queuedKinds.has(d.kind),
    ),
    loading,
    error,
    queuedKinds,
    refresh,
  };
}
