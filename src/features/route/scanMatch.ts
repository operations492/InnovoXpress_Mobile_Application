/**
 * Which order does a scanned (or typed) code belong to?
 *
 * A line-for-line copy of the backend's `src/utils/scanMatch.ts`, so the phone
 * and the server can never disagree about whether a carton is the right one.
 * Pure: no React, no I/O.
 *
 * A code matches an order when it is:
 *   - ORDER       our docket barcode, the order number itself;
 *   - PIECE       our 4x6 label, `{orderNo}-{NNN}` with 1 <= NNN <= the order's pieces;
 *   - CLIENT_REF  the client's own tracking id (External ID), when it has one
 *                 and it is not simply the order number again;
 *   - PIECE       again, `{External ID}-{NNN}`, for labels printed with that number;
 *   - ITEM_REF    any item's Reference.
 *
 * Everything is compared after `normaliseScan`, so a lowercase keyboard entry
 * or a scanner that pads with spaces still matches.
 */
import type { DriverRoute, DriverRouteStop } from '@/api/types';

/** Which of an order's codes the scan matched. */
export type ScanVia = 'PIECE' | 'ORDER' | 'CLIENT_REF' | 'ITEM_REF';

/** Everything about one order a scan can be matched against. */
export interface ScanKeys {
  orderNo: string;
  /** The order's label count (the server's `pieceCount`). */
  pieces: number;
  clientReference?: string | null;
  itemCodes?: (string | null)[];
}

/** Trim, drop every whitespace character, upper-case. */
export function normaliseScan(code: string): string {
  return String(code ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

const PIECE_SUFFIX = /^\d{3}$/;

/** The piece number when `code` is `{base}-{NNN}` with 1 <= NNN <= `pieces`, else null. */
function pieceOf(code: string, base: string, pieces: number): number | null {
  const prefix = `${base}-`;
  if (!code.startsWith(prefix)) return null;

  const suffix = code.slice(prefix.length);
  if (!PIECE_SUFFIX.test(suffix)) return null;

  const piece = Number(suffix);
  return piece >= 1 && piece <= pieces ? piece : null;
}

/**
 * Does `code` belong to the order described by `keys`? `null` when it does
 * not, or when the code is empty. `piece` is set only for a PIECE match.
 */
export function matchScan(
  code: string,
  keys: ScanKeys,
): { via: ScanVia; piece: number | null } | null {
  const c = normaliseScan(code);
  if (!c) return null;

  const orderNo = normaliseScan(keys.orderNo);
  if (orderNo) {
    if (c === orderNo) return { via: 'ORDER', piece: null };

    const piece = pieceOf(c, orderNo, keys.pieces);
    if (piece !== null) return { via: 'PIECE', piece };
  }

  const ref = keys.clientReference ? normaliseScan(keys.clientReference) : '';
  if (ref && ref !== orderNo) {
    if (c === ref) return { via: 'CLIENT_REF', piece: null };

    const piece = pieceOf(c, ref, keys.pieces);
    if (piece !== null) return { via: 'PIECE', piece };
  }

  for (const item of keys.itemCodes ?? []) {
    if (!item) continue;
    const itemCode = normaliseScan(item);
    if (itemCode && c === itemCode) return { via: 'ITEM_REF', piece: null };
  }

  return null;
}

/** One route stop a code matched, and how. */
export interface ScanTarget {
  stop: DriverRouteStop;
  via: ScanVia;
  piece: number | null;
}

/**
 * Every stop of a route that `code` belongs to, in the order the stops were
 * given. Usually one; more when two companies use the same number, or when several
 * orders share an item Reference (the same SKU twice), which the screen has to ask
 * about.
 */
export function findScanTargets(code: string, stops: DriverRouteStop[]): ScanTarget[] {
  if (!normaliseScan(code)) return [];
  const out: ScanTarget[] = [];
  for (const stop of stops) {
    const hit = matchScan(code, {
      orderNo: stop.orderNo,
      // An older server without `pieces` still matches the docket and refs.
      pieces: stop.pieces ?? 1,
      clientReference: stop.clientReference ?? null,
      itemCodes: stop.itemCodes ?? [],
    });
    if (hit) out.push({ stop, via: hit.via, piece: hit.piece });
  }
  return out;
}

/** One order a code matched on one of the driver's routes. */
export interface RouteScanTarget extends ScanTarget {
  route: DriverRoute;
}

/**
 * Every order the code belongs to on any of the driver's routes: this screen's
 * route first, then the other unfinished ones.
 *
 * One entry per order. An order dispatch restarted can sit on a finished route and
 * on a new one; that is one parcel, not two to choose from.
 */
export function findScanTargetsOnRoutes(
  code: string,
  routes: readonly DriverRoute[],
  routeId: string,
): RouteScanTarget[] {
  const ordered = [
    ...routes.filter((r) => r.id === routeId),
    ...routes.filter((r) => r.id !== routeId && r.status !== 'COMPLETED'),
  ];

  const seen = new Set<string>();
  const out: RouteScanTarget[] = [];
  for (const route of ordered) {
    for (const target of findScanTargets(code, route.stops)) {
      if (seen.has(target.stop.consignmentId)) continue;
      seen.add(target.stop.consignmentId);
      out.push({ ...target, route });
    }
  }
  return out;
}
