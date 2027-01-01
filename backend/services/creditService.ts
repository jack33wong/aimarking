/**
 * Credit Tracking Service
 * Manages user credit allocation, consumption, and reset
 */

import { getFirestore, getFirebaseAuth } from '../config/firebase.js';
import { CREDIT_CONFIG, costToCredits } from '../config/credit.config.js';
import { AdminAlertService } from './AdminAlertService.js';

const db = getFirestore();

/**
 * Maximum number of free text-only follow-up / explain questions allowed per marked session
 * after a user's credit balance drops to <= 0 (applies to both Free and depleted Pro/Ultra users).
 */
export const GRACE_FOLLOWUP_LIMIT = 10;

export interface GraceFollowUpEligibilityResult {
    allowed: boolean;
    reason:
        | 'eligible'
        | 'image_not_allowed'
        | 'restricted_mode'
        | 'missing_session'
        | 'session_not_owned'
        | 'not_marked_session'
        | 'grace_limit_reached';
    used: number;
    limit: number;
    remaining: number;
}

/**
 * Pure, deterministic check for whether an exhausted-credit user (remaining <= 0)
 * may send a grace text-only follow-up / explain message on an existing marked session.
 */
export function evaluateGraceFollowUpEligibility(params: {
    userId: string;
    hasImageData: boolean;
    followUpMode?: string | null;
    sessionId?: string | null;
    existingSession?: {
        id?: string;
        userId?: string;
        messageType?: string;
        usageMode?: string;
        graceFollowUpsUsed?: number;
        messages?: Array<{ markingContext?: any }>;
    } | null;
    limit?: number;
}): GraceFollowUpEligibilityResult {
    const limit = params.limit ?? GRACE_FOLLOWUP_LIMIT;
    const used = Math.max(0, Number(params.existingSession?.graceFollowUpsUsed || 0));
    const remaining = Math.max(0, limit - used);

    if (params.hasImageData) {
        return { allowed: false, reason: 'image_not_allowed', used, limit, remaining };
    }

    const normalizedMode = String(params.followUpMode || '').trim().toLowerCase();
    if (normalizedMode && normalizedMode !== 'chat' && normalizedMode !== 'explain') {
        return { allowed: false, reason: 'restricted_mode', used, limit, remaining };
    }

    const sid = String(params.sessionId || '').trim();
    if (!sid || sid.startsWith('temp-') || !params.existingSession) {
        return { allowed: false, reason: 'missing_session', used, limit, remaining };
    }

    if (params.existingSession.userId && params.existingSession.userId !== params.userId) {
        return { allowed: false, reason: 'session_not_owned', used, limit, remaining };
    }

    const isMarkedSession = Boolean(
        sid.startsWith('sub-') ||
        params.existingSession.messageType === 'Marking' ||
        params.existingSession.usageMode === 'marking' ||
        (Array.isArray(params.existingSession.messages) &&
            params.existingSession.messages.some((m) => Boolean(m?.markingContext)))
    );
    if (!isMarkedSession) {
        return { allowed: false, reason: 'not_marked_session', used, limit, remaining };
    }

    if (used >= limit) {
        return { allowed: false, reason: 'grace_limit_reached', used, limit, remaining: 0 };
    }

    return {
        allowed: true,
        reason: 'eligible',
        used,
        limit,
        remaining: Math.max(0, limit - used)
    };
}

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

/**
 * Resolve a user identifier (Firebase UID or email address) to a Firebase UID.
 * Returns null if an email address cannot be matched in Firestore or Firebase Auth.
 */
export async function resolveUserId(userIdOrEmail: string): Promise<string | null> {
    const trimmed = String(userIdOrEmail || '').trim();
    if (!trimmed) {
        return null;
    }

    if (!trimmed.includes('@')) {
        return trimmed;
    }

    const normalizedEmail = trimmed.toLowerCase();

    if (db) {
        const snap = await db.collection('userSubscriptions')
            .where('email', '==', normalizedEmail)
            .limit(1)
            .get();
        if (!snap.empty) {
            const subData = snap.docs[0].data();
            if (subData?.userId) {
                return subData.userId;
            }
        }
    }

    const auth = getFirebaseAuth();
    if (auth) {
        try {
            const user = await auth.getUserByEmail(normalizedEmail);
            if (user?.uid) {
                return user.uid;
            }
        } catch {
            // Fall through to return null
        }
    }

    return null;
}

