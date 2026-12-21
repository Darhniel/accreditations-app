/**
 * Shared app API configuration.
 *
 * Kept separate from `api.ts` so the organizer recipe resolver can read the
 * base URL without importing the authenticated request helper (which would
 * create a cycle through the profile switcher).
 */

const configuredApiUrl = process.env.EXPO_PUBLIC_API_URL?.trim();
const DEV_API_FALLBACK = 'http://192.168.100.6:8000/api';
// `__DEV__` is injected by React Native/Expo; guard it so pure Node test
// runners can import this module without a global shim.
const isDev = typeof __DEV__ !== 'undefined' && __DEV__;

export const API_BASE_URL = (
    configuredApiUrl || (isDev ? DEV_API_FALLBACK : '')
).replace(/\/+$/, '');

export const assertApiConfigured = (): void => {
    if (!API_BASE_URL) {
        throw new Error(
            'The app API is not configured. Set EXPO_PUBLIC_API_URL for this build.'
        );
    }
};
