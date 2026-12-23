import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    AppState,
    FlatList,
    Keyboard,
    Modal,
    Platform,
    RefreshControl,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    useWindowDimensions,
    View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import NetInfo from '@react-native-community/netinfo';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import {
    getOrganizerActivityLog,
    getOrganizerGuests,
    getOrganizerStaff,
    isAbortError,
    OrganizerApiError,
    searchOrganizerGuests,
    toOrganizerActivityLog,
} from '@/services/organizerApi';
import { ActivityLog, GuestSummary, PendingAction } from '@/types';
import {
    cacheGuestList,
    cacheGuestPhotoFiles,
    cacheStaffList,
    clearConflicts,
    getCachedGuestCount,
    getCachedStaffCount,
    getConflictCount,
    getLocalActivityLog,
    getLocalCheckIns,
    getLocalQueuedCheckInLog,
    getPendingCount,
    getRecentConflicts,
    retryConflicts,
    searchLocalGuests,
} from '@/services/database';
import { subscribeToSync, SyncEvent, triggerSync } from '@/services/sync';
import {
    getActiveOrganizerProfileKey,
    resolveOrganizerProfileForEvent,
    withOrganizerProfileLock,
} from '@/services/organizerProfiles';
import { ensureOrganizerProfileForEvent } from '@/services/organizerProfileSwitch';
import { UnsupportedOrganizerError } from '@/services/organizerRecipes';
import ResultModal from '../../../components/ResultModal';
import {
    getTerminalHardwareStatus,
    isTerminalHardwareAvailable,
    printOrganizerSlip,
} from '@/services/terminalHardware';
import {
    guestMemberRows,
    recipeScopesCheckInsByStand,
} from '@/services/guestMembers';
import { useTerminalLocation } from '@/hooks/useTerminalLocation';
import { buildReprintSlipPayload } from '@/services/reprintPayload';
import { normalizeStandLabel } from '@/services/terminalStand';
import { getServerDate, isServerToday } from '@/services/serverTime';
import { downloadGuestPhotos } from '@/services/guestPhotoFiles';
import {
    exportCheckInReportCsv,
    getCheckInReportRows,
    validateCheckInReportDates,
    type CheckInReportMealFilter,
} from '@/services/checkInReport';
import { MEAL_DISPLAY_NAMES } from '@/services/meals';

const ROSTER_TTL_MS = 5 * 60 * 1000;

