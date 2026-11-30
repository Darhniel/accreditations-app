import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    Pressable,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
    useWindowDimensions,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { StatusBar } from 'expo-status-bar';
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';

import {
    DEFAULT_HEADCOUNT_EVENT_ID,
    DEFAULT_WRISTBAND_TOKEN,
    HeadcountApiError,
    getHeadcountMe,
    getHeadcountStats,
    recordHeadcountScan,
    undoHeadcountScan,
} from '@/services/headcountApi';
import {
    clearHeadcountSession,
    loadHeadcountPrefs,
    loadHeadcountSession,
    saveHeadcountPrefs,
} from '@/services/headcountSession';
import {
    canUndoHeadcount,
    formatWatClock,
    wristbandCodeLabel,
} from '@/utils/headcount';

/**
 * The web scanner uses `repeatMode="exit"`: the same code must leave the
 * camera frame before it can count again. `onBarcodeScanned` has no
 * "nothing detected" callback, so the equivalent is a short quiet period:
 * every detection restarts the timer, and only when detections stop does the
 * code count as having left the frame.
 */
const CODE_RELEASE_MS = 400;
const FEEDBACK_MS = 2500;

type Feedback = {
    kind: 'success' | 'warning' | 'error' | 'info';
    message: string;
};

function haptic(kind: Feedback['kind']): void {
    const type =
        kind === 'success'
            ? Haptics.NotificationFeedbackType.Success
            : kind === 'warning'
              ? Haptics.NotificationFeedbackType.Warning
              : Haptics.NotificationFeedbackType.Error;
    void Haptics.notificationAsync(type).catch(() => {});
}

