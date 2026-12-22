import { useCallback, useEffect, useState } from 'react';
import {
    findStandPointKey,
    getTerminalStand,
    getTerminalStands,
    loadTerminalStand,
    loadTerminalStands,
    saveTerminalStand,
    saveTerminalStands,
    standsFromPointOptions,
    subscribeTerminalStand,
    type TerminalStand,
} from '@/services/terminalStand';
import { getOrganizerContextOptions } from '@/services/organizerApi';
import { getActiveOrganizerProfile } from '@/services/organizerProfiles';

export function useTerminalLocation() {
    const [stand, setStandState] = useState<TerminalStand | null>(() =>
        getTerminalStand()
    );
    const [stands, setStandsState] = useState<TerminalStand[]>(() =>
        getTerminalStands()
    );
    const [loading, setLoading] = useState(() => getTerminalStand() === null);
    const [standsLoading, setStandsLoading] = useState(true);

    const refreshStands = useCallback(async () => {
        setStandsLoading(true);
        try {
            const profile = getActiveOrganizerProfile();
            const key = findStandPointKey(profile.recipe.context_options);
            if (!key) return;
            const options = await getOrganizerContextOptions(key);
            const labels = standsFromPointOptions(options);
            if (labels.length > 0) {
                await saveTerminalStands(labels);
            }
        } catch {
            // Keep the cached stand list when the server is unreachable.
        } finally {
            setStandsLoading(false);
        }
    }, []);

    useEffect(() => {
        let active = true;
        const sync = () => {
            if (!active) return;
            setStandState(getTerminalStand());
            setStandsState(getTerminalStands());
        };
        const unsubscribe = subscribeTerminalStand(sync);

        const load = async () => {
            await loadTerminalStands();
            await loadTerminalStand();
            sync();
            setLoading(false);
            await refreshStands();
        };
        void load();

        return () => {
            active = false;
            unsubscribe();
        };
    }, [refreshStands]);

    const setStand = useCallback(async (next: TerminalStand) => {
        await saveTerminalStand(next);
    }, []);

    return {
        stand,
        setStand,
        loading,
        stands,
        standsLoading,
        refreshStands,
    };
}
