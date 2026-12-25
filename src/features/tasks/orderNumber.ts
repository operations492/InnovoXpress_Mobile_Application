import { normaliseScan } from '@/features/route/scanMatch';

/**
 * Which number names an order.
 *
 * Some companies send their own number (External ID, `clientReference`). When an
 * order has one, that is its main number on every screen and ours is shown small
 * beside it. When none was typed the server stores our own number in that field, so
 * "has one" means filled AND different from ours.
 *
 * The one place this is decided. No screen decides on its own.
 */
interface OrderNumbers {
  orderNo: string;
  clientReference?: string | null;
}

function externalId(o: OrderNumbers): string | null {
  const ref = o.clientReference?.trim();
  return ref && normaliseScan(ref) !== normaliseScan(o.orderNo) ? ref : null;
}

/** The number to show large: the External ID when there is one, else ours. */
export function mainNumber(o: OrderNumbers): string {
  return externalId(o) ?? o.orderNo;
}

/** Our number, to show small beside an External ID; null when it is already the main one. */
export function secondNumber(o: OrderNumbers): string | null {
  return externalId(o) ? o.orderNo : null;
}
