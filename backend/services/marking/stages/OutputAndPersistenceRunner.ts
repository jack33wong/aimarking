import { MarkingOutputService } from '../MarkingOutputService.js';
import { MarkingPersistenceService } from '../MarkingPersistenceService.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { GradeBoundaryService } from '../GradeBoundaryService.js';
import { logPerformanceSummary, logAnnotationSummary, calculateOverallScore, extractOptionalGroupsFromClassification } from '../MarkingHelpers.js';
import UsageTracker from '../../../utils/UsageTracker.js';
import { QuestionModeHandlerService } from '../QuestionModeHandlerService.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { MULTI_IMAGE_STEPS, getRealModelName, getRealApiName, type PipelineExecutionContext } from './PipelineTypes.js';
import { evaluatePipelineHealth } from '../../../domain/marking/PipelineCircuitBreaker.js';
import { detectMarkSchemePageFromText } from '../../../domain/marking/MarkSchemePageDetector.js';
import { resolveCoverPriorityPaperTotal } from './IntakePreFlightStage.js';

function computeSchemeQuestionsSum(inputMarkingScheme?: any): number {
    const subScores = inputMarkingScheme?.subQuestionMaxScores;
    if (subScores && typeof subScores === 'object' && !Array.isArray(subScores)) {
        const subEntries = Object.entries(subScores).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0);
        if (subEntries.length > 0) {
            const bareBases = new Set<string>();
            for (const [rawKey] of subEntries) {
                const key = String(rawKey || '').trim().replace(/^Q/i, '');
                const base = key.match(/^(\d+)/)?.[1] || key;
                if (key === base) bareBases.add(base);
            }
            const hasChildrenForBase = new Set<string>();
            for (const [rawKey] of subEntries) {
                const key = String(rawKey || '').trim().replace(/^Q/i, '');
                const base = key.match(/^(\d+)/)?.[1] || key;
                if (key !== base) hasChildrenForBase.add(base);
            }
            let sum = 0;
            for (const [rawKey, v] of subEntries) {
                const key = String(rawKey || '').trim().replace(/^Q/i, '');
                const base = key.match(/^(\d+)/)?.[1] || key;
                if (key === base && hasChildrenForBase.has(base)) continue;
                sum += Number(v);
            }
            if (sum > 0) return sum;
        }
    }

    const questions = inputMarkingScheme?.questions;
    if (!questions || typeof questions !== 'object') return 0;
    const entries = Array.isArray(questions)
        ? questions.map((q: any, idx: number) => [String(q?.questionNumber ?? idx + 1), q] as const)
        : Object.entries(questions);
    const getEntryMarks = (qVal: any): number => {
        const direct = Number(qVal?.totalMarks ?? qVal?.maxMarks ?? 0);
        if (Number.isFinite(direct) && direct > 0) return direct;
        if (Array.isArray(qVal?.marks)) {
            return qVal.marks.filter((m: any) => m && typeof m === 'object' && m.mark).length;
        }
        return 0;
    };
    const baseTotals = new Map<string, number>();
    let subTotal = 0;
    const hasBareBase = new Set<string>();
    for (const [rawKey, qVal] of entries) {
        const key = String(rawKey || '').trim().replace(/^Q/i, '');
        const base = key.match(/^(\d+)/)?.[1] || key;
        const marks = getEntryMarks(qVal);
        if (!Number.isFinite(marks) || marks <= 0) continue;
        if (key === base) {
            hasBareBase.add(base);
            baseTotals.set(base, marks);
        } else {
            subTotal += marks;
        }
    }
    let total = 0;
    for (const [, marks] of baseTotals.entries()) {
        total += marks;
    }
    if (hasBareBase.size === 0) {
        total += subTotal;
    } else {
        for (const [rawKey, qVal] of entries) {
            const key = String(rawKey || '').trim().replace(/^Q/i, '');
            const base = key.match(/^(\d+)/)?.[1] || key;
            if (key === base || hasBareBase.has(base)) continue;
            const marks = getEntryMarks(qVal);
            if (Number.isFinite(marks) && marks > 0) total += marks;
        }
    }
    return total;
}

