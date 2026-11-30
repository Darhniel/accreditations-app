import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
    HeadcountPrefs,
    HeadcountSession,
    HeadcountUser,
} from '@/types/headcount';

const TOKEN_KEY = 'headcount_token';
const USER_KEY = 'headcount_user';
const LOGIN_AT_KEY = 'headcount_login_at';
const PREFS_KEY = 'headcount_prefs';

/** The organiser documents a seven-day gate token. */
export const HEADCOUNT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * SecureStore is native-only. The app already uses it for the main session,
 * but keep the fallback so the headcount flow still works when previewing the
 * web build.
 */
const secureGet = async (key: string): Promise<string | null> => {
    if (Platform.OS === 'web') return AsyncStorage.getItem(key);
    try {
        return await SecureStore.getItemAsync(key);
    } catch {
        return AsyncStorage.getItem(key);
    }
};

const secureSet = async (key: string, value: string): Promise<void> => {
    if (Platform.OS === 'web') {
        await AsyncStorage.setItem(key, value);
        return;
    }
    try {
        await SecureStore.setItemAsync(key, value);
    } catch {
        await AsyncStorage.setItem(key, value);
    }
};

const secureDelete = async (key: string): Promise<void> => {
    if (Platform.OS === 'web') {
        await AsyncStorage.removeItem(key);
        return;
    }
    try {
        await SecureStore.deleteItemAsync(key);
    } catch {
        await AsyncStorage.removeItem(key);
    }
};

export async function loadHeadcountSession(): Promise<HeadcountSession | null> {
    const [token, rawUser, rawLoginAt] = await Promise.all([
        secureGet(TOKEN_KEY),
        secureGet(USER_KEY),
        secureGet(LOGIN_AT_KEY),
    ]);

    if (!token) return null;

    let user: HeadcountUser | null = null;
    if (rawUser) {
        try {
            user = JSON.parse(rawUser) as HeadcountUser;
        } catch {
            user = null;
        }
    }

    const parsedLoginAt = rawLoginAt ? Number(rawLoginAt) : NaN;
    return {
        token,
        user,
        loginAt: Number.isFinite(parsedLoginAt) ? parsedLoginAt : Date.now(),
    };
}

export async function saveHeadcountSession(
    token: string,
    user: HeadcountUser | null
): Promise<void> {
    await Promise.all([
        secureSet(TOKEN_KEY, token),
        user
            ? secureSet(USER_KEY, JSON.stringify(user))
            : secureDelete(USER_KEY),
        secureSet(LOGIN_AT_KEY, String(Date.now())),
    ]);
}

export async function clearHeadcountSession(): Promise<void> {
    await Promise.all([
        secureDelete(TOKEN_KEY),
        secureDelete(USER_KEY),
        secureDelete(LOGIN_AT_KEY),
    ]);
}

/** Whole days remaining before the documented seven-day expiry. */
export function daysUntilHeadcountExpiry(loginAt: number | null): number | null {
    if (!loginAt) return null;
    const remaining = loginAt + HEADCOUNT_TOKEN_TTL_MS - Date.now();
    return Math.max(0, Math.ceil(remaining / (24 * 60 * 60 * 1000)));
}

export async function loadHeadcountPrefs(): Promise<HeadcountPrefs> {
    try {
        const raw = await AsyncStorage.getItem(PREFS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as HeadcountPrefs;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

export async function saveHeadcountPrefs(
    patch: Partial<HeadcountPrefs>
): Promise<HeadcountPrefs> {
    const current = await loadHeadcountPrefs();
    const next: HeadcountPrefs = { ...current, ...patch };
    // `undefined` means "leave unset"; drop the key entirely.
    (Object.keys(next) as (keyof HeadcountPrefs)[]).forEach((key) => {
        if (next[key] === undefined) delete next[key];
    });
    await AsyncStorage.setItem(PREFS_KEY, JSON.stringify(next));
    return next;
}

export async function clearHeadcountPrefs(): Promise<void> {
    await AsyncStorage.removeItem(PREFS_KEY);
}
