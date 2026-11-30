import type {
    ActivityLog,
    GuestSummary,
    OrganizerTime,
    StaffSummary,
} from '@/types';
import { isServerToday } from './serverTime';

const configuredBaseUrl =
    process.env.EXPO_PUBLIC_ORGANIZER_API_URL ||
    'https://flyingfishsurprisinglygoodsets.com';
const trimmedBaseUrl = configuredBaseUrl.replace(/\/+$/, '');
const API_BASE_URL = trimmedBaseUrl.endsWith('/api')
    ? trimmedBaseUrl
    : `${trimmedBaseUrl}/api`;

const DEFAULT_TIMEOUT_MS = 15_000;
const ROSTER_TIMEOUT_MS = 30_000;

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

interface OrganizerGuestListResponse {
    ok: boolean;
    status: number;
    message: string;
    count?: number;
    total?: number;
    page?: number;
    page_size?: number;
    has_more?: boolean;
    guest?: OrganizerGuest | null;
    guests?: OrganizerGuest[];
}

interface OrganizerStaffListResponse {
    ok: boolean;
    status: number;
    message: string;
    count?: number;
    total?: number;
    staff?: OrganizerStaff[];
    staff_member?: OrganizerStaff;
}

interface OrganizerGuestActionPayload {
    ok: boolean;
    status: number;
    message: string;
    already_accredited?: boolean;
    already_collected?: boolean;
    guest?: OrganizerGuest | null;
}

interface OrganizerStaffActionPayload {
    ok: boolean;
    status: number;
    message: string;
    already_accredited?: boolean;
    staff?: OrganizerStaff | null;
}

