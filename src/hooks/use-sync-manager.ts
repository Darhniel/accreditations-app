import { useEffect } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { subscribeToSync, triggerSync } from '@/services/sync';

const BASE_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

/**
 * Runs the offline action queue whenever the app can actually sync:
 * when the authenticated area mounts (right after login or session restore),
 * when connectivity returns, and when the app comes back to the foreground.
 *
 * A batch that stops on a transient failure is retried with exponential
 * backoff instead of waiting for the next foreground/reconnect event, which
 * matters during an onsite event when connectivity can be flaky while the
 * device stays "connected".
 */
export function useSyncManager(): void {
    useEffect(() => {
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        let retryAttempt = 0;
        let unmounted = false;

        const clearRetry = () => {
            if (retryTimer) {
                clearTimeout(retryTimer);
                retryTimer = null;
            }
        };

        const scheduleRetry = () => {
            if (unmounted) return;
            clearRetry();
            const delay = Math.min(
                BASE_RETRY_MS * 2 ** retryAttempt,
                MAX_RETRY_MS
            );
            retryAttempt += 1;
            retryTimer = setTimeout(() => {
                retryTimer = null;
                NetInfo.fetch().then((state) => {
                    if (
                        state.isConnected &&
                        state.isInternetReachable !== false
                    ) {
                        triggerSync();
                    }
                });
            }, delay);
        };

        const retryIfOnline = () => {
            NetInfo.fetch().then((state) => {
                if (state.isConnected && state.isInternetReachable !== false) {
                    triggerSync();
                }
            });
        };

        // Fires immediately with the current state, which covers app launch
        // and the post-login mount.
        const unsubscribeNetInfo = NetInfo.addEventListener((state) => {
            if (state.isConnected && state.isInternetReachable !== false) {
                retryAttempt = 0;
                triggerSync();
            }
        });

        const unsubscribeSync = subscribeToSync((event) => {
            if (event.type === 'sync_error') {
                scheduleRetry();
            } else if (event.type === 'sync_complete') {
                if (event.remaining === 0) {
                    retryAttempt = 0;
                    clearRetry();
                } else {
                    scheduleRetry();
                }
            }
        });

        const appStateSubscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') {
                // Don't queue a doomed batch while the device is offline.
                retryIfOnline();
            }
        });

        return () => {
            unmounted = true;
            clearRetry();
            unsubscribeNetInfo();
            unsubscribeSync();
            appStateSubscription.remove();
        };
    }, []);
}