/**
 * Initialize user credits when they subscribe
 */
export async function initializeUserCredits(
    userId: string,
    planId: 'free' | 'pro' | 'ultra' | 'admin_test',
    subscriptionEndDate: number
): Promise<UserCredits> {
    const now = Date.now();
    const totalCredits = CREDIT_CONFIG.planCredits[planId];

    const userCredits: UserCredits = {
        userId,
        planId,
        totalCredits,
        usedCredits: 0,
        remainingCredits: totalCredits,
        resetDate: subscriptionEndDate,
        createdAt: now,
        updatedAt: now
    };

    await db.collection('userCredits').doc(userId).set(userCredits);
    console.log(`✅ Initialized ${totalCredits} credits for user ${userId} (${planId}), reset: ${new Date(subscriptionEndDate).toISOString()}`);

    return userCredits;
}

/**
 * Get user credits
 */
export async function getUserCredits(userId: string): Promise<UserCredits> {
    const docRef = db.collection('userCredits').doc(userId);
    const doc = await docRef.get();

    if (doc.exists) {
        return doc.data() as UserCredits;
    }

    // SELF-HEALING: New user signed up but has no Firestore credit record yet.
    // Atomically initialize them on the 'free' plan so concurrent requests cannot race.
    const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (snap.exists) {
            return { credits: snap.data() as UserCredits, created: false };
        }

        const now = Date.now();
        const totalCredits = CREDIT_CONFIG.planCredits['free'];
        const thirtyDaysInMs = 30 * 24 * 60 * 60 * 1000;
        const resetDate = now + thirtyDaysInMs;

        const newUserCredits: UserCredits = {
            userId,
            planId: 'free',
            totalCredits,
            usedCredits: 0,
            remainingCredits: totalCredits,
            resetDate,
            createdAt: now,
            updatedAt: now
        };

        tx.create(docRef, newUserCredits);
        return { credits: newUserCredits, created: true };
    });

    if (result.created) {
        console.log(`[CREDITS] Initializing missing credit record for new user: ${userId}`);
        console.log(`✅ Initialized ${result.credits.totalCredits} credits for user ${userId} (free), reset: ${new Date(result.credits.resetDate).toISOString()}`);
        AdminAlertService.startNewUserWatchTimer(userId);
    }

    return result.credits;
}

/**
 * Check if user has enough credits
 * Self-healing: auto-initializes credits for users without a record,
 * and reconciles plan drift when subscriptions expire or change.
 */
