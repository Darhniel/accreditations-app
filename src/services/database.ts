import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import {
    ActivityLog,
    CheckInReportRow,
    GuestSummary,
    MealName,
    OrganizerPassCard,
    PendingAction,
    PendingActionType,
    StaffSummary,
} from '@/types';
import { getCurrentUserId } from './current-user';
import { formatServerTime, getServerDate, isServerToday } from './serverTime';
import {
    getActiveOrganizerProfile,
    ORGANIZER_PROFILES,
    requireOrganizerProfile,
    type OrganizerProfile,
    type OrganizerProfileKey,
} from './organizerProfiles';
import {
    recipeVersionLabel,
    type RecipeContextValue,
} from './organizerRecipes';
import type { GuestLookupField } from './organizerCommon';
import {
    findTodayAccreditationEventAtStand,
    findTodayAccreditationEventForMeal,
    recipeScopesCheckInsByStand,
} from './guestMembers';
import { isMealName, isMealTrackingStand, normalizeMealDisplay } from './meals';

const dbInstances = new Map<OrganizerProfileKey, SQLite.SQLiteDatabase>();
const initPromises = new Map<
    OrganizerProfileKey,
    Promise<SQLite.SQLiteDatabase>
>();

// ==========================================
// DATABASE INITIALIZATION
// ==========================================

/**
 * Opens (once) the database belonging to a profile. Each organizer keeps its
 * own SQLite file so a switch can never mix rosters or queued scans.
 */
const openProfileDatabase = (
    key: OrganizerProfileKey
): Promise<SQLite.SQLiteDatabase> => {
    const existing = dbInstances.get(key);
    if (existing) return Promise.resolve(existing);

    // Share ONE pending initialization across all concurrent callers.
    // Opening the same DB twice at once (which the event screen does when
    // its init effect and first focus collide) crashes the Android native
    // module with a NullPointerException inside prepareAsync.
    let pending = initPromises.get(key);
    if (!pending) {
        pending = openAndMigrate(requireOrganizerProfile(key))
            .then((db) => {
                dbInstances.set(key, db);
                return db;
            })
            .catch((error) => {
                initPromises.delete(key); // allow a fresh attempt on the next call
                throw error;
            });
        initPromises.set(key, pending);
    }
    return pending;
};

export const initDatabase = async (): Promise<SQLite.SQLiteDatabase> =>
    openProfileDatabase(getActiveOrganizerProfile().key);

const tableExists = async (
    db: SQLite.SQLiteDatabase,
    table: string
): Promise<boolean> => {
    const row = await db.getFirstAsync<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
    );
    return Boolean(row);
};

/**
 * v4: the organizer roster is global (the API has no event id), so the cache
 * is no longer duplicated per app event. Guest rows gain the fields needed to
 * render the same detail sheet as the web app and to expire state at the
 * server's day boundary. The guest-only check-in queue becomes a typed action
 * queue that also covers gift collection and staff accreditation.
 */
const migrateToV4 = async (
    db: SQLite.SQLiteDatabase,
    version: number
): Promise<void> => {
    // The roster cache is disposable and its shape/scope changes in v4.
    await db.execAsync(`
        DROP TABLE IF EXISTS local_guests;
        DROP TABLE IF EXISTS local_staff;
        CREATE TABLE IF NOT EXISTS pending_actions (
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
          server_message TEXT
        );
    `);

    if (await tableExists(db, 'pending_checkins')) {
        const columns = await db.getAllAsync<{ name: string }>(
            'PRAGMA table_info(pending_checkins);'
        );
        const has = (name: string) => columns.some((column) => column.name === name);

        // Preserve unsynced scans from the v3 queue. Older databases may not
        // have every column, so missing ones are supplied as NULL.
        await db.runAsync(
            `INSERT INTO pending_actions
               (action_type, identifier, guest_id, staff_id, event_id, location_id,
                user_id, staff_name, timestamp, client_uuid, sync_status, attempts,
                last_attempt_at, server_message)
             SELECT 'guest_checkin',
                    guest_identifier,
                    NULL,
                    NULL,
                    event_id,
                    ${has('location_id') ? 'location_id' : 'NULL'},
                    ${has('user_id') ? 'user_id' : 'NULL'},
                    NULL,
                    timestamp,
                    NULL,
                    COALESCE(sync_status, 'pending'),
                    0,
                    NULL,
                    ${has('server_message') ? 'server_message' : 'NULL'}
             FROM pending_checkins`
        );
        await db.execAsync('DROP TABLE IF EXISTS pending_checkins;');
    }

    if (version < 4) {
        // No-op: kept for readability of the migration sequence.
    }
};

/**
 * v5: a queued action belongs to the organizer it was captured for, so a
 * replay can refuse to send it somewhere else, and it records the recipe
 * version it was captured under.
 */
const migratePendingActionsToV5 = async (
    db: SQLite.SQLiteDatabase,
    profile: OrganizerProfile
): Promise<void> => {
    const columns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(pending_actions);'
    );
    const has = (name: string) => columns.some((column) => column.name === name);

    if (!has('organizer_id')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN organizer_id TEXT;'
        );
    }
    if (!has('recipe_version')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN recipe_version TEXT;'
        );
    }

    // Each organizer has its own database file, so every pre-v5 row belongs to
    // the organizer that owns this file.
    await db.runAsync(
        `UPDATE pending_actions
         SET organizer_id = ?, recipe_version = ?
         WHERE organizer_id IS NULL`,
        profile.key,
        recipeVersionLabel(profile.recipe)
    );
};

/**
 * v6: organizer-specific guest context and card metadata. A non-legacy
 * organizer can expose selectable context (for example an accreditation
 * point), per-card QR tokens, and day/package state; queued actions also
 * record the lookup field and selected context they were captured with.
 */
const migratePendingActionsToV6 = async (
    db: SQLite.SQLiteDatabase
): Promise<void> => {
    const pendingColumns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(pending_actions);'
    );
    const hasPending = (name: string) =>
        pendingColumns.some((column) => column.name === name);
    if (!hasPending('lookup_field')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN lookup_field TEXT;'
        );
    }
    if (!hasPending('context_json')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN context_json TEXT;'
        );
    }

    const guestColumns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(local_guests);'
    );
    const hasGuest = (name: string) =>
        guestColumns.some((column) => column.name === name);
    const guestAdditions: [string, string][] = [
        ['cards_json', 'TEXT'],
        ['active_card_json', 'TEXT'],
        ['used_days', 'INTEGER'],
        ['remaining_days', 'INTEGER'],
        ['can_accredit', 'INTEGER'],
        ['package_type', 'TEXT'],
        ['booking_status', 'TEXT'],
        ['photo_url', 'TEXT'],
    ];
    for (const [column, type] of guestAdditions) {
        if (!hasGuest(column)) {
            await db.execAsync(
                `ALTER TABLE local_guests ADD COLUMN ${column} ${type};`
            );
        }
    }

    await db.execAsync(`
        CREATE TABLE IF NOT EXISTS context_options (
          key TEXT PRIMARY KEY,
          options_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS context_selection (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          label TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_guest_photos (
          photo_url TEXT PRIMARY KEY,
          local_uri TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
    `);
};

/**
 * v7: a check-in queued offline prints its slip at once, so it records that
 * the slip is done. Older rows keep 0 and still print when sync replays them.
 */
const migratePendingActionsToV7 = async (
    db: SQLite.SQLiteDatabase
): Promise<void> => {
    const columns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(pending_actions);'
    );
    if (!columns.some((column) => column.name === 'slip_printed')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN slip_printed INTEGER DEFAULT 0;'
        );
    }
};

/**
 * v8: per-stand check-in history. Organizers that allow repeat scans at a
 * selected accreditation point record each stand check-in here so a guest can
 * check in at Lobby and then Car Park, while a return to Lobby still shows
 * that they were already checked in there.
 */
const migrateCheckInsToV8 = async (
    db: SQLite.SQLiteDatabase
): Promise<void> => {
    await db.execAsync(`
        CREATE TABLE IF NOT EXISTS local_checkins (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pending_action_id INTEGER,
          stand_key TEXT NOT NULL,
          stand_label TEXT NOT NULL,
          card_used TEXT,
          booking_code TEXT,
          date TEXT NOT NULL,
          time TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_checkins_date
          ON local_checkins(date);
        CREATE INDEX IF NOT EXISTS idx_local_checkins_pending
          ON local_checkins(pending_action_id);
    `);
};

