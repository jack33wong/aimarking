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
import { isLevelOfResponseQuestion, type SubjectProfile } from '../../../config/subjectProfiles.js';
import type UsageTracker from '../../../utils/UsageTracker.js';
import { recoverGenericTotalMarks, getAnnotationMarkVal, applyPointBasedGuillotine } from './MarkingVerificationStage.js';
import { pruneUnattemptedOptionalTasks } from './PipelineQuotaHelpers.js';
import { reconcileAndValidatePaperBudgets, synthesizeOmittedSeparateAnswerQuestions } from '../../../domain/marking/QuestionBudgetResolver.js';
import { extractOptionalGroupsFromClassification, getQuestionSortValue } from '../MarkingHelpers.js';
import {
    planMarkingChunksForTask,
    attachStimulusAndReferencePages,
    reassembleChunkedQuestionResults
} from '../../../domain/marking/MarkingChunkPlanner.js';
import { guardExpandedMarkingTasks } from '../../../domain/marking/PipelineCircuitBreaker.js';
import { MULTI_IMAGE_STEPS, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';
import { emitEarlyExit } from './PipelineExitService.js';

export function injectDrawingPlaceholdersIntoClassification(classificationResult: any): void {
    if (!classificationResult || !classificationResult.questions || !Array.isArray(classificationResult.questions)) {
        return;
    }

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

    const ensureDrawingLinesForNode = (node: any, parentNode: any | undefined, fallbackPage: number) => {
        if (!node?.hasStudentDrawing) return;

        if (node.studentWork) {
            if (!node.studentWork.includes('[DRAWING]')) {
                node.studentWork += '\n[DRAWING]';
            }
        } else {
            node.studentWork = '[DRAWING]';
        }

        const targetsMap = new Map<number, { pageIndex: number; position?: any }>();
        if (Array.isArray(node.studentDrawingPages) && node.studentDrawingPages.length > 0) {
            for (const entry of node.studentDrawingPages) {
                if (!entry || typeof entry !== 'object') continue;
                const pIdx = typeof entry.pageIndex === 'number' ? entry.pageIndex : fallbackPage;
                const existing = targetsMap.get(pIdx);
                if (existing) {
                    if (!existing.position && entry.position) {
                        existing.position = entry.position;
                    }
                } else {
                    targetsMap.set(pIdx, { pageIndex: pIdx, position: entry.position });
                }
            }
        }
        const drawingTargets = targetsMap.size > 0
            ? Array.from(targetsMap.values()).sort((a, b) => a.pageIndex - b.pageIndex)
            : [{ pageIndex: fallbackPage, position: node.studentDrawingPosition }];

        if (!Array.isArray(node.studentWorkLines)) {
            node.studentWorkLines = [];
        }

        for (const { pageIndex: targetPage, position: entryPos } of drawingTargets) {
            const drawingBox = entryPos || resolveDrawingBox(node, parentNode, node.studentWorkLines, targetPage);
            const existingDrawing = node.studentWorkLines.find(
                (l: any) =>
                    l &&
                    l.text &&
                    l.text.includes('[DRAWING]') &&
                    (l.pageIndex === targetPage || (l.pageIndex === undefined && drawingTargets.length === 1))
            );
            if (!existingDrawing) {
                node.studentWorkLines.push({
                    text: '[DRAWING]',
                    confidence: 1.0,
                    pageIndex: targetPage,
                    position: drawingBox ? { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height } : undefined,
                    p: drawingBox ? [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height] : undefined
                });
            } else {
                existingDrawing.pageIndex = targetPage;
                if (!existingDrawing.position && drawingBox) {
                    existingDrawing.position = { x: drawingBox.x, y: drawingBox.y, width: drawingBox.width, height: drawingBox.height };
                    existingDrawing.p = [drawingBox.x, drawingBox.y, drawingBox.width, drawingBox.height];
                }
            }
        }
    };

    classificationResult.questions.forEach((q: any) => {
        ensureDrawingLinesForNode(q, undefined, q.sourceImageIndex ?? 0);

        if (q.subQuestions && Array.isArray(q.subQuestions)) {
            q.subQuestions.forEach((sq: any) => {
                ensureDrawingLinesForNode(sq, q, sq.pageIndex ?? sq.sourceImageIndex ?? q.sourceImageIndex ?? 0);
            });
        }
    });
}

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
        injectDrawingPlaceholdersIntoClassification(classificationResult);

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

        const pageTextByPageIndex = new Map<number, string>();
        if (ctx.intakePdfArtifacts && ctx.intakePdfArtifacts.size > 0) {
            for (const page of standardizedPages) {
                const fileIdx = Number((page as any)?._sourceIndex ?? (page as any)?._fileIndex ?? 0);
                const artifact = ctx.intakePdfArtifacts.get(fileIdx);
                if (!artifact?.isDigitalTextRich) continue;
                const localPdfPageIdx = Number(
                    (page as any)?._localPdfPageIndex ??
                    (page as any)?.originalPageIndex ??
                    page.pageIndex
                );
                const txt = artifact.pageTexts[localPdfPageIdx];
                if (typeof txt === 'string' && txt.trim().length > 0) {
                    pageTextByPageIndex.set(page.pageIndex, txt);
                }
            }
        }

        markingTasks = createMarkingTasksFromClassification(
            classificationResult,
            allPagesOcrData,
            markingSchemesMap,
            pageDimensionsMap,
            standardizedPages,
            allClassificationResults,
            metaPageIndices,
            pageTextByPageIndex
        );
        const classificationFailedPageSet = new Set<number>(
            (allClassificationResults || [])
                .filter((r: any) => r?.result?.classificationFailed === true)
                .map((r: any) => Number(r.pageIndex))
                .filter((n: number) => Number.isInteger(n))
        );
        const pagesWithAnyExtractedWork = new Set<number>();
        for (const cls of allClassificationResults || []) {
            const pIdx = Number(cls?.pageIndex);
            if (!Number.isInteger(pIdx)) continue;
            const qs = Array.isArray(cls?.result?.questions) ? cls.result.questions : [];
            const hasClsWork = qs.some((q: any) =>
                Boolean(
                    q?.hasStudentDrawing ||
                    (Array.isArray(q?.studentWorkLines) && q.studentWorkLines.length > 0) ||
                    (Array.isArray(q?.subQuestions) && q.subQuestions.some((sq: any) =>
                        Boolean(sq?.hasStudentDrawing || (Array.isArray(sq?.studentWorkLines) && sq.studentWorkLines.length > 0))
                    ))
                )
            );
            if (hasClsWork) pagesWithAnyExtractedWork.add(pIdx);
        }
        for (const ocr of allPagesOcrData || []) {
            const pIdx = Number((ocr as any)?.pageIndex);
            const blocks = Array.isArray((ocr as any)?.ocrData?.blocks) ? (ocr as any).ocrData.blocks : [];
            const hasHwOcr = blocks.some((b: any) => b?.isHandwritten === true && String(b?.text || b?.cleanedText || '').trim().length > 0);
            if (Number.isInteger(pIdx) && hasHwOcr) pagesWithAnyExtractedWork.add(pIdx);
        }
        for (const task of markingTasks) {
            const taskPages = Array.isArray(task.sourcePages) ? task.sourcePages.map(Number) : [];
            if (taskPages.some((p) => classificationFailedPageSet.has(p))) {
                (task as any).hasClassificationFailure = true;
            }
            if (
                taskPages.some((p) => {
                    const geo = geometryResults?.[p];
                    return geo?.has_handwriting === true && !geo?.is_cover_page && !pagesWithAnyExtractedWork.has(p);
                })
            ) {
                (task as any).hasUnexplainedPreFlightHandwriting = true;
            }
        }
        if (markingScope) {
            markingTasks.forEach(t => {
                (t as any).isScopedMarking = true;
            });
        } else {
            const { keptTasks, prunedQuestionNumbers } = pruneUnattemptedOptionalTasks({
                markingTasks,
                allPagesOcrData,
                geometryResults,
                allClassificationResults,
            });
            if (prunedQuestionNumbers.length > 0) {
                console.log(
                    `✂️ [OPTIONAL-CHOICE PRUNE] Skipped ${prunedQuestionNumbers.length} unattempted optional choice question(s) [Q${prunedQuestionNumbers.join(', Q')}] before Stage 4 Marking (kept ${keptTasks.length} task(s)).`
                );
                markingTasks = keptTasks;
            }
        }

        const coverTotalRaw = Number(
            (geometryResults || []).find((g) => g?.is_cover_page && Number(g?.paper_total_marks_hint) > 0)?.paper_total_marks_hint
        );
        ctx.budgetAuditReport = reconcileAndValidatePaperBudgets({
            markingTasks,
            digitalPaperStructure: ctx.digitalPaperStructure,
            coverTotalMarks: Number.isFinite(coverTotalRaw) && coverTotalRaw > 0 ? coverTotalRaw : null,
            isScopedMarking: Boolean(markingScope),
        });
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

            try {
                const earlyExitInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                    geometryResults,
                    standardizedPages,
                    interceptedSchemeMeta: ctx.interceptedSchemeMeta,
                    files
                });
                ctx.actualModel = actualModel;
                ctx.totalLLMTokens = totalLLMTokens;
                ctx.markingTasks = markingTasks;
                const exitOutcome = await emitEarlyExit({
                    ctx,
                    mode: 'Marking',
                    userContent: options.customText || 'Uploaded document for marking',
                    globalQuestionText: options.customText || '',
                    aiContent: hasDetectedQuestions
                        ? 'No student work was detected on the uploaded pages.'
                        : `No academic questions or student work were detected in the uploaded ${isPdf ? 'PDF' : 'image'}. Please upload an exam question paper or student homework.`,
                    detectionResults,
                    aiMessageFields: {
                        ...(earlyExitInspection ? { uploadedFileInspection: earlyExitInspection } : {}),
                        ...(earlyExitInspection?.subject ? { detectedSubjectName: earlyExitInspection.subject } : {}),
                        ...(earlyExitInspection?.paperCode ? { paperCodeHint: earlyExitInspection.paperCode } : {})
                    },
                    extraOutputFields: {
                        mode: isQuestionMode ? 'Question' : 'Marking',
                        ...(pdfContext ? { pdfContext } : {})
                    }
                });
                if (exitOutcome.earlyReturn) {
                    exitOutcome.earlyReturn.sessionTitle =
                        exitOutcome.earlyReturn.unifiedSession?.title || (hasDetectedQuestions ? 'Marking Session' : 'Rejected Upload');
                    exitOutcome.earlyReturn.processingStats = {
                        totalLLMTokens,
                        mathpixCalls: usageTracker.getMathpixPages()
                    };
                }
                console.log(`✅ [EARLY EXIT] Persisted empty marking session: ${exitOutcome.earlyReturn?.sessionId}`);
                return exitOutcome;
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

    // Attach referenced Source Booklet / Insert / standalone Figure pages (read-only; never mutates task.sourcePages)
    const stimulusPageTexts = new Map<number, string>();
    if (ctx.intakePdfArtifacts && ctx.intakePdfArtifacts.size > 0) {
        for (const page of standardizedPages) {
            const fileIdx = Number((page as any)?._sourceIndex ?? (page as any)?._fileIndex ?? 0);
            const artifact = ctx.intakePdfArtifacts.get(fileIdx);
            if (!artifact?.isDigitalTextRich) continue;
            const localPdfPageIdx = Number(
                (page as any)?._localPdfPageIndex ??
                (page as any)?.originalPageIndex ??
                page.pageIndex
            );
            const txt = artifact.pageTexts[localPdfPageIdx];
            if (typeof txt === 'string' && txt.trim().length > 0) {
                stimulusPageTexts.set(page.pageIndex, txt);
            }
        }
    }
    attachStimulusAndReferencePages({
        tasks: tasksWithSchemes,
        standardizedPages,
        allPagesOcrData,
        geometryResults,
        pageTextByPageIndex: stimulusPageTexts,
        pageSortMap,
        oldToNewIndex,
        extraStimulusPages: ctx.ejectedReferencePaperMeta?.stimulusPages
    });

    // Call the refactored function for each task (works for 1 or many)
    let allQuestionResults: QuestionResult[] = await withPerformanceLogging(
        'AI Marking',
        actualModel,
        async () => {
            const studentInstructionOpts = {
                isMultiPaperDeferred: Boolean(
                    ctx.freeTierPartialMarkingInfo?.skippedPaperGroups?.some(g => !g.isPageChunk)
                ),
                markedFileName: ctx.standardizedPages?.[0]?.originalFileName,
                profile: ctx.userInstructionProfile || null
            };
            return executeMarkingTasksBatch({
                tasks: tasksWithSchemes,
                submissionId,
                actualModel: actualModel as ModelType,
                allPagesOcrData,
                usageTracker,
                progressCallback,
                subjectProfile,
                customText: options.customText,
                studentInstructionOpts
            });
        }
    );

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

    // Reconcile omitted compulsory questions from an ejected Reference Question Paper PDF ($0.00, 0 LLM calls)
    if (ctx.ejectedReferencePaperMeta) {
        const synthOutcome = synthesizeOmittedSeparateAnswerQuestions({
            existingResults: allQuestionResults,
            ejectedReferencePaperMeta: ctx.ejectedReferencePaperMeta,
            inputMarkingScheme: ctx.parsedUserUploadedScheme || ctx.inputMarkingScheme,
            digitalPaperStructure: ctx.digitalPaperStructure,
            isScopedMarking: Boolean(ctx.markingScope),
            additionalOptionalGroups: extractOptionalGroupsFromClassification(allClassificationResults),
        });
        if (synthOutcome.synthesizedResults.length > 0) {
            allQuestionResults = [...allQuestionResults, ...synthOutcome.synthesizedResults].sort(
                (a, b) => getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber)
            );
            const newSum = (ctx.budgetAuditReport?.sumOfTasks || 0) + synthOutcome.addedMarks;
            if (ctx.budgetAuditReport) {
                ctx.budgetAuditReport.sumOfTasks = newSum;
                ctx.budgetAuditReport.taskCount += synthOutcome.synthesizedResults.length;
                if (ctx.budgetAuditReport.paperTotal && newSum === ctx.budgetAuditReport.paperTotal) {
                    ctx.budgetAuditReport.status = 'OK';
                }
            }
            console.log(
                `📋 [SEPARATE-ANSWER RECONCILE] Synthesized ${synthOutcome.synthesizedResults.length} omitted compulsory question(s) [Q${synthOutcome.synthesizedResults.map((r: any) => r.questionNumber).join(', Q')}] at $0.00 (+${synthOutcome.addedMarks}m -> total=${newSum}/${synthOutcome.targetPaperTotal ?? '?'}).`
            );
        }
    }

    progressCallback(createProgressData(6, 'All questions marked.', MULTI_IMAGE_STEPS));
    logMarkingComplete();
    // ========================== END: IMPLEMENT STAGE 4 ==========================

    Object.assign(ctx, {
        actualModel, totalLLMTokens, markingTasks, allQuestionResults, classificationResult, allClassificationResults
    });
    return {};
}

