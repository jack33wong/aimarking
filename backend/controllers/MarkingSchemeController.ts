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

export class MarkingSchemeController {
    /**
     * Explains marking schemes for a specific exam paper
     * Handled via SSE for consistent progress tracking
     */
    public static async explainMarkingScheme(req: Request, res: Response): Promise<void> {
        const usageTracker = new UsageTracker();
        const startTime = Date.now();

        // 1. SSE Setup
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        sendSseUpdate(res, { type: 'connected', message: 'Retrieving marking scheme...' });

        const submissionId = `marking-scheme-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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
                ? ['Reading uploaded exam paper...', 'Loading marking schemes...', 'AI is explaining marking scheme...']
                : ['Finding exam paper...', 'Loading marking schemes...', 'AI is explaining marking scheme...'];
            console.log(`🚀 [MARKING_SCHEME] Controller HIT! Request for paper: "${paper}" (paperDocId: "${paperDocId}", schemeDocId: "${schemeDocId}", files: ${uploadedFiles.length})`);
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
            digestState.userInput = `Explain marking scheme for: ${paper || uploadedFiles[0]?.originalname || 'Uploaded paper'}`;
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
                        error: 'Guest limit reached. Please sign up to see more marking scheme explanations.',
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
            let finalSessionTitle = `Marking Scheme: ${finalPaperLabel}`;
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
                    paperDoc = await ExamReferenceService.getPaperById(paperDocId);
                    if (paperDoc && schemeDocId) {
                        preResolvedSchemeResult = await ExamReferenceService.getMarkingSchemeById(schemeDocId);
                        if (preResolvedSchemeResult) preResolvedSchemeData = preResolvedSchemeResult.data;
                    }
                } else if (schemeDocId && !paperDocId) {
                    if (hasUploadedFiles) {
                        const resolved = await UploadedPaperResolverService.resolveUploadedPlainPaper({
                            files: uploadedFiles,
                            paperInput: paper,
                            schemeDocId,
                            preInspectToken,
                            mode: 'marking-scheme',
                            userId,
                            sessionId: sessionId || undefined,
                            tracker: usageTracker
                        });
                        if (!resolved.schemeData) {
                            throw new UserFacingError({
                                code: 'SYSTEM_ERROR',
                                category: 'user_fixable',
                                userMessage: "We couldn't find an official marking scheme for this paper in our library yet. Please upload your paper with its official mark scheme to mark it.",
                                shouldAlertAdmin: false
                            });
                        }
                        paperDoc = resolved.paperDoc;
                        preResolvedSchemeData = resolved.schemeData;
                        preResolvedSchemeResult = resolved.schemeResult;
                        catalogDispatched = resolved.catalogDispatched;
                    } else {
                        sendSseUpdate(res, {
                            type: 'error',
                            error: "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Please upload the plain full exam paper (PDF or photos) to explain the marking scheme right away — we'll also add it to our library for next time."
                        });
                        res.end();
                        return;
                    }
                } else {
                    paperDoc = paper ? await ExamReferenceService.findPaper(paper) : null;
                }

                if (!paperDoc && hasUploadedFiles) {
                    const resolved = await UploadedPaperResolverService.resolveUploadedPlainPaper({
                        files: uploadedFiles,
                        paperInput: paper,
                        schemeDocId,
                        preInspectToken,
                        mode: 'marking-scheme',
                        userId,
                        sessionId: sessionId || undefined,
                        tracker: usageTracker
                    });
                    if (!resolved.schemeData) {
                        throw new UserFacingError({
                            code: 'SYSTEM_ERROR',
                            category: 'user_fixable',
                            userMessage: "We couldn't find an official marking scheme for this paper in our library yet. Please upload your paper with its official mark scheme to mark it.",
                            shouldAlertAdmin: false
                        });
                    }
                    paperDoc = resolved.paperDoc;
                    preResolvedSchemeData = resolved.schemeData;
                    preResolvedSchemeResult = resolved.schemeResult;
                    catalogDispatched = resolved.catalogDispatched;
                } else if (!paperDoc && !hasUploadedFiles && paper) {
                    const existingScheme = await ExamReferenceService.findMarkingSchemeByPaper(paper);
                    if (existingScheme) {
                        sendSseUpdate(res, {
                            type: 'error',
                            error: "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Please upload the plain full exam paper (PDF or photos) to explain the marking scheme right away — we'll also add it to our library for next time."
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
                    } = ExamReferenceService.formatCanonicalPaperTitle(meta, 'Marking Scheme');
                    finalPaperLabel = canonicalPaperLabel || finalPaperLabel;
                    finalSessionTitle = canonicalSessionTitle || `Marking Scheme: ${finalPaperLabel}`;

                    // Build metadata header HTML
                    const { series: formattedSeries, tier: formattedTier, qualification: qualName } = ExamReferenceService.formatMetadataDisplay(meta);
                    const totalQuestions = paperDoc.questions?.length || 0;
                    const totalMarks = (paperDoc.questions || []).reduce((sum: number, q: any) => sum + (Number(q.marks) || 0), 0);
                    // Unified .tmua-exam-pills header is automatically prepended by SuggestedFollowUpService
                    metadataHeader = '';

                    // Strict Limits for AI Usage
                    let questionsToProcess = paperDoc.questions || [];

                    if (isAuthenticated) {
                        // Testing Mode: NO LIMIT for authenticated users
                        // questionsToProcess = questionsToProcess; 
                    } else {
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
                        schemeResult = await ExamReferenceService.findMarkingScheme(meta);
                        if (schemeResult) {
                            schemeData = schemeResult.data;
                        }
                    }

                    if (!schemeData) {
                        console.log(`❌ [MARKING-SCHEME] No marking scheme found for paper ${paperDoc.id}`);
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
                                                console.log(`[MARKING-SCHEME] Found sub-marks for ${qNum}: ${matchedEntries.map(e => e.key).join(', ')}`);
                                                scheme = aggregateSubQuestionMarkingSchemes(matchedEntries);
                                            }
                                        }
                                    }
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
                console.log(`⚠️ [MARKING-SCHEME] Paper not found. Generating graceful fallback response.`);
                
                // 1. Create a real session ID since we are bypassing the normal flow
                if (!sessionId) {
                    sessionId = `session-marking-scheme-${Date.now()}`;
                }

                // 2. Create the user message
                const userMessage = createUserMessage({
                    content: `Explain marking scheme for: ${paper}`,
                    sessionId: sessionId,
                    model: model
                });

                // 3. Create a polite AI fallback message
                const fallbackContent = `I couldn't find the exact exam paper for "**${paper}**" in my database just yet. \n\nPlease check the spelling or try providing the specific exam board, qualification (e.g., GCSE/A-Level), year, and paper code (e.g., "AQA GCSE Math 8300 Paper 1 2023").`;

                const aiMessage = createAIMessage({
                    content: fallbackContent,
                    messageId: providedAiMessageId,
                    category: 'questionOnly', 
                    progressData: {
                        type: 'marking-scheme',
                        currentStepDescription: 'Search completed',
                        allSteps: ['Finding exam paper...'],
                        currentStepIndex: 1,
                        isComplete: true
                    },
                    processingStats: {
                        modelUsed: resolveModelTier(model),
                        apiUsed: 'System Fallback',
                        llmTokens: 0,
                        totalCost: 0,
                        processingTimeMs: Date.now() - startTime
                    }
                });

                // 4. Persist to database so the frontend gets a real, permanent chat history
                if (isAuthenticated) {
                    await FirestoreService.createUnifiedSessionWithMessages({
                        sessionId: sessionId,
                        title: `Search: ${paper.substring(0, 30)}`,
                        userId: userId,
                        messageType: 'Chat',
                        messages: [userMessage, aiMessage],
                        usageMode: 'marking-scheme'
                    });
                }

                // 5. Send successful complete event to the frontend
                sendSseUpdate(res, {
                    type: 'complete',
                    result: {
                        success: true,
                        sessionId,
                        sessionTitle: `Search: ${paper.substring(0, 30)}`,
                        aiMessage,
                        warning: 'PAPER_NOT_FOUND'
                    }
                });

                res.end();
                return; // 🛑 Exit early so it doesn't crash or run downstream code!
            }