/**
 * v9: local meal tracking and report event binding. Existing rows keep NULL
 * meal (reported as Unspecified) and NULL event_id (treated as the active
 * event), so pre-v9 check-ins remain visible without inventing meal data.
 */
const migrateCheckInsToV9 = async (
    db: SQLite.SQLiteDatabase
): Promise<void> => {
    const pendingColumns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(pending_actions);'
    );
    if (!pendingColumns.some((column) => column.name === 'meal')) {
        await db.execAsync(
            'ALTER TABLE pending_actions ADD COLUMN meal TEXT;'
        );
    }

    const checkInColumns = await db.getAllAsync<{ name: string }>(
        'PRAGMA table_info(local_checkins);'
    );
    const hasCheckIn = (name: string) =>
        checkInColumns.some((column) => column.name === name);
    if (!hasCheckIn('meal')) {
        await db.execAsync('ALTER TABLE local_checkins ADD COLUMN meal TEXT;');
    }
    if (!hasCheckIn('event_id')) {
        await db.execAsync(
            'ALTER TABLE local_checkins ADD COLUMN event_id INTEGER;'
        );
    }
    await db.execAsync(`
        CREATE INDEX IF NOT EXISTS idx_local_checkins_event
          ON local_checkins(event_id, date);
    `);
};

