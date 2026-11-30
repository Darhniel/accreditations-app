import React, {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import {
    ActivityIndicator,
    Alert,
    KeyboardAvoidingView,
    Modal,
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import NetInfo from '@react-native-community/netinfo';
import * as Haptics from 'expo-haptics';

import type {
    HeadcountDay,
    HeadcountEvent,
    HeadcountPrefs,
    HeadcountStats,
    HeadcountUser,
} from '@/types/headcount';
import {
    DEFAULT_HEADCOUNT_EVENT_ID,
    DEFAULT_WRISTBAND_TOKEN,
    HeadcountApiError,
    getHeadcountStats,
    getScannerEventDays,
    getScannerEvents,
    getHeadcountMe,
    loginHeadcount,
    undoHeadcountScan,
} from '@/services/headcountApi';
import {
    clearHeadcountSession,
    daysUntilHeadcountExpiry,
    loadHeadcountPrefs,
    loadHeadcountSession,
    saveHeadcountPrefs,
    saveHeadcountSession,
} from '@/services/headcountSession';
import { canUndoHeadcount, formatWatClock } from '@/utils/headcount';

const POLL_INTERVAL_MS = 15_000;
const FALLBACK_EVENT: HeadcountEvent = {
    id: DEFAULT_HEADCOUNT_EVENT_ID,
    title: "OBI's HOUSE",
    name: "OBI's HOUSE",
    slug: 'obi',
    headcount_mode: true,
};

function errorMessage(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return 'Something went wrong. Please try again.';
}

function isUnauthorised(error: unknown): boolean {
    return error instanceof HeadcountApiError && error.status === 401;
}

function eventTitle(event: HeadcountEvent | null): string {
    if (!event) return 'Headcount';
    return event.title || event.name || `Event ${event.id}`;
}

function dayTitle(day: HeadcountDay | null): string {
    if (!day) return 'Tonight (server picks)';
    const label = day.label || day.name || `Night ${day.id}`;
    return day.date ? `${label} · ${day.date}` : label;
}

/** The organiser keeps exactly one night active at a time. */
function isDayActive(day: HeadcountDay): boolean {
    return day.is_active === true;
}

function dayStateLabel(day: HeadcountDay): {
    text: string;
    tone: 'open' | 'today' | 'closed' | 'idle';
} {
    // Only the active night can be scanned; everything else is informational.
    if (!isDayActive(day)) return { text: 'Not active', tone: 'idle' };
    if (day.is_today && day.accreditation_open === false) {
        return { text: 'Tonight · closed', tone: 'closed' };
    }
    if (day.is_today) return { text: 'Tonight', tone: 'today' };
    if (day.accreditation_open) return { text: 'Open', tone: 'open' };
    return { text: 'Scheduled', tone: 'idle' };
}

export default function HeadcountHomeScreen() {
    const router = useRouter();
    const insets = useSafeAreaInsets();

    const [phase, setPhase] = useState<'loading' | 'login' | 'ready'>('loading');
    const [token, setToken] = useState<string | null>(null);
    const [user, setUser] = useState<HeadcountUser | null>(null);
    const [loginAt, setLoginAt] = useState<number | null>(null);

    const [events, setEvents] = useState<HeadcountEvent[]>([]);
    const [eventId, setEventId] = useState<number | null>(null);
    const [days, setDays] = useState<HeadcountDay[]>([]);
    const [dayId, setDayId] = useState<number | null>(null);
    const [stats, setStats] = useState<HeadcountStats | null>(null);

    const [gate, setGate] = useState('Main gate');
    const [isOnline, setIsOnline] = useState(true);
    const [isBootstrapping, setIsBootstrapping] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isUndoing, setIsUndoing] = useState(false);
    const [lastUpdated, setLastUpdated] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [isLoggingIn, setIsLoggingIn] = useState(false);
    const [loginError, setLoginError] = useState<string | null>(null);

    const [showDayPicker, setShowDayPicker] = useState(false);
    const [showEventPicker, setShowEventPicker] = useState(false);

    const prefsRef = useRef<HeadcountPrefs>({});
    const eventIdRef = useRef<number | null>(null);
    const dayIdRef = useRef<number | null>(null);

    const selectedEvent = useMemo(
        () => events.find((event) => event.id === eventId) ?? null,
        [events, eventId]
    );
    const selectedDay = useMemo(
        () => days.find((day) => day.id === dayId) ?? null,
        [days, dayId]
    );

    const dayCounts = useMemo(() => {
        const map = new Map<number, number>();
        for (const day of stats?.days ?? []) {
            if (
                typeof day.id === 'number' &&
                typeof day.count === 'number'
            ) {
                map.set(day.id, day.count);
            }
        }
        return map;
    }, [stats]);

    const nightsLeft = daysUntilHeadcountExpiry(loginAt);
    // Undo is admin-only; gate staff and organizers never see the button.
    const canUndo = canUndoHeadcount(user);

    const handleSessionExpired = useCallback(async () => {
        await clearHeadcountSession();
        setToken(null);
        setUser(null);
        setLoginAt(null);
        setStats(null);
        setPhase('login');
        setLoginError('Your gate session expired. Sign in again.');
    }, []);

    const fetchStats = useCallback(
        async (silent = true) => {
            if (!token) return;
            const activeEventId =
                eventIdRef.current ?? DEFAULT_HEADCOUNT_EVENT_ID;
            try {
                const data = await getHeadcountStats(
                    token,
                    activeEventId,
                    dayIdRef.current ?? undefined
                );
                setStats(data);
                setLastUpdated(Date.now());
                if (!silent) setError(null);
            } catch (error_) {
                if (isUnauthorised(error_)) {
                    await handleSessionExpired();
                    return;
                }
                if (!silent) setError(errorMessage(error_));
            }
        },
        [token, handleSessionExpired]
    );

    const loadDays = useCallback(
        async (activeToken: string, nextEventId: number, initial: boolean) => {
            let list: HeadcountDay[] = [];
            try {
                list = await getScannerEventDays(activeToken, nextEventId);
            } catch (error_) {
                if (isUnauthorised(error_)) throw error_;
                setNotice(
                    'Could not load the night list. The server will pick tonight when you scan.'
                );
            }

            setDays(list);

            let nextDayId: number | null = dayIdRef.current;
            if (initial) {
                const saved = prefsRef.current.dayId;
                if (saved === null) {
                    nextDayId = null;
                } else if (
                    typeof saved === 'number' &&
                    list.some((day) => day.id === saved && isDayActive(day))
                ) {
                    nextDayId = saved;
                } else {
                    // Only the active night is offered; otherwise let the
                    // server resolve tonight (handles the WAT spillover).
                    nextDayId = null;
                }
            } else if (nextDayId !== null) {
                const selected = list.find((day) => day.id === nextDayId);
                if (!selected || !isDayActive(selected)) {
                    if (selected) {
                        setNotice(
                            'That night is no longer active — using the server’s active night.'
                        );
                    }
                    nextDayId = null;
                }
            }

            dayIdRef.current = nextDayId;
            setDayId(nextDayId);
            await fetchStats(true);
        },
        [fetchStats]
    );

    const bootstrap = useCallback(
        async (activeToken: string) => {
            setIsBootstrapping(true);
            setError(null);
            try {
                try {
                    const me = await getHeadcountMe(activeToken);
                    // Merge so a role from the login payload is not lost when
                    // `/auth/me` omits it.
                    if (me) {
                        setUser((prev) => (prev ? { ...prev, ...me } : me));
                    }
                } catch (error_) {
                    if (isUnauthorised(error_)) throw error_;
                    // A network hiccup must not throw the operator out.
                }

                let list: HeadcountEvent[] = [];
                try {
                    list = await getScannerEvents(activeToken);
                } catch (error_) {
                    if (isUnauthorised(error_)) throw error_;
                    setNotice(
                        "Could not load the event list. Showing OBI's HOUSE (event 106)."
                    );
                }

                const headcountEvents = list.filter(
                    (event) => event.headcount_mode !== false
                );
                if (headcountEvents.length === 0) {
                    headcountEvents.push(FALLBACK_EVENT);
                }

                setEvents(headcountEvents);

                const preferred = prefsRef.current.eventId;
                const chosen =
                    headcountEvents.find(
                        (event) => event.id === preferred
                    ) ?? headcountEvents[0];

                eventIdRef.current = chosen.id;
                setEventId(chosen.id);

                await loadDays(activeToken, chosen.id, true);
            } catch (error_) {
                if (isUnauthorised(error_)) {
                    await handleSessionExpired();
                    return;
                }
                setError(errorMessage(error_));
            } finally {
                setIsBootstrapping(false);
            }
        },
        [handleSessionExpired, loadDays]
    );

    // Restore the gate session and preferences once.
    useEffect(() => {
        let alive = true;
        (async () => {
            const [session, prefs] = await Promise.all([
                loadHeadcountSession(),
                loadHeadcountPrefs(),
            ]);
            if (!alive) return;

            prefsRef.current = prefs;
            setGate(prefs.location || 'Main gate');
            setEmail(prefs.email || '');
            if (typeof prefs.eventId === 'number') {
                eventIdRef.current = prefs.eventId;
                setEventId(prefs.eventId);
            }
            if (prefs.dayId !== undefined) {
                dayIdRef.current = prefs.dayId;
                setDayId(prefs.dayId);
            }

            if (session?.token) {
                setToken(session.token);
                setUser(session.user);
                setLoginAt(session.loginAt);
                setPhase('ready');
            } else {
                setPhase('login');
            }
        })();

        return () => {
            alive = false;
        };
    }, []);

    // Load event/night/totals once a gate session exists. Deferred to the next
    // tick so the bootstrap's first state update does not land inside the
    // effect body (React flags that as a cascading render).
    useEffect(() => {
        if (!token) return;
        const id = setTimeout(() => {
            void bootstrap(token);
        }, 0);
        return () => clearTimeout(id);
    }, [token, bootstrap]);

    // Connectivity.
    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            setIsOnline(
                Boolean(
                    state.isConnected && state.isInternetReachable !== false
                )
            );
        });
        return () => unsubscribe();
    }, []);

    // Refresh nights + totals when the screen regains focus, and totals every
    // 15s. Reloading the nights re-validates the active night after midnight.
    useFocusEffect(
        useCallback(() => {
            if (phase === 'ready' && token) {
                void (async () => {
                    // The scanner records the last wristband payload so undo
                    // can target the right code after returning here.
                    prefsRef.current = await loadHeadcountPrefs();
                    await loadDays(
                        token,
                        eventIdRef.current ?? DEFAULT_HEADCOUNT_EVENT_ID,
                        false
                    );
                })();
            }
        }, [phase, token, loadDays])
    );

    useEffect(() => {
        if (phase !== 'ready' || !token) return;
        const id = setInterval(() => {
            void fetchStats(true);
        }, POLL_INTERVAL_MS);
        return () => clearInterval(id);
    }, [phase, token, fetchStats]);

    // Notices fade out.
    useEffect(() => {
        if (!notice) return;
        const id = setTimeout(() => setNotice(null), 6000);
        return () => clearTimeout(id);
    }, [notice]);

    const handleLogin = async () => {
        const cleanEmail = email.trim();
        if (!cleanEmail || !password) {
            setLoginError('Enter the gate email and password.');
            return;
        }

        setIsLoggingIn(true);
        setLoginError(null);
        try {
            const result = await loginHeadcount(cleanEmail, password);
            await saveHeadcountSession(result.token, result.user);
            await saveHeadcountPrefs({ email: cleanEmail });
            prefsRef.current = {
                ...prefsRef.current,
                email: cleanEmail,
            };

            setToken(result.token);
            setUser(result.user);
            setLoginAt(Date.now());
            setPassword('');
            setPhase('ready');
        } catch (error_) {
            setLoginError(errorMessage(error_));
        } finally {
            setIsLoggingIn(false);
        }
    };

    const handleGateLogout = () => {
        Alert.alert(
            'Sign out of the gate?',
            'Live totals stop refreshing until you sign in again.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Sign out',
                    style: 'destructive',
                    onPress: () => {
                        void (async () => {
                            await clearHeadcountSession();
                            setToken(null);
                            setUser(null);
                            setLoginAt(null);
                            setStats(null);
                            setPhase('login');
                        })();
                    },
                },
            ]
        );
    };

    const handleSelectDay = async (nextDayId: number | null) => {
        setShowDayPicker(false);
        if (nextDayId !== null) {
            const day = days.find((item) => item.id === nextDayId);
            if (!day || !isDayActive(day)) {
                setNotice('Only the active night can be selected.');
                return;
            }
        }
        dayIdRef.current = nextDayId;
        setDayId(nextDayId);
        await saveHeadcountPrefs({ dayId: nextDayId });
        prefsRef.current = { ...prefsRef.current, dayId: nextDayId };
        await fetchStats(false);
    };

    const handleSelectEvent = async (nextEventId: number) => {
        setShowEventPicker(false);
        if (nextEventId === eventIdRef.current) return;
        eventIdRef.current = nextEventId;
        setEventId(nextEventId);
        dayIdRef.current = null;
        setDayId(null);
        await saveHeadcountPrefs({ eventId: nextEventId, dayId: undefined });
        prefsRef.current = {
            ...prefsRef.current,
            eventId: nextEventId,
            dayId: undefined,
        };
        if (token) {
            try {
                await loadDays(token, nextEventId, true);
            } catch (error_) {
                if (isUnauthorised(error_)) await handleSessionExpired();
                else setError(errorMessage(error_));
            }
        }
    };

    const handleRefresh = async () => {
        setIsRefreshing(true);
        if (token) {
            await loadDays(
                token,
                eventIdRef.current ?? DEFAULT_HEADCOUNT_EVENT_ID,
                false
            );
        }
        setIsRefreshing(false);
    };

    const handleUndo = () => {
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
                            if (!token) return;
                            setIsUndoing(true);
                            try {
                                const result = await undoHeadcountScan({
                                    token,
                                    qrToken:
                                        prefsRef.current.lastQrToken ||
                                        DEFAULT_WRISTBAND_TOKEN,
                                    eventDayId: dayIdRef.current ?? undefined,
                                });
                                if (result.status === 'noop') {
                                    setNotice(
                                        'There was nothing to undo for this night.'
                                    );
                                } else {
                                    setNotice('Last scan removed.');
                                    void Haptics.notificationAsync(
                                        Haptics.NotificationFeedbackType.Success
                                    ).catch(() => {});
                                    await fetchStats(true);
                                }
                            } catch (error_) {
                                if (isUnauthorised(error_)) {
                                    await handleSessionExpired();
                                } else if (
                                    error_ instanceof HeadcountApiError &&
                                    error_.status === 403
                                ) {
                                    setNotice('Undo is restricted to admins.');
                                } else {
                                    setError(errorMessage(error_));
                                }
                            } finally {
                                setIsUndoing(false);
                            }
                        })();
                    },
                },
            ]
        );
    };

    const openScanner = () => {
        if (!selectedEvent) return;
        router.push({
            pathname: '/(main)/headcount/scan',
            params: {
                eventId: String(selectedEvent.id),
                dayId: typeof dayId === 'number' ? String(dayId) : '',
                location: gate.trim() || 'Main gate',
                title: eventTitle(selectedEvent),
                dayLabel: dayTitle(selectedDay),
            },
        });
    };

    if (phase === 'loading') {
        return (
            <View style={[styles.container, styles.centered]}>
                <StatusBar style="dark" />
                <ActivityIndicator size="large" color="#111827" />
                <Text style={styles.loadingText}>Loading gate tools…</Text>
            </View>
        );
    }

    if (phase === 'login') {
        return (
            <KeyboardAvoidingView
                style={styles.container}
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
                <StatusBar style="dark" />
                <ScrollView
                    contentContainerStyle={[
                        styles.loginScroll,
                        { paddingTop: insets.top + 24 },
                    ]}
                    keyboardShouldPersistTaps="handled"
                >
                    <TouchableOpacity
                        onPress={() => router.back()}
                        style={styles.backLink}
                    >
                        <Ionicons name="chevron-back" size={20} color="#6B7280" />
                        <Text style={styles.backLinkText}>Back</Text>
                    </TouchableOpacity>

                    <View style={styles.loginCard}>
                        <View style={styles.loginIcon}>
                            <Ionicons name="people" size={26} color="#166534" />
                        </View>
                        <Text style={styles.loginTitle}>Gate access</Text>
                        <Text style={styles.loginSubtitle}>
                            Sign in with the accreditation account the organiser
                            supplied. This is separate from your app login.
                        </Text>

                        <Text style={styles.fieldLabel}>Gate email</Text>
                        <TextInput
                            value={email}
                            onChangeText={setEmail}
                            autoCapitalize="none"
                            autoCorrect={false}
                            keyboardType="email-address"
                            placeholder="accreditation@example.com"
                            placeholderTextColor="#9CA3AF"
                            style={styles.input}
                            editable={!isLoggingIn}
                        />

                        <Text style={styles.fieldLabel}>Password</Text>
                        <View style={styles.passwordRow}>
                            <TextInput
                                value={password}
                                onChangeText={setPassword}
                                secureTextEntry={!showPassword}
                                placeholder="Gate password"
                                placeholderTextColor="#9CA3AF"
                                style={[styles.input, styles.passwordInput]}
                                editable={!isLoggingIn}
                                onSubmitEditing={() => void handleLogin()}
                            />
                            <TouchableOpacity
                                onPress={() => setShowPassword((value) => !value)}
                                style={styles.passwordToggle}
                            >
                                <Ionicons
                                    name={showPassword ? 'eye-off' : 'eye'}
                                    size={20}
                                    color="#6B7280"
                                />
                            </TouchableOpacity>
                        </View>

                        {loginError ? (
                            <Text style={styles.errorText}>{loginError}</Text>
                        ) : null}

                        <TouchableOpacity
                            style={[
                                styles.primaryButton,
                                isLoggingIn && styles.buttonDisabled,
                            ]}
                            onPress={() => void handleLogin()}
                            disabled={isLoggingIn}
                        >
                            {isLoggingIn ? (
                                <ActivityIndicator color="#FFF" />
                            ) : (
                                <Text style={styles.primaryButtonText}>
                                    Sign in
                                </Text>
                            )}
                        </TouchableOpacity>

                        <Text style={styles.loginHint}>
                            The gate credentials are not part of the integration
                            document — request them from the organiser.
                        </Text>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        );
    }

    return (
        <View style={styles.container}>
            <StatusBar style="dark" />

            <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
                <View style={styles.headerInner}>
                    <TouchableOpacity
                        onPress={() => router.back()}
                        style={styles.headerBack}
                    >
                        <Ionicons name="chevron-back" size={24} color="#111827" />
                    </TouchableOpacity>
                    <View style={styles.headerTitles}>
                        <Text style={styles.headerTitle} numberOfLines={1}>
                            {eventTitle(selectedEvent)}
                        </Text>
                        <Text style={styles.headerSubtitle} numberOfLines={1}>
                            Headcount · {user?.full_name || user?.email || 'Gate'}
                        </Text>
                    </View>
                    <TouchableOpacity
                        onPress={handleGateLogout}
                        style={styles.headerAction}
                    >
                        <Ionicons name="log-out-outline" size={22} color="#B91C1C" />
                    </TouchableOpacity>
                </View>
            </View>

            <ScrollView
                contentContainerStyle={[
                    styles.content,
                    { paddingBottom: insets.bottom + 32 },
                ]}
                refreshControl={
                    <RefreshControl
                        refreshing={isRefreshing}
                        onRefresh={() => void handleRefresh()}
                        tintColor="#111827"
                    />
                }
            >
                {!isOnline ? (
                    <View style={styles.offlineBanner}>
                        <Ionicons name="cloud-offline" size={18} color="#92400E" />
                        <Text style={styles.offlineText}>
                            Offline. Every headcount scan is a live write, so
                            scanning is paused until the connection returns.
                        </Text>
                    </View>
                ) : null}

                {notice ? (
                    <View style={styles.noticeBanner}>
                        <Text style={styles.noticeText}>{notice}</Text>
                    </View>
                ) : null}

                {error ? (
                    <View style={styles.errorBanner}>
                        <Text style={styles.errorBannerText}>{error}</Text>
                        <TouchableOpacity onPress={() => setError(null)}>
                            <Ionicons name="close" size={18} color="#7F1D1D" />
                        </TouchableOpacity>
                    </View>
                ) : null}

                <View style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                        <Text style={styles.cardLabel}>Night</Text>
                        <TouchableOpacity
                            onPress={() => setShowDayPicker(true)}
                            style={styles.linkButton}
                        >
                            <Text style={styles.linkButtonText}>Change</Text>
                        </TouchableOpacity>
                    </View>
                    <Text style={styles.nightTitle}>
                        {dayTitle(selectedDay)}
                    </Text>
                    <View style={styles.badgeRow}>
                        {selectedDay ? (
                            <Badge
                                text={dayStateLabel(selectedDay).text}
                                tone={dayStateLabel(selectedDay).tone}
                            />
                        ) : (
                            <Badge text="Server picks tonight" tone="idle" />
                        )}
                        <Badge
                            text={`${days.length || selectedEvent?.day_count || 0} nights`}
                            tone="idle"
                        />
                    </View>
                    {selectedDay?.start_time ? (
                        <Text style={styles.mutedLine}>
                            Starts {selectedDay.start_time}
                        </Text>
                    ) : null}
                </View>

                <View style={styles.statsRow}>
                    <StatCard
                        label="Tonight"
                        value={stats?.night_total}
                        accent
                    />
                    <StatCard label="Today" value={stats?.today_total} />
                    <StatCard label="All-time" value={stats?.total} />
                </View>

                <View style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                        <Text style={styles.cardLabel}>Gate name</Text>
                        <Text style={styles.mutedSmall}>
                            Shown on the dashboard
                        </Text>
                    </View>
                    <TextInput
                        value={gate}
                        onChangeText={setGate}
                        onEndEditing={() => {
                            const next = gate.trim() || 'Main gate';
                            setGate(next);
                            void saveHeadcountPrefs({ location: next });
                            prefsRef.current = {
                                ...prefsRef.current,
                                location: next,
                            };
                        }}
                        placeholder="Main gate"
                        placeholderTextColor="#9CA3AF"
                        style={styles.input}
                    />
                </View>

                <TouchableOpacity
                    style={[
                        styles.scanButton,
                        (!isOnline || !selectedEvent) && styles.buttonDisabled,
                    ]}
                    onPress={openScanner}
                    disabled={!isOnline || !selectedEvent}
                >
                    <Ionicons name="scan" size={22} color="#FFF" />
                    <Text style={styles.scanButtonText}>Start scanning</Text>
                </TouchableOpacity>

                <View style={styles.secondaryRow}>
                    {canUndo ? (
                        <TouchableOpacity
                            style={[
                                styles.secondaryButton,
                                isUndoing && styles.buttonDisabled,
                            ]}
                            onPress={handleUndo}
                            disabled={isUndoing}
                        >
                            {isUndoing ? (
                                <ActivityIndicator size="small" color="#111827" />
                            ) : (
                                <>
                                    <Ionicons
                                        name="arrow-undo"
                                        size={18}
                                        color="#111827"
                                    />
                                    <Text style={styles.secondaryButtonText}>
                                        Undo last
                                    </Text>
                                </>
                            )}
                        </TouchableOpacity>
                    ) : null}

                    <TouchableOpacity
                        style={styles.secondaryButton}
                        onPress={() => void handleRefresh()}
                    >
                        <Ionicons name="refresh" size={18} color="#111827" />
                        <Text style={styles.secondaryButtonText}>Refresh</Text>
                    </TouchableOpacity>

                    {events.length > 1 ? (
                        <TouchableOpacity
                            style={styles.secondaryButton}
                            onPress={() => setShowEventPicker(true)}
                        >
                            <Ionicons name="calendar" size={18} color="#111827" />
                            <Text style={styles.secondaryButtonText}>Event</Text>
                        </TouchableOpacity>
                    ) : null}
                </View>

                <View style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                        <Text style={styles.cardLabel}>Recent scans</Text>
                        <Text style={styles.mutedSmall}>
                            Last sync {formatWatClock(lastUpdated ? new Date(lastUpdated).toISOString() : null)}
                        </Text>
                    </View>

                    {(stats?.recent ?? []).length === 0 ? (
                        <Text style={styles.emptyText}>
                            No scans recorded for this night yet.
                        </Text>
                    ) : (
                        (stats?.recent ?? []).slice(0, 6).map((scan, index) => (
                            <View
                                key={`${scan.id ?? scan.scanned_at}-${index}`}
                                style={styles.recentRow}
                            >
                                <View style={styles.recentDot} />
                                <Text style={styles.recentTime}>
                                    {formatWatClock(scan.scanned_at)}
                                </Text>
                                <Text style={styles.recentGate} numberOfLines={1}>
                                    {scan.code ? `${scan.code} · ` : ''}
                                    {scan.location || scan.gate || gate}
                                </Text>
                            </View>
                        ))
                    )}

                    {stats?.last_scan_at ? (
                        <Text style={styles.mutedLine}>
                            Last entry {formatWatClock(stats.last_scan_at)}
                        </Text>
                    ) : null}
                </View>

                <View style={styles.footer}>
                    {isBootstrapping ? (
                        <Text style={styles.footerText}>Refreshing event data…</Text>
                    ) : null}
                    {nightsLeft !== null ? (
                        <Text
                            style={[
                                styles.footerText,
                                nightsLeft <= 1 && styles.footerWarning,
                            ]}
                        >
                            {nightsLeft <= 1
                                ? 'Gate session expires soon — sign in again before the gate opens.'
                                : `Gate session valid for ${nightsLeft} more day${nightsLeft === 1 ? '' : 's'}.`}
                        </Text>
                    ) : null}
                    <Text style={styles.footerText}>
                        Each wristband code admits one person; a second scan is refused.
                    </Text>
                    <Text style={styles.footerText}>
                        Live totals refresh every 15 seconds. Scans are written
                        to the organiser immediately.
                    </Text>
                </View>
            </ScrollView>

            <Modal
                visible={showDayPicker}
                transparent
                animationType="slide"
                onRequestClose={() => setShowDayPicker(false)}
            >
                <Pressable
                    style={styles.modalBackdrop}
                    onPress={() => setShowDayPicker(false)}
                >
                    <Pressable
                        style={[styles.modalSheet, { paddingBottom: insets.bottom + 16 }]}
                        onPress={(event) => event.stopPropagation()}
                    >
                        <View style={styles.modalHandle} />
                        <Text style={styles.modalTitle}>Choose a night</Text>
                        <ScrollView style={styles.modalList}>
                            <TouchableOpacity
                                style={[
                                    styles.modalRow,
                                    dayId === null && styles.modalRowSelected,
                                ]}
                                onPress={() => void handleSelectDay(null)}
                            >
                                <View style={styles.modalRowText}>
                                    <Text style={styles.modalRowTitle}>
                                        Tonight (server picks)
                                    </Text>
                                    <Text style={styles.modalRowSubtitle}>
                                        Handles the 00:00–06:00 WAT spillover
                                    </Text>
                                </View>
                                {dayId === null ? (
                                    <Ionicons name="checkmark" size={20} color="#166534" />
                                ) : null}
                            </TouchableOpacity>

                            {days.map((day) => {
                                const state = dayStateLabel(day);
                                const count = dayCounts.get(day.id);
                                const active = isDayActive(day);
                                return (
                                    <TouchableOpacity
                                        key={day.id}
                                        style={[
                                            styles.modalRow,
                                            dayId === day.id && styles.modalRowSelected,
                                            !active && styles.modalRowDisabled,
                                        ]}
                                        onPress={() => void handleSelectDay(day.id)}
                                        disabled={!active}
                                    >
                                        <View style={styles.modalRowText}>
                                            <Text style={styles.modalRowTitle}>
                                                {day.label || day.name || `Night ${day.id}`}
                                            </Text>
                                            <Text style={styles.modalRowSubtitle}>
                                                {day.date}
                                                {active ? '' : ' · not active'}
                                                {typeof count === 'number'
                                                    ? ` · ${count.toLocaleString()} counted`
                                                    : ''}
                                            </Text>
                                        </View>
                                        <Badge text={state.text} tone={state.tone} />
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>
                    </Pressable>
                </Pressable>
            </Modal>

            <Modal
                visible={showEventPicker}
                transparent
                animationType="slide"
                onRequestClose={() => setShowEventPicker(false)}
            >
                <Pressable
                    style={styles.modalBackdrop}
                    onPress={() => setShowEventPicker(false)}
                >
                    <Pressable
                        style={[styles.modalSheet, { paddingBottom: insets.bottom + 16 }]}
                        onPress={(event) => event.stopPropagation()}
                    >
                        <View style={styles.modalHandle} />
                        <Text style={styles.modalTitle}>Choose an event</Text>
                        <ScrollView style={styles.modalList}>
                            {events.map((event) => (
                                <TouchableOpacity
                                    key={event.id}
                                    style={[
                                        styles.modalRow,
                                        eventId === event.id && styles.modalRowSelected,
                                    ]}
                                    onPress={() => void handleSelectEvent(event.id)}
                                >
                                    <View style={styles.modalRowText}>
                                        <Text style={styles.modalRowTitle}>
                                            {eventTitle(event)}
                                        </Text>
                                        <Text style={styles.modalRowSubtitle}>
                                            Event {event.id}
                                            {event.slug ? ` · ${event.slug}` : ''}
                                        </Text>
                                    </View>
                                    {eventId === event.id ? (
                                        <Ionicons name="checkmark" size={20} color="#166534" />
                                    ) : null}
                                </TouchableOpacity>
                            ))}
                        </ScrollView>
                    </Pressable>
                </Pressable>
            </Modal>
        </View>
    );
}

function StatCard({
    label,
    value,
    accent = false,
}: {
    label: string;
    value: number | undefined;
    accent?: boolean;
}) {
    return (
        <View style={[styles.statCard, accent && styles.statCardAccent]}>
            <Text style={[styles.statValue, accent && styles.statValueAccent]}>
                {typeof value === 'number' ? value.toLocaleString() : '—'}
            </Text>
            <Text style={[styles.statLabel, accent && styles.statLabelAccent]}>
                {label}
            </Text>
        </View>
    );
}

function Badge({
    text,
    tone,
}: {
    text: string;
    tone: 'open' | 'today' | 'closed' | 'idle';
}) {
    return (
        <View
            style={[
                styles.badge,
                tone === 'open' && styles.badgeOpen,
                tone === 'today' && styles.badgeToday,
                tone === 'closed' && styles.badgeClosed,
                tone === 'idle' && styles.badgeIdle,
            ]}
        >
            <Text
                style={[
                    styles.badgeText,
                    tone === 'open' && styles.badgeTextOpen,
                    tone === 'today' && styles.badgeTextToday,
                    tone === 'closed' && styles.badgeTextClosed,
                    tone === 'idle' && styles.badgeTextIdle,
                ]}
            >
                {text}
            </Text>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#F3F4F6' },
    centered: { justifyContent: 'center', alignItems: 'center', gap: 12 },
    loadingText: { color: '#6B7280', fontSize: 14 },

    loginScroll: {
        flexGrow: 1,
        paddingHorizontal: 20,
        paddingBottom: 32,
        justifyContent: 'center',
    },
    backLink: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        marginBottom: 16,
        paddingVertical: 6,
    },
    backLinkText: { color: '#6B7280', fontSize: 15, fontWeight: '600' },
    loginCard: {
        width: '100%',
        maxWidth: 460,
        alignSelf: 'center',
        backgroundColor: '#FFF',
        borderRadius: 20,
        padding: 24,
        borderWidth: 1,
        borderColor: '#E5E7EB',
    },
    loginIcon: {
        width: 52,
        height: 52,
        borderRadius: 26,
        backgroundColor: '#DCFCE7',
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 16,
    },
    loginTitle: { fontSize: 24, fontWeight: '700', color: '#111827' },
    loginSubtitle: {
        fontSize: 14,
        color: '#6B7280',
        lineHeight: 20,
        marginTop: 6,
        marginBottom: 20,
    },
    fieldLabel: {
        fontSize: 13,
        fontWeight: '600',
        color: '#374151',
        marginBottom: 6,
        marginTop: 12,
    },
    input: {
        backgroundColor: '#F9FAFB',
        borderWidth: 1,
        borderColor: '#D1D5DB',
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 12,
        fontSize: 16,
        color: '#111827',
    },
    passwordRow: { flexDirection: 'row', alignItems: 'center' },
    passwordInput: { flex: 1, paddingRight: 44 },
    passwordToggle: {
        position: 'absolute',
        right: 12,
        padding: 4,
    },
    errorText: {
        color: '#B91C1C',
        fontSize: 13,
        marginTop: 12,
        lineHeight: 18,
    },
    primaryButton: {
        backgroundColor: '#111827',
        borderRadius: 12,
        paddingVertical: 15,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 20,
        minHeight: 50,
    },
    primaryButtonText: { color: '#FFF', fontSize: 16, fontWeight: '700' },
    buttonDisabled: { opacity: 0.5 },
    loginHint: {
        fontSize: 12,
        color: '#9CA3AF',
        lineHeight: 17,
        marginTop: 14,
        textAlign: 'center',
    },

    header: {
        paddingHorizontal: 16,
        paddingBottom: 12,
        backgroundColor: '#FFF',
        borderBottomWidth: 1,
        borderBottomColor: '#E5E7EB',
    },
    headerInner: {
        flexDirection: 'row',
        alignItems: 'center',
        width: '100%',
        maxWidth: 720,
        alignSelf: 'center',
    },
    headerBack: { padding: 4, marginRight: 4 },
    headerTitles: { flex: 1 },
    headerTitle: { fontSize: 20, fontWeight: '700', color: '#111827' },
    headerSubtitle: { fontSize: 13, color: '#6B7280', marginTop: 2 },
    headerAction: { padding: 8 },

    content: { padding: 16, width: '100%', maxWidth: 720, alignSelf: 'center' },

    offlineBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        backgroundColor: '#FEF3C7',
        borderWidth: 1,
        borderColor: '#FDE68A',
        borderRadius: 12,
        padding: 12,
        marginBottom: 12,
    },
    offlineText: { flex: 1, color: '#92400E', fontSize: 13, lineHeight: 18 },
    noticeBanner: {
        backgroundColor: '#EFF6FF',
        borderWidth: 1,
        borderColor: '#BFDBFE',
        borderRadius: 12,
        padding: 12,
        marginBottom: 12,
    },
    noticeText: { color: '#1E40AF', fontSize: 13, lineHeight: 18 },
    errorBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        backgroundColor: '#FEF2F2',
        borderWidth: 1,
        borderColor: '#FECACA',
        borderRadius: 12,
        padding: 12,
        marginBottom: 12,
    },
    errorBannerText: { flex: 1, color: '#7F1D1D', fontSize: 13, lineHeight: 18 },

    card: {
        backgroundColor: '#FFF',
        borderRadius: 16,
        borderWidth: 1,
        borderColor: '#E5E7EB',
        padding: 16,
        marginBottom: 12,
    },
    cardHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
    },
    cardLabel: {
        fontSize: 12,
        fontWeight: '700',
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: '#6B7280',
    },
    linkButton: { paddingVertical: 4, paddingHorizontal: 4 },
    linkButtonText: { color: '#166534', fontWeight: '700', fontSize: 13 },
    nightTitle: {
        fontSize: 20,
        fontWeight: '700',
        color: '#111827',
        marginTop: 8,
    },
    badgeRow: { flexDirection: 'row', gap: 8, marginTop: 10, flexWrap: 'wrap' },
    mutedLine: { fontSize: 12, color: '#6B7280', marginTop: 8 },
    mutedSmall: { fontSize: 12, color: '#9CA3AF' },

    badge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
    badgeText: { fontSize: 11, fontWeight: '700' },
    badgeOpen: { backgroundColor: '#DCFCE7' },
    badgeTextOpen: { color: '#166534' },
    badgeToday: { backgroundColor: '#DBEAFE' },
    badgeTextToday: { color: '#1D4ED8' },
    badgeClosed: { backgroundColor: '#FEE2E2' },
    badgeTextClosed: { color: '#991B1B' },
    badgeIdle: { backgroundColor: '#F3F4F6' },
    badgeTextIdle: { color: '#4B5563' },

    statsRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
    statCard: {
        flex: 1,
        backgroundColor: '#FFF',
        borderRadius: 16,
        borderWidth: 1,
        borderColor: '#E5E7EB',
        paddingVertical: 16,
        paddingHorizontal: 10,
        alignItems: 'center',
    },
    statCardAccent: { backgroundColor: '#111827', borderColor: '#111827' },
    statValue: { fontSize: 26, fontWeight: '800', color: '#111827' },
    statValueAccent: { color: '#FFF' },
    statLabel: {
        fontSize: 12,
        fontWeight: '600',
        color: '#6B7280',
        marginTop: 4,
    },
    statLabelAccent: { color: '#D1D5DB' },

    scanButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        backgroundColor: '#166534',
        borderRadius: 14,
        paddingVertical: 18,
        marginBottom: 12,
    },
    scanButtonText: { color: '#FFF', fontSize: 17, fontWeight: '700' },

    secondaryRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
    secondaryButton: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: '#FFF',
        borderWidth: 1,
        borderColor: '#D1D5DB',
        borderRadius: 12,
        paddingVertical: 12,
        minHeight: 44,
    },
    secondaryButtonText: { color: '#111827', fontSize: 13, fontWeight: '600' },

    recentRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#F3F4F6',
    },
    recentDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: '#22C55E',
    },
    recentTime: { fontSize: 14, fontWeight: '600', color: '#111827' },
    recentGate: { flex: 1, fontSize: 13, color: '#6B7280', textAlign: 'right' },
    emptyText: { fontSize: 13, color: '#9CA3AF', marginTop: 10 },

    footer: { paddingHorizontal: 4, paddingTop: 4, gap: 6 },
    footerText: { fontSize: 12, color: '#9CA3AF', lineHeight: 17 },
    footerWarning: { color: '#B45309', fontWeight: '600' },

    modalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(17, 24, 39, 0.45)',
        justifyContent: 'flex-end',
    },
    modalSheet: {
        backgroundColor: '#FFF',
        borderTopLeftRadius: 24,
        borderTopRightRadius: 24,
        paddingTop: 10,
        paddingHorizontal: 16,
        maxHeight: '80%',
    },
    modalHandle: {
        width: 44,
        height: 5,
        borderRadius: 3,
        backgroundColor: '#E5E7EB',
        alignSelf: 'center',
        marginBottom: 12,
    },
    modalTitle: {
        fontSize: 18,
        fontWeight: '700',
        color: '#111827',
        marginBottom: 8,
    },
    modalList: { maxHeight: 480 },
    modalRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        paddingVertical: 14,
        paddingHorizontal: 12,
        borderRadius: 12,
    },
    modalRowSelected: { backgroundColor: '#F0FDF4' },
    modalRowDisabled: { opacity: 0.45 },
    modalRowText: { flex: 1 },
    modalRowTitle: { fontSize: 15, fontWeight: '600', color: '#111827' },
    modalRowSubtitle: { fontSize: 12, color: '#6B7280', marginTop: 2 },
});
