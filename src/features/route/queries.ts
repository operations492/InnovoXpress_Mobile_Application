import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { getMyRoute, statusBulk } from '@/api/endpoints';
import type { DriverRoute, ManualStatus, StatusBulkResult } from '@/api/types';

/**
 * The driver's planned route (Route Run).
 *
 * The server answers GET /api/routes/me from the snapshot taken when dispatch
 * last pressed Send, and never calls Google for it, so polling is cheap. A push
 * (route-assigned / route-updated / route-cancelled) invalidates `routeKeys.all`
 * for a prompt refresh; the 45 s poll is the safety net underneath it.
 */
export const routeKeys = {
  all: ['route'] as const,
  mine: ['route', 'me'] as const,
};

/** The last route sent to this driver, or null when they have none. */
export function useMyRoute() {
  return useQuery<DriverRoute | null>({
    queryKey: routeKeys.mine,
    queryFn: getMyRoute,
    refetchInterval: 45_000,
    staleTime: 15_000,
  });
}

export interface StatusBulkVariables {
  ids: string[];
  status: ManualStatus;
  note?: string;
}

/**
 * One manual step (Start route, Arrived at pickup, Start deliveries) for many
 * orders at once. The answer is partial-success: orders the server refused are in
 * `failed[]` with a code and message, so the screen reports them rather than
 * treating the whole step as failed.
 *
 * Settled, not success: even a request that errors part-way may have moved some
 * orders, so the job list and the route are refetched either way.
 */
export function useStatusBulk() {
  const queryClient = useQueryClient();
  return useMutation<StatusBulkResult, Error, StatusBulkVariables>({
    mutationFn: ({ ids, status, note }) => statusBulk(ids, status, note),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
        queryClient.invalidateQueries({ queryKey: routeKeys.all }),
      ]),
  });
}
