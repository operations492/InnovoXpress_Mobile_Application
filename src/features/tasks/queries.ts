import { useCallback } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import * as endpoints from '@/api/endpoints';
import type {
  ConsignmentStatus,
  DriverRoute,
  DriverTasksResponse,
  ManualStatus,
  PodLeg,
  ScanMethod,
  TapFix,
  TaskDetail,
} from '@/api/types';
import type { UploadFile } from '@/features/pod/capture';
import * as outbox from '@/features/pod/outbox';
import {
  noteMoved,
  readWithMoves,
  routesWithStatus,
  withQueuedStatus,
} from '@/features/pod/queuedStatus';
import * as proofSync from '@/features/pod/sync';
import { useQueuedStatuses } from '@/features/pod/usePendingProof';
import { routeKeys, RUN_GC_MS } from '@/features/route/queries';
import { setDisplayTimeZone } from '@/lib/format';
import { serverTime } from '@/lib/serverClock';

/**
 * Query keys, in one place so an invalidation can never miss a screen.
 *
 * `tasks` is keyed WITHOUT `includeDelivered` at its root so that finishing a job
 * invalidates both the active list and the history list in one call — they are
 * two views of the same server-side collection.
 */
export const keys = {
  me: ['me'] as const,
  tasks: ['tasks'] as const,
  /**
   * Nested UNDER `tasks`, so invalidating the run invalidates history too.
   *
   * That is wanted, not incidental: capturing proof is the one event that moves
   * a job out of the run and into the archive, and `useCaptureProof` invalidates
   * `tasks`. Keeping history outside that prefix would leave a delivered job
   * absent from both lists until something else happened to refetch.
   */
  history: ['tasks', 'history'] as const,
  taskList: (includeDelivered: boolean) => ['tasks', { includeDelivered }] as const,
  task: (id: string) => ['task', id] as const,
  pod: (id: string) => ['pod', id] as const,
};

/**
 * `enabled` because ShiftProvider sits ABOVE the auth gate — it has to, so a
 * relaunch can restart GPS before any screen mounts. Without the guard this
 * would fire on the sign-in screen, take a 401, burn a refresh attempt and sign
 * out a session that was never there.
 */
export function useMe(enabled = true) {
  return useQuery({
    queryKey: keys.me,
    queryFn: async () => {
      const me = await endpoints.getMe();
      // Every screen formats times through lib/format, which reads this zone.
      setDisplayTimeZone(me.timeZone);
      return me;
    },
    enabled,
    staleTime: 60_000,
  });
}

/** Every job of the list where `movedTo` says it is. */
function tasksWithStatus(
  list: DriverTasksResponse,
  movedTo: (id: string) => ConsignmentStatus | undefined,
): DriverTasksResponse {
  return { ...list, data: list.data.map((t) => withQueuedStatus(t, movedTo(t.id))) };
}

/**
 * The driver's work list.
 *
 * Polled rather than pushed: the realtime topics on this backend are the
 * dispatcher's (`dispatch:tasks`, `dispatch:drivers`) and a driver token is not
 * meant to join them. A slow poll plus refetch-on-focus is what the console does
 * underneath its subscription anyway, and it is the safety net there too.
 *
 * Not `enabled` means: only what is in memory, asking the server nothing.
 */
export function useMyTasks(includeDelivered = false, enabled = true) {
  const queued = useQueuedStatuses();
  return useQuery({
    queryKey: keys.taskList(includeDelivered),
    queryFn: () => readWithMoves(() => endpoints.getMyTasks(includeDelivered), tasksWithStatus),
    select: useCallback(
      (r: DriverTasksResponse) => tasksWithStatus(r, (id) => queued.get(id)).data,
      [queued],
    ),
    enabled,
    refetchInterval: 45_000,
    staleTime: 15_000,
    gcTime: RUN_GC_MS,
  });
}