/**
 * Shared Stage 7 batch marking executor & single-authority score reconciliation.
 * Reused by both the main marking pipeline and `RemarkPipelineService`.
 */
export async function executeMarkingTasksBatch(params: {
    tasks: MarkingTask[];
    submissionId: string;
    actualModel: ModelType;
    allPagesOcrData: any[];
    usageTracker: UsageTracker;
    progressCallback: (data: any) => void;
    subjectProfile: SubjectProfile;
    customText?: string;
    studentInstructionOpts?: {
        isMultiPaperDeferred?: boolean;
        markedFileName?: string;
        profile?: any;
    };
}): Promise<QuestionResult[]> {
    const {
        tasks: tasksWithSchemes,
        submissionId,
        actualModel,
        allPagesOcrData,
        usageTracker,
        progressCallback,
        subjectProfile,
        customText,
        studentInstructionOpts
    } = params;

    const { PROCESSING_CONSTANTS } = await import('../../../config/constants.js');
    // Pillar 1: Expand ONLY large composite questions into parallel marking chunks;
    // Maths, standalone essays, and compact questions stay as 1 call ($0 extra cost).
    const parentTasksByNumber = new Map<string, MarkingTask>();
    const expandedTasks: MarkingTask[] = [];
    for (const t of tasksWithSchemes) {
        const chunks = planMarkingChunksForTask(t, { subjectProfile });
        if (chunks.length > 1) {
            parentTasksByNumber.set(String(t.questionNumber), t);
            console.log(
                `🧩 [CHUNK-PLANNER] Split composite Q${t.questionNumber} (${t.sourcePages?.length || 0}p, ${t.markingScheme?.totalMarks || '?'}m) into ${chunks.length} parallel chunk(s).`
            );
            expandedTasks.push(...chunks);
        } else {
            expandedTasks.push(t);
        }
    }

    // Runtime circuit breaker: cap per-question chunks & global marking calls before hitting the LLM
    const guarded = guardExpandedMarkingTasks({
        parentTasks: tasksWithSchemes,
        expandedTasks,
        parentTasksByNumber
    });
    const safeExpandedTasks = guarded.tasks;

    // Implement Worker Pool for Marking (Concurrency Limit: Global)
    // This prevents "thundering herd" on the API and network saturation
    const MARKING_CONCURRENCY = PROCESSING_CONSTANTS.CONCURRENCY_LIMIT;
    const nonChunkedTasks = safeExpandedTasks.filter((t: any) => !(t?._chunkCount > 1));
    const mcqPrecomputed = await precomputeObjectiveMcqBatches(
        nonChunkedTasks,
        actualModel as ModelType,
        usageTracker,
        customText,
        studentInstructionOpts
    );
    const precomputedMcqResponses = await precomputePointBasedBatches(
        nonChunkedTasks,
        actualModel as ModelType,
        usageTracker,
        customText,
        mcqPrecomputed,
        studentInstructionOpts
    );
    const results: QuestionResult[] = [];
    const queue = [...safeExpandedTasks];

    const runSingleMarkingTask = async (task: any): Promise<void> => {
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

        const taskLookupKey = String((task as any)._chunkKey || task.questionNumber);
        const precomputedRaw = (task as any)._chunkCount > 1
            ? undefined
            : precomputedMcqResponses.get(taskLookupKey);
        try {
            const result = await executeMarkingForQuestion(
                task,
                mockRes,
                submissionId,
                actualModel as ModelType,
                allPagesOcrData,
                usageTracker,
                customText,
                precomputedRaw,
                studentInstructionOpts
            );

            // [GUILLOTINE] Hard-Coded Post-Processing for Point-Based Questions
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

                if ((result as any)._scoreReconciledByAuditor === true) {
                    // Single Score-Reconciliation Authority: ScoreAuditor + SecondPassVerifier already ran.
                    // Never re-guillotine or re-sum raw mark values (which wipes SecondPass adjustments & ordinal marks).
                    recoverGenericTotalMarks({
                        task,
                        result,
                        finalizedAnnotations: anyAnnotations,
                        newAwarded: Number(result.score.awardedMarks || 0),
                        aiStatedTotalMarks: aiReportedTotalMarks,
                        isGenericScheme,
                        hasIncompleteBudgets,
                        aiReportedTotalMarks,
                        aiReportedAwardedMarks
                    });
                    result.score.scoreText = `${result.score.awardedMarks}/${result.score.totalMarks}`;
                } else {
                    const {
                        finalizedAnnotations,
                        reconciledAwardedMarks
                    } = applyPointBasedGuillotine({
                        annotations: anyAnnotations,
                        questionNumber: String(task.questionNumber || ''),
                        subQuestionBudgets,
                        totalBudget,
                        isGenericScheme,
                        hasIncompleteBudgets
                    });

                    result.annotations = finalizedAnnotations;

                    const newAwarded = typeof reconciledAwardedMarks === 'number'
                        ? reconciledAwardedMarks
                        : finalizedAnnotations.reduce((sum: number, a: any) => sum + getAnnotationMarkVal(a), 0);

                    result.score.awardedMarks = newAwarded;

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

                    if (finalizedAnnotations.length < anyAnnotations.length && result.feedback) {
                        result.feedback += ` (Note: ${anyAnnotations.length - finalizedAnnotations.length} excess marks removed to fit budget)`;
                    }
                }
            }

            if (!result.studentWork) {
                result.studentWork = task.classificationStudentWork || task.formattedOcrText || '';
            }
            if (!result.classificationBlocks && task.classificationBlocks) {
                result.classificationBlocks = task.classificationBlocks;
            }
            if (task.questionText && !result.questionText) {
                result.questionText = task.questionText;
            }
            if (task.databaseQuestionText && !result.databaseQuestionText) {
                result.databaseQuestionText = task.databaseQuestionText;
            }

            if (task._parentQuestionNumber) {
                (result as any)._parentQuestionNumber = task._parentQuestionNumber;
                (result as any)._chunkIndex = task._chunkIndex;
                (result as any)._chunkCount = task._chunkCount;
                (result as any)._chunkSubQuestions = task._chunkSubQuestions;
            }
            results.push(result);
        } catch (error: any) {
            console.error(`❌ Worker failed for Q${task.questionNumber}:`, error);
            if (error?.message && error.message.includes('MANUAL_REVIEW_REQUIRED_TOO_DENSE')) {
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
        }
    };

    // 🔥 WAVE-1 IMPLICIT PREFIX CACHE WARMUP:
    // Gemini Helium / Hydrogen use automatic implicit prefix caching. Firing all N marking calls
    // within the same millisecond results in 0% cache hits on the repeated static system prompt.
    // Running 1 live call first primes the shared prefix cache so calls #2..N get 95% off cached input!
    const modelLower = String(actualModel || '').toLowerCase();
    const supportsImplicitPrefixCache =
        subjectProfile.key !== 'MATHS' && (
            modelLower.includes('gemini-helium') ||
            modelLower.includes('gemini-4-hydrogen') ||
            modelLower === 'fast' ||
            modelLower === 'thinking'
        );
    const liveQueueIndices = queue
        .map((t, idx) => (!((t as any)._chunkCount > 1) && !precomputedMcqResponses.has(String((t as any)._chunkKey || t.questionNumber)) ? idx : -1))
        .filter(idx => idx >= 0);
    const liveOfficialIndices = liveQueueIndices.filter(idx => !Boolean(queue[idx]?.markingScheme?.isGeneric));
    const liveGenericIndices = liveQueueIndices.filter(idx => Boolean(queue[idx]?.markingScheme?.isGeneric));
    const warmupGroupIndices =
        liveOfficialIndices.length >= 2
            ? liveOfficialIndices
            : liveGenericIndices.length >= 2
                ? liveGenericIndices
                : [];
    if (
        process.env.DISABLE_MARKING_CACHE_WARMUP !== 'true' &&
        supportsImplicitPrefixCache &&
        warmupGroupIndices.length >= 2 &&
        !((MarkingInstructionService.executeMarking as any)?._isMockFunction || (MarkingInstructionService.executeMarking as any)?.mock)
    ) {
        const [warmupTask] = queue.splice(warmupGroupIndices[0], 1);
        if (warmupTask) {
            console.log(`🔥 [CACHE-WARMUP] Priming implicit prefix cache with Q${warmupTask.questionNumber} before fanning out ${queue.length} remaining task(s)...`);
            await runSingleMarkingTask(warmupTask);
        }
    }

    let activeWorkers = 0;

    await new Promise<void>((resolve) => {
        const processNext = () => {
            if (queue.length === 0 && activeWorkers === 0) {
                resolve();
                return;
            }

            while (activeWorkers < MARKING_CONCURRENCY && queue.length > 0) {
                const task = queue.shift();
                if (task) {
                    activeWorkers++;
                    runSingleMarkingTask(task).finally(() => {
                        activeWorkers--;
                        processNext();
                    });
                }
            }
        };

        processNext();
    });

    // Re-assemble any chunked composite questions back into their single canonical parent QuestionResult
    const finalResults = parentTasksByNumber.size > 0
        ? reassembleChunkedQuestionResults(results, parentTasksByNumber)
        : results;

    // FIX: Sort results by question number to ensure consistent order (e.g., Q12 before Q13)
    // The worker pool completes tasks in random order, so we must sort explicitly.
    finalResults.sort((a, b) => {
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

    return finalResults;
}
