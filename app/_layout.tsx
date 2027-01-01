import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  DefaultTheme,
  Slot,
  SplashScreen,
  ThemeProvider,
  useRouter,
  useSegments,
} from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import {
  SafeAreaInsetsContext,
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFonts } from 'expo-font';
import * as SplashScreenNative from 'expo-splash-screen';
import {
  PlusJakartaSans_400Regular,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from '@expo-google-fonts/plus-jakarta-sans';
import { Unbounded_600SemiBold, Unbounded_700Bold } from '@expo-google-fonts/unbounded';
import {
  SometypeMono_400Regular,
  SometypeMono_500Medium,
  SometypeMono_600SemiBold,
} from '@expo-google-fonts/sometype-mono';

import { ApiError, SessionExpiredError } from '@/api/client';
import { DemoBanner } from '@/components/DemoBanner';
import { DialogHost, showDialog } from '@/components/Dialog';
import { LocationGate } from '@/components/LocationGate';
import { UpdateRequired } from '@/components/UpdateRequired';
import { LoadingState } from '@/components/States';
import { applyShift, refetchShifts, useShiftCopy } from '@/features/customerShift/queries';
import { PushNotifications } from '@/features/notifications/PushNotifications';
import { startRoutePushRefresh } from '@/features/notifications/push';
import { startProofSync } from '@/features/pod/sync';
import { applyMoved, refetchRun } from '@/features/tasks/queries';
import { useUpdateRequired } from '@/lib/appUpdate';
import { env } from '@/lib/env';
import { startQueryFocusTracking } from '@/lib/queryFocus';
import { AuthProvider, useAuth } from '@/state/AuthProvider';
import { ShiftProvider } from '@/state/ShiftProvider';
import { color } from '@/theme/tokens';
// Imported for its side effect: the background location task must be defined at
// module scope, before the OS can wake the app to deliver a fix.
import '@/features/location/tracking';

void SplashScreen.preventAutoHideAsync();
// Android fades the splash out by default; this gives iOS the same exit.
SplashScreenNative.setOptions({ fade: true, duration: 300 });

/** Longest the native splash may stay up while the stored session is read. */
const SPLASH_MAX_MS = 4000;

/**
 * A driver is on a phone in a van. Retrying a failed read is almost always the
 * right call, and refetching when they come back to the app is what makes the
 * list correct after ten minutes in a basement.
 */
function makeQueryClient(onSessionExpired: () => void) {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof SessionExpiredError) onSessionExpired();
      },
    }),
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          // A 4xx will not become a 2xx by asking again — except 401, which the
          // client already handled by refreshing once before it got here.
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
          return failureCount < 2;
        },
        retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        staleTime: 15_000,
      },
      mutations: { retry: false },
    },
  });
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
    Unbounded_600SemiBold,
    Unbounded_700Bold,
    SometypeMono_400Regular,
    SometypeMono_500Medium,
    SometypeMono_600SemiBold,
  });

  const [queryClient] = useState(() =>
    makeQueryClient(() => {
      // The API client already tried one refresh. Reaching here means the
      // refresh token is dead, so there is nothing to do but sign out — and
      // `AuthProvider` will render the login screen the moment it notices.
      void import('@/lib/supabase').then(({ supabase }) => supabase.auth.signOut());
    }),
  );

  // A missing font must not mean a blank app; RN falls back to the system face.
  const ready = fontsLoaded || Boolean(fontError);

  /*
   * The splash is normally lowered by `AuthGate`, once the stored session has
   * been read — that is the first moment there is a real screen to show. Hiding
   * it earlier (on fonts alone) left a bare canvas on screen while Supabase
   * refreshed an expired token over the network, which on a weak signal looked
   * like the app had not opened at all.
   *
   * This is the ceiling on that wait. Past it the splash goes regardless and
   * `AuthGate` shows a visible "Starting up…" instead, so a slow refresh is
   * never mistaken for a hang.
   */
  useEffect(() => {
    const failsafe = setTimeout(() => {
      void SplashScreen.hideAsync();
    }, SPLASH_MAX_MS);
    return () => clearTimeout(failsafe);
  }, []);

  // Stops every poll in the app while it is backgrounded — see the note in
  // `queryFocus`. Mounted once, at the root, because focus is global.
  useEffect(startQueryFocusTracking, []);

  /*
   * Sends the steps and proofs the driver's taps leave in the queue.
   *
   * At the root rather than on the screens, because the whole point is that
   * it runs when that screen is long gone — the driver captured in a basement
   * three stops ago and has not thought about it since. Refreshing the queries
   * afterwards is what makes the job show as delivered once it lands.
   */
  useEffect(
    () =>
      startProofSync({
        moved: (ids, status) => applyMoved(queryClient, ids, status),
        shift: async (shift) => {
          if (shift) await applyShift(queryClient, shift);
          else refetchShifts(queryClient);
        },
        changed: () => refetchRun(queryClient),
        tell: (notice) => void showDialog({ ...notice, tone: 'warn' }),
      }),
    [queryClient],
  );

  // A route sent, resent or cleared — or an order taken off it — refetches the
  // route the moment the push lands or is tapped, not at the next 45 s poll.
  useEffect(
    () =>
      startRoutePushRefresh(() => void queryClient.invalidateQueries({ queryKey: ['route'] })),
    [queryClient],
  );

  if (!ready) return null;

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <SplashReady />
            {/*
              The gate sits ABOVE ShiftProvider deliberately. ShiftProvider starts
              the location service as soon as a session exists, and its effect
              depends on the session — not on the permission. Mounted the other way
              round it would fire once before the driver had granted anything, fail,
              and never retry, leaving a signed-in driver silently untracked.

              Above it, the provider does not exist until location is usable, so
              its first run is also its correct one.
            */}
            <LocationGuard>
              <ShiftProvider>
                <StatusBar style="dark" />
                <PushNotifications />
                <ThemeProvider value={NAV_THEME}>
                  <AuthGate />
                </ThemeProvider>
              </ShiftProvider>
            </LocationGuard>
          </AuthProvider>
        </QueryClientProvider>

        {/*
          Outside QueryClientProvider and outside the location gate on purpose.
          The host needs neither, and both of those can render *instead of* their
          children — a dialog raised while the gate is up (or before a session
          exists) would otherwise have nowhere to appear. Inside SafeAreaProvider
          because it reads the real insets, not the zeroed ones the demo banner
          hands down.
        */}
        <DialogHost />

        {/*
          Last, so it covers everything — sign-in and dialogs included. Drawn over
          the tree rather than instead of it, so nothing unmounts: the outbox and
          the stored session survive until the driver has updated.
        */}
        <UpdateGate />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

