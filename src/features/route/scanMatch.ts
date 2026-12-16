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
 *   - ITEM_REF    any item's Reference.
 *
 * Everything is compared after `normaliseScan`, so a lowercase keyboard entry
 * or a scanner that pads with spaces still matches.
 */
import type { DriverRouteStop } from '@/api/types';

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

    const prefix = `${orderNo}-`;
    if (c.startsWith(prefix)) {
      const suffix = c.slice(prefix.length);
      if (PIECE_SUFFIX.test(suffix)) {
        const piece = Number(suffix);
        if (piece >= 1 && piece <= keys.pieces) return { via: 'PIECE', piece };
      }
    }
  }

  const ref = keys.clientReference ? normaliseScan(keys.clientReference) : '';
  if (ref && ref !== orderNo && c === ref) return { via: 'CLIENT_REF', piece: null };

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
 * given. Usually one; more than one only when an item Reference is shared by
 * several orders (the same SKU twice), which the screen has to ask about.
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
