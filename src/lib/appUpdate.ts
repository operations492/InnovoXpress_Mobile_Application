import { useSyncExternalStore } from 'react';
import { Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import Constants from 'expo-constants';

/**
 * Forced update.
 *
 * The server refuses a driver whose app is older than its MIN_DRIVER_APP_VERSION
 * with 426 `UPGRADE_REQUIRED` — on every endpoint, so an outdated build cannot
 * half-work against an API that has moved on. The client flips the flag below
 * the moment it sees one, from ANY request (a screen, the outbox, the location
 * task), and the root layout swaps the whole app for the update screen.
 *
 * Module state rather than React context on purpose: the background location
 * task and the proof outbox run outside the tree, and the flag has to be set
 * from there too.
 */

/**
 * The installed binary's store version ("1.1.0"), fixed at build time — the
 * Expo docs' "version name" (Android) / CFBundleShortVersionString (iOS).
 * Constants.expoConfig can change with an update, so it is only the fallback
 * (web, where the native value is null).
 */
export const APP_VERSION: string =
  Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '0.0.0';

export const UPGRADE_REQUIRED = 'UPGRADE_REQUIRED';

/** Sent on every API request; the server's version gate reads them. */
export const versionHeaders: Readonly<Record<string, string>> = {
  'X-App-Version': APP_VERSION,
  'X-App-Platform': Platform.OS,
};

let required = false;
const listeners = new Set<() => void>();

/** Called by the API client on a 426. Sticky until the app restarts — a newer build is the only cure. */
export function markUpdateRequired(): void {
  if (required) return;
  required = true;
  listeners.forEach((l) => l());
}

export function isUpdateRequired(): boolean {
  return required;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUpdateRequired(): boolean {
  return useSyncExternalStore(subscribe, isUpdateRequired, isUpdateRequired);
}

const ANDROID_ID = Application.applicationId ?? 'com.innovoxpress.driver';
const IOS_BUNDLE_ID = Application.applicationId ?? 'com.innovoxpress.driver';
/**
 * The numeric App Store id (App Store Connect → App Information → Apple ID).
 * In code so every build profile has it; EXPO_PUBLIC_IOS_APP_STORE_ID overrides
 * it (spelled out because Expo inlines EXPO_PUBLIC_* at build time).
 */
const IOS_APP_STORE_ID =
  (process.env.EXPO_PUBLIC_IOS_APP_STORE_ID ?? '').trim() || '6843758139';

/** Apple's public lookup, for a build made before the id was configured. */
async function lookupIosStoreUrl(): Promise<string | null> {
  try {
    const res = await fetch(
      `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(IOS_BUNDLE_ID)}`,
    );
    const body = (await res.json()) as { results?: { trackViewUrl?: string }[] };
    return body.results?.[0]?.trackViewUrl ?? null;
  } catch {
    return null;
  }
}

/** Tries each URL in turn; `openURL` rejects when nothing can open one. */
async function openFirst(urls: string[]): Promise<boolean> {
  for (const url of urls) {
    try {
      await Linking.openURL(url);
      return true;
    } catch {
      // next
    }
  }
  return false;
}

/** Opens this app's page in the store; false if nothing could be opened. */
export async function openStorePage(): Promise<boolean> {
  if (Platform.OS === 'android') {
    return openFirst([
      `market://details?id=${ANDROID_ID}`,
      `https://play.google.com/store/apps/details?id=${ANDROID_ID}`,
    ]);
  }
  if (Platform.OS === 'ios') {
    const urls: string[] = [];
    if (IOS_APP_STORE_ID) {
      urls.push(
        `itms-apps://apps.apple.com/app/id${IOS_APP_STORE_ID}`,
        `https://apps.apple.com/app/id${IOS_APP_STORE_ID}`,
      );
    } else {
      const found = await lookupIosStoreUrl();
      if (found) urls.push(found);
    }
    urls.push('itms-apps://apps.apple.com/'); // at least the App Store itself
    return openFirst(urls);
  }
  return false;
}
