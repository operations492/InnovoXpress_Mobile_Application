import AsyncStorage from '@react-native-async-storage/async-storage';

import type { DriverShift, MyCustomerShifts } from '@/api/types';
import { putShift } from './shift';

/**
 * The last answer about my customer shifts, kept on the phone.
 *
 * Without it a driver whose phone closed the app would have no End button until there is signal,
 * and the card on Tasks would appear a moment after the list and push it down.
 *
 * Kept with the login it belongs to: on a phone that changes hands nobody sees another's shift.
 */

const KEY = 'ix.customer-shifts.v1';

interface Copy {
  userId: string;
  mine: MyCustomerShifts | null;
}

async function read(): Promise<Copy | null> {
  const raw = await AsyncStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as Copy) : null;
}

export async function readCopy(userId: string): Promise<MyCustomerShifts | null> {
  const copy = await read().catch(() => null);
  return copy?.userId === userId ? copy.mine : null;
}

/** Never rejects: only the next start without signal misses it. */
export async function saveCopy(userId: string, mine: MyCustomerShifts | null): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify({ userId, mine })).catch(() => undefined);
}

/** One shift as the server has it now. Never rejects, like `saveCopy`. */
export async function putInCopy(shift: DriverShift): Promise<void> {
  const copy = await read().catch(() => null);
  if (copy?.mine) await saveCopy(copy.userId, putShift(copy.mine, shift));
}