/**
 * Delivered jobs, fetched a page at a time.
 *
 * Three deliberate differences from `useMyTasks`, all following from history
 * being unbounded where a run is not:
 *
 *  - **No `refetchInterval`.** Completed work does not change. Polling it would
 *    re-download a growing archive every 45 seconds to discover nothing, which
 *    is precisely the cost this split exists to remove.
 *  - **`enabled`**, so nothing is fetched until the driver actually opens the
 *    Completed tab or the History screen. First launch pays for the run only.
 *  - **A long `staleTime`.** A delivered job is finished; five minutes is
 *    conservative for something that cannot change.
 *
 * `meta.total` rides along on every page, which is what lets the Completed tab
 * show a count while holding only the first twenty rows.
 */
export function useMyHistory(enabled = true) {
  return useInfiniteQuery({
    queryKey: keys.history,
    queryFn: ({ pageParam }) => endpoints.getMyHistory(pageParam),
    initialPageParam: 1,
    getNextPageParam: (last) =>
      // `undefined` is how TanStack is told there is nothing further; returning
      // a page number past the end would fetch empty pages forever.
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
    enabled,
    staleTime: 300_000,
  });
}

export function useTask(id: string | undefined) {
  const queued = useQueuedStatuses().get(id ?? '');
  return useQuery({
    queryKey: keys.task(id ?? 'none'),
    queryFn: () =>
      readWithMoves(
        () => endpoints.getTask(id!),
        (t, movedTo) => withQueuedStatus(t, movedTo(t.id)),
      ),
    select: useCallback((t: TaskDetail) => withQueuedStatus(t, queued), [queued]),
    enabled: Boolean(id),
    staleTime: 10_000,
    gcTime: RUN_GC_MS,
    /*
     * Asked again only until it has been read. What the screen shows meanwhile may be the
     * phone's own idea of the job (`applyMoved`), and dispatch may have changed it. Not after a
     * refusal: the server says the same thing until something changes.
     */
    refetchInterval: ({ state }) =>
      (state.isInvalidated || state.status === 'error') && proofSync.isRetryable(state.error)
        ? 45_000
        : false,
  });
}

export function useProofs(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: keys.pod(id ?? 'none'),
    queryFn: () => endpoints.getProofs(id!),
    enabled: Boolean(id) && enabled,
    // The URLs are signed and expire (POD_SIGNED_URL_TTL, 300s by default), so
    // holding them longer than that hands the screen dead links.
    staleTime: 120_000,
    gcTime: 240_000,
  });
}

export interface StepVariables {
  status: ManualStatus;
  orders: outbox.StepOrder[];
  /** Where the driver stands, for an arrival. */
  fix?: TapFix;
}

/**
 * One manual step forward, for one order or for a whole route.
 *
 * Done as soon as it is saved on the phone. The sender takes it from there, now or when
 * there is signal, and the screens show the new status meanwhile (`withQueuedStatus`).
 */
export function useTakeStep() {
  const qc = useQueryClient();

  return useMutation<void, Error, StepVariables>({
    mutationFn: async ({ status, orders, fix }) => {
      if (proofSync.queueRuns) {
        // The time of the position, when there is one: the server refuses an arrival whose
        // position is not from the moment of the tap.
        const occurredAt = fix?.recordedAt ?? serverTime();
        await outbox.enqueueStep({ status, orders, occurredAt, fix });
        void proofSync.flush();
        return;
      }
      for (const o of orders) await endpoints.changeStatus(o.consignmentId, status);
    },
    onSettled: () => {
      // With the queue, the sender says when there is something new to read.
      if (!proofSync.queueRuns) refetchRun(qc);
    },
  });
}

/** Read again what a step or a proof can change. */
export function refetchRun(qc: QueryClient): void {
  for (const queryKey of [keys.tasks, routeKeys.all, ['task'], ['pod']]) {
    void qc.invalidateQueries({ queryKey });
  }
}

