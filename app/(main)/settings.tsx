import React, { useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    KeyboardAvoidingView,
    Modal,
    Platform,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import Constants from 'expo-constants';

import { useAuth } from '@/context/AuthContext';
import {
    ACCOUNT_DELETION_URL,
    PRIVACY_POLICY_URL,
    SUPPORT_EMAIL,
    buildAccountDeletionMailto,
    canDeleteAccountInApp,
    deleteAccount,
} from '@/services/account';

function errorMessage(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return 'Something went wrong. Please try again.';
}

function SettingsRow({
    icon,
    label,
    detail,
    onPress,
    destructive = false,
    disabled = false,
    busy = false,
}: {
    icon: React.ComponentProps<typeof Ionicons>['name'];
    label: string;
    detail?: string;
    onPress: () => void;
    destructive?: boolean;
    disabled?: boolean;
    busy?: boolean;
}) {
    return (
        <TouchableOpacity
            style={[styles.row, disabled && styles.rowDisabled]}
            onPress={onPress}
            disabled={disabled || busy}
            accessibilityRole="button"
            accessibilityLabel={label}
        >
            <View style={[styles.rowIcon, destructive && styles.rowIconDestructive]}>
                <Ionicons
                    name={icon}
                    size={20}
                    color={destructive ? '#B91C1C' : '#166534'}
                />
            </View>
            <View style={styles.rowText}>
                <Text style={[styles.rowLabel, destructive && styles.rowLabelDestructive]}>
                    {label}
                </Text>
                {detail ? <Text style={styles.rowDetail}>{detail}</Text> : null}
            </View>
            {busy ? (
                <ActivityIndicator color={destructive ? '#B91C1C' : '#6B7280'} />
            ) : (
                <Ionicons name="chevron-forward" size={18} color="#9CA3AF" />
            )}
        </TouchableOpacity>
    );
}

export default function SettingsScreen() {
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const { signOut, user } = useAuth();
    const [deleting, setDeleting] = useState(false);
    const [passwordModalVisible, setPasswordModalVisible] = useState(false);
    const [password, setPassword] = useState('');
    const [passwordError, setPasswordError] = useState('');

    const appVersion = Constants.expoConfig?.version ?? '1.0.0';

    const openPrivacyPolicy = async () => {
        if (!PRIVACY_POLICY_URL) {
            Alert.alert(
                'Privacy policy',
                'The privacy policy link has not been configured for this build.'
            );
            return;
        }
        try {
            await WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL);
        } catch {
            Alert.alert('Could not open link', 'Please try again later.');
        }
    };

    const contactSupport = async () => {
        if (!SUPPORT_EMAIL) {
            Alert.alert(
                'Support',
                'The support contact has not been configured for this build.'
            );
            return;
        }
        try {
            await Linking.openURL(`mailto:${SUPPORT_EMAIL}`);
        } catch {
            Alert.alert(
                'Could not open email',
                `Please contact us at ${SUPPORT_EMAIL}.`
            );
        }
    };

    const closePasswordModal = () => {
        if (deleting) return;
        setPasswordModalVisible(false);
        setPassword('');
        setPasswordError('');
    };

    const performDeletion = async () => {
        if (!password) {
            setPasswordError('Enter your password to continue.');
            return;
        }

        setDeleting(true);
        setPasswordError('');
        try {
            await deleteAccount(password);
            setPassword('');
            setPasswordModalVisible(false);
            await signOut();
            router.replace('/(auth)/login');
            Alert.alert(
                'Account deleted',
                'Your account and the data cached on this device have been removed.'
            );
        } catch (error) {
            setPasswordError(errorMessage(error));
        } finally {
            setDeleting(false);
        }
    };

    const requestDeletion = () => {
        // The password modal is the confirmation step for in-app deletion.
        if (canDeleteAccountInApp) {
            setPassword('');
            setPasswordError('');
            setPasswordModalVisible(true);
            return;
        }

        Alert.alert(
            'Delete account?',
            'This permanently deletes your account and removes the guest roster cached on this device. This cannot be undone.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Delete account',
                    style: 'destructive',
                    onPress: () => {
                        const fallback =
                            ACCOUNT_DELETION_URL ||
                            buildAccountDeletionMailto(user?.email);
                        if (fallback) {
                            void Linking.openURL(fallback).catch(() => {
                                Alert.alert(
                                    'Could not open link',
                                    'Please try again later.'
                                );
                            });
                            return;
                        }

                        Alert.alert(
                            'Delete account',
                            'Please contact your event administrator to have this account removed.'
                        );
                    },
                },
            ]
        );
    };

    const handleSignOut = () => {
        Alert.alert('Sign out?', 'You will need to sign in again to continue.', [
            { text: 'Cancel', style: 'cancel' },
            {
                text: 'Sign out',
                style: 'destructive',
                onPress: () => {
                    void signOut();
                },
            },
        ]);
    };

    return (
        <View style={styles.container}>
            <StatusBar style="dark" />

            <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
                <View style={styles.headerInner}>
                    <TouchableOpacity
                        onPress={() => router.back()}
                        style={styles.headerBack}
                        accessibilityRole="button"
                        accessibilityLabel="Go back"
                    >
                        <Ionicons name="chevron-back" size={24} color="#111827" />
                    </TouchableOpacity>
                    <Text style={styles.headerTitle}>Settings</Text>
                </View>
            </View>

            <ScrollView
                contentContainerStyle={[
                    styles.content,
                    { paddingBottom: insets.bottom + 32 },
                ]}
            >
                <Text style={styles.sectionTitle}>About</Text>
                <View style={styles.card}>
                    <SettingsRow
                        icon="shield-checkmark-outline"
                        label="Privacy policy"
                        detail={
                            PRIVACY_POLICY_URL
                                ? 'How your data is handled'
                                : 'Not configured for this build'
                        }
                        onPress={() => void openPrivacyPolicy()}
                        disabled={!PRIVACY_POLICY_URL}
                    />
                    <View style={styles.divider} />
                    <SettingsRow
                        icon="mail-outline"
                        label="Contact support"
                        detail={SUPPORT_EMAIL || 'Not configured for this build'}
                        onPress={() => void contactSupport()}
                        disabled={!SUPPORT_EMAIL}
                    />
                </View>

                <Text style={styles.sectionTitle}>Account</Text>
                <View style={styles.card}>
                    <SettingsRow
                        icon="trash-outline"
                        label="Delete account"
                        detail="Permanently remove your account and cached data"
                        onPress={requestDeletion}
                        destructive
                        busy={deleting}
                    />
                </View>

                <TouchableOpacity
                    style={styles.signOutButton}
                    onPress={handleSignOut}
                    accessibilityRole="button"
                    accessibilityLabel="Sign out"
                >
                    <Ionicons name="log-out-outline" size={20} color="#B91C1C" />
                    <Text style={styles.signOutText}>Sign out</Text>
                </TouchableOpacity>

                <Text style={styles.version}>Accredit Interactive v{appVersion}</Text>
            </ScrollView>

            <Modal
                visible={passwordModalVisible}
                transparent
                animationType="fade"
                onRequestClose={closePasswordModal}
            >
                <KeyboardAvoidingView
                    style={styles.modalBackdrop}
                    behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                >
                    <View style={styles.modalCard}>
                        <Text style={styles.modalTitle}>Confirm account deletion</Text>
                        <Text style={styles.modalBody}>
                            Enter your password to permanently delete your account
                            and remove the guest roster cached on this device.
                            This cannot be undone.
                        </Text>
                        <TextInput
                            style={styles.modalInput}
                            value={password}
                            onChangeText={(value) => {
                                setPassword(value);
                                if (passwordError) setPasswordError('');
                            }}
                            placeholder="Current password"
                            placeholderTextColor="#9CA3AF"
                            secureTextEntry
                            autoCapitalize="none"
                            autoCorrect={false}
                            autoFocus
                            editable={!deleting}
                            returnKeyType="done"
                            onSubmitEditing={() => void performDeletion()}
                        />
                        {passwordError ? (
                            <Text style={styles.modalError}>{passwordError}</Text>
                        ) : null}
                        <View style={styles.modalActions}>
                            <TouchableOpacity
                                style={[styles.modalButton, styles.modalCancel]}
                                onPress={closePasswordModal}
                                disabled={deleting}
                                accessibilityRole="button"
                                accessibilityLabel="Cancel account deletion"
                            >
                                <Text style={styles.modalCancelText}>Cancel</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[
                                    styles.modalButton,
                                    styles.modalDelete,
                                    deleting && styles.modalButtonDisabled,
                                ]}
                                onPress={() => void performDeletion()}
                                disabled={deleting}
                                accessibilityRole="button"
                                accessibilityLabel="Delete account"
                            >
                                {deleting ? (
                                    <ActivityIndicator color="#FFF" />
                                ) : (
                                    <Text style={styles.modalDeleteText}>
                                        Delete account
                                    </Text>
                                )}
                            </TouchableOpacity>
                        </View>
                    </View>
                </KeyboardAvoidingView>
            </Modal>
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
        alignItems: 'center',
        width: '100%',
        maxWidth: 720,
        alignSelf: 'center',
    },
    headerBack: { padding: 4, marginRight: 8 },
    headerTitle: { fontSize: 20, fontWeight: '700', color: '#111827' },
    content: { padding: 16, width: '100%', maxWidth: 720, alignSelf: 'center' },
    sectionTitle: {
        fontSize: 13,
        fontWeight: '700',
        color: '#6B7280',
        textTransform: 'uppercase',
        letterSpacing: 0.6,
        marginBottom: 8,
        marginTop: 8,
    },
    card: {
        backgroundColor: '#FFF',
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#E5E7EB',
        overflow: 'hidden',
        marginBottom: 20,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        padding: 14,
        gap: 12,
    },
    rowDisabled: { opacity: 0.55 },
    rowIcon: {
        width: 38,
        height: 38,
        borderRadius: 19,
        backgroundColor: '#DCFCE7',
        alignItems: 'center',
        justifyContent: 'center',
    },
    rowIconDestructive: { backgroundColor: '#FEE2E2' },
    rowText: { flex: 1 },
    rowLabel: { fontSize: 16, fontWeight: '600', color: '#111827' },
    rowLabelDestructive: { color: '#B91C1C' },
    rowDetail: { fontSize: 13, color: '#6B7280', marginTop: 2 },
    divider: { height: 1, backgroundColor: '#F3F4F6', marginLeft: 64 },
    signOutButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        backgroundColor: '#FFF',
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#FECACA',
        paddingVertical: 14,
    },
    signOutText: { fontSize: 16, fontWeight: '600', color: '#B91C1C' },
    version: {
        textAlign: 'center',
        fontSize: 12,
        color: '#9CA3AF',
        marginTop: 24,
    },
    modalBackdrop: {
        flex: 1,
        justifyContent: 'center',
        padding: 24,
        backgroundColor: 'rgba(17, 24, 39, 0.45)',
    },
    modalCard: {
        width: '100%',
        maxWidth: 420,
        alignSelf: 'center',
        backgroundColor: '#FFF',
        borderRadius: 16,
        padding: 20,
    },
    modalTitle: { fontSize: 18, fontWeight: '700', color: '#111827' },
    modalBody: {
        fontSize: 14,
        color: '#6B7280',
        lineHeight: 20,
        marginTop: 8,
    },
    modalInput: {
        borderWidth: 1,
        borderColor: '#E5E7EB',
        borderRadius: 10,
        padding: 14,
        fontSize: 16,
        color: '#111827',
        marginTop: 16,
    },
    modalError: { color: '#B91C1C', fontSize: 13, marginTop: 8 },
    modalActions: { flexDirection: 'row', gap: 10, marginTop: 18 },
    modalButton: {
        flex: 1,
        borderRadius: 10,
        paddingVertical: 13,
        alignItems: 'center',
        justifyContent: 'center',
    },
    modalButtonDisabled: { opacity: 0.6 },
    modalCancel: { backgroundColor: '#F3F4F6' },
    modalCancelText: { color: '#374151', fontWeight: '600', fontSize: 15 },
    modalDelete: { backgroundColor: '#B91C1C' },
    modalDeleteText: { color: '#FFF', fontWeight: '600', fontSize: 15 },
});