const openAndMigrate = async (
    profile: OrganizerProfile
): Promise<SQLite.SQLiteDatabase> => {
    const db = await SQLite.openDatabaseAsync(profile.databaseName);

    const schema = await db.getFirstAsync<{ user_version: number }>(
        'PRAGMA user_version;'
    );
    const version = schema?.user_version ?? 0;

    if (version > 0 && version < 4) {
        await migrateToV4(db, version);
    }

    await db.execAsync(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS local_guests (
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
      last_synced INTEGER,
      cards_json TEXT,
      active_card_json TEXT,
      used_days INTEGER,
      remaining_days INTEGER,
      can_accredit INTEGER,
      package_type TEXT,
      booking_status TEXT,
      photo_url TEXT
    );

    CREATE TABLE IF NOT EXISTS local_staff (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      unique_code TEXT NOT NULL,
      is_accredited INTEGER DEFAULT 0,
      accredited_at TEXT,
      name_provided INTEGER DEFAULT 0,
      last_synced INTEGER
    );

    CREATE TABLE IF NOT EXISTS pending_actions (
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
      recipe_version TEXT,
      lookup_field TEXT,
      context_json TEXT,
      slip_printed INTEGER DEFAULT 0,
      meal TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_guests_ticket ON local_guests(unique_code);
    CREATE INDEX IF NOT EXISTS idx_guests_names ON local_guests(names);
    CREATE INDEX IF NOT EXISTS idx_guests_email ON local_guests(email);
    CREATE INDEX IF NOT EXISTS idx_guests_phone ON local_guests(phone);
    CREATE INDEX IF NOT EXISTS idx_staff_code ON local_staff(unique_code);
    CREATE INDEX IF NOT EXISTS idx_actions_status ON pending_actions(sync_status);
    CREATE INDEX IF NOT EXISTS idx_actions_user ON pending_actions(user_id, sync_status);
    CREATE INDEX IF NOT EXISTS idx_actions_event ON pending_actions(event_id, sync_status);
  `);

    await migratePendingActionsToV5(db, profile);
    await migratePendingActionsToV6(db);
    await migratePendingActionsToV7(db);
    await migrateCheckInsToV8(db);
    await migrateCheckInsToV9(db);
    await db.execAsync('PRAGMA user_version = 9;');

    return db;
};

// Every operation goes through the shared, promise-memoized initializer —
// at most one openDatabaseAsync exists per app session.
const getDb = (): Promise<SQLite.SQLiteDatabase> => initDatabase();

type TransactionDatabase = Pick<
    SQLite.SQLiteDatabase,
    'runAsync' | 'getFirstAsync' | 'getAllAsync' | 'prepareAsync'
>;

let writeQueue: Promise<void> = Promise.resolve();

async function serializeDatabaseWrite<T>(write: () => Promise<T>): Promise<T> {
    const previousWrite = writeQueue;
    let release!: () => void;
    writeQueue = new Promise<void>((resolve) => {
        release = resolve;
    });

    await previousWrite;
    try {
        return await write();
    } finally {
        release();
    }
}

/**
 * Runs a profile switch after every queued SQLite write has finished and blocks
 * new writes until it completes. Every write therefore sees the profile it was
 * queued under, and the switch itself sees a quiet database.
 */
export const runProfileSwitch = <T>(
    work: () => Promise<T>
): Promise<T> => serializeDatabaseWrite(work);

async function withDatabaseTransaction<T>(
    work: (transaction: TransactionDatabase) => Promise<T>
): Promise<T> {
    return serializeDatabaseWrite(async () => {
        const db = await getDb();
        let result!: T;

        if (Platform.OS === 'web') {
            await db.withTransactionAsync(async () => {
                result = await work(db);
            });
        } else {
            await db.withExclusiveTransactionAsync(async (transaction) => {
                result = await work(transaction);
            });
        }

        return result;
    });
}

// ==========================================
// ROW MAPPING
// ==========================================

interface GuestRow {
    id: number;
    names: string;
    ticket_number: string;
    unique_code: string;
    email: string | null;
    phone: string | null;
    age_band: string | null;
    sex: string | null;
    location: string | null;
    category_name: string | null;
    category_color: string | null;
    is_checked_in: number;
    accredited_date: string | null;
    accredited_time: string | null;
    has_gift: number;
    gift_date: string | null;
    gift_time: string | null;
    last_synced: number | null;
    cards_json: string | null;
    active_card_json: string | null;
    used_days: number | null;
    remaining_days: number | null;
    can_accredit: number | null;
    package_type: string | null;
    booking_status: string | null;
    photo_url: string | null;
}

interface StaffRow {
    id: number;
    name: string;
    email: string | null;
    unique_code: string;
    is_accredited: number;
    accredited_at: string | null;
    name_provided: number;
    last_synced: number | null;
}

const parseJsonCards = (value: string | null): OrganizerPassCard[] | undefined => {
    if (!value) return undefined;
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? (parsed as OrganizerPassCard[]) : undefined;
    } catch {
        return undefined;
    }
};

const parseJsonCard = (value: string | null): OrganizerPassCard | null => {
    if (!value) return null;
    try {
        const parsed: unknown = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as OrganizerPassCard)
            : null;
    } catch {
        return null;
    }
};

const cardsForRow = (row: GuestRow): OrganizerPassCard[] => {
    const cards = parseJsonCards(row.cards_json) ?? [];
    const active = parseJsonCard(row.active_card_json);
    return active && !cards.some((card) => card.token === active.token)
        ? [...cards, active]
        : cards;
};

const findCardByToken = (
    cards: OrganizerPassCard[],
    token: string
): OrganizerPassCard | null => {
    const needle = token.trim().toLowerCase();
    return (
        cards.find((card) => card.token.trim().toLowerCase() === needle) ??
        null
    );
};

const guestRowToSummary = (row: GuestRow): GuestSummary => {
    // Daily organizers expire state at the server's day boundary. Lifetime
    // organizers accredit a guest once, so an older date still counts.
    const lifetime =
        getActiveOrganizerProfile().accreditationScope === 'lifetime';
    const checkedIn =
        Boolean(row.is_checked_in) &&
        (lifetime || isServerToday(row.accredited_date));
    const giftCollected =
        Boolean(row.has_gift) &&
        (lifetime || isServerToday(row.gift_date));

    return {
        id: row.id,
        names: row.names,
        ticket_number: row.ticket_number,
        unique_code: row.unique_code,
        email: row.email ?? undefined,
        phone: row.phone ?? undefined,
        age_band: row.age_band ?? undefined,
        sex: row.sex ?? undefined,
        location: row.location ?? undefined,
        category_name: row.category_name ?? '',
        category_color: row.category_color ?? '#6B7280',
        is_checked_in_today: checkedIn,
        has_received_gift_today: giftCollected,
        accredited_today: checkedIn
            ? { date: row.accredited_date as string, time: row.accredited_time ?? '' }
            : null,
        gift_today: giftCollected
            ? { date: row.gift_date as string, time: row.gift_time ?? '' }
            : null,
        cards: parseJsonCards(row.cards_json),
        active_card: parseJsonCard(row.active_card_json),
        used_days: row.used_days ?? undefined,
        remaining_days: row.remaining_days ?? undefined,
        can_accredit:
            row.can_accredit === null || row.can_accredit === undefined
                ? undefined
                : Boolean(row.can_accredit),
        package_type: row.package_type ?? undefined,
        booking_status: row.booking_status ?? undefined,
        photo_url: row.photo_url ?? undefined,
    };
};

const staffRowToSummary = (row: StaffRow): StaffSummary => ({
    id: row.id,
    name: row.name,
    email: row.email ?? undefined,
    unique_code: row.unique_code,
    is_accredited: Boolean(row.is_accredited),
    accredited_at: row.accredited_at,
    name_provided: Boolean(row.name_provided),
});

interface CacheableGuest {
    id: number;
    name?: string;
    names?: string;
    unique_code?: string;
    ticket_number?: string;
    email?: string;
    phone?: string;
    age_band?: string;
    sex?: string;
    location?: string;
    is_accredited_today?: boolean;
    is_checked_in_today?: boolean;
    accredited_today?: { date: string; time: string } | null;
    has_received_gift_today?: boolean;
    gift_today?: { date: string; time: string } | null;
    cards?: OrganizerPassCard[];
    active_card?: OrganizerPassCard | null;
    used_days?: number;
    remaining_days?: number;
    can_accredit?: boolean;
    package_type?: string;
    booking_status?: string;
    photo_url?: string;
}

interface CacheableStaff {
    id: number;
    name: string;
    email?: string;
    unique_code: string;
    is_accredited?: boolean;
    accredited_at?: string | null;
    name_provided?: boolean;
}

const toCacheableGuest = (value: unknown): CacheableGuest => {
    if (!value || typeof value !== 'object') {
        throw new Error('The guest list contains an invalid entry.');
    }
    const row = value as Record<string, unknown>;
    const code = row.unique_code ?? row.ticket_number;
    if (typeof row.id !== 'number' || typeof code !== 'string') {
        throw new Error('The guest list contains an invalid entry.');
    }
    return row as unknown as CacheableGuest;
};

const toCacheableStaff = (value: unknown): CacheableStaff => {
    if (!value || typeof value !== 'object') {
        throw new Error('The staff list contains an invalid entry.');
    }
    const row = value as Record<string, unknown>;
    if (typeof row.id !== 'number' || typeof row.unique_code !== 'string') {
        throw new Error('The staff list contains an invalid entry.');
    }
    return row as unknown as CacheableStaff;
};

// ==========================================
// ROSTER CACHE OPERATIONS
// ==========================================

const PENDING_GUEST_SQL = `
    SELECT action_type, identifier
    FROM pending_actions
    WHERE sync_status = 'pending'
      AND action_type IN ('guest_checkin', 'guest_gift')
`;

export const cacheGuestList = async (
    guestsResponse: unknown
): Promise<void> => {
    const now = Date.now();

    const response =
        guestsResponse && typeof guestsResponse === 'object'
            ? (guestsResponse as Record<string, unknown>)
            : null;
    const guestArray = Array.isArray(guestsResponse)
        ? guestsResponse
        : (response?.guests || response?.results || response?.data);

    if (!Array.isArray(guestArray)) {
        throw new Error('Cannot cache guests: the guest list response is invalid.');
    }
    const guests = guestArray.map(toCacheableGuest);
    const today = getServerDate(now);

    await withDatabaseTransaction(async (transaction) => {
        const pending = await transaction.getAllAsync<{
            action_type: string;
            identifier: string;
        }>(PENDING_GUEST_SQL);
        const pendingCheckIns = new Set(
            pending
                .filter((item) => item.action_type === 'guest_checkin')
                .map((item) => item.identifier.toLowerCase())
        );
        const pendingGifts = new Set(
            pending
                .filter((item) => item.action_type === 'guest_gift')
                .map((item) => item.identifier.toLowerCase())
        );

        await transaction.runAsync('DELETE FROM local_guests;');

        const statement = await transaction.prepareAsync(
            `INSERT OR REPLACE INTO local_guests
             (id, names, ticket_number, unique_code, email, phone, age_band, sex,
              location, category_name, category_color, is_checked_in,
              accredited_date, accredited_time, has_gift, gift_date, gift_time,
              last_synced, cards_json, active_card_json, used_days,
              remaining_days, can_accredit, package_type, booking_status,
              photo_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        try {
            for (const row of guests) {
                const code = String(row.unique_code ?? row.ticket_number);
                const lowerCode = code.toLowerCase();
                const checkedIn =
                    Boolean(
                        row.is_accredited_today ??
                            row.is_checked_in_today ??
                            false
                    ) || pendingCheckIns.has(lowerCode);
                const giftCollected =
                    Boolean(row.has_received_gift_today ?? false) ||
                    pendingGifts.has(lowerCode);

                await statement.executeAsync([
                    row.id,
                    String(row.names || row.name || 'Unknown Guest'),
                    code,
                    code,
                    row.email ?? null,
                    row.phone ?? null,
                    row.age_band ?? null,
                    row.sex ?? null,
                    row.location ?? null,
                    null,
                    null,
                    checkedIn ? 1 : 0,
                    checkedIn ? row.accredited_today?.date ?? today : null,
                    checkedIn ? row.accredited_today?.time ?? null : null,
                    giftCollected ? 1 : 0,
                    giftCollected ? row.gift_today?.date ?? today : null,
                    giftCollected ? row.gift_today?.time ?? null : null,
                    now,
                    Array.isArray(row.cards) ? JSON.stringify(row.cards) : null,
                    row.active_card ? JSON.stringify(row.active_card) : null,
                    row.used_days ?? null,
                    row.remaining_days ?? null,
                    row.can_accredit === undefined
                        ? null
                        : row.can_accredit
                          ? 1
                          : 0,
                    row.package_type ?? null,
                    row.booking_status ?? null,
                    row.photo_url ?? null,
                ]);
            }
        } finally {
            await statement.finalizeAsync();
        }
    });
};

export const cacheStaffList = async (
    staffResponse: unknown
): Promise<void> => {
    const now = Date.now();
    const response =
        staffResponse && typeof staffResponse === 'object'
            ? (staffResponse as Record<string, unknown>)
            : null;
    const staffArray = Array.isArray(staffResponse)
        ? staffResponse
        : (response?.staff || response?.results || response?.data);

    if (!Array.isArray(staffArray)) {
        throw new Error('Cannot cache staff: the staff list response is invalid.');
    }
    const staff = staffArray.map(toCacheableStaff);

    await withDatabaseTransaction(async (transaction) => {
        const pending = await transaction.getAllAsync<{
            identifier: string;
        }>(
            `SELECT identifier FROM pending_actions
             WHERE sync_status = 'pending' AND action_type = 'staff_checkin'`
        );
        const pendingCodes = new Set(
            pending.map((item) => item.identifier.toLowerCase())
        );

        await transaction.runAsync('DELETE FROM local_staff;');

        const statement = await transaction.prepareAsync(
            `INSERT OR REPLACE INTO local_staff
             (id, name, email, unique_code, is_accredited, accredited_at,
              name_provided, last_synced)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );

        try {
            for (const row of staff) {
                const accredited =
                    Boolean(row.is_accredited) ||
                    pendingCodes.has(row.unique_code.toLowerCase());
                await statement.executeAsync([
                    row.id,
                    row.name,
                    row.email ?? null,
                    row.unique_code,
                    accredited ? 1 : 0,
                    accredited
                        ? row.accredited_at ??
                          `${getServerDate(now)} ${formatServerTime(now)}`
                        : null,
                    row.name_provided ? 1 : 0,
                    now,
                ]);
            }
        } finally {
            await statement.finalizeAsync();
        }
    });
};

/** Upsert a single guest after a lookup/action, preserving local state. */
export const cacheGuest = async (guest: CacheableGuest): Promise<void> => {
    const now = Date.now();
    const today = getServerDate(now);
    const code = String(guest.unique_code ?? guest.ticket_number ?? '');
    if (!code) return;

    const checkedIn = Boolean(
        guest.is_accredited_today ?? guest.is_checked_in_today ?? false
    );
    const giftCollected = Boolean(guest.has_received_gift_today ?? false);

    await withDatabaseTransaction(async (transaction) => {
        const existing = await transaction.getFirstAsync<GuestRow>(
            'SELECT * FROM local_guests WHERE unique_code = ? COLLATE NOCASE LIMIT 1',
            code
        );

        // Do not downgrade optimistic state that is waiting in the queue.
        const pending = await transaction.getAllAsync<{
            action_type: string;
        }>(
            `SELECT action_type FROM pending_actions
             WHERE sync_status = 'pending' AND identifier = ? COLLATE NOCASE`,
            code
        );
        const pendingTypes = new Set(pending.map((item) => item.action_type));
        const isCheckedIn =
            checkedIn || pendingTypes.has('guest_checkin');
        const hasGift =
            giftCollected || pendingTypes.has('guest_gift') ||
            Boolean(existing && guestRowToSummary(existing).has_received_gift_today);

        const existingCards = parseJsonCards(existing?.cards_json ?? null);
        const existingActiveCard = parseJsonCard(
            existing?.active_card_json ?? null
        );
        const cards = guest.cards ?? existingCards;
        const activeCard = guest.active_card ?? existingActiveCard;
        const usedDays = guest.used_days ?? existing?.used_days ?? null;
        const remainingDays =
            guest.remaining_days ?? existing?.remaining_days ?? null;
        const canAccredit =
            guest.can_accredit === undefined
                ? (existing?.can_accredit ?? null)
                : guest.can_accredit
                  ? 1
                  : 0;
        const packageType =
            guest.package_type ?? existing?.package_type ?? null;
        const bookingStatus =
            guest.booking_status ?? existing?.booking_status ?? null;
        const photoUrl = guest.photo_url ?? existing?.photo_url ?? null;

        await transaction.runAsync(
            `INSERT OR REPLACE INTO local_guests
             (id, names, ticket_number, unique_code, email, phone, age_band, sex,
              location, category_name, category_color, is_checked_in,
              accredited_date, accredited_time, has_gift, gift_date, gift_time,
              last_synced, cards_json, active_card_json, used_days,
              remaining_days, can_accredit, package_type, booking_status,
              photo_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                guest.id,
                String(guest.names || guest.name || 'Unknown Guest'),
                code,
                code,
                guest.email ?? existing?.email ?? null,
                guest.phone ?? existing?.phone ?? null,
                guest.age_band ?? existing?.age_band ?? null,
                guest.sex ?? existing?.sex ?? null,
                guest.location ?? existing?.location ?? null,
                existing?.category_name ?? null,
                existing?.category_color ?? null,
                isCheckedIn ? 1 : 0,
                isCheckedIn
                    ? guest.accredited_today?.date ??
                      existing?.accredited_date ??
                      today
                    : null,
                isCheckedIn
                    ? guest.accredited_today?.time ?? existing?.accredited_time ?? null
                    : null,
                hasGift ? 1 : 0,
                hasGift
                    ? guest.gift_today?.date ?? existing?.gift_date ?? today
                    : null,
                hasGift ? guest.gift_today?.time ?? existing?.gift_time ?? null : null,
                now,
                cards ? JSON.stringify(cards) : null,
                activeCard ? JSON.stringify(activeCard) : null,
                usedDays,
                remainingDays,
                canAccredit,
                packageType,
                bookingStatus,
                photoUrl,
            ]
        );
    });
};

export const cacheStaff = async (staff: CacheableStaff): Promise<void> => {
    const now = Date.now();
    await withDatabaseTransaction(async (transaction) => {
        const existing = await transaction.getFirstAsync<StaffRow>(
            'SELECT * FROM local_staff WHERE unique_code = ? COLLATE NOCASE LIMIT 1',
            staff.unique_code
        );
        const pending = await transaction.getFirstAsync<{ id: number }>(
            `SELECT id FROM pending_actions
             WHERE sync_status = 'pending' AND action_type = 'staff_checkin'
               AND identifier = ? COLLATE NOCASE LIMIT 1`,
            staff.unique_code
        );
        const accredited =
            Boolean(staff.is_accredited) || Boolean(pending) ||
            Boolean(existing?.is_accredited);

        await transaction.runAsync(
            `INSERT OR REPLACE INTO local_staff
             (id, name, email, unique_code, is_accredited, accredited_at,
              name_provided, last_synced)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                staff.id,
                staff.name,
                staff.email ?? existing?.email ?? null,
                staff.unique_code,
                accredited ? 1 : 0,
                accredited
                    ? staff.accredited_at ??
                      existing?.accredited_at ??
                      `${getServerDate(now)} ${formatServerTime(now)}`
                    : null,
                staff.name_provided || (existing?.name_provided ?? 0) ? 1 : 0,
                now,
            ]
        );
    });
};

export const searchLocalGuests = async (query: string): Promise<GuestSummary[]> => {
    const db = await getDb();
    const like = `%${query}%`;
    const results = await db.getAllAsync<GuestRow>(
        `SELECT * FROM local_guests
         WHERE names LIKE ? OR unique_code LIKE ?
            OR email LIKE ? OR phone LIKE ?
            OR ticket_number LIKE ? OR cards_json LIKE ?
         ORDER BY names ASC
         LIMIT 20`,
        like,
        like,
        like,
        like,
        like,
        like
    );
    return results.map(guestRowToSummary);
};

export const getCachedGuestCount = async (): Promise<number> => {
    const db = await getDb();
    const result = await db.getFirstAsync<{ count: number }>(
        'SELECT COUNT(*) AS count FROM local_guests'
    );
    return result?.count ?? 0;
};

export const getCachedStaffCount = async (): Promise<number> => {
    const db = await getDb();
    const result = await db.getFirstAsync<{ count: number }>(
        'SELECT COUNT(*) AS count FROM local_staff'
    );
    return result?.count ?? 0;
};

export const cacheGuestPhotoFiles = async (
    photos: readonly { photoUrl: string; localUri: string }[]
): Promise<void> => {
    if (photos.length === 0) return;
    const updatedAt = Date.now();
    await withDatabaseTransaction(async (transaction) => {
        const statement = await transaction.prepareAsync(
            `INSERT OR REPLACE INTO local_guest_photos
             (photo_url, local_uri, updated_at)
             VALUES (?, ?, ?)`
        );
        try {
            for (const photo of photos) {
                await statement.executeAsync([
                    photo.photoUrl,
                    photo.localUri,
                    updatedAt,
                ]);
            }
        } finally {
            await statement.finalizeAsync();
        }
    });
};

export const getCachedGuestPhotoUri = async (
    photoUrl: string
): Promise<string | null> => {
    const db = await getDb();
    const result = await db.getFirstAsync<{ local_uri: string }>(
        'SELECT local_uri FROM local_guest_photos WHERE photo_url = ? LIMIT 1',
        photoUrl
    );
    return result?.local_uri ?? null;
};

export const findLocalGuestByTicket = async (
    ticketNumber: string
): Promise<GuestSummary | null> => {
    const db = await getDb();
    const normalized = ticketNumber.trim();
    if (!normalized) return null;
    const needle = normalized.toLowerCase();
    const likeNeedle = `%${normalized.replace(/[\\%_]/g, '\\$&')}%`;
    const candidates = await db.getAllAsync<GuestRow>(
        `SELECT * FROM local_guests
         WHERE unique_code = ? COLLATE NOCASE
            OR ticket_number = ? COLLATE NOCASE
            OR cards_json LIKE ? ESCAPE '\\'
            OR active_card_json LIKE ? ESCAPE '\\'
         LIMIT 50`,
        normalized,
        normalized,
        likeNeedle,
        likeNeedle
    );
    if (candidates.length === 0) return null;

    // A scanned code can be the guest's booking code or any of its per-card
    // QR tokens. Prefer an exact token match so multi-card guests select the
    // right card's day/type metadata offline.
    for (const candidate of candidates) {
        const summary = guestRowToSummary(candidate);
        const cards = [
            ...(summary.cards ?? []),
            ...(summary.active_card ? [summary.active_card] : []),
        ];
        const matched = cards.find(
            (card) => card.token.trim().toLowerCase() === needle
        );
        if (matched) {
            return { ...summary, active_card: matched };
        }
    }
    for (const candidate of candidates) {
        const summary = guestRowToSummary(candidate);
        if (
            summary.unique_code?.trim().toLowerCase() === needle ||
            summary.ticket_number.trim().toLowerCase() === needle
        ) {
            return summary;
        }
    }
    return null;
};

export const findLocalStaffByCode = async (
    uniqueCode: string
): Promise<StaffSummary | null> => {
    const db = await getDb();
    const staff = await db.getFirstAsync<StaffRow>(
        'SELECT * FROM local_staff WHERE unique_code = ? COLLATE NOCASE LIMIT 1',
        uniqueCode
    );
    return staff ? staffRowToSummary(staff) : null;
};

export const getLocalActivityLog = async (): Promise<ActivityLog[]> => {
    const db = await getDb();
    const lifetime =
        getActiveOrganizerProfile().accreditationScope === 'lifetime';
    const rows = lifetime
        ? await db.getAllAsync<GuestRow>(
            `SELECT * FROM local_guests
             WHERE is_checked_in = 1
             ORDER BY accredited_date DESC, accredited_time DESC
             LIMIT 200`
        )
        : await db.getAllAsync<GuestRow>(
            `SELECT * FROM local_guests
             WHERE is_checked_in = 1 AND accredited_date = ?
             ORDER BY accredited_time DESC
             LIMIT 200`,
            getServerDate()
        );
    return rows.map((row) => ({
        id: row.id,
        guest_name: row.names,
        category_name: row.category_name ?? '',
        verified_by_name: null,
        location_name: null,
        date: row.accredited_date ?? getServerDate(),
        time: row.accredited_time ?? '',
        is_accredited: true,
    }));
};

export const getRosterLastSynced = async (): Promise<number | null> => {
    const db = await getDb();
    const result = await db.getFirstAsync<{ last_synced: number | null }>(
        'SELECT MAX(last_synced) AS last_synced FROM local_guests'
    );
    return result?.last_synced || null;
};

// ==========================================
// SELECTABLE CONTEXT (e.g. accreditation point)
// ==========================================

export const cacheContextOptions = async (
    key: string,
    options: RecipeContextValue[]
): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `INSERT OR REPLACE INTO context_options
             (key, options_json, updated_at)
             VALUES (?, ?, ?)`,
            key,
            JSON.stringify(options),
            Date.now()
        );
    });
};

export const getCachedContextOptions = async (
    key: string
): Promise<RecipeContextValue[]> => {
    const db = await getDb();
    const row = await db.getFirstAsync<{ options_json: string }>(
        'SELECT options_json FROM context_options WHERE key = ? LIMIT 1',
        key
    );
    if (!row) return [];
    try {
        const parsed: unknown = JSON.parse(row.options_json);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (item): item is RecipeContextValue =>
                Boolean(item) &&
                typeof item === 'object' &&
                (typeof (item as RecipeContextValue).value === 'string' ||
                    typeof (item as RecipeContextValue).value === 'number') &&
                typeof (item as RecipeContextValue).label === 'string'
        );
    } catch {
        return [];
    }
};

export const setSelectedContext = async (
    key: string,
    option: RecipeContextValue
): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `INSERT OR REPLACE INTO context_selection
             (key, value_json, label, updated_at)
             VALUES (?, ?, ?, ?)`,
            key,
            JSON.stringify(option.value),
            option.label,
            Date.now()
        );
    });
};

export const getSelectedContext = async (
    key: string
): Promise<RecipeContextValue | null> => {
    const db = await getDb();
    const row = await db.getFirstAsync<{
        value_json: string;
        label: string | null;
    }>(
        'SELECT value_json, label FROM context_selection WHERE key = ? LIMIT 1',
        key
    );
    if (!row) return null;
    try {
        const value: unknown = JSON.parse(row.value_json);
        if (typeof value !== 'string' && typeof value !== 'number') {
            return null;
        }
        return { value, label: row.label ?? String(value) };
    } catch {
        return null;
    }
};

// ==========================================
// LOCAL STATE MUTATIONS
// ==========================================

export const markLocalGuestCheckedIn = async (
    guestId: number
): Promise<void> => {
    const now = Date.now();
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `UPDATE local_guests
             SET is_checked_in = 1, accredited_date = ?, accredited_time = ?
             WHERE id = ?`,
            getServerDate(now),
            formatServerTime(now),
            guestId
        );
    });
};

export const markLocalGuestGiftCollected = async (
    guestId: number
): Promise<void> => {
    const now = Date.now();
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `UPDATE local_guests
             SET has_gift = 1, gift_date = ?, gift_time = ?
             WHERE id = ?`,
            getServerDate(now),
            formatServerTime(now),
            guestId
        );
    });
};

export const markLocalStaffAccredited = async (
    staffId: number
): Promise<void> => {
    const now = Date.now();
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `UPDATE local_staff
             SET is_accredited = 1, accredited_at = ?
             WHERE id = ?`,
            `${getServerDate(now)} ${formatServerTime(now)}`,
            staffId
        );
    });
};

// ==========================================
// ACTION QUEUE OPERATIONS
// ==========================================

const createClientUuid = (): string =>
    `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const findCachedGuestForAction = async (
    transaction: TransactionDatabase,
    identifier: string,
    allowNameMatch: boolean
): Promise<GuestRow> => {
    const normalized = identifier.trim();
    const needle = normalized.toLowerCase();
    const escaped = normalized.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    const candidates = await transaction.getAllAsync<GuestRow>(
        `SELECT * FROM local_guests
         WHERE unique_code = ? COLLATE NOCASE
            OR ticket_number = ? COLLATE NOCASE
            OR cards_json LIKE ? ESCAPE '\\'
            OR active_card_json LIKE ? ESCAPE '\\'
         LIMIT 50`,
        normalized,
        normalized,
        like,
        like
    );

    const exact = candidates.filter(
        (candidate) =>
            candidate.unique_code.trim().toLowerCase() === needle ||
            candidate.ticket_number.trim().toLowerCase() === needle
    );
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
        throw new Error(
            'More than one cached guest matches this value. Scan the guest QR code or use the exact unique code.'
        );
    }

    const byCard = candidates.find((candidate) =>
        Boolean(findCardByToken(cardsForRow(candidate), needle))
    );
    if (byCard) return byCard;

    if (allowNameMatch) {
        const nameMatches = await transaction.getAllAsync<GuestRow>(
            `SELECT * FROM local_guests
             WHERE names = ? COLLATE NOCASE
             LIMIT 2`,
            normalized
        );
        if (nameMatches.length === 1) return nameMatches[0];
        if (nameMatches.length > 1) {
            throw new Error(
                'More than one cached guest matches this value. Scan the guest QR code or use the exact unique code.'
            );
        }
    }

    throw new Error(
        "Guest not found in this device's cached roster. Connect to the internet and refresh the event before scanning offline."
    );
};

const insertPendingAction = async (
    transaction: TransactionDatabase,
    action: {
        actionType: PendingActionType;
        identifier: string;
        guestId?: number | null;
        staffId?: number | null;
        eventId: number;
        locationId?: number | null;
        staffName?: string | null;
        lookupField?: GuestLookupField | null;
        context?: Record<string, unknown> | null;
        slipPrinted?: boolean;
        meal?: MealName | null;
    }
): Promise<number> => {
    const userId = await getCurrentUserId();
    const profile = getActiveOrganizerProfile();
    const hasContext =
        action.context && Object.keys(action.context).length > 0;
    await transaction.runAsync(
        `INSERT INTO pending_actions
         (action_type, identifier, guest_id, staff_id, event_id, location_id,
          user_id, staff_name, timestamp, client_uuid, sync_status, attempts,
          organizer_id, recipe_version, lookup_field, context_json,
          slip_printed, meal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`,
        action.actionType,
        action.identifier,
        action.guestId ?? null,
        action.staffId ?? null,
        action.eventId,
        action.locationId ?? null,
        userId,
        action.staffName ?? null,
        Date.now(),
        createClientUuid(),
        profile.key,
        recipeVersionLabel(profile.recipe),
        action.lookupField ?? null,
        hasContext ? JSON.stringify(action.context) : null,
        action.slipPrinted ? 1 : 0,
        action.meal ?? null
    );
    const inserted = await transaction.getFirstAsync<{ id: number }>(
        'SELECT last_insert_rowid() AS id'
    );
    return inserted?.id ?? 0;
};

export interface QueueCheckInOptions {
    lookupField?: GuestLookupField;
    context?: Record<string, unknown>;
    /** Selected family member card token, when accrediting one member. */
    cardToken?: string;
    /** True when the app prints the slip now, so replay must not print it. */
    slipPrinted?: boolean;
    /** Terminal stand selected for this check-in (accreditation point label). */
    stand?: string | null;
    /** Meal selected for a meal-service stand check-in. */
    meal?: MealName | null;
}

interface LocalCheckInRow {
    id: number;
    pending_action_id: number | null;
    stand_key: string;
    stand_label: string;
    card_used: string | null;
    booking_code: string | null;
    date: string;
    time: string | null;
    meal: string | null;
    event_id: number | null;
    created_at: number;
}

const normalizeStandKey = (value: string): string =>
    value.trim().toLowerCase().replace(/\s+/g, ' ');

const localCheckInRowToActivity = (row: LocalCheckInRow): ActivityLog => ({
    id: -Math.abs(row.id),
    guest_name: '',
    category_name: '',
    verified_by_name: null,
    location_name: row.stand_label,
    date: row.date,
    time: row.time ?? '',
    is_accredited: true,
    meal: normalizeMealDisplay(row.meal),
    ...(row.booking_code ? { booking_code: row.booking_code } : {}),
    ...(row.card_used ? { card_used: row.card_used } : {}),
});

/** Records a check-in at a stand for per-location status and local reports. */
export const recordLocalCheckIn = async (input: {
    cardUsed?: string | null;
    bookingCode?: string | null;
    locationName: string;
    date?: string;
    time?: string;
    eventId?: number | null;
    meal?: MealName | null;
}): Promise<void> => {
    if (!recipeScopesCheckInsByStand()) return;
    const locationName = input.locationName.trim();
    if (!locationName) return;
    const now = Date.now();
    const meal =
        input.meal && isMealName(input.meal) && isMealTrackingStand(locationName)
            ? input.meal
            : null;
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `INSERT INTO local_checkins
             (pending_action_id, stand_key, stand_label, card_used,
              booking_code, date, time, meal, event_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            null,
            normalizeStandKey(locationName),
            locationName,
            input.cardUsed?.trim() || null,
            input.bookingCode?.trim() || null,
            input.date ?? getServerDate(now),
            input.time ?? formatServerTime(now),
            meal,
            input.eventId ?? null,
            now
        );
    });
};

/** Today's locally recorded stand check-ins for the active organizer. */
export const getLocalCheckIns = async (
    date: string = getServerDate(),
    eventId?: number | null
): Promise<ActivityLog[]> => {
    const db = await getDb();
    const rows =
        typeof eventId === 'number'
            ? await db.getAllAsync<LocalCheckInRow>(
                `SELECT * FROM local_checkins
                 WHERE date = ? AND (event_id = ? OR event_id IS NULL)
                 ORDER BY created_at DESC, id DESC`,
                date,
                eventId
            )
            : await db.getAllAsync<LocalCheckInRow>(
                `SELECT * FROM local_checkins
                 WHERE date = ?
                 ORDER BY created_at DESC, id DESC`,
                date
            );
    return rows.map(localCheckInRowToActivity);
};

export const queueCachedCheckIn = async (
    identifier: string,
    eventId: number,
    allowNameMatch = true,
    options: QueueCheckInOptions = {}
): Promise<GuestSummary> => {
    const now = Date.now();
    return withDatabaseTransaction(async (transaction) => {
        const guest = await findCachedGuestForAction(
            transaction,
            identifier,
            allowNameMatch
        );
        const cardToken = options.cardToken?.trim() || null;
        const guestSummary = guestRowToSummary(guest);
        const card = cardToken
            ? findCardByToken(cardsForRow(guest), cardToken)
            : null;
        const standLabel = options.stand?.trim() || null;
        const standScoped = Boolean(standLabel) && recipeScopesCheckInsByStand();
        const standKey = standLabel ? normalizeStandKey(standLabel) : null;
        // Meals are only recorded at the recipe's configured meal stand.
        const meal =
            options.meal &&
            isMealName(options.meal) &&
            standLabel &&
            isMealTrackingStand(standLabel)
                ? options.meal
                : null;
        const storedIdentifier =
            cardToken ??
            (options.lookupField === 'guest_id'
                ? guest.unique_code
                : identifier.trim());
        const alreadyMessage =
            standScoped && standLabel
                ? meal
                    ? `This guest is already checked in for ${meal} at ${standLabel} or has a pending offline check-in there.`
                    : `This guest is already checked in at ${standLabel} or has a pending offline check-in there.`
                : 'This guest is already checked in or has a pending offline check-in.';

        if (standScoped && standLabel && standKey) {
            const todayRows = await transaction.getAllAsync<LocalCheckInRow>(
                `SELECT * FROM local_checkins
                 WHERE date = ? AND (event_id = ? OR event_id IS NULL)`,
                getServerDate(now),
                eventId
            );
            const activity = todayRows.map(localCheckInRowToActivity);
            const atStand = meal
                ? findTodayAccreditationEventForMeal(
                      activity,
                      guestSummary,
                      cardToken ?? storedIdentifier,
                      standLabel,
                      meal
                  )
                : findTodayAccreditationEventAtStand(
                      activity,
                      guestSummary,
                      cardToken ?? storedIdentifier,
                      standLabel
                  );
            if (atStand) throw new Error(alreadyMessage);
        } else if (cardToken) {
            if (card?.is_accredited) throw new Error(alreadyMessage);
            const pending = await transaction.getFirstAsync<{ id: number }>(
                `SELECT id FROM pending_actions
                 WHERE sync_status = 'pending' AND action_type = 'guest_checkin'
                   AND identifier = ? COLLATE NOCASE LIMIT 1`,
                cardToken
            );
            if (pending) throw new Error(alreadyMessage);
        } else if (guestSummary.is_checked_in_today) {
            throw new Error(alreadyMessage);
        }

        const pendingId = await insertPendingAction(transaction, {
            actionType: 'guest_checkin',
            identifier: storedIdentifier,
            guestId: guest.id,
            eventId,
            lookupField: options.lookupField ?? 'unique_code',
            context: options.context ?? null,
            slipPrinted: options.slipPrinted,
            meal,
        });
        if (standScoped && standLabel && standKey) {
            await transaction.runAsync(
                `INSERT INTO local_checkins
                 (pending_action_id, stand_key, stand_label, card_used,
                  booking_code, date, time, meal, event_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                pendingId,
                standKey,
                standLabel,
                cardToken ?? storedIdentifier,
                guest.unique_code || guest.ticket_number || storedIdentifier,
                getServerDate(now),
                formatServerTime(now),
                meal,
                eventId,
                now
            );
        }

        const cards = guestSummary.cards ?? [];
        const nextCards = card
            ? cards.map((item) =>
                  item.token === card.token
                      ? { ...item, is_accredited: true }
                      : item
              )
            : cards;
        const nextCard = card
            ? { ...card, is_accredited: true }
            : guestSummary.active_card ?? null;
        const cardsJson = card
            ? JSON.stringify(nextCards)
            : guest.cards_json;
        const activeCardJson =
            card && nextCard
                ? JSON.stringify(nextCard)
                : guest.active_card_json;

        await transaction.runAsync(
            `UPDATE local_guests
             SET is_checked_in = 1, accredited_date = ?, accredited_time = ?,
                 cards_json = ?, active_card_json = ?
             WHERE id = ?`,
            getServerDate(now),
            formatServerTime(now),
            cardsJson,
            activeCardJson,
            guest.id
        );

        return guestRowToSummary({
            ...guest,
            is_checked_in: 1,
            accredited_date: getServerDate(now),
            accredited_time: formatServerTime(now),
            cards_json: cardsJson,
            active_card_json: activeCardJson,
        });
    });
};

export const queueCachedGiftCollection = async (
    identifier: string,
    eventId: number,
    allowNameMatch = true
): Promise<GuestSummary> => {
    const now = Date.now();
    return withDatabaseTransaction(async (transaction) => {
        const guest = await findCachedGuestForAction(
            transaction,
            identifier,
            allowNameMatch
        );
        if (guestRowToSummary(guest).has_received_gift_today) {
            throw new Error('This guest has already collected a gift today or has a pending offline collection.');
        }

        await insertPendingAction(transaction, {
            actionType: 'guest_gift',
            identifier: guest.unique_code,
            guestId: guest.id,
            eventId,
        });
        await transaction.runAsync(
            `UPDATE local_guests
             SET has_gift = 1, gift_date = ?, gift_time = ?
             WHERE id = ?`,
            getServerDate(now),
            formatServerTime(now),
            guest.id
        );

        return guestRowToSummary({
            ...guest,
            has_gift: 1,
            gift_date: getServerDate(now),
            gift_time: formatServerTime(now),
        });
    });
};

export const queueCachedStaffCheckIn = async (
    identifier: string,
    eventId: number,
    name?: string
): Promise<StaffSummary> => {
    const now = Date.now();
    const trimmedName = name?.trim() || null;
    return withDatabaseTransaction(async (transaction) => {
        const staff = await transaction.getFirstAsync<StaffRow>(
            'SELECT * FROM local_staff WHERE unique_code = ? COLLATE NOCASE LIMIT 1',
            identifier.trim()
        );
        if (!staff) {
            throw new Error(
                "Staff code not found in this device's cached roster. Connect to the internet and refresh the event before scanning offline."
            );
        }
        if (staff.is_accredited) {
            throw new Error('This staff code has already been used.');
        }

        await insertPendingAction(transaction, {
            actionType: 'staff_checkin',
            identifier: staff.unique_code,
            staffId: staff.id,
            eventId,
            staffName: trimmedName,
        });
        await transaction.runAsync(
            `UPDATE local_staff
             SET is_accredited = 1, accredited_at = ?, name_provided = ?
             WHERE id = ?`,
            `${getServerDate(now)} ${formatServerTime(now)}`,
            trimmedName ? 1 : staff.name_provided,
            staff.id
        );

        return staffRowToSummary({
            ...staff,
            name: trimmedName ?? staff.name,
            is_accredited: 1,
            accredited_at: `${getServerDate(now)} ${formatServerTime(now)}`,
            name_provided: trimmedName ? 1 : staff.name_provided,
        });
    });
};

// ==========================================
// QUEUE QUERIES
// ==========================================

// Rows queued before v3 have no owner. Attach them to the first account that
// uses the queue after the upgrade so those scans are not silently dropped.
// This runs at most once per legacy row.
const legacyQueueClaimedFor = new Set<number>();

const claimLegacyQueueForUser = async (userId: number): Promise<void> => {
    if (legacyQueueClaimedFor.has(userId)) return;

    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            'UPDATE pending_actions SET user_id = ? WHERE user_id IS NULL',
            userId
        );
    });
    legacyQueueClaimedFor.add(userId);
};

