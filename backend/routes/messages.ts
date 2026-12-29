/**
 * Messages API Routes - UnifiedMessage System
 * Single source of truth for all chat, marking, and question data
 */

import express from 'express';
import { FirestoreService } from '../services/firestoreService.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { MarkingServiceLocator } from '../services/marking/MarkingServiceLocator.js';
import { createUserMessage, createAIMessage, createChatProgressData, handleAIMessageIdForEndpoint } from '../utils/messageUtils.js';
import { ProgressTracker, getStepsForMode } from '../utils/progressTracker.js';
import type { UnifiedMessage, QuestionPart } from '../types/index.js';
import { isValidSuggestedFollowUpMode as isFollowUpMode } from '../config/suggestedFollowUpConfig.js';
import { checkCredits, deductCredits, evaluateGraceFollowUpEligibility, GRACE_FOLLOWUP_LIMIT } from '../services/creditService.js';
import UsageTracker from '../utils/UsageTracker.js';
import { GuestUsageService } from '../services/guestUsageService.js';
import SubscriptionService from '../services/subscriptionService.js';
import { getFirebaseAuth, getFirestore, getUserRole } from '../config/firebase.js';
import { AdminAlertService, type SessionDigestUploadedFile } from '../services/AdminAlertService.js';
import { CompletionNotificationService } from '../services/CompletionNotificationService.js';
import { runWithLogCapture, type CapturedLogResult } from '../utils/RequestLogCapture.js';

const router = express.Router();

/**
 * Explicitly routes short, command-style messages to SuggestedFollowUpService without
 * hijacking conversational questions like "Why didn't you follow my marking scheme?"
 * or "Compare my answer to the model answer".
 */
export function detectExplicitFollowUpMode(message?: string, explicitMode?: string): string | undefined {
  if (explicitMode && isFollowUpMode(explicitMode)) {
    return explicitMode;
  }
  const trimmed = String(message || '').trim();
  if (!trimmed || trimmed.length > 75) return explicitMode;
  if (/\b(?:why|did\s+you|didn'?t|don'?t|ignore|compare|instead|mistake|wrong|fair|agree|disagree|lose|lost|should\s+i|how\s+do|what\s+if)\b/i.test(trimmed)) {
    return explicitMode;
  }
  if (/^(?:please\s+)?(?:give|show|generate|create|make)?(?:\s+me)?\s*(?:some\s+)?similar\s+practice(?:\s+questions?)?(?:\s+for\s+q(?:uestion)?\s*\d+[a-z0-9]*)?[.!?]*$/i.test(trimmed)) {
    return 'similarquestions';
  }
  if (/^(?:please\s+)?(?:give|show|generate|write)?(?:\s+me)?\s*(?:the\s+|a\s+)?model\s+answers?(?:\s+for\s+q(?:uestion)?\s*\d+[a-z0-9]*)?[.!?]*$/i.test(trimmed)) {
    return 'model-answer';
  }
  if (/^(?:please\s+)?(?:give|show|explain)?(?:\s+me)?\s*(?:the\s+)?mark(?:ing)?\s*scheme(?:\s+for\s+q(?:uestion)?\s*\d+[a-z0-9]*)?[.!?]*$/i.test(trimmed)) {
    return 'marking-scheme';
  }
  return explicitMode;
}

/**
 * Returns true when a follow-up question asks about the whole paper/exam overall,
 * preventing passive scroll-driven `activeQuestionId` from narrowing the AI's context.
 */
export function isGlobalPaperQuery(message?: string): boolean {
  const text = String(message || '').trim();
  if (!text) return false;
  return /\b(?:whole\s+paper|entire\s+paper|overall|total\s+(?:score|marks?)|raw\s+(?:score|marks?)|final\s+(?:score|marks?|grade)|ums(?:\s+(?:score|marks?|grade|points?|conversion|table))?|what(?:'s|s|\s+is)?\s+my\s+(?:ums|grade|score|mark|marks|percentage|final\s+mark)|my\s+(?:ums|overall\s+grade|final\s+grade|percentage)|all\s+(?:my\s+)?(?:questions?|mistakes?|errors?|answers?|marks?)|weakest|strongest|summary|grade\s+boundar\w*|what\s+(?:[a-z0-9-]+\s+){0,2}grade|predicted\s+grade|estimated\s+grade|across\s+the\s+paper|every\s+question|how\s+did\s+i\s+do|paper\s+feedback)\b/i.test(text);
}

/**
 * Detects explicit imperative re-mark / score-update requests (never hypothetical "what if" queries)
 * so the UI can surface a safe 1-click "Apply & Re-Mark (Free)" button.
 */
export function detectRemarkIntentFromChat(
  message?: string,
  referencedQuestionIds: string[] = []
): { instruction: string; targetQuestionNumber: string | null } | null {
  const text = String(message || '').trim();
  if (text.length < 6) return null;
  if (/\b(?:what\s+if|would\s+i\s+get|could\s+i\s+get|hypothetical)\b/i.test(text)) {
    return null;
  }
  const isExplicitRemark = /\b(?:re-?mark|re-?grade|mark\s+(?:it|this|that|my\s+paper|q(?:uestion)?\s*\d+)?\s*again|grade\s+(?:it|this|that|my\s+paper|q(?:uestion)?\s*\d+)?\s*again|update\s+my\s+(?:mark|marks|score|grade)|change\s+my\s+(?:mark|marks|score|grade))\b/i.test(text);
  if (!isExplicitRemark) return null;
  return {
    instruction: text,
    targetQuestionNumber: referencedQuestionIds.length === 1 ? referencedQuestionIds[0] : null
  };
}

/**
 * Extracts and strips structured `[OFFER_REMARK: Q=<num|ALL> | <instruction>]` control tags emitted
 * by the follow-up tutor so the UI button is strictly coupled to what the AI promises.
 */
export function extractRemarkOfferTag(text: string): {
  cleanedText: string;
  remarkAction: { instruction: string; targetQuestionNumber: string | null } | null;
} {
  const raw = String(text || '');
  if (!raw || !/\[OFFER_REMARK:/i.test(raw)) {
    return { cleanedText: raw, remarkAction: null };
  }
  const tagRegex = /\[OFFER_REMARK:\s*(?:Q\s*=\s*([^|\]]+?)\s*\|\s*)?([^\]]+)\]/gi;
  let remarkAction: { instruction: string; targetQuestionNumber: string | null } | null = null;
  for (const m of raw.matchAll(tagRegex)) {
    const rawQ = String(m[1] || '').trim().replace(/^q/i, '');
    const instruction = String(m[2] || '').trim();
    if (!instruction) continue;
    const isAll = !rawQ || /^all$/i.test(rawQ);
    remarkAction = {
      instruction,
      targetQuestionNumber: isAll ? null : rawQ
    };
    break;
  }
  const cleanedText = raw.replace(/\s*\[OFFER_REMARK:[^\]]*\]/gi, '').trim();
  return { cleanedText, remarkAction };
}

/**
 * Format "Your Work" section from marking context using clean nested structure
 */
function formatYourWorkSection(parts: QuestionPart[], questionNumber: string): string {
  if (!parts || parts.length === 0) return '';

  // Helper to ensure LaTeX has proper backslashes and formatting
  const fixLatexAndMath = (text: string): string => {
    if (!text) return '';

    // 1. Restore missing backslashes for common OCR commands
    let fixed = text
      .replace(/(?<!\\)frac\s*{/g, '\\frac{')
      .replace(/(?<!\\)sqrt\s*{/g, '\\sqrt{')
      .replace(/(?<!\\)times(\s|$)/g, '\\times$1')
      .replace(/(?<!\\)div(\s|$)/g, '\\div$1')
      .replace(/(?<!\\)degree/g, '\\degree')
      .replace(/(?<!\\)pm/g, '\\pm');

    // 2. Wrap in $ if it contains LaTeX commands and is NOT already wrapped
    // We check for \ (backslash), ^ (superscript), or _ (subscript)
    const hasLatex = /[\\^_{}]/.test(fixed);
    const isWrapped = fixed.trim().startsWith('$') && fixed.trim().endsWith('$');

    if (hasLatex && !isWrapped) {
      // Proactively wrap in math delimiters for the frontend renderer
      return `$${fixed.trim()}$`;
    }

    // 3. Simple text-based cleanup if no LaTeX
    return fixed
      .replace(/\\times/g, '×')
      .replace(/\\div/g, '÷')
      .replace(/\^{([^}]+)}/g, '<sup>$1</sup>')
      .replace(/\^(\d)/g, '<sup>$1</sup>')
      .replace(/_{([^}]+)}/g, '<sub>$1</sub>')
      .replace(/_(\d)/g, '<sub>$1</sub>');
  };

  let output = `:::your-work\n`;
  output += `YOUR WORK:\n`;

  output += `${questionNumber}\n`;

  parts.forEach((part) => {
    part.marks.forEach((mark, markIdx) => {
      const cleanWork = mark.work ? fixLatexAndMath(mark.work) : '';

      // First mark of a part (a, b...) gets the label
      // FIX: Don't repeat the question number if the part is exactly the question number (for single part questions)
      const isSinglePartHeader = part.part === questionNumber || !part.part;
      const partLabel = (markIdx === 0 && part.part && !isSinglePartHeader) ? `${part.part}) ` : '';

      // Alignment padding: if we don't have a part label (subsequent marks), we must pad its space
      const partPadding = (markIdx > 0 && part.part) ? ' '.repeat(part.part.length + 2) : '';

      output += `${partLabel}${partPadding}${cleanWork} -- ${mark.code} - ${mark.reasoning}\n`;
    });
  });

  output += `:::\n\n`;
  return output;
}


