import React, { useState, useEffect, useRef } from 'react';
import {
    View,
    Text,
    StyleSheet,
    TouchableOpacity,
    Pressable,
    useWindowDimensions,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { StatusBar } from 'expo-status-bar';
import { useLocalSearchParams, useRouter, useIsFocused } from 'expo-router';
import * as Haptics from 'expo-haptics';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export default function ScannerScreen() {
    const { eventId } = useLocalSearchParams<{ eventId: string }>();
    const router = useRouter();
    const isFocused = useIsFocused();
    const [permission, requestPermission] = useCameraPermissions();
    const [isProcessing, setIsProcessing] = useState(false);
    const processingRef = useRef(false);
    const [isOnline, setIsOnline] = useState(true);
    const { width, height } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    // Keep the scan frame usable on an iPhone SE, in landscape/multi-window,
    // and from growing huge on tablets.
    const frameSize = Math.max(180, Math.min(320, width * 0.68, height * 0.5));

    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            setIsOnline(
                Boolean(state.isConnected && state.isInternetReachable !== false)
            );
        });
        return () => unsubscribe();
    }, []);

    useEffect(() => {
        if (isFocused && processingRef.current) {
            processingRef.current = false;
            setIsProcessing(false);
        }
    }, [isFocused]);

    /**
     * Scanning now only resolves the code. The verification sheet shows the
     * full guest/staff details and lets the operator choose Check-In or
     * Collect Gift, matching the web accreditation flow.
     */
    const handleBarCodeScanned = ({ data }: { data: string }) => {
        if (processingRef.current) return;
        const scanned = data.trim();
        if (!scanned) return;

        processingRef.current = true;
        setIsProcessing(true);
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(
            (error) => console.warn('Scan haptic failed:', error)
        );

        router.push({
            pathname: '/(main)/verify',
            params: {
                code: scanned,
                eventId: eventId ?? '0',
            },
        });
    };

    if (!permission) {
        return (
            <View style={[styles.container, styles.permissionScreen]}>
                <StatusBar style="light" />
                <Text style={styles.permissionText}>Requesting camera permission...</Text>
            </View>
        );
    }
    if (!permission.granted) {
        return (
            <View style={[styles.container, styles.permissionScreen]}>
                <StatusBar style="light" />
                <Text style={styles.errorText}>Camera access required</Text>
                <Pressable onPress={requestPermission} style={styles.button}>
                    <Text style={styles.buttonText}>Grant Permission</Text>
                </Pressable>
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <StatusBar style="light" />
            <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                onBarcodeScanned={
                    !isFocused || isProcessing ? undefined : handleBarCodeScanned
                }
            />

            {/* Overlay */}

            <View style={styles.overlay} pointerEvents="box-none">
                <View
                    style={[
                        styles.networkStatus,
                        { top: insets.top + 12 },
                        isOnline ? styles.networkStatusOnline : styles.networkStatusOffline,
                    ]}
                >
                    <View
                        style={[
                            styles.networkDot,
                            isOnline ? styles.networkDotOnline : styles.networkDotOffline,
                        ]}
                    />
                    <Text style={styles.networkText}>
                        {isOnline
                            ? 'Online — scan guest or staff QR'
                            : 'Offline — QR codes are checked against the cached roster'}
                    </Text>
                </View>
                {/* Crosshair */}
                <View style={[styles.crosshairBox, { width: frameSize, height: frameSize }]}>
                    <View style={[styles.corner, styles.cornerTL]} />
                    <View style={[styles.corner, styles.cornerTR]} />
                    <View style={[styles.corner, styles.cornerBL]} />
                    <View style={[styles.corner, styles.cornerBR]} />
                </View>

                {isProcessing && (
                    <Text style={styles.processingText}>Opening verification…</Text>
                )}

                {/* Cancel Button */}
                <TouchableOpacity style={styles.cancelBtn} onPress={() => router.back()}>
                    <Text style={styles.cancelText}>Cancel</Text>
                </TouchableOpacity>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#000' },
    permissionScreen: { justifyContent: 'center', alignItems: 'center', padding: 24 },
    permissionText: { color: '#FFF', fontSize: 16, textAlign: 'center' },
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.2)', justifyContent: 'center', alignItems: 'center' },
    networkStatus: { position: 'absolute', right: 20, maxWidth: '90%', flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999 },
    networkStatusOnline: { backgroundColor: 'rgba(22, 101, 52, 0.9)' },
    networkStatusOffline: { backgroundColor: 'rgba(146, 64, 14, 0.95)' },
    networkDot: { width: 8, height: 8, borderRadius: 4, marginRight: 7 },
    networkDotOnline: { backgroundColor: '#4ADE80' },
    networkDotOffline: { backgroundColor: '#FBBF24' },
    networkText: { color: '#FFF', fontSize: 12, fontWeight: '600' },
    crosshairBox: { width: 260, height: 260, position: 'relative' },
    corner: { position: 'absolute', width: 30, height: 30, borderColor: '#22C55E' },
    cornerTL: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 8 },
    cornerTR: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 8 },
    cornerBL: { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 8 },
    cornerBR: { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 8 },
    processingText: { color: '#FFF', fontSize: 14, fontWeight: '600', marginTop: 20 },
    cancelBtn: { marginTop: 48, backgroundColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 24, paddingVertical: 12, borderRadius: 999 },
    cancelText: { color: '#FFF', fontWeight: '600', fontSize: 15 },
    errorText: { color: '#EF4444', fontSize: 16, textAlign: 'center', marginBottom: 16 },
    button: { backgroundColor: '#111827', paddingHorizontal: 24, paddingVertical: 14, borderRadius: 12, alignSelf: 'center' },
    buttonText: { color: '#FFF', fontWeight: '600', fontSize: 15 },
});
