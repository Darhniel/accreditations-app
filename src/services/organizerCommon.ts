import type {
    ActivityLog,
    GuestSummary,
    OrganizerPassCard,
    OrganizerTime,
    StaffSummary,
} from '@/types';
import { isServerToday } from './serverTime';

export const DEFAULT_TIMEOUT_MS = 15_000;
export const ROSTER_TIMEOUT_MS = 30_000;

export interface OrganizerGuest {
    id: number;
    name: string;
    names?: string;
    email?: string;
    phone?: string;
    unique_code: string;
    age_band?: string;
    sex?: string;
    location?: string;
    is_accredited_today: boolean;
    accredited_today: OrganizerTime | null;
    has_received_gift_today: boolean;
    gift_today: OrganizerTime | null;
    /** Lifetime status, used by once-only organizer profiles. */
    is_accredited?: boolean;
    accredited_at?: string | null;
    /** Multi-card organizers expose per-card tokens and day balances. */
    cards?: OrganizerPassCard[];
    active_card?: OrganizerPassCard | null;
    used_days?: number;
    remaining_days?: number;
    can_accredit?: boolean;
    package_type?: string;
    booking_status?: string;
    photo_url?: string;
}

export interface OrganizerStaff {
    id: number;
    name: string;
    email?: string;
    unique_code: string;
    is_accredited: boolean;
    accredited_at: string | null;
    name_provided: boolean;
}

export type GuestLookupField =
    | 'q'
    | 'unique_code'
    | 'guest_id'
    | 'name'
    | 'email'
    | 'phone';

export interface OrganizerGuestActionResult {
    ok: boolean;
    status: number;
    message: string;
    already_accredited: boolean;
    guest: GuestSummary;
    rawGuest: OrganizerGuest;
    /** Optional organizer-specific print payload from the check-in response. */
    print?: Record<string, unknown> | null;
}

export interface OrganizerGiftActionResult {
    ok: boolean;
    status: number;
    message: string;
    already_collected: boolean;
    guest: GuestSummary;
    rawGuest: OrganizerGuest;
}

export interface OrganizerStaffActionResult {
    ok: boolean;
    status: number;
    message: string;
    already_accredited: boolean;
    staff: StaffSummary;
    rawStaff: OrganizerStaff;
}

export type OrganizerAccreditationResponse = OrganizerGuestActionResult;

export interface RosterProgress {
    page: number;
    loaded: number;
    total: number | null;
}

export interface GuestListOptions {
    pageSize?: number;
    signal?: AbortSignal;
    onProgress?: (progress: RosterProgress) => void;
}

export class OrganizerApiError extends Error {
    status: number;
    data: unknown;
    isAbort: boolean;

    constructor(message: string, status: number, data: unknown, isAbort = false) {
        super(message);
        this.name = 'OrganizerApiError';
        this.status = status;
        this.data = data;
        this.isAbort = isAbort;
    }
}

export interface RequestConfig {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export async function request<T>(
    baseUrl: string,
    endpoint: string,
    options: RequestInit = {},
    config: RequestConfig = {}
): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const forwardAbort = () => controller.abort();
    config.signal?.addEventListener('abort', forwardAbort);

    let response: Response;
    try {
        response = await fetch(`${baseUrl}${endpoint}`, {
            ...options,
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                ...options.headers,
            },
        });
    } catch {
        if (config.signal?.aborted) {
            throw new OrganizerApiError('Request cancelled.', 0, null, true);
        }
        if (controller.signal.aborted) {
            throw new OrganizerApiError(
                'The organizer accreditation service did not respond in time. Please try again.',
                0,
                null
            );
        }
        throw new OrganizerApiError(
            'Could not reach the organizer accreditation service.',
            0,
            null
        );
    } finally {
        clearTimeout(timeout);
        config.signal?.removeEventListener('abort', forwardAbort);
    }

    let data: unknown;
    try {
        data = await response.json();
    } catch {
        throw new OrganizerApiError(
            'The organizer accreditation service returned an invalid response.',
            response.status,
            null
        );
    }
    const payload =
        data && typeof data === 'object'
            ? (data as Record<string, unknown>)
            : {};
    if (!response.ok || payload.ok === false) {
        const message =
            (typeof payload.message === 'string' && payload.message) ||
            `Organizer API request failed (${response.status}).`;
        throw new OrganizerApiError(
            message,
            response.status || Number(payload.status) || 0,
            data
        );
    }

    return data as T;
}

export function toGuestSummary(
    guest: Partial<OrganizerGuest> &
        Pick<OrganizerGuest, 'id' | 'name' | 'unique_code'>
): GuestSummary {
    return {
        id: guest.id,
        names: guest.name,
        category_name: '',
        category_color: '#6B7280',
        is_checked_in_today: guest.is_accredited_today ?? false,
        ticket_number: guest.unique_code,
        unique_code: guest.unique_code,
        email: guest.email,
        phone: guest.phone,
        age_band: guest.age_band,
        sex: guest.sex,
        location: guest.location,
        has_received_gift_today: guest.has_received_gift_today ?? false,
        accredited_today: guest.accredited_today ?? null,
        gift_today: guest.gift_today ?? null,
        cards: guest.cards,
        active_card: guest.active_card ?? null,
        used_days: guest.used_days,
        remaining_days: guest.remaining_days,
        can_accredit: guest.can_accredit,
        package_type: guest.package_type,
        booking_status: guest.booking_status,
        photo_url: guest.photo_url,
    };
}

