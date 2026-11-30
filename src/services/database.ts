import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import {
    ActivityLog,
    GuestSummary,
    PendingAction,
    PendingActionType,
    StaffSummary,
} from '@/types';
import { getCurrentUserId } from './current-user';
import { formatServerTime, getServerDate, isServerToday } from './serverTime';

const DB_NAME = 'guest_accreditation.db';
let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<SQLite.SQLiteDatabase> | null = null;

// ==========================================
// DATABASE INITIALIZATION
// ==========================================

export const initDatabase = async (): Promise<SQLite.SQLiteDatabase> => {
    if (dbInstance) return dbInstance;

    // Share ONE pending initialization across all concurrent callers.
    // Opening the same DB twice at once (which the event screen does when
    // its init effect and first focus collide) crashes the Android native
    // module with a NullPointerException inside prepareAsync.
    if (!initPromise) {
        initPromise = openAndMigrate().catch((error) => {
            initPromise = null; // allow a fresh attempt on the next call
            throw error;
        });
    }
    return initPromise;
};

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

const openAndMigrate = async (): Promise<SQLite.SQLiteDatabase> => {
    const db = await SQLite.openDatabaseAsync(DB_NAME);

    const schema = await db.getFirstAsync<{ user_version: number }>(
        'PRAGMA user_version;'
    );
    const version = schema?.user_version ?? 0;

    if (version > 0 && version < 4) {
        await migrateToV4(db, version);
    }

    await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 4;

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
      last_synced INTEGER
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
      server_message TEXT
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

    dbInstance = db;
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

const guestRowToSummary = (row: GuestRow): GuestSummary => {
    const checkedIn =
        Boolean(row.is_checked_in) && isServerToday(row.accredited_date);
    const giftCollected = Boolean(row.has_gift) && isServerToday(row.gift_date);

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
              last_synced)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            checkedIn || pendingTypes.has('guest_checkin') ||
            Boolean(existing && guestRowToSummary(existing).is_checked_in_today);
        const hasGift =
            giftCollected || pendingTypes.has('guest_gift') ||
            Boolean(existing && guestRowToSummary(existing).has_received_gift_today);

        await transaction.runAsync(
            `INSERT OR REPLACE INTO local_guests
             (id, names, ticket_number, unique_code, email, phone, age_band, sex,
              location, category_name, category_color, is_checked_in,
              accredited_date, accredited_time, has_gift, gift_date, gift_time,
              last_synced)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
         ORDER BY names ASC
         LIMIT 20`,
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

export const findLocalGuestByTicket = async (
    ticketNumber: string
): Promise<GuestSummary | null> => {
    const db = await getDb();
    const guest = await db.getFirstAsync<GuestRow>(
        `SELECT * FROM local_guests
         WHERE unique_code = ? COLLATE NOCASE
            OR ticket_number = ? COLLATE NOCASE
         LIMIT 1`,
        ticketNumber,
        ticketNumber
    );
    return guest ? guestRowToSummary(guest) : null;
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
    const rows = await db.getAllAsync<GuestRow>(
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
    const matches = await transaction.getAllAsync<GuestRow>(
        `SELECT * FROM local_guests
         WHERE unique_code = ? COLLATE NOCASE
            OR (? = 1 AND names = ? COLLATE NOCASE)
         LIMIT 2`,
        normalized,
        allowNameMatch ? 1 : 0,
        normalized
    );

    if (matches.length === 0) {
        throw new Error(
            "Guest not found in this device's cached roster. Connect to the internet and refresh the event before scanning offline."
        );
    }
    if (matches.length > 1) {
        throw new Error(
            'More than one cached guest matches this value. Scan the guest QR code or use the exact unique code.'
        );
    }
    return matches[0];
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
    }
): Promise<void> => {
    const userId = await getCurrentUserId();
    await transaction.runAsync(
        `INSERT INTO pending_actions
         (action_type, identifier, guest_id, staff_id, event_id, location_id,
          user_id, staff_name, timestamp, client_uuid, sync_status, attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
        action.actionType,
        action.identifier,
        action.guestId ?? null,
        action.staffId ?? null,
        action.eventId,
        action.locationId ?? null,
        userId,
        action.staffName ?? null,
        Date.now(),
        createClientUuid()
    );
};

export const queueCachedCheckIn = async (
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
        if (guestRowToSummary(guest).is_checked_in_today) {
            throw new Error('This guest is already checked in or has a pending offline check-in.');
        }

        await insertPendingAction(transaction, {
            actionType: 'guest_checkin',
            identifier: guest.unique_code,
            guestId: guest.id,
            eventId,
        });
        await transaction.runAsync(
            `UPDATE local_guests
             SET is_checked_in = 1, accredited_date = ?, accredited_time = ?
             WHERE id = ?`,
            getServerDate(now),
            formatServerTime(now),
            guest.id
        );

        return guestRowToSummary({
            ...guest,
            is_checked_in: 1,
            accredited_date: getServerDate(now),
            accredited_time: formatServerTime(now),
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
            await transaction.runAsync(
                `DELETE FROM pending_actions
                 WHERE sync_status = 'conflict' AND user_id = ? AND event_id = ?`,
                userId,
                eventId
            );
        } else {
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

/**
 * Removes every guest/staff record and queued action cached on this device.
 * Used after an account is deleted so no roster data is left behind.
 */
export const clearLocalData = async (): Promise<void> => {
    await withDatabaseTransaction(async (transaction) => {
        await transaction.runAsync('DELETE FROM pending_actions;');
        await transaction.runAsync('DELETE FROM local_guests;');
        await transaction.runAsync('DELETE FROM local_staff;');
    });
};