export function formatYourWork(
  markingContext: any,
  questionNumber: string
): string {
  if (!markingContext || !markingContext.questionResults) {
    return '';
  }

  // Find question result
  const questionResult = markingContext.questionResults.find(
    (q: any) => String(q.number) === String(questionNumber)
  );

  if (!questionResult || !questionResult.parts || questionResult.parts.length === 0) {
    return '';
  }

  return formatYourWorkSection(questionResult.parts, questionNumber);
}


/**
 * POST /messages/chat
 * Unified chat endpoint - handles conversational flow with session management
 * Supports both authenticated and anonymous users
 */
router.post('/chat', optionalAuth, async (req, res) => {
  try {
    const chatUserId = req.user?.uid;
    if (chatUserId) {
      AdminAlertService.markUserActive(chatUserId);
    }

    const {
      message,
      imageData,
      model = 'auto',
      sessionId,
      mode,
      aiMessageId,
      sourceMessageId,
      contextQuestionId,
      messageId // Extract user message ID if provided
    } = req.body;

    // Instantiate UsageTracker for this request
    const usageTracker = new UsageTracker();

    // Resolve tier aliases ('auto', 'fast', 'thinking', etc.) to the canonical Gemini model ID
    const { resolveModelTier } = await import('../config/aiModels.js');
    let resolvedModel = resolveModelTier(model || 'auto');

    // Use authenticated user ID or anonymous
    const userId = req.user?.uid || 'anonymous';
    const isAuthenticated = !!req.user?.uid;
    const userIP = req.ip || '0.0.0.0';

    console.log(`[CHAT DEBUG] Message: "${message?.substring(0, 50) || ''}...", Mode: ${mode}, Session: ${sessionId}`);

    // 🛑 THE GUARD: Anti-Ghost Strategy
    // Prevent initializing chat with temporary or incomplete marking sessions
    if (sessionId) {
      if (sessionId.startsWith('temp-')) {
        console.warn(`⚠️ [CHAT] Rejected temp- session: ${sessionId}`);
        return res.status(400).json({ success: false, error: "Session not ready or invalid." });
      }
      if (sessionId.startsWith('sub-') && isAuthenticated) {
        const sessionExists = await FirestoreService.getUnifiedSession(sessionId);
        if (!sessionExists) {
          console.warn(`⚠️ [CHAT] Rejected non-existent sub- session: ${sessionId}`);
          return res.status(400).json({ success: false, error: "Marking session not ready or invalid." });
        }
      }
    }

    // --- NEW: Guest Usage Limit Check ---
    if (!isAuthenticated) {
      const { GuestUsageService } = await import('../services/guestUsageService.js');
      const limitInfo = await GuestUsageService.checkLimit(userIP);
      if (!limitInfo.allowed) {
        return res.status(403).json({
          success: false,
          error: 'Guest limit reached',
          limit_reached: true,
          remaining: 0
        });
      }
    }

    // Validate required fields - allow empty message if imageData is provided
    if ((!message || typeof message !== 'string') && !imageData) {
      return res.status(400).json({
        success: false,
        error: 'Message or image data is required'
      });
    }

    // Auto-resolve follow-up mode ONLY for explicit UI mode buttons or short exact commands
    // (never hijack conversational questions mentioning "marking scheme" or "model answer").
    const followUpMode = detectExplicitFollowUpMode(message, mode);

    // Check credits before uploading images or creating sessions (skip for anonymous users).
    // When credits are exhausted (<= 0), allow up to GRACE_FOLLOWUP_LIMIT (10) text-only Q&A / Explain
    // follow-up turns on an existing marked session (forced 'fast' model, zero extra negative debt).
    let creditWarning: string | undefined;
    let isGraceFollowUp = false;
    let graceFollowUpsNextUsed = 0;
    if (isAuthenticated && userId !== 'anonymous') {
      try {
        const estimatedCost = ((imageData ? imageData.length / 1000 : 0) + (message?.length || 0) / 100) * 0.001;
        const userPlan = (req as any).userPlan;
        const creditCheck = await checkCredits(userId, estimatedCost, userPlan);
        creditWarning = creditCheck.warning;

        if (!creditCheck.canProceed) {
          const existingSessionForGrace =
            sessionId && typeof sessionId === 'string' && !sessionId.startsWith('temp-')
              ? await FirestoreService.getUnifiedSession(sessionId)
              : null;

          const graceCheck = evaluateGraceFollowUpEligibility({
            userId,
            hasImageData: Boolean(imageData),
            followUpMode,
            sessionId,
            existingSession: existingSessionForGrace as any,
          });

          if (graceCheck.allowed) {
            isGraceFollowUp = true;
            graceFollowUpsNextUsed = graceCheck.used + 1;
            resolvedModel = resolveModelTier('fast');
            console.log(
              `💬 [GRACE-FOLLOWUP] Allowing free follow-up ${graceFollowUpsNextUsed}/${graceCheck.limit} for depleted user ${userId} (session: ${sessionId}, forced model: ${resolvedModel})`
            );
          } else {
            const graceLimitReached = graceCheck.reason === 'grace_limit_reached';
            const errorMsg = graceLimitReached
              ? `You have used all ${graceCheck.limit} free follow-up questions for this marked paper. Please top up or upgrade to continue.`
              : creditCheck.warning;
            return res.status(403).json({
              success: false,
              error: errorMsg,
              credits_exhausted: true,
              grace_limit_reached: graceLimitReached,
              grace_reason: graceCheck.reason,
              grace_used: graceCheck.used,
              grace_limit: graceCheck.limit,
              remaining: creditCheck.remaining
            });
          }
        }

        if (creditWarning && !isGraceFollowUp) {
          console.log(`💳 Credit warning for user ${userId}: ${creditWarning}`);
        }
      } catch (error) {
        console.error('❌ Credit check failed:', error);
      }
    }

    // Upload image to Firebase Storage if imageData is provided
    let imageLink = null;
    if (imageData && isAuthenticated) {
      try {
        const { ImageStorageService } = await import('../services/imageStorageService');
        imageLink = await ImageStorageService.uploadImage(
          imageData,
          userId,
          sessionId || `temp-${Date.now()}`,
          'original'
        );
      } catch (error) {
        console.error('❌ Failed to upload follow-up image:', error);
        // Continue without imageLink for unauthenticated users
      }
    }

    let currentSessionId = sessionId;
    let sessionTitle = 'Chat Session';

    const hasExplicitQuestionInMessage = /(?:question|q)\s*\d+/i.test(String(message || ''));
    const isGlobalPaperFollowUp = Boolean(message && !hasExplicitQuestionInMessage && isGlobalPaperQuery(message));
    const persistedUserContextQuestionId = isGlobalPaperFollowUp ? undefined : contextQuestionId;

    // Create user message using factory (only for authenticated users)
    let userMessage = null;
    if (isAuthenticated) {
      userMessage = createUserMessage({
        messageId: messageId, // Use the ID from the frontend to ensure consistency (matches field in UserMessageOptions)
        content: message || (imageData ? 'Image uploaded' : ''),
        imageLink: imageLink, // Only for authenticated users
        imageData: imageData, // For both authenticated and unauthenticated users
        sessionId: sessionId,
        model: resolvedModel,
        contextQuestionId: persistedUserContextQuestionId
      });

    }

    // Session management - use provided sessionId or create new one
    if (!currentSessionId) {
      // Create a real session in unifiedSessions for authenticated users only

      if (isAuthenticated) {
        const newSessionId = `session-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        // Create session with user message - both frontend and backend need it
        currentSessionId = await FirestoreService.createUnifiedSessionWithMessages({
          sessionId: newSessionId,
          title: sessionTitle,
          userId: userId,
          messageType: 'Chat',
          messages: [userMessage], // Include user message in database
          usageMode: 'chat'
        });
      } else {
        // For anonymous users, use provided sessionId or create a permanent one
        currentSessionId = sessionId || `session-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      }
    }

    // Generate AI response using real AI service
    let aiResponse: string;
    let apiUsed = 'Unknown API';
    let finalProgressData: any = null;
    let contextualResult: any = null;
    let contextSummary: string | undefined = undefined; // Declare at function scope
    let pendingPreMarkingState: {
      requiresMarkingScheme: boolean;
      canStartMarkingFromPreCheck: boolean;
      detectedSubjectName?: string;
      paperCodeHint?: string;
      uploadedPageCount?: number;
      handwrittenPageCount?: number;
      hasCustomUserInstructions?: boolean;
      customUserInstructions?: string;
    } | undefined = undefined;
    let suggestedRemarkAction: { instruction: string; targetQuestionNumber: string | null } | null = null;
    let hasActiveMarkingContextInSession = false;
    let effectiveRemarkContextQ: string | null = null;
    const startTime = Date.now();

    let capturedChatLogs: CapturedLogResult | null = null;
    try {
      await runWithLogCapture(
        `chat-${currentSessionId || Date.now()}`,
        async () => {
          if (process.env.LOG_AI_MARKING_USER_PROMPT === 'true') {
            console.log('\n💬 [CHAT-INPUT] FULL STUDENT INPUT:');
            console.log(`Mode: ${followUpMode || mode || 'chat'} | Session: ${currentSessionId} | ContextQ: ${contextQuestionId || 'all'}`);
            console.log(message || (imageData ? '[Image uploaded without text]' : '[Empty]'));
            console.log('------------------------------------------------------------------');
          }

          if (isFollowUpMode(followUpMode)) {
        // Handle all follow-up requests using the centralized service
        const { SuggestedFollowUpService } = await import('../services/marking/suggestedFollowUpService.js');

        const followUpResult = await SuggestedFollowUpService.handleSuggestedFollowUp({
          mode: followUpMode,
          sessionId: currentSessionId,
          sourceMessageId,
          model: resolvedModel,
          detectedQuestion: req.body.detectedQuestion, // Pass detectedQuestion from request (for unauthenticated users)
          tracker: usageTracker, // NEW: pass tracker for usage stats
          contextQuestionId: contextQuestionId // Pass contextQuestionId so it only generates for the specific question if requested
        });

        aiResponse = followUpResult.response;
        apiUsed = followUpResult.apiUsed;
        finalProgressData = followUpResult.progressData;
        // Store usageTokens for processingStats
        contextualResult = {
          response: followUpResult.response,
          apiUsed: followUpResult.apiUsed,
          usageTokens: followUpResult.usageTokens || 0,
          inputTokens: usageTracker.getTotalInputOutput().inputTokens,
          outputTokens: usageTracker.getTotalInputOutput().outputTokens
        };
      } else {
        // For text-only messages, use contextual response with progress tracking

        const progressTracker = new ProgressTracker(getStepsForMode('text'), (data) => {
          finalProgressData = data;
        });

        // Start with AI thinking step
        progressTracker.startStep('ai_thinking');

        // First get existing session messages for context
        let chatHistory: any[] = [];
        contextSummary = undefined; // Reset for this block
        let resolvedSubjectProfile: any = undefined;
        let attachedSessionImages: string[] = [];

        if (currentSessionId && isAuthenticated) {
          try {
            const existingSession = await FirestoreService.getUnifiedSession(currentSessionId);
            if (existingSession?.messages) {
              const { ChatContextBuilder } = await import('../services/marking/ChatContextBuilder.js');
              const { resolveSubjectProfile } = await import('../config/subjectProfiles.js');

              // INJECT: Find rich marking context from the assistant's marking result
              const lastMarkingMessage = [...existingSession.messages].reverse().find(msg => (msg as any).markingContext);
              const hasActiveMarkingContext = Boolean(lastMarkingMessage && (lastMarkingMessage as any).markingContext);
              hasActiveMarkingContextInSession = hasActiveMarkingContext;

              // Extract any question numbers explicitly mentioned in the student's message (e.g. "Why did I lose marks on Question 1c and Question 3a?" -> ["1", "3"])
              const referencedQuestionIds = hasActiveMarkingContext
                ? ChatContextBuilder.extractReferencedQuestionNumbers(
                    message,
                    (lastMarkingMessage as any)?.markingContext?.questionResults
                  )
                : [];
              // Prevent passive scroll-driven activeQuestionId from narrowing global/paper-wide questions
              const effectiveScrollContextQ =
                referencedQuestionIds.length === 0 && isGlobalPaperQuery(message)
                  ? undefined
                  : (contextQuestionId ? String(contextQuestionId) : undefined);
              const targetContextQuestionIds = hasActiveMarkingContext
                ? (referencedQuestionIds.length > 0
                    ? Array.from(new Set([...referencedQuestionIds, ...(effectiveScrollContextQ ? [effectiveScrollContextQ] : [])]))
                    : (effectiveScrollContextQ ? [effectiveScrollContextQ] : []))
                : [];
              if (hasActiveMarkingContext) {
                suggestedRemarkAction = detectRemarkIntentFromChat(message, referencedQuestionIds);
              }

              // Only filter chatHistory by contextQuestionId when the session actually has graded question results
              // matching that question — and NEVER filter out upload/error/requiresMarkingScheme messages!
              const effectiveContextQuestionId = targetContextQuestionIds.length === 1
                ? targetContextQuestionIds[0]
                : (targetContextQuestionIds.length > 1 ? targetContextQuestionIds[0] : undefined);
              effectiveRemarkContextQ = effectiveContextQuestionId || null;

              const totalExistingMsgs = existingSession.messages.length;
              // Always keep the immediately preceding 2 exchanges (4 messages) even when ContextQ switches
              // (e.g. AUTO focus locking onto a question), so follow-up clarifications never lose memory of the prior turn.
              const recentTailStartIdx = Math.max(0, totalExistingMsgs - 4);

              chatHistory = existingSession.messages
                .filter((msg, idx) => {
                  if (targetContextQuestionIds.length === 0) return true;
                  if (idx >= recentTailStartIdx) return true;
                  const isUploadOrSystemEvent =
                    msg.role === 'system' ||
                    Boolean((msg as any).markingContext) ||
                    Boolean((msg as any).requiresMarkingScheme) ||
                    Boolean((msg as any).errorCode) ||
                    Boolean((msg as any).canMarkAnyway) ||
                    Boolean((msg as any).canRetryUpload) ||
                    Boolean((msg as any).canUploadCorrectedFile) ||
                    (Array.isArray((msg as any).pdfContexts) && (msg as any).pdfContexts.length > 0) ||
                    Boolean((msg as any).originalFileName);
                  return targetContextQuestionIds.includes(String((msg as any).contextQuestionId)) || isUploadOrSystemEvent;
                })
                .map(msg => {
                  let content = msg.content;
                  // If we have a specific context, and this message is the "all questions" marking context,
                  // truncate it to just a placeholder to prevent AI from seeing details of OTHER questions.
                  if (targetContextQuestionIds.length > 0 && (msg as any).markingContext && !msg.role.startsWith('user')) {
                    content = `[Marking report for all questions - Follow specific context prompt for Question ${targetContextQuestionIds.join(', ')} details]`;
                  }
                  return {
                    role: msg.role,
                    content: content
                  };
                });

              const {
                inventoryPrompt,
                detectedSubjectHint,
                paperCodeHint,
                pendingPreMarkingState: detectedPendingState
              } = ChatContextBuilder.formatSessionUploadInventory(existingSession.messages, message);
              pendingPreMarkingState = detectedPendingState;

              if (lastMarkingMessage && (lastMarkingMessage as any).markingContext) {
                const markingContext = { ...(lastMarkingMessage as any).markingContext };

                // Hydrate estimated/resolved grade from the Summary panel payload if markingContext.grade is missing
                // (ensures chat AI always sees the exact Grade & estimated boundaries shown to the student on screen).
                if (!markingContext.grade && (lastMarkingMessage as any).performanceSummary) {
                  try {
                    const parsedSummary = typeof (lastMarkingMessage as any).performanceSummary === 'string'
                      ? JSON.parse((lastMarkingMessage as any).performanceSummary)
                      : (lastMarkingMessage as any).performanceSummary;
                    if (parsedSummary?._type === 'AI_SUMMARY_V2' && parsedSummary?.grading?.boundaries) {
                      markingContext.grade = {
                        achieved: parsedSummary.grading.grade,
                        predicted: parsedSummary.grading.predictedGrade,
                        boundaryType: parsedSummary.grading.boundariesSource === 'estimated' ? 'Estimated' : 'Official',
                        boundaries: parsedSummary.grading.boundaries
                      };
                    }
                  } catch {
                    // Ignore non-JSON summary formats
                  }
                }

                // Dynamic historical DB grade boundary lookup when follow-up asks for a grade
                // and the exact paper series was not matched during marking.
                if (!markingContext.grade && message) {
                  try {
                    const { GradeBoundaryService } = await import('../services/marking/GradeBoundaryService.js');
                    const clues = GradeBoundaryService.inferExamCluesForGradeLookup({
                      userMessage: message,
                      markingContext
                    });
                    if (clues.isGradeQuery && (clues.examBoard || clues.examCode)) {
                      const hist = await GradeBoundaryService.findLatestHistoricalGradeBoundary({
                        ...clues,
                        totalMarks: Number(markingContext.overallScore?.total || 0),
                        studentScore: Number(markingContext.overallScore?.awarded || 0)
                      });
                      if (hist) {
                        markingContext.grade = {
                          predicted: hist.predictedGrade || undefined,
                          boundaryType: `Historical Reference (${hist.referenceLabel})`,
                          boundaries: hist.boundaries,
                          isHistoricalReference: true,
                          referenceLabel: hist.referenceLabel
                        };
                      }
                    }
                  } catch {
                    // Non-fatal: prompt still provides clearly-labeled indicative guidance
                  }
                }

                // Populate followUpHistory from the recent chat history
                // We pair User -> Assistant messages to create coherent history entries
                const followUpHistory = [];
                const msgs = existingSession.messages;

                // Collect all user->assistant pairs first so we can always retain the last 2 exchanges
                const allPairs: Array<{ userIdx: number; assistantIdx: number }> = [];
                for (let i = 0; i < msgs.length - 1; i++) {
                  if (msgs[i].role === 'user' && msgs[i + 1]?.role === 'assistant') {
                    allPairs.push({ userIdx: i, assistantIdx: i + 1 });
                  }
                }
                const recentPairStart = Math.max(0, allPairs.length - 2);

                for (let p = 0; p < allPairs.length; p++) {
                  const { userIdx: i, assistantIdx: j } = allPairs[p];
                  // Always include the last 2 exchanges, upload/error/requiresMarkingScheme turns, OR turns matching targetContextQuestionIds
                  const isRecentExchange = p >= recentPairStart;
                  const isImportantTurn =
                    Boolean((msgs[j] as any).requiresMarkingScheme) ||
                    Boolean((msgs[j] as any).errorCode) ||
                    Boolean((msgs[j] as any).canMarkAnyway) ||
                    Boolean((msgs[j] as any).canRetryUpload) ||
                    Boolean((msgs[j] as any).canUploadCorrectedFile);
                  if (
                    targetContextQuestionIds.length === 0 ||
                    isRecentExchange ||
                    targetContextQuestionIds.includes(String((msgs[i] as any).contextQuestionId)) ||
                    isImportantTurn
                  ) {
                    followUpHistory.push({
                      userMessage: msgs[i].content,
                      aiResponse: msgs[j].content,
                      timestamp: Date.parse(msgs[i].timestamp || new Date().toISOString())
                    });
                  }
                }

                // Update the context object (in memory only) with recent history
                markingContext.followUpHistory = followUpHistory;

                // Generate the full prompt including upload inventory + marking details + history
                const promptContextSelector = targetContextQuestionIds.length > 1
                  ? targetContextQuestionIds
                  : effectiveContextQuestionId;
                const formattedMarkingContext = ChatContextBuilder.formatContextAsPrompt(markingContext, promptContextSelector);
                contextSummary = inventoryPrompt
                  ? `${inventoryPrompt}${formattedMarkingContext}`
                  : formattedMarkingContext;
                resolvedSubjectProfile = ChatContextBuilder.resolveSubjectProfile(markingContext, promptContextSelector);

                // Update progress tracker to indicate context mode
                progressTracker.updateStepDescription('generating_response', 'Thinking with marking context...');
              } else if (inventoryPrompt) {
                // Session has uploaded file(s) awaiting a mark scheme or stopped by a validation/system error
                const recentChatLines = chatHistory
                  .slice(-6)
                  .map(item => `${item.role}: ${item.content}`)
                  .join('\n');
                const loadedRef = await ChatContextBuilder.loadUnmarkedSessionReferenceImages(existingSession.messages, 4);
                let attachedImagesSection = '';
                if (loadedRef.images.length > 0) {
                  attachedSessionImages = loadedRef.images;
                  const namesList = loadedRef.fileNames.map(n => `"${n}"`).join(', ');
                  attachedImagesSection =
                    `\n## Attached Session Images (Visual Context)\n` +
                    `The student's uploaded image(s) (${namesList}) ARE attached directly to this message as visual input.\n` +
                    `- Inspect them directly for exact exam board, subject, marking scheme bands, Assessment Objectives (AOs), mark allocations, or question prompts.\n` +
                    `- NEVER claim you cannot see the uploaded images or ask the student to re-type/re-paste text visible in them.\n` +
                    `- If the student pasted an essay, paragraph, or answer in chat (now or earlier in this session) and asked for a mark/grade/feedback, evaluate it immediately against the criteria visible in the attached image(s) and give an estimated Level/Band and mark (clearly noting if it is only a single paragraph rather than a full essay).\n`;
                }
                contextSummary = recentChatLines
                  ? `${inventoryPrompt}${attachedImagesSection}\n## Recent Conversation History\n${recentChatLines}`
                  : `${inventoryPrompt}${attachedImagesSection}`;
                const fallbackSubjectText = [inventoryPrompt, recentChatLines, message].filter(Boolean).join('\n');
                if (detectedSubjectHint || paperCodeHint) {
                  resolvedSubjectProfile = resolveSubjectProfile({
                    subject: detectedSubjectHint,
                    paperCode: paperCodeHint,
                    rawTextHint: fallbackSubjectText
                  });
                } else {
                  const inferredProfile = resolveSubjectProfile({ rawTextHint: fallbackSubjectText });
                  if (inferredProfile.key !== 'MATHS') {
                    resolvedSubjectProfile = inferredProfile;
                  }
                }
              }
            }
          } catch (error) {
            console.error('Failed to load chat/marking context from DB:', error);
          }
        }

        // --- NEW: Context Chat Support for Guests ---
        // If the frontend provided markingContext (since it's not in DB for guests), use it
        if (!contextSummary && !isAuthenticated && req.body.markingContext) {
          try {
            const { ChatContextBuilder } = await import('../services/marking/ChatContextBuilder.js');
            const guestRefIds = ChatContextBuilder.extractReferencedQuestionNumbers(
              message,
              req.body.markingContext?.questionResults
            );
            const guestContextSelector = guestRefIds.length > 0
              ? Array.from(new Set([...guestRefIds, ...(contextQuestionId ? [String(contextQuestionId)] : [])]))
              : contextQuestionId;
            const guestMarkingContext = { ...req.body.markingContext };
            if (!guestMarkingContext.grade && message) {
              try {
                const { GradeBoundaryService } = await import('../services/marking/GradeBoundaryService.js');
                const clues = GradeBoundaryService.inferExamCluesForGradeLookup({
                  userMessage: message,
                  markingContext: guestMarkingContext
                });
                if (clues.isGradeQuery && (clues.examBoard || clues.examCode)) {
                  const hist = await GradeBoundaryService.findLatestHistoricalGradeBoundary({
                    ...clues,
                    totalMarks: Number(guestMarkingContext.overallScore?.total || 0),
                    studentScore: Number(guestMarkingContext.overallScore?.awarded || 0)
                  });
                  if (hist) {
                    guestMarkingContext.grade = {
                      predicted: hist.predictedGrade || undefined,
                      boundaryType: `Historical Reference (${hist.referenceLabel})`,
                      boundaries: hist.boundaries,
                      isHistoricalReference: true,
                      referenceLabel: hist.referenceLabel
                    };
                  }
                }
              } catch {
                // Non-fatal
              }
            }
            contextSummary = ChatContextBuilder.formatContextAsPrompt(guestMarkingContext, guestContextSelector);
            resolvedSubjectProfile = ChatContextBuilder.resolveSubjectProfile(guestMarkingContext, guestContextSelector);

            if (progressTracker) {
              progressTracker.updateStepDescription('generating_response', 'Thinking with provided context...');
            }
          } catch (error) {
            console.error('Failed to build context from provided data:', error);
          }
        }

        // Short-circuit PDF export requests on sessions that have annotated pages ($0 LLM cost, instant download card)
        let handledAsPdfExport = false;
        if (currentSessionId && message) {
          const { isPdfExportIntent, collectAnnotatedImageSourcesFromSession } = await import('../services/pdf/MarkedPdfExportService.js');
          if (isPdfExportIntent(message)) {
            try {
              const pdfSession = await FirestoreService.getUnifiedSession(currentSessionId);
              const annotatedSources = pdfSession ? collectAnnotatedImageSourcesFromSession(pdfSession) : [];
              if (annotatedSources.length > 0) {
                aiResponse = `Your marked paper (${annotatedSources.length} ${annotatedSources.length === 1 ? 'page' : 'pages'}) is ready to download as a PDF.\n\n[DOWNLOAD_MARKED_PDF:${currentSessionId}]\n\nYou can also tap the **Download PDF** icon in the paper viewer toolbar anytime.`;
                apiUsed = 'pdf-export-shortcut';
                contextualResult = {
                  response: aiResponse,
                  apiUsed,
                  usageTokens: 0,
                  inputTokens: 0,
                  outputTokens: 0
                };
                progressTracker.completeCurrentStep();
                progressTracker.finish();
                handledAsPdfExport = true;
              }
            } catch (pdfCheckErr) {
              console.warn('⚠️ [PDF-EXPORT-INTENT] Failed to inspect session for PDF export:', pdfCheckErr);
            }
          }
        }

        // Forward any newly uploaded follow-up image alongside existing session reference images
        const combinedReferenceImages = [
          ...(imageData ? [imageData] : []),
          ...attachedSessionImages
        ];

        if (!handledAsPdfExport) {
          // Complete AI thinking step and start generating response step
          progressTracker.completeCurrentStep();
          progressTracker.startStep('generating_response');

          contextualResult = await MarkingServiceLocator.generateContextualResponse(
            message || 'Please review this attached image in the context of my session.',  // user's message text
            chatHistory,  // chat history for context (fallback if contextSummary used, or ignored)
            resolvedModel,
            contextSummary, // Pass the rich context summary
            usageTracker,    // Pass usage tracker
            mode || 'chat', // Pass mode for persona weighting
            resolvedSubjectProfile, // Pass resolved SubjectProfile for subject-aware follow-up prompt
            combinedReferenceImages.length > 0 ? combinedReferenceImages : undefined
          );
          aiResponse = contextualResult.response;
          apiUsed = contextualResult.apiUsed;

          // Complete generating response step
          progressTracker.completeCurrentStep();
          progressTracker.finish();
        }
      }
        },
        (captured) => {
          capturedChatLogs = captured;
        }
      );
    } catch (error) {
      console.error('❌ AI service failed:', error);
      if (capturedChatLogs) {
        const errLogs = capturedChatLogs as CapturedLogResult;
        AdminAlertService.recordSessionTurn({
          sessionId: currentSessionId,
          turnType: 'FOLLOW_UP_CHAT',
          userId: isAuthenticated ? userId : `guest:${userIP}`,
          userEmail: req.user?.email,
          userAgent: (typeof req.get === 'function' ? req.get('user-agent') : req.headers?.['user-agent']) || undefined,
          model: resolvedModel,
          error,
          userInput: message || (imageData ? '[Image uploaded]' : ''),
          uploadedFiles: imageLink ? [{ filename: 'follow-up-image.jpg', url: imageLink }] : [],
          ...errLogs,
        });
      }
      throw error;
    }

    // Extract and strip [OFFER_REMARK: ...] tag so the UI button is coupled to the AI's promise
    let finalResponse = aiResponse;
    if (aiResponse) {
      const extractedOffer = extractRemarkOfferTag(aiResponse);
      if (extractedOffer.cleanedText !== aiResponse) {
        aiResponse = extractedOffer.cleanedText;
        finalResponse = aiResponse;
      }
      if (hasActiveMarkingContextInSession && extractedOffer.remarkAction && !suggestedRemarkAction) {
        suggestedRemarkAction = extractedOffer.remarkAction;
      }
      // Safety net: never let the AI tell the user to click "Apply & Re-Mark (Free)" without rendering the button
      if (
        hasActiveMarkingContextInSession &&
        !suggestedRemarkAction &&
        /Apply\s*&\s*Re-?Mark\s*\(Free\)/i.test(aiResponse)
      ) {
        suggestedRemarkAction = {
          instruction: String(message || '').trim() || 'Re-mark and update score based on feedback.',
          targetQuestionNumber: effectiveRemarkContextQ
        };
      }
    }

    // Prepend "Your Work" section if applicable and strip all [SHOW_WORK_Q: X] tags cleanly
    const showWorkQuestionNumbers: string[] = [];
    if (aiResponse) {
      const allShowWorkMatches = Array.from(aiResponse.matchAll(/\[SHOW_WORK_Q:\s*(\d+)\]/gi));
      for (const m of allShowWorkMatches) {
        const qNum = String(m[1] || '').trim();
        if (qNum && !showWorkQuestionNumbers.includes(qNum)) {
          showWorkQuestionNumbers.push(qNum);
        }
      }
      if (allShowWorkMatches.length > 0) {
        aiResponse = aiResponse.replace(/\s*\[SHOW_WORK_Q:\s*\d+\]/gi, '').trim();
        finalResponse = aiResponse;
      }
    }

    if (aiResponse && contextSummary && showWorkQuestionNumbers.length > 0) {
      const questionNumber = showWorkQuestionNumbers[0];

      // Get marking context from last marking message or request
      const currentMarkingContext = !isAuthenticated && req.body.markingContext ? req.body.markingContext : null;

      let lastMarkingMsg = null;
      let lastAssistantMsg = null;
      if (isAuthenticated) {
        const existingSession = await FirestoreService.getUnifiedSession(currentSessionId);
        const sessionMessages = existingSession?.messages || [];
        lastMarkingMsg = [...sessionMessages].reverse().find(m => (m as any).markingContext);
        lastAssistantMsg = [...sessionMessages].reverse().find(m => m.role === 'assistant');
      }

      const markingContextToUse = currentMarkingContext || (lastMarkingMsg ? (lastMarkingMsg as any).markingContext : null);

      if (markingContextToUse) {
        const explicitlyRequestedWork = /\b(show|see|view|display|repeat)\b.*\b(my\s+)?(work|answer|script|annotations?)\b/i.test(message || '');
        const prevAssistantContent = String(lastAssistantMsg?.content || '');
        const questionsToDisplay = explicitlyRequestedWork
          ? showWorkQuestionNumbers
          : showWorkQuestionNumbers.filter(
              qNum => !prevAssistantContent.includes(`:::your-work\nYOUR WORK:\n${qNum}\n`)
            );

        const yourWorkSection = questionsToDisplay
          .map(qNum => formatYourWork(markingContextToUse, qNum))
          .filter(Boolean)
          .join('\n');

        // Check if AI response already contains :::your-work (prevent duplicates)
        if (yourWorkSection && !aiResponse.includes(':::your-work')) {
          // Find where to insert Your Work section (after first paragraph/question header)
          // Look for first double newline which usually separates header from content
          const firstParagraphEnd = aiResponse.indexOf('\n\n');

          if (firstParagraphEnd !== -1) {
            // Insert Your Work right after the question header paragraph
            const beforeYourWork = aiResponse.substring(0, firstParagraphEnd + 2);
            const afterYourWork = aiResponse.substring(firstParagraphEnd + 2);
            finalResponse = beforeYourWork + yourWorkSection + '\n' + afterYourWork;
          } else {
            // Fallback: prepend if no double newline found
            finalResponse = yourWorkSection + '\n' + aiResponse;
          }
        } else if (aiResponse.includes(':::your-work')) {
          finalResponse = aiResponse; // Use AI response as-is
        }
      }
    }

    // --- Two-Prompt Bridge for Diagrams in Follow-Up Chat Mode ---
    if (finalResponse && !isFollowUpMode(followUpMode)) {
      const { DiagramBridgeService } = await import('../services/diagram/DiagramBridgeService.js');
      finalResponse = await DiagramBridgeService.processDiagramHints(
        finalResponse,
        resolvedModel,
        usageTracker,
        'FOLLOW-UP-CHAT'
      );
    }

    // Create AI message using factory
    const resolvedAIMessageId = handleAIMessageIdForEndpoint(req.body, aiResponse, 'chat');

    // Use the first extracted [SHOW_WORK_Q: X] question number, or the explicitly provided context ID
    const aiContextQuestionId =
      showWorkQuestionNumbers[0] ||
      (isGlobalPaperFollowUp ? undefined : contextQuestionId);

    // --- NEW: Increment Guest Usage ---
    if (!isAuthenticated) {
      const { GuestUsageService } = await import('../services/guestUsageService.js');
      await GuestUsageService.incrementUsage(userIP);
    }

    const aiMessage: any = createAIMessage({
      content: finalResponse, // Use finalResponse here
      messageId: resolvedAIMessageId,
      imageData: !isAuthenticated && imageData ? imageData : undefined, // Include imageData for unauthenticated users
      progressData: finalProgressData || createChatProgressData(false),
      processingStats: {
        modelUsed: resolvedModel,
        imageSize: imageData ? imageData.length : 0,
        apiUsed: apiUsed,
        llmTokens: contextualResult?.usageTokens || 0,
        llmInputTokens: contextualResult?.inputTokens || usageTracker.getTotalInputOutput().inputTokens,
        llmOutputTokens: contextualResult?.outputTokens || usageTracker.getTotalInputOutput().outputTokens,
        mathpixCalls: usageTracker.getMathpixPages() || 0,
        confidence: contextualResult?.confidence || 0,
        annotations: 0,
        totalCost: usageTracker.calculateCost(resolvedModel).total,
        costBreakdown: {
          llmCost: usageTracker.calculateCost(resolvedModel).total - usageTracker.calculateCost(resolvedModel).mathpix,
          mathpixCost: usageTracker.calculateCost(resolvedModel).mathpix
        },
        processingTimeMs: Date.now() - startTime
      },
      contextQuestionId: aiContextQuestionId // Use the detected or passed context
    });

    if (suggestedRemarkAction) {
      aiMessage.suggestedRemarkAction = suggestedRemarkAction;
    }

    // Carry forward pre-marking CTA flags onto the latest follow-up reply so the student always sees
    // actionable buttons ([ Attach Marking Scheme ] / [ Mark with AI ] or [ Mark Full Paper ]) right below the AI's reply
    if (pendingPreMarkingState) {
      if (pendingPreMarkingState.requiresMarkingScheme) {
        aiMessage.requiresMarkingScheme = true;
      } else if (pendingPreMarkingState.canStartMarkingFromPreCheck) {
        aiMessage.canStartMarkingFromPreCheck = true;
      }
      if (pendingPreMarkingState.detectedSubjectName) {
        aiMessage.detectedSubjectName = pendingPreMarkingState.detectedSubjectName;
      }
      if (pendingPreMarkingState.paperCodeHint) {
        aiMessage.paperCodeHint = pendingPreMarkingState.paperCodeHint;
      }
      if (pendingPreMarkingState.uploadedPageCount !== undefined) {
        aiMessage.uploadedPageCount = pendingPreMarkingState.uploadedPageCount;
      }
      if (pendingPreMarkingState.handwrittenPageCount !== undefined) {
        aiMessage.handwrittenPageCount = pendingPreMarkingState.handwrittenPageCount;
      }
      if (pendingPreMarkingState.hasCustomUserInstructions) {
        aiMessage.hasCustomUserInstructions = true;
        // Prefer the AI's own concise "Noted Instructions:" summary if present and non-empty, else raw collected instructions
        const notedMatch = String(contextualResult?.response || '').match(/\*\*Noted Instructions:\*\*\s*([^\n]+)/i);
        const notedSummary = notedMatch?.[1]?.trim();
        const isEmptySummary = !notedSummary || /^none(?:\s+yet)?\.?$/i.test(notedSummary);
        aiMessage.customUserInstructions = !isEmptySummary
          ? notedSummary
          : pendingPreMarkingState.customUserInstructions;
      }
    }


    // Handle session creation and message storage - only for authenticated users
    if (isAuthenticated) {
      if (!sessionId || sessionId.startsWith('temp-')) {
        // Creating new session - create session with both user and AI messages
        await FirestoreService.createUnifiedSessionWithMessages({
          sessionId: currentSessionId,
          title: sessionTitle,
          userId: userId,
          messageType: 'Chat',
          messages: [userMessage, aiMessage],
          sessionStats: {
            totalProcessingTimeMs: contextualResult?.processingTimeMs || (Date.now() - startTime),
            lastModelUsed: resolvedModel,
            lastApiUsed: apiUsed,
            totalLlmTokens: contextualResult?.usageTokens || usageTracker.getTotalTokens(),
            totalLlmInputTokens: contextualResult?.inputTokens || usageTracker.getTotalInputOutput().inputTokens,
            totalLlmOutputTokens: contextualResult?.outputTokens || usageTracker.getTotalInputOutput().outputTokens,
            totalMathpixCalls: usageTracker.getMathpixPages() || 0,
            totalTokens: usageTracker.getTotalTokens(),
            totalCost: usageTracker.calculateCost(resolvedModel).total,
            costBreakdown: {
              llmCost: usageTracker.calculateCost(resolvedModel).total - usageTracker.calculateCost(resolvedModel).mathpix,
              mathpixCost: usageTracker.calculateCost(resolvedModel).mathpix,
              total: usageTracker.calculateCost(resolvedModel).total
            },
            totalMessages: 2,
            averageConfidence: contextualResult?.confidence || 0,
            imageSize: imageData ? imageData.length : 0,
            totalAnnotations: 0,
            apiRequests: 1 // Initialize API requests count
          },
          usageMode: followUpMode || 'chat'
        });
      } else {
        // Adding to existing session - add both user and AI messages
        // User message needs to be persisted for follow-up messages
        try {
          // Check if session exists before adding messages
          const sessionExists = await FirestoreService.getUnifiedSession(currentSessionId);

          if (sessionExists) {
            await FirestoreService.addMessageToUnifiedSession(currentSessionId, userMessage, followUpMode || 'chat');
            await FirestoreService.addMessageToUnifiedSession(currentSessionId, aiMessage, followUpMode || 'chat');
          } else {
            console.log(`🔍 [CHAT] Session ${currentSessionId} not found in Firestore. Creating new session.`);
            // Create new session if it doesn't exist
            await FirestoreService.createUnifiedSessionWithMessages({
              sessionId: currentSessionId,
              title: sessionTitle || 'Context Chat',
              userId: userId,
              messageType: 'Chat',
              messages: [userMessage, aiMessage],
              isPastPaper: false,
              sessionStats: {
                totalTokens: usageTracker.getTotalTokens(),
                totalCost: usageTracker.calculateCost(resolvedModel).total,
                modelUsed: resolvedModel,
                lastModelUsed: resolvedModel,
                totalProcessingTimeMs: Date.now() - startTime,
                apiRequests: 1,
                costBreakdown: await (async () => {
                  try {
                    const cost = usageTracker.calculateCost(resolvedModel);
                    return { llmCost: cost.total - cost.mathpix, mathpixCost: cost.mathpix, total: cost.total };
                  } catch (e) { return { llmCost: 0, mathpixCost: 0, total: 0 }; }
                })()
              },
              usageMode: followUpMode || mode || 'chat'
            });
          }
        } catch (error) {
          console.error(`❌ Failed to handle session ${currentSessionId}:`, error);
          throw error;
        }
      }
    }

    // Deduct credits after processing (skip for anonymous users & grace follow-up turns)
    if (isAuthenticated && userId !== 'anonymous') {
      try {
        const db = getFirestore();
        if (isGraceFollowUp) {
          // Persist per-session grace follow-up counter WITHOUT deducting credits (zero extra negative debt on upgrade)
          if (db && currentSessionId) {
            await db.collection('unifiedSessions').doc(currentSessionId).set(
              { graceFollowUpsUsed: graceFollowUpsNextUsed, updatedAt: new Date().toISOString() },
              { merge: true }
            );
          }
          console.log(
            `💬 [GRACE-FOLLOWUP] Recorded grace turn ${graceFollowUpsNextUsed}/${GRACE_FOLLOWUP_LIMIT} on session ${currentSessionId} (0 credits deducted)`
          );
        } else {
          // Wait briefly to ensure usageRecord is created
          await new Promise(resolve => setTimeout(resolve, 500));

          if (db) {
            // Use UsageTracker for accurate INCREMENTAL cost calculation for this interaction
            const incrementalCost = usageTracker.calculateCost(resolvedModel).total;

            if (incrementalCost > 0) {
              await deductCredits(userId, incrementalCost, currentSessionId);
              console.log(`💳 Deducted ${incrementalCost.toFixed(2)} cost (session: ${currentSessionId}, incremental) from user ${userId}`);
            }
          }
        }
      } catch (error) {
        console.error('❌ Credit deduction / grace tracking failed:', error);
        // Don't fail the request if credit deduction fails
      }
    }

    // Get session data for response
    let sessionData;

    if (isAuthenticated) {
      // Load session data for response - add small delay to ensure database consistency
      try {
        sessionData = await FirestoreService.getUnifiedSession(currentSessionId);
      } catch (error) {
        console.error(`❌ Failed to load session ${currentSessionId}:`, error);
        return res.status(500).json({
          success: false,
          error: 'Failed to load session data'
        });
      }
    } else {
      // For anonymous users, frontend maintains user messages, backend only provides AI response
      // No need to create user message - frontend already has it
      sessionData = {
        id: currentSessionId,
        title: sessionTitle,
        userId: userId,
        messageType: 'Chat',
        messages: [aiMessage], // Only AI message - frontend handles user messages
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        isPastPaper: false
      };

    }

    if (capturedChatLogs) {
      const chatLogs = capturedChatLogs as CapturedLogResult;
      const chatUploadedFiles: SessionDigestUploadedFile[] = [];
      if (imageLink) {
        chatUploadedFiles.push({ filename: 'follow-up-image.jpg', url: imageLink });
      } else if (!isAuthenticated && imageData) {
        const uploadedGuestImg = await Promise.race([
          AdminAlertService.uploadBase64ImageForLog(imageData, `guest:${userIP}`),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
        ]);
        if (uploadedGuestImg) {
          chatUploadedFiles.push(uploadedGuestImg);
        }
      }

      AdminAlertService.recordSessionTurn({
        sessionId: currentSessionId,
        turnType: 'FOLLOW_UP_CHAT',
        userId: isAuthenticated ? userId : `guest:${userIP}`,
        userEmail: req.user?.email,
        userAgent: (typeof req.get === 'function' ? req.get('user-agent') : req.headers?.['user-agent']) || undefined,
        sessionTitle: sessionData?.title || sessionTitle,
        model: resolvedModel,
        userInput: message || (imageData ? '[Image uploaded]' : ''),
        aiResponse: finalResponse,
        uploadedFiles: chatUploadedFiles,
        ...chatLogs,
      });
    }

    // Return consistent response format (same as process-single)
    if (isAuthenticated) {
      // Authenticated users get only AI message (like marking/question modes)
      res.json({
        success: true,
        aiMessage: aiMessage,
        sessionId: currentSessionId,
        sessionTitle: sessionTitle,
        ...(isGraceFollowUp
          ? {
              graceFollowUp: {
                active: true,
                used: graceFollowUpsNextUsed,
                limit: GRACE_FOLLOWUP_LIMIT,
                remaining: Math.max(0, GRACE_FOLLOWUP_LIMIT - graceFollowUpsNextUsed),
              },
            }
          : {}),
      });
    } else {
      // Anonymous users get only AI message for frontend to append
      res.json({
        success: true,
        aiMessage: aiMessage, // Only AI message - frontend handles user messages
        sessionId: currentSessionId,
        sessionTitle: sessionTitle
      });
    }

  } catch (error) {
    console.error('❌ Chat endpoint error:', error);
    void AdminAlertService.notifyCrash('FOLLOW_UP_CHAT', req, error);
    res.status(500).json({
      success: false,
      error: 'Failed to process chat message',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * POST /messages
 * Create a new message (low-level API) - REQUIRES AUTHENTICATION
 */
router.post('/', optionalAuth, async (req, res) => {
  try {
    const messageData = req.body;

    // Use authenticated user ID or anonymous
    const userId = req.user?.uid || 'anonymous';
    const isAuthenticated = !!req.user?.uid;

    // Validate required fields
    if (!messageData.id || !messageData.sessionId || !messageData.role || !messageData.content) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: id, sessionId, role, content'
      });
    }

    // For individual message creation, we'll create a single-message session
    const sessionId = messageData.sessionId || `single-msg-${Date.now()}`;

    if (isAuthenticated) {
      const sessionId_result = await FirestoreService.createUnifiedSessionWithMessages({
        sessionId: sessionId,
        title: `Single Message - ${new Date().toLocaleDateString()}`,
        userId: userId,
        messageType: 'Chat',
        messages: [messageData]
      });

      return res.json({
        success: true,
        sessionId: sessionId_result,
        message: 'Message saved successfully'
      });
    } else {
      return res.json({
        success: true,
        sessionId: sessionId,
        message: 'Message processed (not saved - anonymous user)'
      });
    }
  } catch (error) {
    console.error('Failed to save message:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to save message'
    });
  }
});

/**
 * GET /messages/session/:sessionId
 * Get UnifiedSession with all messages (parent-child structure) - REQUIRES AUTHENTICATION
 */
router.get('/session/:sessionId', optionalAuth, async (req, res) => {
  try {
    CompletionNotificationService.sweepExpiredNotifications();
    const { sessionId } = req.params;

    const [session, job] = await Promise.all([
      FirestoreService.getUnifiedSession(sessionId),
      FirestoreService.getMarkingJob(sessionId)
    ]);

    const requesterId = req.user?.uid || null;
    const isAdmin = req.user?.role === 'admin';

    const hasOwnedId = (ownerId: any) =>
      Boolean(ownerId && ownerId !== 'guest' && ownerId !== 'anonymous');

    if (session && hasOwnedId(session.userId)) {
      if (!isAdmin && (!requesterId || requesterId !== session.userId)) {
        return res.status(403).json({
          success: false,
          error: 'Access denied'
        });
      }
    }

    if (session?.isDeleted && !isAdmin) {
      return res.status(404).json({
        success: false,
        error: 'Session not found'
      });
    }

    if (job && hasOwnedId(job.userId)) {
      if (!isAdmin && (!requesterId || requesterId !== job.userId)) {
        return res.status(403).json({
          success: false,
          error: 'Access denied'
        });
      }
    }

    const JOB_FRESHNESS_MS = 15 * 60 * 1000;
    // MarkingController refreshes lastHeartbeatAt every 30s; 90s without a heartbeat
    // means the worker container died (e.g. Cloud Run OOM) and will never finish.
    const HEARTBEAT_STALE_MS = 90 * 1000;
    const isJobFresh = Boolean(
      job &&
      typeof job.updatedAt === 'number' &&
      (Date.now() - job.updatedAt) < JOB_FRESHNESS_MS
    );
    const isHeartbeatStale = Boolean(
      job &&
      job.status === 'processing' &&
      typeof job.lastHeartbeatAt === 'number' &&
      (Date.now() - job.lastHeartbeatAt) >= HEARTBEAT_STALE_MS
    );

    if (isHeartbeatStale) {
      return res.json({
        success: true,
        status: 'failed',
        sessionId,
        stale: true,
        error: 'Processing was interrupted unexpectedly. Please try again.',
        ...(session ? { session, messages: session.messages } : {})
      });
    }

    if (isJobFresh && job.status === 'processing') {
      return res.json({
        success: true,
        status: 'processing',
        sessionId,
        progressData: job.progressData || null,
        isRemark: Boolean(job.isRemark),
        startedAt: job.startedAt || job.updatedAt,
        ...(session ? { session, messages: session.messages } : {})
      });
    }

    if (isJobFresh && job.status === 'failed' && !(job.isRemark && session)) {
      return res.json({
        success: true,
        status: 'failed',
        sessionId,
        error: job.error || 'Marking failed',
        credits_exhausted: Boolean(job.credits_exhausted),
        ...(job.fallbackResult ? { fallbackResult: job.fallbackResult } : {}),
        ...(session ? { session, messages: session.messages } : {})
      });
    }

    if (session) {
      const hasAssistantMessage =
        Array.isArray(session.messages) &&
        session.messages.some((m: any) => m.role === 'assistant');
      const sessionTimestamp = new Date(
        (session as any).updatedAt || (session as any).createdAt || 0
      ).getTime();
      const isRecentIncompleteSession =
        !hasAssistantMessage &&
        sessionTimestamp > 0 &&
        Date.now() - sessionTimestamp < JOB_FRESHNESS_MS;

      if (isRecentIncompleteSession) {
        return res.json({
          success: true,
          status: 'processing',
          sessionId,
          progressData: job?.progressData || null,
          session,
          messages: session.messages,
        });
      }

      return res.json({
        success: true,
        status: 'completed',
        session,
        sessionId,
        messages: session.messages,
      });
    }

    if (job?.fallbackResult) {
      return res.json({
        success: true,
        status: 'completed',
        sessionId,
        fallbackResult: job.fallbackResult
      });
    }

    return res.status(404).json({
      success: false,
      error: 'Session not found'
    });
  } catch (error) {
    console.error('Failed to get UnifiedSession:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve session',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * GET /messages/session/:sessionId/export-pdf
 * Compiles the session's annotated pages into a downloadable multi-page PDF.
 */
router.get('/session/:sessionId/export-pdf', optionalAuth, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = await FirestoreService.getUnifiedSession(sessionId);

    if (!session) {
      return res.status(404).json({
        success: false,
        error: 'Session not found'
      });
    }

    const requesterId = req.user?.uid || null;
    const isAdmin = req.user?.role === 'admin';
    const hasOwnedId = Boolean(
      session.userId && session.userId !== 'guest' && session.userId !== 'anonymous'
    );

    if (hasOwnedId && !isAdmin && (!requesterId || requesterId !== session.userId)) {
      return res.status(403).json({
        success: false,
        error: 'Access denied'
      });
    }

    const {
      collectAnnotatedImageSourcesFromSession,
      buildMarkedPaperFilename,
      generateMarkedPaperPdf
    } = await import('../services/pdf/MarkedPdfExportService.js');

    const imageSources = collectAnnotatedImageSourcesFromSession(session);
    if (imageSources.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No annotated pages found for this session'
      });
    }

    const pdfBuffer = await generateMarkedPaperPdf(imageSources);
    const filename = buildMarkedPaperFilename(session);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Content-Length', String(pdfBuffer.length));
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    console.error('❌ [PDF-EXPORT] Failed to export marked paper PDF:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to generate PDF',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * GET /messages/admin/sessions/subscribers
 * Get UnifiedSessions for all active subscribers (Admin Only)
 */
router.get('/admin/sessions/subscribers', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Access denied - admin role required',
        details: `Authenticated: ${req.user.uid}, Role: ${req.user.role}`
      });
    }

    const limit = parseInt(req.query.limit as string) || 50;
    const messageType = req.query.messageType as string || null;
    const lastUpdatedAt = req.query.lastUpdatedAt as string || null;

    const startTime = Date.now();

    // 1. Get active subscriber IDs
    let activeSubscriberIds = await SubscriptionService.getActiveSubscriberIds();
    
    // Filter out Admin users from the subscriber list
    if (activeSubscriberIds.length > 0) {
      try {
        const firebaseAuth = getFirebaseAuth();
        if (firebaseAuth) {
          const nonAdminSubscriberIds: string[] = [];
          for (let i = 0; i < activeSubscriberIds.length; i += 100) {
            const chunk = activeSubscriberIds.slice(i, i + 100);
            const uidIdentifiers = chunk.map(uid => ({ uid }));
            const userRecords = await firebaseAuth.getUsers(uidIdentifiers);
            userRecords.users.forEach(userRecord => {
              const role = getUserRole(userRecord.email || '');
              if (role !== 'admin') {
                nonAdminSubscriberIds.push(userRecord.uid);
              }
            });
          }
          activeSubscriberIds = nonAdminSubscriberIds;
        }
      } catch (e) {
        console.error('Failed to filter admin subscribers:', e);
      }
    }

    if (activeSubscriberIds.length === 0) {
      return res.json({ success: true, sessions: [], count: 0, perfMs: Date.now() - startTime });
    }

    // 2. Fetch sessions for each subscriber individually to avoid Firestore composite index errors on 'in' + 'orderBy'
    const db = getFirestore();
    const sessionsRef = db.collection('unifiedSessions');

    const promises = activeSubscriberIds.map(uid => {
      let query: any = sessionsRef.where('userId', '==', uid);
      if (messageType && messageType !== 'all') {
        query = query.where('messageType', '==', messageType);
      }
      query = query.orderBy('updatedAt', 'desc');

      if (lastUpdatedAt) {
        // updatedAt is stored as an ISO string; keep cursor as string so Firestore startAfter matches
        const cursor = typeof lastUpdatedAt === 'string' ? lastUpdatedAt : String(lastUpdatedAt);
        query = query.startAfter(cursor);
      }

      // Select only lightweight sidebar fields (never download full unifiedMessages arrays)
      query = query.select(
        'id', 'title', 'userId', 'messageType', 'createdAt', 'updatedAt',
        'favorite', 'pinned', 'rating', 'isDeleted', 'deletedAt', 'lastMessagePreview', 'usageMode'
      );

      // Fetch up to 'limit' for EACH subscriber, so we can merge and slice the true top 'limit'
      return query.limit(limit).get();
    });

    const snapshots = await Promise.all(promises);
    
    let allSessions: any[] = [];
    for (const snapshot of snapshots) {
      for (const doc of snapshot.docs) {
        const sessionData = doc.data();
        let lastMessage = sessionData.lastMessagePreview;

        if (!lastMessage && sessionData.unifiedMessages) {
          const unifiedMessages = sessionData.unifiedMessages || [];
          if (unifiedMessages.length > 0) {
            const sortedMessages = [...unifiedMessages].sort((a: any, b: any) => {
              const timeA = new Date(a.timestamp || a.createdAt || 0).getTime();
              const timeB = new Date(b.timestamp || b.createdAt || 0).getTime();
              return timeB - timeA;
            });
            lastMessage = sortedMessages[0];
          }
        }

        allSessions.push({
          id: doc.id,
          title: sessionData.title,
          userId: sessionData.userId,
          messageType: sessionData.messageType,
          createdAt: sessionData.createdAt,
          updatedAt: sessionData.updatedAt,
          favorite: sessionData.favorite || false,
          pinned: sessionData.pinned || false,
          rating: sessionData.rating || 0,
          isDeleted: Boolean(sessionData.isDeleted),
          deletedAt: sessionData.deletedAt || null,
          messages: [],
          detectedQuestion: sessionData.detectedQuestion || null,
          lastMessage: lastMessage ? {
            content: lastMessage.content,
            role: lastMessage.role,
            timestamp: lastMessage.timestamp || lastMessage.createdAt
          } : null,
          hasImage: sessionData.sessionStats?.hasImage || false,
          imagesPreview: sessionData.imagesPreview || [],
          lastApiUsed: sessionData.sessionStats?.lastApiUsed,
          studentScore: sessionData.studentScore || null,
          usageMode: sessionData.usageMode || null
        });
      }
    }

    // Sort all merged sessions by date descending (and respect pinned)
    allSessions.sort((a, b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;

      const timeA = new Date(a.updatedAt || 0).getTime();
      const timeB = new Date(b.updatedAt || 0).getTime();
      return timeB - timeA;
    });
    
    // Slice top limit
    const finalSessions = allSessions.slice(0, limit);

    // Fetch user emails for admin view
    if (finalSessions.length > 0) {
      try {
        const uniqueUserIds = [...new Set(finalSessions.map(s => s.userId))]
          .filter(uid => uid && uid !== 'anonymous' && uid !== 'system' && uid !== 'all') as string[];
        
        if (uniqueUserIds.length > 0) {
          const firebaseAuth = getFirebaseAuth();
          if (firebaseAuth) {
            const userEmails = new Map<string, string>();
            for (let i = 0; i < uniqueUserIds.length; i += 100) {
              const chunk = uniqueUserIds.slice(i, i + 100);
              const uidIdentifiers = chunk.map(uid => ({ uid }));
              const userRecords = await firebaseAuth.getUsers(uidIdentifiers);
              userRecords.users.forEach(userRecord => {
                if (userRecord.email) {
                  userEmails.set(userRecord.uid, userRecord.email);
                }
              });
            }
            finalSessions.forEach(session => {
              if (userEmails.has(session.userId)) {
                session.userEmail = userEmails.get(session.userId);
              }
            });
          }
        }
      } catch (emailError) {
        console.error('Failed to fetch user emails:', emailError);
      }
    }

    const duration = Date.now() - startTime;
    console.log(`[PERF] GET /admin/sessions/subscribers took ${duration}ms for ${finalSessions.length} sessions`);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      sessions: finalSessions,
      count: finalSessions.length,
      perfMs: duration
    });
  } catch (error) {
    console.error('Failed to get subscriber sessions:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve subscriber sessions',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * GET /messages/sessions/:userId
 * Get user's UnifiedSessions (lightweight list) - REQUIRES AUTHENTICATION
 */
router.get('/sessions/:userId', requireAuth, async (req, res) => {
  try {
    const { userId } = req.params;
    const limit = parseInt(req.query.limit as string) || 50;
    const lastUpdatedAt = req.query.lastUpdatedAt as string || null;
    const lastPinned = req.query.lastPinned === 'true' ? true : (req.query.lastPinned === 'false' ? false : null);
    const messageType = req.query.messageType as string || null;
    const search = req.query.search as string || null;
    const favoriteOnly = req.query.favorite === 'true';
    const compact = req.query.compact === 'true';

    // Only return sessions for authenticated users who match the requested userId
    // OR if the requester is an admin and requesting 'all' users
    if (userId === 'all') {
      if (req.user.role !== 'admin') {
        return res.status(403).json({
          success: false,
          error: 'Access denied - admin role required for global history',
          details: `Authenticated: ${req.user.uid}, Role: ${req.user.role}`
        });
      }
    } else if (req.user.uid !== userId && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Access denied - can only access your own sessions',
        details: `Requested: ${userId}, Authenticated: ${req.user.uid}`
      });
    }

    const startTime = Date.now();
    const includeDeleted = userId === 'all' && req.user.role === 'admin';
    const sessions = await FirestoreService.getUserUnifiedSessions(userId, limit, lastUpdatedAt, messageType, search, { favoriteOnly, compact, includeDeleted });
    const duration = Date.now() - startTime;
    console.log(`[PERF] GET /sessions/${userId} took ${duration}ms for ${sessions.length} sessions (limit: ${limit})`);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      sessions,
      count: sessions.length,
      perfMs: duration
    });
  } catch (error) {
    console.error('Failed to get user UnifiedSessions:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve user sessions',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * POST /messages/batch
 * Save multiple messages at once (for session creation) - REQUIRES AUTHENTICATION
 */
router.post('/batch', optionalAuth, async (req, res) => {
  try {
    const { messages } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Messages array is required'
      });
    }

    // Use authenticated user ID or anonymous
    const userId = req.user?.uid || 'anonymous';
    const isAuthenticated = !!req.user?.uid;

    // Create session with all messages using batch creation
    const sessionId = messages[0]?.sessionId || `batch-session-${Date.now()}`;

    if (isAuthenticated) {
      const sessionId_result = await FirestoreService.createUnifiedSessionWithMessages({
        sessionId: sessionId,
        title: `Batch Session - ${new Date().toLocaleDateString()}`,
        userId: userId,
        messageType: 'Chat',
        messages: messages
      });

      return res.json({
        success: true,
        sessionId: sessionId_result,
        count: messages.length,
        savedSessionId: sessionId_result
      });
    } else {
      return res.json({
        success: true,
        sessionId: sessionId,
        count: messages.length,
        message: 'Messages processed (not saved - anonymous user)'
      });
    }
  } catch (error) {
    console.error('Failed to save message batch:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to save messages'
    });
  }
});

