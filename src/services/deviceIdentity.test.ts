import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTerminalDeviceName } from './deviceIdentity';

const deviceInfo = vi.hoisted(() => ({
    deviceName: null as string | null,
    manufacturer: null as string | null,
    modelName: null as string | null,
}));

vi.mock('expo-device', () => ({
    get deviceName() {
        return deviceInfo.deviceName;
    },
    get manufacturer() {
        return deviceInfo.manufacturer;
    },
    get modelName() {
        return deviceInfo.modelName;
    },
}));

beforeEach(() => {
    deviceInfo.deviceName = null;
    deviceInfo.manufacturer = null;
    deviceInfo.modelName = null;
});

describe('getTerminalDeviceName', () => {
    it('prefers a user-set device name', () => {
        deviceInfo.deviceName = '  Gate Scanner 2  ';
        deviceInfo.manufacturer = 'Apple';
        deviceInfo.modelName = 'iPhone 15 Pro';

        expect(getTerminalDeviceName()).toBe('Gate Scanner 2');
    });

    it('uses the model instead of a generic iOS device name', () => {
        deviceInfo.deviceName = 'iPhone';
        deviceInfo.manufacturer = 'Apple';
        deviceInfo.modelName = 'iPhone 15 Pro';

        expect(getTerminalDeviceName()).toBe('Apple iPhone 15 Pro');
    });

    it('falls back to manufacturer and model when no system name is available', () => {
        deviceInfo.manufacturer = 'Google';
        deviceInfo.modelName = 'Pixel 9';

        expect(getTerminalDeviceName()).toBe('Google Pixel 9');
    });

    it('returns an empty name when device details are unavailable', () => {
        expect(getTerminalDeviceName()).toBe('');
    });
});