function activityForGuest(
    guest: GuestSummary,
    locationName: string | null = null
): ActivityLog {
    const now = new Date();
    return {
        id: guest.id,
        guest_name: guest.names,
        category_name: guest.category_name,
        verified_by_name: null,
        location_name: locationName,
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

    // An event bound to an organizer this build cannot serve fails closed here,
    // before any scan can reach the wrong organizer's API.
    const profileState = useMemo(() => {
        try {
            return {
                profile: resolveOrganizerProfileForEvent(eventId),
                error: null as Error | null,
            };
        } catch (error) {
            return {
                profile: null,
                error:
                    error instanceof Error
                        ? error
                        : new Error(
                              'This event organizer is not supported yet.'
                          ),
            };
        }
    }, [eventId]);
    const profile = profileState.profile;
    const isLifetime = profile?.accreditationScope === 'lifetime';
    const supportsStaff = profile?.supportsStaff ?? false;
    const supportsGifts = profile?.supportsGifts ?? false;
    const minimumSearchLength = profile?.minimumSearchLength ?? 3;
    const searchMode = profile?.searchMode ?? 'server';
    const hasActivityFeed = Boolean(profile?.recipe.activity);
    const standScopedByRecipe = Boolean(
        profile && recipeScopesCheckInsByStand(profile.recipe)
    );

    const [isOnline, setIsOnline] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<GuestSummary[]>([]);
    const [isSearching, setIsSearching] = useState(false);

    const [activityLog, setActivityLog] = useState<ActivityLog[]>([]);
    const [localCheckIns, setLocalCheckIns] = useState<ActivityLog[]>([]);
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
    const rootRef = useRef<React.ComponentRef<typeof View>>(null);
    const searchBoxRef = useRef<React.ComponentRef<typeof View>>(null);
    const { height: windowHeight } = useWindowDimensions();
    const { stand } = useTerminalLocation();
    const [queuedLog, setQueuedLog] = useState<ActivityLog[]>([]);
    const [hasPrinter, setHasPrinter] = useState(false);
    const [printerReady, setPrinterReady] = useState(false);
    const [reprintNotice, setReprintNotice] = useState<{
        tone: 'success' | 'error';
        message: string;
    } | null>(null);
    const [reprintingKey, setReprintingKey] = useState<string | null>(null);
    const [showReport, setShowReport] = useState(false);
    const [reportStart, setReportStart] = useState(() => getServerDate());
    const [reportEnd, setReportEnd] = useState(() => getServerDate());
    const [reportMeal, setReportMeal] =
        useState<CheckInReportMealFilter>('All');
    const [reportRowCount, setReportRowCount] = useState<number | null>(null);
    const [reportExporting, setReportExporting] = useState(false);
    const [reportNotice, setReportNotice] = useState<{
        tone: 'success' | 'error';
        message: string;
    } | null>(null);
    const reprintNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(
        null
    );
    const [keyboardHeight, setKeyboardHeight] = useState(0);
    const [dropdownFrame, setDropdownFrame] = useState<{
        top: number;
        left: number;
        width: number;
        maxHeight: number;
    } | null>(null);

    useEffect(() => {
        const show = Keyboard.addListener('keyboardDidShow', (event) =>
            setKeyboardHeight(event.endCoordinates.height)
        );
        const hide = Keyboard.addListener('keyboardDidHide', () =>
            setKeyboardHeight(0)
        );
        return () => {
            show.remove();
            hide.remove();
        };
    }, []);

    const measureDropdown = useCallback(() => {
        const root = rootRef.current;
        const box = searchBoxRef.current;
        if (!root || !box) return;
        root.measureInWindow((rootX, rootY, _rootWidth, rootHeight) => {
            box.measureInWindow((x, y, width, height) => {
                const top = y - rootY + height + 4;
                const aboveKeyboard =
                    windowHeight - keyboardHeight - (rootY + top) - 12;
                setDropdownFrame({
                    top,
                    left: x - rootX,
                    width,
                    maxHeight: Math.max(
                        96,
                        Math.min(320, rootHeight - top - 12, aboveKeyboard)
                    ),
                });
            });
        });
    }, [keyboardHeight, windowHeight]);

    useEffect(() => {
        if (searchResults.length > 0) {
            const timer = setTimeout(measureDropdown, 0);
            return () => clearTimeout(timer);
        }
    }, [searchResults.length, measureDropdown]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortRef.current?.abort();
            if (reprintNoticeTimer.current) {
                clearTimeout(reprintNoticeTimer.current);
            }
        };
    }, []);

    const refreshPrinterStatus = useCallback(() => {
        const available = isTerminalHardwareAvailable();
        const status = getTerminalHardwareStatus();
        setHasPrinter(available);
        setPrinterReady(Boolean(available && status?.ready));
    }, []);

    useEffect(() => {
        const initial = setTimeout(refreshPrinterStatus, 0);
        const timer = setInterval(refreshPrinterStatus, 30_000);
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') refreshPrinterStatus();
        });
        return () => {
            clearTimeout(initial);
            clearInterval(timer);
            subscription.remove();
        };
    }, [refreshPrinterStatus]);

    const showReprintNotice = useCallback(
        (tone: 'success' | 'error', message: string) => {
            setReprintNotice({ tone, message });
            if (reprintNoticeTimer.current) {
                clearTimeout(reprintNoticeTimer.current);
            }
            reprintNoticeTimer.current = setTimeout(() => {
                if (mountedRef.current) setReprintNotice(null);
            }, 5000);
        },
        []
    );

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
        const [guestCount, staffCount, log, standCheckIns] =
            await Promise.all([
                getCachedGuestCount(),
                getCachedStaffCount(),
                getLocalActivityLog(),
                getLocalCheckIns(undefined, eventId),
            ]);
        if (mountedRef.current) {
            setCachedGuestCount(guestCount);
            setCachedStaffCount(staffCount);
            setLocalCheckIns(standCheckIns);
            if (log.length > 0) setActivityLog(log);
        }
        return { guestCount, staffCount };
    }, [eventId]);

    /**
     * The roster is global (the organizer API has no event id), so this is
     * cached once. The screen hydrates from SQLite immediately and refreshes
     * in the background; online scanning never waits for the 14k download.
     */
    const loadEventData = useCallback(
        async (force = false) => {
            if (fetchInFlightRef.current) return;

            try {
                await ensureOrganizerProfileForEvent(eventId);
            } catch (error) {
                if (mountedRef.current) {
                    setRosterStatus('error');
                    if (force || error instanceof UnsupportedOrganizerError) {
                        Alert.alert(
                            error instanceof UnsupportedOrganizerError
                                ? 'Organizer not supported'
                                : 'Could not switch organizer',
                            error instanceof Error
                                ? error.message
                                : 'Please try again.'
                        );
                    }
                }
                return;
            }

            // A cold start can leave queued scans from the last session; once
            // the profile is active, replay them against the right organizer.
            triggerSync();

            if (!mountedRef.current) return;

            const cached = await hydrateFromCache();
            if (!mountedRef.current) return;

            // Organizers with a dedicated activity feed show the server's
            // recent log instead of deriving it from the cached roster.
            if (hasActivityFeed && isOnline) {
                try {
                    const feed = await getOrganizerActivityLog();
                    if (mountedRef.current) setActivityLog(feed);
                } catch (feedError) {
                    if (!isAbortError(feedError)) {
                        console.warn('Activity log refresh failed:', feedError);
                    }
                }
            }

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
                const profileKey =
                    profile?.key ?? getActiveOrganizerProfileKey();
                const profileChanged = () =>
                    getActiveOrganizerProfileKey() !== profileKey;
                void downloadGuestPhotos(
                    guests,
                    async (photos) => {
                        await withOrganizerProfileLock(async () => {
                            if (profileChanged()) return;
                            await cacheGuestPhotoFiles(photos);
                        });
                    },
                    profileChanged
                )
                    .then(({ failed }) => {
                        if (failed > 0) {
                            console.warn(
                                `Could not download ${failed} guest photo${failed === 1 ? '' : 's'}.`
                            );
                        }
                    })
                    .catch((photoError: unknown) => {
                        console.warn('Guest photo storage failed:', photoError);
                    });
                if (!hasActivityFeed) {
                    setActivityLog(toOrganizerActivityLog(guests, !isLifetime));
                }
                lastFetchRef.current = Date.now();

                if (supportsStaff) {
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
                } else if (mountedRef.current) {
                    setCachedStaffCount(0);
                }
            } catch (error) {
                if (isAbortError(error)) return;
                if (error instanceof OrganizerApiError && error.status === 0) {
                    setIsOnline(false);
                }
                console.warn('Guest roster refresh failed:', error);
                const fallback = await hydrateFromCache();
                if (!mountedRef.current) return;

                if (fallback.guestCount > 0) {
                    setRosterStatus('cached');
                } else {
                    setRosterStatus('error');
                }
            } finally {
                fetchInFlightRef.current = false;
                if (mountedRef.current) {
                    setIsRosterSyncing(false);
                    setRosterProgress(null);
                }
            }
        },
        [eventId, hasActivityFeed, hydrateFromCache, isLifetime, isOnline, profile, supportsStaff]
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

                case 'sync_success': {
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
                            activityForGuest(
                                event.guest as GuestSummary,
                                stand
                            ),
                            ...previous.filter(
                                (entry) => entry.id !== event.guest?.id
                            ),
                        ]);
                    }
                    if (event.print) {
                        const printPayload = event.print;
                        void printOrganizerSlip(printPayload).then(
                            (printOutcome) => {
                                if (!printOutcome.message || printOutcome.printed) {
                                    return;
                                }
                                setAutoResult((previous) =>
                                    previous
                                        ? {
                                              ...previous,
                                              message: `${previous.message}\n${printOutcome.message}`,
                                          }
                                        : previous
                                );
                            }
                        );
                    }
                    break;
                }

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
    }, [eventId, stand, updateQueueState]);

    useFocusEffect(
        useCallback(() => {
            void loadEventData();
            void updateQueueState();
            refreshPrinterStatus();
        }, [loadEventData, updateQueueState, refreshPrinterStatus])
    );

    // Queued check-ins show under the current stand until they sync. The stand
    // cannot change while the queue has pending actions.
    useEffect(() => {
        let active = true;
        if (!hasActivityFeed || !stand) {
            const timer = setTimeout(() => setQueuedLog([]), 0);
            return () => {
                active = false;
                clearTimeout(timer);
            };
        }
        getLocalQueuedCheckInLog(stand, eventId)
            .then((rows) => {
                if (active && mountedRef.current) {
                    setQueuedLog(rows.filter((row) => isServerToday(row.date)));
                }
            })
            .catch(() => {
                if (active && mountedRef.current) setQueuedLog([]);
            });
        return () => {
            active = false;
        };
    }, [eventId, hasActivityFeed, isOnline, pendingCount, stand]);

    // Refresh the server activity log while the terminal is online and in the
    // foreground so check-ins from other devices appear quickly.
    useEffect(() => {
        if (!isOnline || !hasActivityFeed) return;
        let active = true;
        let polling = false;
        const poll = async () => {
            if (polling || AppState.currentState !== 'active') return;
            polling = true;
            try {
                const feed = await getOrganizerActivityLog();
                if (active && mountedRef.current) setActivityLog(feed);
            } catch (error) {
                if (!isAbortError(error)) {
                    console.warn('Activity log poll failed:', error);
                }
            } finally {
                polling = false;
            }
        };
        const timer = setInterval(() => void poll(), 8000);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [hasActivityFeed, isOnline]);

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
        if (searchMode === 'none') {
            setTimeout(() => setSearchResults([]), 0);
            return;
        }
        if (searchQuery.trim().length < minimumSearchLength) {
            setTimeout(() => setSearchResults([]), 0);
            return;
        }
        searchTimer.current = setTimeout(async () => {
            setIsSearching(true);
            try {
                // Recipe search mode decides whether the organizer's server
                // is queried or the cached roster is filtered locally. Offline
                // always falls back to the cached roster.
                if (isOnline && searchMode === 'server') {
                    const query = searchQuery.trim();
                    const [serverResults, cachedResults] = await Promise.all([
                        searchOrganizerGuests(query),
                        searchLocalGuests(query).catch(() => []),
                    ]);
                    const merged = [...serverResults];
                    const seen = new Set(
                        serverResults.map((guest) =>
                            guest.unique_code || guest.ticket_number
                        )
                    );
                    for (const guest of cachedResults) {
                        const code = guest.unique_code || guest.ticket_number;
                        if (seen.has(code)) continue;
                        seen.add(code);
                        merged.push(guest);
                    }
                    if (mountedRef.current) setSearchResults(merged);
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
    }, [searchMode, searchQuery, isOnline, eventId, minimumSearchLength]);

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
        if (text.trim().length < minimumSearchLength) {
            setSearchResults([]);
        }
    };

    const openConflicts = async () => {
        setConflicts(await getRecentConflicts(eventId));
        setShowConflicts(true);
    };

    useEffect(() => {
        if (!showReport) return;
        const validation = validateCheckInReportDates(reportStart, reportEnd);
        if (validation) return;
        let active = true;
        getCheckInReportRows({
            eventId,
            startDate: reportStart,
            endDate: reportEnd,
            meal: reportMeal,
        })
            .then((rows) => {
                if (active && mountedRef.current) setReportRowCount(rows.length);
            })
            .catch(() => {
                if (active && mountedRef.current) setReportRowCount(null);
            });
        return () => {
            active = false;
        };
    }, [eventId, reportEnd, reportMeal, reportStart, showReport]);

    const handleExportReport = async () => {
        if (reportExporting) return;
        const validation = validateCheckInReportDates(reportStart, reportEnd);
        if (validation) {
            setReportNotice({ tone: 'error', message: validation });
            return;
        }
        setReportExporting(true);
        setReportNotice(null);
        try {
            const result = await exportCheckInReportCsv({
                eventId,
                eventName: profile?.name ?? `event-${eventId}`,
                startDate: reportStart,
                endDate: reportEnd,
                meal: reportMeal,
            });
            if (mountedRef.current) {
                setReportNotice({
                    tone: 'success',
                    message: `${result.rowCount} check-in${result.rowCount === 1 ? '' : 's'} exported as ${result.fileName}.`,
                });
            }
        } catch (error) {
            if (mountedRef.current) {
                setReportNotice({
                    tone: 'error',
                    message:
                        error instanceof Error
                            ? error.message
                            : 'Could not export the report.',
                });
            }
        } finally {
            if (mountedRef.current) setReportExporting(false);
        }
    };

    const canScan = isOnline || cachedGuestCount > 0;
    const progressLabel = rosterProgress
        ? rosterProgress.total
            ? `${rosterProgress.loaded.toLocaleString()} / ${rosterProgress.total.toLocaleString()}`
            : rosterProgress.loaded.toLocaleString()
        : '';
    const rosterSummary = supportsStaff
        ? `${cachedGuestCount.toLocaleString()} guests and ${cachedStaffCount.toLocaleString()} staff cached`
        : `${cachedGuestCount.toLocaleString()} guests cached`;

    const filteredActivity = useMemo(() => {
        const todayLog = isLifetime
            ? activityLog
            : activityLog.filter((item) => isServerToday(item.date));
        if (!hasActivityFeed) return todayLog;
        if (!stand) return [];
        const target = normalizeStandLabel(stand);
        return todayLog.filter(
            (item) =>
                Boolean(item.location_name?.trim()) &&
                normalizeStandLabel(item.location_name ?? '') === target
        );
    }, [activityLog, hasActivityFeed, isLifetime, stand]);

    const displayedActivity = useMemo(() => {
        if (!hasActivityFeed) return filteredActivity;
        return [...queuedLog, ...filteredActivity];
    }, [filteredActivity, hasActivityFeed, queuedLog]);

    const canReprint = isOnline && hasPrinter && printerReady;

    const activityKey = (item: ActivityLog) =>
        `${item.id}:${item.date}:${item.time}:${item.card_used ?? ''}`;

    const handleReprint = async (item: ActivityLog) => {
        if (!canReprint || reprintingKey !== null) return;
        const key = activityKey(item);
        setReprintingKey(key);
        try {
            const payload = await buildReprintSlipPayload(item, {
                online: isOnline,
            });
            if (!payload) {
                void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Warning
                ).catch(() => undefined);
                showReprintNotice(
                    'error',
                    'Slip data not found for this guest. Open the guest once or refresh online.'
                );
                return;
            }
            const outcome = await printOrganizerSlip(payload);
            if (outcome.printed) {
                void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Success
                ).catch(() => undefined);
                showReprintNotice(
                    'success',
                    outcome.message ?? 'Slip sent to the printer.'
                );
            } else {
                void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Error
                ).catch(() => undefined);
                showReprintNotice(
                    'error',
                    outcome.message ?? 'Slip not printed.'
                );
            }
        } catch (error) {
            void Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Error
            ).catch(() => undefined);
            showReprintNotice(
                'error',
                error instanceof Error
                    ? `Slip not printed: ${error.message}`
                    : 'Slip not printed.'
            );
        } finally {
            if (mountedRef.current) setReprintingKey(null);
        }
    };

    if (!profile) {
        return (
            <View style={styles.container}>
                <StatusBar style="dark" />
                <View
                    style={[
                        styles.unsupportedCard,
                        { paddingTop: insets.top + 24 },
                    ]}
                >
                    <Text style={styles.unsupportedTitle}>
                        Organizer not supported
                    </Text>
                    <Text style={styles.unsupportedText}>
                        {profileState.error?.message ??
                            'This event organizer is not supported yet.'}
                    </Text>
                    <TouchableOpacity
                        style={styles.unsupportedBtn}
                        onPress={() => router.back()}
                    >
                        <Text style={styles.unsupportedBtnText}>
                            Back to events
                        </Text>
                    </TouchableOpacity>
                </View>
            </View>
        );
    }

    return (
        <View ref={rootRef} onLayout={measureDropdown} style={styles.container}>
            <StatusBar style="dark" />
            {/* Header */}
            <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
                <View style={styles.headerInner}>
                    <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
                        <Text style={styles.backText}>← Back</Text>
                    </TouchableOpacity>
                    <View style={styles.headerCenter}>
                        <Text style={styles.organizerName} numberOfLines={1}>
                            {profile.name}
                        </Text>
                    </View>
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

            <ScrollView
                style={styles.controlsScroll}
                contentContainerStyle={styles.controls}
                keyboardShouldPersistTaps="handled"
                onScroll={searchResults.length > 0 ? measureDropdown : undefined}
                scrollEventThrottle={32}
            >
                        <View
                            style={[
                                styles.rosterBanner,
                                rosterStatus === 'ready' ||
                                    rosterStatus === 'cached'
                                    ? styles.rosterReady
                                    : rosterStatus === 'error' ||
                                        rosterStatus === 'missing'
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
                                      ? `Roster ready · ${rosterSummary}`
                                      : rosterStatus === 'cached'
                                        ? `Using cached roster · ${rosterSummary}${isRosterSyncing ? ' · refreshing…' : ''}`
                                        : rosterStatus === 'missing'
                                          ? 'Guest list is not cached. Connect to the internet before scanning offline.'
                                          : 'Could not prepare the guest list. Pull to refresh.'}
                            </Text>
                        </View>
                        <View style={styles.statusRow}>
                            {stand ? (
                                <View style={[styles.standBanner, styles.statusBanner]}>
                                    <Ionicons
                                        name="location-outline"
                                        size={16}
                                        color="#166534"
                                    />
                                    <Text
                                        style={styles.standBannerText}
                                        numberOfLines={1}
                                    >
                                        Terminal stand: {stand}
                                    </Text>
                                </View>
                            ) : (
                                <View
                                    style={[
                                        styles.standWarningBanner,
                                        styles.statusBanner,
                                    ]}
                                >
                                    <Text style={styles.standWarningBannerText}>
                                        No terminal stand. Choose one in Settings.
                                    </Text>
                                </View>
                            )}

                            {Platform.OS === 'android' && (
                                <View
                                    style={[
                                        styles.printerBanner,
                                        styles.statusBanner,
                                        printerReady
                                            ? styles.printerReady
                                            : styles.printerOffline,
                                    ]}
                                >
                                    <Ionicons
                                        name="print-outline"
                                        size={16}
                                        color={
                                            printerReady ? '#166534' : '#B91C1C'
                                        }
                                    />
                                    <Text
                                        style={[
                                            styles.printerBannerText,
                                            printerReady
                                                ? styles.printerReadyText
                                                : styles.printerOfflineText,
                                        ]}
                                        numberOfLines={1}
                                    >
                                        {hasPrinter
                                            ? printerReady
                                                ? 'Printer Ready'
                                                : 'Printer Offline'
                                            : 'No terminal printer'}
                                    </Text>
                                </View>
                            )}
                        </View>

                        {reprintNotice && (
                            <View
                                style={[
                                    styles.reprintNotice,
                                    reprintNotice.tone === 'success'
                                        ? styles.reprintNoticeSuccess
                                        : styles.reprintNoticeError,
                                ]}
                            >
                                <Text
                                    style={[
                                        styles.reprintNoticeText,
                                        reprintNotice.tone === 'success'
                                            ? styles.reprintNoticeSuccessText
                                            : styles.reprintNoticeErrorText,
                                    ]}
                                >
                                    {reprintNotice.message}
                                </Text>
                            </View>
                        )}

                        {!isOnline && (
                            <View style={styles.offlineBanner}>
                                <Text style={styles.offlineBannerText}>
                                    {hasPrinter
                                        ? 'Terminal offline — reprinting disabled until connection is restored.'
                                        : 'Offline mode — codes are checked against the cached roster and actions are queued to sync when online.'}
                                </Text>
                            </View>
                        )}

                        {/* Manual Search */}
                        {searchMode !== 'none' && (
                        <View
                            ref={searchBoxRef}
                            onLayout={measureDropdown}
                            style={styles.searchContainer}
                        >
                            <View style={styles.searchBox}>
                                <TextInput
                                    style={styles.searchInput}
                                    placeholder={
                                        isOnline
                                            ? supportsStaff
                                                ? 'Search guest name, email, phone, or code...'
                                                : 'Search guest name or code...'
                                            : 'Search cached guests...'
                                    }
                                    value={searchQuery}
                                    onChangeText={handleSearchChange}
                                    autoCapitalize="none"
                                    returnKeyType="search"
                                    onSubmitEditing={() =>
                                        searchQuery.trim().length >= minimumSearchLength &&
                                        openVerification(searchQuery, { field: 'q' })
                                    }
                                />
                                <TouchableOpacity
                                    style={styles.searchIcon}
                                    onPress={() =>
                                        searchQuery.trim().length >= minimumSearchLength &&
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

                        </View>
                        )}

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

                        {profile.recipe.meals ? (
                            <TouchableOpacity
                                style={styles.reportButton}
                                onPress={() => {
                                    setReportNotice(null);
                                    setReportRowCount(null);
                                    setShowReport(true);
                                }}
                                accessibilityRole="button"
                                accessibilityLabel="Export check-in CSV report"
                            >
                                <Ionicons
                                    name="document-text-outline"
                                    size={18}
                                    color="#111827"
                                />
                                <View style={styles.reportButtonTextWrap}>
                                    <Text style={styles.reportButtonTitle}>
                                        Export check-in CSV
                                    </Text>
                                    <Text style={styles.reportButtonSubtitle}>
                                        Date range, optional meal · works
                                        offline
                                    </Text>
                                </View>
                            </TouchableOpacity>
                        ) : null}

                        <Text style={styles.sectionTitle}>
                            {isLifetime ? 'Accredited Guests' : "Today's Check-ins"}
                            {hasActivityFeed && stand ? ` · ${stand}` : ''}
                        </Text>
            </ScrollView>

            <FlatList
                style={styles.activityList}
                data={displayedActivity}
                keyExtractor={activityKey}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                refreshControl={
                    <RefreshControl
                        refreshing={isRefreshing}
                        onRefresh={handleRefresh}
                        enabled={isOnline}
                        tintColor="#111827"
                        colors={['#111827']}
                    />
                }
                renderItem={({ item }) => {
                    const key = activityKey(item);
                    const isPrintingRow = reprintingKey === key;
                    const buttonDisabled =
                        !canReprint || reprintingKey !== null;
                    return (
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
                                    <Text style={styles.activityName}>
                                        {item.guest_name}
                                    </Text>
                                    <Text style={styles.activityMeta}>
                                        {item.location_name
                                            ? `${item.location_name} • `
                                            : ''}
                                        {item.meal &&
                                        item.meal !== 'Unspecified'
                                            ? `${item.meal} • `
                                            : ''}
                                        {item.time}
                                    </Text>
                                </View>
                                <TouchableOpacity
                                    style={[
                                        styles.reprintRowBtn,
                                        buttonDisabled
                                            ? styles.reprintRowBtnDisabled
                                            : null,
                                    ]}
                                    disabled={buttonDisabled}
                                    onPress={() => void handleReprint(item)}
                                    accessibilityRole="button"
                                    accessibilityLabel={`Reprint slip for ${item.guest_name}`}
                                >
                                    {isPrintingRow ? (
                                        <ActivityIndicator
                                            size="small"
                                            color="#111827"
                                        />
                                    ) : (
                                        <Ionicons
                                            name="print-outline"
                                            size={20}
                                            color={
                                                buttonDisabled
                                                    ? '#9CA3AF'
                                                    : '#111827'
                                            }
                                        />
                                    )}
                                </TouchableOpacity>
                            </View>
                        </View>
                    );
                }}
                ListEmptyComponent={
                    <Text style={styles.emptyText}>
                        {hasActivityFeed && !stand
                            ? 'Choose a terminal stand in Settings to see its check-ins.'
                            : isLifetime
                              ? 'No guests accredited yet.'
                              : 'No check-ins yet for today.'}
                    </Text>
                }
                contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
            />

            {/* Search Dropdown: rendered above the check-in list, outside the
                FlatList, so vertical drags scroll the dropdown itself on Android. */}
            {searchResults.length > 0 && dropdownFrame && (
                <ScrollView
                    style={[
                        styles.dropdown,
                        {
                            top: dropdownFrame.top,
                            left: dropdownFrame.left,
                            width: dropdownFrame.width,
                            maxHeight: dropdownFrame.maxHeight,
                        },
                    ]}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="on-drag"
                    showsVerticalScrollIndicator
                >
                    {guestMemberRows(searchResults, searchQuery, {
                        standScoped: standScopedByRecipe && Boolean(stand),
                        stand,
                        activity: [...activityLog, ...localCheckIns],
                    }).map((row) => (
                        <TouchableOpacity
                            key={row.key}
                            style={styles.dropdownItem}
                            onPress={() =>
                                openVerification(row.code, { kind: 'guest' })
                            }
                        >
                            <View style={styles.dropdownLeft}>
                                <Text style={styles.dropdownName} numberOfLines={1}>
                                    {row.title}
                                </Text>
                                <Text style={styles.dropdownMeta} numberOfLines={1}>
                                    {row.subtitle}
                                </Text>
                                <View style={styles.badgeRow}>
                                    {row.checkedIn && (
                                        <Text style={styles.checkedInBadge}>
                                            {isLifetime ? '✓ Accredited' : '✓ Checked in'}
                                        </Text>
                                    )}
                                    {!row.card &&
                                        supportsGifts &&
                                        row.guest.has_received_gift_today && (
                                        <Text style={styles.giftBadge}>
                                            🎁 Gift collected
                                        </Text>
                                    )}
                                    {!row.checkedIn &&
                                        (!supportsGifts ||
                                            !row.guest.has_received_gift_today) && (
                                            <Text style={styles.pendingBadge}>
                                                {isLifetime
                                                    ? 'Not accredited'
                                                    : 'Not checked in'}
                                            </Text>
                                        )}
                                </View>
                            </View>
                            <View
                                style={[
                                    styles.dropdownDot,
                                    {
                                        backgroundColor:
                                            row.guest.category_color || '#6B7280',
                                    },
                                ]}
                            />
                        </TouchableOpacity>
                    ))}
                </ScrollView>
            )}

            {autoResult && (
                <ResultModal
                    success={autoResult.success}
                    message={autoResult.message}
                    guest={autoResult.guest}
                    lifetime={isLifetime}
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

            <Modal
                visible={showReport}
                transparent
                animationType="slide"
                onRequestClose={() => {
                    if (!reportExporting) setShowReport(false);
                }}
            >
                <View style={styles.modalOverlay}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <Text style={styles.modalTitle}>Check-in report</Text>
                            <TouchableOpacity
                                onPress={() => setShowReport(false)}
                                disabled={reportExporting}
                            >
                                <Text style={styles.modalClose}>Close</Text>
                            </TouchableOpacity>
                        </View>
                        <ScrollView
                            style={styles.reportScroll}
                            keyboardShouldPersistTaps="handled"
                        >
                            <Text style={styles.reportHelper}>
                                Check-ins recorded on this device for the
                                active event ({profile.name}). Queued offline
                                check-ins are included; conflicts are excluded.
                            </Text>
                            <View style={styles.reportRangeRow}>
                                <View style={styles.reportField}>
                                    <Text style={styles.reportLabel}>
                                        Start date
                                    </Text>
                                    <TextInput
                                        style={styles.reportInput}
                                        value={reportStart}
                                        onChangeText={(text) => {
                                            setReportStart(text);
                                            setReportRowCount(null);
                                            setReportNotice(null);
                                        }}
                                        placeholder="YYYY-MM-DD"
                                        autoCapitalize="none"
                                        autoCorrect={false}
                                    />
                                </View>
                                <View style={styles.reportField}>
                                    <Text style={styles.reportLabel}>
                                        End date
                                    </Text>
                                    <TextInput
                                        style={styles.reportInput}
                                        value={reportEnd}
                                        onChangeText={(text) => {
                                            setReportEnd(text);
                                            setReportRowCount(null);
                                            setReportNotice(null);
                                        }}
                                        placeholder="YYYY-MM-DD"
                                        autoCapitalize="none"
                                        autoCorrect={false}
                                    />
                                </View>
                            </View>
                            <TouchableOpacity
                                style={styles.todayBtn}
                                onPress={() => {
                                    const today = getServerDate();
                                    setReportStart(today);
                                    setReportEnd(today);
                                    setReportRowCount(null);
                                    setReportNotice(null);
                                }}
                            >
                                <Text style={styles.todayBtnText}>Today</Text>
                            </TouchableOpacity>

                            <Text style={styles.reportLabel}>Meal</Text>
                            <View style={styles.reportChips}>
                                {(
                                    [
                                        'All',
                                        ...MEAL_DISPLAY_NAMES,
                                    ] as CheckInReportMealFilter[]
                                ).map((meal) => {
                                    const active = reportMeal === meal;
                                    return (
                                        <TouchableOpacity
                                            key={meal}
                                            style={[
                                                styles.reportChip,
                                                active
                                                    ? styles.reportChipActive
                                                    : null,
                                            ]}
                                            onPress={() => {
                                                setReportMeal(meal);
                                                setReportRowCount(null);
                                                setReportNotice(null);
                                            }}
                                        >
                                            <Text
                                                style={[
                                                    styles.reportChipText,
                                                    active
                                                        ? styles.reportChipTextActive
                                                        : null,
                                                ]}
                                            >
                                                {meal}
                                            </Text>
                                        </TouchableOpacity>
                                    );
                                })}
                            </View>

                            <Text style={styles.reportCount}>
                                {reportRowCount === null
                                    ? 'Enter a valid date range to preview rows.'
                                    : `${reportRowCount} check-in${reportRowCount === 1 ? '' : 's'} ready to export.`}
                            </Text>
                            {reportNotice ? (
                                <View
                                    style={[
                                        styles.reprintNotice,
                                        reportNotice.tone === 'success'
                                            ? styles.reprintNoticeSuccess
                                            : styles.reprintNoticeError,
                                    ]}
                                >
                                    <Text
                                        style={[
                                            styles.reprintNoticeText,
                                            reportNotice.tone === 'success'
                                                ? styles.reprintNoticeSuccessText
                                                : styles.reprintNoticeErrorText,
                                        ]}
                                    >
                                        {reportNotice.message}
                                    </Text>
                                </View>
                            ) : null}
                        </ScrollView>
                        <View style={styles.modalActions}>
                            <TouchableOpacity
                                style={styles.modalSecondaryBtn}
                                disabled={reportExporting}
                                onPress={() => setShowReport(false)}
                            >
                                <Text style={styles.modalSecondaryText}>
                                    Close
                                </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[
                                    styles.modalPrimaryBtn,
                                    reportExporting
                                        ? styles.modalPrimaryBtnDisabled
                                        : null,
                                ]}
                                disabled={reportExporting}
                                onPress={() => void handleExportReport()}
                            >
                                {reportExporting ? (
                                    <ActivityIndicator
                                        size="small"
                                        color="#FFF"
                                    />
                                ) : (
                                    <Text style={styles.modalPrimaryText}>
                                        Export CSV
                                    </Text>
                                )}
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
    unsupportedCard: { paddingHorizontal: 24, alignItems: 'center', gap: 12 },
    unsupportedTitle: { fontSize: 20, fontWeight: '700', color: '#111827', textAlign: 'center' },
    unsupportedText: { fontSize: 14, lineHeight: 21, color: '#6B7280', textAlign: 'center' },
    unsupportedBtn: { marginTop: 8, paddingVertical: 13, paddingHorizontal: 24, borderRadius: 12, backgroundColor: '#111827' },
    unsupportedBtnText: { fontSize: 14, fontWeight: '700', color: '#FFF' },
    header: { paddingHorizontal: 16, paddingBottom: 12, backgroundColor: '#FFF', borderBottomWidth: 1, borderBottomColor: '#E5E7EB' },
    headerInner: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', width: '100%', maxWidth: 720, alignSelf: 'center' },
    backBtn: { padding: 8 },
    backText: { fontSize: 16, color: '#111827', fontWeight: '600' },
    headerCenter: { flex: 1, alignItems: 'center', paddingHorizontal: 8 },
    organizerName: { fontSize: 14, fontWeight: '700', color: '#374151' },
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
    controlsScroll: { flexGrow: 0, flexShrink: 1 },
    controls: { padding: 16, paddingBottom: 0, width: '100%', maxWidth: 720, alignSelf: 'center' },
    activityList: { flex: 1, minHeight: 150 },
    rosterBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 12, borderRadius: 12, marginBottom: 8, borderWidth: 1 },
    rosterLoading: { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE' },
    rosterReady: { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0' },
    rosterUnavailable: { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
    rosterBannerText: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: '#1F2937', textAlign: 'center' },
    offlineBanner: { backgroundColor: '#FEF3C7', padding: 12, borderRadius: 12, marginBottom: 16, borderWidth: 1, borderColor: '#FDE68A' },
    offlineBannerText: { color: '#92400E', fontSize: 13, fontWeight: '600', textAlign: 'center' },
    statusRow: { flexDirection: 'row', gap: 8, marginBottom: 10 },
    statusBanner: { flex: 1, marginBottom: 0, paddingVertical: 8, paddingHorizontal: 10 },
    standBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#F0FDF4', borderWidth: 1, borderColor: '#BBF7D0', borderRadius: 12, padding: 10 },
    standBannerText: { flexShrink: 1, color: '#166534', fontSize: 13, fontWeight: '700' },
    standWarningBanner: { backgroundColor: '#FEF2F2', borderWidth: 1, borderColor: '#FECACA', borderRadius: 12, padding: 10 },
    standWarningBannerText: { color: '#B91C1C', fontSize: 13, fontWeight: '600', textAlign: 'center' },
    printerBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, borderRadius: 12, borderWidth: 1, padding: 10 },
    printerReady: { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0' },
    printerOffline: { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
    printerBannerText: { fontSize: 13, fontWeight: '700' },
    printerReadyText: { color: '#166534' },
    printerOfflineText: { color: '#B91C1C' },
    reprintNotice: { borderRadius: 12, borderWidth: 1, padding: 10, marginBottom: 10 },
    reprintNoticeSuccess: { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0' },
    reprintNoticeError: { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
    reprintNoticeText: { fontSize: 13, fontWeight: '600', textAlign: 'center' },
    reprintNoticeSuccessText: { color: '#166534' },
    reprintNoticeErrorText: { color: '#B91C1C' },
    searchContainer: { marginBottom: 16 },
    searchBox: { flexDirection: 'row', alignItems: 'center' },
    searchInput: { backgroundColor: '#FFF', paddingVertical: 16, paddingHorizontal: 16, borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', fontSize: 16, color: '#111827', flex: 1 },
    searchIcon: { padding: 12, justifyContent: 'center', alignItems: 'center' },
    searchSpinner: { position: 'absolute', right: 52, top: 18 },
    dropdown: { position: 'absolute', maxHeight: 320, backgroundColor: '#FFF', borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', zIndex: 20, shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, shadowOffset: { width: 0, height: 4 }, elevation: 12 },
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
    reportButton: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#FFF', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: 12, padding: 14, marginBottom: 16 },
    reportButtonTextWrap: { flex: 1 },
    reportButtonTitle: { fontSize: 15, fontWeight: '700', color: '#111827' },
    reportButtonSubtitle: { fontSize: 12, color: '#6B7280', marginTop: 2 },
    sectionTitle: { fontSize: 15, fontWeight: '600', color: '#6B7280', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0.5 },
    activityRow: { paddingHorizontal: 16, width: '100%', maxWidth: 720, alignSelf: 'center' },
    activityItem: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#FFF', padding: 16, borderRadius: 12, borderWidth: 1, borderColor: '#E5E7EB', marginBottom: 8 },
    activityDot: { width: 10, height: 10, borderRadius: 5, marginRight: 16, marginTop: 4 },
    activityInfo: { flex: 1 },
    activityName: { fontSize: 15, fontWeight: '600', color: '#111827' },
    activityMeta: { fontSize: 13, color: '#6B7280', marginTop: 4 },
    reprintRowBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#F3F4F6', alignItems: 'center', justifyContent: 'center', marginLeft: 10 },
    reprintRowBtnDisabled: { backgroundColor: '#F9FAFB', opacity: 0.6 },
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
    modalPrimaryBtnDisabled: { backgroundColor: '#9CA3AF' },
    modalPrimaryText: { fontSize: 14, fontWeight: '700', color: '#FFF' },
    reportScroll: { maxHeight: 420 },
    reportHelper: { fontSize: 13, lineHeight: 19, color: '#6B7280', marginBottom: 14 },
    reportRangeRow: { flexDirection: 'row', gap: 10 },
    reportField: { flex: 1 },
    reportLabel: { fontSize: 12, fontWeight: '700', color: '#374151', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.4 },
    reportInput: { backgroundColor: '#F9FAFB', borderWidth: 1, borderColor: '#D1D5DB', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: '#111827' },
    todayBtn: { alignSelf: 'flex-start', backgroundColor: '#EFF6FF', borderRadius: 999, paddingVertical: 8, paddingHorizontal: 14, marginTop: 10, marginBottom: 14 },
    todayBtnText: { color: '#1D4ED8', fontSize: 13, fontWeight: '700' },
    reportChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 },
    reportChip: { borderWidth: 1, borderColor: '#D1D5DB', borderRadius: 999, paddingVertical: 8, paddingHorizontal: 12, backgroundColor: '#FFF' },
    reportChipActive: { backgroundColor: '#111827', borderColor: '#111827' },
    reportChipText: { fontSize: 13, fontWeight: '600', color: '#374151' },
    reportChipTextActive: { color: '#FFF' },
    reportCount: { fontSize: 13, fontWeight: '600', color: '#374151', marginBottom: 12 },
});
