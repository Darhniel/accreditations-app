import { Platform } from 'react-native';
import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';

interface GuestPhotoSource {
    photo_url?: string;
    cards?: readonly { photo_url?: string }[];
}

export interface CachedGuestPhoto {
    photoUrl: string;
    localUri: string;
}

export interface GuestPhotoDownloadResult {
    total: number;
    downloaded: number;
    failed: number;
}

const DOWNLOAD_BATCH_SIZE = 4;
const PHOTO_DIRECTORY = 'guest-photos';

const uniquePhotoUrls = (guests: readonly GuestPhotoSource[]): string[] =>
    Array.from(
        new Set(
            guests
                .flatMap((guest) => [
                    guest.photo_url,
                    ...(guest.cards ?? []).map((card) => card.photo_url),
                ])
                .filter((url): url is string => typeof url === 'string')
                .map((url) => url.trim())
                .filter((url) => /^https?:\/\//i.test(url))
        )
    );

const fileExtensionForUrl = (url: string): string => {
    const extension = new URL(url).pathname.match(
        /\.(jpe?g|png|webp|gif|avif|heic)$/i
    )?.[0];
    return extension?.toLowerCase() ?? '.img';
};

const downloadPhoto = async (
    directory: Directory,
    photoUrl: string
): Promise<CachedGuestPhoto> => {
    const hash = await Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        photoUrl
    );
    const destination = new File(
        directory,
        `${hash}${fileExtensionForUrl(photoUrl)}`
    );
    const marker = new File(directory, `${hash}.complete`);

    if (destination.exists && destination.size > 0 && marker.exists) {
        return { photoUrl, localUri: destination.uri };
    }

    if (destination.exists) destination.delete();
    if (marker.exists) marker.delete();

    try {
        const downloaded = await File.downloadFileAsync(
            photoUrl,
            destination,
            { idempotent: true }
        );
        if (!downloaded.exists || downloaded.size === 0) {
            throw new Error('The downloaded guest photo was empty.');
        }
        marker.create();
        await marker.write('complete');
        return { photoUrl, localUri: downloaded.uri };
    } catch (error) {
        if (destination.exists) destination.delete();
        if (marker.exists) marker.delete();
        throw error;
    }
};

export async function downloadGuestPhotos(
    guests: readonly GuestPhotoSource[],
    onBatchDownloaded: (
        photos: readonly CachedGuestPhoto[]
    ) => Promise<void>,
    shouldCancel?: () => boolean
): Promise<GuestPhotoDownloadResult> {
    const urls = uniquePhotoUrls(guests);
    if (Platform.OS === 'web' || urls.length === 0) {
        return { total: urls.length, downloaded: 0, failed: 0 };
    }

    const directory = new Directory(Paths.document, PHOTO_DIRECTORY);
    directory.create({ intermediates: true, idempotent: true });

    let downloaded = 0;
    let failed = 0;
    for (let start = 0; start < urls.length; start += DOWNLOAD_BATCH_SIZE) {
        if (shouldCancel?.()) break;
        const batch = urls.slice(start, start + DOWNLOAD_BATCH_SIZE);
        const outcomes = await Promise.all(
            batch.map(async (photoUrl) => {
                try {
                    return await downloadPhoto(directory, photoUrl);
                } catch {
                    return null;
                }
            })
        );
        const cached = outcomes.filter(
            (photo): photo is CachedGuestPhoto => photo !== null
        );
        failed += batch.length - cached.length;
        downloaded += cached.length;
        await onBatchDownloaded(cached);
    }

    return { total: urls.length, downloaded, failed };
}