export async function checkCredits(
    userId: string,
    estimatedCost: number,
    currentPlan?: 'free' | 'pro' | 'ultra' | 'admin_test'
): Promise<{
    canProceed: boolean;
    warning?: string;
    remaining: number;
    errorCode?: 'CREDITS_EXHAUSTED' | 'OVERDRAFT_LIMIT_EXCEEDED';
    creditsNeeded?: number;
}> {
    let credits = await getUserCredits(userId);

    // Reconcile if the subscription plan has changed since the credit record was created
    // Only reconcile if currentPlan was explicitly provided (avoids false downgrade on missing param)
    // NOTE: admin_test accounts are permanently protected from plan drift downgrade
    if (currentPlan && credits.planId !== currentPlan && credits.planId !== 'admin_test') {
        console.log(`🔄 [CREDIT] Plan drift detected: record=${credits.planId}, actual=${currentPlan}. Reconciling...`);
        await updateCreditsOnPlanChange(
            userId,
            credits.planId,
            currentPlan,
            Date.now() + 30 * 24 * 60 * 60 * 1000
        );
        credits = await getUserCredits(userId) as UserCredits;
    }

    const creditsNeeded = costToCredits(estimatedCost);
    const remaining = credits.remainingCredits;

    // BLOCK if negative or zero
    if (remaining <= 0) {
        return {
            canProceed: false,
            warning: `❌ You have exhausted your credits (${remaining.toFixed(2)} remaining). Please top up to continue using AI features.`,
            remaining,
            errorCode: 'CREDITS_EXHAUSTED',
            creditsNeeded
        };
    }

    // Safety Cap: Block if the transaction itself exceeds 50 pages ($1.00 / 100 credits) AND they are relying on an overdraft
    const MAX_OVERDRAFT_CREDITS = 100;
    if (creditsNeeded > MAX_OVERDRAFT_CREDITS && creditsNeeded > remaining) {
        return {
            canProceed: false,
            warning: `❌ Upload too large. Estimated cost (${creditsNeeded} credits) exceeds the ${MAX_OVERDRAFT_CREDITS}-credit safety limit for overdrafts.`,
            remaining,
            errorCode: 'OVERDRAFT_LIMIT_EXCEEDED',
            creditsNeeded
        };
    }

    // Otherwise, PROCEED! (Allowing overdrafts up to the safety limit)
    if (remaining < 5) {
        return {
            canProceed: true,
            warning: `⚠️ Low credits: ${remaining.toFixed(2)} remaining. Consider upgrading your plan.`,
            remaining
        };
    }

    return {
        canProceed: true,
        remaining
    };
}

/**
 * Deduct credits after marking completes
 * NO REFUNDS - all estimated credits are consumed
 */
export async function deductCredits(
    userId: string,
    actualCost: number,
    sessionId: string
): Promise<void> {
    const creditsToDeduct = costToCredits(actualCost);
    const userCreditsRef = db.collection('userCredits').doc(userId);

    const doc = await userCreditsRef.get();
    if (!doc.exists) {
        console.warn(`⚠️ No credits record for user ${userId}, skipping deduction`);
        return;
    }

    const credits = doc.data() as UserCredits;
    const now = Date.now();

    // Deduct credits (can go negative)
    const newUsed = Math.round((credits.usedCredits + creditsToDeduct) * 100) / 100;
    const newRemaining = Math.round((credits.totalCredits - newUsed) * 100) / 100;

    await userCreditsRef.update({
        usedCredits: newUsed,
        remainingCredits: newRemaining,
        updatedAt: now
    });

    console.log(`💳 Deducted ${creditsToDeduct.toFixed(2)} credits from user ${userId} (session: ${sessionId}), remaining: ${newRemaining.toFixed(2)}`);
}

/**
 * Reset credits on subscription renewal (Stripe webhook)
 */
export async function resetCreditsOnRenewal(
    userId: string,
    planId: 'free' | 'pro' | 'ultra' | 'admin_test',
    nextRenewalDate: number
): Promise<void> {
    const totalCredits = CREDIT_CONFIG.planCredits[planId];
    const now = Date.now();

    await db.collection('userCredits').doc(userId).set({
        userId,
        planId,
        totalCredits,
        usedCredits: 0,
        remainingCredits: totalCredits,
        resetDate: nextRenewalDate,
        updatedAt: now,
        createdAt: now // Will be overwritten if exists
    }, { merge: true });

    console.log(`🔄 Reset credits for user ${userId}: ${totalCredits} credits (${planId}), next reset: ${new Date(nextRenewalDate).toISOString()}`);
}

/**
 * Update credits on plan change
 */
