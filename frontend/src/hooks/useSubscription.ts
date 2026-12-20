import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import SubscriptionService from '../services/subscriptionService';
import EventManager, { EVENT_TYPES } from '../utils/eventManager';
import { UserSubscription } from '../types/payment';

export interface UseSubscriptionResult {
    subscription: UserSubscription | null;
    setSubscription: React.Dispatch<React.SetStateAction<UserSubscription | null>>;
    planId: 'free' | 'pro' | 'ultra' | 'admin_test';
    loading: boolean;
    error: string | null;
    refreshSubscription: (force?: boolean) => Promise<void>;
    checkPermission: (feature: 'analysis' | 'model_selection') => boolean;
}

// Global cache to prevent flickering on remounts
const globalCache = {
    subscription: null as UserSubscription | null,
    loaded: false,
    timestamp: 0,
    inProgressPromise: null as Promise<UserSubscription | null> | null,
    inProgressUserId: null as string | null,
    inProgressIsForced: false,
    inProgressStartedAt: 0,
    userId: null as string | null
};

const clearSubscriptionCache = (nextUserId: string | null = null) => {
    globalCache.subscription = null;
    globalCache.loaded = false;
    globalCache.timestamp = 0;
    globalCache.inProgressPromise = null;
    globalCache.inProgressUserId = null;
    globalCache.inProgressIsForced = false;
    globalCache.inProgressStartedAt = 0;
    globalCache.userId = nextUserId;
};

const subscriptionSubscribers = new Set<(subscription: UserSubscription | null) => void>();

const broadcastSubscription = (nextSubscription: UserSubscription | null) => {
    subscriptionSubscribers.forEach((listener) => {
        try {
            listener(nextSubscription);
        } catch {
            // ignore listener errors
        }
    });
};

export const _resetSubscriptionCacheForTests = () => {
    clearSubscriptionCache(null);
    subscriptionSubscribers.clear();
};

