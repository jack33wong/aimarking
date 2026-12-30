import type { ModelType } from '../../types/index.js';
import type { StandardizedPage } from '../../types/markingRouter.js';
import type { QuestionResult } from '../../types/marking.js';
import { SessionManagementService } from '../sessionManagementService.js';
import { GradeBoundaryService } from './GradeBoundaryService.js';
import { parseMarkingScope } from './MarkingScopeUtils.js';
import { MarkingServiceLocator } from './MarkingServiceLocator.js';
import { handleAIMessageIdForEndpoint } from '../../utils/messageUtils.js';
import { getSuggestedFollowUps, sanitizeForFirestore } from './MarkingHelpers.js';
import type { MarkingSessionContext } from '../../types/sessionManagement.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { ChatContextBuilder } from './ChatContextBuilder.js';
import { getFirestore } from '../../config/firebase.js';
import type { FreeTierPartialMarkingInfo } from './stages/PipelineTypes.js';
import { buildFreeTierPartialMarkingMarkdown } from './stages/PipelineQuotaHelpers.js';

export class MarkingPersistenceService {

    /**
     * Persists the marking session to the database.
     * Handles:
     * 1. Original File Upload
     * 2. Structured Data Creation
     * 3. User Message Creation
     * 4. Mixed Content (Question Only) Response Generation
     * 5. Grade Calculation
     * 6. AI Message Creation
     * 7. Session Persistence
     * 8. Subject Marking Result Persistence (Background)
     */
    static async persistSession(
        files: Express.Multer.File[],
        options: { userId?: string, sessionId?: string, customText?: string, model?: string },
        submissionId: string,
        startTime: number,
        standardizedPages: StandardizedPage[],
        allQuestionResults: QuestionResult[],
        classificationResult: any,
        allClassificationResults: any[],
        markingSchemesMap: Map<string, any>,
        detectionResults: any[],  // Add detection results for Exam Tab building
        globalQuestionText: string,
        finalAnnotatedOutput: string[],
        overallScore: number,
        totalPossibleScore: number,
        overallScoreText: string,
        isPdf: boolean,
        isMultiplePdfs: boolean,
        pdfContext: any,
        isMixedContent: boolean,
        stepTimings: any,
        totalLLMTokens: number,
        questionOnlyClassificationResult: any | undefined,  // Clean Bucket B classification for text responses
        usageTracker: UsageTracker,  // UsageTracker instance with all token/cost data
        mathpixCallCount: number,  // Actual Mathpix OCR call count
        allPagesOcrData?: any[],  // Cached OCR blocks for Zero-Reupload Re-Marking
        preUploadedOriginalFilesPromise?: Promise<import('../sessionManagementService.js').FileUploadResult>,
        precomputedPerformanceSummaryPromise?: Promise<{ summary: string | undefined; durationMs: number; startTime: number }>,
        freeTierPartialMarkingInfo?: FreeTierPartialMarkingInfo,
        resolvedMarkingSource?: {
            type: 'official' | 'user_uploaded' | 'modified' | 'general';
            label?: string;
            fileName?: string;
            uncoveredQuestions?: string[];
        },
        userInstructionProfile?: import('./MarkingScopeUtils.js').UserInstructionProfile | null,
        parsedCustomScheme?: any
    ): Promise<{ unifiedSession: any }> {
        let dbUserMessage: any = null;
        let dbAiMessage: any = null;
        let persistenceResult: any = null;
        let unifiedSession: any = null;
        let actualModel = options.model || 'auto';

        // DEBUG: Check what we received
        // console.log(`[PERSISTENCE ENTRY] questionOnlyClassificationResult type: ${typeof questionOnlyClassificationResult}`);
        // console.log(`[PERSISTENCE ENTRY] Is array: ${Array.isArray(questionOnlyClassificationResult)}`);
        // console.log(`[PERSISTENCE ENTRY] Length: ${Array.isArray(questionOnlyClassificationResult) ? questionOnlyClassificationResult.length : 'N/A'}`);
        // console.log(`[PERSISTENCE ENTRY] isMixedContent: ${isMixedContent}`);

        // 🧹 SANITIZATION HELPER: Passed through to preserve the engine's clean string format
        const sanitizeScheme = (scheme: any) => {
            return scheme;
        };

        // 🧹 APPLY SANITIZATION
        // 1. Sanitize Marking Schemes Map
        if (markingSchemesMap) {
            for (const [key, value] of markingSchemesMap.entries()) {
                if (value.markingScheme) {
                    value.markingScheme = sanitizeScheme(value.markingScheme);
                }
            }
        }

        // 2. Sanitize Detection Results
        if (detectionResults) {
            detectionResults.forEach(dr => {
                if (dr.question?.markingScheme) {
                    dr.question.markingScheme = sanitizeScheme(dr.question.markingScheme);
                }
                // Also sanitize questions array if present
                if (dr.questions && Array.isArray(dr.questions)) {
                    dr.questions.forEach((q: any) => {
                        if (q.markingScheme) q.markingScheme = sanitizeScheme(q.markingScheme);
                    });
                }
            });
        }

        try {
            // Extract request data
            const userId = options.userId || 'anonymous';
            const sessionId = options.sessionId || `temp-${Date.now()}`;
            const currentSessionId = sessionId.startsWith('temp-') ? submissionId : sessionId;
            const customText = options.customText;
            const model = options.model || 'auto';
            const isAuthenticated = !!options.userId;

            // Resolve actual model if 'auto' is specified
            if (model === 'auto') {
                const { getDefaultModel } = await import('../../config/aiModels.js');
                actualModel = getDefaultModel();
            } else {
                actualModel = model;
            }

            // Generate timestamps for database consistency
            const userTimestamp = new Date(Date.now() - 1000).toISOString(); // User message 1 second earlier
            const aiTimestamp = new Date().toISOString(); // AI message current time

            // Upload original files for authenticated users (reuse background upload promise if already started)
            const uploadResult = preUploadedOriginalFilesPromise
                ? await preUploadedOriginalFilesPromise
                : await SessionManagementService.uploadOriginalFiles(
                    files,
                    options.userId || 'anonymous',
                    submissionId,
                    !!options.userId,
                    pdfContext
                );

            // ========= USER MESSAGE CREATION =========
            const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
                files,
                isPdf,
                isMultiplePdfs,
                pdfContext
            );

            dbUserMessage = SessionManagementService.createUserMessageForDatabase(
                {
                    content: options.customText || `I have uploaded ${files.length} file(s) for marking.`,
                    files,
                    isPdf,
                    isMultiplePdfs,
                    sessionId: currentSessionId,
                    model,
                    pdfContext
                },
                structuredImageDataArray,
                structuredPdfContexts,
                uploadResult.originalImageLinks
            );

            // Override timestamp for database consistency
            (dbUserMessage as any).timestamp = userTimestamp;

            // ========================= MIXED CONTENT: USE PRE-GENERATED RESPONSES =========================
            let questionOnlyResponses: string[] = [];

            if (isMixedContent && questionOnlyClassificationResult) {
                console.log('[PERSISTENCE] Processing questionOnly responses for mixed mode');
                if (Array.isArray(questionOnlyClassificationResult)) {
                    // REUSE Question Mode's formatted responses AS-IS (no duplicate formatting!)
                    // qr.response already has the proper markdown header from QuestionModeHandler
                    // Example: "### Question 1 (1 mark)\n\n<answer with marking codes>"
                    const formattedIndividualResponses = questionOnlyClassificationResult.map((qr: any, index: number) => {
                        const response = qr.response || ''; // Already formatted by Question Mode!
                        // NO additional header needed - already has "### Question X (Y marks)"
                        return response;
                    }).filter(r => r);

                    // Join with line separators (same as pure question mode)
                    const formattedResponse = formattedIndividualResponses.join('\n\n' + '_'.repeat(80) + '\n\n');
                    questionOnlyResponses = [formattedResponse]; // Single combined string

                    console.log(`[PERSISTENCE] Reused ${questionOnlyClassificationResult.length} pre-formatted question responses from Question Mode`);
                } else if (questionOnlyClassificationResult.questions) {
                    // Legacy fallback - should not be used anymore
                    console.warn('[PERSISTENCE] Received old questionOnlyClassificationResult format - generating responses (DEPRECATED)');
                    // Keep old generation logic as fallback...
                }
            }

            // Create AI message for database
            // Calculate grade based on grade boundaries (if exam data is available and paper is not modified)
            const isModifiedPaper = detectionResults?.some((r: any) => r.detectionResult?.isModifiedQuestion === true) || false;
            let detectedQuestionForGrade: any = undefined;
            if (!isModifiedPaper && markingSchemesMap && markingSchemesMap.size > 0) {
                const allSchemes = Array.from(markingSchemesMap.values());
                const firstSchemeEntry =
                    allSchemes.find((s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match) ||
                    allSchemes[0];
                detectedQuestionForGrade = firstSchemeEntry?.questionDetection || undefined;
            }

            const isScopedPartial = Boolean((options as any).scopeLabel || parseMarkingScope(options.customText));
            const gradeResult = isModifiedPaper
                ? { grade: undefined, predictedGrade: undefined, boundaryType: undefined, boundaries: undefined }
                : await GradeBoundaryService.calculateGradeWithOrchestration(
                    overallScore,
                    totalPossibleScore,
                    detectedQuestionForGrade,
                    markingSchemesMap,
                    { isScopedPartial }
                );
            const calculatedGrade = gradeResult.grade;
            const predictedGrade = gradeResult.predictedGrade;
            const gradeBoundaryType = gradeResult.boundaryType;
            const gradeBoundaries = gradeResult.boundaries;

            // Build rich marking context using "Store Once" pattern
            const richMarkingContext = await ChatContextBuilder.buildMarkingContext({
                allQuestionResults,
                questionDetection: detectionResults?.[0] || null,
                markingSchemesMap,
                detectionResults,
                overallScore: {
                    awardedMarks: overallScore,
                    totalMarks: totalPossibleScore,
                    percentage: totalPossibleScore > 0 ? Math.round((overallScore / totalPossibleScore) * 100) : 0,
                    scoreText: overallScoreText
                },
                gradeBoundaryResult: gradeResult,
                standardizedPages, // NEW: Correct metadata mapping
                initialUserInstruction: options.customText,
                userInstructionProfile: userInstructionProfile || null,
                markingSource: resolvedMarkingSource || undefined
            });

            // console.log(`[CONTEXT FLOW] 💾 Persisting marking context (Qs: ${richMarkingContext.totalQuestionsMarked}, Score: ${richMarkingContext.overallScore.scoreText})`);

            // Resolve AI message ID
            const resolvedAIMessageId = handleAIMessageIdForEndpoint({ model: actualModel }, null, 'marking');

            dbAiMessage = await SessionManagementService.createAIMessageForDatabase({
                allQuestionResults,
                finalAnnotatedOutput,
                files,
                actualModel,
                startTime,
                markingSchemesMap, // ✅ ENSURE THIS IS PASSED (It was already there, but verifying)
                detectionResults,
                globalQuestionText,
                resolvedAIMessageId,
                questionOnlyResponses: isMixedContent ? questionOnlyResponses : undefined,
                studentScore: {
                    totalMarks: totalPossibleScore,
                    awardedMarks: overallScore,
                    scoreText: overallScoreText
                },
                grade: calculatedGrade,
                predictedGrade: predictedGrade,
                gradeBoundaryType: gradeBoundaryType,
                gradeBoundaries: gradeBoundaries,
                markingContext: richMarkingContext,
                usageTracker: usageTracker,
                stepTimings: stepTimings,
                precomputedPerformanceSummaryPromise,
                customText: options.customText
            });

            // Add suggested follow-ups
            (dbAiMessage as any).suggestedFollowUps = await getSuggestedFollowUps();

            // Free plan partial-marking summary (1 paper / first MAX_FREE_PAGES marked; remaining papers/pages listed with CTAs)
            if (freeTierPartialMarkingInfo && freeTierPartialMarkingInfo.skippedPaperGroups.length > 0) {
                const summaryMd = buildFreeTierPartialMarkingMarkdown(freeTierPartialMarkingInfo);
                dbAiMessage.content = `${dbAiMessage.content || ''}${summaryMd}`;
                (dbAiMessage as any).detectedPaperGroups = freeTierPartialMarkingInfo.skippedPaperGroups;
                (dbAiMessage as any).requiresUpgrade = true;
                (dbAiMessage as any).partialMarkingSummary = freeTierPartialMarkingInfo;
            }

            // Override timestamp for database consistency
            (dbAiMessage as any).timestamp = aiTimestamp;

            // Persist marking session
            const markingContext: MarkingSessionContext = {
                req: {
                    body: { sessionId: options.sessionId },
                    user: options.userId ? { uid: options.userId, email: 'user@example.com' } : undefined
                } as any,
                submissionId,
                startTime,
                userMessage: dbUserMessage,
                aiMessage: dbAiMessage,
                questionDetection: null,
                globalQuestionText: globalQuestionText || '',
                mode: 'Marking',
                allQuestionResults,
                markingSchemesMap,
                detectionResults,  // Add detection results for Exam Tab building
                files,
                usageTokens: usageTracker.getTotalTokens(),  // Use UsageTracker for accurate total
                llmInputTokens: usageTracker.getTotalInputOutput().inputTokens,  // NEW
                llmOutputTokens: usageTracker.getTotalInputOutput().outputTokens, // NEW
                model: actualModel,
                mathpixCallCount: mathpixCallCount  // Pass actual Mathpix call count
            };

            // Add API request count to context (from UsageTracker)
            const apiRequestCounts = usageTracker.getRequestCounts();
            markingContext.apiRequests = usageTracker.getTotalRequests();
            markingContext.apiRequestBreakdown = apiRequestCounts;

            // CRITICAL: Use UsageTracker combined total directly (NO recalculation!)
            // This is the EXACT value shown in UsageTracker summary
            const { total, mathpix: mathpixCost } = usageTracker.calculateCost(actualModel);
            const totalCost = total;
            const llmCost = total - mathpixCost;

            // console.log(`💰 [COST] UsageTracker Combined Total: $${totalCost} (LLM: $${llmCost} + Mathpix: $${mathpixCost})`);

            // Store totalCost in context for sessionStats
            markingContext.totalCost = totalCost;
            markingContext.costBreakdown = {
                llmCost,
                mathpixCost
            };

            stepTimings['database_persistence'] = { start: Date.now() };
            persistenceResult = await SessionManagementService.persistMarkingSession(markingContext);
            if (stepTimings['database_persistence']) {
                stepTimings['database_persistence'].duration = Date.now() - stepTimings['database_persistence'].start;
            }

            // 🛡️ [ZERO-REUPLOAD PIPELINE CACHE]:
            // Persist lightweight pipeline cache so users can re-mark or amend paper with 0 re-upload!
            const targetSessionId = persistenceResult?.sessionId || persistenceResult?.unifiedSession?.id || currentSessionId || submissionId;
            if (targetSessionId && allPagesOcrData && allPagesOcrData.length > 0) {
                try {
                    const db = getFirestore();
                    if (db) {
                        const originalLinks = uploadResult?.originalImageLinks || [];
                        // When pages were split (1x2, 2x1, 2x2), rasterized from PDF, or had scheme pages ejected,
                        // originalImageLinks does not map 1:1 to standardizedPages (missing indices or unsplit images).
                        // Persist each clean post-split/rasterized page image so RemarkPipelineService always has
                        // exact-dimension buffers for every page.
                        const needsCleanPageUploads = originalLinks.length !== standardizedPages.length;
                        let resolvedPageImageUrls: Array<string | null>;
                        if (needsCleanPageUploads) {
                            const { ImageStorageService } = await import('../imageStorageService.js');
                            resolvedPageImageUrls = await Promise.all(
                                standardizedPages.map(async (p: any, idx: number) => {
                                    if (!p?.imageData || typeof p.imageData !== 'string') {
                                        return originalLinks[idx] || null;
                                    }
                                    try {
                                        return await ImageStorageService.uploadImage(
                                            p.imageData,
                                            userId || 'anonymous',
                                            targetSessionId,
                                            'original',
                                            `cache-page-${idx + 1}.jpg`
                                        );
                                    } catch (uploadErr) {
                                        console.warn(`⚠️ [PIPELINE-CACHE] Failed to upload clean page ${idx + 1} for remark cache:`, uploadErr);
                                        return originalLinks[idx] || null;
                                    }
                                })
                            );
                        } else {
                            resolvedPageImageUrls = standardizedPages.map((_: any, idx: number) => originalLinks[idx] || null);
                        }

                        const sanitizedAllQuestionResults = Array.isArray(allQuestionResults)
                            ? allQuestionResults.map((qr: any) => sanitizeForFirestore({
                                questionNumber: String(qr?.questionNumber || ''),
                                questionText: qr?.questionText || '',
                                markingScheme: qr?.markingScheme || '',
                                score: qr?.score,
                                annotations: Array.isArray(qr?.annotations) ? qr.annotations : [],
                                studentWork: qr?.studentWork || '',
                                pageIndex: qr?.pageIndex ?? 0,
                                feedback: qr?.feedback,
                                overallPerformanceSummary: qr?.overallPerformanceSummary || qr?.feedback,
                                ...(qr?.subQuestionRubrics ? { subQuestionRubrics: qr.subQuestionRubrics } : {}),
                                ...(qr?.rubricEvaluation ? { rubricEvaluation: qr.rubricEvaluation } : {}),
                                ...(Array.isArray(qr?.excludedSubQuestions) && qr.excludedSubQuestions.length > 0
                                    ? { excludedSubQuestions: qr.excludedSubQuestions }
                                    : {})
                            }))
                            : [];

                        const pipelineCachePayload = {
                            subjectProfileKey: (Array.from(markingSchemesMap?.values() || [])[0] as any)?.subjectProfile?.key || 'MATHS',
                            ...(options.customText ? { customText: options.customText } : {}),
                            ...(userInstructionProfile ? { userInstructionProfile: {
                                ...userInstructionProfile,
                                scope: userInstructionProfile.scope ? { type: userInstructionProfile.scope.type, label: userInstructionProfile.scope.label } : null
                            } } : {}),
                            ...(resolvedMarkingSource ? { markingSource: resolvedMarkingSource } : {}),
                            ...(parsedCustomScheme ? { parsedCustomScheme: sanitizeForFirestore(parsedCustomScheme) } : {}),
                            ...(sanitizedAllQuestionResults.length > 0 ? { allQuestionResults: sanitizedAllQuestionResults } : {}),
                            ...(Number(totalPossibleScore) > 0 && !userInstructionProfile?.scope
                                ? { authoritativePaperTotalMarks: Number(totalPossibleScore) }
                                : {}),
                            classificationResult,
                            allClassificationResults,
                            allPagesOcrData: allPagesOcrData.map((p: any) => ({
                                pageIndex: p.pageIndex,
                                classificationText: p.classificationText || '',
                                ocrData: {
                                    text: p.ocrData?.text || '',
                                    dimensions: p.ocrData?.dimensions,
                                    mathBlocks: (p.ocrData?.mathBlocks || []).map((b: any) => ({
                                        id: b.id,
                                        globalBlockId: b.globalBlockId,
                                        mathpixLatex: b.mathpixLatex,
                                        googleVisionText: b.googleVisionText,
                                        text: b.text,
                                        coordinates: b.coordinates,
                                        isPrinted: b.isPrinted
                                    }))
                                }
                            })),
                            pagesMeta: standardizedPages.map((p: any, idx: number) => ({
                                pageIndex: p.pageIndex,
                                originalPageIndex: p.originalPageIndex,
                                originalFileName: p.originalFileName,
                                width: p.width,
                                height: p.height,
                                imageUrl: resolvedPageImageUrls[idx] || null
                            })),
                            updatedAt: new Date().toISOString()
                        };

                        const cacheJson = JSON.stringify(pipelineCachePayload);
                        const sidsToCache = Array.from(new Set([targetSessionId, currentSessionId, submissionId].filter(Boolean)));

                        for (const sid of sidsToCache) {
                            if (Buffer.byteLength(cacheJson, 'utf8') < 800000) {
                                await db.collection('unifiedSessions')
                                    .doc(sid)
                                    .collection('pipelineCache')
                                    .doc('latest')
                                    .set(pipelineCachePayload);
                            } else {
                                const { ImageStorageService } = await import('../imageStorageService.js');
                                const storageUrl = await ImageStorageService.uploadJson(
                                    pipelineCachePayload,
                                    userId || 'anonymous',
                                    sid,
                                    'pipeline-cache'
                                );
                                await db.collection('unifiedSessions')
                                    .doc(sid)
                                    .collection('pipelineCache')
                                    .doc('latest')
                                    .set({ cacheStorageUrl: storageUrl, updatedAt: new Date().toISOString() });
                            }
                        }
                        console.log(`💾 [PIPELINE-CACHE] Successfully cached pipeline state for sessions: ${sidsToCache.join(', ')}`);
                    }
                } catch (cacheErr) {
                    console.warn(`⚠️ [PIPELINE-CACHE] Failed to cache pipeline state:`, cacheErr);
                }
            }

            // For authenticated users, use the unifiedSession from persistence
            if (isAuthenticated) {
                unifiedSession = persistenceResult.unifiedSession;

                // Persist marking result to subjectMarkingResults in background (don't wait)
                if (unifiedSession && dbAiMessage) {
                    const markingMessage = unifiedSession.messages?.find(
                        (msg: any) => msg.role === 'assistant' && msg.studentScore
                    );

                    if (markingMessage) {
                        import('../subjectMarkingResultService.js').then(({ persistMarkingResultToSubject }) => {
                            persistMarkingResultToSubject(unifiedSession, markingMessage).catch(err => {
                                console.error('❌ [SUBJECT MARKING RESULT] Background persistence failed:', err);
                            });
                        }).catch(err => {
                            console.error('❌ [SUBJECT MARKING RESULT] Failed to import service:', err);
                        });
                    }
                }
            }

        } catch (error) {
            console.error(`❌ [SUBMISSION ${submissionId}] Failed to persist to database:`, error);
            if (error instanceof Error) {
                console.error(`❌ [SUBMISSION ${submissionId}] Error name: ${error.name}`);
                console.error(`❌ [SUBMISSION ${submissionId}] Error message: ${error.message}`);
                console.error(`❌ [SUBMISSION ${submissionId}] Error stack:`, error.stack);
            }
            throw error;
        }

        // For unauthenticated users, create unifiedSession even if database persistence failed
        const isAuthenticated = !!options.userId;
        if (!isAuthenticated && !unifiedSession) {
            if (!dbUserMessage || !dbAiMessage) {
                throw new Error(`Cannot create unauthenticated session: missing required data.`);
            }
            unifiedSession = SessionManagementService.createUnauthenticatedSession(
                submissionId,
                dbUserMessage,
                dbAiMessage,
                allQuestionResults,
                startTime,
                actualModel,
                files,
                'Marking'
            );
        }

        return { unifiedSession };
    }
}

