import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import API_CONFIG from '../config/api';
import EventManager, { EVENT_TYPES } from '../utils/eventManager';

export interface UserCredits {
    userId: string;
    planId: 'free' | 'pro' | 'ultra' | 'admin_test';
    totalCredits: number;
    usedCredits: number;
    remainingCredits: number;
    resetDate: number;
    createdAt: number;
    updatedAt: number;
}

// Global cache to prevent flickering and redundant fetches
const globalCreditCache: {
    credits: UserCredits | null;
    loaded: boolean;
    timestamp: number;
    inProgressPromise: Promise<UserCredits | null> | null;
    inProgressUserId: string | null;
    inProgressIsForced: boolean;
    inProgressStartedAt: number;
    userId: string | null;
} = {
    credits: null,
    loaded: false,
    timestamp: 0,
    inProgressPromise: null,
    inProgressUserId: null,
    inProgressIsForced: false,
    inProgressStartedAt: 0,
    userId: null
};

const clearCreditCache = (nextUserId: string | null = null) => {
    globalCreditCache.credits = null;
    globalCreditCache.loaded = false;
    globalCreditCache.timestamp = 0;
    globalCreditCache.inProgressPromise = null;
    globalCreditCache.inProgressUserId = null;
    globalCreditCache.inProgressIsForced = false;
    globalCreditCache.inProgressStartedAt = 0;
    globalCreditCache.userId = nextUserId;
};

// Shared subscribers so Header, UnifiedChatInput, SubscriptionPage, etc. stay 100% in sync
const creditSubscribers = new Set<(credits: UserCredits | null) => void>();

export const _resetCreditCacheForTests = () => {
    clearCreditCache(null);
    creditSubscribers.clear();
};

const broadcastCredits = (nextCredits: UserCredits | null) => {
    creditSubscribers.forEach((listener) => {
        try {
            listener(nextCredits);
        } catch {
            // ignore listener errors
        }
    });
};

