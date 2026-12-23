import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * These tests run the real SQLite migrations and queries against Node's
 * built-in `node:sqlite` by backing the small `expo-sqlite` surface the data
 * layer uses with an in-memory adapter.
 */
const backing = vi.hoisted(() => ({
    databases: new Map<string, unknown>(),
    secureStore: new Map<string, string>(),
}));

interface WrappedDatabase {
    execAsync: (sql: string) => Promise<void>;
    getFirstAsync: <T>(sql: string, ...params: unknown[]) => Promise<T | null>;
    getAllAsync: <T>(sql: string, ...params: unknown[]) => Promise<T[]>;
    runAsync: (sql: string, ...params: unknown[]) => Promise<unknown>;
    prepareAsync: (sql: string) => Promise<{
        executeAsync: (params?: unknown[]) => Promise<unknown>;
        finalizeAsync: () => Promise<void>;
    }>;
    withTransactionAsync: (work: () => Promise<void>) => Promise<void>;
    withExclusiveTransactionAsync: (
        work: (transaction: WrappedDatabase) => Promise<void>
    ) => Promise<void>;
}

vi.mock('expo-sqlite', async () => {
    const { DatabaseSync: Db } = await import('node:sqlite');
    type RawDb = InstanceType<typeof Db>;

    // expo-sqlite accepts either variadic bind values or a single array.
    const toParams = (params: unknown[]): never[] => {
        const flat =
            params.length === 1 && Array.isArray(params[0])
                ? (params[0] as unknown[])
                : params;
        return flat.map((value) =>
            value === undefined ? null : value
        ) as unknown as never[];
    };

    const wrap = (raw: RawDb) => {
        const db: WrappedDatabase = {
            execAsync: async (sql: string) => {
                raw.exec(sql);
            },
            getFirstAsync: async <T,>(
                sql: string,
                ...params: unknown[]
            ): Promise<T | null> => {
                const row = raw.prepare(sql).get(...toParams(params)) as
                    | T
                    | undefined;
                return row ?? null;
            },
            getAllAsync: async <T,>(
                sql: string,
                ...params: unknown[]
            ): Promise<T[]> =>
                raw.prepare(sql).all(...toParams(params)) as T[],
            runAsync: async (sql: string, ...params: unknown[]) =>
                raw.prepare(sql).run(...toParams(params)),
            prepareAsync: async (sql: string) => {
                const statement = raw.prepare(sql);
                return {
                    executeAsync: async (params: unknown[] = []) =>
                        statement.run(...toParams(params)),
                    finalizeAsync: async () => undefined,
                };
            },
            withTransactionAsync: async (work: () => Promise<void>) => {
                raw.exec('BEGIN');
                try {
                    await work();
                    raw.exec('COMMIT');
                } catch (error) {
                    raw.exec('ROLLBACK');
                    throw error;
                }
            },
            withExclusiveTransactionAsync: async (
                work: (transaction: WrappedDatabase) => Promise<void>
            ) => {
                raw.exec('BEGIN IMMEDIATE');
                try {
                    await work(db);
                    raw.exec('COMMIT');
                } catch (error) {
                    raw.exec('ROLLBACK');
                    throw error;
                }
            },
        };
        return db;
    };

    return {
        openDatabaseAsync: async (name: string) => {
            let raw = backing.databases.get(name) as RawDb | undefined;
            if (!raw) {
                raw = new Db(':memory:');
                backing.databases.set(name, raw);
            }
            return wrap(raw);
        },
    };
});

vi.mock('react-native', () => ({
    Platform: { OS: 'web' },
}));

vi.mock('expo-secure-store', () => ({
    getItemAsync: async (key: string) =>
        backing.secureStore.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
        backing.secureStore.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
        backing.secureStore.delete(key);
    },
}));

const HAKUNA_DB = 'guest_accreditation_hakunamatata.db';

