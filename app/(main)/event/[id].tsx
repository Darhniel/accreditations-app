import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    FlatList,
    Modal,
    Platform,
    RefreshControl,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import NetInfo from '@react-native-community/netinfo';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import { searchGuests } from '@/services/api';
import {
    getOrganizerGuests,
    getOrganizerStaff,
    isAbortError,
    OrganizerApiError,
    toOrganizerActivityLog,
} from '@/services/organizerApi';
import { ActivityLog, GuestSummary, PendingAction } from '@/types';
import {
    cacheGuestList,
    cacheStaffList,
    clearConflicts,
    getCachedGuestCount,
    getCachedStaffCount,
    getConflictCount,
    getLocalActivityLog,
    getPendingCount,
    getRecentConflicts,
    getRosterLastSynced,
    retryConflicts,
    searchLocalGuests,
} from '@/services/database';
import { subscribeToSync, SyncEvent, triggerSync } from '@/services/sync';
import ResultModal from '../../../components/ResultModal';

const ROSTER_TTL_MS = 5 * 60 * 1000;

function activityForGuest(guest: GuestSummary): ActivityLog {
    const now = new Date();
    return {
        id: guest.id,
        guest_name: guest.names,
        category_name: guest.category_name,
        verified_by_name: null,
        location_name: null,
        date: guest.accredited_today?.date ?? now.toISOString().slice(0, 10),
        time:
            guest.accredited_today?.time ??
            now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        is_accredited: true,
    };
}

function actionLabel(type: PendingAction['action_type']): string {
    if (type === 'guest_gift') return 'Gift collection';
    if (type === 'staff_checkin') return 'Staff check-in';
    return 'Guest check-in';
}