const getScopedUserId = async (): Promise<number | null> => {
    const userId = await getCurrentUserId();
    if (userId !== null) {
        await claimLegacyQueueForUser(userId);
    }
    return userId;
};

export const getPendingActions = async (): Promise<PendingAction[]> => {
    const userId = await getScopedUserId();
    if (userId === null) return [];

    const db = await getDb();
    return db.getAllAsync<PendingAction>(
        `SELECT * FROM pending_actions
         WHERE sync_status = 'pending' AND user_id = ?
         ORDER BY timestamp ASC`,
        userId
    );
};

export const getPendingCount = async (eventId?: number): Promise<number> => {
    const userId = await getScopedUserId();
    if (userId === null) return 0;

    const db = await getDb();
    const result = eventId
        ? await db.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM pending_actions
             WHERE sync_status = 'pending' AND user_id = ? AND event_id = ?`,
            userId,
            eventId
        )
        : await db.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM pending_actions
             WHERE sync_status = 'pending' AND user_id = ?`,
            userId
        );
    return result?.count ?? 0;
};

/**
 * Local activity rows for check-ins still waiting in the offline queue, so the
 * terminal can show them under its stand before they reach the server. The
 * stand cannot change while actions are pending, so the current stand is the
 * one captured at scan time.
 */
