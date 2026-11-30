import type {
    HeadcountDay,
    HeadcountEvent,
    HeadcountStats,
    HeadcountUndoResponse,
    HeadcountScanResponse,
    HeadcountUser,
} from '@/types/headcount';

/**
 * Headcount accreditation client for the organiser API documented in
 * `event-106-mobile-integration.md`.
 *
 * Deliberate constraints from that document:
 *  - every authenticated call sends `Authorization: Bearer <token>`;
 *  - only `Content-Type` and `Authorization` headers are allowed, so no
 *    custom headers (no idempotency key, no device id);
 *  - a `401` means the gate token is dead and the operator must sign in again.
 */
const configuredBaseUrl =
    process.env.EXPO_PUBLIC_HEADCOUNT_API_URL || 'https://accredit.vip/api/v1';

export const HEADCOUNT_API_BASE_URL = configuredBaseUrl.replace(/\/+$/, '');

/**
 * Legacy shared QR. Event 106 now issues unique codes (`.../h/obi?c=XXXXXXXX`);
 * this is only a fallback when no unique code has been scanned on this device.
 */
export const DEFAULT_WRISTBAND_TOKEN = 'https://accredit.vip/h/obi';

/** Event 106 is the only headcount event documented today. */
export const DEFAULT_HEADCOUNT_EVENT_ID = 106;

const DEFAULT_TIMEOUT_MS = 15_000;

export class HeadcountApiError extends Error {
    status: number;
    data: unknown;
    isNetwork: boolean;

    constructor(
        message: string,
        status: number,
        data: unknown,
        isNetwork = false
    ) {
        super(message);
        this.name = 'HeadcountApiError';
        this.status = status;
        this.data = data;
        this.isNetwork = isNetwork;
    }
}

interface RequestOptions {
    method?: 'GET' | 'POST';
    body?: Record<string, unknown>;
    token?: string | null;
    timeoutMs?: number;
}

function extractMessage(data: unknown, status: number): string {
    if (data && typeof data === 'object') {
        const payload = data as Record<string, unknown>;
        const candidates = [
            payload.message,
            payload.detail,
            payload.error,
            Array.isArray(payload.non_field_errors)
                ? payload.non_field_errors[0]
                : undefined,
        ];
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim()) {
                return candidate;
            }
        }
    }
    if (status === 401) return 'Your gate session has expired. Sign in again.';
    if (status === 403) return 'This gate account is not allowed to scan.';
    if (status === 404) return 'The headcount service could not find that resource.';
    return `The headcount service returned an error (${status}).`;
}

async function request<T>(
    path: string,
    options: RequestOptions = {}
): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(),
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    );

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
    };
    if (options.token) {
        headers.Authorization = `Bearer ${options.token}`;
    }

    let response: Response;
    try {
        response = await fetch(`${HEADCOUNT_API_BASE_URL}${path}`, {
            method: options.method ?? 'GET',
            headers,
            body:
                options.body === undefined
                    ? undefined
                    : JSON.stringify(options.body),
            signal: controller.signal,
        });
    } catch {
        if (controller.signal.aborted) {
            throw new HeadcountApiError(
                'The headcount service did not respond in time. Try again.',
                0,
                null,
                true
            );
        }
        throw new HeadcountApiError(
            'Could not reach the headcount service. Check your connection.',
            0,
            null,
            true
        );
    } finally {
        clearTimeout(timeout);
    }

    let data: unknown = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }

    if (!response.ok) {
        throw new HeadcountApiError(
            extractMessage(data, response.status),
            response.status,
            data
        );
    }

    return data as T;
}