const janeGuest = {
    id: 1,
    names: 'Jane Buyer',
    unique_code: 'EKO-MOB001',
    cards: [
        {
            token: 'EKO-MOB001',
            name: 'Jane Buyer',
            member_type: 'Adult',
            used_days: 0,
            remaining_days: 3,
            can_accredit: true,
        },
        {
            token: 'EKO-MOB001-C2',
            name: 'John Member',
            member_type: 'Adult',
            used_days: 1,
            remaining_days: 2,
            can_accredit: true,
        },
    ],
    used_days: 0,
    remaining_days: 3,
    can_accredit: true,
    package_type: 'Gold',
    booking_status: 'confirmed',
    photo_url: 'https://example.test/jane.jpg',
};

const otherGuest = {
    id: 2,
    names: 'Bola Other',
    unique_code: 'EKO-MOB002',
    used_days: 0,
    remaining_days: 1,
    can_accredit: true,
};

async function loadModules() {
    vi.resetModules();
    const profiles = await import('./organizerProfiles');
    const database = await import('./database');
    profiles.setActiveOrganizerProfileKey('hakunamatata');
    return { profiles, database };
}

const rawDb = (name: string): DatabaseSync =>
    backing.databases.get(name) as DatabaseSync;

beforeEach(() => {
    backing.databases.clear();
    backing.secureStore.clear();
    backing.secureStore.set('user', JSON.stringify({ id: 7 }));
});

afterEach(() => {
    for (const raw of backing.databases.values()) {
        const db = raw as DatabaseSync;
        if (db.isOpen) db.close();
    }
    backing.databases.clear();
    vi.resetModules();
});

describe('database v6 migration', () => {
    it('upgrades a v5 database additively and backfills queued action ownership', async () => {
        const legacy = new DatabaseSync(':memory:');
        legacy.exec(`
            CREATE TABLE local_guests (
              id INTEGER PRIMARY KEY,
              names TEXT NOT NULL,
              ticket_number TEXT NOT NULL,
              unique_code TEXT NOT NULL,
              email TEXT,
              phone TEXT,
              age_band TEXT,
              sex TEXT,
              location TEXT,
              category_name TEXT,
              category_color TEXT,
              is_checked_in INTEGER DEFAULT 0,
              accredited_date TEXT,
              accredited_time TEXT,
              has_gift INTEGER DEFAULT 0,
              gift_date TEXT,
              gift_time TEXT,
              last_synced INTEGER
            );
            CREATE TABLE local_staff (
              id INTEGER PRIMARY KEY,
              name TEXT NOT NULL,
              email TEXT,
              unique_code TEXT NOT NULL,
              is_accredited INTEGER DEFAULT 0,
              accredited_at TEXT,
              name_provided INTEGER DEFAULT 0,
              last_synced INTEGER
            );
            CREATE TABLE pending_actions (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              action_type TEXT NOT NULL,
              identifier TEXT NOT NULL,
              guest_id INTEGER,
              staff_id INTEGER,
              event_id INTEGER NOT NULL,
              location_id INTEGER,
              user_id INTEGER,
              staff_name TEXT,
              timestamp INTEGER NOT NULL,
              client_uuid TEXT,
              sync_status TEXT DEFAULT 'pending',
              attempts INTEGER DEFAULT 0,
              last_attempt_at INTEGER,
              server_message TEXT,
              organizer_id TEXT,
              recipe_version TEXT
            );
            INSERT INTO pending_actions
              (action_type, identifier, guest_id, event_id, timestamp, user_id,
               sync_status, organizer_id, recipe_version)
            VALUES
              ('guest_checkin', 'FF-OLD', 1, 6, 1, 7, 'pending', NULL, NULL);
            PRAGMA user_version = 5;
        `);
        backing.databases.set(HAKUNA_DB, legacy);

        const { database } = await loadModules();
        await database.initDatabase();

        const db = rawDb(HAKUNA_DB);
        expect(
            db.prepare('PRAGMA user_version').get()
        ).toMatchObject({ user_version: 9 });

        const guestColumns = (
            db.prepare('PRAGMA table_info(local_guests)').all() as {
                name: string;
            }[]
        ).map((column) => column.name);
        expect(guestColumns).toEqual(
            expect.arrayContaining([
                'cards_json',
                'active_card_json',
                'used_days',
                'remaining_days',
                'can_accredit',
                'package_type',
                'booking_status',
                'photo_url',
            ])
        );

        const pendingColumns = (
            db.prepare('PRAGMA table_info(pending_actions)').all() as {
                name: string;
            }[]
        ).map((column) => column.name);
        expect(pendingColumns).toEqual(
            expect.arrayContaining([
                'lookup_field',
                'context_json',
                'slip_printed',
                'meal',
            ])
        );

        const checkInColumns = (
            db.prepare('PRAGMA table_info(local_checkins)').all() as {
                name: string;
            }[]
        ).map((column) => column.name);
        expect(checkInColumns).toEqual(
            expect.arrayContaining(['meal', 'event_id'])
        );

        expect(
            db.prepare(
                `SELECT organizer_id, recipe_version, lookup_field, context_json,
                        slip_printed, meal
                 FROM pending_actions WHERE identifier = 'FF-OLD'`
            ).get()
        ).toEqual({
            organizer_id: 'hakunamatata',
            recipe_version: 'schema-2',
            lookup_field: null,
            context_json: null,
            slip_printed: 0,
            meal: null,
        });

        expect(
            db.prepare(
                `SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name IN
                   ('context_options', 'context_selection', 'local_checkins')
                 ORDER BY name`
            ).all()
        ).toEqual([
            { name: 'context_options' },
            { name: 'context_selection' },
            { name: 'local_checkins' },
        ]);

        // The migrated schema supports the new cache operations immediately.
        await database.cacheGuestList({ guests: [janeGuest] });
        const found = await database.findLocalGuestByTicket('EKO-MOB001-C2');
        expect(found?.unique_code).toBe('EKO-MOB001');
        expect(found?.package_type).toBe('Gold');
    });
});