/**
 * POST /messages/session/:sessionId/viewed
 * Acknowledges that the user has actively viewed a completed session in a visible tab,
 * cancelling any pending delayed completion notification email.
 */
router.post('/session/:sessionId/viewed', optionalAuth, async (req, res) => {
  try {
    CompletionNotificationService.sweepExpiredNotifications();
    const { sessionId } = req.params;
    if (!sessionId || sessionId.startsWith('temp-')) {
      return res.json({ success: true, cancelled: false });
    }
    const cancelled = CompletionNotificationService.markSessionViewed(sessionId);
    return res.json({ success: true, cancelled });
  } catch (error) {
    return res.json({ success: false, cancelled: false });
  }
});

/**
 * DELETE /messages/session/:sessionId
 * Delete a UnifiedSession - REQUIRES AUTHENTICATION
 */
router.delete('/session/:sessionId', requireAuth, async (req, res) => {
  try {
    const { sessionId } = req.params;


    // Verify session exists and get ownership info
    const session = await FirestoreService.getUnifiedSession(sessionId);
    if (!session) {
      return res.status(404).json({
        success: false,
        error: 'Session not found'
      });
    }

    // Verify ownership (or admin role) before soft-deleting
    if (session.userId !== req.user.uid && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Access denied',
        message: 'You can only delete your own sessions'
      });
    }

    // Soft-delete the UnifiedSession
    await FirestoreService.deleteUnifiedSession(sessionId, session.userId, req.user.uid);

    return res.json({
      success: true,
      message: 'Session deleted successfully'
    });
  } catch (error) {
    console.error('Failed to delete UnifiedSession:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to delete session',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * PUT /messages/session/:sessionId
 * Update session metadata (favorite, rating, title) - REQUIRES AUTHENTICATION
 */
router.put('/session/:sessionId', requireAuth, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const updates = req.body;

    // Update the session
    await FirestoreService.updateUnifiedSession(sessionId, updates);

    res.json({
      success: true,
      message: 'Session updated successfully'
    });
  } catch (error) {
    console.error('❌ Update session error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to update session'
    });
  }
});

/**
 * GET /messages/stats
 * Get basic statistics about messages
 */
router.get('/stats', optionalAuth, async (req, res) => {
  try {
    // This would be implemented based on your analytics needs
    return res.json({
      success: true,
      stats: {
        message: 'Stats endpoint - to be implemented'
      }
    });
  } catch (error) {
    console.error('Failed to get message stats:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve message statistics'
    });
  }
});

export default router;
