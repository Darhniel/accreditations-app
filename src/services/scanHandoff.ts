/**
 * Hand-off for scanned QR payloads.
 *
 * Expo Router serializes screen params into the URL. A scanned Hakuna QR value
 * is itself a full URL with a `#` fragment, and that fragment does not survive
 * the round trip. Store the scanned value here and pass only a short flag.
 */
let pendingScanCode: string | null = null;

export function setPendingScanCode(code: string): void {
    pendingScanCode = code;
}

export function takePendingScanCode(): string | null {
    const value = pendingScanCode;
    pendingScanCode = null;
    return value;
}