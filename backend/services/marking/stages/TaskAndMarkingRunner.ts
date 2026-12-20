import type { Response } from 'express';
import type { ModelType, MarkingTask } from '../../../types/index.js';
import { MarkingInstructionService } from '../MarkingInstructionService.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { ChatContextBuilder } from '../ChatContextBuilder.js';
import { withPerformanceLogging } from '../../../utils/markingRouterHelpers.js';
import type { MarkingSessionContext } from '../../../types/sessionManagement.js';
import type { QuestionResult } from '../../../types/marking.js';
import { executeMarkingForQuestion, createMarkingTasksFromClassification, precomputeObjectiveMcqBatches, precomputePointBasedBatches } from '../MarkingExecutor.js';
import { rescueOrphanTopLineSpillover } from '../PageSpilloverUtils.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { createAIMessage } from '../../../utils/messageUtils.js';
import { isLevelOfResponseQuestion } from '../../../config/subjectProfiles.js';
import { recoverGenericTotalMarks, getAnnotationMarkVal, applyPointBasedGuillotine } from './MarkingVerificationStage.js';
import { pruneUnattemptedOptionalTasks } from './PipelineQuotaHelpers.js';
import { MULTI_IMAGE_STEPS, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';

export async function runTaskAndMarkingStage(ctx: PipelineExecutionContext): Promise<StageRunnerOutcome> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, questionOnlyResult, logStep,
        userId, isAuthenticated, model, inputMarkingScheme,
        isPdf, isMultiplePdfs, isMixedUpload,
        standardizedPages, geometryResults, pagesEjected, preUploadedOriginalFilesPromise,
        allPagesOcrData, markingTasks, pdfContext, pageDimensionsMap,
        subjectProfile, markingScope, allClassificationResults, questionOnlyPages, allQuestions,
        hasAnyStudentWork, hasMixedContent, globalQuestionText,
        classificationResult, isQuestionMode, markingSchemesMap, detectionResults, pageSortMap, oldToNewIndex
    } = ctx;
    // =========================PASS IMAGES TO DRAWING QUESTIONS (SIMPLIFIED) =========================
    // For questions with hasStudentDrawing=true, flag them to receive images for marking
    // No need for Drawing Classification AI - just pass the image directly
    allClassificationResults.forEach(({ pageIndex, result }) => {
        if (result.category === 'questionAnswer' && result.questions) {
            result.questions.forEach((q) => {
                // If Classification detected a drawing question (via heuristic or visual)
                const hasDrawingsInQuestion = q.hasStudentDrawing === true ||
                    (q.subQuestions && q.subQuestions.some(sq => sq.hasStudentDrawing === true));

                const pageForDrawing = standardizedPages.find(p => p.pageIndex === pageIndex);
                if (hasDrawingsInQuestion && pageForDrawing) {
                    // Pass image data to Marking AI
                    (q as any).imageDataForMarking = pageForDrawing.imageData;
                }
            });
        }
    });

    // ========================= START: ENHANCE DRAWINGS =========================
    // Drawing Enhancement Service removed as per new design (AI Marking provides coordinates)
    // ========================== END: ENHANCE DRAWINGS ==========================

    // ========================= START: IMPLEMENT STAGE 3 =========================
    // --- Stage 3: Create Marking Tasks Directly from Classification (Bypass Segmentation) ---
    progressCallback(createProgressData(5, 'Preparing marking tasks...', MULTI_IMAGE_STEPS));


    // Create page dimensions map from standardizedPages for accurate drawing position calculation
    console.log(`🔍 [DIMENSIONS DEBUG] Pages: ${standardizedPages.length}`);
    // pageDimensionsMap is already declared and populated above after re-indexing.
    // We just log it here for confirmation.
    /* 
    standardizedPages.forEach((page) => {
        if (page.width && page.height && page.pageIndex != null) {
            pageDimensionsMap.set(page.pageIndex, { width: page.width, height: page.height });
        } else {
            console.error(`❌ [ZONE FATAL] Page ${page.pageIndex} (${page.originalFileName}) is MISSING from Dimensions Map! Width: ${page.width}, Height: ${page.height}`);
        }
    });
    */
    console.log(`🔍 [DIMENSIONS DEBUG] Map Size: ${pageDimensionsMap.size}`);

    // Create marking tasks directly from classification results (bypass segmentation)
    try {
        // PATCH: Ensure [DRAWING] token exists in classificationResult if hasStudentDrawing is true
        if (classificationResult && classificationResult.questions && Array.isArray(classificationResult.questions)) {
            const computeLinesUnion = (lines: any[], targetPage: number): { x: number; y: number; width: number; height: number } | undefined => {
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                let found = false;
                for (const l of lines) {
                    if (!l || l.text === '[DRAWING]') continue;
                    if (l.pageIndex !== undefined && l.pageIndex !== targetPage) continue;
                    const x = l.position?.x ?? (Array.isArray(l.p) ? l.p[0] : undefined);
                    const y = l.position?.y ?? (Array.isArray(l.p) ? l.p[1] : undefined);
                    const w = l.position?.width ?? (Array.isArray(l.p) ? l.p[2] : undefined);
                    const h = l.position?.height ?? (Array.isArray(l.p) ? l.p[3] : undefined);
                    if (typeof x === 'number' && typeof y === 'number' && typeof w === 'number' && typeof h === 'number') {
                        minX = Math.min(minX, x);
                        minY = Math.min(minY, y);
                        maxX = Math.max(maxX, x + w);
                        maxY = Math.max(maxY, y + h);
                        found = true;
                    }
                }
                if (found && maxX > minX && maxY > minY) {
                    return {
                        x: Math.round(minX * 10) / 10,
                        y: Math.round(minY * 10) / 10,
                        width: Math.round((maxX - minX) * 10) / 10,
                        height: Math.round((maxY - minY) * 10) / 10
                    };
                }
                return undefined;
            };

            const resolveDrawingBox = (targetNode: any, parentNode?: any, lines?: any[], targetPage: number = 0) => {
                let box = targetNode?.studentDrawingPosition || parentNode?.studentDrawingPosition;
                if (!box && lines && lines.length > 0) {
                    box = computeLinesUnion(lines, targetPage);
                }
                return box;
            };

            classificationResult.questions.forEach((q: any) => {
                // Check main question
                if (q.hasStudentDrawing) {
                    if (q.studentWork) {
                        if (!q.studentWork.includes('[DRAWING]')) {
                            q.studentWork += '\n[DRAWING]';
                        }
                    } else {
                        q.studentWork = '[DRAWING]';
                    }

                    const targetPage = q.sourceImageIndex ?? 0;
                    const drawingBox = resolveDrawingBox(q, undefined, q.studentWorkLines, targetPage);

                    // Ensure studentWorkLines has a line with [DRAWING]
                    if (!q.studentWorkLines || q.studentWorkLines.length === 0) {
                        q.studentWorkLines = [{
                            text: '[DRAWING]',
                            confidence: 1.0,
                            pageIndex: targetPage,
                            position: drawingBox ? { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height } : undefined,
                            p: drawingBox ? [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height] : undefined
                        }];
                    } else {
                        // Check if any line has [DRAWING]
                        const existingDrawing = q.studentWorkLines.find((l: any) => l.text && l.text.includes('[DRAWING]'));
                        if (!existingDrawing) {
                            q.studentWorkLines.push({
                                text: '[DRAWING]',
                                confidence: 1.0,
                                pageIndex: targetPage,
                                position: drawingBox ? { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height } : undefined,
                                p: drawingBox ? [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height] : undefined
                            });
                        } else if (!existingDrawing.position && drawingBox) {
                            existingDrawing.position = { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height };
                            existingDrawing.p = [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height];
                        }
                    }
                }

                // Check sub-questions
                if (q.subQuestions && Array.isArray(q.subQuestions)) {
                    q.subQuestions.forEach((sq: any) => {
                        if (sq.hasStudentDrawing) {
                            if (sq.studentWork) {
                                if (!sq.studentWork.includes('[DRAWING]')) {
                                    sq.studentWork += '\n[DRAWING]';
                                }
                            } else {
                                sq.studentWork = '[DRAWING]';
                            }

                            const targetPage = sq.pageIndex ?? sq.sourceImageIndex ?? q.sourceImageIndex ?? 0;
                            const drawingBox = resolveDrawingBox(sq, q, sq.studentWorkLines, targetPage);

                            // Update lines for sub-question too
                            if (!sq.studentWorkLines || sq.studentWorkLines.length === 0) {
                                sq.studentWorkLines = [{
                                    text: '[DRAWING]',
                                    confidence: 1.0,
                                    pageIndex: targetPage,
                                    position: drawingBox ? { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height } : undefined,
                                    p: drawingBox ? [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height] : undefined
                                }];
                            } else {
                                const existingDrawing = sq.studentWorkLines.find((l: any) => l.text && l.text.includes('[DRAWING]'));
                                if (!existingDrawing) {
                                    sq.studentWorkLines.push({
                                        text: '[DRAWING]',
                                        confidence: 1.0,
                                        pageIndex: targetPage,
                                        position: drawingBox ? { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height } : undefined,
                                        p: drawingBox ? [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height] : undefined
                                    });
                                } else if (!existingDrawing.position && drawingBox) {
                                    existingDrawing.position = { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height };
                                    existingDrawing.p = [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height];
                                }
                            }
                        }
                    });
                }
            });
        }

        // ========================= OCR HANDWRITTEN RE-TAGGING =========================
        // [REMOVED] Superseded by SpatialShieldService's Semantic Tagging
        // The pipeline no longer eagerly re-tags blocks here.
        // ==============================================================================

        // ========================= CLASSIFICATION DATA MERGE =========================
        // CRITICAL: Attach classification results to page objects so logs can find them
        // This enables the "Unified Lookup" for transparency reporting
        allPagesOcrData.forEach(page => {
            // FIND ALL MATCHES (not just one)
            const matches = allClassificationResults.filter(r => r.pageIndex === page.pageIndex);

            if (matches.length > 0) {
                // Aggregate all questions from all matches
                const allQuestions = matches.flatMap(m => m.result.questions || []);
                const uniqueQuestions = [...allQuestions]; // Could add dedup logic if needed, but usually distinct tasks


                // Construct a merged result
                (page as any).classificationResult = {
                    questions: uniqueQuestions
                };
            }
        });
        // ==============================================================================


        // =====================================================================================

        // ========================= ASSIGN GLOBAL IDs TO OCR BLOCKS =========================
        // Pre-assign stable IDs so MarkingExecutor and Transparency Report match perfectly
        allPagesOcrData.forEach(page => {
            if (page.ocrData && page.ocrData.mathBlocks) {
                page.ocrData.mathBlocks.forEach((b: any, idx: number) => {
                    // Format: p{Page}_ocr_{Index}
                    // This ensures that even if MarkingExecutor filters the list, the ID remains stable (e.g. p0_ocr_5)
                    if (!b.globalBlockId) {
                        b.globalBlockId = `p${page.pageIndex}_ocr_${idx + 1}`;
                    }
                });
            }
        });
        // ===================================================================================

        const metaPageIndices = pageSortMap.filter(p => p.isMeta).map(p => oldToNewIndex.get(p.originalIdx)!);
        console.log(` 🕵️ [PIPELINE-META] Collected Meta Indices: ${metaPageIndices.join(', ')}`);

        rescueOrphanTopLineSpillover({
            classificationResult,
            allPagesOcrData,
            pageDimensionsMap,
            metaPageIndices
        });

        markingTasks = createMarkingTasksFromClassification(
            classificationResult,
            allPagesOcrData,
            markingSchemesMap,
            pageDimensionsMap,
            standardizedPages,
            allClassificationResults,
            metaPageIndices
        );
        if (markingScope) {
            markingTasks.forEach(t => {
                (t as any).isScopedMarking = true;
            });
        } else {
            const { keptTasks, prunedQuestionNumbers } = pruneUnattemptedOptionalTasks({
                markingTasks,
                allPagesOcrData,
                geometryResults
            });
            if (prunedQuestionNumbers.length > 0) {
                console.log(
                    `✂️ [OPTIONAL-CHOICE PRUNE] Skipped ${prunedQuestionNumbers.length} unattempted optional choice question(s) [Q${prunedQuestionNumbers.join(', Q')}] before Stage 4 Marking (kept ${keptTasks.length} task(s)).`
                );
                markingTasks = keptTasks;
            }
        }
    } catch (error) {
        console.error('❌ createMarkingTasksFromClassification failed:', error);
        throw error;
    }

    // Handle case where no student work is found
    if (markingTasks.length === 0) {
        console.log('No marking tasks created, exiting early');
        const hasDetectedQuestions = allQuestions.length > 0;
        progressCallback(createProgressData(5, hasDetectedQuestions ? 'No student work found to mark.' : 'No academic content detected.', MULTI_IMAGE_STEPS));

        // 🛡️ [SESSION-STABILITY]: Ensure we have a sessionId even if no tasks were found
        let finalSessionId = questionOnlyResult?.sessionId || questionOnlyResult?.unifiedSession?.sessionId;
        let finalUnifiedSession = questionOnlyResult?.unifiedSession;
        let fallbackAiMessage: any = null;

        if (!finalSessionId) {
            console.log(`📡 [EARLY EXIT] Generating fallback sessionId from submissionId: ${submissionId}`);
            finalSessionId = submissionId;

            // Persist an empty marking session so it shows in Library
            try {
                const uploadResult = await SessionManagementService.uploadOriginalFiles(
                    files,
                    userId || 'anonymous',
                    submissionId,
                    !!userId,
                    pdfContext
                );
                const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
                    files,
                    isPdf,
                    isMultiplePdfs || isMixedUpload,
                    pdfContext
                );
                const userMessage = SessionManagementService.createUserMessageForDatabase(
                    {
                        content: options.customText || 'Uploaded document for marking',
                        files,
                        isPdf,
                        isMultiplePdfs: isMultiplePdfs || isMixedUpload,
                        sessionId: options.sessionId || submissionId,
                        model: actualModel,
                        pdfContext
                    },
                    structuredImageDataArray,
                    structuredPdfContexts,
                    uploadResult.originalImageLinks
                );
                const aiMessage: any = createAIMessage({
                    content: hasDetectedQuestions
                        ? 'No student work was detected on the uploaded pages.'
                        : `No academic questions or student work were detected in the uploaded ${isPdf ? 'PDF' : 'image'}. Please upload an exam question paper or student homework.`,
                    messageId: req.body?.aiMessageId
                });
                const earlyExitInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                    geometryResults,
                    standardizedPages,
                    interceptedSchemeMeta: ctx.interceptedSchemeMeta,
                    files
                });
                if (earlyExitInspection) {
                    aiMessage.uploadedFileInspection = earlyExitInspection;
                    if (earlyExitInspection.subject) {
                        aiMessage.detectedSubjectName = earlyExitInspection.subject;
                    }
                    if (earlyExitInspection.paperCode) {
                        aiMessage.paperCodeHint = earlyExitInspection.paperCode;
                    }
                }
                fallbackAiMessage = aiMessage;

                const markingContext: MarkingSessionContext = {
                    req,
                    submissionId,
                    startTime,
                    userMessage,
                    aiMessage,
                    questionDetection: options.markingScheme,
                    globalQuestionText: options.customText || '',
                    mode: 'Marking',
                    allQuestionResults: [],
                    files,
                    usageTokens: totalLLMTokens,
                    apiRequests: usageTracker.getTotalRequests(),
                    model: actualModel,
                    mathpixCallCount: usageTracker.getMathpixPages(),
                    totalCost: usageTracker.calculateCost(actualModel).total,
                    detectionResults: detectionResults
                };

                const sessionResult = await SessionManagementService.persistMarkingSession(markingContext);
                finalSessionId = sessionResult.sessionId;
                finalUnifiedSession = sessionResult.unifiedSession;
                console.log(`✅ [EARLY EXIT] Persisted empty marking session: ${finalSessionId}`);
            } catch (persistError) {
                console.error('❌ [EARLY EXIT] Failed to persist empty session:', persistError);
            }
        }

        const finalOutput = {
            success: true,
            submissionId, // Pass through submissionId
            annotatedOutput: [],
            results: [],
            mode: isQuestionMode ? 'Question' : 'Marking',
            unifiedSession: finalUnifiedSession,
            aiMessage: finalUnifiedSession?.messages?.find((m: any) => m.role === 'assistant') || fallbackAiMessage,
            sessionTitle: finalUnifiedSession?.title || (hasDetectedQuestions ? 'Marking Session' : 'Rejected Upload'),
            // Add sessionId for credit deduction
            sessionId: finalSessionId,
            // Add sessionStats for usageRecord lookup
            sessionStats: finalUnifiedSession?.sessionStats || null,
            processingStats: {
                totalLLMTokens,
                mathpixCalls: usageTracker.getMathpixPages()
            },
            ...(pdfContext && { pdfContext })
        };

        progressCallback({ type: 'complete', result: finalOutput });

        console.log(`   - submissionId: ${finalOutput.submissionId}`);
        console.log(`   - sessionId: ${finalOutput.sessionId}`);
        console.log(`   - result object exists: true\n`);
        ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens; ctx.markingTasks = markingTasks;
        return { earlyReturn: finalOutput }; // Exit early
    }
    progressCallback(createProgressData(5, `Prepared ${markingTasks.length} marking task(s).`, MULTI_IMAGE_STEPS));

    // ========================== END: IMPLEMENT STAGE 3 ==========================

    // ========================= START: VALIDATE SCHEMES =========================
    // --- Stage 3.5: Validate that schemes were attached during segmentation ---
    // Allow tasks without marking schemes - they'll use basic prompt (for non-past papers or failed detection)
    const tasksWithoutScheme: string[] = [];
    const tasksWithSchemes: MarkingTask[] = markingTasks.filter(task => {
        if (!task.markingScheme) {
            tasksWithoutScheme.push(String(task.questionNumber || '?'));
            console.warn(`[SEGMENTATION] ⚠️ Task for Q${task.questionNumber} has no marking scheme, will use basic prompt`);
            // Don't skip - allow task to proceed with null markingScheme (basic prompt will be used)
            return true;
        }
        return true;
    });

    if (tasksWithSchemes.length === 0 && markingTasks.length > 0) {
        throw new Error("Failed to assign marking schemes to any detected question work.");
    }
    // ========================== END: VALIDATE SCHEMES ==========================

    // ========================= START: IMPLEMENT STAGE 4 =========================
    // --- Stage 4: Marking (Single or Parallel) ---
    progressCallback(createProgressData(6, `Marking ${tasksWithSchemes.length} question(s)...`, MULTI_IMAGE_STEPS));
    const logMarkingComplete = logStep('Marking', 'ai-marking');

    // Call the refactored function for each task (works for 1 or many)
    let allQuestionResults: QuestionResult[] = await withPerformanceLogging(
        'AI Marking',
        actualModel,
        async () => {
            const { PROCESSING_CONSTANTS } = await import('../../../config/constants.js');
            // Implement Worker Pool for Marking (Concurrency Limit: Global)
            // This prevents "thundering herd" on the API and network saturation
            const MARKING_CONCURRENCY = PROCESSING_CONSTANTS.CONCURRENCY_LIMIT;
            const mcqPrecomputed = await precomputeObjectiveMcqBatches(
                tasksWithSchemes,
                actualModel as ModelType,
                usageTracker,
                options.customText
            );
            const precomputedMcqResponses = await precomputePointBasedBatches(
                tasksWithSchemes,
                actualModel as ModelType,
                usageTracker,
                options.customText,
                mcqPrecomputed
            );
            const results: QuestionResult[] = [];
            const queue = [...tasksWithSchemes];
            let activeWorkers = 0;

            return new Promise<QuestionResult[]>((resolve, reject) => {
                const processNext = () => {
                    // Check if we're done
                    if (queue.length === 0 && activeWorkers === 0) {
                        resolve(results);
                        return;
                    }

                    // Start new workers if we have capacity and tasks
                    while (activeWorkers < MARKING_CONCURRENCY && queue.length > 0) {
                        const task = queue.shift();
                        if (task) {
                            activeWorkers++;
                            // Mock res for executeMarkingForQuestion if needed, or update it
                            // executeMarkingForQuestion uses res for SSE updates? No, it uses it for logging?
                            // Let's check executeMarkingForQuestion signature.
                            // It takes (task, res, submissionId, model, ocrData, usageTracker)
                            // We can pass a mock res that forwards to progressCallback
                            const mockRes = {
                                write: (data: string) => {
                                    if (data.startsWith('data: ')) {
                                        try {
                                            const jsonStr = data.substring(6);
                                            const parsed = JSON.parse(jsonStr);
                                            progressCallback(parsed);
                                        } catch (e) { }
                                    }
                                }
                            } as any;

                            const precomputedRaw = precomputedMcqResponses.get(String(task.questionNumber));
                            executeMarkingForQuestion(task, mockRes, submissionId, actualModel as ModelType, allPagesOcrData, usageTracker, options.customText, precomputedRaw)
                                .then(result => {
                                    // [DIAGNOSTIC] Guillotine Trigger Check
                                    const scheme = task.markingScheme;
                                    // FIX: Use authoritative Total Marks from the result (resolved by MarkingInstructionService)
                                    const resultTotal = (result.score && result.score.totalMarks);
                                    // console.log(`[GUILLOTINE CHECK] Q${task.questionNumber}: isGeneric=${scheme?.isGeneric}, hasAnnotations=${!!result.annotations}, hasScore=${!!result.score}, SchemeTotal=${scheme?.totalMarks}, ResultTotal=${resultTotal}`);

                                    // [GUILLOTINE] Hard-Coded Post-Processing for Point-Based Questions
                                    // Ensure we strictly respect the budget, especially per sub-question.
                                    // Bypassed for Level-of-Response (LoR) questions where ScoreAuditor.reconcileLevelOfResponseScore is authoritative.
                                    const hasCompositeSubRubrics = Boolean(
                                        (result as any).subQuestionRubrics &&
                                        typeof (result as any).subQuestionRubrics === 'object' &&
                                        Object.keys((result as any).subQuestionRubrics).length > 0
                                    );
                                    const isLoRResult = isLevelOfResponseQuestion(
                                        task.markingScheme,
                                        subjectProfile,
                                        (result as any).rubricEvaluation
                                    ) || hasCompositeSubRubrics;
                                    if (!isLoRResult && task.markingScheme && result.annotations && result.score) {
                                        const isGenericScheme = Boolean(task.markingScheme?.isGeneric);
                                        const hasIncompleteBudgets = Boolean(
                                            isGenericScheme && (
                                                !task.markingScheme?.totalMarks ||
                                                task.markingScheme.totalMarks <= 0 ||
                                                (task.markingScheme as any)?.hasIncompleteSubQuestionBudgets ||
                                                (result.score?.totalMarks && result.score.totalMarks > (task.markingScheme.totalMarks || 0))
                                            )
                                        );
                                        const aiReportedTotalMarks = Number((result as any)?.meta?.question_total_marks || result.score?.totalMarks || 0);
                                        const aiReportedAwardedMarks = Number(result.score?.awardedMarks || 0);
                                        const anyAnnotations = result.annotations as any[];
                                        const subQuestionBudgets = task.markingScheme.subQuestionMaxScores || {};
                                        const totalBudget = (hasIncompleteBudgets && aiReportedTotalMarks > 0)
                                            ? aiReportedTotalMarks
                                            : (result.score.totalMarks || task.markingScheme.totalMarks || 0);

                                        const {
                                            finalizedAnnotations
                                        } = applyPointBasedGuillotine({
                                            annotations: anyAnnotations,
                                            questionNumber: String(task.questionNumber || ''),
                                            subQuestionBudgets,
                                            totalBudget,
                                            isGenericScheme,
                                            hasIncompleteBudgets
                                        });

                                        result.annotations = finalizedAnnotations;

                                        // 4. Recalculate score
                                        // Always recalculate score if we have a budget to ensure consistency
                                        const countsChanged = true;

                                        if (countsChanged) {
                                            const newAwarded = finalizedAnnotations.reduce((sum: number, a: any) => {
                                                return sum + getAnnotationMarkVal(a);
                                            }, 0);

                                            result.score.awardedMarks = newAwarded;

                                            // 🛡️ GENERIC / UNIVERSAL MODE TOTAL MARKS RECOVERY:
                                            // If `result.score.totalMarks` is 0 (because the paper is not in the DB and
                                            // mark brackets like `[ 1 ]` or `[ 4 ]` were in OCR blocks rather than classification text),
                                            // compute the true denominator from all evaluated mark annotations (e.g. B1, B2, M1, A1, B0, M0, A0).
                                            recoverGenericTotalMarks({
                                                task,
                                                result,
                                                finalizedAnnotations,
                                                newAwarded,
                                                aiStatedTotalMarks: aiReportedTotalMarks,
                                                isGenericScheme,
                                                hasIncompleteBudgets,
                                                aiReportedTotalMarks,
                                                aiReportedAwardedMarks
                                            });

                                            result.score.scoreText = `${result.score.awardedMarks}/${result.score.totalMarks}`;
                                        }

                                        if (finalizedAnnotations.length < anyAnnotations.length && result.feedback) {
                                            result.feedback += ` (Note: ${anyAnnotations.length - finalizedAnnotations.length} excess marks removed to fit budget)`;
                                        }
                                    }

                                    // Attach scheme to result for persistence
                                    if (result.cleanedOcrText) {
                                        // Already attached by service if it returns it
                                    }

                                    // FIX: Explicitly attach student work for Context Chat
                                    // ChatContextBuilder expects result.studentWork or result.classificationBlocks with text

                                    // DEBUG TRACE: Check if data is even present in the task
                                    if (['15'].includes(String(task.questionNumber))) {
                                        // console.log(`🔍 [DEBUG PIPELINE Q${task.questionNumber}] Student Work Trace:`);
                                        // console.log(`   - task.classificationStudentWork: ${task.classificationStudentWork ? task.classificationStudentWork.length + ' chars' : 'MISSING'}`);
                                        // console.log(`   - task.formattedOcrText: ${task.formattedOcrText ? 'PRESENT' : 'MISSING'}`);
                                        // console.log(`   - task.classificationBlocks: ${task.classificationBlocks ? task.classificationBlocks.length + ' blocks' : 'MISSING'}`);
                                    }

                                    if (!result.studentWork) {
                                        result.studentWork = task.classificationStudentWork || task.formattedOcrText || '';
                                    }
                                    // Also attach classification blocks if missing, as they contain precise line data
                                    if (!result.classificationBlocks && task.classificationBlocks) {
                                        result.classificationBlocks = task.classificationBlocks;
                                    }

                                    // Attach original question text from detection if available (for Context Chat)
                                    if (task.questionText && !result.questionText) {
                                        result.questionText = task.questionText;
                                    }
                                    if (task.databaseQuestionText && !result.databaseQuestionText) {
                                        result.databaseQuestionText = task.databaseQuestionText;
                                    }

                                    results.push(result);
                                })
                                .catch(error => {
                                    console.error(`❌ Worker failed for Q${task.questionNumber}:`, error);
                                    if (error.message && error.message.includes('MANUAL_REVIEW_REQUIRED_TOO_DENSE')) {
                                        console.log(`[DEBUG] Catching Dense Error for Q${task.questionNumber}. task.sourcePages = ${JSON.stringify(task.sourcePages)}`);
                                        results.push({
                                            questionNumber: task.questionNumber,
                                            pageIndex: task.sourcePages?.[0] ?? 0,
                                            sourceImageIndices: task.sourcePages || [],
                                            annotations: [],
                                            score: { totalMarks: task.markingScheme?.marks || 0, awardedMarks: 0 },
                                            isError: true,
                                            errorMessage: 'Too Dense'
                                        } as any);
                                    }
                                })
                                .finally(() => {
                                    activeWorkers--;
                                    processNext();
                                });
                        }
                    }
                };

                // Kick off the first batch
                processNext();
            });
        }
    );

    // FIX: Sort results by question number to ensure consistent order (e.g., Q12 before Q13)
    // The worker pool completes tasks in random order, so we must sort explicitly.
    allQuestionResults.sort((a, b) => {
        const qA = String(a.questionNumber);
        const qB = String(b.questionNumber);

        // Extract numeric parts for comparison
        const numA = parseFloat(qA.replace(/[^\d.]/g, ''));
        const numB = parseFloat(qB.replace(/[^\d.]/g, ''));

        if (!isNaN(numA) && !isNaN(numB) && numA !== numB) {
            return numA - numB;
        }

        // Fallback to alphanumeric
        return qA.localeCompare(qB, undefined, { numeric: true, sensitivity: 'base' });
    });

    // Aggregate usage stats from marking results
    if (allQuestionResults) {

        allQuestionResults.forEach(qr => {
            if (qr.usageTokens) {
                totalLLMTokens += qr.usageTokens;
                // Note: Tokens will be auto-recorded when services accept tracker
                // For now, tracking via legacy usageTokens field
            }
            // if (qr.mathpixCalls) totalMathpixCalls += qr.mathpixCalls; // FIX: Prevent double counting (already counted in OCR phase)
        });
    }

    progressCallback(createProgressData(6, 'All questions marked.', MULTI_IMAGE_STEPS));
    logMarkingComplete();
    // ========================== END: IMPLEMENT STAGE 4 ==========================

    Object.assign(ctx, {
        actualModel, totalLLMTokens, markingTasks, allQuestionResults, classificationResult, allClassificationResults
    });
    return {};
}
