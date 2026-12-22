import * as Device from 'expo-device';

/**
 * The device name sent with accreditation requests that save it (for example
 * Hakuna Matata's check-in `device_name`).
 *
 * Prefer a user-set system name, then fall back to the manufacturer and model.
 * iOS may expose only a generic "iPhone" or "iPad" name without an entitlement,
 * so use its model name instead when available.
 */
export function getTerminalDeviceName(): string {
    const systemName = Device.deviceName?.trim();
    const isGenericAppleName =
        systemName && /^(iphone|ipad|ipod)$/i.test(systemName);
    if (systemName && !isGenericAppleName) return systemName;

    const modelName = [Device.manufacturer, Device.modelName]
        .map((part) => part?.trim())
        .filter((part): part is string => Boolean(part))
        .join(' ');
    return modelName || systemName || '';
}