export const useSubscription = (): UseSubscriptionResult => {
    const { user } = useAuth();
    // Initialize with cached data if available AND belongs to current user
    const isCacheValidForUser = globalCache.loaded && globalCache.userId === user?.uid;
    const [subscription, setLocalSubscription] = useState<UserSubscription | null>(isCacheValidForUser ? globalCache.subscription : null);
    const [loading, setLoading] = useState(!isCacheValidForUser);
    const [error, setError] = useState<string | null>(null);
    const lastRequestIdRef = useRef(0);
    const lastFetchedUidRef = useRef<string | null>(null);

    const setSubscription: React.Dispatch<React.SetStateAction<UserSubscription | null>> = useCallback((action) => {
        const next = typeof action === 'function'
            ? (action as (prevState: UserSubscription | null) => UserSubscription | null)(globalCache.subscription)
            : action;
        globalCache.subscription = next;
        globalCache.loaded = true;
        globalCache.timestamp = Date.now();
        if (user?.uid) {
            globalCache.userId = user.uid;
        }
        setLocalSubscription(next);
        broadcastSubscription(next);
    }, [user?.uid]);

    const fetchSubscription = useCallback(async (force = false) => {
        if (!user?.uid) {
            setLocalSubscription(null);
            setLoading(false);
            return;
        }

        const uid = user.uid;
        const requestId = ++lastRequestIdRef.current;

        // 1. Use cache if valid (1 minute), not forcing, AND belongs to the current user
        if (
            !force &&
            !globalCache.inProgressPromise &&
            globalCache.loaded &&
            globalCache.userId === uid &&
            (Date.now() - globalCache.timestamp < 60000)
        ) {
            if (lastRequestIdRef.current === requestId) {
                setLocalSubscription(globalCache.subscription);
                setLoading(false);
            }
            return;
        }

        // 2. Dedup parallel requests for the same user.
        // Force calls bypass older non-forced mount fetches while coalescing simultaneous refresh events.
        const canJoinInFlight =
            globalCache.inProgressPromise &&
            globalCache.inProgressUserId === uid &&
            (
                !force ||
                (globalCache.inProgressIsForced && (Date.now() - globalCache.inProgressStartedAt < 100))
            );

        if (canJoinInFlight && globalCache.inProgressPromise) {
            setLoading(true);
            try {
                const sub = await globalCache.inProgressPromise;
                if (lastRequestIdRef.current === requestId) {
                    setLocalSubscription(sub);
                    setError(null);
                }
            } catch (err: any) {
                if (lastRequestIdRef.current === requestId) {
                    setError(err.message || 'Failed to fetch subscription');
                }
            } finally {
                if (lastRequestIdRef.current === requestId) {
                    setLoading(false);
                }
            }
            return;
        }

        let fetchPromise: Promise<UserSubscription | null> | null = null;
        const performFetch = async () => {
            const response = await SubscriptionService.getUserSubscription(uid);
            const nextSub = response.hasSubscription && response.subscription ? response.subscription : null;
            if (globalCache.inProgressPromise === fetchPromise) {
                globalCache.subscription = nextSub;
                globalCache.loaded = true;
                globalCache.timestamp = Date.now();
                globalCache.userId = uid;
                broadcastSubscription(nextSub);
            }
            return nextSub;
        };

        try {
            setLoading(true);
            fetchPromise = performFetch();
            globalCache.inProgressPromise = fetchPromise;
            globalCache.inProgressUserId = uid;
            globalCache.inProgressIsForced = force;
            globalCache.inProgressStartedAt = Date.now();

            const sub = await fetchPromise;
            if (lastRequestIdRef.current === requestId) {
                setLocalSubscription(sub);
                setError(null);
            }
        } catch (err: any) {
            if (lastRequestIdRef.current === requestId) {
                console.error('Error fetching subscription:', err);
                setError(err.message || 'Failed to fetch subscription');
            }
        } finally {
            if (globalCache.inProgressPromise === fetchPromise) {
                globalCache.inProgressPromise = null;
                globalCache.inProgressUserId = null;
                globalCache.inProgressIsForced = false;
                globalCache.inProgressStartedAt = 0;
            }
            if (lastRequestIdRef.current === requestId) {
                setLoading(false);
            }
        }
    }, [user?.uid]);

    // Watch for user changes and account switches in a single effect
    useEffect(() => {
        if (!user?.uid) {
            clearSubscriptionCache(null);
            setLocalSubscription(null);
            setLoading(false);
            lastFetchedUidRef.current = null;
            return;
        }

        // If user switched accounts, clear old user's cached subscription and force fetch
        if (globalCache.userId && globalCache.userId !== user.uid) {
            clearSubscriptionCache(user.uid);
            setLocalSubscription(null);
            setLoading(true);
            fetchSubscription(true);
            lastFetchedUidRef.current = user.uid;
            return;
        }

        if (user.uid !== lastFetchedUidRef.current) {
            fetchSubscription();
            lastFetchedUidRef.current = user.uid;
        }
    }, [fetchSubscription, user?.uid]);

    // Subscribe this hook instance to shared subscription updates across all components
    useEffect(() => {
        const listener = (nextSubscription: UserSubscription | null) => {
            setLocalSubscription(nextSubscription);
            setLoading(false);
        };
        subscriptionSubscribers.add(listener);
        return () => {
            subscriptionSubscribers.delete(listener);
        };
    }, []);

    // Listen for subscription updates (e.g., after upgrade/downgrade) and logout
    useEffect(() => {
        const cleanup = EventManager.listen(EVENT_TYPES.SUBSCRIPTION_UPDATED, () => {
            fetchSubscription(true);
        });

        const logoutCleanup = EventManager.listen(EVENT_TYPES.USER_LOGGED_OUT, () => {
            clearSubscriptionCache(null);
            broadcastSubscription(null);
            setLocalSubscription(null);
            setLoading(false);
            lastFetchedUidRef.current = null;
        });

        return () => {
            cleanup();
            logoutCleanup();
        };
    }, [fetchSubscription]);

    const planId = (subscription?.status === 'active' ? subscription.planId.toLowerCase() : 'free') as 'free' | 'pro' | 'ultra' | 'admin_test';


    // Get allowed plans from env vars or default (ROBUST: trim spaces)
    const ALLOWED_ANALYSIS_PLANS = useMemo(() => (process.env.REACT_APP_PLAN_ANALYSIS || 'pro,ultra,admin_test').split(',').map(p => p.trim()), []);
    const ALLOWED_MODEL_SELECTION_PLANS = useMemo(
        () => (process.env.REACT_APP_PLAN_MODEL_SELECTION || 'pro,ultra,admin_test').split(',').map(p => p.trim()),
        []
    );

    const checkPermission = useCallback((feature: 'analysis' | 'model_selection') => {
        // ROBUST CHECK: Using keyword matching to handle Variations like "Ultra Plan", "Pro Month", or "admin_test"
        const currentPlan = planId.toLowerCase();
        const isUltra = currentPlan.includes('ultra');
        const isPro = currentPlan.includes('pro');
        const isAdmin = currentPlan.includes('admin');

        if (feature === 'analysis') {
            return isPro || isUltra || isAdmin || ALLOWED_ANALYSIS_PLANS.includes(currentPlan);
        }
        if (feature === 'model_selection') {
            return isPro || isUltra || isAdmin || ALLOWED_MODEL_SELECTION_PLANS.includes(currentPlan);
        }
        return false;
    }, [planId, ALLOWED_ANALYSIS_PLANS, ALLOWED_MODEL_SELECTION_PLANS]);

    return {
        subscription,
        setSubscription, // 🛠️ Expose setter for components that need to manually update state (e.g. Header)
        planId,
        loading,
        error,
        refreshSubscription: fetchSubscription,
        checkPermission
    };
};
