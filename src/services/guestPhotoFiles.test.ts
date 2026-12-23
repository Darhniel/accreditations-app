import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadGuestPhotos } from './guestPhotoFiles';

const fileStore = vi.hoisted(() => ({
    files: new Map<string, number>(),
    downloads: [] as string[],
    failures: new Set<string>(),
}));

vi.mock('expo-crypto', () => ({
    CryptoDigestAlgorithm: { SHA256: 'SHA256' },
    digestStringAsync: async (_algorithm: string, value: string) =>
        `hash-${value.split('/').pop()?.replace(/\.[^.]+$/, '')}`,
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'android' },
}));

vi.mock('expo-file-system', () => {
    class Directory {
        uri: string;
        constructor(parent: { uri: string }, name: string) {
            this.uri = `${parent.uri}/${name}`;
        }
        create() {}
    }

    class File {
        uri: string;
        constructor(parent: { uri: string }, name: string) {
            this.uri = `${parent.uri}/${name}`;
        }
        get exists() {
            return fileStore.files.has(this.uri);
        }
        get size() {
            return fileStore.files.get(this.uri) ?? 0;
        }
        create() {
            fileStore.files.set(this.uri, 0);
        }
        async write() {
            fileStore.files.set(this.uri, 1);
        }
        delete() {
            fileStore.files.delete(this.uri);
        }
        static async downloadFileAsync(
            url: string,
            destination: File
        ): Promise<File> {
            fileStore.downloads.push(url);
            if (fileStore.failures.has(url)) throw new Error('download failed');
            fileStore.files.set(destination.uri, 100);
            return destination;
        }
    }

    return {
        Directory,
        File,
        Paths: { document: { uri: 'file:///documents' } },
    };
});

beforeEach(() => {
    fileStore.files.clear();
    fileStore.downloads = [];
    fileStore.failures.clear();
});

describe('downloadGuestPhotos', () => {
    it('downloads unique guest and family-card photos and stores their paths', async () => {
        const cachedBatches: { photoUrl: string; localUri: string }[][] = [];
        const result = await downloadGuestPhotos(
            [
                {
                    photo_url: 'https://images.test/jane.jpg',
                    cards: [
                        { photo_url: 'https://images.test/john.jpg' },
                        { photo_url: 'https://images.test/jane.jpg' },
                    ],
                },
            ],
            async (batch) => {
                cachedBatches.push([...batch]);
            }
        );

        expect(fileStore.downloads).toHaveLength(2);
        expect(result).toEqual({ total: 2, downloaded: 2, failed: 0 });
        expect(cachedBatches.flat()).toEqual([
            {
                photoUrl: 'https://images.test/jane.jpg',
                localUri: 'file:///documents/guest-photos/hash-jane.jpg',
            },
            {
                photoUrl: 'https://images.test/john.jpg',
                localUri: 'file:///documents/guest-photos/hash-john.jpg',
            },
        ]);
    });

    it('reuses completed files and reports failed downloads', async () => {
        const cached: { photoUrl: string; localUri: string }[] = [];
        const guest = {
            photo_url: 'https://images.test/jane.jpg',
            cards: [{ photo_url: 'https://images.test/john.jpg' }],
        };

        await downloadGuestPhotos(
            [{ photo_url: 'https://images.test/jane.jpg' }],
            async (batch) => {
                cached.push(...batch);
            }
        );
        fileStore.downloads = [];
        fileStore.failures.add('https://images.test/john.jpg');

        const result = await downloadGuestPhotos([guest], async (batch) => {
            cached.push(...batch);
        });

        expect(fileStore.downloads).toEqual([
            'https://images.test/john.jpg',
        ]);
        expect(result).toEqual({ total: 2, downloaded: 1, failed: 1 });
        expect(cached).toHaveLength(2);
    });

    it('stops before the next batch when cancelled', async () => {
        const cached: { photoUrl: string; localUri: string }[] = [];
        let cancelled = false;
        const result = await downloadGuestPhotos(
            [1, 2, 3, 4, 5].map((index) => ({
                photo_url: `https://images.test/guest-${index}.jpg`,
            })),
            async (batch) => {
                cached.push(...batch);
                cancelled = true;
            },
            () => cancelled
        );

        expect(fileStore.downloads).toHaveLength(4);
        expect(result).toEqual({ total: 5, downloaded: 4, failed: 0 });
        expect(cached).toHaveLength(4);
    });
});
