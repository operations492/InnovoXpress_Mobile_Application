import type { CustomerShiftStatus, DriverShift, MyCustomerShifts } from '@/api/types';
import type { PendingShiftStep } from '@/features/pod/outbox';

/**
 * A customer's shift on this phone: what the server said, with the taps that still wait on top.
 * No React and no storage here.
 */

/** `unsent`: a Start or End of it is on this phone and not at the server yet. */
export type MyShift = DriverShift & { unsent?: true };

export interface MyShifts {
  customers: MyCustomerShifts['customers'];
  current: MyShift | null;
  recent: MyShift[];
}

export const SHIFT_LABEL: Record<CustomerShiftStatus, string> = {
  ASKED: 'Waiting for your answer',
  WAITING: 'Waiting for dispatch',
  READY: 'Ready to start',
  RUNNING: 'Running',
  ENDED: 'Ended',
  DECLINED: 'Declined',
  REFUSED: 'Not approved',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Not started in time',
};

const OPEN: readonly CustomerShiftStatus[] = ['ASKED', 'WAITING', 'READY', 'RUNNING'];

/** "a Dynacare shift", "an Apple Express shift". */
export const aShift = (customer: string): string =>
  `${/^[aeiou]/i.test(customer) ? 'an' : 'a'} ${customer} shift`;

export function allShifts(mine: MyShifts): MyShift[] {
  return mine.current ? [mine.current, ...mine.recent] : mine.recent;
}

/** The same list with this shift as it is now, or with it added. */
export function putShift(mine: MyShifts, shift: MyShift): MyShifts {
  const all = allShifts(mine);
  const next = all.some((s) => s.id === shift.id)
    ? all.map((s) => (s.id === shift.id ? shift : s))
    : [shift, ...all];
  const current = next.find((s) => OPEN.includes(s.status)) ?? null;
  return { ...mine, current, recent: next.filter((s) => s !== current) };
}

/** Whole seconds, as the server counts them: it drops what is below a second at both ends. */
const wholeSeconds = (ms: number): number => Math.floor(ms / 1000);

/** Seconds worked until now, or until the end, less the break. */
export function workedSeconds(s: DriverShift, nowMs: number): number {
  if (s.paidSeconds !== null) return s.paidSeconds;
  if (!s.startedAt) return 0;
  const end = s.endedAt ? Date.parse(s.endedAt) : nowMs;
  return Math.max(0, wholeSeconds(end) - wholeSeconds(Date.parse(s.startedAt)) - s.breakSeconds);
}

/** The shift as the driver left it. A tap that no longer fits changes nothing: the server judges it. */
function withTap(s: MyShift, tap: PendingShiftStep): MyShift {
  const at = tap.occurredAt;
  // One that ran out may still be started by a tap made before that.
  if (tap.step === 'start' && (s.status === 'READY' || s.status === 'EXPIRED')) {
    return { ...s, status: 'RUNNING', startedAt: at, unsent: true };
  }
  if (tap.step === 'end' && s.status === 'RUNNING') {
    const paidSeconds = workedSeconds(s, Date.parse(at));
    return { ...s, status: 'ENDED', endedAt: at, paidSeconds, unsent: true };
  }
  return s;
}

/** As if everything waiting on this phone had arrived. */
export function withTaps(mine: MyShifts, taps: readonly PendingShiftStep[]): MyShifts {
  return taps.reduce((now, tap) => {
    const shift = allShifts(now).find((s) => s.id === tap.shiftId);
    return shift ? putShift(now, withTap(shift, tap)) : now;
  }, mine);
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * What stays on Tasks for a day: the last shift that ended, so that a wrong end can be reported,
 * and above it one that dispatch did not let happen.
 */
export function lately(mine: MyShifts, nowMs: number): MyShift[] {
  const recent = mine.recent.filter((s) => {
    const over = s.endedAt ?? s.closedAt;
    return over !== null && Math.abs(nowMs - Date.parse(over)) < DAY_MS;
  });
  const [newest] = recent;
  const ended = recent.find((s) => s.status === 'ENDED');
  const off =
    !mine.current &&
    newest !== undefined &&
    !newest.withdrawn &&
    (newest.status === 'REFUSED' || newest.status === 'CANCELLED' || newest.status === 'EXPIRED');
  return [...(off ? [newest] : []), ...(ended ? [ended] : [])];
}