            // 4. Create Session & Messages
            if (!sessionId) {
                sessionId = `session-marking-scheme-${Date.now()}`;
            }

            void FirestoreService.upsertMarkingJob(sessionId, {
                userId,
                status: 'processing',
                title: 'Processing...',
                startedAt: startTime,
                progressData: {
                    type: 'marking-scheme',
                    currentStepDescription: allSteps[2],
                    allSteps,
                    currentStepIndex: 2,
                    isComplete: false
                }
            });

            const userMessageContent = instructions
                ? `Explain marking scheme for: ${finalPaperLabel} — ${instructions}`
                : `Explain marking scheme for: ${finalPaperLabel}`;
            const userMessage = createUserMessage({
                content: userMessageContent,
                sessionId: sessionId,
                model: model
            });

            if (isAuthenticated) {
                await FirestoreService.createUnifiedSessionWithMessages({
                    sessionId: sessionId,
                    title: finalSessionTitle,
                    userId: userId,
                    messageType: 'Chat',
                    messages: [userMessage],
                    usageMode: 'marking-scheme',
                    detectedQuestion: detectedQuestion
                });
            }

            // 5. Generate Explanation
            sendSseUpdate(res, {
                type: 'progress',
                step: 'generating',
                currentStepDescription: allSteps[2],
                allSteps,
                currentStepIndex: 2
            });

            const followUpResult = await SuggestedFollowUpService.handleSuggestedFollowUp({
                mode: 'marking-scheme',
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
            // Build Marking Context for subsequent follow-up questions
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
                    type: 'marking-scheme',
                    currentStepDescription: 'Marking schemes retrieved',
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
                await FirestoreService.addMessageToUnifiedSession(sessionId, aiMessage, 'marking-scheme');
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
            console.error('❌ [MARKING-SCHEME] Generation failed:', error);
            const isCreditExhausted = error.message?.includes('exhausted your credits');
            const isUserFacing = error instanceof UserFacingError;
            digestState.error = error;
            if (isCreditExhausted) digestState.shouldNotify = false;
            if (!isCreditExhausted && !(isUserFacing && !error.shouldAlertAdmin)) {
                void AdminAlertService.notifyCrash('MARKING_SCHEME', req, error);
            }
            sendSseUpdate(res, {
                type: 'error',
                error: isUserFacing ? error.userMessage : (error.message || 'Failed to retrieve marking scheme.'),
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
                    turnType: 'MARKING_SCHEME',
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