export default function CheckInScreen() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const parsedEventId = Number.parseInt(id ?? '', 10);
    const eventId = Number.isFinite(parsedEventId) ? parsedEventId : 0;
    const router = useRouter();
    const insets = useSafeAreaInsets();

    const [isOnline, setIsOnline] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<GuestSummary[]>([]);
    const [isSearching, setIsSearching] = useState(false);

    const [activityLog, setActivityLog] = useState<ActivityLog[]>([]);
    const [pendingCount, setPendingCount] = useState(0);
    const [conflictCount, setConflictCount] = useState(0);
    const [conflicts, setConflicts] = useState<PendingAction[]>([]);
    const [showConflicts, setShowConflicts] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isRosterSyncing, setIsRosterSyncing] = useState(false);
    const [rosterProgress, setRosterProgress] = useState<{
        page: number;
        loaded: number;
        total: number | null;
    } | null>(null);
    const [rosterStatus, setRosterStatus] = useState<
        'loading' | 'ready' | 'cached' | 'missing' | 'error'
    >('loading');
    const [cachedGuestCount, setCachedGuestCount] = useState(0);
    const [cachedStaffCount, setCachedStaffCount] = useState(0);
    const [lastSynced, setLastSynced] = useState<number | null>(null);

    const [syncStatus, setSyncStatus] = useState<{
        active: boolean;
        current: number;
        total: number;
        identifier: string;
    } | null>(null);

    const [autoResult, setAutoResult] = useState<{
        success: 'true' | 'false' | 'queued';
        message: string;
        guest: GuestSummary | null;
    } | null>(null);

    const autoResultTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const fetchInFlightRef = useRef(false);
    const lastFetchRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortRef.current?.abort();
        };
    }, []);

    // ==========================================
    // AUTO-DISMISS RESULT MODAL
    // ==========================================
    useEffect(() => {
        if (autoResult) {
            if (autoResultTimer.current) clearTimeout(autoResultTimer.current);
            autoResultTimer.current = setTimeout(() => {
                setAutoResult(null);
            }, 2500);
        }
        return () => {
            if (autoResultTimer.current) clearTimeout(autoResultTimer.current);
        };
    }, [autoResult]);

    // ==========================================
    // NETWORK LISTENER
    // ==========================================

    // Connectivity-driven sync lives in useSyncManager (main layout) so it
    // also runs after login and on app foreground, not only on this screen.
    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            setIsOnline(
                Boolean(state.isConnected && state.isInternetReachable !== false)
            );
        });
        return () => unsubscribe();
    }, []);

    const updateQueueState = useCallback(async () => {
        if (!Number.isFinite(eventId)) return;
        const [count, openConflicts] = await Promise.all([
            getPendingCount(eventId),
            getConflictCount(eventId),
        ]);
        if (!mountedRef.current) return;
        setPendingCount(count);
        setConflictCount(openConflicts);
        setConflicts(
            openConflicts > 0 ? await getRecentConflicts(eventId) : []
        );
    }, [eventId]);

    const hydrateFromCache = useCallback(async () => {
        const [guestCount, staffCount, syncedAt, log] = await Promise.all([
            getCachedGuestCount(),
            getCachedStaffCount(),
            getRosterLastSynced(),
            getLocalActivityLog(),
        ]);
        if (mountedRef.current) {
            setCachedGuestCount(guestCount);
            setCachedStaffCount(staffCount);
            setLastSynced(syncedAt);
            if (log.length > 0) setActivityLog(log);
        }
        return { guestCount, staffCount };
    }, []);

    /**
     * The roster is global (the organizer API has no event id), so this is
     * cached once. The screen hydrates from SQLite immediately and refreshes
     * in the background; online scanning never waits for the 14k download.
     */
    const loadEventData = useCallback(
        async (force = false) => {
            if (fetchInFlightRef.current) return;

            const cached = await hydrateFromCache();
            if (!mountedRef.current) return;

            // A focus event and the connectivity effect can both reach this
            // point while the hydration read is in flight; only one download
            // should proceed.
            if (fetchInFlightRef.current) return;

            if (cached.guestCount > 0) {
                setRosterStatus('cached');
            } else if (!isOnline) {
                setRosterStatus('missing');
                return;
            } else {
                setRosterStatus('loading');
            }

            if (!isOnline) return;

            const isFresh =
                cached.guestCount > 0 &&
                Date.now() - lastFetchRef.current < ROSTER_TTL_MS;
            if (!force && isFresh) return;

            fetchInFlightRef.current = true;
            setIsRosterSyncing(true);
            setRosterProgress(
                cached.guestCount > 0
                    ? {
                        page: 0,
                        loaded: cached.guestCount,
                        total: cached.guestCount,
                    }
                    : null
            );

            const controller = new AbortController();
            abortRef.current = controller;

            try {
                const guests = await getOrganizerGuests({
                    signal: controller.signal,
                    onProgress: (progress) => {
                        if (mountedRef.current) setRosterProgress(progress);
                    },
                });
                await cacheGuestList(guests);
                if (!mountedRef.current) return;

                setCachedGuestCount(guests.length);
                setRosterStatus('ready');
                setActivityLog(toOrganizerActivityLog(guests));
                setLastSynced(Date.now());
                lastFetchRef.current = Date.now();

                try {
                    const staff = await getOrganizerStaff({
                        signal: controller.signal,
                    });
                    await cacheStaffList(staff);
                    if (mountedRef.current) setCachedStaffCount(staff.length);
                } catch (staffError) {
                    if (!isAbortError(staffError)) {
                        console.warn('Staff roster refresh failed:', staffError);
                    }
                }
            } catch (error) {
                if (isAbortError(error)) return;
                if (error instanceof OrganizerApiError && error.status === 0) {
                    setIsOnline(false);
                }
                const fallback = await hydrateFromCache();
                if (!mountedRef.current) return;

                if (fallback.guestCount > 0) {
                    setRosterStatus('cached');
                } else {
                    setRosterStatus('error');
                    if (force) {
                        Alert.alert(
                            'Could not load guest roster',
                            error instanceof Error
                                ? error.message
                                : 'Please try again.'
                        );
                    }
                }
            } finally {
                fetchInFlightRef.current = false;
                if (mountedRef.current) {
                    setIsRosterSyncing(false);
                    setRosterProgress(null);
                }
            }
        },
        [hydrateFromCache, isOnline]
    );

    useEffect(() => {
        const unsubscribe = subscribeToSync((event: SyncEvent) => {
            switch (event.type) {
                case 'sync_start':
                    setSyncStatus({
                        active: true,
                        current: 0,
                        total: event.total,
                        identifier: '',
                    });
                    break;

                case 'sync_progress':
                    setSyncStatus({
                        active: true,
                        current: event.current,
                        total: event.total,
                        identifier: event.identifier,
                    });
                    break;

                case 'sync_success':
                    Haptics.notificationAsync(
                        Haptics.NotificationFeedbackType.Success
                    );
                    setAutoResult({
                        success: 'true',
                        message: event.message,
                        guest: event.guest ?? null,
                    });
                    if (event.guest) {
                        setActivityLog((previous) => [
                            activityForGuest(event.guest as GuestSummary),
                            ...previous.filter(
                                (entry) => entry.id !== event.guest?.id
                            ),
                        ]);
                    }
                    break;

                case 'sync_conflict':
                    Haptics.notificationAsync(
                        Haptics.NotificationFeedbackType.Error
                    );
                    setAutoResult({
                        success: 'false',
                        message: `${event.identifier}: ${event.message}`,
                        guest: null,
                    });
                    break;

                case 'sync_error':
                    Haptics.notificationAsync(
                        Haptics.NotificationFeedbackType.Warning
                    );
                    setAutoResult({
                        success: 'false',
                        message: `${event.identifier}: ${event.message}`,
                        guest: null,
                    });
                    break;

                case 'sync_complete':
                    setSyncStatus(null);
                    void updateQueueState();
                    break;

                case 'pending_count_changed':
                    if (event.eventId === eventId) {
                        setPendingCount(event.count);
                        setConflictCount(event.conflicts);
                    }
                    break;
            }
        });

        return () => {
            unsubscribe();
        };
    }, [eventId, updateQueueState]);

    useFocusEffect(
        useCallback(() => {
            void loadEventData();
            void updateQueueState();
        }, [loadEventData, updateQueueState])
    );

    // Refresh the roster when connectivity returns, but the TTL still prevents
    // a download on every focus change. Defer so state updates are not
    // triggered synchronously within the effect body.
    useEffect(() => {
        if (!isOnline) return;
        const timer = setTimeout(() => void loadEventData(), 0);
        return () => clearTimeout(timer);
    }, [isOnline, loadEventData]);

    const handleRefresh = async () => {
        if (!isOnline || isRefreshing) return;
        setIsRefreshing(true);
        try {
            await loadEventData(true);
            await updateQueueState();
        } finally {
            if (mountedRef.current) setIsRefreshing(false);
        }
    };

    // Debounced Search
    useEffect(() => {
        if (searchTimer.current) clearTimeout(searchTimer.current);
        if (searchQuery.trim().length < 3) {
            setTimeout(() => setSearchResults([]), 0);
            return;
        }
        searchTimer.current = setTimeout(async () => {
            setIsSearching(true);
            try {
                if (isOnline) {
                    const results = await searchGuests(
                        eventId,
                        searchQuery.trim()
                    );
                    if (mountedRef.current) setSearchResults(results);
                } else {
                    const results = await searchLocalGuests(searchQuery.trim());
                    if (mountedRef.current) setSearchResults(results);
                }
            } catch (error) {
                if (error instanceof OrganizerApiError && error.status === 0) {
                    setIsOnline(false);
                    try {
                        const results = await searchLocalGuests(
                            searchQuery.trim()
                        );
                        if (mountedRef.current) setSearchResults(results);
                    } catch (cacheError) {
                        console.error('Offline guest search failed', cacheError);
                        if (mountedRef.current) setSearchResults([]);
                    }
                } else {
                    console.error('Search failed', error);
                    if (mountedRef.current) setSearchResults([]);
                }
            } finally {
                if (mountedRef.current) setIsSearching(false);
            }
        }, 400);
        return () => {
            if (searchTimer.current) clearTimeout(searchTimer.current);
        };
    }, [searchQuery, isOnline, eventId]);

    const openVerification = useCallback(
        (
            value: string,
            options?: { field?: 'q' | 'unique_code'; kind?: 'guest' | 'staff' }
        ) => {
            const trimmed = value.trim();
            if (!trimmed) return;
            setSearchResults([]);
            setSearchQuery('');
            router.push({
                pathname: '/(main)/verify',
                params: {
                    code: trimmed,
                    eventId: id,
                    ...(options?.field ? { field: options.field } : {}),
                    ...(options?.kind ? { kind: options.kind } : {}),
                },
            });
        },
        [id, router]
    );

    const handleSearchChange = (text: string) => {
        setSearchQuery(text);
        if (text.trim().length < 3) {
            setSearchResults([]);
        }
    };

    const openConflicts = async () => {
        setConflicts(await getRecentConflicts(eventId));
        setShowConflicts(true);
    };

    const canScan = isOnline || cachedGuestCount > 0;
    const progressLabel = rosterProgress
        ? rosterProgress.total
            ? `${rosterProgress.loaded.toLocaleString()} / ${rosterProgress.total.toLocaleString()}`
            : rosterProgress.loaded.toLocaleString()
        : '';
    const lastSyncedLabel = lastSynced
        ? new Date(lastSynced).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
        })
        : 'never';

    return (
        <View style={styles.container}>
            <StatusBar style="dark" />
            {/* Header */}
            <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
                <View style={styles.headerInner}>
                    <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
                        <Text style={styles.backText}>← Back</Text>
                    </TouchableOpacity>
                    <View style={styles.headerRight}>
                        <View
                            style={[
                                styles.statusPill,
                                { backgroundColor: isOnline ? '#F0FDF4' : '#FEF2F2' },
                            ]}
                        >
                            <View
                                style={[
                                    styles.statusDot,
                                    { backgroundColor: isOnline ? '#22C55E' : '#EF4444' },
                                ]}
                            />
                            <Text
                                style={[
                                    styles.statusText,
                                    { color: isOnline ? '#15803D' : '#B91C1C' },
                                ]}
                            >
                                {isOnline ? 'Online' : 'Offline'}
                            </Text>
                        </View>
                    </View>
                </View>
            </View>

            {syncStatus && syncStatus.active && (
                <View style={styles.syncBanner}>
                    <ActivityIndicator size="small" color="#1D4ED8" />
                    <Text style={styles.syncText}>
                        Syncing {syncStatus.current} of {syncStatus.total}...
                    </Text>
                </View>
            )}

            <FlatList
                data={activityLog}
                keyExtractor={(item) => item.id.toString()}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                ListHeaderComponentStyle={styles.listHeader}
                refreshControl={
                    <RefreshControl
                        refreshing={isRefreshing}
                        onRefresh={handleRefresh}
                        enabled={isOnline}
                        tintColor="#111827"
                        colors={['#111827']}
                    />
                }
                ListHeaderComponent={
                    <View style={styles.controls}>
                        <View
                            style={[
                                styles.rosterBanner,
                                rosterStatus === 'ready' || rosterStatus === 'cached'
                                    ? styles.rosterReady
                                    : rosterStatus === 'error' || rosterStatus === 'missing'
                                      ? styles.rosterUnavailable
                                      : styles.rosterLoading,
                            ]}
                        >
                            {(rosterStatus === 'loading' || isRosterSyncing) && (
                                <ActivityIndicator size="small" color="#1D4ED8" />
                            )}
                            <Text style={styles.rosterBannerText}>
                                {rosterStatus === 'loading'
                                    ? `Downloading guest list…${progressLabel ? ` ${progressLabel}` : ''}`
                                    : rosterStatus === 'ready'
                                      ? `Roster ready · ${cachedGuestCount.toLocaleString()} guests and ${cachedStaffCount.toLocaleString()} staff cached`
                                      : rosterStatus === 'cached'
                                        ? `Using cached roster · ${cachedGuestCount.toLocaleString()} guests and ${cachedStaffCount.toLocaleString()} staff${isRosterSyncing ? ' · refreshing…' : ''}`
                                        : rosterStatus === 'missing'
                                          ? 'Guest list is not cached. Connect to the internet before scanning offline.'
                                          : 'Could not prepare the guest list. Pull to refresh.'}
                            </Text>
                        </View>
                        <Text style={styles.lastSyncedText}>
                            Roster last updated: {lastSyncedLabel}
                        </Text>

                        {!isOnline && (
                            <View style={styles.offlineBanner}>
                                <Text style={styles.offlineBannerText}>
                                    Offline mode — codes are checked against the cached
                                    roster and actions are queued to sync when online.
                                </Text>
                            </View>
                        )}

                        {/* Manual Search */}
                        <View style={styles.searchContainer}>
                            <View style={styles.searchBox}>
                                <TextInput
                                    style={styles.searchInput}
                                    placeholder={
                                        isOnline
                                            ? 'Search guest name, email, phone, or code...'
                                            : 'Search cached guests...'
                                    }
                                    value={searchQuery}
                                    onChangeText={handleSearchChange}
                                    autoCapitalize="none"
                                    returnKeyType="search"
                                    onSubmitEditing={() =>
                                        searchQuery.trim().length >= 3 &&
                                        openVerification(searchQuery, { field: 'q' })
                                    }
                                />
                                <TouchableOpacity
                                    style={styles.searchIcon}
                                    onPress={() =>
                                        searchQuery.trim().length >= 3 &&
                                        openVerification(searchQuery, { field: 'q' })
                                    }
                                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                    accessibilityRole="button"
                                    accessibilityLabel="Search"
                                >
                                    <Ionicons name="search" size={22} color="#6B7280" />
                                </TouchableOpacity>
                            </View>
                            {isSearching && (
                                <ActivityIndicator
                                    style={styles.searchSpinner}
                                    color="#111827"
                                />
                            )}

                            {/* Search Dropdown */}
                            {searchResults.length > 0 && (
                                <View style={styles.dropdown}>
                                    {searchResults.map((guest) => (
                                        <TouchableOpacity
                                            key={guest.id}
                                            style={styles.dropdownItem}
                                            onPress={() =>
                                                openVerification(
                                                    guest.unique_code ||
                                                        guest.ticket_number,
                                                    { kind: 'guest' }
                                                )
                                            }
                                        >
                                            <View style={styles.dropdownLeft}>
                                                <Text
                                                    style={styles.dropdownName}
                                                    numberOfLines={1}
                                                >
                                                    {guest.names ?? guest.adult_names}
                                                </Text>
                                                <Text
                                                    style={styles.dropdownMeta}
                                                    numberOfLines={1}
                                                >
                                                    {[guest.email, guest.phone]
                                                        .filter(Boolean)
                                                        .join(' · ') ||
                                                        guest.ticket_number}
                                                </Text>
                                                <View style={styles.badgeRow}>
                                                    {guest.is_checked_in_today && (
                                                        <Text style={styles.checkedInBadge}>
                                                            ✓ Checked in
                                                        </Text>
                                                    )}
                                                    {guest.has_received_gift_today && (
                                                        <Text style={styles.giftBadge}>
                                                            🎁 Gift collected
                                                        </Text>
                                                    )}
                                                    {!guest.is_checked_in_today &&
                                                        !guest.has_received_gift_today && (
                                                            <Text style={styles.pendingBadge}>
                                                                Not checked in
                                                            </Text>
                                                        )}
                                                </View>
                                            </View>
                                            <View
                                                style={[
                                                    styles.dropdownDot,
                                                    {
                                                        backgroundColor:
                                                            guest.category_color || '#6B7280',
                                                    },
                                                ]}
                                            />
                                        </TouchableOpacity>
                                    ))}
                                </View>
                            )}
                        </View>

                        {/* Scan Button */}
                        <TouchableOpacity
                            style={[
                                styles.scanButton,
                                !canScan ? styles.scanButtonDisabled : null,
                            ]}
                            disabled={!canScan}
                            onPress={() =>
                                router.push({
                                    pathname: '/(main)/scanner',
                                    params: { eventId: id },
                                })
                            }
                        >
                            <Text style={styles.scanButtonText}>
                                {!canScan
                                    ? 'Connect to load the guest list'
                                    : 'Open QR Scanner'}
                            </Text>
                        </TouchableOpacity>

                        <View style={styles.queueCard}>
                            <View style={styles.queueInfo}>
                                <Text
                                    style={[
                                        styles.queuedText,
                                        pendingCount === 0 ? styles.queuedTextEmpty : null,
                                    ]}
                                >
                                    Queued {pendingCount}
                                </Text>
                                <Text
                                    style={[
                                        styles.conflictText,
                                        conflictCount === 0 ? styles.conflictTextEmpty : null,
                                    ]}
                                >
                                    {conflictCount} conflict{conflictCount === 1 ? '' : 's'}
                                </Text>
                            </View>
                            <View style={styles.queueActions}>
                                {pendingCount > 0 && isOnline && (
                                    <TouchableOpacity
                                        onPress={() => triggerSync()}
                                        style={styles.queueActionBtn}
                                    >
                                        <Text style={styles.queueActionText}>Retry now</Text>
                                    </TouchableOpacity>
                                )}
                                {conflictCount > 0 && (
                                    <TouchableOpacity
                                        onPress={() => void openConflicts()}
                                        style={styles.queueActionBtn}
                                    >
                                        <Text style={styles.queueActionText}>Review</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        </View>

                        <Text style={styles.sectionTitle}>Today&apos;s Check-ins</Text>
                    </View>
                }
                renderItem={({ item }) => (
                    <View style={styles.activityRow}>
                        <View style={styles.activityItem}>
                            <View
                                style={[
                                    styles.activityDot,
                                    {
                                        backgroundColor: item.is_accredited
                                            ? '#22C55E'
                                            : '#EF4444',
                                    },
                                ]}
                            />
                            <View style={styles.activityInfo}>
                                <Text style={styles.activityName}>{item.guest_name}</Text>
                                <Text style={styles.activityMeta}>
                                    {item.location_name ? `${item.location_name} • ` : ''}
                                    {item.time}
                                </Text>
                            </View>
                        </View>
                    </View>
                )}
                ListEmptyComponent={
                    <Text style={styles.emptyText}>No check-ins yet for today.</Text>
                }
                contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
            />

            {autoResult && (
                <ResultModal
                    success={autoResult.success}
                    message={autoResult.message}
                    guest={autoResult.guest}
                    onClose={() => setAutoResult(null)}
                />
            )}

            <Modal
                visible={showConflicts}
                transparent
                animationType="slide"
                onRequestClose={() => setShowConflicts(false)}
            >
                <View style={styles.modalOverlay}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <Text style={styles.modalTitle}>Queue conflicts</Text>
                            <TouchableOpacity onPress={() => setShowConflicts(false)}>
                                <Text style={styles.modalClose}>Close</Text>
                            </TouchableOpacity>
                        </View>
                        <ScrollView style={styles.modalList}>
                            {conflicts.length === 0 ? (
                                <Text style={styles.emptyText}>No conflicts.</Text>
                            ) : (
                                conflicts.map((conflict) => (
                                    <View key={conflict.id} style={styles.conflictRow}>
                                        <Text style={styles.conflictTitle}>
                                            {actionLabel(conflict.action_type)} ·{' '}
                                            {conflict.identifier}
                                        </Text>
                                        <Text style={styles.conflictMessage}>
                                            {conflict.server_message ??
                                                'The server rejected this action.'}
                                        </Text>
                                    </View>
                                ))
                            )}
                        </ScrollView>
                        <View style={styles.modalActions}>
                            <TouchableOpacity
                                style={styles.modalSecondaryBtn}
                                onPress={async () => {
                                    await clearConflicts(eventId);
                                    setShowConflicts(false);
                                    await updateQueueState();
                                }}
                            >
                                <Text style={styles.modalSecondaryText}>Clear</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.modalPrimaryBtn}
                                onPress={async () => {
                                    await retryConflicts(eventId);
                                    setShowConflicts(false);
                                    await updateQueueState();
                                    triggerSync();
                                }}
                            >
                                <Text style={styles.modalPrimaryText}>Retry all</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            </Modal>
        </View>
    );
}