export async function updateCreditsOnPlanChange(
    userId: string,
    oldPlanId: string,
    newPlanId: 'free' | 'pro' | 'ultra' | 'admin_test',
    subscriptionEndDate: number
): Promise<void> {
    const userCreditsRef = db.collection('userCredits').doc(userId);
    const doc = await userCreditsRef.get();

    const newPlanCredits = CREDIT_CONFIG.planCredits[newPlanId];
    const now = Date.now();

    if (!doc.exists) {
        // Initialize if doesn't exist
        await initializeUserCredits(userId, newPlanId, subscriptionEndDate);
        return;
    }

    const currentCredits = doc.data() as UserCredits;
    const levels: Record<string, number> = { free: 0, pro: 1, ultra: 2, admin_test: 3 };
    const isUpgrade = levels[newPlanId] > levels[oldPlanId];

    // Special Protection: Admin test accounts should NEVER lose their test credit pool
    const isAdminAccount = oldPlanId === 'admin_test' || currentCredits.planId === 'admin_test' || newPlanId === 'admin_test';

    if (isUpgrade) {
        // Upgrade: Keep unused + add new allocation
        const newRemaining = currentCredits.remainingCredits + newPlanCredits;
        await userCreditsRef.update({
            planId: newPlanId,
            totalCredits: newPlanCredits,
            remainingCredits: newRemaining,
            usedCredits: Math.max(0, newPlanCredits - newRemaining), // Recalculate
            resetDate: subscriptionEndDate,
            updatedAt: now
        });
        console.log(`⬆️ Upgrade: ${oldPlanId} → ${newPlanId}, credits: ${currentCredits.remainingCredits} + ${newPlanCredits} = ${newRemaining}`);
    } else {
        // Downgrade / Expiration: Carry forward remaining credits (do not forfeit unused credits)
        const newRemaining = isAdminAccount
            ? Math.max(currentCredits.remainingCredits, CREDIT_CONFIG.planCredits.admin_test)
            : Math.max(currentCredits.remainingCredits, newPlanCredits);
        const newTotal = Math.max(currentCredits.totalCredits, newPlanCredits);

        await userCreditsRef.update({
            planId: newPlanId,
            totalCredits: newTotal,
            remainingCredits: newRemaining,
            usedCredits: Math.max(0, currentCredits.usedCredits || 0),
            resetDate: subscriptionEndDate,
            updatedAt: now
        });
        console.log(`⬇️ Plan change (carry forward): ${oldPlanId} → ${newPlanId}, credits preserved: ${currentCredits.remainingCredits} → ${newRemaining}`);
    }
}

/**
 * Admin: Reset user credits to plan default allocation
 */
export async function adminResetCredits(userId: string): Promise<void> {
    const userCreditsRef = db.collection('userCredits').doc(userId);
    const doc = await userCreditsRef.get();

    if (!doc.exists) {
        throw new Error('Credits not initialized for this user');
    }

    const credits = doc.data() as UserCredits;
    const planCredits = CREDIT_CONFIG.planCredits[credits.planId];
    const now = Date.now();

    await userCreditsRef.update({
        usedCredits: 0,
        remainingCredits: planCredits,
        updatedAt: now
    });

    console.log(`🔧 Admin: Reset credits for user ${userId} to ${planCredits} (${credits.planId} plan)`);
}

/**
 * Admin: Adjust user credits by a specific amount (positive or negative)
 */
export async function adminAdjustCredits(userId: string, adjustment: number): Promise<UserCredits> {
    if (!Number.isFinite(adjustment)) {
        throw new Error('Adjustment must be a finite number');
    }

    const userCreditsRef = db.collection('userCredits').doc(userId);
    const doc = await userCreditsRef.get();

    if (!doc.exists) {
        throw new Error('Credits not initialized for this user');
    }

    const credits = doc.data() as UserCredits;
    const newRemaining = Math.round(Math.max(0, credits.remainingCredits + adjustment) * 100) / 100;
    const newUsed = Math.round((credits.totalCredits - newRemaining) * 100) / 100;
    const now = Date.now();

    await userCreditsRef.update({
        usedCredits: newUsed,
        remainingCredits: newRemaining,
        updatedAt: now
    });

    console.log(`🔧 Admin: Adjusted credits for user ${userId}: ${credits.remainingCredits} ${adjustment >= 0 ? '+' : ''}${adjustment} = ${newRemaining}`);

    return {
        ...credits,
        usedCredits: newUsed,
        remainingCredits: newRemaining,
        updatedAt: now
    };
}

export default {
    resolveUserId,
    initializeUserCredits,
    getUserCredits,
    checkCredits,
    deductCredits,
    resetCreditsOnRenewal,
    updateCreditsOnPlanChange,
    adminResetCredits,
    adminAdjustCredits
};