describe('guest card metadata and offline lookup', () => {
    it('persists local guest photo file mappings', async () => {
        const { database } = await loadModules();
        await database.cacheGuestPhotoFiles([
            {
                photoUrl: 'https://example.test/jane.jpg',
                localUri: 'file:///documents/guest-photos/jane.jpg',
            },
        ]);

        await expect(
            database.getCachedGuestPhotoUri(
                'https://example.test/jane.jpg'
            )
        ).resolves.toBe('file:///documents/guest-photos/jane.jpg');
        await expect(
            database.getCachedGuestPhotoUri('https://example.test/unknown.jpg')
        ).resolves.toBeNull();
    });

    it('stores card metadata and resolves a secondary card token offline', async () => {
        const { database } = await loadModules();

        await database.cacheGuestList({
            guests: [janeGuest, otherGuest],
        });

        const byCard =
            await database.findLocalGuestByTicket('eko-mob001-c2');
        expect(byCard).not.toBeNull();
        expect(byCard).toMatchObject({
            id: 1,
            names: 'Jane Buyer',
            unique_code: 'EKO-MOB001',
            used_days: 0,
            remaining_days: 3,
            can_accredit: true,
            package_type: 'Gold',
            booking_status: 'confirmed',
            photo_url: 'https://example.test/jane.jpg',
        });
        expect(byCard?.cards).toHaveLength(2);
        expect(byCard?.active_card).toEqual({
            token: 'EKO-MOB001-C2',
            name: 'John Member',
            member_type: 'Adult',
            used_days: 1,
            remaining_days: 2,
            can_accredit: true,
        });

        const search = await database.searchLocalGuests('EKO-MOB001-C2');
        expect(search.map((guest) => guest.unique_code)).toEqual([
            'EKO-MOB001',
        ]);

        const byBooking =
            await database.findLocalGuestByTicket('EKO-MOB001');
        expect(byBooking?.active_card?.token).toBe('EKO-MOB001');
        expect(byBooking?.cards).toHaveLength(2);
    });

    it('preserves cards and card metadata when a single guest is refreshed', async () => {
        const { database } = await loadModules();

        await database.cacheGuestList({ guests: [janeGuest] });
        await database.cacheGuest({
            id: 1,
            names: 'Jane Buyer',
            unique_code: 'EKO-MOB001',
            is_accredited_today: true,
        });

        const updated =
            await database.findLocalGuestByTicket('EKO-MOB001-C2');
        expect(updated?.is_checked_in_today).toBe(true);
        expect(updated?.cards).toHaveLength(2);
        expect(updated?.active_card?.token).toBe('EKO-MOB001-C2');
        expect(updated?.package_type).toBe('Gold');
        expect(updated?.booking_status).toBe('confirmed');
        expect(updated?.photo_url).toBe('https://example.test/jane.jpg');
        expect(updated?.remaining_days).toBe(3);
    });
});