export default function HeadcountScanScreen() {
    const params = useLocalSearchParams<{
        eventId?: string;
        dayId?: string;
        location?: string;
        title?: string;
        dayLabel?: string;
    }>();
    const router = useRouter();
    const isFocused = useIsFocused();
    const insets = useSafeAreaInsets();
    const { width, height } = useWindowDimensions();
    const [permission, requestPermission] = useCameraPermissions();

    const eventId = Number.parseInt(params.eventId ?? '', 10);
    const parsedDayId = Number.parseInt(params.dayId ?? '', 10);
    const eventDayId = Number.isFinite(parsedDayId) ? parsedDayId : null;
    const location = params.location || 'Main gate';
    const eventTitle = params.title || 'Headcount';
    const dayLabel = params.dayLabel || 'Tonight (server picks)';

    const frameSize = Math.max(190, Math.min(320, width * 0.7, height * 0.45));

    const [isSessionLoading, setIsSessionLoading] = useState(true);
    const [nightTotal, setNightTotal] = useState<number | null>(null);
    const [total, setTotal] = useState<number | null>(null);
    const [isOnline, setIsOnline] = useState(true);
    const [isSending, setIsSending] = useState(false);
    const [blocked, setBlocked] = useState(false);
    const [feedback, setFeedback] = useState<Feedback | null>(null);
    const [isUndoing, setIsUndoing] = useState(false);
    const [canUndo, setCanUndo] = useState(false);
    // The scanned-but-not-yet-counted code. Nothing is written until Check-In.
    const [pendingCode, setPendingCode] = useState<string | null>(null);

    const tokenRef = useRef<string | null>(null);
    const isOnlineRef = useRef(true);
    const blockedRef = useRef(false);
    const inFlightRef = useRef(false);
    const lastCodeRef = useRef<string | null>(null);
    const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const prefsQrTokenRef = useRef<string | null>(null);
    const pendingRef = useRef<string | null>(null);

    const setPending = useCallback((next: string | null) => {
        pendingRef.current = next;
        setPendingCode(next);
    }, []);

    const showFeedback = useCallback((next: Feedback) => {
        setFeedback(next);
        if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = setTimeout(() => {
            setFeedback(null);
        }, FEEDBACK_MS);
    }, []);

    const handleSessionExpired = useCallback(async () => {
        await clearHeadcountSession();
        Alert.alert(
            'Gate session expired',
            'Sign in again to keep counting.',
            [
                {
                    text: 'OK',
                    onPress: () => router.replace('/(main)/headcount'),
                },
            ],
            { cancelable: false }
        );
    }, [router]);

    // Restore the gate token. Without it, send the operator back to sign in.
    useEffect(() => {
        let alive = true;
        (async () => {
            const [session, prefs] = await Promise.all([
                loadHeadcountSession(),
                loadHeadcountPrefs(),
            ]);
            if (!alive) return;

            prefsQrTokenRef.current = prefs.lastQrToken ?? null;

            if (!session?.token) {
                router.replace('/(main)/headcount');
                return;
            }

            tokenRef.current = session.token;
            setCanUndo(canUndoHeadcount(session.user));
            setIsSessionLoading(false);

            // The stored login payload may not carry the role; refresh it so
            // the admin-only Undo button is shown to the right people.
            void getHeadcountMe(session.token)
                .then((me) => {
                    if (alive && me && typeof me.role === 'string') {
                        setCanUndo(canUndoHeadcount(me));
                    }
                })
                .catch(() => {
                    // Keep the session-derived value on a network hiccup.
                });

            try {
                const stats = await getHeadcountStats(
                    session.token,
                    Number.isFinite(eventId)
                        ? eventId
                        : DEFAULT_HEADCOUNT_EVENT_ID,
                    eventDayId
                );
                if (!alive) return;
                if (typeof stats.night_total === 'number') {
                    setNightTotal(stats.night_total);
                }
                if (typeof stats.total === 'number') {
                    setTotal(stats.total);
                }
            } catch {
                // Totals are cosmetic on the scanner; scanning still works.
            }
        })();

        return () => {
            alive = false;
        };
    }, [eventId, eventDayId, router]);

    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            const online = Boolean(
                state.isConnected && state.isInternetReachable !== false
            );
            isOnlineRef.current = online;
            setIsOnline(online);
        });
        return () => unsubscribe();
    }, []);

    useEffect(() => {
        return () => {
            if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
            if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
        };
    }, []);

    // The release timer clears the scan gate when detections stop, so leaving
    // and returning to the screen does not need a focus-reset effect.

    const refreshTotals = useCallback(async () => {
        const activeToken = tokenRef.current;
        if (!activeToken) return;
        try {
            const stats = await getHeadcountStats(
                activeToken,
                Number.isFinite(eventId)
                    ? eventId
                    : DEFAULT_HEADCOUNT_EVENT_ID,
                eventDayId
            );
            if (typeof stats.night_total === 'number') {
                setNightTotal(stats.night_total);
            }
            if (typeof stats.total === 'number') {
                setTotal(stats.total);
            }
        } catch {
            // Totals are best-effort; the operator can check the dashboard.
        }
    }, [eventDayId, eventId]);

    const recordScan = useCallback(
        async (code: string) => {
            const activeToken = tokenRef.current;
            if (!activeToken || inFlightRef.current) return;

            if (!isOnlineRef.current) {
                showFeedback({
                    kind: 'error',
                    message:
                        'No connection — press Check-In again when you are back online.',
                });
                haptic('error');
                return;
            }

            inFlightRef.current = true;
            setIsSending(true);

            try {
                const result = await recordHeadcountScan({
                    token: activeToken,
                    qrToken: code,
                    location,
                    eventDayId,
                });

                // Any HTTP answer is definitive, so the confirmation card can go.
                setPending(null);

                if (result.status === 'counted') {
                    if (typeof result.night_total === 'number') {
                        setNightTotal(result.night_total);
                    }
                    if (typeof result.total === 'number') {
                        setTotal(result.total);
                    }
                    showFeedback({
                        kind: 'success',
                        message:
                            typeof result.night_total === 'number'
                                ? `+1 counted · ${result.night_total.toLocaleString()} tonight`
                                : '+1 counted',
                    });
                    haptic('success');
                    // Only a counted scan owns a wristband code; keep it for undo.
                    await saveHeadcountPrefs({
                        lastQrToken: code,
                        lastScanId: result.scan_id,
                        lastScanAt: Date.now(),
                    });
                    prefsQrTokenRef.current = code;
                } else if (result.status === 'already_used') {
                    // One wristband = one person. Refusals are red and never
                    // replace the last counted code used for undo.
                    const usedAt = result.used_at
                        ? ` at ${formatWatClock(result.used_at)} WAT`
                        : '';
                    const shortCode = result.code ? ` ${result.code}` : '';
                    showFeedback({
                        kind: 'error',
                        message: `Wristband${shortCode} already used${usedAt}.`,
                    });
                    haptic('error');
                } else if (result.status === 'invalid_code') {
                    const shortCode = result.code ? ` ${result.code}` : '';
                    showFeedback({
                        kind: 'error',
                        message: `Unrecognised wristband${shortCode}.`,
                    });
                    haptic('error');
                } else {
                    showFeedback({
                        kind: 'warning',
                        message: result.message || 'Scan was not counted.',
                    });
                    haptic('warning');
                }
            } catch (error) {
                if (error instanceof HeadcountApiError && error.status === 401) {
                    setPending(null);
                    await handleSessionExpired();
                    return;
                }

                // A timeout or a 5xx is ambiguous: the entry may have been
                // counted. Because each wristband code can only count once, a
                // retry is safe — a second successful write returns
                // `already_used` instead of double-counting. Keep the
                // confirmation card so staff can retry the same code.
                const unconfirmed =
                    error instanceof HeadcountApiError &&
                    (error.isNetwork || error.status >= 500);

                if (unconfirmed) {
                    showFeedback({
                        kind: 'warning',
                        message:
                            'No response — tap Check-In to retry. A used code cannot count twice.',
                    });
                    haptic('warning');
                    void refreshTotals();
                } else {
                    setPending(null);
                    showFeedback({
                        kind: 'error',
                        message:
                            error instanceof Error
                                ? error.message
                                : 'The scan could not be recorded.',
                    });
                    haptic('error');
                }
            } finally {
                inFlightRef.current = false;
                setIsSending(false);
            }
        },
        [
            eventDayId,
            handleSessionExpired,
            location,
            refreshTotals,
            setPending,
            showFeedback,
        ]
    );

    const handleBarCodeScanned = useCallback(
        ({ data }: { data: string }) => {
            const code = data.trim();
            if (!code) return;

            // Any detection keeps the code "present"; when detections stop for
            // CODE_RELEASE_MS the wristband is assumed to have left the frame.
            // This runs even while a confirmation is open, so a code held still
            // cannot be presented again until it is physically lifted away.
            if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
            releaseTimerRef.current = setTimeout(() => {
                blockedRef.current = false;
                setBlocked(false);
            }, CODE_RELEASE_MS);

            // A confirmation is already open, or a write is in flight.
            if (pendingRef.current || inFlightRef.current) return;

            // A different wristband may be captured immediately; the same one
            // must leave the frame first.
            const isNewCode = code !== lastCodeRef.current;
            if (!isNewCode && blockedRef.current) {
                setBlocked(true);
                return;
            }

            // Nothing is written on scan alone. Show the code and wait for the
            // operator to press Check-In.
            lastCodeRef.current = code;
            blockedRef.current = true;
            setBlocked(true);
            setPending(code);
            setFeedback(null);
            void Haptics.selectionAsync().catch(() => {});
        },
        [setPending]
    );

    const handleCancelPending = useCallback(() => {
        // Keep `blocked` set until the wristband leaves the frame, otherwise the
        // still-visible code would immediately open a new confirmation.
        setPending(null);
        showFeedback({ kind: 'info', message: 'Scan cancelled — nothing counted.' });
    }, [setPending, showFeedback]);

    const handleUndo = useCallback(() => {
        Alert.alert(
            'Undo the last scan?',
            'This removes the most recent scan for this night and frees its wristband code. It may not be the scan from this device.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Undo',
                    style: 'destructive',
                    onPress: () => {
                        void (async () => {
                            const activeToken = tokenRef.current;
                            if (!activeToken || isUndoing) return;
                            setIsUndoing(true);
                            try {
                                const result = await undoHeadcountScan({
                                    token: activeToken,
                                    // Only a counted code owns a wristband; never
                                    // send a cancelled/refused one to undo.
                                    qrToken:
                                        prefsQrTokenRef.current ||
                                        DEFAULT_WRISTBAND_TOKEN,
                                    eventDayId,
                                });
                                if (result.status === 'noop') {
                                    showFeedback({
                                        kind: 'info',
                                        message:
                                            'There was nothing to undo for this night.',
                                    });
                                } else {
                                    if (typeof result.night_total === 'number') {
                                        setNightTotal(result.night_total);
                                    }
                                    if (typeof result.total === 'number') {
                                        setTotal(result.total);
                                    }
                                    showFeedback({
                                        kind: 'info',
                                        message: 'Last scan removed.',
                                    });
                                    haptic('success');
                                    // The undo response may not echo totals, so
                                    // re-read them to keep the pill accurate.
                                    void refreshTotals();
                                }
                            } catch (error) {
                                if (
                                    error instanceof HeadcountApiError &&
                                    error.status === 401
                                ) {
                                    await handleSessionExpired();
                                    return;
                                }
                                if (
                                    error instanceof HeadcountApiError &&
                                    error.status === 403
                                ) {
                                    setCanUndo(false);
                                    showFeedback({
                                        kind: 'error',
                                        message:
                                            'Undo is restricted to admins.',
                                    });
                                    return;
                                }
                                showFeedback({
                                    kind: 'error',
                                    message:
                                        error instanceof Error
                                            ? error.message
                                            : 'The undo could not be completed.',
                                });
                            } finally {
                                setIsUndoing(false);
                            }
                        })();
                    },
                },
            ]
        );
    }, [eventDayId, handleSessionExpired, isUndoing, refreshTotals, showFeedback]);

    if (isSessionLoading) {
        return (
            <View style={[styles.container, styles.centered]}>
                <StatusBar style="light" />
                <ActivityIndicator size="large" color="#FFF" />
                <Text style={styles.loadingText}>Preparing scanner…</Text>
            </View>
        );
    }

    if (!permission) {
        return (
            <View style={[styles.container, styles.centered]}>
                <StatusBar style="light" />
                <Text style={styles.permissionText}>
                    Requesting camera permission…
                </Text>
            </View>
        );
    }

    if (!permission.granted) {
        return (
            <View style={[styles.container, styles.centered]}>
                <StatusBar style="light" />
                <Ionicons name="camera-outline" size={44} color="#9CA3AF" />
                <Text style={styles.permissionText}>Camera access required</Text>
                <Pressable onPress={requestPermission} style={styles.permissionButton}>
                    <Text style={styles.permissionButtonText}>Grant permission</Text>
                </Pressable>
                <Pressable
                    onPress={() => router.back()}
                    style={styles.permissionSecondary}
                >
                    <Text style={styles.permissionSecondaryText}>Go back</Text>
                </Pressable>
            </View>
        );
    }

    const statusKind = feedback?.kind ?? 'info';
    const statusMessage = !isOnline
        ? 'No connection — scanning paused'
        : isSending
          ? 'Recording…'
          : feedback
            ? feedback.message
            : pendingCode
              ? 'Code scanned — Check-In or Cancel'
              : blocked
                ? 'Lift the wristband away between guests'
                : 'Ready — scan a wristband';

    return (
        <View style={styles.container}>
            <StatusBar style="light" />
            <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={
                    isFocused && isOnline ? handleBarCodeScanned : undefined
                }
            />

            <View style={styles.overlay} pointerEvents="box-none">
                <View style={[styles.topBar, { paddingTop: insets.top + 10 }]}>
                    <TouchableOpacity
                        style={styles.closeButton}
                        onPress={() => router.back()}
                    >
                        <Ionicons name="close" size={22} color="#FFF" />
                    </TouchableOpacity>

                    <View style={styles.topTitles}>
                        <Text style={styles.topTitle} numberOfLines={1}>
                            {eventTitle}
                        </Text>
                        <Text style={styles.topSubtitle} numberOfLines={1}>
                            {dayLabel}
                        </Text>
                    </View>

                    <View style={styles.totalPill}>
                        <Text style={styles.totalValue}>
                            {typeof nightTotal === 'number'
                                ? nightTotal.toLocaleString()
                                : '—'}
                        </Text>
                        <Text style={styles.totalLabel}>tonight</Text>
                    </View>
                </View>

                <View style={styles.centerArea} pointerEvents="none">
                    <View
                        style={[
                            styles.crosshairBox,
                            { width: frameSize, height: frameSize },
                        ]}
                    >
                        <View style={[styles.corner, styles.cornerTL]} />
                        <View style={[styles.corner, styles.cornerTR]} />
                        <View style={[styles.corner, styles.cornerBL]} />
                        <View style={[styles.corner, styles.cornerBR]} />
                    </View>

                    <View
                        style={[
                            styles.statusPill,
                            statusKind === 'success' && styles.statusSuccess,
                            statusKind === 'warning' && styles.statusWarning,
                            statusKind === 'error' && styles.statusError,
                            statusKind === 'info' &&
                                !feedback &&
                                !isSending &&
                                !blocked &&
                                isOnline &&
                                styles.statusReady,
                        ]}
                    >
                        {isSending ? (
                            <ActivityIndicator size="small" color="#FFF" />
                        ) : (
                            <Ionicons
                                name={
                                    statusKind === 'success'
                                        ? 'checkmark-circle'
                                        : statusKind === 'warning'
                                          ? 'alert-circle'
                                          : statusKind === 'error'
                                            ? 'close-circle'
                                            : pendingCode
                                              ? 'qr-code'
                                              : blocked
                                                ? 'arrow-up-circle'
                                                : 'scan-circle'
                                }
                                size={18}
                                color="#FFF"
                            />
                        )}
                        <Text style={styles.statusText}>{statusMessage}</Text>
                    </View>
                </View>

                <View
                    style={[
                        styles.bottomBar,
                        { paddingBottom: insets.bottom + 16 },
                    ]}
                >
                    {pendingCode ? (
                        <View style={styles.confirmCard}>
                            <Text style={styles.confirmLabel}>Wristband code</Text>
                            <Text
                                style={styles.confirmCode}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                            >
                                {wristbandCodeLabel(pendingCode)}
                            </Text>
                            <Text style={styles.confirmHint}>
                                Nothing is counted until you press Check-In.
                            </Text>
                            <View style={styles.confirmActions}>
                                <TouchableOpacity
                                    style={[
                                        styles.confirmCancel,
                                        isSending && styles.confirmButtonDisabled,
                                    ]}
                                    onPress={handleCancelPending}
                                    disabled={isSending}
                                >
                                    <Text style={styles.confirmCancelText}>
                                        Cancel
                                    </Text>
                                </TouchableOpacity>
                                <TouchableOpacity
                                    style={[
                                        styles.confirmCheckIn,
                                        (isSending || !isOnline) &&
                                            styles.confirmButtonDisabled,
                                    ]}
                                    onPress={() => void recordScan(pendingCode)}
                                    disabled={isSending || !isOnline}
                                >
                                    {isSending ? (
                                        <ActivityIndicator
                                            size="small"
                                            color="#FFF"
                                        />
                                    ) : (
                                        <Text style={styles.confirmCheckInText}>
                                            Check-In
                                        </Text>
                                    )}
                                </TouchableOpacity>
                            </View>
                        </View>
                    ) : null}

                    <View style={styles.bottomMeta}>
                        <View style={styles.metaItem}>
                            <Ionicons name="location" size={14} color="#D1D5DB" />
                            <Text style={styles.metaText}>{location}</Text>
                        </View>
                        <View style={styles.metaItem}>
                            <Ionicons name="albums" size={14} color="#D1D5DB" />
                            <Text style={styles.metaText}>
                                {typeof total === 'number'
                                    ? `${total.toLocaleString()} all-time`
                                    : '—'}
                            </Text>
                        </View>
                    </View>

                    {canUndo ? (
                        <TouchableOpacity
                            style={[
                                styles.undoButton,
                                isUndoing && styles.undoButtonDisabled,
                            ]}
                            onPress={handleUndo}
                            disabled={isUndoing}
                        >
                            {isUndoing ? (
                                <ActivityIndicator size="small" color="#FFF" />
                            ) : (
                                <>
                                    <Ionicons
                                        name="arrow-undo"
                                        size={16}
                                        color="#FFF"
                                    />
                                    <Text style={styles.undoText}>Undo last</Text>
                                </>
                            )}
                        </TouchableOpacity>
                    ) : null}

                    <Text style={styles.hint}>
                        Each wristband code admits one person. Lift it away before
                        the next guest.
                    </Text>
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#000' },
    centered: {
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
        gap: 14,
    },
    loadingText: { color: '#D1D5DB', fontSize: 14 },
    permissionText: { color: '#FFF', fontSize: 16, textAlign: 'center' },
    permissionButton: {
        backgroundColor: '#111827',
        paddingHorizontal: 24,
        paddingVertical: 14,
        borderRadius: 12,
        marginTop: 8,
    },
    permissionButtonText: { color: '#FFF', fontWeight: '600', fontSize: 15 },
    permissionSecondary: { paddingVertical: 10 },
    permissionSecondaryText: { color: '#9CA3AF', fontSize: 14 },

    overlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.18)',
        justifyContent: 'space-between',
    },

    topBar: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 16,
        paddingBottom: 12,
    },
    closeButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: 'rgba(0,0,0,0.45)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    topTitles: { flex: 1 },
    topTitle: { color: '#FFF', fontSize: 16, fontWeight: '700' },
    topSubtitle: { color: '#D1D5DB', fontSize: 12, marginTop: 2 },
    totalPill: {
        backgroundColor: 'rgba(0,0,0,0.55)',
        borderRadius: 14,
        paddingHorizontal: 14,
        paddingVertical: 8,
        alignItems: 'center',
        minWidth: 74,
    },
    totalValue: { color: '#FFF', fontSize: 20, fontWeight: '800' },
    totalLabel: { color: '#9CA3AF', fontSize: 10, fontWeight: '600' },

    centerArea: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 26,
    },
    crosshairBox: { position: 'relative' },
    corner: { position: 'absolute', width: 32, height: 32, borderColor: '#22C55E' },
    cornerTL: {
        top: 0,
        left: 0,
        borderTopWidth: 3,
        borderLeftWidth: 3,
        borderTopLeftRadius: 10,
    },
    cornerTR: {
        top: 0,
        right: 0,
        borderTopWidth: 3,
        borderRightWidth: 3,
        borderTopRightRadius: 10,
    },
    cornerBL: {
        bottom: 0,
        left: 0,
        borderBottomWidth: 3,
        borderLeftWidth: 3,
        borderBottomLeftRadius: 10,
    },
    cornerBR: {
        bottom: 0,
        right: 0,
        borderBottomWidth: 3,
        borderRightWidth: 3,
        borderBottomRightRadius: 10,
    },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        maxWidth: '88%',
        paddingHorizontal: 16,
        paddingVertical: 11,
        borderRadius: 999,
        backgroundColor: 'rgba(17,24,39,0.85)',
    },
    statusReady: { backgroundColor: 'rgba(22,101,52,0.92)' },
    statusSuccess: { backgroundColor: 'rgba(21,128,61,0.95)' },
    statusWarning: { backgroundColor: 'rgba(180,83,9,0.95)' },
    statusError: { backgroundColor: 'rgba(153,27,27,0.95)' },
    statusText: {
        color: '#FFF',
        fontSize: 13,
        fontWeight: '600',
        flexShrink: 1,
    },

    bottomBar: {
        paddingHorizontal: 16,
        paddingTop: 12,
        gap: 10,
    },
    confirmCard: {
        backgroundColor: 'rgba(17,24,39,0.94)',
        borderRadius: 18,
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.18)',
        padding: 16,
        gap: 4,
    },
    confirmLabel: {
        color: '#9CA3AF',
        fontSize: 11,
        fontWeight: '700',
        letterSpacing: 0.6,
        textTransform: 'uppercase',
    },
    confirmCode: {
        color: '#FFF',
        fontSize: 28,
        fontWeight: '800',
        letterSpacing: 2,
        fontVariant: ['tabular-nums'],
    },
    confirmHint: {
        color: '#D1D5DB',
        fontSize: 12,
        marginTop: 2,
    },
    confirmActions: {
        flexDirection: 'row',
        gap: 10,
        marginTop: 12,
    },
    confirmCancel: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 12,
        borderWidth: 1,
        borderColor: 'rgba(255,255,255,0.35)',
        paddingVertical: 14,
        minHeight: 50,
    },
    confirmCancelText: { color: '#FFF', fontSize: 15, fontWeight: '700' },
    confirmCheckIn: {
        flex: 1.4,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 12,
        backgroundColor: '#16A34A',
        paddingVertical: 14,
        minHeight: 50,
    },
    confirmCheckInText: { color: '#FFF', fontSize: 16, fontWeight: '800' },
    confirmButtonDisabled: { opacity: 0.55 },
    bottomMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    metaItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    metaText: { color: '#D1D5DB', fontSize: 12 },
    undoButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        alignSelf: 'center',
        backgroundColor: 'rgba(255,255,255,0.16)',
        borderRadius: 999,
        paddingHorizontal: 22,
        paddingVertical: 11,
        minWidth: 140,
    },
    undoButtonDisabled: { opacity: 0.6 },
    undoText: { color: '#FFF', fontSize: 13, fontWeight: '600' },
    hint: {
        color: '#9CA3AF',
        fontSize: 11,
        textAlign: 'center',
        lineHeight: 15,
    },
});