export const getLocalQueuedCheckInLog = async (
    standName: string | null,
    eventId?: number
): Promise<ActivityLog[]> => {
    const pending = (await getPendingActions()).filter(
        (action) =>
            action.action_type === 'guest_checkin' &&
            (eventId === undefined || action.event_id === eventId)
    );
    if (pending.length === 0) return [];

    const db = await getDb();
    const logs: ActivityLog[] = [];
    for (const action of pending) {
        let row: GuestRow | null = null;
        if (action.guest_id !== null && action.guest_id !== undefined) {
            row = await db.getFirstAsync<GuestRow>(
                'SELECT * FROM local_guests WHERE id = ? LIMIT 1',
                action.guest_id
            );
        }
        if (!row) continue;

        const summary = guestRowToSummary(row);
        const identifier = action.identifier.trim();
        const needle = identifier.toLowerCase();
        const cards = [
            ...(summary.cards ?? []),
            ...(summary.active_card ? [summary.active_card] : []),
        ];
        const card =
            cards.find(
                (item) => item.token.trim().toLowerCase() === needle
            ) ?? null;
        const bookingCode = summary.unique_code || summary.ticket_number;
        logs.push({
            id: -Math.abs(action.id),
            guest_name: card?.name?.trim() || summary.names,
            category_name: summary.category_name ?? '',
            verified_by_name: null,
            location_name: standName,
            date: getServerDate(action.timestamp),
            time: formatServerTime(action.timestamp),
            is_accredited: true,
            meal: normalizeMealDisplay(action.meal),
            ...(bookingCode ? { booking_code: bookingCode } : {}),
            ...(identifier ? { card_used: identifier } : {}),
        });
    }
    return logs;
};

