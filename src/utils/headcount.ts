import type { HeadcountUser } from '@/types/headcount';

/** The organiser resolves event nights in WAT (UTC+1); show clocks in WAT too. */
const WAT_OFFSET_MS = 60 * 60 * 1000;

export function formatWatClock(iso: string | null | undefined): string {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    const shifted = new Date(date.getTime() + WAT_OFFSET_MS);
    const hours = shifted.getUTCHours().toString().padStart(2, '0');
    const minutes = shifted.getUTCMinutes().toString().padStart(2, '0');
    return `${hours}:${minutes}`;
}

/**
 * Undo is admin-only. Gate staff and organizers must not see the button, so
 * anything other than an explicit admin role is treated as "no".
 */
export function canUndoHeadcount(
    user: HeadcountUser | null | undefined
): boolean {
    const role = user?.role?.toLowerCase();
    return role === 'admin' || role === 'super_admin';
}

/** Pull the 8-character code out of `https://accredit.vip/h/obi?c=XXXXXXXX`. */
export function wristbandCodeLabel(payload: string): string {
    const match = /[?&]c=([^&#\s]+)/i.exec(payload);
    if (match) {
        try {
            return decodeURIComponent(match[1]).toUpperCase();
        } catch {
            return match[1].toUpperCase();
        }
    }
    return payload;
}