describe('queued check-in context', () => {
    it('stores the lookup field and selected context for offline replay', async () => {
        const { database } = await loadModules();

        await database.cacheGuestList({ guests: [janeGuest] });
        const scannedCard =
            await database.findLocalGuestByTicket('EKO-MOB001-C2');
        expect(scannedCard?.unique_code).toBe('EKO-MOB001');

        const queued = await database.queueCachedCheckIn(
            scannedCard?.unique_code as string,
            21,
            false,
            {
                lookupField: 'guest_id',
                context: { accreditation_point_id: 4 },
                slipPrinted: true,
            }
        );
        expect(queued.is_checked_in_today).toBe(true);

        const pending = await database.getPendingActions();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
            action_type: 'guest_checkin',
            identifier: 'EKO-MOB001',
            guest_id: 1,
            event_id: 21,
            user_id: 7,
            organizer_id: 'hakunamatata',
            recipe_version: 'schema-2',
            lookup_field: 'guest_id',
            slip_printed: 1,
        });
        expect(JSON.parse(pending[0].context_json ?? 'null')).toEqual({
            accreditation_point_id: 4,
        });
    });

    it('omits context_json when no context is supplied', async () => {
        const { database } = await loadModules();

        await database.cacheGuestList({ guests: [otherGuest] });
        await database.queueCachedCheckIn('EKO-MOB002', 21, false, {
            lookupField: 'unique_code',
        });

        const pending = await database.getPendingActions();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
            identifier: 'EKO-MOB002',
            lookup_field: 'unique_code',
            context_json: null,
            slip_printed: 0,
        });
    });
});

describe('per-stand check-in history', () => {
    it('allows offline check-ins at different stands but blocks a repeat at the same stand', async () => {
        const { database } = await loadModules();
        await database.cacheGuestList({ guests: [janeGuest] });

        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            slipPrinted: true,
        });
        await expect(
            database.queueCachedCheckIn('EKO-MOB001', 21, false, {
                lookupField: 'guest_id',
                context: { accreditation_point_id: 1 },
                stand: 'Lobby',
                slipPrinted: true,
            })
        ).rejects.toThrow(/already checked in at Lobby/);

        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 2 },
            stand: 'Car Park',
            slipPrinted: true,
        });

        const checkIns = await database.getLocalCheckIns();
        expect(checkIns).toHaveLength(2);
        expect(checkIns).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    location_name: 'Lobby',
                    card_used: 'EKO-MOB001',
                    booking_code: 'EKO-MOB001',
                }),
                expect.objectContaining({
                    location_name: 'Car Park',
                    card_used: 'EKO-MOB001',
                    booking_code: 'EKO-MOB001',
                }),
            ])
        );
        expect(await database.getLocalCheckIns('2000-01-01')).toEqual([]);
    });

    it('removes a queued check-in record when sync reports a conflict', async () => {
        const { database } = await loadModules();
        await database.cacheGuestList({ guests: [janeGuest] });
        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            slipPrinted: true,
        });
        const pending = await database.getPendingActions();
        expect(pending).toHaveLength(1);
        expect(await database.getLocalCheckIns()).toHaveLength(1);

        await database.markActionConflict(pending[0].id, 'No days left');
        expect(await database.getLocalCheckIns()).toEqual([]);
    });

    it('records an online stand check-in', async () => {
        const { database } = await loadModules();
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB001-C2',
            bookingCode: 'EKO-MOB001',
            locationName: 'Hakuna Matata',
        });
        const [record] = await database.getLocalCheckIns();
        expect(record).toMatchObject({
            location_name: 'Hakuna Matata',
            card_used: 'EKO-MOB001-C2',
            booking_code: 'EKO-MOB001',
            is_accredited: true,
        });
    });
});