// Emil Kowalski inspired styles
const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#F3F4F6' },
    header: { paddingHorizontal: 16, paddingBottom: 12, backgroundColor: '#FFF', borderBottomWidth: 1, borderBottomColor: '#E5E7EB' },
    headerInner: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', width: '100%', maxWidth: 720, alignSelf: 'center' },
    backBtn: { padding: 8 },
    backText: { fontSize: 16, color: '#111827', fontWeight: '600' },
    headerRight: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    statusPill: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
    statusDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
    statusText: { fontSize: 13, fontWeight: '600' },
    syncBanner: {
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
        gap: 10, backgroundColor: '#DBEAFE', paddingVertical: 10,
        borderBottomWidth: 1, borderBottomColor: '#BFDBFE',
    },
    syncText: { color: '#1D4ED8', fontSize: 13, fontWeight: '600' },
    // Keep the search dropdown above the rows on iOS, where paint order follows
    // sibling order instead of Android's elevation.
    listHeader: { zIndex: 10 },
    controls: { padding: 16, width: '100%', maxWidth: 720, alignSelf: 'center', zIndex: 10 },
    rosterBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 12, borderRadius: 12, marginBottom: 8, borderWidth: 1 },
    rosterLoading: { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE' },
    rosterReady: { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0' },
    rosterUnavailable: { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
    rosterBannerText: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: '#1F2937', textAlign: 'center' },
    lastSyncedText: { fontSize: 12, color: '#6B7280', textAlign: 'center', marginBottom: 12 },
    offlineBanner: { backgroundColor: '#FEF3C7', padding: 12, borderRadius: 12, marginBottom: 16, borderWidth: 1, borderColor: '#FDE68A' },
    offlineBannerText: { color: '#92400E', fontSize: 13, fontWeight: '600', textAlign: 'center' },
    // zIndex on the container too: iOS paints siblings in order, so without it
    // the "Open QR Scanner" button below would sit on top of the dropdown.
    searchContainer: { position: 'relative', marginBottom: 16, zIndex: 10 },
    searchBox: { flexDirection: 'row', alignItems: 'center' },
    searchInput: { backgroundColor: '#FFF', paddingVertical: 16, paddingHorizontal: 16, borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', fontSize: 16, color: '#111827', flex: 1 },
    searchIcon: { padding: 12, justifyContent: 'center', alignItems: 'center' },
    searchSpinner: { position: 'absolute', right: 52, top: 18 },
    dropdown: { position: 'absolute', top: 56, left: 0, right: 0, backgroundColor: '#FFF', borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', zIndex: 10, shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, shadowOffset: { width: 0, height: 4 }, elevation: 4 },
    dropdownItem: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, borderBottomWidth: 1, borderBottomColor: '#F3F4F6' },
    dropdownLeft: { flex: 1, paddingRight: 12 },
    dropdownName: { fontSize: 15, fontWeight: '600', color: '#111827' },
    dropdownMeta: { fontSize: 12, color: '#6B7280', marginTop: 2 },
    badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
    dropdownDot: { width: 10, height: 10, borderRadius: 5, marginRight: 12 },
    checkedInBadge: { fontSize: 12, color: '#22C55E', fontWeight: '600' },
    giftBadge: { fontSize: 12, color: '#7C3AED', fontWeight: '600' },
    pendingBadge: { fontSize: 12, color: '#9CA3AF', fontWeight: '600' },
    scanButton: { backgroundColor: '#111827', paddingVertical: 16, borderRadius: 12, alignItems: 'center', marginBottom: 16 },
    scanButtonDisabled: { backgroundColor: '#9CA3AF' },
    scanButtonText: { color: '#FFF', fontSize: 16, fontWeight: '600' },
    queueCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#FFF', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: 12, padding: 12, marginBottom: 16 },
    queueInfo: { gap: 2 },
    queuedText: { color: '#92400E', fontSize: 13, fontWeight: '700' },
    queuedTextEmpty: { color: '#6B7280' },
    conflictText: { color: '#B91C1C', fontSize: 12, fontWeight: '600' },
    conflictTextEmpty: { color: '#9CA3AF' },
    queueActions: { flexDirection: 'row', gap: 8 },
    queueActionBtn: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 999, backgroundColor: '#EFF6FF' },
    queueActionText: { color: '#1D4ED8', fontSize: 12, fontWeight: '700' },
    sectionTitle: { fontSize: 15, fontWeight: '600', color: '#6B7280', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0.5 },
    activityRow: { paddingHorizontal: 16, width: '100%', maxWidth: 720, alignSelf: 'center' },
    activityItem: { flexDirection: 'row', backgroundColor: '#FFF', padding: 16, borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', marginBottom: 8 },
    activityDot: { width: 10, height: 10, borderRadius: 5, marginRight: 16, marginTop: 4 },
    activityInfo: { flex: 1 },
    activityName: { fontSize: 15, fontWeight: '600', color: '#111827' },
    activityMeta: { fontSize: 13, color: '#6B7280', marginTop: 4 },
    emptyText: { textAlign: 'center', color: '#9CA3AF', fontSize: 14, marginTop: 24 },
    modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
    modalCard: { backgroundColor: '#FFF', borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20, maxHeight: '80%' },
    modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
    modalTitle: { fontSize: 18, fontWeight: '700', color: '#111827' },
    modalClose: { fontSize: 14, fontWeight: '600', color: '#2563EB' },
    modalList: { maxHeight: 360 },
    conflictRow: { borderBottomWidth: 1, borderBottomColor: '#F3F4F6', paddingVertical: 12 },
    conflictTitle: { fontSize: 14, fontWeight: '700', color: '#111827', marginBottom: 4 },
    conflictMessage: { fontSize: 13, lineHeight: 19, color: '#6B7280' },
    modalActions: { flexDirection: 'row', gap: 10, marginTop: 16 },
    modalSecondaryBtn: { flex: 1, paddingVertical: 13, borderRadius: 12, borderWidth: 1, borderColor: '#D1D5DB', alignItems: 'center' },
    modalSecondaryText: { fontSize: 14, fontWeight: '700', color: '#374151' },
    modalPrimaryBtn: { flex: 1, paddingVertical: 13, borderRadius: 12, backgroundColor: '#111827', alignItems: 'center' },
    modalPrimaryText: { fontSize: 14, fontWeight: '700', color: '#FFF' },
});
