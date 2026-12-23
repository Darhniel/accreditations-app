import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type {
    ActivityLog,
    GuestSummary,
    MealName,
    OrganizerPassCard,
    StaffSummary,
} from '@/types';
import {
    getOrganizerActivityLog,
    getOrganizerContextOptions,
    lookupOrganizerGuestByCode,
    lookupOrganizerGuests,
    lookupOrganizerStaff,
    OrganizerApiError,
    type RecipeContextValue,
} from '@/services/organizerApi';
import {
    cacheContextOptions,
    cacheGuest,
    cacheStaff,
    findLocalGuestByTicket,
    findLocalStaffByCode,
    getCachedContextOptions,
    getLocalCheckIns,
    getSelectedContext,
    searchLocalGuests,
    setSelectedContext as persistSelectedContext,
} from '@/services/database';
import {
    ActionResult,
    performGiftCollection,
    performGuestCheckIn,
    performStaffCheckIn,
    refreshGuestStatus,
} from '@/services/actions';
import { resolveOrganizerProfileForEvent } from '@/services/organizerProfiles';
import { ensureOrganizerProfileForEvent } from '@/services/organizerProfileSwitch';
import { extractOrganizerCode } from '@/services/organizerCommon';
import { takePendingScanCode } from '@/services/scanHandoff';
import { printOrganizerSlip } from '@/services/terminalHardware';
import {
    defaultGuestCardToken,
    findTodayAccreditationEvent,
    findTodayAccreditationEventAtStand,
    findTodayAccreditationEventForMeal,
    findTodayAccreditationEventsElsewhere,
    guestCardTokenForQuery,
    isCardAccreditedToday,
    isCardUnavailable,
    markGuestCardAccredited,
    recipeScopesCheckInsByStand,
    resolveGuestCard,
} from '@/services/guestMembers';
import {
    MEAL_NAMES,
    defaultMealForTime,
    recipeMealsForStand,
} from '@/services/meals';
import { useTerminalLocation } from '@/hooks/useTerminalLocation';
import {
    findStandPointKey,
    findStandPointOption,
} from '@/services/terminalStand';
import GuestPhoto from '../../components/GuestPhoto';

type Resolution =
    | { kind: 'loading' }
    | { kind: 'not_found'; message: string }
    | { kind: 'ambiguous'; matches: GuestSummary[] }
    | { kind: 'guest'; guest: GuestSummary }
    | { kind: 'staff'; staff: StaffSummary }
    | { kind: 'error'; message: string };

type BusyAction = 'checkin' | 'gift' | 'staff' | 'refresh' | null;

const STAFF_CODE_PATTERN = /^STAFF\d+$/i;

function describeTime(
    value: { date: string; time: string } | null | undefined
): string {
    if (!value) return '';
    return value.time ? `${value.time} on ${value.date}` : value.date;
}

function errorText(error: unknown): string {
    if (error instanceof OrganizerApiError) return error.message;
    if (error instanceof Error) return error.message;
    return 'Something went wrong. Please try again.';
}

function alreadyAtMessage(event: ActivityLog): string {
    const where = event.location_name?.trim();
    const when = event.time?.trim();
    if (where && when) return `✓ Already accredited at ${where} at ${when}`;
    if (where) return `✓ Already accredited at ${where}`;
    if (when) return `✓ Already accredited at ${when}`;
    return '✓ Already accredited';
}

function alreadyAtStandMessage(
    event: ActivityLog,
    stand: string | null,
    lifetime: boolean
): string {
    const where = event.location_name?.trim() || stand?.trim() || '';
    const when = event.time?.trim();
    const verb = lifetime ? 'accredited' : 'checked in';
    if (where && when) return `Already ${verb} at ${where} at ${when}`;
    if (where) return `Already ${verb} at ${where}`;
    if (when) return `Already ${verb} at ${when}`;
    return lifetime ? 'Already accredited here' : 'Already checked in here';
}

function describeEarlierStands(events: ActivityLog[]): string {
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const event of events) {
        const where = event.location_name?.trim();
        if (!where) continue;
        const key = where.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const when = event.time?.trim();
        parts.push(when ? `${where} at ${when}` : where);
    }
    return parts.join(', ');
}