export const useCredits = () => {
    const { user } = useAuth();
    const isCacheValidForUser = globalCreditCache.loaded && globalCreditCache.userId === user?.uid;
    const [credits, setCredits] = useState<UserCredits | null>(isCacheValidForUser ? globalCreditCache.credits : null);
    const [loading, setLoading] = useState(!isCacheValidForUser);
    const [error, setError] = useState<string | null>(null);

    const lastRequestIdRef = useRef(0);

    const fetchCredits = useCallback(async (force = false): Promise<UserCredits | null> => {
        if (!user?.uid) {
            setCredits(null);
            setLoading(false);
            return null;
        }

        const uid = user.uid;
        const requestId = ++lastRequestIdRef.current;

        // 1. Check cache (only if for current user, not forcing, and within 60s)
        if (
            !force &&
            !globalCreditCache.inProgressPromise &&
            globalCreditCache.loaded &&
            globalCreditCache.userId === uid &&
            (Date.now() - globalCreditCache.timestamp < 60000)
        ) {
            if (lastRequestIdRef.current === requestId) {
                setCredits(globalCreditCache.credits);
                setLoading(false);
            }
            return globalCreditCache.credits;
        }

        // 2. Dedup parallel requests for the same user.
        // Force calls bypass older non-forced mount fetches (e.g. post-marking refresh),
        // while coalescing simultaneous forced refresh events across mounted hook instances.
        const canJoinInFlight =
            globalCreditCache.inProgressPromise &&
            globalCreditCache.inProgressUserId === uid &&
            (
                !force ||
                (globalCreditCache.inProgressIsForced && (Date.now() - globalCreditCache.inProgressStartedAt < 100))
            );

        if (canJoinInFlight && globalCreditCache.inProgressPromise) {
            setLoading(true);
            try {
                const data = await globalCreditCache.inProgressPromise;
                if (lastRequestIdRef.current === requestId) {
                    setCredits(data);
                    setError(null);
                }
                return data;
            } catch (err: any) {
                if (lastRequestIdRef.current === requestId) {
                    setError(err.message);
                }
                return null;
            } finally {
                if (lastRequestIdRef.current === requestId) {
                    setLoading(false);
                }
            }
        }

        let fetchPromise: Promise<UserCredits | null> | null = null;
        const performFetch = async () => {
            const timestamp = Date.now();
            const response = await fetch(`${API_CONFIG.BASE_URL}/api/credits/${uid}?t=${timestamp}`, {
                cache: 'no-store'
            });

            if (!response.ok) {
                let errorMsg = 'Failed to fetch credits';
                try {
                    const errorData = await response.json();
                    errorMsg = errorData.error || errorMsg;
                } catch (e) {
                    // response body might not be JSON
                }
                throw new Error(errorMsg);
            }

            const data = await response.json();
            if (globalCreditCache.inProgressPromise === fetchPromise) {
                globalCreditCache.credits = data;
                globalCreditCache.loaded = true;
                globalCreditCache.timestamp = Date.now();
                globalCreditCache.userId = uid;
                broadcastCredits(data);
            }
            return data;
        };

        try {
            setLoading(true);
            fetchPromise = performFetch();
            globalCreditCache.inProgressPromise = fetchPromise;
            globalCreditCache.inProgressUserId = uid;
            globalCreditCache.inProgressIsForced = force;
            globalCreditCache.inProgressStartedAt = Date.now();

            const data = await fetchPromise;

            if (lastRequestIdRef.current === requestId) {
                setCredits(data);
                setError(null);
            }
            return data;
        } catch (err: any) {
            if (lastRequestIdRef.current === requestId) {
                console.error('❌ [useCredits] Fetch failed:', err);
                setError(err.message);
            }
            return null;
        } finally {
            if (globalCreditCache.inProgressPromise === fetchPromise) {
                globalCreditCache.inProgressPromise = null;
                globalCreditCache.inProgressUserId = null;
                globalCreditCache.inProgressIsForced = false;
                globalCreditCache.inProgressStartedAt = 0;
            }
            if (lastRequestIdRef.current === requestId) {
                setLoading(false);
            }
        }
    }, [user?.uid]);

    const lastFetchedUidRef = useRef<string | null>(null);

    // Watch for user changes and logout
    useEffect(() => {
        if (!user?.uid) {
            clearCreditCache(null);
            setCredits(null);
            setLoading(false);
            lastFetchedUidRef.current = null;
            return;
        }

        // If user switched accounts, immediately clear old user's cached credits and force fetch
        if (globalCreditCache.userId && globalCreditCache.userId !== user.uid) {
            clearCreditCache(user.uid);
            setCredits(null);
            setLoading(true);
            fetchCredits(true);
            lastFetchedUidRef.current = user.uid;
            return;
        }

        // Initial fetch on mount or UID change
        if (user.uid !== lastFetchedUidRef.current) {
            fetchCredits();
            lastFetchedUidRef.current = user.uid;
        }
    }, [fetchCredits, user?.uid]);

    // Subscribe this hook instance to shared credit updates across all components (Header, UnifiedChatInput, etc.)
    useEffect(() => {
        const listener = (nextCredits: UserCredits | null) => {
            setCredits(nextCredits);
            setLoading(false);
        };
        creditSubscribers.add(listener);
        return () => {
            creditSubscribers.delete(listener);
        };
    }, []);

    // Listen for events that should trigger a credit refresh or logout cache purge
    useEffect(() => {
        const creditsRefreshUnsubscribe = EventManager.listen('refreshCredits', () => {
            fetchCredits(true);
        });

        const subscriptionUpdatedUnsubscribe = EventManager.listen('SUBSCRIPTION_UPDATED', () => {
            fetchCredits(true);
        });

        const logoutUnsubscribe = EventManager.listen(EVENT_TYPES.USER_LOGGED_OUT, () => {
            clearCreditCache(null);
            broadcastCredits(null);
            setCredits(null);
            setLoading(false);
            lastFetchedUidRef.current = null;
        });

        return () => {
            creditsRefreshUnsubscribe();
            subscriptionUpdatedUnsubscribe();
            logoutUnsubscribe();
        };
    }, [fetchCredits]);

    const hasCredits = credits ? credits.remainingCredits > 0 : true; // Assume true if not loaded to prevent blocking
    const isNegative = credits ? credits.remainingCredits <= 0 : false;

    const refreshCredits = useCallback(() => fetchCredits(true), [fetchCredits]);

    const ensureCredits = useCallback(async (force = false): Promise<UserCredits | null> => {
        if (!user?.uid) return null;
        if (!force && globalCreditCache.loaded && globalCreditCache.credits && globalCreditCache.userId === user.uid && !loading) {
            return globalCreditCache.credits;
        }
        return await fetchCredits(force);
    }, [user?.uid, loading, fetchCredits]);

    return {
        credits,
        loading,
        error,
        hasCredits,
        isNegative,
        refreshCredits,
        ensureCredits
    };
};
