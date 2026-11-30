import { api } from './api';
import { clearLocalData } from './database';

/**
 * Store-compliance links and account-deletion configuration.
 *
 * These values are read from EXPO_PUBLIC_* variables so each build profile can
 * point at the right public pages without editing source. Set them in `.env`
 * for local builds and in `eas.json` (or the Expo dashboard) for EAS builds.
 */
export const PRIVACY_POLICY_URL =
    process.env.EXPO_PUBLIC_PRIVACY_POLICY_URL?.trim() || '';

export const SUPPORT_EMAIL =
    process.env.EXPO_PUBLIC_SUPPORT_EMAIL?.trim() || '';

/** API path (relative to EXPO_PUBLIC_API_URL) that deletes the signed-in account. */
export const ACCOUNT_DELETION_ENDPOINT =
    process.env.EXPO_PUBLIC_ACCOUNT_DELETION_ENDPOINT?.trim() || '';

/** Optional web form used when no API endpoint is configured. */
export const ACCOUNT_DELETION_URL =
    process.env.EXPO_PUBLIC_ACCOUNT_DELETION_URL?.trim() || '';

export const canDeleteAccountInApp = Boolean(ACCOUNT_DELETION_ENDPOINT);

/**
 * Deletes the signed-in account on the server, then removes the cached roster
 * and queued actions from this device. Callers are responsible for signing the
 * user out afterwards.
 */
export async function deleteAccount(password: string): Promise<void> {
    if (!ACCOUNT_DELETION_ENDPOINT) {
        throw new Error(
            'In-app account deletion is not configured for this build.'
        );
    }
    if (!password) {
        throw new Error('Enter your password to delete your account.');
    }

    // The backend requires the current password so a stolen token alone cannot
    // delete an account. `POST` is accepted as an alias by the same endpoint
    // if a proxy ever strips the DELETE body.
    await api(ACCOUNT_DELETION_ENDPOINT, {
        method: 'DELETE',
        body: JSON.stringify({ password }),
    });
    await clearLocalData();
}

export function buildAccountDeletionMailto(accountEmail?: string): string | null {
    if (!SUPPORT_EMAIL) return null;
    const subject = encodeURIComponent('Account deletion request');
    const body = encodeURIComponent(
        `Please delete my Accredit Interactive account and any personal data associated with it.\n\nAccount email: ${accountEmail ?? ''}`
    );
    return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}