export default function VerifyScreen() {
    const { code, eventId: eventIdParam, kind, field, scanned } = useLocalSearchParams<{
        code?: string;
        eventId?: string;
        kind?: string;
        field?: string;
        scanned?: string;
    }>();
    // A scanned QR payload may be a full URL with a `#` fragment. It is
    // carried in memory (see scanHandoff) because router params drop it.
    const [handoffCode] = useState<string | null>(() =>
        scanned === '1' ? takePendingScanCode() : null
    );
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const parsedEventId = Number.parseInt(eventIdParam ?? '', 10);
    const eventId = Number.isFinite(parsedEventId) ? parsedEventId : 0;
    const isSearchQuery = field === 'q';
    const rawCode = code ?? handoffCode ?? '';
    const scannedCode = isSearchQuery
        ? rawCode.trim()
        : extractOrganizerCode(rawCode);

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
    const repeatSameDay =
        profile?.recipe.accreditation.repeat_same_day === true;
    const standScopedByRecipe = Boolean(
        profile && recipeScopesCheckInsByStand(profile.recipe)
    );
    const supportsStaff = profile?.supportsStaff ?? false;
    const supportsGifts = profile?.supportsGifts ?? false;
    const contextEntries = useMemo(
        () => Object.entries(profile?.recipe.context_options ?? {}),
        [profile]
    );
    const standPointKey = useMemo(
        () => findStandPointKey(profile?.recipe.context_options),
        [profile]
    );
    const { stand, loading: standLoading } = useTerminalLocation();
    const mealConfig = useMemo(
        () =>
            profile && stand
                ? recipeMealsForStand(profile.recipe, stand)
                : null,
        [profile, stand]
    );
    const mealTrackingActive = Boolean(mealConfig);
    const mealOptions = useMemo(
        () => mealConfig?.periods.map((period) => period.meal) ?? [],
        [mealConfig]
    );
    const [selectedMeal, setSelectedMeal] = useState<MealName | null>(null);
    // Default from Africa/Lagos time once the meal stand is known. Staff can
    // tap another meal at any time; an explicit choice is kept while valid.
    useEffect(() => {
        if (!mealTrackingActive || !profile) return;
        if (selectedMeal && mealOptions.includes(selectedMeal)) return;
        const timer = setTimeout(() => {
            const autoMeal = defaultMealForTime(Date.now(), profile.recipe);
            setSelectedMeal((current) =>
                current && mealOptions.includes(current) ? current : autoMeal
            );
        }, 0);
        return () => clearTimeout(timer);
    }, [mealOptions, mealTrackingActive, profile, selectedMeal]);

    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const [isOnline, setIsOnline] = useState(true);
    const [todayActivity, setTodayActivity] = useState<ActivityLog[]>([]);
    const [localCheckIns, setLocalCheckIns] = useState<ActivityLog[]>([]);
    const [resolution, setResolution] = useState<Resolution>({ kind: 'loading' });
    const [selectedGuest, setSelectedGuest] = useState<GuestSummary | null>(null);
    const [selectedCardToken, setSelectedCardToken] = useState<string | null>(null);
    const [busy, setBusy] = useState<BusyAction>(null);
    const [outcome, setOutcome] = useState<ActionResult | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [printNotice, setPrintNotice] = useState<{
        state: 'printing' | 'printed' | 'failed';
        message: string;
        /** The slip this notice belongs to; hidden if the result changes. */
        print: Record<string, unknown>;
    } | null>(null);
    const [staffName, setStaffName] = useState('');
    const printingRef = useRef(false);

    const sendSlipToPrinter = async (
        printPayload: Record<string, unknown>
    ) => {
        // Ignore a second tap while a slip is still being sent.
        if (printingRef.current) return;
        printingRef.current = true;
        setPrintNotice({
            state: 'printing',
            message: 'Sending slip to printer…',
            print: printPayload,
        });
        const printOutcome = await printOrganizerSlip(printPayload);
        printingRef.current = false;
        if (!mountedRef.current) return;
        setPrintNotice(
            printOutcome.message
                ? {
                      state: printOutcome.printed ? 'printed' : 'failed',
                      message: printOutcome.message,
                      print: printPayload,
                  }
                : null
        );
    };
    const [contextOptions, setContextOptions] = useState<
        Record<string, RecipeContextValue[]>
    >({});
    const [selectedContext, setSelectedContext] = useState<
        Record<string, RecipeContextValue | null>
    >({});
    const [contextLoading, setContextLoading] = useState(false);
    const [contextError, setContextError] = useState<string | null>(null);

    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            const online = Boolean(
                state.isConnected && state.isInternetReachable !== false
            );
            setIsOnline(online);
        });
        return () => unsubscribe();
    }, []);

    // Load selectable organizer context (for example accreditation points)
    // from the cached copy immediately, then refresh it when online. The
    // selection is persisted per organizer database so it survives restarts
    // and offline scans.
    useEffect(() => {
        // Organizers without selectable context use the initial empty state;
        // there is nothing to load or reset.
        if (!profile || contextEntries.length === 0) return;
        let active = true;

        const loadContext = async () => {
            setContextLoading(true);
            setContextError(null);
            try {
                await ensureOrganizerProfileForEvent(eventId);
            } catch (error) {
                if (active) {
                    setContextLoading(false);
                    setContextError(errorText(error));
                }
                return;
            }

            for (const [key] of contextEntries) {
                try {
                    const cached = await getCachedContextOptions(key);
                    const stored = await getSelectedContext(key);
                    if (active) {
                        setContextOptions((previous) => ({
                            ...previous,
                            [key]: cached,
                        }));
                        if (stored) {
                            setSelectedContext((previous) => ({
                                ...previous,
                                [key]: stored,
                            }));
                        }
                    }

                    if (isOnline) {
                        try {
                            const fresh = await getOrganizerContextOptions(key);
                            await cacheContextOptions(key, fresh);
                            if (!active) return;
                            setContextOptions((previous) => ({
                                ...previous,
                                [key]: fresh,
                            }));
                            if (
                                stored &&
                                !fresh.some(
                                    (item) =>
                                        String(item.value) ===
                                        String(stored.value)
                                )
                            ) {
                                setSelectedContext((previous) => ({
                                    ...previous,
                                    [key]: null,
                                }));
                            }
                        } catch (error) {
                            if (cached.length === 0 && active) {
                                setContextError(errorText(error));
                            }
                        }
                    } else if (cached.length === 0 && active) {
                        setContextError(
                            'No saved options on this device. Connect to the internet and refresh before accrediting.'
                        );
                    }
                } catch (error) {
                    if (active) setContextError(errorText(error));
                }
            }
            if (active) setContextLoading(false);
        };

        void loadContext();
        return () => {
            active = false;
        };
    }, [contextEntries, eventId, isOnline, profile]);

    const selectContextOption = async (
        key: string,
        option: RecipeContextValue
    ) => {
        setSelectedContext((previous) => ({ ...previous, [key]: option }));
        try {
            await persistSelectedContext(key, option);
        } catch (error) {
            setContextError(errorText(error));
        }
    };

    const standPointOption = useMemo(() => {
        if (!standPointKey || !stand) return null;
        return findStandPointOption(
            stand,
            contextOptions[standPointKey] ?? []
        );
    }, [contextOptions, stand, standPointKey]);

    const missingRequiredContext = useMemo(
        () =>
            contextEntries
                .filter(([key, option]) => {
                    if (!option.required) return false;
                    if (key === standPointKey) {
                        return !stand || !standPointOption;
                    }
                    return !selectedContext[key];
                })
                .map(([key, option]) => ({
                    key,
                    label:
                        key === standPointKey && stand
                            ? `Point “${stand}”`
                            : option.label,
                })),
        [contextEntries, selectedContext, stand, standPointOption, standPointKey]
    );

    const checkInContext = useMemo(() => {
        const values: Record<string, unknown> = {};
        for (const [key, selected] of Object.entries(selectedContext)) {
            if (key === standPointKey) continue;
            if (selected) values[key] = selected.value;
        }
        if (standPointKey && standPointOption) {
            values[standPointKey] = standPointOption.value;
        }
        return values;
    }, [selectedContext, standPointKey, standPointOption]);

    const combinedActivity = useMemo(
        () => [...todayActivity, ...localCheckIns],
        [todayActivity, localCheckIns]
    );

    const refreshTodayActivity = useCallback(async () => {
        if (!isOnline) return;
        try {
            const feed = await getOrganizerActivityLog();
            if (mountedRef.current) setTodayActivity(feed);
        } catch (error) {
            console.warn('Could not load today activity:', error);
        }
    }, [isOnline]);

    const refreshLocalCheckIns = useCallback(async () => {
        try {
            const rows = await getLocalCheckIns(undefined, eventId);
            if (mountedRef.current) setLocalCheckIns(rows);
        } catch (error) {
            console.warn('Could not load local stand check-ins:', error);
        }
    }, [eventId]);

    const resolve = useCallback(async () => {
        setResolution({ kind: 'loading' });
        setOutcome(null);
        setErrorMessage(null);
        setPrintNotice(null);
        setSelectedGuest(null);
        setSelectedCardToken(null);

        if (!scannedCode) {
            setResolution({ kind: 'not_found', message: 'No QR value was received.' });
            return;
        }

        try {
            await ensureOrganizerProfileForEvent(eventId);
        } catch (error) {
            if (mountedRef.current) {
                setResolution({ kind: 'error', message: errorText(error) });
            }
            return;
        }

        const looksLikeStaff =
            supportsStaff &&
            (kind === 'staff' || STAFF_CODE_PATTERN.test(scannedCode));

        // Load local stand check-ins and today's feed before showing the guest
        // so the same-stand duplicate guard is accurate on the first render.
        await Promise.all([
            refreshLocalCheckIns(),
            isOnline ? refreshTodayActivity() : Promise.resolve(),
        ]);

        try {
            if (isOnline) {
                if (looksLikeStaff) {
                    const staff = await lookupOrganizerStaff(scannedCode);
                    if (staff) {
                        await cacheStaff(staff);
                        if (mountedRef.current) setResolution({ kind: 'staff', staff });
                        return;
                    }
                }

                const matches = isSearchQuery
                    ? await lookupOrganizerGuests(scannedCode, 'q')
                    : await lookupOrganizerGuestByCode(scannedCode);
                if (matches.length > 0) {
                    for (const guest of matches) {
                        await cacheGuest(guest);
                    }
                    if (!mountedRef.current) return;
                    if (matches.length === 1) {
                        setSelectedGuest(matches[0]);
                        setSelectedCardToken(
                            guestCardTokenForQuery(matches[0], scannedCode)
                        );
                        setResolution({ kind: 'guest', guest: matches[0] });
                    } else {
                        setResolution({ kind: 'ambiguous', matches });
                    }
                    return;
                }

                if (!looksLikeStaff && supportsStaff) {
                    const staff = await lookupOrganizerStaff(scannedCode);
                    if (staff) {
                        await cacheStaff(staff);
                        if (mountedRef.current) setResolution({ kind: 'staff', staff });
                        return;
                    }
                }

                // Organizer endpoints may not cover every card QR token (for
                // example Hakuna's full verify-card URL). Before reporting a
                // miss, resolve against the synced roster already on device.
                if (isSearchQuery) {
                    const localMatches =
                        await searchLocalGuests(scannedCode);
                    if (localMatches.length > 0) {
                        for (const guest of localMatches) {
                            await cacheGuest(guest);
                        }
                        if (!mountedRef.current) return;
                        if (localMatches.length === 1) {
                            setSelectedGuest(localMatches[0]);
                            setSelectedCardToken(
                                guestCardTokenForQuery(
                                    localMatches[0],
                                    scannedCode
                                )
                            );
                            setResolution({
                                kind: 'guest',
                                guest: localMatches[0],
                            });
                        } else {
                            setResolution({
                                kind: 'ambiguous',
                                matches: localMatches,
                            });
                        }
                        return;
                    }
                } else {
                    const localGuest =
                        await findLocalGuestByTicket(scannedCode);
                    if (localGuest) {
                        if (mountedRef.current) {
                            setSelectedGuest(localGuest);
                            setSelectedCardToken(
                                guestCardTokenForQuery(
                                    localGuest,
                                    scannedCode
                                )
                            );
                            setResolution({
                                kind: 'guest',
                                guest: localGuest,
                            });
                        }
                        return;
                    }
                }

                setResolution({
                    kind: 'not_found',
                    message: supportsStaff
                        ? `No guest or staff member matches “${scannedCode}”.`
                        : `No guest matches “${scannedCode}”.`,
                });
                return;
            }

            // Offline: resolve against the cached roster and current agent.
            if (looksLikeStaff) {
                const staff = await findLocalStaffByCode(scannedCode);
                if (staff) {
                    if (mountedRef.current) setResolution({ kind: 'staff', staff });
                    return;
                }
            }

            if (isSearchQuery) {
                const matches = await searchLocalGuests(scannedCode);
                if (matches.length === 1) {
                    if (mountedRef.current) {
                        setSelectedGuest(matches[0]);
                        setSelectedCardToken(
                            guestCardTokenForQuery(matches[0], scannedCode)
                        );
                        setResolution({ kind: 'guest', guest: matches[0] });
                    }
                    return;
                }
                if (matches.length > 1) {
                    if (mountedRef.current) {
                        setResolution({ kind: 'ambiguous', matches });
                    }
                    return;
                }
            } else {
                const guest = await findLocalGuestByTicket(scannedCode);
                if (guest) {
                    if (mountedRef.current) {
                        setSelectedGuest(guest);
                        setSelectedCardToken(defaultGuestCardToken(guest));
                        setResolution({ kind: 'guest', guest });
                    }
                    return;
                }
            }

            if (!looksLikeStaff && supportsStaff) {
                const staff = await findLocalStaffByCode(scannedCode);
                if (staff) {
                    if (mountedRef.current) setResolution({ kind: 'staff', staff });
                    return;
                }
            }

            setResolution({
                kind: 'not_found',
                message:
                    'This code is not in the cached roster. Connect to the internet and refresh the event, or scan the guest’s QR code.',
            });
        } catch (error) {
            if (!mountedRef.current) return;
            if (error instanceof OrganizerApiError && error.status === 404) {
                setResolution({
                    kind: 'not_found',
                    message: supportsStaff
                        ? `No guest or staff member matches “${scannedCode}”.`
                        : `No guest matches “${scannedCode}”.`,
                });
            } else {
                setResolution({ kind: 'error', message: errorText(error) });
            }
        }
    }, [
        eventId,
        isOnline,
        isSearchQuery,
        kind,
        refreshLocalCheckIns,
        refreshTodayActivity,
        scannedCode,
        supportsStaff,
    ]);

    useEffect(() => {
        const timer = setTimeout(() => void resolve(), 0);
        return () => clearTimeout(timer);
    }, [resolve]);

    const runAction = async (
        action: 'checkin' | 'gift' | 'staff'
    ) => {
        if (busy) return;
        setBusy(action);
        setErrorMessage(null);
        setPrintNotice(null);
        setOutcome(null);

        try {
            let result: ActionResult;
            let checkedCardToken: string | null = null;

            if (action === 'staff') {
                if (resolution.kind !== 'staff') return;
                result = await performStaffCheckIn({
                    uniqueCode: resolution.staff.unique_code,
                    eventId,
                    online: isOnline,
                    name: staffName.trim() || undefined,
                });
            } else {
                const guest =
                    resolution.kind === 'guest'
                        ? resolution.guest
                        : selectedGuest;
                if (!guest) return;
                const uniqueCode = guest.unique_code || guest.ticket_number;
                const selectedCard = resolveGuestCard(
                    guest,
                    selectedCardToken
                );
                result =
                    action === 'checkin'
                        ? await performGuestCheckIn({
                            guestId: selectedCard ? undefined : guest.id,
                            uniqueCode: selectedCard?.token ?? uniqueCode,
                            eventId,
                            online: isOnline,
                            context: checkInContext,
                            card: selectedCard,
                            stand:
                                standScopedByRecipe && stand
                                    ? stand
                                    : undefined,
                            ...(mealTrackingActive && selectedMeal
                                ? { meal: selectedMeal }
                                : {}),
                        })
                        : await performGiftCollection({
                            guestId: guest.id,
                            uniqueCode,
                            eventId,
                            online: isOnline,
                        });
                if (action === 'checkin' && selectedCard) {
                    checkedCardToken = selectedCard.token;
                }
            }

            if (action === 'checkin' && result.status === 'already' && isOnline) {
                try {
                    const feed = await getOrganizerActivityLog();
                    if (mountedRef.current) setTodayActivity(feed);
                    const targetGuest =
                        result.guest ?? selectedGuest ?? null;
                    if (targetGuest) {
                        const token = checkedCardToken ?? selectedCardToken;
                        const standScoped =
                            standScopedByRecipe && Boolean(stand?.trim());
                        const event = standScoped
                            ? findTodayAccreditationEventAtStand(
                                  feed,
                                  targetGuest,
                                  token,
                                  stand
                              )
                            : findTodayAccreditationEvent(
                                  feed,
                                  targetGuest,
                                  token
                              );
                        if (event) {
                            result = {
                                ...result,
                                message: standScoped
                                    ? alreadyAtStandMessage(
                                          event,
                                          stand,
                                          isLifetime
                                      )
                                    : alreadyAtMessage(event),
                            };
                        }
                    }
                } catch (error) {
                    console.warn('Could not resolve already-accredited stand:', error);
                }
            }

            if (!mountedRef.current) return;
            setOutcome(result);

            if (result.print) {
                void sendSlipToPrinter(result.print);
            }

            if (result.guest) {
                const previousGuest =
                    resolution.kind === 'guest'
                        ? resolution.guest
                        : selectedGuest;
                let mergedGuest: GuestSummary = {
                    ...result.guest,
                    cards: result.guest.cards ?? previousGuest?.cards,
                    active_card:
                        result.guest.active_card ??
                        previousGuest?.active_card ??
                        null,
                };
                if (checkedCardToken) {
                    mergedGuest = markGuestCardAccredited(
                        mergedGuest,
                        checkedCardToken
                    );
                }
                await cacheGuest(mergedGuest);
                setSelectedGuest(mergedGuest);
                if (
                    selectedCardToken &&
                    !(mergedGuest.cards ?? []).some(
                        (card) => card.token === selectedCardToken
                    )
                ) {
                    setSelectedCardToken(defaultGuestCardToken(mergedGuest));
                }
                setResolution({ kind: 'guest', guest: mergedGuest });
            }
            if (result.staff) {
                setResolution({ kind: 'staff', staff: result.staff });
            }

            if (action === 'checkin') {
                await refreshLocalCheckIns();
                if (isOnline) await refreshTodayActivity();
            }

            void Haptics.notificationAsync(
                result.status === 'success'
                    ? Haptics.NotificationFeedbackType.Success
                    : Haptics.NotificationFeedbackType.Warning
            ).catch(() => undefined);
        } catch (error) {
            if (!mountedRef.current) return;
            setErrorMessage(errorText(error));
            void Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Error
            ).catch(() => undefined);
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const refreshStatus = async () => {
        if (busy || resolution.kind !== 'guest') return;
        const uniqueCode =
            resolution.guest.unique_code || resolution.guest.ticket_number;
        setBusy('refresh');
        setErrorMessage(null);
        try {
            const latest = await refreshGuestStatus(uniqueCode);
            if (!latest) {
                setErrorMessage('The organizer service no longer returns this guest.');
                return;
            }
            if (!mountedRef.current) return;
            await cacheGuest(latest);
            setSelectedGuest(latest);
            setSelectedCardToken((current) =>
                latest.cards?.some((card) => card.token === current)
                    ? current
                    : defaultGuestCardToken(latest)
            );
            setResolution({ kind: 'guest', guest: latest });
        } catch (error) {
            if (mountedRef.current) setErrorMessage(errorText(error));
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const selectGuest = (guest: GuestSummary) => {
        setSelectedGuest(guest);
        setSelectedCardToken(guestCardTokenForQuery(guest, scannedCode));
        setResolution({ kind: 'guest', guest });
        setOutcome(null);
        setErrorMessage(null);
        setPrintNotice(null);
    };

    const selectCard = (card: OrganizerPassCard) => {
        setSelectedCardToken(card.token);
        setOutcome(null);
        setErrorMessage(null);
        setPrintNotice(null);
    };

    const renderHeader = () => (
        <View style={[styles.header, { paddingTop: insets.top + 10 }]}>
            <View style={styles.headerInner}>
                <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
                    <Text style={styles.backText}>← Scan next</Text>
                </TouchableOpacity>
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
    );

    if (!profile) {
        return (
            <View style={styles.container}>
                <StatusBar style="dark" />
                {renderHeader()}
                <View style={styles.content}>
                    <View style={styles.card}>
                        <Text style={styles.cardEyebrow}>
                            Organizer not supported
                        </Text>
                        <Text style={styles.name}>
                            This event cannot be opened
                        </Text>
                        <Text style={styles.helperText}>
                            {profileState.error?.message ??
                                'This event organizer is not supported yet.'}
                        </Text>
                        <TouchableOpacity
                            style={styles.primaryBtn}
                            onPress={() => router.back()}
                        >
                            <Text style={styles.primaryBtnText}>
                                Back to events
                            </Text>
                        </TouchableOpacity>
                    </View>
                </View>
            </View>
        );
    }

    const renderPrintSlip = (print: Record<string, unknown>) => {
        const labels: Record<string, string> = {
            guest_name: 'Guest',
            accreditation_point_name: 'Point',
            package_type: 'Package',
            package_days: 'Package days',
            family_size: 'Family size',
            card_used_value: 'Card used',
            date_time: 'Date / time',
        };
        const rows = Object.entries(print).filter(
            ([key, value]) =>
                value !== null &&
                value !== undefined &&
                value !== '' &&
                !['logo_url', 'photo_url'].includes(key) &&
                (typeof value === 'string' ||
                    typeof value === 'number' ||
                    typeof value === 'boolean')
        );
        if (rows.length === 0) return null;
        return (
            <View style={styles.printSlip}>
                <Text style={styles.printTitle}>Print slip data</Text>
                {rows.map(([key, value]) => (
                    <View key={key} style={styles.printRow}>
                        <Text style={styles.printLabel}>
                            {labels[key] ??
                                key
                                    .replace(/_/g, ' ')
                                    .replace(/\b\w/g, (char) =>
                                        char.toUpperCase()
                                    )}
                        </Text>
                        <Text style={styles.printValue}>{String(value)}</Text>
                    </View>
                ))}
            </View>
        );
    };

    const renderOutcome = () => {
        if (!outcome) return null;
        const printPayload = outcome.print ?? null;
        const notice =
            printPayload && printNotice?.print === printPayload
                ? printNotice
                : null;
        const isPrinting = notice?.state === 'printing';
        const tone =
            outcome.status === 'success'
                ? styles.bannerSuccess
                : outcome.status === 'already'
                  ? styles.bannerWarning
                  : styles.bannerQueued;
        return (
            <View style={[styles.banner, tone]}>
                <Text style={styles.bannerTitle}>
                    {outcome.status === 'success'
                        ? 'Done'
                        : outcome.status === 'already'
                          ? 'Already recorded'
                          : 'Queued'}
                </Text>
                <Text style={styles.bannerText}>{outcome.message}</Text>
                {printPayload ? renderPrintSlip(printPayload) : null}
                {notice ? (
                    <Text
                        style={[
                            styles.bannerText,
                            {
                                marginTop: 8,
                                fontWeight: '600',
                                color:
                                    notice.state === 'failed'
                                        ? '#B91C1C'
                                        : '#15803D',
                            },
                        ]}
                    >
                        {notice.message}
                    </Text>
                ) : null}
                {printPayload ? (
                    <TouchableOpacity
                        style={[
                            styles.reprintBtn,
                            isPrinting ? styles.reprintBtnDisabled : null,
                        ]}
                        disabled={isPrinting}
                        onPress={() => void sendSlipToPrinter(printPayload)}
                    >
                        <Text
                            style={[
                                styles.reprintBtnText,
                                isPrinting ? styles.reprintBtnTextDisabled : null,
                            ]}
                        >
                            {isPrinting ? 'Printing…' : 'Reprint slip'}
                        </Text>
                    </TouchableOpacity>
                ) : null}
            </View>
        );
    };

    const renderCardDetails = (card: OrganizerPassCard) => {
        const title = card.name
            ? `${card.name}${card.member_type ? ` · ${card.member_type}` : ''}`
            : card.member_type ?? 'Pass card';
        return (
            <View style={styles.cardPassList}>
                <View style={styles.cardPassHeader}>
                    <GuestPhoto
                        key={`${isOnline ? 'online' : 'offline'}:${card.token}`}
                        photoUrl={card.photo_url}
                        online={isOnline}
                        name={title}
                        style={styles.memberThumb}
                        placeholderStyle={styles.memberThumbPlaceholder}
                        initialStyle={styles.memberThumbInitial}
                    />
                    <Text style={styles.cardPassTitle}>{title}</Text>
                </View>
            <View style={styles.cardPassMeta}>
                {typeof card.used_days === 'number' ? (
                    <Text style={styles.cardPassText}>
                        Used {card.used_days} day{card.used_days === 1 ? '' : 's'}
                    </Text>
                ) : null}
                {typeof card.remaining_days === 'number' ? (
                    <Text style={styles.cardPassText}>
                        {card.remaining_days} remaining
                    </Text>
                ) : null}
                {card.can_accredit !== undefined ? (
                    <Text
                        style={[
                            styles.cardPassText,
                            card.can_accredit === false
                                ? styles.cardPassBlocked
                                : styles.cardPassOk,
                        ]}
                    >
                        {card.can_accredit === false
                            ? 'Cannot be accredited'
                            : 'Can be accredited'}
                    </Text>
                ) : null}
                {card.is_accredited !== undefined ? (
                    <Text style={styles.cardPassText}>
                        {card.is_accredited ? 'Accredited' : 'Not accredited'}
                    </Text>
                ) : null}
            </View>
                <Text style={styles.cardPassToken} selectable>
                    {card.token}
                </Text>
            </View>
        );
    };

    const renderMealSelector = () => {
        if (!mealTrackingActive || !mealConfig) return null;
        return (
            <View style={styles.contextCard}>
                <View style={styles.contextBlock}>
                    <Text style={styles.contextLabel}>Meal</Text>
                    <Text style={styles.contextDescription}>
                        Meals are served at {mealConfig.stand}. Selected
                        automatically from the time; tap another meal to
                        change it.
                    </Text>
                    <View style={styles.contextOptionsRow}>
                        {MEAL_NAMES.map((meal) => {
                            const active = selectedMeal === meal;
                            return (
                                <TouchableOpacity
                                    key={meal}
                                    style={[
                                        styles.contextOption,
                                        active
                                            ? styles.contextOptionActive
                                            : null,
                                    ]}
                                    disabled={busy !== null}
                                    onPress={() => {
                                        setSelectedMeal(meal);
                                        setOutcome(null);
                                        setErrorMessage(null);
                                    }}
                                >
                                    <Text
                                        style={[
                                            styles.contextOptionText,
                                            active
                                                ? styles.contextOptionTextActive
                                                : null,
                                        ]}
                                    >
                                        {meal}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}
                    </View>
                </View>
            </View>
        );
    };

    const renderContextSelector = () => {
        if (contextEntries.length === 0) return null;
        return (
            <View style={styles.contextCard}>
                {contextEntries.map(([key, option]) => {
                    const options = contextOptions[key] ?? [];
                    const selected = selectedContext[key] ?? null;
                    if (key === standPointKey) {
                        return (
                            <View key={key} style={styles.contextBlock}>
                                <Text style={styles.contextLabel}>
                                    {option.label}
                                    {option.required ? ' *' : ''}
                                </Text>
                                {option.description ? (
                                    <Text style={styles.contextDescription}>
                                        {option.description}
                                    </Text>
                                ) : null}
                                {standLoading ||
                                (stand && contextLoading && options.length === 0) ? (
                                    <View style={styles.contextLoadingRow}>
                                        <ActivityIndicator size="small" color="#6B7280" />
                                        <Text style={styles.contextDescription}>
                                            Loading terminal stand…
                                        </Text>
                                    </View>
                                ) : !stand ? (
                                    <Text style={styles.contextError}>
                                        Choose a terminal stand in Settings before checking in.
                                    </Text>
                                ) : standPointOption ? (
                                    <View style={styles.standLock}>
                                        <Text style={styles.standLockLabel}>
                                            Terminal stand
                                        </Text>
                                        <Text style={styles.standLockValue}>
                                            {stand}
                                        </Text>
                                        <Text style={styles.contextDescription}>
                                            Accreditation point: {standPointOption.label}
                                        </Text>
                                    </View>
                                ) : (
                                    <Text style={styles.contextError}>
                                        {contextError ??
                                            `The server has no accreditation point named “${stand}”. Choose another stand in Settings or refresh.`}
                                    </Text>
                                )}
                            </View>
                        );
                    }
                    return (
                        <View key={key} style={styles.contextBlock}>
                            <Text style={styles.contextLabel}>
                                {option.label}
                                {option.required ? ' *' : ''}
                            </Text>
                            {option.description ? (
                                <Text style={styles.contextDescription}>
                                    {option.description}
                                </Text>
                            ) : null}
                            {contextLoading && options.length === 0 ? (
                                <View style={styles.contextLoadingRow}>
                                    <ActivityIndicator size="small" color="#6B7280" />
                                    <Text style={styles.contextDescription}>
                                        Loading {option.label.toLowerCase()} options…
                                    </Text>
                                </View>
                            ) : options.length === 0 ? (
                                <Text style={styles.contextError}>
                                    {contextError ??
                                        `No ${option.label.toLowerCase()} options available.`}
                                </Text>
                            ) : (
                                <View style={styles.contextOptionsRow}>
                                    {options.map((item) => {
                                        const active =
                                            selected !== null &&
                                            String(selected.value) ===
                                                String(item.value);
                                        return (
                                            <TouchableOpacity
                                                key={String(item.value)}
                                                style={[
                                                    styles.contextOption,
                                                    active
                                                        ? styles.contextOptionActive
                                                        : null,
                                                ]}
                                                onPress={() =>
                                                    void selectContextOption(
                                                        key,
                                                        item
                                                    )
                                                }
                                            >
                                                <Text
                                                    style={[
                                                        styles.contextOptionText,
                                                        active
                                                            ? styles.contextOptionTextActive
                                                            : null,
                                                    ]}
                                                >
                                                    {item.label}
                                                </Text>
                                            </TouchableOpacity>
                                        );
                                    })}
                                </View>
                            )}
                        </View>
                    );
                })}
                {contextError &&
                standPointKey === null &&
                contextOptions[contextEntries[0][0]]?.length ? (
                    <Text style={styles.contextError}>{contextError}</Text>
                ) : null}
            </View>
        );
    };

    const renderGuest = (guest: GuestSummary) => {
        const uniqueCode = guest.unique_code || guest.ticket_number;
        const giftCollected = guest.has_received_gift_today ?? false;
        const isBusy = busy !== null;
        const needsContext = missingRequiredContext.length > 0;
        const activeCard = guest.active_card ?? null;
        const cards = guest.cards ?? [];
        const selectedCard = resolveGuestCard(guest, selectedCardToken);
        const guestName = guest.names || guest.adult_names || '';
        const cardName = selectedCard?.name?.trim() ?? '';
        const primaryCode = (
            guest.unique_code ||
            guest.ticket_number ||
            ''
        ).trim().toLowerCase();
        // The main guest's own card carries the guest name or the primary code.
        const isFamilyMember = Boolean(
            selectedCard &&
                cardName &&
                cardName.toLowerCase() !== guestName.trim().toLowerCase() &&
                selectedCard.token.trim().toLowerCase() !== primaryCode
        );
        const displayName = isFamilyMember ? cardName : guestName;
        // A family member without a photo must not show the main guest's photo.
        const displayPhoto = isFamilyMember
            ? selectedCard?.photo_url
            : (guest.photo_url ?? selectedCard?.photo_url);
        const activeStand = stand?.trim() || null;
        const standScoped = standScopedByRecipe && Boolean(activeStand);
        const checkInToken = selectedCard?.token ?? selectedCardToken;
        const checkedInToday = selectedCard
            ? isCardAccreditedToday(selectedCard)
            : guest.is_checked_in_today;
        const cardUnavailable = selectedCard
            ? isCardUnavailable(selectedCard)
            : guest.is_checked_in_today && !repeatSameDay;
        const mealSelected = mealTrackingActive ? selectedMeal : null;
        const atStandEvent = standScoped
            ? mealTrackingActive
                ? mealSelected
                    ? findTodayAccreditationEventForMeal(
                          combinedActivity,
                          guest,
                          checkInToken,
                          activeStand,
                          mealSelected
                      )
                    : null
                : findTodayAccreditationEventAtStand(
                      combinedActivity,
                      guest,
                      checkInToken,
                      activeStand
                  )
            : null;
        const elsewhereEvents = standScoped
            ? findTodayAccreditationEventsElsewhere(
                  combinedActivity,
                  guest,
                  checkInToken,
                  activeStand
              )
            : [];
        const alreadyEvent = standScoped
            ? null
            : findTodayAccreditationEvent(
                  combinedActivity,
                  guest,
                  checkInToken
              );
        const checkedInAtStand = Boolean(atStandEvent);
        const checkedInTodayAnywhere =
            checkedInToday ||
            checkedInAtStand ||
            elsewhereEvents.length > 0;
        // A card that just used its day at another stand can still be
        // accredited again at this stand. Only a card that is unavailable for
        // another reason (for example no days left on a previous date) blocks.
        const checkedIn = standScoped
            ? mealTrackingActive
                ? Boolean(mealSelected && checkedInAtStand) ||
                  (cardUnavailable && !checkedInTodayAnywhere)
                : checkedInAtStand ||
                  (cardUnavailable && !checkedInTodayAnywhere)
            : cardUnavailable;
        const needsMeal = mealTrackingActive && !mealSelected;
        const showCheckedState = mealTrackingActive
            ? mealSelected
                ? checkedInAtStand
                : checkedInTodayAnywhere
            : checkedInTodayAnywhere;
        const cannotCheckIn = checkedIn || isBusy || needsContext || needsMeal;

        return (
            <View style={styles.card}>
                <Text style={styles.cardEyebrow}>
                    {isFamilyMember
                        ? 'Family member accreditation'
                        : 'Guest accreditation'}
                </Text>
                <Text style={[styles.name, styles.guestName]}>
                    {displayName}
                </Text>

                {isFamilyMember || displayPhoto ? (
                    <GuestPhoto
                        key={`${isOnline ? 'online' : 'offline'}:${displayPhoto ?? ''}`}
                        photoUrl={displayPhoto}
                        online={isOnline}
                        name={displayName}
                        style={styles.guestPhoto}
                        placeholderStyle={styles.guestPhotoPlaceholder}
                        initialStyle={styles.guestPhotoInitial}
                    />
                ) : (
                    <View style={styles.detailList}>
                        <DetailRow label="Email" value={guest.email || '—'} />
                        <DetailRow label="Phone" value={guest.phone || '—'} />
                        <DetailRow label="Unique code" value={uniqueCode} mono />
                        {guest.category_name ? (
                            <DetailRow
                                label="Category"
                                value={guest.category_name}
                            />
                        ) : null}
                        {guest.package_type ? (
                            <DetailRow
                                label="Package"
                                value={guest.package_type}
                            />
                        ) : null}
                        {guest.booking_status ? (
                            <DetailRow
                                label="Booking status"
                                value={guest.booking_status}
                            />
                        ) : null}
                        {typeof guest.used_days === 'number' ? (
                            <DetailRow
                                label="Days used"
                                value={String(guest.used_days)}
                            />
                        ) : null}
                        {typeof guest.remaining_days === 'number' ? (
                            <DetailRow
                                label="Days remaining"
                                value={String(guest.remaining_days)}
                            />
                        ) : null}
                        {guest.can_accredit !== undefined ? (
                            <DetailRow
                                label="Can be accredited"
                                value={guest.can_accredit ? 'Yes' : 'No'}
                            />
                        ) : null}
                    </View>
                )}

                {cards.length > 0 ? (
                    <View style={styles.cardsBlock}>
                        <Text style={styles.activeCardEyebrow}>
                            Family members ({cards.length})
                        </Text>
                        <Text style={styles.helperText}>
                            Select the member to accredit. Each member is
                            accredited separately.
                        </Text>
                        {cards.map((card) => {
                            const selected =
                                selectedCard?.token === card.token;
                            const unavailable = isCardUnavailable(card);
                            const cardAtStandEvent = standScoped
                                ? mealTrackingActive
                                    ? selectedMeal
                                        ? findTodayAccreditationEventForMeal(
                                              combinedActivity,
                                              guest,
                                              card.token,
                                              activeStand,
                                              selectedMeal
                                          )
                                        : null
                                    : findTodayAccreditationEventAtStand(
                                          combinedActivity,
                                          guest,
                                          card.token,
                                          activeStand
                                      )
                                : null;
                            const cardElsewhereEvents = standScoped
                                ? findTodayAccreditationEventsElsewhere(
                                      combinedActivity,
                                      guest,
                                      card.token,
                                      activeStand
                                  )
                                : [];
                            const cardCheckedToday =
                                isCardAccreditedToday(card) ||
                                Boolean(cardAtStandEvent) ||
                                cardElsewhereEvents.length > 0;
                            const cardBlocked = standScoped
                                ? Boolean(cardAtStandEvent) ||
                                  (unavailable && !cardCheckedToday)
                                : unavailable;
                            const cardState = standScoped
                                ? cardAtStandEvent
                                    ? mealTrackingActive && selectedMeal
                                        ? `Checked in for ${selectedMeal}`
                                        : 'Checked in here'
                                    : unavailable && !cardCheckedToday
                                      ? 'Accredited / unavailable'
                                      : cardElsewhereEvents.length > 0
                                        ? 'Checked in elsewhere'
                                        : selected
                                          ? 'Selected'
                                          : 'Tap to select'
                                : unavailable
                                  ? 'Accredited / unavailable'
                                  : selected
                                    ? 'Selected'
                                    : 'Tap to select';
                            return (
                                <TouchableOpacity
                                    key={card.token}
                                    activeOpacity={0.8}
                                    disabled={isBusy}
                                    onPress={() => selectCard(card)}
                                    style={[
                                        styles.cardPassRow,
                                        selected
                                            ? styles.cardPassActive
                                            : null,
                                    ]}
                                >
                                    {renderCardDetails(card)}
                                    <Text
                                        style={[
                                            styles.cardPassText,
                                            cardBlocked
                                                ? styles.cardPassBlocked
                                                : selected ||
                                                    cardElsewhereEvents.length >
                                                        0
                                                  ? styles.cardPassOk
                                                  : null,
                                        ]}
                                    >
                                        {cardState}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}
                    </View>
                ) : activeCard ? (
                    <View style={styles.activeCardBox}>
                        <Text style={styles.activeCardEyebrow}>
                            Scanned card
                        </Text>
                        {renderCardDetails(activeCard)}
                    </View>
                ) : null}

                <View style={styles.stateList}>
                    <View
                        style={[
                            styles.statePill,
                            showCheckedState ? styles.stateOn : styles.stateOff,
                        ]}
                    >
                        <Text
                            style={[
                                styles.stateText,
                                {
                                    color: showCheckedState
                                        ? '#15803D'
                                        : '#6B7280',
                                },
                            ]}
                        >
                            {standScoped
                                ? mealTrackingActive
                                    ? mealSelected
                                        ? checkedInAtStand
                                            ? `Checked in for ${mealSelected} at ${activeStand}`
                                            : `Not checked in for ${mealSelected} at ${activeStand} yet`
                                        : 'Select a meal to check in'
                                    : checkedInAtStand && atStandEvent
                                      ? alreadyAtStandMessage(
                                            atStandEvent,
                                            activeStand,
                                            isLifetime
                                        )
                                      : elsewhereEvents.length > 0
                                        ? `Checked in at ${describeEarlierStands(elsewhereEvents)}`
                                        : checkedInToday
                                          ? isLifetime
                                              ? 'Accredited today (stand not recorded)'
                                              : 'Checked in today (stand not recorded)'
                                          : isLifetime
                                            ? `Not accredited at ${activeStand} yet`
                                            : `Not checked in at ${activeStand} yet`
                                : checkedInToday && alreadyEvent
                                  ? alreadyAtMessage(alreadyEvent)
                                  : checkedInToday
                                    ? `${isLifetime ? 'Accredited' : 'Checked in'} ${describeTime(guest.accredited_today)}`
                                    : isLifetime
                                      ? 'Not accredited yet'
                                      : 'Not checked in today'}
                        </Text>
                    </View>
                    {supportsGifts && (
                        <View
                            style={[
                                styles.statePill,
                                giftCollected ? styles.stateOn : styles.stateOff,
                            ]}
                        >
                            <Text
                                style={[
                                    styles.stateText,
                                    { color: giftCollected ? '#15803D' : '#6B7280' },
                                ]}
                            >
                                {giftCollected
                                    ? `Gift collected ${describeTime(guest.gift_today)}`
                                    : 'No gift collected today'}
                            </Text>
                        </View>
                    )}
                </View>

                {renderMealSelector()}
                {renderContextSelector()}

                {!outcome &&
                  !standScoped &&
                  checkedInToday &&
                  alreadyEvent ? (
                    <View style={[styles.banner, styles.bannerWarning]}>
                        <Text style={styles.bannerTitle}>Already accredited</Text>
                        <Text style={styles.bannerText}>
                            {alreadyAtMessage(alreadyEvent)}
                        </Text>
                        <Text style={[styles.bannerText, { marginTop: 4 }]}>
                            {repeatSameDay
                                ? 'A repeat check-in on the same date is allowed if the organizer still permits it.'
                                : 'Do not check in again. Redirect the guest.'}
                        </Text>
                    </View>
                ) : null}

                {renderOutcome()}
                {errorMessage ? (
                    <View style={[styles.banner, styles.bannerError]}>
                        <Text style={styles.bannerTitle}>Could not complete action</Text>
                        <Text style={styles.bannerText}>{errorMessage}</Text>
                    </View>
                ) : null}

                <TouchableOpacity
                    style={[
                        styles.primaryBtn,
                        cannotCheckIn ? styles.btnDisabled : null,
                    ]}
                    disabled={cannotCheckIn}
                    onPress={() => void runAction('checkin')}
                >
                    {busy === 'checkin' ? (
                        <ActivityIndicator color="#FFF" />
                    ) : (
                        <Text style={styles.primaryBtnText}>
                            {needsContext
                                ? missingRequiredContext[0].key === standPointKey
                                    ? !stand
                                        ? 'Set terminal stand in Settings'
                                        : `Point “${stand}” not found on server`
                                    : `Select ${missingRequiredContext[0].label.toLowerCase()} first`
                                : needsMeal
                                  ? 'Select a meal'
                                  : checkedIn
                                    ? mealTrackingActive &&
                                      selectedMeal &&
                                      checkedInAtStand
                                        ? `Checked in for ${selectedMeal}`
                                        : standScoped && checkedInAtStand
                                          ? isLifetime
                                              ? 'Already accredited at this stand'
                                              : 'Already checked in at this stand'
                                          : isLifetime
                                            ? 'Already accredited'
                                            : 'Already checked in'
                                    : isLifetime
                                      ? 'Accredit Guest'
                                      : 'Check-In'}
                        </Text>
                    )}
                </TouchableOpacity>

                {supportsGifts && (
                    <TouchableOpacity
                        style={[
                            styles.secondaryBtn,
                            giftCollected || isBusy ? styles.secondaryBtnDisabled : null,
                        ]}
                        disabled={giftCollected || isBusy}
                        onPress={() => void runAction('gift')}
                    >
                        {busy === 'gift' ? (
                            <ActivityIndicator color="#00A98B" />
                        ) : (
                            <Text
                                style={[
                                    styles.secondaryBtnText,
                                    giftCollected ? styles.secondaryBtnTextDisabled : null,
                                ]}
                            >
                                {giftCollected ? 'Gift already collected' : 'Collect Gift'}
                            </Text>
                        )}
                    </TouchableOpacity>
                )}

                <View style={styles.inlineActions}>
                    {isOnline && supportsGifts && (
                        <TouchableOpacity
                            onPress={() => void refreshStatus()}
                            disabled={isBusy}
                            style={styles.linkBtn}
                        >
                            <Text style={styles.linkText}>
                                {busy === 'refresh'
                                    ? 'Refreshing status…'
                                    : 'Refresh status'}
                            </Text>
                        </TouchableOpacity>
                    )}
                    <TouchableOpacity
                        onPress={() => router.back()}
                        style={styles.linkBtn}
                    >
                        <Text style={styles.linkText}>Done</Text>
                    </TouchableOpacity>
                </View>
            </View>
        );
    };

    const renderStaff = (staff: StaffSummary) => {
        const isBusy = busy !== null;
        const needsName = !staff.name_provided;
        return (
            <View style={styles.card}>
                <Text style={styles.cardEyebrow}>Staff accreditation</Text>
                <Text style={styles.name}>{staff.name}</Text>

                <View style={styles.detailList}>
                    <DetailRow label="Email" value={staff.email || '—'} />
                    <DetailRow label="Unique code" value={staff.unique_code} mono />
                    <DetailRow
                        label="Real name provided"
                        value={staff.name_provided ? 'Yes' : 'No'}
                    />
                </View>

                <View style={styles.stateList}>
                    <View
                        style={[
                            styles.statePill,
                            staff.is_accredited ? styles.stateOn : styles.stateOff,
                        ]}
                    >
                        <Text
                            style={[
                                styles.stateText,
                                { color: staff.is_accredited ? '#15803D' : '#6B7280' },
                            ]}
                        >
                            {staff.is_accredited
                                ? `Used ${staff.accredited_at ?? ''}`
                                : 'Not used yet'}
                        </Text>
                    </View>
                </View>

                {renderOutcome()}
                {errorMessage ? (
                    <View style={[styles.banner, styles.bannerError]}>
                        <Text style={styles.bannerTitle}>Could not complete action</Text>
                        <Text style={styles.bannerText}>{errorMessage}</Text>
                    </View>
                ) : null}

                {!staff.is_accredited && needsName ? (
                    <View style={styles.nameField}>
                        <Text style={styles.nameLabel}>
                            Staff member&apos;s real name (optional)
                        </Text>
                        <TextInput
                            style={styles.nameInput}
                            value={staffName}
                            onChangeText={setStaffName}
                            placeholder="Replaces the placeholder name"
                            autoCapitalize="words"
                            maxLength={255}
                            editable={!isBusy}
                        />
                    </View>
                ) : null}

                <TouchableOpacity
                    style={[
                        styles.primaryBtn,
                        staff.is_accredited || isBusy ? styles.btnDisabled : null,
                    ]}
                    disabled={staff.is_accredited || isBusy}
                    onPress={() => void runAction('staff')}
                >
                    {busy === 'staff' ? (
                        <ActivityIndicator color="#FFF" />
                    ) : (
                        <Text style={styles.primaryBtnText}>
                            {staff.is_accredited ? 'Staff code already used' : 'Check-In Staff'}
                        </Text>
                    )}
                </TouchableOpacity>

                <View style={styles.inlineActions}>
                    <TouchableOpacity onPress={() => router.back()} style={styles.linkBtn}>
                        <Text style={styles.linkText}>Done</Text>
                    </TouchableOpacity>
                </View>
            </View>
        );
    };

    return (
        <View style={styles.container}>
            <StatusBar style="dark" />
            {renderHeader()}

            <ScrollView
                contentContainerStyle={[
                    styles.content,
                    { paddingBottom: insets.bottom + 32 },
                ]}
                keyboardShouldPersistTaps="handled"
            >
                <Text style={styles.scannedCode} numberOfLines={1}>
                    {isSearchQuery ? 'Search' : 'Scanned'}: {scannedCode || '—'}
                </Text>

                {resolution.kind === 'loading' && (
                    <View style={styles.centerBlock}>
                        <ActivityIndicator size="large" color="#111827" />
                        <Text style={styles.loadingText}>
                            Looking up {scannedCode}…
                        </Text>
                    </View>
                )}

                {resolution.kind === 'guest' && renderGuest(resolution.guest)}

                {resolution.kind === 'staff' && supportsStaff && renderStaff(resolution.staff)}

                {resolution.kind === 'ambiguous' && (
                    <View style={styles.card}>
                        <Text style={styles.cardEyebrow}>Multiple matches</Text>
                        <Text style={styles.name}>Choose the correct guest</Text>
                        <Text style={styles.helperText}>
                            Use the email, phone, or unique code to identify the right person.
                        </Text>
                        {resolution.matches.map((guest) => (
                            <TouchableOpacity
                                key={guest.id}
                                style={styles.matchRow}
                                onPress={() => selectGuest(guest)}
                            >
                                <View style={styles.matchInfo}>
                                    <Text style={styles.matchName}>
                                        {guest.names || guest.adult_names}
                                    </Text>
                                    <Text style={styles.matchMeta}>
                                        {[guest.email, guest.phone]
                                            .filter(Boolean)
                                            .join(' · ') || 'No email or phone'}
                                    </Text>
                                    <Text style={styles.matchCode}>
                                        {guest.unique_code || guest.ticket_number}
                                    </Text>
                                </View>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}

                {resolution.kind === 'not_found' && (
                    <View style={styles.card}>
                        <Text style={styles.cardEyebrow}>Not found</Text>
                        <Text style={styles.name}>No match for this code</Text>
                        <Text style={styles.helperText}>{resolution.message}</Text>
                        <TouchableOpacity
                            style={styles.primaryBtn}
                            onPress={() => void resolve()}
                        >
                            <Text style={styles.primaryBtnText}>Try again</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            onPress={() => router.back()}
                            style={[styles.linkBtn, styles.centerLink]}
                        >
                            <Text style={styles.linkText}>Back to search</Text>
                        </TouchableOpacity>
                    </View>
                )}

                {resolution.kind === 'error' && (
                    <View style={styles.card}>
                        <Text style={styles.cardEyebrow}>Lookup failed</Text>
                        <Text style={styles.name}>Could not verify this code</Text>
                        <Text style={styles.helperText}>{resolution.message}</Text>
                        <TouchableOpacity
                            style={styles.primaryBtn}
                            onPress={() => void resolve()}
                        >
                            <Text style={styles.primaryBtnText}>Try again</Text>
                        </TouchableOpacity>
                    </View>
                )}
            </ScrollView>
        </View>
    );
}

function DetailRow({
    label,
    value,
    mono,
}: {
    label: string;
    value: string;
    mono?: boolean;
}) {
    return (
        <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>{label}</Text>
            <Text
                style={[styles.detailValue, mono ? styles.detailMono : null]}
                selectable
            >
                {value}
            </Text>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#F3F4F6' },
    header: {
        paddingHorizontal: 16,
        paddingBottom: 12,
        backgroundColor: '#FFF',
        borderBottomWidth: 1,
        borderBottomColor: '#E5E7EB',
    },
    headerInner: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        width: '100%',
        maxWidth: 720,
        alignSelf: 'center',
    },
    backBtn: { paddingVertical: 8, paddingRight: 8 },
    backText: { fontSize: 16, color: '#111827', fontWeight: '600' },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 999,
    },
    statusDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
    statusText: { fontSize: 13, fontWeight: '600' },
    content: {
        padding: 16,
        width: '100%',
        maxWidth: 720,
        alignSelf: 'center',
    },
    scannedCode: {
        fontSize: 12,
        color: '#6B7280',
        marginBottom: 12,
        fontVariant: ['tabular-nums'],
    },
    centerBlock: { paddingVertical: 64, alignItems: 'center' },
    loadingText: { marginTop: 12, color: '#6B7280', fontSize: 14 },
    card: {
        backgroundColor: '#FFF',
        borderRadius: 16,
        borderWidth: 1,
        borderColor: '#E5E7EB',
        padding: 20,
    },
    cardEyebrow: {
        fontSize: 12,
        fontWeight: '700',
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: '#6B7280',
        marginBottom: 6,
    },
    name: { fontSize: 22, fontWeight: '700', color: '#111827', marginBottom: 14 },
    helperText: { fontSize: 14, lineHeight: 20, color: '#6B7280', marginBottom: 16 },
    detailList: {
        backgroundColor: '#F9FAFB',
        borderRadius: 12,
        padding: 14,
        marginBottom: 12,
    },
    detailRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        paddingVertical: 6,
        gap: 16,
    },
    detailLabel: { fontSize: 13, color: '#6B7280', flexShrink: 0 },
    detailValue: {
        fontSize: 14,
        color: '#111827',
        fontWeight: '600',
        flexShrink: 1,
        textAlign: 'right',
    },
    detailMono: { fontVariant: ['tabular-nums'] },
    stateList: { gap: 8, marginBottom: 16 },
    statePill: { borderRadius: 10, paddingVertical: 10, paddingHorizontal: 12 },
    stateOn: { backgroundColor: '#F0FDF4' },
    stateOff: { backgroundColor: '#F3F4F6' },
    stateText: { fontSize: 13, fontWeight: '600' },
    banner: { borderRadius: 12, padding: 14, marginBottom: 16 },
    bannerSuccess: { backgroundColor: '#F0FDF4', borderWidth: 1, borderColor: '#BBF7D0' },
    bannerWarning: { backgroundColor: '#FFFBEB', borderWidth: 1, borderColor: '#FDE68A' },
    bannerQueued: { backgroundColor: '#EFF6FF', borderWidth: 1, borderColor: '#BFDBFE' },
    bannerError: { backgroundColor: '#FEF2F2', borderWidth: 1, borderColor: '#FECACA' },
    bannerTitle: { fontSize: 13, fontWeight: '700', color: '#111827', marginBottom: 4 },
    bannerText: { fontSize: 13, lineHeight: 19, color: '#374151' },
    primaryBtn: {
        backgroundColor: '#111827',
        borderRadius: 12,
        paddingVertical: 15,
        alignItems: 'center',
        marginBottom: 10,
    },
    primaryBtnText: { color: '#FFF', fontSize: 16, fontWeight: '700' },
    btnDisabled: { backgroundColor: '#9CA3AF' },
    secondaryBtn: {
        borderWidth: 1.5,
        borderColor: '#00BC8A',
        borderRadius: 12,
        paddingVertical: 14,
        alignItems: 'center',
        marginBottom: 10,
    },
    secondaryBtnDisabled: { borderColor: '#D1D5DB', backgroundColor: '#F3F4F6' },
    secondaryBtnText: { color: '#00A98B', fontSize: 16, fontWeight: '700' },
    secondaryBtnTextDisabled: { color: '#9CA3AF' },
    inlineActions: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginTop: 4,
    },
    linkBtn: { paddingVertical: 8 },
    linkText: { color: '#2563EB', fontSize: 14, fontWeight: '600' },
    centerLink: { alignSelf: 'center' },
    nameField: { marginBottom: 16 },
    nameLabel: { fontSize: 13, fontWeight: '600', color: '#374151', marginBottom: 8 },
    nameInput: {
        borderWidth: 1,
        borderColor: '#D1D5DB',
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 12,
        fontSize: 15,
        color: '#111827',
        backgroundColor: '#FFF',
    },
    matchRow: {
        borderWidth: 1,
        borderColor: '#E5E7EB',
        borderRadius: 12,
        padding: 14,
        marginBottom: 10,
    },
    matchInfo: { gap: 4 },
    matchName: { fontSize: 16, fontWeight: '700', color: '#111827' },
    matchMeta: { fontSize: 13, color: '#6B7280' },
    matchCode: { fontSize: 13, color: '#374151', fontVariant: ['tabular-nums'] },
    guestName: { marginBottom: 12 },
    guestPhoto: {
        width: '100%',
        height: 300,
        borderRadius: 12,
        backgroundColor: '#F3F4F6',
        marginBottom: 16,
    },
    guestPhotoPlaceholder: {
        backgroundColor: '#E5E7EB',
        alignItems: 'center',
        justifyContent: 'center',
    },
    guestPhotoInitial: { fontSize: 96, fontWeight: '700', color: '#6B7280' },
    activeCardBox: {
        backgroundColor: '#EFF6FF',
        borderWidth: 1,
        borderColor: '#BFDBFE',
        borderRadius: 12,
        padding: 12,
        marginBottom: 12,
    },
    cardsBlock: { marginBottom: 12 },
    activeCardEyebrow: {
        fontSize: 11,
        fontWeight: '700',
        letterSpacing: 0.5,
        textTransform: 'uppercase',
        color: '#1D4ED8',
        marginBottom: 6,
    },
    cardPassRow: { marginBottom: 8 },
    cardPassList: {
        backgroundColor: '#F9FAFB',
        borderRadius: 10,
        padding: 10,
    },
    cardPassActive: { borderWidth: 1, borderColor: '#93C5FD', backgroundColor: '#EFF6FF' },
    cardPassHeader: { flexDirection: 'row', alignItems: 'center' },
    cardPassTitle: {
        fontSize: 14,
        fontWeight: '700',
        color: '#111827',
        flex: 1,
    },
    memberThumb: {
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: '#F3F4F6',
        marginRight: 10,
    },
    memberThumbPlaceholder: {
        backgroundColor: '#E5E7EB',
        alignItems: 'center',
        justifyContent: 'center',
    },
    memberThumbInitial: { fontSize: 16, fontWeight: '700', color: '#6B7280' },
    cardPassMeta: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
    cardPassText: { fontSize: 12, color: '#4B5563', fontWeight: '600' },
    cardPassBlocked: { color: '#B91C1C' },
    cardPassOk: { color: '#15803D' },
    cardPassToken: { fontSize: 12, color: '#374151', marginTop: 4, fontVariant: ['tabular-nums'] },
    contextCard: {
        backgroundColor: '#F9FAFB',
        borderWidth: 1,
        borderColor: '#E5E7EB',
        borderRadius: 12,
        padding: 12,
        marginBottom: 14,
    },
    contextBlock: { marginBottom: 8 },
    contextLabel: { fontSize: 13, fontWeight: '700', color: '#111827' },
    contextDescription: { fontSize: 12, color: '#6B7280', marginTop: 2 },
    contextLoadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
    contextError: { fontSize: 12, color: '#B91C1C', marginTop: 6 },
    standLock: {
        marginTop: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: '#BBF7D0',
        backgroundColor: '#F0FDF4',
        paddingVertical: 10,
        paddingHorizontal: 12,
    },
    standLockLabel: {
        fontSize: 11,
        fontWeight: '700',
        color: '#166534',
        textTransform: 'uppercase',
        letterSpacing: 0.4,
    },
    standLockValue: {
        fontSize: 16,
        fontWeight: '700',
        color: '#14532D',
        marginTop: 2,
    },
    contextOptionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
    contextOption: {
        borderWidth: 1,
        borderColor: '#D1D5DB',
        backgroundColor: '#FFF',
        borderRadius: 999,
        paddingVertical: 8,
        paddingHorizontal: 14,
    },
    contextOptionActive: { backgroundColor: '#111827', borderColor: '#111827' },
    contextOptionText: { fontSize: 13, fontWeight: '600', color: '#374151' },
    contextOptionTextActive: { color: '#FFF' },
    printSlip: {
        marginTop: 12,
        paddingTop: 10,
        borderTopWidth: 1,
        borderTopColor: '#E5E7EB',
        gap: 4,
    },
    printTitle: { fontSize: 12, fontWeight: '700', color: '#374151', marginBottom: 4 },
    printRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
    printLabel: { fontSize: 12, color: '#6B7280' },
    printValue: { fontSize: 12, fontWeight: '600', color: '#111827', flexShrink: 1, textAlign: 'right' },
    reprintBtn: {
        marginTop: 12,
        borderWidth: 1.5,
        borderColor: '#111827',
        borderRadius: 10,
        paddingVertical: 12,
        alignItems: 'center',
        backgroundColor: '#FFF',
    },
    reprintBtnDisabled: { borderColor: '#D1D5DB', backgroundColor: '#F3F4F6' },
    reprintBtnText: { color: '#111827', fontSize: 15, fontWeight: '700' },
    reprintBtnTextDisabled: { color: '#9CA3AF' },
});
