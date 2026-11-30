/**
 * Types for the "headcount" accreditation mode.
 *
 * Some events do not issue a per-guest QR code. Instead one shared code is
 * printed on every wristband and each scan counts one entry. The organiser's
 * API (see `event-106-mobile-integration.md`) returns a small set of status
 * values, only one of which means "a person was counted".
 */

export interface HeadcountUser {
    id: number;
    email: string;
    full_name?: string;
    /** Undo is restricted to `admin` / `super_admin`; gate staff have no role. */
    role?: string;
    [key: string]: unknown;
}

export interface HeadcountEvent {
    id: number;
    title?: string;
    name?: string;
    slug?: string;
    headcount_mode?: boolean;
    day_count?: number;
    start_date?: string;
    end_date?: string;
    [key: string]: unknown;
}

export interface HeadcountDay {
    id: number;
    date: string;
    label: string;
    name?: string;
    start_time?: string | null;
    accreditation_open?: boolean;
    is_active?: boolean;
    is_today?: boolean;
    count?: number;
    [key: string]: unknown;
}

export type HeadcountScanStatus =
    | 'counted'
    | 'no_day_today'
    | 'day_closed'
    | 'invalid_day'
    | 'event_ended'
    | 'invalid_code'
    | 'already_used';

export interface HeadcountScanResponse {
    status: HeadcountScanStatus | string;
    message: string;
    scan_id?: number;
    scanned_at?: string;
    night_total?: number;
    total?: number;
    /** The 8-character unique wristband code, when the server returns one. */
    code?: string;
    /** Set by `already_used`: when this wristband was previously counted. */
    used_at?: string;
    day?: HeadcountDay | null;
    event?: HeadcountEvent;
    days?: HeadcountDay[];
    [key: string]: unknown;
}

export interface HeadcountRecentScan {
    id?: number;
    scanned_at: string;
    code?: string;
    location?: string;
    gate?: string;
    [key: string]: unknown;
}

export interface HeadcountGate {
    location?: string;
    name?: string;
    count?: number;
    total?: number;
    [key: string]: unknown;
}

export interface HeadcountHourlyBucket {
    hour?: string | number;
    label?: string;
    count?: number;
    [key: string]: unknown;
}

export interface HeadcountStats {
    night_total?: number;
    today_total?: number;
    total?: number;
    hourly?: HeadcountHourlyBucket[];
    gates?: HeadcountGate[];
    recent?: HeadcountRecentScan[];
    last_scan_at?: string | null;
    days?: HeadcountDay[];
    [key: string]: unknown;
}

export interface HeadcountUndoResponse {
    status: 'undone' | 'noop' | string;
    message?: string;
    night_total?: number;
    today_total?: number;
    total?: number;
    [key: string]: unknown;
}

export interface HeadcountSession {
    token: string;
    user: HeadcountUser | null;
    loginAt: number;
}

export interface HeadcountPrefs {
    email?: string;
    eventId?: number;
    /** `null` means "let the server pick tonight"; `undefined` means unset. */
    dayId?: number | null;
    location?: string;
    lastQrToken?: string;
    lastScanId?: number;
    lastScanAt?: number;
}
