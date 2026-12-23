// The organizer API defines "today" using the server timezone, which is
// `Africa/Lagos` (UTC+1, no daylight saving). The device may be in another
// timezone, so local calendar helpers must not be used for accreditation or
// gift state.
const SERVER_OFFSET_MS = 60 * 60 * 1000;

export function getServerDate(now: number = Date.now()): string {
    return new Date(now + SERVER_OFFSET_MS).toISOString().slice(0, 10);
}

export function isServerToday(value: string | null | undefined): boolean {
    return Boolean(value) && value === getServerDate();
}

/** Minutes elapsed since midnight in the server's Africa/Lagos timezone. */
export function getServerMinutes(now: number = Date.now()): number {
    const shifted = new Date(now + SERVER_OFFSET_MS);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** Matches the API's `hh:mm AM/PM` representation. */
export function formatServerTime(now: number = Date.now()): string {
    const shifted = new Date(now + SERVER_OFFSET_MS);
    const hours = shifted.getUTCHours();
    const minutes = shifted.getUTCMinutes().toString().padStart(2, '0');
    const suffix = hours >= 12 ? 'PM' : 'AM';
    const hour12 = hours % 12 === 0 ? 12 : hours % 12;
    return `${hour12.toString().padStart(2, '0')}:${minutes} ${suffix}`;
}
