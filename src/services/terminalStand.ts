import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * The stand is the organizer's accreditation point. The stand list comes from
 * the server accreditation point options and is cached on the device so
 * offline scans still carry the right point ID.
 */
export type TerminalStand = string;

const STORAGE_KEY = 'terminal_stand';
const STANDS_STORAGE_KEY = 'terminal_stands';

export function normalizeStandLabel(value: string): string {
    return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Trims a stand label and collapses inner spaces, keeping its case. */
function cleanStandLabel(value: string): string {
    return value.trim().replace(/\s+/g, ' ');
}

/** Returns the label in the list that matches the value, or null. */
export function matchStandLabel(
    value: unknown,
    stands: readonly string[]
): string | null {
    if (typeof value !== 'string') return null;
    const needle = normalizeStandLabel(value);
    if (!needle) return null;
    return (
        stands.find((stand) => normalizeStandLabel(stand) === needle) ?? null
    );
}

/** Builds a clean stand list without empty or repeated labels. */
export function cleanStandList(
    labels: readonly string[]
): TerminalStand[] {
    const seen = new Set<string>();
    const stands: TerminalStand[] = [];
    for (const raw of labels) {
        if (typeof raw !== 'string') continue;
        const label = cleanStandLabel(raw);
        const key = normalizeStandLabel(label);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        stands.push(label);
    }
    return stands;
}

/** Builds the stand list from server accreditation point options. */
export function standsFromPointOptions(
    options: readonly { label: string }[]
): string[] {
    return cleanStandList(
        options
            .filter(
                (option): option is { label: string } =>
                    typeof option?.label === 'string'
            )
            .map((option) => option.label)
    );
}

/** Finds the organizer context key that holds the accreditation point. */
export function findStandPointKey(
    contextOptions:
        | Record<string, { label?: string } | undefined>
        | null
        | undefined
): string | null {
    const entries = Object.entries(contextOptions ?? {});
    return (
        entries.find(
            ([key, option]) =>
                key === 'accreditation_point_id' ||
                (option?.label ?? '').toLowerCase().includes('point')
        )?.[0] ?? null
    );
}

let currentStand: TerminalStand | null = null;
let currentStands: TerminalStand[] = [];
let loadPromise: Promise<TerminalStand | null> | null = null;
let standsLoadPromise: Promise<TerminalStand[]> | null = null;
const listeners = new Set<() => void>();

const notify = () => {
    listeners.forEach((listener) => {
        try {
            listener();
        } catch (error) {
            console.warn('Terminal stand listener failed:', error);
        }
    });
};

export function getTerminalStand(): TerminalStand | null {
    return currentStand;
}

export function getTerminalStands(): TerminalStand[] {
    return currentStands;
}

export function subscribeTerminalStand(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function normalizeTerminalStand(
    value: unknown,
    stands: readonly string[] = currentStands
): TerminalStand | null {
    if (typeof value !== 'string') return null;
    const label = cleanStandLabel(value);
    if (!label) return null;
    if (stands.length > 0) return matchStandLabel(label, stands);
    return label;
}

const parseStoredStands = (raw: string | null): TerminalStand[] => {
    if (!raw) return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return cleanStandList(
            parsed.filter((item): item is string => typeof item === 'string')
        );
    } catch {
        return [];
    }
};

export function loadTerminalStands(): Promise<TerminalStand[]> {
    if (!standsLoadPromise) {
        standsLoadPromise = AsyncStorage.getItem(STANDS_STORAGE_KEY)
            .then((raw) => {
                const stored = parseStoredStands(raw);
                if (stored.length > 0) currentStands = stored;
                notify();
                return currentStands;
            })
            .catch((error) => {
                console.warn('Could not read terminal stands:', error);
                return currentStands;
            });
    }
    return standsLoadPromise;
}

export async function saveTerminalStands(
    stands: readonly string[]
): Promise<TerminalStand[]> {
    const next = cleanStandList(stands);
    if (next.length === 0) return currentStands;
    currentStands = next;
    standsLoadPromise = Promise.resolve(next);
    await AsyncStorage.setItem(STANDS_STORAGE_KEY, JSON.stringify(next));

    // Drop a saved stand that the server no longer has.
    if (currentStand && !matchStandLabel(currentStand, next)) {
        currentStand = null;
        loadPromise = Promise.resolve(null);
        await AsyncStorage.removeItem(STORAGE_KEY);
    }
    notify();
    return next;
}

export function loadTerminalStand(): Promise<TerminalStand | null> {
    if (!loadPromise) {
        loadPromise = AsyncStorage.getItem(STORAGE_KEY)
            .then((raw) => {
                currentStand = normalizeTerminalStand(raw);
                notify();
                return currentStand;
            })
            .catch((error) => {
                console.warn('Could not read terminal stand:', error);
                return currentStand;
            });
    }
    return loadPromise;
}

export async function saveTerminalStand(stand: TerminalStand): Promise<void> {
    const next = matchStandLabel(stand, currentStands);
    if (!next) throw new Error('Unsupported terminal stand.');
    await AsyncStorage.setItem(STORAGE_KEY, next);
    currentStand = next;
    loadPromise = Promise.resolve(next);
    notify();
}

/** Finds the server accreditation point whose label matches the stand. */
export function findStandPointOption<
    T extends { label: string; value: unknown },
>(stand: TerminalStand | string | null | undefined, options: T[]): T | null {
    const needle = stand ? normalizeStandLabel(stand) : '';
    if (!needle) return null;
    return (
        options.find(
            (option) => normalizeStandLabel(option.label) === needle
        ) ?? null
    );
}
