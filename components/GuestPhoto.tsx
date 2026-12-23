import { useEffect, useState, type ReactNode } from 'react';
import {
    StyleSheet,
    Text,
    View,
    type ImageStyle,
    type StyleProp,
    type TextStyle,
    type ViewStyle,
} from 'react-native';
import { Image } from 'expo-image';
import { getCachedGuestPhotoUri } from '@/services/database';

interface GuestPhotoProps {
    photoUrl?: string;
    online: boolean;
    name: string;
    style: StyleProp<ImageStyle>;
    placeholderStyle?: StyleProp<ViewStyle>;
    initialStyle?: StyleProp<TextStyle>;
    placeholder?: ReactNode;
}

export default function GuestPhoto({
    photoUrl,
    online,
    name,
    style,
    placeholderStyle,
    initialStyle,
    placeholder,
}: GuestPhotoProps) {
    const normalizedPhotoUrl = photoUrl?.trim();
    const [cachedPhoto, setCachedPhoto] = useState<{
        photoUrl: string;
        localUri: string | null;
    } | null>(null);
    const [failedLocalUri, setFailedLocalUri] = useState<string | null>(null);
    const [failedRemoteUrl, setFailedRemoteUrl] = useState<string | null>(null);

    useEffect(() => {
        if (!normalizedPhotoUrl) return;
        let active = true;
        void getCachedGuestPhotoUri(normalizedPhotoUrl)
            .then((localUri) => {
                if (active) {
                    setCachedPhoto({ photoUrl: normalizedPhotoUrl, localUri });
                }
            })
            .catch((error: unknown) => {
                console.warn('Could not load cached guest photo:', error);
                if (active) {
                    setCachedPhoto({
                        photoUrl: normalizedPhotoUrl,
                        localUri: null,
                    });
                }
            });
        return () => {
            active = false;
        };
    }, [normalizedPhotoUrl]);

    const cachedUri =
        cachedPhoto && cachedPhoto.photoUrl === normalizedPhotoUrl
            ? cachedPhoto.localUri
            : null;
    const localSourceUri =
        cachedUri && cachedUri !== failedLocalUri ? cachedUri : null;
    const remoteSourceUri =
        online &&
        normalizedPhotoUrl &&
        normalizedPhotoUrl !== failedRemoteUrl
            ? normalizedPhotoUrl
            : null;
    const sourceUri = localSourceUri ?? remoteSourceUri;
    const initial = name.trim().charAt(0).toUpperCase() || '?';

    if (!sourceUri) {
        return (
            <View style={[style, styles.placeholder, placeholderStyle]}>
                {placeholder ?? (
                    <Text style={[styles.initial, initialStyle]}>{initial}</Text>
                )}
            </View>
        );
    }

    return (
        <Image
            source={{ uri: sourceUri }}
            style={style}
            contentFit="cover"
            cachePolicy="none"
            onError={() => {
                if (sourceUri === localSourceUri) {
                    setFailedLocalUri(sourceUri);
                } else {
                    setFailedRemoteUrl(sourceUri);
                }
            }}
        />
    );
}

const styles = StyleSheet.create({
    placeholder: {
        backgroundColor: '#E5E7EB',
        alignItems: 'center',
        justifyContent: 'center',
    },
    initial: {
        fontSize: 16,
        fontWeight: '700',
        color: '#6B7280',
    },
});
