import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';

import { getMyRoutes } from '@/api/endpoints';
import type { DriverRoute } from '@/api/types';
import { readWithMoves, routesWithStatus } from '@/features/pod/queuedStatus';
import { useQueuedStatuses } from '@/features/pod/usePendingProof';

/**
 * The driver's planned routes (Route Run).
 *
 * The server answers GET /api/routes/mine from the snapshots taken when dispatch
 * last pressed Send, and never calls Google for it, so polling is cheap. A push
 * (route-assigned / route-updated / route-cancelled) invalidates `routeKeys.all`
 * for a prompt refresh; the 45 s poll is the safety net underneath it.
 *
 * One query holds every route with all of its stops. The list, the map, the jobs
 * list and the scan screens all read it, so they can never disagree.
 */
export const routeKeys = {
  all: ['route'] as const,
  mine: ['route', 'mine'] as const,
};

/**
 * How long the run stays in memory when no screen shows it. A whole shift: the default five
 * minutes would leave a driver without signal, back from the navigation app, with nothing.
 */
export const RUN_GC_MS = 12 * 60 * 60_000;

/**
 * Every route sent to this driver, today's finished ones included.
 * Not `enabled` means: only what is in memory, asking the server nothing.
 */
export function useMyRoutes(enabled = true) {
  const queued = useQueuedStatuses();
  return useQuery({
    queryKey: routeKeys.mine,
    queryFn: () => readWithMoves(getMyRoutes, routesWithStatus),
    select: useCallback(
      (routes: DriverRoute[]) => routesWithStatus(routes, (id) => queued.get(id)),
      [queued],
    ),
    enabled,
    refetchInterval: 45_000,
    staleTime: 15_000,
    gcTime: RUN_GC_MS,
  });
}

/** One stable empty list, so a screen's memos do not run again on every render. */
const NO_ROUTES: DriverRoute[] = [];

/**
 * One of my routes, by id.
 *
 * `route` is null when that id is not on this phone (cancelled, or not read yet).
 * It never becomes another route: a screen that is loading or signing for one route
 * must not change under the driver's hands because a second one arrived.
 *
 * `isError` can be true while `route` is still there from the last good read. Show
 * the error only when there is nothing else to show: `isError && !route`.
 */
export function useMyRoute(routeId: string | undefined) {
  const query = useMyRoutes();
  const routes = query.data ?? NO_ROUTES;
  return {
    route: routes.find((r) => r.id === routeId) ?? null,
    routes,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    // A getter, because reading it makes the screen draw again at the start and end
    // of every poll. Only a pull-to-refresh needs that.
    get isRefetching() {
      return query.isRefetching;
    },
  };
}
