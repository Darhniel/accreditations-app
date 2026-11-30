import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import type { GuestSummary, StaffSummary } from '@/types';
import {
    lookupOrganizerGuestByCode,
    lookupOrganizerGuests,
    lookupOrganizerStaff,
    OrganizerApiError,
} from '@/services/organizerApi';
import {
    cacheGuest,
    cacheStaff,
    findLocalGuestByTicket,
    findLocalStaffByCode,
    searchLocalGuests,
} from '@/services/database';
import {
    ActionResult,
    performGiftCollection,
    performGuestCheckIn,
    performStaffCheckIn,
    refreshGuestStatus,
} from '@/services/actions';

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

export default function VerifyScreen() {
    const { code, eventId: eventIdParam, kind, field } = useLocalSearchParams<{
        code?: string;
        eventId?: string;
        kind?: string;
        field?: string;
    }>();
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const parsedEventId = Number.parseInt(eventIdParam ?? '', 10);
    const eventId = Number.isFinite(parsedEventId) ? parsedEventId : 0;
    const scannedCode = (code ?? '').trim();
    const isSearchQuery = field === 'q';

    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const [isOnline, setIsOnline] = useState(true);
    const [resolution, setResolution] = useState<Resolution>({ kind: 'loading' });
    const [selectedGuest, setSelectedGuest] = useState<GuestSummary | null>(null);
    const [busy, setBusy] = useState<BusyAction>(null);
    const [outcome, setOutcome] = useState<ActionResult | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [staffName, setStaffName] = useState('');

    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            setIsOnline(
                Boolean(state.isConnected && state.isInternetReachable !== false)
            );
        });
        return () => unsubscribe();
    }, []);

    const resolve = useCallback(async () => {
        setResolution({ kind: 'loading' });
        setOutcome(null);
        setErrorMessage(null);
        setSelectedGuest(null);

        if (!scannedCode) {
            setResolution({ kind: 'not_found', message: 'No QR value was received.' });
            return;
        }

        const looksLikeStaff =
            kind === 'staff' || STAFF_CODE_PATTERN.test(scannedCode);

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
                        setResolution({ kind: 'guest', guest: matches[0] });
                    } else {
                        setResolution({ kind: 'ambiguous', matches });
                    }
                    return;
                }

                if (!looksLikeStaff) {
                    const staff = await lookupOrganizerStaff(scannedCode);
                    if (staff) {
                        await cacheStaff(staff);
                        if (mountedRef.current) setResolution({ kind: 'staff', staff });
                        return;
                    }
                }

                setResolution({
                    kind: 'not_found',
                    message: `No guest or staff member matches “${scannedCode}”.`,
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
                        setResolution({ kind: 'guest', guest });
                    }
                    return;
                }
            }

            if (!looksLikeStaff) {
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
                    message: `No guest or staff member matches “${scannedCode}”.`,
                });
            } else {
                setResolution({ kind: 'error', message: errorText(error) });
            }
        }
    }, [isOnline, isSearchQuery, kind, scannedCode]);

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
        setOutcome(null);

        try {
            let result: ActionResult;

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
                result =
                    action === 'checkin'
                        ? await performGuestCheckIn({
                            guestId: guest.id,
                            uniqueCode,
                            eventId,
                            online: isOnline,
                        })
                        : await performGiftCollection({
                            guestId: guest.id,
                            uniqueCode,
                            eventId,
                            online: isOnline,
                        });
            }

            if (!mountedRef.current) return;
            setOutcome(result);

            if (result.guest) {
                setSelectedGuest(result.guest);
                setResolution({ kind: 'guest', guest: result.guest });
            }
            if (result.staff) {
                setResolution({ kind: 'staff', staff: result.staff });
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
            setResolution({ kind: 'guest', guest: latest });
        } catch (error) {
            if (mountedRef.current) setErrorMessage(errorText(error));
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const selectGuest = (guest: GuestSummary) => {
        setSelectedGuest(guest);
        setResolution({ kind: 'guest', guest });
        setOutcome(null);
        setErrorMessage(null);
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

    const renderOutcome = () => {
        if (!outcome) return null;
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
            </View>
        );
    };

    const renderGuest = (guest: GuestSummary) => {
        const uniqueCode = guest.unique_code || guest.ticket_number;
        const checkedIn = guest.is_checked_in_today;
        const giftCollected = guest.has_received_gift_today ?? false;
        const isBusy = busy !== null;

        return (
            <View style={styles.card}>
                <Text style={styles.cardEyebrow}>Guest accreditation</Text>
                <Text style={styles.name}>{guest.names || guest.adult_names}</Text>

                <View style={styles.detailList}>
                    <DetailRow label="Email" value={guest.email || '—'} />
                    <DetailRow label="Phone" value={guest.phone || '—'} />
                    <DetailRow label="Unique code" value={uniqueCode} mono />
                    {guest.category_name ? (
                        <DetailRow label="Category" value={guest.category_name} />
                    ) : null}
                </View>

                <View style={styles.stateList}>
                    <View
                        style={[
                            styles.statePill,
                            checkedIn ? styles.stateOn : styles.stateOff,
                        ]}
                    >
                        <Text
                            style={[
                                styles.stateText,
                                { color: checkedIn ? '#15803D' : '#6B7280' },
                            ]}
                        >
                            {checkedIn
                                ? `Checked in ${describeTime(guest.accredited_today)}`
                                : 'Not checked in today'}
                        </Text>
                    </View>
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
                </View>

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
                        checkedIn || isBusy ? styles.btnDisabled : null,
                    ]}
                    disabled={checkedIn || isBusy}
                    onPress={() => void runAction('checkin')}
                >
                    {busy === 'checkin' ? (
                        <ActivityIndicator color="#FFF" />
                    ) : (
                        <Text style={styles.primaryBtnText}>
                            {checkedIn ? 'Already checked in' : 'Check-In'}
                        </Text>
                    )}
                </TouchableOpacity>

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

                <View style={styles.inlineActions}>
                    {isOnline && (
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

                {resolution.kind === 'staff' && renderStaff(resolution.staff)}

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
});
