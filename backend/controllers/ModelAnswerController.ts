import { Request, Response } from 'express';
import { getFirestore } from '../config/firebase.js';
import { resolveModelTier } from '../config/aiModels.js';
import { FirestoreService } from '../services/firestoreService.js';
import { SuggestedFollowUpService } from '../services/marking/suggestedFollowUpService.js';
import { createUserMessage, createAIMessage } from '../utils/messageUtils.js';
import { sendSseUpdate } from '../utils/sseUtils.js';
import UsageTracker from '../utils/UsageTracker.js';
import { GuestUsageService } from '../services/guestUsageService.js';
import { checkCredits, deductCredits } from '../services/creditService.js';
import { normalizeMarkingScheme } from '../services/marking/MarkingInstructionService.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { ExamReferenceService } from '../services/ExamReferenceService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { AdminAlertService } from '../services/AdminAlertService.js';

export class ModelAnswerController {
    /**
     * Generates model answers for a specific exam paper or custom text
     * Handled via SSE for consistent progress tracking
     */
    public static async generateModelAnswers(req: Request, res: Response): Promise<void> {
        const usageTracker = new UsageTracker();
        const startTime = Date.now();

        // 1. SSE Setup
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        sendSseUpdate(res, { type: 'connected', message: 'Generating model answers...' });

        try {
            let requestedModel = req.body.model;
            if (!requestedModel || requestedModel.toUpperCase() === 'AUTO') {
                requestedModel = 'FAST';
            }

            // 🛑 NEW: Enforce Plan Limits in secondary controllers
            const userPlan = (req as any).userPlan || 'free';
            const isDefaultFast = (requestedModel || '').toUpperCase() === 'FAST';
            if (!hasPermission(userPlan, PERMISSIONS.MODEL_SELECTION_PLANS) && !isDefaultFast) {
                const uid = (req as any).user?.uid;
                const userIdentifier = (uid && uid !== 'anonymous') ? `User ${uid}` : 'Guest User';
                console.log(`🔒 [PLAN LIMIT] ${userIdentifier} (${userPlan}) tried to use model '${requestedModel}'. Forcing 'FAST'.`);
                requestedModel = 'FAST';
            }

            req.body.model = requestedModel; // Write back
            const model = requestedModel;
            const { paper, sessionId: providedSessionId, aiMessageId: providedAiMessageId } = req.body;
            console.log(`🚀 [MODEL-ANSWER] Controller HIT! Request for paper: ${paper}`);
            let sessionId = providedSessionId;

            // Sanitization: Silent handle temp- IDs from frontend
            if (sessionId && sessionId.startsWith('temp-')) {
                sessionId = null;
            }
            const userId = (req as any).user?.uid || 'anonymous';
            const isAuthenticated = userId !== 'anonymous';
            if (isAuthenticated) {
                AdminAlertService.markUserActive(userId);
            }
            const userIP = req.ip || '0.0.0.0';

            // 2. Guest limit check (overall sessions)
            if (!isAuthenticated) {
                const limitInfo = await GuestUsageService.checkLimit(userIP);
                if (!limitInfo.allowed) {
                    sendSseUpdate(res, {
                        type: 'error',
                        error: 'Guest limit reached. Please sign up to see more model answers.',
                        details: 'guest_limit_reached',
                        usageCount: limitInfo.count,
                        usageLimit: limitInfo.limit,
                        resetAt: limitInfo.resetAt
                    });
                    res.end();
                    return;
                }
            }

            const db = getFirestore();
            let detectedQuestion: any = null;
            let metadataHeader = '';
            let finalPaperLabel = paper || '';
            let finalSessionTitle = `Model Answer: ${paper}`;

            if (paper) {
                sendSseUpdate(res, {
                    type: 'progress',
                    step: 'retrieving_paper',
                    currentStepDescription: 'Finding exam paper...',
                    allSteps: ['Finding exam paper...', 'Loading marking schemes...', 'AI is writing model answers...'],
                    currentStepIndex: 0
                });

                const paperDoc = await ExamReferenceService.findPaper(paper);

                if (paperDoc) {
                    const meta = paperDoc.metadata;
                    const {
                        paperLabel: canonicalPaperLabel,
                        sessionTitle: canonicalSessionTitle,
                        subject: resolvedSubject
                    } = ExamReferenceService.formatCanonicalPaperTitle(meta, 'Model Answer');
                    finalPaperLabel = canonicalPaperLabel || paper;
                    finalSessionTitle = canonicalSessionTitle || `Model Answer: ${paper}`;

                    // Build metadata header HTML
                    const { series: formattedSeries, tier: formattedTier, qualification: qualName } = ExamReferenceService.formatMetadataDisplay(meta);
                    const totalQuestions = paperDoc.questions?.length || 0;
                    const totalMarks = (paperDoc.questions || []).reduce((sum: number, q: any) => sum + (Number(q.marks) || 0), 0);
                    // Unified .tmua-exam-pills header is automatically prepended by SuggestedFollowUpService
                    metadataHeader = '';

                    // Use Paper Document questions directly
                    let questionsToProcess = paperDoc.questions || [];

                    if (!isAuthenticated) {
                        // Guest: show 4 free + 1 blurred preview
                        if (questionsToProcess.length > 5) {
                            questionsToProcess = questionsToProcess.slice(0, 5);
                        }
                    }

                    // Retrieve Marking Schemes - Using Metadata Match ONLY (ID lookup is unreliable)
                    sendSseUpdate(res, {
                        type: 'progress',
                        step: 'retrieving_schemes',
                        currentStepDescription: 'Loading marking schemes...',
                        allSteps: ['Finding exam paper...', 'Loading marking schemes...', 'AI is writing model answers...'],
                        currentStepIndex: 1
                    });

                    let schemeData = null;

                    // Strategy: Metadata Match (Board + Code + Series)
                    const schemeResult = await ExamReferenceService.findMarkingScheme(meta);
                    if (schemeResult) {
                        schemeData = schemeResult.data;
                    }

                    detectedQuestion = {
                        found: true,
                        isGuest: !isAuthenticated,
                        examPapers: [{
                            examBoard: meta.exam_board,
                            examCode: meta.exam_code,
                            examSeries: meta.exam_series,
                            tier: meta.tier,
                            subject: resolvedSubject,
                            paperTitle: `${meta.exam_board} ${meta.exam_code}`,
                            sourceExtracts: paperDoc.sourceExtracts || schemeData?.sourceExtracts || null,
                            examinerReport: paperDoc.examinerReport || schemeData?.examinerReport || (schemeResult as any)?.examinerReport || null,
                            questions: questionsToProcess.map((q: any) => {
                                // [FIX] Robust property handling for Paper Document (handle both sub_questions and subQuestions, number and question_number)
                                const subQuestions = q.sub_questions || q.subQuestions || [];
                                const qNum = String(q.question_number || q.number || '');

                                let scheme = null;

                                // [FIX] Robust Lookup: Handle both Array and Map structures
                                const qData = schemeData?.questions || schemeData; // Fallback to root if needed

                                if (qData) {
                                    if (Array.isArray(qData)) {
                                        scheme = qData.find((s: any) => String(s.question_number || s.number) === qNum);
                                    } else {
                                        // 1. Try exact match
                                        scheme = qData[qNum];

                                        // 2. If not found, look for sub-questions (e.g., "5" -> "5a", "5b", "5a(i)")
                                        if (!scheme) {
                                            // More relaxed filter for sub-questions: starts with qNum
                                            // [FIX] Strict check: The character immediately following qNum MUST NOT be a digit
                                            // This prevents "1" matching "10", "11", etc.
                                            const subKeys = Object.keys(qData).filter(k => {
                                                if (!k.startsWith(qNum)) return false;
                                                if (k === qNum) return false;

                                                const suffix = k.slice(qNum.length);
                                                // If suffix starts with a digit, it's a different question (e.g. 1 -> 10)
                                                if (/^\d/.test(suffix)) return false;

                                                // Allow letters, parens, Roman numerals in suffix
                                                return /^[a-z0-9()\[\]]+$/i.test(suffix);
                                            });

                                            if (subKeys.length > 0) {
                                                // Sort to ensure a, b, c order (aware of complex labels)
                                                subKeys.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
                                                console.log(`[MODEL-ANSWER] Found sub-marks for ${qNum}: ${subKeys.join(', ')}`);

                                                // Aggregate schemes
                                                scheme = {
                                                    answer: subKeys.map(k => `(${k.replace(qNum, '')}) ${qData[k].answer || qData[k].question_answer || ''}`).join('; '),
                                                    marks: subKeys.flatMap(k => (qData[k].marks || qData[k].question_marks || []).map((m: any) => ({ ...m, question_part: k.replace(qNum, '') }))),
                                                    guidance: subKeys.flatMap(k => qData[k].guidance || qData[k].generalMarkingGuidance || [])
                                                };
                                            }
                                        }
                                    }
                                }

                                if (!scheme) {
                                    console.warn(`[MODEL-ANSWER] Scheme not found for Q${qNum} in ${meta.exam_board} ${meta.exam_code}`);
                                }

                                // [FEATURE] Normalize & Process Scheme (CAO expansion) while preserving LoR fields
                                if (scheme) {
                                    const normalized = normalizeMarkingScheme(scheme);
                                    if (normalized) {
                                        scheme = { ...scheme, ...normalized };
                                    }
                                }

                                // [FIX] "Sub-Question Blindness": Always aggregate parent text + sub-question text
                                let questionText = q.question_text || q.text || '';
                                if (Array.isArray(subQuestions) && subQuestions.length > 0) {
                                    const subTextStr = subQuestions
                                        .map((sq: any) => {
                                            const part = sq.question_part || sq.part || '';
                                            const text = sq.question_text || sq.text || '';
                                            return part ? `${part}) ${text}` : text;
                                        })
                                        .join('\n\n');

                                    questionText = questionText
                                        ? `${questionText.trim()}\n\n${subTextStr}`
                                        : subTextStr;
                                }

                                let questionMarks = q.marks || 0;
                                if (questionMarks === 0 && Array.isArray(subQuestions) && subQuestions.length > 0) {
                                    questionMarks = subQuestions.reduce((sum: number, sq: any) => sum + (sq.marks || 0), 0);
                                }

                                return {
                                    questionNumber: qNum,
                                    questionText: questionText,
                                    originalText: q.question_text || q.text || '', // Root parent text
                                    marks: questionMarks,
                                    markingScheme: scheme,
                                    sourceExtracts: q.sourceExtracts || paperDoc.sourceExtracts || schemeData?.sourceExtracts || null,
                                    examinerReport: q.examinerReport || schemeData?.examinerReport || (schemeResult as any)?.examinerReport || null
                                };
                            })
                        }]
                    };
                }
            }

            if (!detectedQuestion) {
                throw new Error('Could not find exam paper metadata. Please check the paper name.');
            }

            // 4. Create Session & Messages
            if (!sessionId) {
                sessionId = `session-model-${Date.now()}`;
            }

            void FirestoreService.upsertMarkingJob(sessionId, {
                userId,
                status: 'processing',
                title: 'Processing...',
                startedAt: startTime,
                progressData: {
                    type: 'model-answer',
                    currentStepDescription: 'AI is writing model answers...',
                    allSteps: ['Finding exam paper...', 'Loading marking schemes...', 'AI is writing model answers...'],
                    currentStepIndex: 2,
                    isComplete: false
                }
            });

            // Create user message
            const userMessage = createUserMessage({
                content: `Generate model answers for: ${finalPaperLabel}`,
                sessionId: sessionId,
                model: model
            });

            // If authenticated, pre-create session
            if (isAuthenticated) {
                await FirestoreService.createUnifiedSessionWithMessages({
                    sessionId: sessionId,
                    title: finalSessionTitle,
                    userId: userId,
                    messageType: 'Chat',
                    messages: [userMessage],
                    usageMode: 'model-answer',
                    detectedQuestion: detectedQuestion
                });
            }

            // 5. Generate Model Answer
            sendSseUpdate(res, {
                type: 'progress',
                step: 'generating',
                currentStepDescription: 'AI is writing model answers...',
                allSteps: ['Finding exam paper...', 'Loading marking schemes...', 'AI is writing model answers...'],
                currentStepIndex: 2
            });

            const followUpResult = await SuggestedFollowUpService.handleSuggestedFollowUp({
                mode: 'model-answer',
                sessionId: sessionId,
                sourceMessageId: userMessage.id,
                model: model,
                detectedQuestion: detectedQuestion,
                tracker: usageTracker
            });

            // 6. Prepend metadata header to response
            const finalResponse = metadataHeader
                ? (metadataHeader + followUpResult.response)
                : followUpResult.response;

            // 7. Store AI Message
            const markingContext = await ChatContextBuilder.buildQuestionModeContext({
                detectedQuestion: detectedQuestion,
                sessionType: 'Question'
            });

            const aiMessage = createAIMessage({
                content: finalResponse,
                messageId: providedAiMessageId,
                markingContext: markingContext,
                category: 'questionOnly', // Ensure message is typed as question_response
                detectedQuestion: detectedQuestion,
                progressData: {
                    type: 'model-answer',
                    currentStepDescription: 'Model answers written',
                    allSteps: [
                        'Finding exam paper...',
                        'Loading marking schemes...',
                        'AI is writing model answers...'
                    ],
                    currentStepIndex: 2,
                    isComplete: true
                },
                processingStats: {
                    modelUsed: resolveModelTier(model),
                    apiUsed: followUpResult.apiUsed || 'SuggestedFollowUpService',
                    llmTokens: usageTracker.getTotalTokens(),
                    totalCost: usageTracker.calculateCost(model).total,
                    processingTimeMs: Date.now() - startTime
                }
            });

            if (isAuthenticated) {
                await FirestoreService.addMessageToUnifiedSession(sessionId, aiMessage, 'model-answer');
                // Deduct credits
                const cost = usageTracker.calculateCost(model).total;
                if (cost > 0) {
                    await deductCredits(userId, cost, sessionId);
                }
            }

            // 8. Final SSE Update
            void FirestoreService.upsertMarkingJob(sessionId, {
                userId,
                status: 'completed',
                title: finalSessionTitle,
                progressData: aiMessage.progressData
            });

            sendSseUpdate(res, {
                type: 'complete',
                result: {
                    success: true,
                    sessionId,
                    sessionTitle: finalSessionTitle,
                    aiMessage
                }
            });

            res.end(); // End ASAP to prevent hang

            if (!isAuthenticated) {
                // Increment guest usage in background
                GuestUsageService.incrementUsage(userIP).catch(err => console.error('Guest usage increment failed:', err));
            }

        } catch (error: any) {
            console.error('❌ [MODEL-ANSWER] Generation failed:', error);
            const isCreditExhausted = error.message?.includes('exhausted your credits');
            if (!isCreditExhausted) {
                void AdminAlertService.notifyCrash('MODEL_ANSWER', req, error);
            }
            sendSseUpdate(res, {
                type: 'error',
                error: error.message || 'Failed to generate model answers.',
                ...(isCreditExhausted ? { credits_exhausted: true } : {})
            });
            res.end();
        }
    }
}