export function resolveAuthoritativePaperTotalMarks(
    geometryResults: any[] | undefined,
    inputMarkingScheme?: any
): number | null {
    const coverPaperTotal = resolveCoverPriorityPaperTotal(geometryResults || []);
    let schemePaperTotal = Number((inputMarkingScheme as any)?.examDetails?.paperTotalMarks || 0) || null;
    if (schemePaperTotal && !(inputMarkingScheme as any)?.examDetails?.hasOptionalQuestions) {
        const schemeQuestionsSum = computeSchemeQuestionsSum(inputMarkingScheme);
        if (schemeQuestionsSum > 0 && schemePaperTotal < schemeQuestionsSum) {
            schemePaperTotal = null;
        }
    }
    return coverPaperTotal || schemePaperTotal || null;
}

export async function runOutputAndPersistenceStage(ctx: PipelineExecutionContext): Promise<any> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, questionOnlyResult, logStep,
        userId, isAuthenticated, inputMarkingScheme,
        isPdf, isMultiplePdfs, isMixedUpload, preFlightBucket, intakePdfArtifacts,
        standardizedPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta, deferredSchemePdfFiles,
        pagesEjected, preUploadedOriginalFilesPromise,
        allPagesOcrData, markingTasks, pdfContext,
        subjectProfile, markingScope, allClassificationResults, questionOnlyPages, questionOnlyClassificationResults,
        classificationResult, globalQuestionText, isMixedContent, markingSchemesMap, detectionResults, oldToNewIndex, dominantPaperHint,
        allQuestionResults, coverMeta
    } = ctx;
    // ========================= PROCESS QUESTION-ONLY PAGES (FILTERED EARLIER) =========================
    // Process the questionOnly pages we filtered out earlier for text responses
    questionOnlyResult = null; // Reset or reuse
    if (questionOnlyPages.length > 0) {
        console.log(`\n📝 [QUESTION-ONLY] Processing ${questionOnlyPages.length} filtered questionOnly page(s)...`);

        // Build PROPER standalone classificationResult (not just filtered array)
        // Extract and sort all questions from questionOnly results
        const allQuestionOnlyQuestions = questionOnlyClassificationResults
            .flatMap(r => r.result?.questions || [])
            .sort((a: any, b: any) => {
                const numA = parseInt(a.questionNumber?.toString().replace(/\D/g, '') || '0');
                const numB = parseInt(b.questionNumber?.toString().replace(/\D/g, '') || '0');
                return numA - numB;
            });

        // Build complete standalone classificationResult (as if pure questionOnly mode)
        const questionOnlyClassificationResult = {
            category: 'questionOnly',
            questions: allQuestionOnlyQuestions,
            hasAnyStudentWork: false,
            hasMixedContent: false
        };

        console.log(`   Built standalone classificationResult:`);
        console.log(`     - Questions: ${questionOnlyClassificationResult.questions.length} (${questionOnlyClassificationResult.questions.map((q: any) => q.questionNumber).join(', ')})`);
        console.log(`     - Category: ${questionOnlyClassificationResult.category}`);

        // Call QuestionModeHandler for questionOnly pages and CAPTURE result
        questionOnlyResult = await QuestionModeHandlerService.handleQuestionMode({
            classificationResult: questionOnlyClassificationResult,
            standardizedPages: questionOnlyPages,
            files,
            actualModel,
            userId: options.userId || 'anonymous',
            submissionId,
            req: req,
            res: {
                write: (data: string) => {
                    if (data.startsWith('data: ')) {
                        try {
                            const jsonStr = data.substring(6);
                            const parsed = JSON.parse(jsonStr);
                            progressCallback(parsed);
                        } catch (e) {
                            // Ignore
                        }
                    }
                },
                end: () => { }
            } as any,
            startTime,
            logStep,
            usageTracker,
            suppressSseCompletion: true,  // CRITICAL: Suppress completion in mixed mode!
            examPaperHint: dominantPaperHint, // ✅ Pass paper hint from marking pass
            subjectProfile,
            coverMeta,
            customText: options.customText,
            userInstructionProfile: ctx.userInstructionProfile
        });

        console.log(`✅ [QUESTION-ONLY] Processed ${questionOnlyPages.length} page(s)`);
        console.log(`   Result captured:`, questionOnlyResult ? 'YES' : 'NO');
        if (questionOnlyResult) {
            console.log(`   - Mode: ${questionOnlyResult.mode}`);
            console.log(`   - message type: ${typeof questionOnlyResult.message}`);
            console.log(`   - message keys:`, questionOnlyResult.message ? Object.keys(questionOnlyResult.message) : 'null');
            console.log(`   - Has unifiedSession: ${!!questionOnlyResult.unifiedSession}`);

            // Check what's actually in the result
            if (questionOnlyResult.unifiedSession?.questionResponses) {
                console.log(`   - Found questionResponses in unifiedSession: ${questionOnlyResult.unifiedSession.questionResponses.length}`);
            }
        }
    }

    // ========================= VERIFY DOWNSTREAM TRIGGERING =========================
    console.log('\n🔍 [RESULT VERIFICATION] Checking what will be combined:');
    console.log(`   📊 Marking Results: ${allQuestionResults?.length || 0} questions`);
    console.log(`   📝 Question Results: ${questionOnlyResult ? 'YES (captured)' : 'NO'}`);
    console.log(`   ✅ Both modes triggered: ${(allQuestionResults?.length > 0) && questionOnlyResult ? 'YES' : 'NO'}`);
    //=================================================================================================

    // ========================= START: IMPLEMENT STAGE 5 =========================
    // --- Stage 5: Aggregation & Output ---
    progressCallback(createProgressData(7, 'Aggregating results and generating annotated images...', MULTI_IMAGE_STEPS));
    const logOutputGenerationComplete = logStep('Output Generation', 'output-generation');

    // Derive authoritative printed paper total (front cover priority over interior section totals)
    // so full-paper scoring on multi-option papers (e.g., choose Q8 OR Q9) does not double-count optional sections.
    const authoritativePaperTotalMarks =
        resolveAuthoritativePaperTotalMarks(
            [
                ...(ctx.ejectedReferencePaperMeta?.ejectedGeometryResults || []),
                ...(geometryResults || []),
            ],
            inputMarkingScheme
        ) ||
        ctx.ejectedReferencePaperMeta?.coverTotalMarks ||
        null;
    const classificationOptionalGroups = extractOptionalGroupsFromClassification(allClassificationResults);
    if (classificationOptionalGroups.length > 0) {
        console.log(
            `🎯 [OPTIONAL-GROUPS] Classification guardrail detected ${classificationOptionalGroups.length} optional group(s): ${classificationOptionalGroups.map(g => `choose ${g.choose} of [Q${g.questions.join(', Q')}]`).join('; ')}`
        );
    }

    // Pre-calculate past-paper grade once so both the parallel Performance Summary
    // and the Meta / Front Cover page SVG annotation can use it.
    const { overallScore: preOverall, totalPossibleScore: preTotal, overallScoreText: preScoreText } =
        calculateOverallScore(allQuestionResults, markingScope?.label, authoritativePaperTotalMarks, classificationOptionalGroups);
    const isModifiedPaperForOutput = detectionResults?.some((r: any) => r.detectionResult?.isModifiedQuestion === true) || false;
    const validDetectionEntryForOutput = detectionResults?.find((r: any) => {
        const m = r?.detectionResult?.match;
        return r?.detectionResult?.found === true && m?.board && m.board !== 'Unknown' && m.board !== 'N/A' && m?.paperCode !== 'Generic Question';
    });
    const firstDetectionForOutput = validDetectionEntryForOutput?.detectionResult?.match || detectionResults?.[0]?.detectionResult?.match || {};
    const isAnyQuestionFoundForOutput = detectionResults?.some((r: any) => r.detectionResult?.found === true) || false;
    const isMeaningfulCoverField = (v?: string): boolean => {
        const s = String(v || '').trim();
        return Boolean(s) && !/^(unknown|n\/a|none|generic|generic question|uploaded|custom)$/i.test(s);
    };
    // When a real past paper (e.g. an unindexed older series like 2018) is not in Firestore,
    // coverMeta still identifies the official board + paperCode so Performance Summary can estimate grade boundaries.
    const hasVerifiedCoverPastPaper = Boolean(
        !isModifiedPaperForOutput &&
        coverMeta &&
        isMeaningfulCoverField(coverMeta.examBoard) &&
        isMeaningfulCoverField(coverMeta.paperCode)
    );
    const hasDbPastPaperForOutput = Boolean(firstDetectionForOutput.board && firstDetectionForOutput.board !== 'Unknown' && isAnyQuestionFoundForOutput);
    const isRealPastPaperForOutput = hasDbPastPaperForOutput || hasVerifiedCoverPastPaper;

    let detectedQuestionForGradePre: any = undefined;
    if (!isModifiedPaperForOutput && markingSchemesMap && markingSchemesMap.size > 0) {
        const allSchemes = Array.from(markingSchemesMap.values());
        const firstSchemeEntry =
            allSchemes.find((s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match) ||
            allSchemes[0];
        detectedQuestionForGradePre = firstSchemeEntry?.questionDetection || undefined;
    }
    let preGradeResult: { grade?: string; predictedGrade?: string; boundaries?: any } = {
        grade: undefined,
        predictedGrade: undefined,
        boundaries: undefined
    };
    if (!isModifiedPaperForOutput) {
        try {
            preGradeResult = await GradeBoundaryService.calculateGradeWithOrchestration(
                preOverall,
                preTotal,
                detectedQuestionForGradePre,
                markingSchemesMap,
                { isScopedPartial: Boolean(markingScope) }
            );
        } catch (gradeErr) {
            console.warn('⚠️ [PRE-GRADE] Failed to calculate grade before output generation:', gradeErr);
        }
    }
    const metaPageGradeText =
        isRealPastPaperForOutput &&
        !isModifiedPaperForOutput &&
        preGradeResult.grade &&
        preGradeResult.grade !== 'Partial Paper' &&
        preGradeResult.grade !== 'N/A'
            ? preGradeResult.grade
            : undefined;

    // 🚀 [PARALLEL PERFORMANCE SUMMARY]:
    // Kick off the 4s Performance Summary AI call concurrently with Output Generation (SVG burning + Firebase Storage image uploads)!
    const precomputedPerformanceSummaryPromise = (async () => {
        const summaryStart = Date.now();
        try {
            const examInfo = isRealPastPaperForOutput ? {
                examBoard: (hasDbPastPaperForOutput ? firstDetectionForOutput.board : coverMeta?.examBoard) || '',
                examSeries: (hasDbPastPaperForOutput ? (firstDetectionForOutput.examSeries || firstDetectionForOutput.year) : coverMeta?.examSeries) || '',
                subject: (hasDbPastPaperForOutput ? (firstDetectionForOutput.subject || firstDetectionForOutput.qualification) : (coverMeta?.subject || coverMeta?.qualification)) || '',
                examCode: (hasDbPastPaperForOutput ? firstDetectionForOutput.paperCode : coverMeta?.paperCode) || '',
                tier: (hasDbPastPaperForOutput ? firstDetectionForOutput.tier : coverMeta?.tier) || '',
                ...(isModifiedPaperForOutput ? { isModified: true } : {})
            } : undefined;

            const markingSource = ctx.resolvedMarkingSource || undefined;

            const contentGeos = Array.isArray(geometryResults)
                ? geometryResults.filter((g: any) => g && !g.is_marking_scheme && !g.is_cover_page && g.is_acceptable_quality !== false)
                : [];
            const isTypedScript =
                contentGeos.length > 0 &&
                contentGeos.every((g: any) => g.has_handwriting === false);

            const { HandwritingQualityService } = await import('../HandwritingQualityService.js');
            const handwritingAnalysis = HandwritingQualityService.analyze(allQuestionResults, { isTypedScript });
            if (handwritingAnalysis) {
                await HandwritingQualityService.attachCropThumbnails(handwritingAnalysis, standardizedPages);
                const hw = handwritingAnalysis.summary;
                console.log(
                    `✏️ [HANDWRITING] rating=${hw.rating} | source=${hw.source || 'vision_llm'} | isTyped=${Boolean(hw.isTyped)} | issues=${hw.issues.map(i => `Q${i.subQ || i.q}[${i.category || 'clarity'}${i.cropDataUrl ? ',crop' : ''}]("${i.ocrText}"${i.intendedText ? `->"${i.intendedText}"` : ''})`).join(', ') || 'none'}`
                );
            } else {
                console.log('✏️ [HANDWRITING] skipped (no student work signals)');
            }

            const { PhotoQualityService } = await import('../PhotoQualityService.js');
            const isDigitalPdfForQuality = Boolean(
                (isPdf || isMultiplePdfs) &&
                !isMixedUpload &&
                intakePdfArtifacts &&
                intakePdfArtifacts.size > 0 &&
                Array.from(intakePdfArtifacts.values()).some((a: any) => a?.hasDigitalTextLayer || a?.isDigitalTextRich)
            );
            const photoQuality = PhotoQualityService.analyze({
                geometryResults,
                standardizedPages: standardizedPages as any[],
                allQuestionResults: allQuestionResults as any[],
                isDigitalPdf: isDigitalPdfForQuality
            });
            console.log(
                `📷 [PHOTO-QUALITY] rating=${photoQuality.rating} | isDigitalPdf=${photoQuality.isDigitalPdf} | affected=${photoQuality.affectedPageCount}/${photoQuality.totalPageCount} | reasons=${photoQuality.topReasons.join(',') || 'none'}`
            );

            const summary = await SessionManagementService.generateMasterPerformanceSummary(
                allQuestionResults,
                actualModel,
                usageTracker,
                isRealPastPaperForOutput && !isModifiedPaperForOutput ? preGradeResult.grade : undefined,
                isRealPastPaperForOutput && !isModifiedPaperForOutput ? preGradeResult.predictedGrade : undefined,
                isRealPastPaperForOutput && !isModifiedPaperForOutput ? preGradeResult.boundaries : undefined,
                { totalMarks: preTotal, awardedMarks: preOverall, scoreText: preScoreText },
                examInfo,
                markingSource,
                handwritingAnalysis,
                options.customText,
                photoQuality
            );
            return { summary, durationMs: Date.now() - summaryStart, startTime: summaryStart };
        } catch (err) {
            console.warn('⚠️ [PARALLEL SUMMARY] Failed to precompute performance summary:', err);
            return { summary: undefined, durationMs: Date.now() - summaryStart, startTime: summaryStart };
        }
    })();

    // If official DB boundaries weren't found for this past paper (e.g., 2026 or user-attached mark scheme),
    // let ONLY the Meta/Front Cover page await the AI-estimated grade from precomputedPerformanceSummaryPromise
    // while all question pages continue burning in parallel.
    // Cap cover-page grade wait to 4000ms so a slow MasterPerformanceSummary LLM call NEVER blocks annotated PDF/image output!
    const metaPageGradeTextPromise: Promise<string | undefined> | undefined =
        !metaPageGradeText && isRealPastPaperForOutput && !isModifiedPaperForOutput
            ? Promise.race([
                precomputedPerformanceSummaryPromise
                    .then(({ summary }) => {
                        if (typeof summary !== 'string' || !summary.trim().startsWith('{')) return undefined;
                        try {
                            const parsed = JSON.parse(summary);
                            const g = parsed?.grading?.grade;
                            if (typeof g === 'string' && g.trim() && g !== 'N/A' && g !== 'Partial Paper') {
                                return g.trim();
                            }
                        } catch {}
                        return undefined;
                    })
                    .catch(() => undefined),
                new Promise<undefined>((resolve) => {
                    const timer = setTimeout(() => resolve(undefined), 4000);
                    timer.unref?.();
                })
            ])
            : undefined;

    const {
        finalAnnotatedOutput,
        overallScore,
        totalPossibleScore,
        overallScoreText,
        updatedQuestionResults,
        sortedStandardizedPages
    } = await MarkingOutputService.generateOutput(
        standardizedPages,  // Already filtered upstream - only marking pages
        allQuestionResults,
        classificationResult,
        allClassificationResults,
        allPagesOcrData,
        files,
        submissionId,
        { ...options, scopeLabel: markingScope?.label, gradeText: metaPageGradeText, gradeTextPromise: metaPageGradeTextPromise, authoritativePaperTotalMarks, optionalGroups: classificationOptionalGroups },
        markingSchemesMap,
        progressCallback,
        MULTI_IMAGE_STEPS
    );

    // ========================= REALIGN DETECTION RESULTS (FOR EXAM TAB) =========================
    // After re-indexing, we must also update sourceImageIndex in detectionResults 
    // so that the Exam Tab (sidebar) points to the correct physical pages.

    // Actually, MarkingOutputService already built the map internally.
    // Let's create a map from originalPageIndex to new physical index.
    const originalToPhysicalMap = new Map<number, number>();
    sortedStandardizedPages.forEach((p, physicalIdx) => {
        if (p.originalPageIndex !== undefined) {
            originalToPhysicalMap.set(p.originalPageIndex, physicalIdx);
        }
    });
    


    
    // ===========================================================================================


    const reindexedDetectionResults = detectionResults.map(dr => {
        const newDr = { ...dr };
        if (dr.question?.sourceImageIndex !== undefined && dr.question.sourceImageIndex >= 0) {
            newDr.question = {
                ...dr.question,
                sourceImageIndex: originalToPhysicalMap.get(dr.question.sourceImageIndex) ?? dr.question.sourceImageIndex
            };
        }
        return newDr;
    });
    // ===========================================================================================


    logOutputGenerationComplete();

    // ========================= COMBINE QUESTION-ONLY RESULTS (BEFORE PERSISTENCE) =========================
    // Extract questionOnly text responses so they can be added to AI message content
    let combinedQuestionResponses: any[] = [];


    if (questionOnlyResult && questionOnlyResult.unifiedSession?.questionResponses) {
        console.log('\n📝 [RESULT COMBINATION] Extracting questionOnly responses...');
        const questionOnlyResponses = questionOnlyResult.unifiedSession.questionResponses;
        console.log(`   - QuestionOnly responses: ${questionOnlyResponses.length}`);

        // Sort questionOnly responses by question number
        questionOnlyResponses.sort((a: any, b: any) => {
            const numA = parseInt(a.questionNumber?.toString().replace(/\D/g, '')) || 0;
            const numB = parseInt(b.questionNumber?.toString().replace(/\D/g, '')) || 0;
            return numA - numB;
        });

        combinedQuestionResponses = questionOnlyResponses;
        console.log(`   - Sorted questionOnly: ${combinedQuestionResponses.map((r: any) => r.questionNumber).join(', ')}`);
    } else {
        console.log('⚠️  [COMBINATION] No questionResponses found');
    }
    //=================================================================================

    if (preFlightBucket?.skipPersistenceAndComplete) {
        return {
            paperIndex: preFlightBucket.paperIndex ?? 0,
            paperLabel: preFlightBucket.paperLabel || `Paper ${(preFlightBucket.paperIndex ?? 0) + 1}`,
            sortedStandardizedPages,
            updatedQuestionResults,
            classificationResult,
            allClassificationResults,
            markingSchemesMap,
            reindexedDetectionResults,
            finalAnnotatedOutput,
            overallScore,
            totalPossibleScore,
            overallScoreText,
            allPagesOcrData,
            combinedQuestionResponses,
            precomputedPerformanceSummaryPromise,
            subjectProfile
        };
    }

    // ========================= START: DATABASE PERSISTENCE =========================
    const { unifiedSession } = await MarkingPersistenceService.persistSession(
        files,
        options,
        submissionId,
        startTime,
        sortedStandardizedPages, // RE-INDEXED
        updatedQuestionResults, // RE-INDEXED
        classificationResult,
        allClassificationResults,
        markingSchemesMap,
        reindexedDetectionResults,  // RE-INDEXED for Exam Tab building
        globalQuestionText,
        finalAnnotatedOutput,
        overallScore,
        totalPossibleScore,
        overallScoreText,
        isPdf,
        isMultiplePdfs || isMixedUpload, // ✅ Ensures PDF contexts are persisted in mixed uploads
        pdfContext,
        isMixedContent,
        stepTimings,
        totalLLMTokens,
        combinedQuestionResponses,  // Pass questionOnly responses for persistence
        usageTracker,  // Pass UsageTracker for accurate token/cost tracking
        usageTracker.getMathpixPages(),  // Pass actual Mathpix call count from tracker
        allPagesOcrData,  // Pass OCR data for pipeline cache persistence
        preUploadedOriginalFilesPromise,
        precomputedPerformanceSummaryPromise,
        ctx.freeTierPartialMarkingInfo,
        ctx.resolvedMarkingSource,
        ctx.userInstructionProfile,
        ctx.parsedUserUploadedScheme
    );

    // Construct unified finalOutput that works for both authenticated and unauthenticated users
    const finalOutput = {
        success: true, // Add success flag for frontend compatibility
        submissionId: submissionId,
        // Calculate message-specific processing stats (not session-level totals)
        processingStats: {
            apiUsed: getRealApiName(getRealModelName(actualModel)),
            modelUsed: getRealModelName(actualModel),
            selectedModel: actualModel,
            totalMarks: totalPossibleScore, // Use the grouped total marks calculation
            awardedMarks: allQuestionResults.reduce((sum, q) => sum + (q.score?.awardedMarks || 0), 0),
            questionCount: allQuestionResults.length,
            usageTokens: usageTracker.getTotalTokens(),
            mathpixCalls: usageTracker.getMathpixPages()
        },
        annotatedOutput: finalAnnotatedOutput,
        outputFormat: 'images',
        originalInputType: isPdf ? 'pdf' : 'images',
        // Always include unifiedSession for consistent frontend handling
        unifiedSession: unifiedSession,
        results: updatedQuestionResults,
        metadata: {
            totalQuestions: allQuestionResults.length,
            totalScore: overallScore, // Use calculated overall score
            maxScore: totalPossibleScore, // Use grouped total marks calculation to avoid double-counting
            processingTime: (Date.now() - startTime) / 1000
        },
        // Add sessionId for credit deduction (prefer questionOnly result for pure Question Mode)
        sessionId: questionOnlyResult?.sessionId || unifiedSession?.sessionId,
        // Add sessionStats for usageRecord lookup
        sessionStats: unifiedSession?.sessionStats || null,
        // Add PDF context for frontend display
        ...(pdfContext && {
            originalFileType: pdfContext.originalFileType,
            originalPdfLink: pdfContext.originalPdfLink,
            originalPdfDataUrl: pdfContext.originalPdfDataUrl,
            originalFileName: pdfContext.originalFileName,
            // Include pdfContexts for multiple PDFs
            ...(pdfContext.pdfContexts && {
                pdfContexts: pdfContext.pdfContexts
            })
        })
    };

    // --- Send FINAL Complete Event ---
    if (process.env.CHAOS_MODE === 'true') {
        console.log('🌪️ [CHAOS MODE] Simulating 85s latency before complete payload...');
        await new Promise(resolve => setTimeout(resolve, 85000));
    }
    progressCallback({ type: 'complete', result: finalOutput }); // 'true' marks as final

    // --- Performance Summary ---
    const totalProcessingTime = Date.now() - startTime;

    logAnnotationSummary(allQuestionResults, markingTasks);
    logPerformanceSummary(stepTimings, totalProcessingTime, actualModel, 'unified');
    console.log(usageTracker.getSummary(actualModel));
    let leakedMarkSchemePageCount = 0;
    if (interceptedSchemeImages.length === 0 && deferredSchemePdfFiles.length === 0 && Array.isArray(allPagesOcrData)) {
        for (const pageOcr of allPagesOcrData) {
            const pIdx = pageOcr?.pageIndex ?? -1;
            const geo = pIdx >= 0 ? geometryResults[pIdx] : undefined;
            if (geo?.is_marking_scheme) continue;
            const pageText = String(pageOcr?.ocrData?.text || '');
            if (!pageText) continue;
            const det = detectMarkSchemePageFromText(pageText, {
                hasHandwriting: geo?.has_handwriting,
                isTwoPageSpread: geo?.is_two_page_spread,
                isCoverPage: geo?.is_cover_page
            });
            if (det.confidence === 'high') {
                leakedMarkSchemePageCount++;
            }
        }
    }
    const classificationFailedPages = (ctx.allClassificationResults || [])
        .filter((r: any) => r?.result?.classificationFailed === true)
        .map((r: any) => Number(r.pageIndex));
    const pipelineHealth = evaluatePipelineHealth({
        questionResults: allQuestionResults,
        totalPossibleScore,
        expectedPaperTotalMarks: authoritativePaperTotalMarks ?? undefined,
        leakedMarkSchemePageCount,
        classificationFailedPages,
        budgetAuditReport: ctx.budgetAuditReport,
        usageSnapshot: usageTracker.toJSON(actualModel)
    });
    console.log(pipelineHealth.summaryLine);

    console.log(`\n🏁 ========== UNIFIED PIPELINE END ==========`);
    console.log(`🏁 ==========================================\n`);
    // ========================== END: IMPLEMENT STAGE 5 ==========================

    return finalOutput;

}