/** The update screen once any request has been refused with 426 (see lib/appUpdate). */
function UpdateGate() {
  const required = useUpdateRequired();
  useEffect(() => {
    // The splash may still be up if the very first call was the refusal.
    if (required) void SplashScreen.hideAsync();
  }, [required]);
  return required ? <UpdateRequired /> : null;
}

/**
 * The login screen is a redirect target, not a wrapper.
 *
 * Rendering it *instead of* the tree would unmount every screen on a token
 * blip; redirecting keeps navigation state intact and puts the driver back where
 * they were once they sign in again.
 */
function AuthGate() {
  const { session, initialising } = useAuth();
  const segments = useSegments();
  const router = useRouter();
  useShiftCopy(session?.user.id);

  useEffect(() => {
    if (initialising) return;

    const onSignIn = segments[0] === 'sign-in';

    if (!session && !onSignIn) router.replace('/sign-in');
    else if (session && onSignIn) router.replace('/');
  }, [session, initialising, segments, router]);

  // Only visible if the session read outlasts SPLASH_MAX_MS; same canvas colour
  // as the splash, so the hand-over does not flash.
  if (initialising) {
    return (
      <View style={styles.splash}>
        <LoadingState label="Starting up…" />
      </View>
    );
  }

  return <Shell />;
}

/**
 * Lowers the native splash once the stored session has been read — the first
 * moment there is a real screen behind it. There is deliberately no JS copy of
 * the splash: two of them never line up exactly, and the logo visibly jumps.
 *
 * Outside the location gate on purpose: a signed-in driver who has not granted
 * location sees the gate's own screen, and the splash must not wait on that.
 */
function SplashReady() {
  const { initialising } = useAuth();
  useEffect(() => {
    if (!initialising) void SplashScreen.hideAsync();
  }, [initialising]);
  return null;
}

/** Navigation's own background — what shows around the floating tab bar. */
const NAV_THEME = {
  ...DefaultTheme,
  colors: {
    ...DefaultTheme.colors,
    background: color.bgCanvas,
    card: color.bgCanvas,
  },
};

/**
 * Location is demanded only once there is somebody to demand it of.
 *
 * Blocking the login screen too would be a dead end: a driver cannot grant a
 * permission for an account they have not yet proved they own, and the prompt
 * makes no sense before the app has said who it is. Demo mode is exempt — there
 * is no dispatch to report to, so the permission would buy nothing.
 */
function LocationGuard({ children }: { children: ReactNode }) {
  const { session } = useAuth();

  return <LocationGate enabled={Boolean(session) && !env.demo}>{children}</LocationGate>;
}

/**
 * In demo mode the banner takes the status-bar inset for itself, then hands
 * children a top inset of 0.
 *
 * Without that override every screen would pad for a status bar that the banner
 * is already sitting under, and the whole app would gain a dead strip.
 */
function Shell() {
  const insets = useSafeAreaInsets();

  if (!env.demo) return <Slot />;

  return (
    <View style={styles.root}>
      <View style={{ paddingTop: insets.top, backgroundColor: color.warnSoft }}>
        <DemoBanner />
      </View>
      <SafeAreaInsetsContext.Provider value={{ ...insets, top: 0 }}>
        <Slot />
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bgCanvas },
  splash: { flex: 1, backgroundColor: color.bgCanvas },
});