/**
 * True when this device already recorded a check-in for the same card and meal
 * at the stand. Used by online check-ins, where the organizer API has no meal
 * field and therefore cannot reject a same-meal repeat itself.
 */
export const hasLocalMealCheckIn = async (input: {
    eventId: number;
    stand: string;
    meal: MealName;
    cardUsed: string;
}): Promise<boolean> => {
    const needle = input.cardUsed.trim().toLowerCase();
    if (!needle) return false;
    const db = await getDb();
    const rows = await db.getAllAsync<LocalCheckInRow>(
        `SELECT lc.* FROM local_checkins lc
         LEFT JOIN pending_actions pa ON pa.id = lc.pending_action_id
         WHERE lc.date = ?
           AND lc.stand_key = ?
           AND lc.meal = ?
           AND (lc.event_id = ? OR lc.event_id IS NULL)
           AND (pa.sync_status IS NULL OR pa.sync_status <> 'conflict')`,
        getServerDate(),
        normalizeStandKey(input.stand),
        input.meal,
        input.eventId
    );
    return rows.some((row) => {
        const card = (row.card_used ?? '').trim().toLowerCase();
        // Each family member card is independent; the shared booking code is
        // only a fallback for legacy rows that did not capture a card token.
        if (card) return card === needle;
        return (row.booking_code ?? '').trim().toLowerCase() === needle;
    });
};

