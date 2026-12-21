import React, { useEffect, useState } from 'react';
import {
    View,
    Text,
    StyleSheet,
    Pressable,
    Animated,
    Easing,
    ActivityIndicator,
    Alert,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { GuestSummary } from '@/types';
import {
    collectOrganizerGift,
    OrganizerApiError,
} from '@/services/organizerApi';
import { cacheGuest } from '@/services/database';
import { getActiveOrganizerProfile } from '@/services/organizerProfiles';

export default function ResultScreen() {
    const { success, message, guest } = useLocalSearchParams<{
        success: string;
        message: string;
        guest: string;
    }>();
    const router = useRouter();

    const isSuccess = success === 'true';
    const isAlready = success === 'already';
    const isAccepted = isSuccess || isAlready;
    const isQueued = success === 'queued';
    const supportsGifts = getActiveOrganizerProfile().supportsGifts;
    const guestData: GuestSummary | null =
        guest && guest !== 'null' ? JSON.parse(guest) : null;
    const [giftCollected, setGiftCollected] = useState(
        guestData?.has_received_gift_today ?? false
    );
    const [collectingGift, setCollectingGift] = useState(false);

    const [scaleAnim] = useState(() => new Animated.Value(0.9));
    const [opacityAnim] = useState(() => new Animated.Value(0));

    useEffect(() => {
        Animated.parallel([
            Animated.timing(opacityAnim, {
                toValue: 1,
                duration: 200,
                easing: Easing.out(Easing.ease),
                useNativeDriver: true,
            }),
            Animated.timing(scaleAnim, {
                toValue: 1,
                duration: 200,
                easing: Easing.bezier(0.16, 1, 0.3, 1),
                useNativeDriver: true,
            }),
        ]).start();
    }, [opacityAnim, scaleAnim]);

    const handleDone = () => {
        router.back();
    };

    const handleCollectGift = async () => {
        const code = guestData?.unique_code || guestData?.ticket_number;
        if (!code || collectingGift || giftCollected) return;

        setCollectingGift(true);
        try {
            const result = await collectOrganizerGift({
                unique_code: code,
                guest_id: guestData?.id,
            });
            await cacheGuest(result.rawGuest).catch(() => undefined);
            setGiftCollected(true);
        } catch (error) {
            if (error instanceof OrganizerApiError && error.status === 409) {
                setGiftCollected(true);
                Alert.alert('Gift already collected', error.message);
            } else {
                Alert.alert(
                    'Could not collect gift',
                    error instanceof Error ? error.message : 'Please try again.'
                );
            }
        } finally {
            setCollectingGift(false);
        }
    };

    const getCardStyle = () => {
        if (isQueued) return styles.cardQueued;
        return isAccepted ? styles.cardSuccess : styles.cardError;
    };

    const getIconColor = () => {
        if (isQueued) return '#F59E0B';
        return isAccepted ? '#22C55E' : '#EF4444';
    };

    const getIconBg = () => {
        if (isQueued) return '#FEF3C7';
        return isAccepted ? '#DCFCE7' : '#FEE2E2';
    };

    const getTitle = () => {
        if (isQueued) return 'Queued for Verification';
        if (isAlready) return 'Already Checked In';
        return isSuccess ? 'Access Granted' : 'Access Denied';
    };

    const getIcon = () => {
        if (isQueued) return '⏳';
        return isSuccess ? '✓' : '✕';
    };

    const uniqueCode =
        guestData?.unique_code || guestData?.ticket_number || '';

    return (
        <View style={styles.overlay}>
            <Pressable
                style={StyleSheet.absoluteFill}
                onPress={handleDone}
                accessibilityLabel="Close result"
            />
            <StatusBar style="light" />
            <Animated.View
                style={[
                    styles.card,
                    getCardStyle(),
                    { opacity: opacityAnim, transform: [{ scale: scaleAnim }] },
                ]}
            >
                <View style={[styles.iconWrap, { backgroundColor: getIconBg() }]}>
                    <Text style={[styles.icon, { color: getIconColor() }]}>
                        {getIcon()}
                    </Text>
                </View>

                <Text
                    style={[
                        styles.title,
                        { color: isAccepted ? '#22C55E' : '#EF4444' },
                    ]}
                >
                    {getTitle()}
                </Text>
                <Text style={styles.message}>{message}</Text>

                {(isAccepted || isQueued) && guestData && (
                    <View style={styles.details}>
                        <Text style={styles.guestName}>
                            {guestData.names ?? guestData.adult_names}
                        </Text>
                        {guestData.email ? (
                            <Text style={styles.detailLine}>{guestData.email}</Text>
                        ) : null}
                        {guestData.phone ? (
                            <Text style={styles.detailLine}>{guestData.phone}</Text>
                        ) : null}
                        {uniqueCode ? (
                            <Text style={styles.detailCode}>{uniqueCode}</Text>
                        ) : null}
                        {guestData.is_checked_in_today && (
                            <Text style={styles.detailLine}>
                                Checked in{' '}
                                {guestData.accredited_today?.time ?? 'today'}
                            </Text>
                        )}
                        {giftCollected && (
                            <Text style={styles.detailLine}>
                                Gift collected{' '}
                                {guestData.gift_today?.time ?? 'today'}
                            </Text>
                        )}
                        {guestData.category_name ? (
                            <View style={styles.badgeRow}>
                                <View
                                    style={[
                                        styles.badge,
                                        {
                                            backgroundColor:
                                                guestData.category_color || '#6B7280',
                                        },
                                    ]}
                                >
                                    <Text style={styles.badgeText}>
                                        {guestData.category_name}
                                    </Text>
                                </View>
                            </View>
                        ) : null}
                    </View>
                )}

                {isAccepted && uniqueCode && supportsGifts ? (
                    <Pressable
                        onPress={handleCollectGift}
                        disabled={collectingGift || giftCollected}
                        style={[
                            styles.giftBtn,
                            giftCollected && styles.giftBtnCollected,
                        ]}
                    >
                        {collectingGift ? (
                            <ActivityIndicator color="#00A98B" />
                        ) : (
                            <Text style={styles.giftText}>
                                {giftCollected
                                    ? 'Gift collected today'
                                    : 'Collect Gift'}
                            </Text>
                        )}
                    </Pressable>
                ) : null}

                <Pressable onPress={handleDone} style={styles.doneBtn}>
                    <Text style={styles.doneText}>Done</Text>
                </Pressable>
            </Animated.View>
        </View>
    );
}

const styles = StyleSheet.create({
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center', padding: 24 },
    card: { backgroundColor: '#FFF', width: '100%', maxWidth: 420, padding: 28, borderRadius: 20, alignItems: 'center', shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 24, shadowOffset: { width: 0, height: 8 }, elevation: 8 },
    cardSuccess: { borderTopWidth: 4, borderTopColor: '#22C55E' },
    cardError: { borderTopWidth: 4, borderTopColor: '#EF4444' },
    cardQueued: { borderTopWidth: 4, borderTopColor: '#F59E0B' },
    iconWrap: { width: 64, height: 64, borderRadius: 32, justifyContent: 'center', alignItems: 'center', marginBottom: 16 },
    icon: { fontSize: 32, fontWeight: '700' },
    title: { fontSize: 22, fontWeight: '700', marginBottom: 8 },
    message: { fontSize: 15, color: '#6B7280', textAlign: 'center', marginBottom: 24, lineHeight: 22 },
    details: { width: '100%', backgroundColor: '#F9FAFB', padding: 16, borderRadius: 12, marginBottom: 24, alignItems: 'flex-start' },
    guestName: { fontSize: 18, fontWeight: '700', color: '#111827', marginBottom: 8 },
    detailLine: { fontSize: 13, color: '#4B5563', marginBottom: 4 },
    detailCode: { fontSize: 13, color: '#111827', fontWeight: '600', marginBottom: 4, fontVariant: ['tabular-nums'] },
    badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 6 },
    badge: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
    badgeText: { color: '#FFF', fontSize: 13, fontWeight: '600' },
    giftBtn: {
        borderWidth: 1.5,
        borderColor: '#00BC8A',
        paddingVertical: 14,
        paddingHorizontal: 24,
        borderRadius: 999,
        width: '100%',
        alignItems: 'center',
        marginBottom: 10,
    },
    giftBtnCollected: { borderColor: '#D1D5DB', backgroundColor: '#F3F4F6' },
    giftText: { color: '#00A98B', fontSize: 15, fontWeight: '700' },
    doneBtn: { backgroundColor: '#111827', paddingVertical: 16, paddingHorizontal: 48, borderRadius: 999, width: '100%', alignItems: 'center' },
    doneText: { color: '#FFF', fontSize: 16, fontWeight: '600' },
});
