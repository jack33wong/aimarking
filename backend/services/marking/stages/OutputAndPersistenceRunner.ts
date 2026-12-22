import { MarkingOutputService } from '../MarkingOutputService.js';
import { MarkingPersistenceService } from '../MarkingPersistenceService.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { GradeBoundaryService } from '../GradeBoundaryService.js';
import { logPerformanceSummary, logAnnotationSummary, calculateOverallScore, extractOptionalGroupsFromClassification } from '../MarkingHelpers.js';
import UsageTracker from '../../../utils/UsageTracker.js';
import { QuestionModeHandlerService } from '../QuestionModeHandlerService.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { MULTI_IMAGE_STEPS, getRealModelName, getRealApiName, type PipelineExecutionContext } from './PipelineTypes.js';

export async function runOutputAndPersistenceStage(ctx: PipelineExecutionContext): Promise<any> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, questionOnlyResult, logStep,
        userId, isAuthenticated, inputMarkingScheme,
        isPdf, isMultiplePdfs, isMixedUpload, preFlightBucket,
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
            coverMeta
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

    // Derive authoritative printed paper total (from question paper cover or mark scheme)
    // so full-paper scoring on multi-option papers (e.g., choose Q8 OR Q9) does not double-count optional sections.
    const paperTotalVotesForScore = new Map<number, number>();
    (geometryResults || [])
        .filter(g => g && !g.is_marking_scheme && g.paper_total_marks_hint)
        .forEach(g => paperTotalVotesForScore.set(g!.paper_total_marks_hint!, (paperTotalVotesForScore.get(g!.paper_total_marks_hint!) || 0) + 1));
    const coverPaperTotalForScore = Array.from(paperTotalVotesForScore.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const schemePaperTotalForScore = Number((inputMarkingScheme as any)?.examDetails?.paperTotalMarks || 0) || null;
    const authoritativePaperTotalMarks = coverPaperTotalForScore || schemePaperTotalForScore;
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

            const hasUserUploadedScheme =
                interceptedSchemeImages.length > 0 || deferredSchemePdfFiles.length > 0;
            const uploadedSchemeFileName =
                deferredSchemePdfFiles[0]?.originalname ||
                (interceptedSchemeMeta[0] as any)?.originalFileName ||
                undefined;
            const markingSource = hasUserUploadedScheme
                ? {
                    type: 'user_uploaded' as const,
                    label: uploadedSchemeFileName || 'Uploaded Mark Scheme',
                    ...(uploadedSchemeFileName ? { fileName: uploadedSchemeFileName } : {})
                }
                : undefined;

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
                options.customText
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
        ctx.freeTierPartialMarkingInfo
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

    // Gather all blocks (OCR + Classification) for the transparency report
    const allOcrBlocks = allPagesOcrData.flatMap(page => {
        let ocrIdx = 0;
        const blocks: any[] = [];

        // 1. Mathpix/Vision Blocks
        if (page.ocrData?.mathBlocks) {
            page.ocrData.mathBlocks.forEach((b: any) => {
                // GLOBAL RESCUE ID: p{PageIndex}_ocr_{Index}
                const globalRescueId = `p${page.pageIndex}_ocr_${ocrIdx++}`;

                // Use globalBlockId if it exists (highly preferred), otherwise use our new global format.
                // We do NOT use the old "block_..." format anymore to avoid collision ambiguity.
                blocks.push({ ...b, id: b.globalBlockId || globalRescueId });
            });
        }
        if (page.ocrData?.blocks) {
            page.ocrData.blocks.forEach((b: any) => {
                const globalRescueId = `p${page.pageIndex}_ocr_${ocrIdx++}`;
                blocks.push({ ...b, id: b.globalBlockId || globalRescueId });
            });
        }

        // 2. Classification Blocks (CRITICAL: These are the citations AI usually makes)
        if (page.classificationResult?.questions) {

            // Reset or continue an index? Ideally continue if we want global uniqueness, but per-page reset with standard IDs is safer if AI resets.
            // However, AI cites "line_1", "line_13" globally?
            // Let's assume global sequential for the page context.
            let logLineIdx = 1;

            // Recursive helper to gather lines from any depth
            const gatherLines = (node: any, parentBaseQNum: string) => {
                // 1. Gather lines from current node
                if (node.studentWorkLines) {
                    node.studentWorkLines.forEach((l: any) => {
                        // AUTO-SYNTHESIZE ID if missing
                        const isSynthesized = !l.id && !l.lineId;

                        // GLOBAL ID: p{Page}_q{Question}_line_{Index}
                        // We now have parentBaseQNum passed down!
                        const pIdx = l.pageIndex ?? node.pageIndex ?? page.pageIndex;
                        const synthesizedId = `p${pIdx}_q${parentBaseQNum}_line_${logLineIdx++}`;

                        // If l.id exists, it MIGHT be the new global ID we just set in MarkingExecutor, 
                        // OR it might be a weak "line_1" from an old pass.
                        // We check if it matches the global pattern.
                        let validId = l.id || l.lineId;

                        // If ID is missing or "weak" (just line_X), synthesize a robust one
                        if (!validId || validId.startsWith('line_')) {
                            validId = synthesizedId;
                        }
                        blocks.push({ text: l.text, id: validId, metadata: { isSynthesized } });
                    });
                }
                // 2. Recurse into subQuestions
                if (node.subQuestions && Array.isArray(node.subQuestions)) {
                    node.subQuestions.forEach((child: any) => gatherLines(child, parentBaseQNum));
                }
            };

            // Start traversal for each top-level question
            page.classificationResult.questions.forEach((q: any) => {
                const baseQNum = q.questionNumber ? q.questionNumber.toString().replace(/\D/g, '') : '0';
                gatherLines(q, baseQNum);
            });
        } else {
            console.warn(`⚠️ [LOG-DEBUG] No classificationResult for page ${page.pageIndex} in allPagesOcrData`);
        }
        return blocks;
    });


    logAnnotationSummary(allQuestionResults, markingTasks);
    logPerformanceSummary(stepTimings, totalProcessingTime, actualModel, 'unified');
    console.log(usageTracker.getSummary(actualModel));

    console.log(`\n🏁 ========== UNIFIED PIPELINE END ==========`);
    console.log(`🏁 ==========================================\n`);
    // ========================== END: IMPLEMENT STAGE 5 ==========================

    return finalOutput;

}