/**
 * Shared Stage 8 pipeline cache updater for re-marking.
 * Handles both inline Firestore docs (< 800 KB) and offloaded Cloud Storage `cacheStorageUrl` docs,
 * preserving large `parsedCustomScheme` payloads across subsequent re-marks.
 */
export async function updatePipelineCacheAfterRemark(params: {
    db: FirebaseFirestore.Firestore | any;
    sessionId: string;
    userId?: string;
    customText?: string;
    userInstructionProfile?: import('./MarkingScopeUtils.js').UserInstructionProfile | null;
    markingSource?: any;
    parsedCustomScheme?: any;
    allQuestionResults?: any[];
}): Promise<void> {
    const {
        db,
        sessionId,
        userId,
        customText,
        userInstructionProfile,
        markingSource,
        parsedCustomScheme,
        allQuestionResults
    } = params;

    if (!db || !sessionId) return;
    const hasResultsUpdate = Array.isArray(allQuestionResults) && allQuestionResults.length > 0;
    const hasUpdate = Boolean(customText || userInstructionProfile || markingSource || parsedCustomScheme || hasResultsUpdate);
    if (!hasUpdate) return;

    try {
        const docRef = db.collection('unifiedSessions').doc(sessionId).collection('pipelineCache').doc('latest');
        const snap = await docRef.get();
        const existingData = snap?.exists ? (snap.data() || {}) : {};
        const updatedAt = new Date().toISOString();

        const patch: Record<string, any> = {
            ...(customText ? { customText } : {}),
            ...(userInstructionProfile ? {
                userInstructionProfile: {
                    ...userInstructionProfile,
                    scope: userInstructionProfile.scope
                        ? { type: userInstructionProfile.scope.type, label: userInstructionProfile.scope.label }
                        : null
                }
            } : {}),
            ...(markingSource ? { markingSource } : {}),
            ...(parsedCustomScheme ? { parsedCustomScheme: sanitizeForFirestore(parsedCustomScheme) } : {}),
            ...(hasResultsUpdate
                ? {
                    allQuestionResults: allQuestionResults!.map((qr: any) => sanitizeForFirestore({
                        questionNumber: String(qr?.questionNumber || ''),
                        questionText: qr?.questionText || '',
                        markingScheme: qr?.markingScheme || '',
                        score: qr?.score,
                        annotations: Array.isArray(qr?.annotations) ? qr.annotations : [],
                        studentWork: qr?.studentWork || '',
                        pageIndex: qr?.pageIndex ?? 0,
                        feedback: qr?.feedback,
                        overallPerformanceSummary: qr?.overallPerformanceSummary || qr?.feedback,
                        ...(qr?.subQuestionRubrics ? { subQuestionRubrics: qr.subQuestionRubrics } : {}),
                        ...(qr?.rubricEvaluation ? { rubricEvaluation: qr.rubricEvaluation } : {}),
                        ...(Array.isArray(qr?.excludedSubQuestions) && qr.excludedSubQuestions.length > 0
                            ? { excludedSubQuestions: qr.excludedSubQuestions }
                            : {})
                    }))
                }
                : {}),
            updatedAt
        };

        if (existingData.cacheStorageUrl) {
            const { default: axios } = await import('axios');
            const { ImageStorageService } = await import('../imageStorageService.js');
            const resp = await axios.get(existingData.cacheStorageUrl);
            const merged = { ...(resp?.data || {}), ...patch };
            const storageUrl = await ImageStorageService.uploadJson(
                merged,
                userId || 'anonymous',
                sessionId,
                'pipeline-cache'
            );
            await docRef.set({ cacheStorageUrl: storageUrl, updatedAt }, { merge: true });
            return;
        }

        const merged = { ...existingData, ...patch };
        if (Buffer.byteLength(JSON.stringify(merged), 'utf8') < 800000) {
            await docRef.set(patch, { merge: true });
        } else {
            const { ImageStorageService } = await import('../imageStorageService.js');
            const storageUrl = await ImageStorageService.uploadJson(
                merged,
                userId || 'anonymous',
                sessionId,
                'pipeline-cache'
            );
            await docRef.set({ cacheStorageUrl: storageUrl, updatedAt });
        }
    } catch (err) {
        console.warn(`⚠️ [PIPELINE-CACHE] Failed to update pipeline cache after remark for ${sessionId}:`, err);
    }
}