export function toStaffSummary(
    staff: Partial<OrganizerStaff> &
        Pick<OrganizerStaff, 'id' | 'name' | 'unique_code'>
): StaffSummary {
    return {
        id: staff.id,
        name: staff.name,
        email: staff.email,
        unique_code: staff.unique_code,
        is_accredited: staff.is_accredited ?? false,
        accredited_at: staff.accredited_at ?? null,
        name_provided: staff.name_provided ?? false,
    };
}

export function getGuestFromError(
    error: OrganizerApiError
): (Partial<OrganizerGuest> &
    Pick<OrganizerGuest, 'id' | 'name' | 'unique_code'>) | null {
    if (!error.data || typeof error.data !== 'object') return null;
    const guest = (error.data as { guest?: unknown }).guest;
    if (
        !guest ||
        typeof guest !== 'object' ||
        typeof (guest as OrganizerGuest).id !== 'number' ||
        typeof (guest as OrganizerGuest).name !== 'string' ||
        typeof (guest as OrganizerGuest).unique_code !== 'string'
    ) {
        return null;
    }
    return guest as Partial<OrganizerGuest> &
        Pick<OrganizerGuest, 'id' | 'name' | 'unique_code'>;
}

export function getStaffFromError(
    error: OrganizerApiError
): (Partial<OrganizerStaff> &
    Pick<OrganizerStaff, 'id' | 'name' | 'unique_code'>) | null {
    if (!error.data || typeof error.data !== 'object') return null;
    const staff = (error.data as { staff?: unknown }).staff;
    if (
        !staff ||
        typeof staff !== 'object' ||
        typeof (staff as OrganizerStaff).id !== 'number' ||
        typeof (staff as OrganizerStaff).name !== 'string' ||
        typeof (staff as OrganizerStaff).unique_code !== 'string'
    ) {
        return null;
    }
    return staff as Partial<OrganizerStaff> &
        Pick<OrganizerStaff, 'id' | 'name' | 'unique_code'>;
}

export function isTransientOrganizerError(error: unknown): boolean {
    if (!(error instanceof OrganizerApiError)) return false;
    if (error.isAbort) return false;
    return (
        error.status === 0 ||
        error.status === 408 ||
        error.status === 425 ||
        error.status === 429 ||
        error.status >= 500
    );
}

export function isAbortError(error: unknown): boolean {
    return error instanceof OrganizerApiError && error.isAbort;
}

/**
 * Normalizes a scanned QR payload to the bare pass code. Supports the expected
 * bare `OFADA-...` value plus URL and JSON payloads that some generators emit.
 */
export function extractOrganizerCode(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
            if (candidate && typeof candidate === 'object') {
                const record = candidate as Record<string, unknown>;
                const value =
                    record.unique_code ??
                    record.code ??
                    record.ticket_number ??
                    record.id;
                if (typeof value === 'string' || typeof value === 'number') {
                    return String(value).trim();
                }
            }
        } catch {
            // Not JSON; treat it as a plain code below.
        }
    }

    if (/^https?:\/\//i.test(trimmed)) {
        const query = trimmed.match(/[?&](?:code|unique_code)=([^&#]+)/i);
        if (query) {
            try {
                return decodeURIComponent(query[1]).trim();
            } catch {
                return query[1].trim();
            }
        }
        // Some organizers put the real token in the URL fragment (for example
        // `https://ekochristmasportal.com/verify-card#<uuid>`). The fragment is
        // part of the token, so keep the complete URL instead of taking the
        // last path segment (`verify-card`), which matches nothing.
        const hashIndex = trimmed.indexOf('#');
        if (hashIndex >= 0 && trimmed.slice(hashIndex + 1).trim()) {
            return trimmed;
        }
        const segments = trimmed.split(/[?#]/)[0].split('/').filter(Boolean);
        const last = segments[segments.length - 1] ?? '';
        return last.replace(/\.(png|jpe?g|svg|webp)$/i, '').trim();
    }

    return trimmed;
}

export function buildActivityLog(
    guests: OrganizerGuest[],
    todayOnly: boolean
): ActivityLog[] {
    const timeInMinutes = (time: string) => {
        const match = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
        if (!match) return 0;
        const hour =
            (Number(match[1]) % 12) +
            (match[3].toUpperCase() === 'PM' ? 12 : 0);
        return hour * 60 + Number(match[2]);
    };

    return guests
        .flatMap((guest) => {
            const accreditation = guest.accredited_today;
            if (!guest.is_accredited_today || !accreditation) return [];
            if (todayOnly && !isServerToday(accreditation.date)) return [];
            return [
                {
                    id: guest.id,
                    guest_name: guest.name,
                    category_name: '',
                    verified_by_name: null,
                    location_name: null,
                    date: accreditation.date,
                    time: accreditation.time,
                    is_accredited: true,
                },
            ];
        })
        .sort((a, b) => {
            const dateOrder = b.date.localeCompare(a.date);
            return dateOrder || timeInMinutes(b.time) - timeInMinutes(a.time);
        });
}