export const getConflictCount = async (eventId?: number): Promise<number> => {
    const userId = await getScopedUserId();
    if (userId === null) return 0;

    const db = await getDb();
    const result = eventId
        ? await db.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM pending_actions
             WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?`,
            userId,
            eventId
        )
        : await db.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM pending_actions
             WHERE sync_status = 'conflict' AND user_id = ?`,
            userId
        );
    return result?.count ?? 0;
};

export const markActionSynced = async (id: number): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            "UPDATE pending_actions SET sync_status = 'synced', server_message = NULL WHERE id = ?",
            id
        );
    });
};

export const markActionConflict = async (
    id: number,
    serverMessage: string
): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `UPDATE pending_actions
             SET sync_status = 'conflict', server_message = ?,
                 attempts = attempts + 1, last_attempt_at = ?
             WHERE id = ?`,
            serverMessage,
            Date.now(),
            id
        );
        // A rejected queued check-in did not happen at its stand.
        await transaction.runAsync(
            'DELETE FROM local_checkins WHERE pending_action_id = ?',
            id
        );
    });
};

/** Keep a transient failure pending so the next sync can retry it. */
export const markActionRetry = async (
    id: number,
    serverMessage: string
): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync(
            `UPDATE pending_actions
             SET server_message = ?, attempts = attempts + 1, last_attempt_at = ?
             WHERE id = ?`,
            serverMessage,
            Date.now(),
            id
        );
    });
};

export const getRecentConflicts = async (eventId?: number): Promise<PendingAction[]> => {
    const userId = await getScopedUserId();
    if (userId === null) return [];

    const db = await getDb();
    return eventId
        ? db.getAllAsync<PendingAction>(
            `SELECT * FROM pending_actions
             WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?
             ORDER BY timestamp DESC LIMIT 50`,
            userId,
            eventId
        )
        : db.getAllAsync<PendingAction>(
            `SELECT * FROM pending_actions
             WHERE sync_status = 'conflict' AND user_id = ?
             ORDER BY timestamp DESC LIMIT 50`,
            userId
        );
};

export const clearConflicts = async (eventId?: number): Promise<void> => {
    const userId = await getScopedUserId();
    if (userId === null) return;

    await withDatabaseTransaction(async (transaction) => {
        if (eventId) {
            const conflicts = await transaction.getAllAsync<{ id: number }>(
                `SELECT id FROM pending_actions
                 WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?`,
                userId,
                eventId
            );
            for (const conflict of conflicts) {
                await transaction.runAsync(
                    'DELETE FROM local_checkins WHERE pending_action_id = ?',
                    conflict.id
                );
            }
            await transaction.runAsync(
                `DELETE FROM pending_actions
                 WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?`,
                userId,
                eventId
            );
        } else {
            const conflicts = await transaction.getAllAsync<{ id: number }>(
                `SELECT id FROM pending_actions
                 WHERE sync_status = 'conflict' AND user_id = ?`,
                userId
            );
            for (const conflict of conflicts) {
                await transaction.runAsync(
                    'DELETE FROM local_checkins WHERE pending_action_id = ?',
                    conflict.id
                );
            }
            await transaction.runAsync(
                `DELETE FROM pending_actions
                 WHERE sync_status = 'conflict' AND user_id = ?`,
                userId
            );
        }
    });
};

