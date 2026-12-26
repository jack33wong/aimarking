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
import { UploadedPaperResolverService } from '../services/UploadedPaperResolverService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import { runWithLogCapture } from '../utils/RequestLogCapture.js';
import { aggregateSubQuestionMarkingSchemes, findMatchingSchemeEntriesForQuestion } from '../services/marking/MarkingHelpers.js';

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

        const submissionId = `model-answer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const digestState: {
            shouldNotify: boolean;
            sessionId?: string;
            sessionTitle?: string;
            userId?: string;
            userEmail?: string;
            model?: string;
            userInput?: string;
            aiResponse?: string;
            uploadedFiles: Array<{ filename: string; url: string; sizeBytes?: number }>;
            catalogDispatched: boolean;
            error?: any;
            result?: any;
        } = {
            shouldNotify: false,
            uploadedFiles: [],
            catalogDispatched: false,
        };

        await runWithLogCapture(
            submissionId,
            async () => {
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
            const paper = typeof req.body.paper === 'string' ? req.body.paper.trim() : '';
            const instructions = typeof req.body.instructions === 'string' ? req.body.instructions.trim().slice(0, 500) : '';
            const paperDocId = typeof req.body.paperDocId === 'string' ? req.body.paperDocId.trim() : '';
            const schemeDocId = typeof req.body.schemeDocId === 'string' ? req.body.schemeDocId.trim() : '';
            const preInspectToken = typeof req.body.preInspectToken === 'string' ? req.body.preInspectToken.trim() : '';
            const providedSessionId = typeof req.body.sessionId === 'string' ? req.body.sessionId : undefined;
            const providedAiMessageId = typeof req.body.aiMessageId === 'string' ? req.body.aiMessageId : undefined;
            const uploadedFiles = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
            const hasUploadedFiles = uploadedFiles.length > 0;
            const allSteps = hasUploadedFiles
                ? ['Reading uploaded exam paper...', 'Loading marking schemes...', 'AI is writing model answers...']
                : ['Finding exam paper...', 'Loading marking schemes...', 'AI is writing model answers...'];
            console.log(`🚀 [MODEL-ANSWER] Controller HIT! Request for paper: "${paper}" (paperDocId: "${paperDocId}", schemeDocId: "${schemeDocId}", files: ${uploadedFiles.length})`);
            let sessionId: string | null | undefined = providedSessionId;

            // Sanitization: Silent handle temp- IDs from frontend
            if (sessionId && sessionId.startsWith('temp-')) {
                sessionId = null;
            }
            const userId = (req as any).user?.uid || 'anonymous';
            const userEmail = typeof (req as any).user?.email === 'string' ? (req as any).user.email : undefined;
            const isAuthenticated = userId !== 'anonymous';
            if (isAuthenticated) {
                AdminAlertService.markUserActive(userId);
            }
            const userIP = req.ip || '0.0.0.0';

            digestState.userId = userId;
            digestState.userEmail = userEmail;
            digestState.model = model;
            digestState.sessionId = sessionId || undefined;
            digestState.userInput = `Generate model answers for: ${paper || uploadedFiles[0]?.originalname || 'Uploaded paper'}`;
            digestState.uploadedFiles = uploadedFiles.map((f) => ({
                filename: f.originalname || 'upload',
                url: '',
                sizeBytes: f.size,
            }));

            // 2. Guest limit check (overall sessions) / Credit check for authenticated users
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
            } else {
                const creditCheck = await checkCredits(userId, 0.02, userPlan);
                if (!creditCheck.canProceed) {
                    sendSseUpdate(res, {
                        type: 'error',
                        error: creditCheck.warning || 'You have exhausted your credits. Please top up to continue.',
                        credits_exhausted: creditCheck.errorCode === 'CREDITS_EXHAUSTED'
                    });
                    res.end();
                    return;
                }
            }

            digestState.shouldNotify = true;

            const db = getFirestore();
            let detectedQuestion: any = null;
            let metadataHeader = '';
            let finalPaperLabel = paper || uploadedFiles[0]?.originalname || '';
            let finalSessionTitle = `Model Answer: ${finalPaperLabel}`;
            let catalogDispatched = false;

            if (paper || paperDocId || schemeDocId || hasUploadedFiles) {
                sendSseUpdate(res, {
                    type: 'progress',
                    step: 'retrieving_paper',
                    currentStepDescription: allSteps[0],
                    allSteps,
                    currentStepIndex: 0
                });

                let paperDoc: any = null;
                let preResolvedSchemeData: any = null;
                let preResolvedSchemeResult: { id: string; data: any } | null = null;

                if (paperDocId) {
                    // 1. Exact Firestore fullExamPapers lookup (zero fuzzy matching)
                    paperDoc = await ExamReferenceService.getPaperById(paperDocId);
                    if (paperDoc && schemeDocId) {
                        preResolvedSchemeResult = await ExamReferenceService.getMarkingSchemeById(schemeDocId);
                        if (preResolvedSchemeResult) preResolvedSchemeData = preResolvedSchemeResult.data;
                    }
                } else if (schemeDocId && !paperDocId) {
                    // 2. Known mark-scheme-only paper: skip fuzzy findPaper entirely
                    if (hasUploadedFiles) {
                        const resolved = await UploadedPaperResolverService.resolveUploadedPlainPaper({
                            files: uploadedFiles,
                            paperInput: paper,
                            schemeDocId,
                            preInspectToken,
                            mode: 'model-answer',
                            userId,
                            sessionId: sessionId || undefined,
                            tracker: usageTracker
                        });
                        paperDoc = resolved.paperDoc;
                        preResolvedSchemeData = resolved.schemeData;
                        preResolvedSchemeResult = resolved.schemeResult;
                        catalogDispatched = resolved.catalogDispatched;
                    } else {
                        sendSseUpdate(res, {
                            type: 'error',
                            error: "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Please upload the plain full exam paper (PDF or photos) to generate model answers right away — we'll also add it to our library for next time."
                        });
                        res.end();
                        return;
                    }
                } else {
                    // 3. Legacy fallback when no doc IDs were sent
                    paperDoc = paper ? await ExamReferenceService.findPaper(paper) : null;
                }

                if (!paperDoc && hasUploadedFiles) {
                    const resolved = await UploadedPaperResolverService.resolveUploadedPlainPaper({
                        files: uploadedFiles,
                        paperInput: paper,
                        schemeDocId,
                        preInspectToken,
                        mode: 'model-answer',
                        userId,
                        sessionId: sessionId || undefined,
                        tracker: usageTracker
                    });
                    paperDoc = resolved.paperDoc;
                    preResolvedSchemeData = resolved.schemeData;
                    preResolvedSchemeResult = resolved.schemeResult;
                    catalogDispatched = resolved.catalogDispatched;
                } else if (!paperDoc && !hasUploadedFiles && paper) {
                    const existingScheme = await ExamReferenceService.findMarkingSchemeByPaper(paper);
                    if (existingScheme) {
                        sendSseUpdate(res, {
                            type: 'error',
                            error: "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Please upload the plain full exam paper (PDF or photos) to generate model answers right away — we'll also add it to our library for next time."
                        });
                        res.end();
                        return;
                    }
                }

                digestState.catalogDispatched = Boolean(catalogDispatched);

                if (paperDoc) {
                    const meta = paperDoc.metadata;
                    const {
                        paperLabel: canonicalPaperLabel,
                        sessionTitle: canonicalSessionTitle,
                        subject: resolvedSubject
                    } = ExamReferenceService.formatCanonicalPaperTitle(meta, 'Model Answer');
                    finalPaperLabel = canonicalPaperLabel || finalPaperLabel;
                    finalSessionTitle = canonicalSessionTitle || `Model Answer: ${finalPaperLabel}`;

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

                    // Retrieve Marking Schemes - reuse pre-resolved scheme from uploaded-paper path when available
                    sendSseUpdate(res, {
                        type: 'progress',
                        step: 'retrieving_schemes',
                        currentStepDescription: allSteps[1],
                        allSteps,
                        currentStepIndex: 1
                    });

                    let schemeData = preResolvedSchemeData;
                    let schemeResult = preResolvedSchemeResult;

                    if (!schemeData) {
                        // Strategy: Metadata Match (Board + Code + Series)
                        schemeResult = await ExamReferenceService.findMarkingScheme(meta);
                        if (schemeResult) {
                            schemeData = schemeResult.data;
                        }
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

                                        // 2. If not found, aggregate matching sub-questions in canonical order across all numbering formats
                                        if (!scheme) {
                                            const matchedEntries = findMatchingSchemeEntriesForQuestion(qData, qNum);
                                            if (matchedEntries.length > 0) {
                                                console.log(`[MODEL-ANSWER] Found sub-marks for ${qNum}: ${matchedEntries.map(e => e.key).join(', ')}`);
                                                scheme = aggregateSubQuestionMarkingSchemes(matchedEntries);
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
                    currentStepDescription: allSteps[2],
                    allSteps,
                    currentStepIndex: 2,
                    isComplete: false
                }
            });

            // Create user message
            const userMessageContent = instructions
                ? `Generate model answers for: ${finalPaperLabel} — ${instructions}`
                : `Generate model answers for: ${finalPaperLabel}`;
            const userMessage = createUserMessage({
                content: userMessageContent,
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
                currentStepDescription: allSteps[2],
                allSteps,
                currentStepIndex: 2
            });

            const followUpResult = await SuggestedFollowUpService.handleSuggestedFollowUp({
                mode: 'model-answer',
                sessionId: sessionId,
                sourceMessageId: userMessage.id,
                model: model,
                detectedQuestion: detectedQuestion,
                tracker: usageTracker,
                ...(instructions ? { instructions } : {})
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
                    allSteps,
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
                    aiMessage,
                    catalogDispatched: Boolean(catalogDispatched)
                }
            });

            digestState.sessionId = sessionId;
            digestState.sessionTitle = finalSessionTitle;
            digestState.userInput = userMessageContent;
            digestState.aiResponse = finalResponse;
            digestState.catalogDispatched = Boolean(catalogDispatched);
            digestState.result = { sessionId, sessionTitle: finalSessionTitle, catalogDispatched: Boolean(catalogDispatched) };

            if (!isAuthenticated) {
                // Increment guest usage in background
                GuestUsageService.incrementUsage(userIP).catch(err => console.error('Guest usage increment failed:', err));
            }

        } catch (error: any) {
            console.error('❌ [MODEL-ANSWER] Generation failed:', error);
            const isCreditExhausted = error.message?.includes('exhausted your credits');
            const isUserFacing = error instanceof UserFacingError;
            digestState.error = error;
            if (isCreditExhausted) digestState.shouldNotify = false;
            if (!isCreditExhausted && !(isUserFacing && !error.shouldAlertAdmin)) {
                void AdminAlertService.notifyCrash('MODEL_ANSWER', req, error);
            }
            sendSseUpdate(res, {
                type: 'error',
                error: isUserFacing ? error.userMessage : (error.message || 'Failed to generate model answers.'),
                ...(isCreditExhausted ? { credits_exhausted: true } : {})
            });
        }
            },
            async (captured) => {
                if (!digestState.shouldNotify) return;
                const extraHeader = `catalogDispatched=${digestState.catalogDispatched}`;
                await AdminAlertService.notifyMarkingLog({
                    submissionId,
                    sessionId: digestState.sessionId,
                    userId: digestState.userId,
                    userEmail: digestState.userEmail,
                    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
                    model: digestState.model,
                    turnType: 'MODEL_ANSWER',
                    result: digestState.result,
                    error: digestState.error,
                    userInput: digestState.userInput ? `${digestState.userInput} (${extraHeader})` : extraHeader,
                    aiResponse: digestState.aiResponse,
                    uploadedFiles: digestState.uploadedFiles,
                    logsText: captured.logsText,
                    lineCount: captured.lineCount,
                    durationMs: captured.durationMs,
                    truncated: captured.truncated,
                    flushImmediately: true,
                });
            }
        );

        if (!res.writableEnded) {
            res.end();
        }
    }
}
