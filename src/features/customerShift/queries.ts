import { useCallback, useEffect } from 'react';
import { hashKey, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { ApiError } from '@/api/client';
import * as endpoints from '@/api/endpoints';
import type { DriverShift, MyCustomerShifts } from '@/api/types';
import { showDialog } from '@/components/Dialog';
import { lastFix, tapFix } from '@/features/location/tracking';
import * as outbox from '@/features/pod/outbox';
import * as proofSync from '@/features/pod/sync';
import { useQueuedShiftTaps } from '@/features/pod/usePendingProof';
import { RUN_GC_MS } from '@/features/route/queries';
import { dispatchActions } from '@/features/tasks/arrival';
import { serverTime } from '@/lib/serverClock';
import { readCopy, saveCopy } from './copy';
import { putShift, withTaps, type MyShift } from './shift';

/**
 * My shifts at customers who pay by the hour. Not `useShift`, which is the app's own on and off.
 */
export const shiftKeys = { mine: ['customer-shifts', 'mine'] as const };

/** Null when this server has no customer shifts. Polled like the routes, and a push asks at once. */
export function useMyCustomerShifts() {
  const taps = useQueuedShiftTaps();
  return useQuery({
    queryKey: shiftKeys.mine,
    queryFn: endpoints.getMyCustomerShifts,
    select: useCallback((mine: MyCustomerShifts | null) => mine && withTaps(mine, taps), [taps]),
    refetchInterval: 45_000,
    staleTime: 15_000,
    gcTime: RUN_GC_MS,
  });
}

export function refetchShifts(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: shiftKeys.mine });
}

/** Put the server's answer in what the screens read. A read that is on its way may be older. */
export async function applyShift(qc: QueryClient, shift: DriverShift): Promise<void> {
  await qc.cancelQueries({
    queryKey: shiftKeys.mine,
    predicate: (q) => q.state.data !== undefined,
  });
  qc.setQueryData<MyCustomerShifts | null>(
    shiftKeys.mine,
    (mine) => mine && putShift(mine, shift),
  );
}

/** Keeps the last answer on the phone, and shows it until the first one of this start is in. */
export function useShiftCopy(userId: string | undefined): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!userId) return;
    let live = true;
    void readCopy(userId).then((mine) => {
      if (!live || !mine || qc.getQueryData(shiftKeys.mine) !== undefined) return;
      // `updatedAt: 0`: old, so the server is asked all the same.
      qc.setQueryData<MyCustomerShifts | null>(shiftKeys.mine, mine, { updatedAt: 0 });
    });

    const hash = hashKey(shiftKeys.mine);
    const stop = qc.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      if (event.query.queryHash === hash) void saveCopy(userId, event.query.state.data);
    });
    return () => {
      live = false;
      stop();
    };
  }, [qc, userId]);
}

/* ------------------------------------------------------------- start and end */

async function sendWithPlace(id: string): Promise<void> {
  const fix = (await lastFix()) ?? (await tapFix());
  if (fix) await outbox.addFix(id, fix).catch(() => undefined);
  await proofSync.flush();
}

/**
 * Start or End, at the moment of the press.
 *
 * Saved on the phone first, with or without signal, and that is when the screens change. The
 * position may take the GPS some seconds, so it is added afterwards and holds up nothing.
 */
export function useShiftTap() {
  const qc = useQueryClient();
  return useCallback(
    async (shift: MyShift, step: 'start' | 'end'): Promise<void> => {
      const occurredAt = serverTime();
      const customer = shift.client.name;

      if (proofSync.queueRuns) {
        try {
          void sendWithPlace(
            await outbox.enqueueShiftStep({ shiftId: shift.id, customer, step, occurredAt }),
          );
          return;
        } catch {
          // No space on the phone. It may still get through from here.
        }
      }

      try {
        const { data } = await endpoints.tapCustomerShift(shift.id, step, { occurredAt });
        await applyShift(qc, data);
      } catch (error) {
        const [button, done] = step === 'start' ? ['Start', 'started'] : ['End', 'ended'];
        void showDialog({
          title: `${customer} shift not ${done}`,
          tone: 'danger',
          message:
            `${whyNotSent(error)}\n\nNothing is saved. If this phone is full, free some space. ` +
            `Then press ${button} shift again, or call dispatch.`,
          actions: dispatchActions(),
        });
      }
    },
    [qc],
  );
}

/* --------------------------------------------------- what only dispatch can hear */

/** In our own words unless the server refused it: the usual ones say that the work is saved. */
function whyNotSent(error: unknown): string {
  if (error instanceof ApiError && error.isOffline) {
    return error.code === 'TIMEOUT'
      ? 'The signal is weak, so dispatch may not have received this.'
      : 'There is no signal, so dispatch has not received this.';
  }
  if (error instanceof ApiError && error.status >= 500) {
    return 'The server has a problem, so dispatch may not have received this.';
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/**
 * Ask, accept, decline, withdraw or report. Dispatch is waiting for it, so it is not saved for
 * later: it is sent now, or the driver is told that it was not.
 */
export function useShiftAnswer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (send: () => Promise<{ data: DriverShift }>) => send(),
    onSuccess: ({ data }) => applyShift(qc, data),
    onError: (error) => {
      refetchShifts(qc);
      const refused = !proofSync.isRetryable(error);
      const offline = error instanceof ApiError && error.isOffline;
      void showDialog({
        title: refused ? 'Not accepted' : 'Not sent',
        tone: 'warn',
        ...(offline ? { icon: 'wifi-off' } : {}),
        message: refused
          ? whyNotSent(error)
          : `${whyNotSent(error)} Try again in a moment, or call dispatch.`,
        actions: dispatchActions(),
      });
    },
  });
}