export const retryConflicts = async (eventId?: number): Promise<void> => {
    const userId = await getScopedUserId();
    if (userId === null) return;

    await withDatabaseTransaction(async (transaction) => {
        if (eventId) {
            await transaction.runAsync(
                `UPDATE pending_actions
                 SET sync_status = 'pending', attempts = 0, server_message = NULL
                 WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?`,
                userId,
                eventId
            );
        } else {
            await transaction.runAsync(
                `UPDATE pending_actions
                 SET sync_status = 'pending', attempts = 0, server_message = NULL
                 WHERE sync_status = 'conflict' AND user_id = ?`,
                userId
            );
        }
    });
};

// ==========================================
// LOCAL CHECK-IN REPORT
// ==========================================

interface ReportCheckInQueryRow extends LocalCheckInRow {
    pending_guest_id: number | null;
    pending_identifier: string | null;
    pending_status: string | null;
}

const findReportGuest = async (
    db: SQLite.SQLiteDatabase,
    guestId: number | null | undefined,
    codes: readonly (string | null | undefined)[]
): Promise<GuestRow | null> => {
    if (typeof guestId === 'number') {
        const byId = await db.getFirstAsync<GuestRow>(
            'SELECT * FROM local_guests WHERE id = ? LIMIT 1',
            guestId
        );
        if (byId) return byId;
    }
    for (const raw of codes) {
        const code = raw?.trim();
        if (!code) continue;
        const exact = await db.getFirstAsync<GuestRow>(
            `SELECT * FROM local_guests
             WHERE unique_code = ? COLLATE NOCASE
                OR ticket_number = ? COLLATE NOCASE
             LIMIT 1`,
            code,
            code
        );
        if (exact) return exact;
    }
    for (const raw of codes) {
        const code = raw?.trim();
        if (!code) continue;
        const escaped = code.replace(/[\\%_]/g, '\\$&');
        const like = `%${escaped}%`;
        const byCard = await db.getFirstAsync<GuestRow>(
            `SELECT * FROM local_guests
             WHERE cards_json LIKE ? ESCAPE '\\'
                OR active_card_json LIKE ? ESCAPE '\\'
             LIMIT 1`,
            like,
            like
        );
        if (byCard) return byCard;
    }
    return null;
};

const reportGuestDetails = (
    guest: GuestRow | null,
    cardToken: string | null | undefined
): { guestName: string; bookingCode: string } | null => {
    if (!guest) return null;
    const summary = guestRowToSummary(guest);
    const cards = [
        ...(summary.cards ?? []),
        ...(summary.active_card ? [summary.active_card] : []),
    ];
    const needle = (cardToken ?? '').trim().toLowerCase();
    const card = needle
        ? cards.find((item) => item.token.trim().toLowerCase() === needle)
        : null;
    return {
        guestName: card?.name?.trim() || summary.names,
        bookingCode: summary.unique_code || summary.ticket_number,
    };
};

const resolveContextStandLabel = async (
    db: SQLite.SQLiteDatabase,
    contextJson: string | null | undefined
): Promise<string> => {
    if (!contextJson) return '';
    let context: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(contextJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return '';
        }
        context = parsed as Record<string, unknown>;
    } catch {
        return '';
    }
    for (const [key, value] of Object.entries(context)) {
        if (value === null || value === undefined) continue;
        const row = await db.getFirstAsync<{ options_json: string }>(
            'SELECT options_json FROM context_options WHERE key = ? LIMIT 1',
            key
        );
        if (!row) continue;
        try {
            const options: unknown = JSON.parse(row.options_json);
            if (!Array.isArray(options)) continue;
            const match = options.find(
                (option) =>
                    option &&
                    typeof option === 'object' &&
                    String((option as { value?: unknown }).value) ===
                        String(value)
            ) as { label?: unknown } | undefined;
            if (typeof match?.label === 'string' && match.label.trim()) {
                return match.label.trim();
            }
        } catch {
            // Ignore malformed cached options and keep looking.
        }
    }
    return '';
};

/**
 * Detailed local check-in rows for the active event and a date range. Includes
 * queued offline check-ins still pending and excludes records whose sync was
 * rejected as a conflict. Legacy rows keep Unspecified meal and NULL event_id
 * (treated as the active event).
 */
export const getLocalReportCheckIns = async (options: {
    eventId?: number | null;
    startDate: string;
    endDate: string;
}): Promise<CheckInReportRow[]> => {
    const db = await getDb();
    const params: SQLite.SQLiteBindValue[] = [
        options.startDate,
        options.endDate,
    ];
    let eventClause = '';
    if (typeof options.eventId === 'number') {
        eventClause = ' AND (lc.event_id = ? OR lc.event_id IS NULL)';
        params.push(options.eventId);
    }
    const rows = await db.getAllAsync<ReportCheckInQueryRow>(
        `SELECT lc.*, pa.guest_id AS pending_guest_id,
                pa.identifier AS pending_identifier,
                pa.sync_status AS pending_status
         FROM local_checkins lc
         LEFT JOIN pending_actions pa ON pa.id = lc.pending_action_id
         WHERE lc.date >= ? AND lc.date <= ?
           ${eventClause}
           AND (pa.sync_status IS NULL OR pa.sync_status <> 'conflict')
         ORDER BY lc.date ASC, lc.created_at ASC, lc.id ASC`,
        ...params
    );

    const result: CheckInReportRow[] = [];
    for (const row of rows) {
        const guest = await findReportGuest(db, row.pending_guest_id, [
            row.booking_code,
            row.pending_identifier,
            row.card_used,
        ]);
        const details = reportGuestDetails(
            guest,
            row.card_used ?? row.pending_identifier
        );
        result.push({
            date: row.date,
            meal: normalizeMealDisplay(row.meal),
            guest_name:
                details?.guestName ||
                row.booking_code ||
                row.card_used ||
                'Unknown Guest',
            booking_code:
                details?.bookingCode ||
                row.booking_code ||
                row.card_used ||
                '',
            stand_label: row.stand_label,
            time: row.time ?? '',
        });
    }

    // Pre-v8 queued check-ins have no local_checkins row yet. Keep them
    // reportable while pending, without counting the same action twice.
    const pendingParams: SQLite.SQLiteBindValue[] = [];
    let pendingEventClause = '';
    if (typeof options.eventId === 'number') {
        pendingEventClause = ' AND pa.event_id = ?';
        pendingParams.push(options.eventId);
    }
    const pendingRows = await db.getAllAsync<PendingAction>(
        `SELECT pa.* FROM pending_actions pa
         WHERE pa.action_type = 'guest_checkin'
           AND pa.sync_status = 'pending'
           ${pendingEventClause}
           AND NOT EXISTS (
             SELECT 1 FROM local_checkins lc
             WHERE lc.pending_action_id = pa.id
           )
         ORDER BY pa.timestamp ASC`,
        ...pendingParams
    );
    for (const action of pendingRows) {
        const date = getServerDate(action.timestamp);
        if (date < options.startDate || date > options.endDate) continue;
        const guest = await findReportGuest(db, action.guest_id, [
            action.identifier,
        ]);
        const details = reportGuestDetails(guest, action.identifier);
        result.push({
            date,
            meal: 'Unspecified',
            guest_name: details?.guestName || action.identifier,
            booking_code: details?.bookingCode || action.identifier,
            stand_label: await resolveContextStandLabel(
                db,
                action.context_json
            ),
            time: formatServerTime(action.timestamp),
        });
    }

    return result.sort((left, right) => left.date.localeCompare(right.date));
};

/**
 * Removes every guest/staff record and queued action cached on this device.
 * Used after an account is deleted so no roster data is left behind.
 */
export const clearLocalData = async (): Promise<void> => {
    const keys = Object.keys(ORGANIZER_PROFILES) as OrganizerProfileKey[];
    await runProfileSwitch(async () => {
        for (const key of keys) {
            const db = await openProfileDatabase(key);
            await db.execAsync(`
                DELETE FROM pending_actions;
                DELETE FROM local_guests;
                DELETE FROM local_staff;
                DELETE FROM context_options;
                DELETE FROM context_selection;
                DELETE FROM local_checkins;
                DELETE FROM local_guest_photos;
            `);
        }
    });
};