export interface OrganizerGuestActionResult {
    ok: boolean;
    status: number;
    message: string;
    already_accredited: boolean;
    guest: GuestSummary;
    rawGuest: OrganizerGuest;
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

interface RequestConfig {
    timeoutMs?: number;
    signal?: AbortSignal;
}

async function request<T>(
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
        response = await fetch(`${API_BASE_URL}${endpoint}`, {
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
    };
}

export function toStaffSummary(staff: Partial<OrganizerStaff> & Pick<OrganizerStaff, 'id' | 'name' | 'unique_code'>): StaffSummary {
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

function getGuestFromError(
    error: OrganizerApiError
): (Partial<OrganizerGuest> & Pick<OrganizerGuest, 'id' | 'name' | 'unique_code'>) | null {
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

function getStaffFromError(
    error: OrganizerApiError
): (Partial<OrganizerStaff> & Pick<OrganizerStaff, 'id' | 'name' | 'unique_code'>) | null {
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

export interface RosterProgress {
    page: number;
    loaded: number;
    total: number | null;
}

interface GuestListOptions {
    pageSize?: number;
    signal?: AbortSignal;
    onProgress?: (progress: RosterProgress) => void;
}

/**
 * Downloads the full organizer roster. The API has no event scoping, so this
 * is a single global roster; callers should cache it once rather than once per
 * app event. Each page reports progress and the whole download is cancellable.
 */
export async function getOrganizerGuests(
    options: GuestListOptions = {}
): Promise<OrganizerGuest[]> {
    const pageSize = options.pageSize ?? 1000;
    const guests: OrganizerGuest[] = [];
    let page = 1;
    let total: number | null = null;

    while (true) {
        const response = await request<OrganizerGuestListResponse>(
            `/guests/?page=${page}&page_size=${pageSize}`,
            {},
            {
                timeoutMs: ROSTER_TIMEOUT_MS,
                signal: options.signal,
            }
        );
        if (!Array.isArray(response.guests)) {
            throw new Error('The organizer API returned an invalid guest list.');
        }
        guests.push(...response.guests);
        total = typeof response.total === 'number' ? response.total : total;
        options.onProgress?.({
            page,
            loaded: guests.length,
            total,
        });
        if (!response.has_more) return guests;
        page += 1;
    }
}

export async function getOrganizerStaff(
    options: { signal?: AbortSignal } = {}
): Promise<OrganizerStaff[]> {
    const response = await request<OrganizerStaffListResponse>(
        '/staff/',
        {},
        { timeoutMs: ROSTER_TIMEOUT_MS, signal: options.signal }
    );
    return Array.isArray(response.staff) ? response.staff : [];
}

export type GuestLookupField =
    | 'q'
    | 'unique_code'
    | 'guest_id'
    | 'name'
    | 'email'
    | 'phone';

export async function lookupOrganizerGuests(
    value: string,
    field: GuestLookupField = 'q'
): Promise<GuestSummary[]> {
    const params = new URLSearchParams({ [field]: value });
    try {
        const response = await request<OrganizerGuestListResponse>(
            `/guests/lookup/?${params.toString()}`
        );
        const guests = response.guests ?? (response.guest ? [response.guest] : []);
        return guests.map(toGuestSummary);
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return [];
        }
        throw error;
    }
}

export async function lookupOrganizerGuestByCode(
    uniqueCode: string
): Promise<GuestSummary[]> {
    return lookupOrganizerGuests(uniqueCode, 'unique_code');
}

export async function lookupOrganizerStaff(
    uniqueCode: string
): Promise<StaffSummary | null> {
    const params = new URLSearchParams({ unique_code: uniqueCode });
    try {
        const response = await request<OrganizerStaffListResponse>(
            `/staff/lookup/?${params.toString()}`
        );
        // The staff lookup endpoint returns `staff` as a single object, while
        // the list endpoint returns it as an array. Handle both shapes.
        const staffRaw = response.staff_member ?? response.staff;
        const staff = Array.isArray(staffRaw) ? staffRaw?.[0] : staffRaw;
        return staff ? toStaffSummary(staff) : null;
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return null;
        }
        throw error;
    }
}

export async function searchOrganizerGuests(query: string): Promise<GuestSummary[]> {
    return lookupOrganizerGuests(query, 'q');
}

export async function getOrganizerGiftStatus(
    value: string,
    field: GuestLookupField = 'unique_code'
): Promise<GuestSummary | null> {
    const params = new URLSearchParams({ [field]: value });
    try {
        const response = await request<OrganizerGuestListResponse>(
            `/gifts/status/?${params.toString()}`
        );
        return response.guest ? toGuestSummary(response.guest) : null;
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return null;
        }
        throw error;
    }
}

export async function accreditOrganizerGuest(
    value: string | number,
    field: GuestLookupField = 'unique_code'
): Promise<OrganizerGuestActionResult> {
    try {
        const response = await request<OrganizerGuestActionPayload>(
            '/guests/accredit/',
            {
                method: 'POST',
                body: JSON.stringify({ [field]: value }),
            }
        );
        if (!response.guest) {
            throw new Error('The organizer API did not return the accredited guest.');
        }
        return {
            ok: true,
            status: response.status ?? 200,
            message: response.message,
            already_accredited: response.already_accredited ?? false,
            guest: toGuestSummary(response.guest),
            rawGuest: response.guest,
        };
    } catch (error) {
        if (!(error instanceof OrganizerApiError) || error.status !== 409) {
            throw error;
        }
        const guest = getGuestFromError(error);
        if (!guest) {
            // An ambiguous 409 (for example, multiple guests share a name) has
            // no guest payload and must stay a real error.
            throw error;
        }
        const payload = error.data as OrganizerGuestActionPayload;
        const rawGuest: OrganizerGuest = {
            ...guest,
            email: guest.email,
            phone: guest.phone,
            is_accredited_today: guest.is_accredited_today ?? true,
            accredited_today: guest.accredited_today ?? null,
            has_received_gift_today: guest.has_received_gift_today ?? false,
            gift_today: guest.gift_today ?? null,
        } as OrganizerGuest;
        return {
            ok: false,
            status: 409,
            message: error.message,
            already_accredited: payload.already_accredited ?? true,
            guest: toGuestSummary(rawGuest),
            rawGuest,
        };
    }
}

export async function collectOrganizerGift(
    identifier: { unique_code?: string; guest_id?: number }
): Promise<OrganizerGiftActionResult> {
    try {
        const response = await request<OrganizerGuestActionPayload>(
            '/gifts/collect/',
            {
                method: 'POST',
                body: JSON.stringify(identifier),
            }
        );
        if (!response.guest) {
            throw new Error('The organizer API did not return the guest.');
        }
        return {
            ok: true,
            status: response.status ?? 200,
            message: response.message,
            already_collected: response.already_collected ?? false,
            guest: toGuestSummary(response.guest),
            rawGuest: response.guest,
        };
    } catch (error) {
        if (!(error instanceof OrganizerApiError) || error.status !== 409) {
            throw error;
        }
        const guest = getGuestFromError(error);
        if (!guest) throw error;
        const payload = error.data as OrganizerGuestActionPayload;
        const rawGuest: OrganizerGuest = {
            ...guest,
            is_accredited_today: guest.is_accredited_today ?? false,
            accredited_today: guest.accredited_today ?? null,
            has_received_gift_today: guest.has_received_gift_today ?? true,
            gift_today: guest.gift_today ?? null,
        } as OrganizerGuest;
        return {
            ok: false,
            status: 409,
            message: error.message,
            already_collected: payload.already_collected ?? true,
            guest: toGuestSummary(rawGuest),
            rawGuest,
        };
    }
}

export async function accreditOrganizerStaff(
    uniqueCode: string,
    name?: string
): Promise<OrganizerStaffActionResult> {
    const body: { unique_code: string; name?: string } = {
        unique_code: uniqueCode,
    };
    const trimmedName = name?.trim();
    if (trimmedName) body.name = trimmedName;

    try {
        const response = await request<OrganizerStaffActionPayload>(
            '/staff/accredit/',
            {
                method: 'POST',
                body: JSON.stringify(body),
            }
        );
        if (!response.staff) {
            throw new Error('The organizer API did not return the staff member.');
        }
        return {
            ok: true,
            status: response.status ?? 200,
            message: response.message,
            already_accredited: response.already_accredited ?? false,
            staff: toStaffSummary(response.staff),
            rawStaff: response.staff,
        };
    } catch (error) {
        if (!(error instanceof OrganizerApiError) || error.status !== 409) {
            throw error;
        }
        const staff = getStaffFromError(error);
        if (!staff) throw error;
        const payload = error.data as OrganizerStaffActionPayload;
        const rawStaff: OrganizerStaff = {
            ...staff,
            is_accredited: staff.is_accredited ?? true,
            accredited_at: staff.accredited_at ?? null,
            name_provided: staff.name_provided ?? false,
        } as OrganizerStaff;
        return {
            ok: false,
            status: 409,
            message: error.message,
            already_accredited: payload.already_accredited ?? true,
            staff: toStaffSummary(rawStaff),
            rawStaff,
        };
    }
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

export function toOrganizerActivityLog(guests: OrganizerGuest[]): ActivityLog[] {
    const timeInMinutes = (time: string) => {
        const match = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
        if (!match) return 0;
        const hour = Number(match[1]) % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
        return hour * 60 + Number(match[2]);
    };

    return guests
        .flatMap((guest) => {
            const accreditation = guest.accredited_today;
            if (!guest.is_accredited_today || !accreditation) return [];
            if (!isServerToday(accreditation.date)) return [];
            return [{
                id: guest.id,
                guest_name: guest.name,
                category_name: '',
                verified_by_name: null,
                location_name: null,
                date: accreditation.date,
                time: accreditation.time,
                is_accredited: true,
            }];
        })
        .sort((a, b) => {
            const dateOrder = b.date.localeCompare(a.date);
            return dateOrder || timeInMinutes(b.time) - timeInMinutes(a.time);
        });
}

export async function getOrganizerActivityLog(): Promise<ActivityLog[]> {
    return toOrganizerActivityLog(await getOrganizerGuests());
}