describe('local meal tracking', () => {
    it('allows different meals at Lobby but blocks the same meal for the same card', async () => {
        const { database } = await loadModules();
        await database.cacheGuestList({ guests: [janeGuest] });

        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            meal: 'Breakfast',
            slipPrinted: true,
        });
        await expect(
            database.queueCachedCheckIn('EKO-MOB001', 21, false, {
                lookupField: 'guest_id',
                context: { accreditation_point_id: 1 },
                stand: 'Lobby',
                meal: 'Breakfast',
                slipPrinted: true,
            })
        ).rejects.toThrow(/already checked in for Breakfast at Lobby/);

        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            meal: 'Lunch',
            slipPrinted: true,
        });

        const pending = await database.getPendingActions();
        expect(pending.map((action) => action.meal)).toEqual([
            'Breakfast',
            'Lunch',
        ]);

        const checkIns = await database.getLocalCheckIns(undefined, 21);
        expect(checkIns).toHaveLength(2);
        expect(checkIns).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    location_name: 'Lobby',
                    meal: 'Breakfast',
                }),
                expect.objectContaining({
                    location_name: 'Lobby',
                    meal: 'Lunch',
                }),
            ])
        );

        const queuedLog = await database.getLocalQueuedCheckInLog(
            'Lobby',
            21
        );
        expect(queuedLog.map((row) => row.meal)).toEqual(
            expect.arrayContaining(['Breakfast', 'Lunch'])
        );
    });

    it('detects an existing local meal check-in for online duplicate blocking', async () => {
        const { database } = await loadModules();
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB001',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            eventId: 21,
            meal: 'Lunch',
        });

        await expect(
            database.hasLocalMealCheckIn({
                eventId: 21,
                stand: 'Lobby',
                meal: 'Lunch',
                cardUsed: 'eko-mob001',
            })
        ).resolves.toBe(true);
        await expect(
            database.hasLocalMealCheckIn({
                eventId: 21,
                stand: 'Lobby',
                meal: 'Dinner',
                cardUsed: 'EKO-MOB001',
            })
        ).resolves.toBe(false);
        await expect(
            database.hasLocalMealCheckIn({
                eventId: 22,
                stand: 'Lobby',
                meal: 'Lunch',
                cardUsed: 'EKO-MOB001',
            })
        ).resolves.toBe(false);

        // A family member card's shared booking code must not block the main
        // card's own meal check-in.
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB001-C2',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            eventId: 21,
            meal: 'Dinner',
        });
        await expect(
            database.hasLocalMealCheckIn({
                eventId: 21,
                stand: 'Lobby',
                meal: 'Dinner',
                cardUsed: 'EKO-MOB001',
            })
        ).resolves.toBe(false);
        await expect(
            database.hasLocalMealCheckIn({
                eventId: 21,
                stand: 'Lobby',
                meal: 'Dinner',
                cardUsed: 'EKO-MOB001-C2',
            })
        ).resolves.toBe(true);
    });

    it('builds report rows with legacy Unspecified meals and queued records', async () => {
        const { database } = await loadModules();
        await database.cacheGuestList({ guests: [janeGuest, otherGuest] });
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB001',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            date: '2026-12-15',
            time: '09:00',
            eventId: 21,
            meal: 'Breakfast',
        });
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB001-C2',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            date: '2026-12-15',
            time: '12:30',
            eventId: 21,
            meal: 'Lunch',
        });
        // Pre-v9 legacy row: no meal, no event binding.
        rawDb(HAKUNA_DB)
            .prepare(
                `INSERT INTO local_checkins
                 (pending_action_id, stand_key, stand_label, card_used,
                  booking_code, date, time, meal, event_id, created_at)
                 VALUES (NULL, 'lobby', 'Lobby', 'EKO-MOB002', 'EKO-MOB002',
                         '2026-12-14', '08:15', NULL, NULL, 1)`
            )
            .run();

        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            meal: 'Dinner',
            slipPrinted: true,
        });

        const rows = await database.getLocalReportCheckIns({
            eventId: 21,
            startDate: '2026-12-14',
            endDate: '2999-12-31',
        });
        expect(rows).toEqual(
            expect.arrayContaining([
                {
                    date: '2026-12-14',
                    meal: 'Unspecified',
                    guest_name: 'Bola Other',
                    booking_code: 'EKO-MOB002',
                    stand_label: 'Lobby',
                    time: '08:15',
                },
                {
                    date: '2026-12-15',
                    meal: 'Breakfast',
                    guest_name: 'Jane Buyer',
                    booking_code: 'EKO-MOB001',
                    stand_label: 'Lobby',
                    time: '09:00',
                },
                {
                    date: '2026-12-15',
                    meal: 'Lunch',
                    guest_name: 'John Member',
                    booking_code: 'EKO-MOB001',
                    stand_label: 'Lobby',
                    time: '12:30',
                },
            ])
        );
        expect(rows.some((row) => row.meal === 'Dinner')).toBe(true);

        // Legacy NULL event rows stay visible, while rows bound to another
        // event are excluded.
        await database.recordLocalCheckIn({
            cardUsed: 'EKO-MOB002',
            bookingCode: 'EKO-MOB002',
            locationName: 'Lobby',
            date: '2026-12-15',
            time: '18:30',
            eventId: 22,
            meal: 'Dinner',
        });
        const event22Rows = await database.getLocalReportCheckIns({
            eventId: 22,
            startDate: '2026-12-14',
            endDate: '2999-12-31',
        });
        expect(event22Rows).toHaveLength(2);
        expect(event22Rows[0]).toMatchObject({
            date: '2026-12-14',
            meal: 'Unspecified',
            booking_code: 'EKO-MOB002',
        });
        expect(event22Rows[1]).toMatchObject({
            date: '2026-12-15',
            meal: 'Dinner',
            booking_code: 'EKO-MOB002',
        });
    });

    it('excludes conflicted queued check-ins from reports', async () => {
        const { database } = await loadModules();
        await database.cacheGuestList({ guests: [janeGuest] });
        await database.queueCachedCheckIn('EKO-MOB001', 21, false, {
            lookupField: 'guest_id',
            context: { accreditation_point_id: 1 },
            stand: 'Lobby',
            meal: 'Lunch',
            slipPrinted: true,
        });
        const pending = await database.getPendingActions();
        await database.markActionConflict(pending[0].id, 'No days left');

        await expect(
            database.getLocalReportCheckIns({
                eventId: 21,
                startDate: '2000-01-01',
                endDate: '2999-12-31',
            })
        ).resolves.toEqual([]);
    });
});

describe('selectable context persistence', () => {
    it('persists context options and selection across module reloads', async () => {
        const { database } = await loadModules();

        await database.cacheContextOptions('accreditation_point_id', [
            { value: 4, label: 'Gate A' },
            { value: 2, label: 'Car Park B' },
        ]);
        await database.setSelectedContext('accreditation_point_id', {
            value: 4,
            label: 'Gate A',
        });

        expect(
            await database.getCachedContextOptions('accreditation_point_id')
        ).toEqual([
            { value: 4, label: 'Gate A' },
            { value: 2, label: 'Car Park B' },
        ]);
        expect(
            await database.getSelectedContext('accreditation_point_id')
        ).toEqual({ value: 4, label: 'Gate A' });
        expect(await database.getSelectedContext('unknown')).toBeNull();

        const reloaded = await loadModules();
        expect(
            await reloaded.database.getCachedContextOptions(
                'accreditation_point_id'
            )
        ).toEqual([
            { value: 4, label: 'Gate A' },
            { value: 2, label: 'Car Park B' },
        ]);
        expect(
            await reloaded.database.getSelectedContext(
                'accreditation_point_id'
            )
        ).toEqual({ value: 4, label: 'Gate A' });
    });
});
