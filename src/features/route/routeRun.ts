/**
 * Where a driver is in running a sent route — pure helpers, no React, no I/O.
 *
 * The route is a plan: nothing here gates anything. These only answer "which
 * button does the Route section show next?" and "which orders does it act on?"
 * from the statuses the server already reports per stop.
 */
import type { DriverRoute, DriverRouteStop } from '@/api/types';

/** Just the part of a route these helpers read. A full `DriverRoute` fits. */
type RouteLike = Pick<DriverRoute, 'stops'>;

/** The stages of a route run, in the order the driver meets them. */
export type RunStage =
  | 'NOT_STARTED'
  | 'TO_PICKUP'
  | 'AT_PICKUP'
  | 'LOADED'
  | 'DELIVERING'
  | 'DONE';

/** Statuses in which a stop can be driven to and delivered. */
export const DELIVERABLE: readonly string[] = ['EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY'];

function bySeq(stops: DriverRouteStop[]): DriverRouteStop[] {
  return [...stops].sort((a, b) => a.seq - b.seq);
}

/** Every consignment id on the route — used to keep them out of the jobs list. */
export function routeOrderIds(route: RouteLike | null | undefined): Set<string> {
  return new Set((route?.stops ?? []).map((s) => s.consignmentId));
}

/**
 * The stops collected at the shared pickup (route.start), in sequence. An
 * order whose sender pin cannot be plotted (UNKNOWN) is counted in, because
 * leaving it out would strand it; ELSEWHERE orders are collected as normal jobs.
 */
export function pickupList(route: RouteLike): DriverRouteStop[] {
  return bySeq(route.stops).filter(
    (s) => s.pickupMode === 'START' || s.pickupMode === 'UNKNOWN',
  );
}

/**
 * Which stage the run is in, read from the stops' statuses.
 *
 * Arrival is geofenced per order, so one stop can be refused (an UNKNOWN
 * sender pin always is) and stay EN_ROUTE_TO_PICKUP while the rest arrived.
 * The run is at the pickup as soon as any pickup-list stop got there — the
 * stragglers keep their own Arrived button — rather than holding every other
 * order back behind the one refused.
 */
export function stageOf(route: RouteLike): RunStage {
  const pickup = pickupList(route);
  if (pickup.some((s) => s.status === 'ASSIGNED')) return 'NOT_STARTED';
  if (pickup.some((s) => s.status === 'AT_PICKUP')) return 'AT_PICKUP';
  if (pickup.some((s) => s.status === 'EN_ROUTE_TO_PICKUP')) {
    // Stragglers left after the rest were signed for: still at the pickup, so
    // Start deliveries stays in reach.
    return pickup.every((s) => s.status === 'EN_ROUTE_TO_PICKUP') ? 'TO_PICKUP' : 'AT_PICKUP';
  }
  if (route.stops.some((s) => s.status === 'PICKED_UP')) return 'LOADED';
  if (route.stops.some((s) => s.status !== 'DELIVERED')) return 'DELIVERING';
  return 'DONE';
}

/** The consignment ids of the stops currently in `status`, in the order given. */
export function idsInStatus(stops: DriverRouteStop[], status: string): string[] {
  return stops.filter((s) => s.status === status).map((s) => s.consignmentId);
}

/**
 * The stop to drive to next: the first by sequence that is out for delivery
 * or already arrived; failing that the first not yet delivered; else null.
 * A suggestion only — the driver may deliver in any order.
 */
export function nextStop(route: RouteLike | null | undefined): DriverRouteStop | null {
  if (!route) return null;
  const stops = bySeq(route.stops);
  return (
    stops.find((s) => DELIVERABLE.includes(s.status)) ??
    stops.find((s) => s.status !== 'DELIVERED') ??
    null
  );
}