/**
 * The server moved these orders: put that in what the screens read, before the queue lets
 * go of the entry. Otherwise they would show the old status until the next read.
 */
export async function applyMoved(
  qc: QueryClient,
  ids: readonly string[],
  status: ConsignmentStatus,
): Promise<void> {
  // A read that left before the order moved would bring the old status back. A first read is
  // let through, and corrected when it lands (`readWithMoves`): stopping it would leave the
  // screen empty until this pass has ended.
  noteMoved(ids, status);
  await Promise.all(
    [keys.taskList(false), routeKeys.mine, ...ids.map(keys.task)].map((queryKey) =>
      qc.cancelQueries({ queryKey, exact: true, predicate: (q) => q.state.data !== undefined }),
    ),
  );

  const moved = new Set(ids);
  const at = (id: string) => (moved.has(id) ? status : undefined);
  qc.setQueryData<DriverTasksResponse>(
    keys.taskList(false),
    (r) => r && tasksWithStatus(r, at),
  );
  qc.setQueryData<DriverRoute[]>(
    routeKeys.mine,
    (routes) => routes && routesWithStatus(routes, at),
  );
  for (const id of ids) {
    qc.setQueryData<TaskDetail>(keys.task(id), (t) => t && withQueuedStatus(t, status));
  }
}

export interface CaptureArgs {
  id: string;
  leg: PodLeg;
  photo: { uri: string; name: string; type: string };
  signature: { uri: string; name: string; type: string };
  /** Who signed — required, and gated in the UI before the upload is attempted. */
  signedByName: string;
  /** Pieces counted at this stop — confirmed with the driver before sending. */
  itemCount: number;
  note?: string;
  idempotencyKey: string;
  /** When and where it was captured. */
  occurredAt: string;
  fix?: TapFix;
  /** Short from the POD screen, where a driver is waiting — see `CaptureProofInput`. */
  timeoutMs?: number;
  /**
   * The parcel label scanned (or typed) at a route delivery stop. Absent for a
   * stop opened any other way, which then uploads exactly what it always did.
   * The server answers 409 `SCAN_MISMATCH` if it is not this order's label.
   */
  scanCode?: string;
  /** How `scanCode` was read. Only ever sent together with a `scanCode`. */
  scanMethod?: ScanMethod;
}

/**
 * Send a proof from the screen itself: in demo mode and on the web preview, where there is
 * no queue, and when the phone could not store it. A proof is the only way PICKED_UP and
 * DELIVERED are ever reached — the status endpoint rejects both by schema — so a success
 * here also means the job moved, which is why everything about it is read again. The route
 * too: a proof moves a route stop's status and the run's progress.
 */
export function useCaptureProof() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: ({ scanCode, scanMethod, ...args }: CaptureArgs) =>
      endpoints.captureProof({
        ...args,
        // Named rather than left in the spread: a spread key is never checked
        // against `CaptureProofInput`, so a scan could silently never leave the
        // phone. `scanMethod` without a code is a 400, so it only rides with one.
        scanCode: scanCode || undefined,
        scanMethod: scanCode ? scanMethod : undefined,
      }),
    onSuccess: () => refetchRun(qc),
  });
}

/**
 * Set or clear the signed-in person's profile picture.
 *
 * Both paths invalidate `me`, which is where `avatarUrl` lives and therefore the
 * single thing every surface reads. The upload does hand back a URL of its own,
 * but writing it straight into the cache would put a value there that the next
 * refetch replaces anyway — and would have to be undone by hand if the refetch
 * disagreed. One source of truth is worth the extra round trip.
 */
export function useSetAvatar() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (photo: UploadFile) => endpoints.uploadAvatar(photo),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}

export function useRemoveAvatar() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: () => endpoints.removeAvatar(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}

export function useSetShift() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (onShift: boolean) => endpoints.setShift(onShift),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}