function asObject(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/** Accepts `[...]` or `{ events: [...] }`, `{ days: [...] }`, etc. */
function asArray<T>(value: unknown, keys: string[]): T[] {
    if (Array.isArray(value)) return value as T[];
    const payload = asObject(value);
    if (payload) {
        for (const key of keys) {
            const candidate = payload[key];
            if (Array.isArray(candidate)) return candidate as T[];
        }
    }
    return [];
}

function normaliseEvent(value: unknown): HeadcountEvent | null {
    const event = asObject(value);
    if (!event) return null;
    const id = typeof event.id === 'number' ? event.id : Number(event.id);
    if (!Number.isFinite(id)) return null;
    return { ...(event as unknown as HeadcountEvent), id };
}

function normaliseDay(value: unknown): HeadcountDay | null {
    const day = asObject(value);
    if (!day) return null;
    const id = typeof day.id === 'number' ? day.id : Number(day.id);
    if (!Number.isFinite(id)) return null;
    return {
        ...(day as unknown as HeadcountDay),
        id,
        date: typeof day.date === 'string' ? day.date : '',
        label:
            typeof day.label === 'string'
                ? day.label
                : typeof day.name === 'string'
                  ? day.name
                  : `Night ${id}`,
    };
}

export async function loginHeadcount(
    email: string,
    password: string
): Promise<{ token: string; user: HeadcountUser | null }> {
    let data: Record<string, unknown>;
    try {
        data = await request<Record<string, unknown>>(
            '/scanner/accreditation-login',
            {
                method: 'POST',
                body: { email, password },
            }
        );
    } catch (error) {
        if (error instanceof HeadcountApiError && error.status === 401) {
            throw new HeadcountApiError(
                'Incorrect gate email or password.',
                401,
                error.data
            );
        }
        throw error;
    }

    const tokenCandidate = data.access_token ?? data.access ?? data.token;
    if (typeof tokenCandidate !== 'string' || !tokenCandidate) {
        throw new HeadcountApiError(
            'The headcount service did not return an access token.',
            0,
            data
        );
    }

    const user = asObject(data.user) as unknown as HeadcountUser | null;
    return { token: tokenCandidate, user };
}

export async function getHeadcountMe(
    token: string
): Promise<HeadcountUser | null> {
    const data = await request<unknown>('/auth/me', { token });
    const payload = asObject(data);
    if (!payload) return null;
    const nested = asObject(payload.user);
    return (nested ?? payload) as unknown as HeadcountUser;
}

export async function getScannerEvents(
    token: string
): Promise<HeadcountEvent[]> {
    const data = await request<unknown>('/scanner/events', { token });
    return asArray<unknown>(data, ['events', 'results', 'data', 'items'])
        .map(normaliseEvent)
        .filter((event): event is HeadcountEvent => event !== null);
}

export async function getScannerEventDays(
    token: string,
    eventId: number
): Promise<HeadcountDay[]> {
    const data = await request<unknown>(`/scanner/events/${eventId}/days`, {
        token,
    });
    return asArray<unknown>(data, [
        'days',
        'event_days',
        'results',
        'data',
        'items',
    ])
        .map(normaliseDay)
        .filter((day): day is HeadcountDay => day !== null);
}

/**
 * `qrToken` must be the exact decoded value, including the `?c=` query, so the
 * server can identify the wristband. A missing `c` falls back to the old
 * repeatable shared-wristband behaviour, which would break one-use codes.
 */
export async function recordHeadcountScan(input: {
    token: string;
    qrToken: string;
    location?: string;
    eventDayId?: number | null;
}): Promise<HeadcountScanResponse> {
    const body: Record<string, unknown> = {
        token: input.qrToken,
        location: input.location || 'Main gate',
    };
    if (typeof input.eventDayId === 'number') {
        body.event_day_id = input.eventDayId;
    }

    const data = await request<HeadcountScanResponse>('/headcount/scan', {
        method: 'POST',
        token: input.token,
        body,
    });

    return {
        ...data,
        status: typeof data.status === 'string' ? data.status : 'error',
        message:
            typeof data.message === 'string'
                ? data.message
                : 'The scan was not counted.',
    };
}

export async function getHeadcountStats(
    token: string,
    eventId: number,
    eventDayId?: number | null
): Promise<HeadcountStats> {
    const query =
        typeof eventDayId === 'number' ? `?event_day_id=${eventDayId}` : '';
    const data = await request<unknown>(
        `/scanner/events/${eventId}/headcount${query}`,
        { token }
    );

    const payload = asObject(data);
    if (!payload) return {};

    for (const key of ['stats', 'headcount']) {
        const nested = asObject(payload[key]);
        if (nested) return nested as unknown as HeadcountStats;
    }
    return payload as unknown as HeadcountStats;
}

/** Undo removes the night's latest scan and frees that wristband code. */
export async function undoHeadcountScan(input: {
    token: string;
    qrToken: string;
    eventDayId?: number | null;
}): Promise<HeadcountUndoResponse> {
    const body: Record<string, unknown> = { token: input.qrToken };
    if (typeof input.eventDayId === 'number') {
        body.event_day_id = input.eventDayId;
    }

    const data = await request<HeadcountUndoResponse>(
        '/scanner/headcount/undo',
        {
            method: 'POST',
            token: input.token,
            body,
        }
    );

    return {
        ...data,
        status: typeof data.status === 'string' ? data.status : 'unknown',
    };
}
