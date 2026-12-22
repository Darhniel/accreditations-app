import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    findStandPointKey,
    findStandPointOption,
    getTerminalStand,
    getTerminalStands,
    loadTerminalStands,
    matchStandLabel,
    normalizeStandLabel,
    normalizeTerminalStand,
    saveTerminalStand,
    saveTerminalStands,
    standsFromPointOptions,
} from './terminalStand';

const storage = new Map<string, string>();

vi.mock('@react-native-async-storage/async-storage', () => ({
    default: {
        getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
        setItem: vi.fn(async (key: string, value: string) => {
            storage.set(key, value);
        }),
        removeItem: vi.fn(async (key: string) => {
            storage.delete(key);
        }),
    },
}));

describe('terminal stand', () => {
    beforeEach(async () => {
        storage.clear();
        await saveTerminalStands(['Breakfast', 'Car Park B', 'Teens Park']);
    });

    it('builds the stand list from server accreditation points', () => {
        expect(
            standsFromPointOptions([
                { label: 'Breakfast' },
                { label: ' Car Park B ' },
                { label: 'Breakfast' },
                { label: 'Teens Park' },
            ])
        ).toEqual(['Breakfast', 'Car Park B', 'Teens Park']);
        expect(
            standsFromPointOptions([{ label: 'Breakfast' }, { label: '   ' }])
        ).toEqual(['Breakfast']);
    });

    it('matches only server stands and has no roaming option', () => {
        expect([...getTerminalStands()]).toEqual([
            'Breakfast',
            'Car Park B',
            'Teens Park',
        ]);
        expect(normalizeTerminalStand('Lobby')).toBeNull();
        expect(normalizeTerminalStand('None/Roaming')).toBeNull();
        expect(normalizeTerminalStand('')).toBeNull();
    });

    it('normalises names and matches server point labels', () => {
        expect(normalizeTerminalStand('  car park b ')).toBe('Car Park B');
        expect(normalizeStandLabel('  Hakuna   Matata ')).toBe(
            'hakuna matata'
        );
        const options = [
            { value: 1, label: 'Breakfast' },
            { value: 2, label: 'Car Park B' },
            { value: 3, label: 'Teens Park' },
        ];
        expect(findStandPointOption('Car Park B', options)).toEqual({
            value: 2,
            label: 'Car Park B',
        });
        expect(findStandPointOption('Breakfast', options)).toEqual({
            value: 1,
            label: 'Breakfast',
        });
        expect(findStandPointOption('Lobby', options)).toBeNull();
        expect(matchStandLabel('teens park', ['Teens Park'])).toBe(
            'Teens Park'
        );
    });

    it('finds the accreditation point context key', () => {
        expect(
            findStandPointKey({
                accreditation_point_id: { label: 'Accreditation point' },
            })
        ).toBe('accreditation_point_id');
        expect(
            findStandPointKey({ gate: { label: 'Entry Point' } })
        ).toBe('gate');
        expect(findStandPointKey({})).toBeNull();
    });

    it('saves and reads the selected stand', async () => {
        await saveTerminalStand('Car Park B');
        expect(getTerminalStand()).toBe('Car Park B');
        await expect(saveTerminalStand('Lobby')).rejects.toThrow(
            'Unsupported terminal stand.'
        );
    });

    it('drops a saved stand that the server no longer has', async () => {
        await saveTerminalStand('Teens Park');
        await saveTerminalStands(['Breakfast', 'Car Park B']);
        expect(getTerminalStand()).toBeNull();
        expect(getTerminalStands()).toEqual(['Breakfast', 'Car Park B']);
    });

    it('reads the cached stand list from storage', async () => {
        await loadTerminalStands();
        expect(getTerminalStands()).toEqual([
            'Breakfast',
            'Car Park B',
            'Teens Park',
        ]);
    });
});
