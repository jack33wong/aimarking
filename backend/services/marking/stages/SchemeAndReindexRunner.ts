import { MarkingInstructionService } from '../MarkingInstructionService.js';
import { verifyCandidatePaperAgainstExtractedQuestions, lookupCatalogedOfficialSchemeIfEligible } from '../PreFlightRules.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { resolveDuplicateMarkSchemeMapping } from '../DuplicateQuestionScopeService.js';
import type { StandardizedPage } from '../../../types/markingRouter.js';
import { MarkingSchemeOrchestrationService } from '../MarkingSchemeOrchestrationService.js';
import { hasValidMappedQuestions } from '../MarkingScopeUtils.js';
import { resolveSubjectProfile, computeSubjectGate, type SubjectProfile, type SubjectGate } from '../../../config/subjectProfiles.js';
import { extractQuestionsFromClassification } from '../MarkingHelpers.js';
import { verifySchemeAlignment } from '../SchemeAlignmentVerifier.js';
import { hasSeriesConflict } from '../questionDetectionService.js';
import { getBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import { resolvePaperIdentity, extractQualTierAndPaperNumberFromGeometry } from '../../../domain/curriculum/index.js';
import { extractCoverPaperMetadata, detectIsFrontCover, hasVerifiedFrontCoverEvidence, demoteSpuriousFrontCovers, resolveCoverPriorityPaperTotal, isSourceBookletOrInsertText } from './IntakePreFlightStage.js';
import { isContinuationHeaderOnly, extractBookletPageNumber, comparePageSortEntries, anchorUnresolvedMetaPagesByBooklet, computeIsScrambledPdf, resolvePageMinSortWeight, reconcileOrphanSubQuestionSplits, rehomeMisplacedSubQuestions } from './ClassificationMappingStage.js';
import { MULTI_IMAGE_STEPS, isDigitalPdfForAutoCatalog, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';
import { resolveArtifactForFile as resolveSharedArtifactForFile } from './DocumentIngestor.js';
import { backfillSchemeExamDetailsFromCover, resolveSchemeResolution, attachExaminerReportInsights, formatUploadedSchemeFileNames } from './SchemeResolver.js';
import { dispatchAutoCatalogJob } from '../catalog/AutoCatalogEngine.js';
import { emitEarlyExit } from './PipelineExitService.js';

export function reindexClassificationNodeIndices(node: any, originalToNewIndexMap: Map<number, number>): void {
    if (!node || typeof node !== 'object' || node._reindexed) return;
    node._reindexed = true;

    // Update Page Index if present
    if (node.pageIndex !== undefined) {
        node.pageIndex = originalToNewIndexMap.get(node.pageIndex) ?? node.pageIndex;
    }

    // Update Source Image Index (Legacy)
    if (node.sourceImageIndex !== undefined) {
        node.sourceImageIndex = originalToNewIndexMap.get(node.sourceImageIndex) ?? node.sourceImageIndex;
    }

    // Update Array of Indices
    if (node.sourceImageIndices && Array.isArray(node.sourceImageIndices)) {
        node.sourceImageIndices = node.sourceImageIndices
            .map((idx: number) => originalToNewIndexMap.get(idx) ?? idx)
            .sort((a: number, b: number) => a - b);
    }

    // Update per-page drawing locations
    if (Array.isArray(node.studentDrawingPages)) {
        node.studentDrawingPages = node.studentDrawingPages
            .map((d: any) => {
                if (!d || typeof d !== 'object') return null;
                const newPageIdx = typeof d.pageIndex === 'number'
                    ? (originalToNewIndexMap.get(d.pageIndex) ?? d.pageIndex)
                    : d.pageIndex;
                return {
                    ...d,
                    pageIndex: newPageIdx,
                    ...(d.position && typeof d.position === 'object' && typeof d.position.pageIndex === 'number'
                        ? { position: { ...d.position, pageIndex: originalToNewIndexMap.get(d.position.pageIndex) ?? newPageIdx } }
                        : {})
                };
            })
            .filter(Boolean)
            .sort((a: any, b: any) => (a.pageIndex ?? 0) - (b.pageIndex ?? 0));
    }

    // CRITICAL: Update Student Work Lines
    const directWorkLinePages: number[] = [];
    if (node.studentWorkLines && Array.isArray(node.studentWorkLines)) {
        node.studentWorkLines.forEach((line: any) => {
            if (!line || typeof line !== 'object' || line._reindexed) return;
            line._reindexed = true;

            if (line.pageIndex !== undefined) {
                const newPageIdx = originalToNewIndexMap.get(line.pageIndex) ?? line.pageIndex;
                line.pageIndex = newPageIdx;
                if (typeof newPageIdx === 'number') {
                    directWorkLinePages.push(newPageIdx);
                }
                if (line.position && typeof line.position === 'object') {
                    line.position.pageIndex = newPageIdx;
                }

                // 2. REWRITE THE ID STRING
                // We must change "p3_q1_line_1" to "p5_q1_line_1"
                // Otherwise, the detector parses "p3" and discards it.
                if (line.id && typeof line.id === 'string') {
                    const oldId = line.id;
                    line.id = line.id.replace(/^p\d+_/, `p${newPageIdx}_`);

                    if (line.id !== oldId && Math.random() < 0.05) {
                        console.log(`   🔧 [ID-REWRITE] ${oldId} -> ${line.id}`);
                    }
                }
                if (line.globalBlockId) {
                    line.globalBlockId = line.globalBlockId.replace(/^p\d+_/, `p${newPageIdx}_`);
                }
            }
        });
    }

    // If this node has direct studentWorkLines, anchor sourceImageIndex to its earliest logical work page
    // (fixes shuffled multi-page essays where sourceImageIndex was stuck on the first uploaded page).
    if (directWorkLinePages.length > 0) {
        node.sourceImageIndex = Math.min(...directWorkLinePages);
    }

    // Recurse into SubQuestions
    if (node.subQuestions && Array.isArray(node.subQuestions)) {
        node.subQuestions.forEach((sq: any) => reindexClassificationNodeIndices(sq, originalToNewIndexMap));
    }
}

export function buildResolvedMarkingSource(params: {
    hasPhysicalUserUploadedScheme: boolean;
    inputMarkingSchemeCameFromDb: boolean;
    hasNonGenericFromUploadedMs: boolean;
    uploadedSchemeFileName?: string;
    uncoveredSchemeQuestions?: string[];
    markingSchemesMap?: Map<string, any> | null;
}): PipelineExecutionContext['resolvedMarkingSource'] {
    const {
        hasPhysicalUserUploadedScheme,
        inputMarkingSchemeCameFromDb,
        hasNonGenericFromUploadedMs,
        uploadedSchemeFileName,
        uncoveredSchemeQuestions = [],
        markingSchemesMap,
    } = params;

    if (hasPhysicalUserUploadedScheme && !inputMarkingSchemeCameFromDb && hasNonGenericFromUploadedMs) {
        return {
            type: 'user_uploaded',
            label: uploadedSchemeFileName || 'Your Mark Scheme',
            ...(uploadedSchemeFileName ? { fileName: uploadedSchemeFileName } : {}),
            ...(uncoveredSchemeQuestions.length > 0 ? { uncoveredQuestions: uncoveredSchemeQuestions } : {}),
        };
    }

    if (!markingSchemesMap || markingSchemesMap.size === 0) {
        return undefined;
    }

    let hasNonGeneric = false;
    for (const entry of markingSchemesMap.values()) {
        if (entry && typeof entry === 'object' && !entry.isGeneric) {
            hasNonGeneric = true;
            break;
        }
    }

    if (hasNonGeneric && (!hasPhysicalUserUploadedScheme || inputMarkingSchemeCameFromDb)) {
        return {
            type: 'official',
            label: 'Official Marking Scheme',
        };
    }

    return {
        type: 'general',
        label: 'General Marking Scheme',
    };
}

export function shouldClearCoverMetaAfterSchemeMismatch(params: {
    schemeRejectedByAlignmentGuard: boolean;
    geometryResults?: any[];
}): boolean {
    if (!params.schemeRejectedByAlignmentGuard) return false;
    const hasPhysicalCoverPage =
        Array.isArray(params.geometryResults) &&
        params.geometryResults.some((g: any) => g?.is_cover_page === true);
    return !hasPhysicalCoverPage;
}

export function refineSubjectContextFromUploadedScheme(params: {
    parsedCustomScheme: any;
    geometryResults: any[];
    geoSubjectVote?: string;
    geoPaperCodeHint?: string;
    customText?: string;
    uploadedFileNames: string[];
    subjectProfile: SubjectProfile;
    subjectGate: SubjectGate;
    coverMeta?: any;
}): {
    subjectProfile: SubjectProfile;
    subjectGate: SubjectGate;
    coverMeta: any;
    changed: boolean;
} {
    const parsedSchemeSubject = String(params.parsedCustomScheme?.examDetails?.subject || '').trim();
    const parsedSchemePaperCode = String(params.parsedCustomScheme?.examDetails?.paperCode || '').trim();
    const isMeaningfulSubject = Boolean(
        parsedSchemeSubject && !/^(n\/a|unknown|none|general|general subject|uploaded|custom)$/i.test(parsedSchemeSubject)
    );

    let nextProfile = params.subjectProfile;
    let nextGate = params.subjectGate;
    let nextCoverMeta = params.coverMeta;
    let changed = false;

    if (isMeaningfulSubject || parsedSchemePaperCode) {
        const schemeResolvedProfile = resolveSubjectProfile({
            detectedSubject: params.geoSubjectVote,
            subject: isMeaningfulSubject ? parsedSchemeSubject : undefined,
            paperCode: params.geoPaperCodeHint || parsedSchemePaperCode,
            customText: params.customText,
            fileNames: params.uploadedFileNames,
        });
        if (
            schemeResolvedProfile.key !== nextProfile.key ||
            schemeResolvedProfile.displayName !== nextProfile.displayName
        ) {
            nextProfile = schemeResolvedProfile;
            changed = true;
        }
    }

    const hasPhysicalCoverPage =
        Array.isArray(params.geometryResults) &&
        params.geometryResults.some((g: any) => g?.is_cover_page === true);
    if (isMeaningfulSubject && (!hasPhysicalCoverPage || !nextCoverMeta?.subject || nextCoverMeta.subject !== parsedSchemeSubject)) {
        if (!hasPhysicalCoverPage || !nextCoverMeta?.subject) {
            nextCoverMeta = { ...(nextCoverMeta || {}), subject: parsedSchemeSubject };
            changed = true;
        }
    }

    if (isMeaningfulSubject || parsedSchemePaperCode) {
        nextGate = computeSubjectGate({
            geometryResults: params.geometryResults,
            resolvedProfileKey: nextProfile.key,
            paperCodeHint: params.geoPaperCodeHint || parsedSchemePaperCode,
            subjectNameHint: nextProfile.displayName,
            hasUploadedMarkingScheme: true,
        });
        if (nextGate.confident !== params.subjectGate.confident || nextGate.key !== params.subjectGate.key) {
            changed = true;
        }
    }

    return {
        subjectProfile: nextProfile,
        subjectGate: nextGate,
        coverMeta: nextCoverMeta,
        changed,
    };
}

export async function runSchemeAndReindexStage(ctx: PipelineExecutionContext): Promise<StageRunnerOutcome> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, logStep,
        userId, subject, level, examBoard, paper, year,
        inputMarkingScheme, userConfirmedPaper, preInspectDbCandidate, inputMarkingSchemeCameFromDb,
        isPdf, isMultiplePdfs, standardizedPages, geometryResults, interceptedSchemeImages,
        allPagesOcrData, pageDimensionsMap, deferredSchemePdfFiles, deferredExaminerReportPdfFiles,
        geoSubjectVote, geoPaperCodeHint, uploadedFileNames, subjectProfile, markingScope,
        allClassificationResults, subjectGate, allQuestions, classificationResult, globalQuestionText,
        validatedCustomHint, effectiveExamPaperHint, coverMeta, individualQuestions,
        hasGeometryUnofficialFlag, preResolvedOrchestrationResult, schemeParserPromise, examinerReportParserPromise
    } = ctx;
    // ========================= START: ADD QUESTION DETECTION STAGE =========================
    progressCallback(createProgressData(4, 'Detecting questions and fetching schemes...', MULTI_IMAGE_STEPS));

    // Collect full OCR text for reliable metadata extraction (e.g. Total Marks)
    const extractedOcrText = allPagesOcrData.map((p: any) => p.ocrData.text).join('\n\n');

    // ⏳ Resolve the concurrently-running custom scheme parser (if not already satisfied by fast DB pre-check)
    const parsedCustomScheme = await schemeParserPromise;
    if (!inputMarkingScheme && (preResolvedOrchestrationResult as any)?.catalogedSchemeForBackfill) {
        inputMarkingScheme = (preResolvedOrchestrationResult as any).catalogedSchemeForBackfill;
        inputMarkingSchemeCameFromDb = true;
    }

    // Call question detection for each individual question (started after custom scheme parsing completes so timings don't overlap)
    const logQuestionDetectionComplete = logStep('Question Detection', 'question-detection');
    if (parsedCustomScheme) {
        backfillSchemeExamDetailsFromCover(parsedCustomScheme, coverMeta);
        inputMarkingScheme = parsedCustomScheme;
        const refined = refineSubjectContextFromUploadedScheme({
            parsedCustomScheme,
            geometryResults,
            geoSubjectVote,
            geoPaperCodeHint,
            customText: options.customText,
            uploadedFileNames,
            subjectProfile,
            subjectGate,
            coverMeta,
        });
        if (refined.changed) {
            console.log(
                `🧭 [SUBJECT-ROUTER] Refined from Uploaded Scheme (subject="${(parsedCustomScheme as any)?.examDetails?.subject || 'N/A'}") -> Profile="${refined.subjectProfile.key}" | Display="${refined.subjectProfile.displayName}"`
            );
        }
        subjectProfile = refined.subjectProfile;
        subjectGate = refined.subjectGate;
        coverMeta = refined.coverMeta;
    }

    // Reconcile any cached/upstream orphan sub-question split AND re-home misplaced sub-questions
    // (e.g. Q6[6c,6d,6e] -> Q7[7c,7d,7e] when Q6 is a 1-mark MCQ and Q7 has empty 7c/7d/7e).
    if (Array.isArray(allQuestions) && allQuestions.length > 0) {
        let didMutateQuestions = false;
        const hasUploadedQs = Boolean(
            inputMarkingScheme &&
            !inputMarkingSchemeCameFromDb &&
            typeof inputMarkingScheme === 'object' &&
            (inputMarkingScheme as any)?.questions
        );
        if (hasUploadedQs) {
            const postSchemeReconcile = reconcileOrphanSubQuestionSplits(allQuestions, {
                uploadedSchemeQuestions: (inputMarkingScheme as any).questions,
            });
            if (postSchemeReconcile.mergedCount > 0 || postSchemeReconcile.reboundCount > 0) {
                console.log(
                    `🔗 [POST-SCHEME-RECONCILE] Merged ${postSchemeReconcile.mergedCount} split orphan sub-question(s), rebound ${postSchemeReconcile.reboundCount} against uploaded marking scheme.`
                );
                didMutateQuestions = true;
            }
        }
        const rehomeRes = rehomeMisplacedSubQuestions({
            questions: allQuestions,
            markingScheme: hasUploadedQs ? inputMarkingScheme : undefined,
        });
        if (rehomeRes.rehomedCount > 0) {
            console.log(
                `🔀 [SUBQ-REHOME] Re-homed ${rehomeRes.rehomedCount} misplaced sub-question(s): ${rehomeRes.moves.map(m => `${m.from}->${m.to}(p${m.pages.join(',')})`).join(', ')}`
            );
            didMutateQuestions = true;
        }
        if (didMutateQuestions) {
            classificationResult.questions = allQuestions;
            individualQuestions = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);
        }
    }

    // Snapshot BEFORE orchestration: orchestrateMarkingSchemeLookup mutates q.text in place ("smart swap"),
    // and auto-catalog save runs asynchronously AFTER alignment verification below.
    let schemeForPersistence = parsedCustomScheme || (
        inputMarkingScheme &&
        typeof inputMarkingScheme === 'object' &&
        (inputMarkingScheme as any)?.examDetails?.paperCode &&
        individualQuestions.length >= 3
            ? inputMarkingScheme
            : null
    );
    let msAlreadyInDb = Boolean(inputMarkingSchemeCameFromDb && schemeForPersistence);
    const questionsSnapshot = schemeForPersistence
        ? individualQuestions.map(q => ({
              questionNumber: q.questionNumber,
              text: q.text,
              parentText: q.parentText
          }))
        : [];

    // 🛡️ [PRE-INSPECT V2 — 1ms POST-OCR VERIFICATION GATE]:
    // Before skipping global DB search or locking a DB-sourced candidate scheme/hint, verify 1–3 extracted
    // questions (start, middle, end) against that single candidate paper in `fullExamPapers` (~1ms).
    // Prevents any Pre-Inspect false positive (or misclicked user selection) from grading with the wrong scheme!
    const hasPhysicalUserUploadedScheme = Boolean(
        deferredSchemePdfFiles.length > 0 ||
        interceptedSchemeImages.length > 0 ||
        options.markingScheme
    );

    // 🔒 [USER-MS-FAIL-CLOSED]: If the user physically uploaded a mark scheme file and parsing failed
    // completely (no extracted questions), pause with 0 credits and let them re-upload or explicitly
    // confirm General Marking Scheme — NEVER silently fall back to DB search or Generic Marking Scheme.
    const uploadedSchemeHasQuestions = Boolean(
        inputMarkingScheme &&
        typeof inputMarkingScheme === 'object' &&
        (inputMarkingScheme as any).questions &&
        Object.keys((inputMarkingScheme as any).questions).length > 0
    );
    if (
        hasPhysicalUserUploadedScheme &&
        !inputMarkingSchemeCameFromDb &&
        !uploadedSchemeHasQuestions &&
        !options.allowGenericSubjectMarking
    ) {
        const failedSchemeName = formatUploadedSchemeFileNames([
            ...deferredSchemePdfFiles.map((f) => f?.originalname),
            ...(ctx.interceptedSchemeMeta || []).map((m: any) => m?.originalFileName),
        ]) || 'uploaded mark scheme';
        console.warn(
            `⏸️ [USER-MS-PARSE-FAILED] Failed to extract questions from "${failedSchemeName}". Pausing with 0 credits so user can re-upload or confirm General Marking Scheme.`
        );
        return await emitEarlyExit({
            ctx,
            mode: 'Question',
            userContent: options.customText || 'Uploaded document with marking scheme',
            globalQuestionText: options.customText || failedSchemeName,
            aiContent: `⚠️ **Could Not Read Your Marking Scheme:** We could not extract questions from **${failedSchemeName}**.\n\nNo credits were used. Please re-upload a clearer copy of your marking scheme, or click **Mark with AI (General Marking Scheme)** to continue without it.`,
            warning: 'CONTENT_REJECTED',
            aiMessageFields: {
                isPreCheckPause: true,
                canReplaceMarkScheme: true,
                requiresMarkingScheme: true,
                uploadedSchemeFileName: failedSchemeName,
            },
            extraOutputFields: {
                isPreCheckPause: true,
                canReplaceMarkScheme: true,
                requiresMarkingScheme: true,
            }
        });
    }
    const rejectedCandidatePaperIds: string[] = [];
    if (!preResolvedOrchestrationResult && !hasPhysicalUserUploadedScheme && preInspectDbCandidate && individualQuestions.length > 0) {
        const hasPrintedQs = geometryResults.some(
            (g) => g && !g.is_marking_scheme && !g.is_cover_page && g.has_printed_questions !== false
        );
        const verifyRes = await verifyCandidatePaperAgainstExtractedQuestions({
            candidatePaper: preInspectDbCandidate.paper,
            individualQuestions,
            hasPrintedQuestions: hasPrintedQs,
            isUserConfirmed: preInspectDbCandidate.source === 'user_confirmed',
        });
        const candLabel = preInspectDbCandidate.paper.displayLabel ||
            [preInspectDbCandidate.paper.board, preInspectDbCandidate.paper.paperCode, preInspectDbCandidate.paper.examSeries].filter(Boolean).join(' ');

        if (verifyRes.verified) {
            if (preInspectDbCandidate.source === 'user_confirmed' && preInspectDbCandidate.scheme && !inputMarkingScheme) {
                inputMarkingScheme = preInspectDbCandidate.scheme;
                inputMarkingSchemeCameFromDb = true;
                console.log(
                    `⚡ [USER-CONFIRMED SCHEME] Verified "${candLabel}" (${verifyRes.matchedCount}/${verifyRes.probedCount}, ${verifyRes.reason}) — skipping global DB search!`
                );
            } else if (verifyRes.probedCount > 0) {
                console.log(
                    `✅ [PRE-INSPECT VERIFY] Confirmed "${candLabel}" (${verifyRes.matchedCount}/${verifyRes.probedCount} extracted questions matched)`
                );
            }
        } else {
            console.warn(
                `⚠️ [PRE-INSPECT MISMATCH] Candidate paper "${candLabel}" matched 0/${verifyRes.probedCount} extracted questions — rejecting false positive and falling back to full DB detection!`
            );
            const rejectedPaper = preInspectDbCandidate.paper as any;
            if (rejectedPaper?.id) {
                rejectedCandidatePaperIds.push(String(rejectedPaper.id));
            }
            const rejectedComposite = `${rejectedPaper?.board || ''}|${rejectedPaper?.paperCode || ''}|${rejectedPaper?.examSeries || ''}`.trim();
            if (rejectedComposite && rejectedComposite !== '||') {
                rejectedCandidatePaperIds.push(rejectedComposite);
            }
            if (inputMarkingSchemeCameFromDb) {
                inputMarkingScheme = undefined;
                inputMarkingSchemeCameFromDb = false;
            }
            // Fall back to explicit typed hint if present, otherwise full unrestricted global detection
            effectiveExamPaperHint = validatedCustomHint || undefined;
        }
    }

    // Phase 2: Resolve scoped duplicate / topic-pack student questions to their exact BYOMS Mark Scheme blocks
    // (3-tier resolver: 1. Pack/Source Paper ID -> 2. Sub-part + Marks + Keyword Fingerprint -> 3. Flash tie-breaker)
    if (inputMarkingScheme && !inputMarkingSchemeCameFromDb && (inputMarkingScheme as any)?.questions) {
        const msResolution = await resolveDuplicateMarkSchemeMapping(
            individualQuestions,
            inputMarkingScheme,
            { tracker: usageTracker, model: 'fast' }
        );
        if (msResolution.didResolve) {
            inputMarkingScheme = msResolution.resolvedMarkingScheme;
        }
    }

    // ⚡ [ANSWER-ONLY FAST-PATH]: When every non-cover/non-scheme content page has handwritten work
    // and NO printed questions (and no attached MS / user-confirmed paper / paper code hint),
    // skip global DB question detection to avoid wasted queries and false-positive equation matches.
    const contentGeoResults = geometryResults.filter(
        (g) => g && !g.is_marking_scheme && !g.is_cover_page && !g.is_reference_insert
    );
    const isAnswerOnlyWithoutPrintedQuestions =
        contentGeoResults.length > 0 &&
        contentGeoResults.some((g) => g.has_handwriting === true) &&
        contentGeoResults.every((g) => g.has_printed_questions === false);
    const shouldSkipDbDetectionForAnswerOnly =
        isAnswerOnlyWithoutPrintedQuestions &&
        !inputMarkingScheme &&
        !effectiveExamPaperHint &&
        !userConfirmedPaper;

    // Orchestrate marking scheme lookup (reuse pre-resolved DB match if available, otherwise run lookup)
    const orchestrationOpts = (shouldSkipDbDetectionForAnswerOnly || rejectedCandidatePaperIds.length > 0 || ctx.digitalPaperStructure)
        ? {
            ...(shouldSkipDbDetectionForAnswerOnly
                ? { skipDbDetectionReason: 'Answer-only submission (no printed questions detected)' }
                : {}),
            ...(rejectedCandidatePaperIds.length > 0
                ? { excludedPaperIds: rejectedCandidatePaperIds }
                : {}),
            ...(ctx.digitalPaperStructure
                ? { digitalPaperStructure: ctx.digitalPaperStructure }
                : {})
        }
        : undefined;
    let orchestrationResult = preResolvedOrchestrationResult || await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        individualQuestions,
        classificationResult,
        effectiveExamPaperHint,
        inputMarkingScheme,
        subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
        subjectProfile,
        subjectGate,
        coverMeta,
        orchestrationOpts
    );

    // ♻️ [HALF-CATALOGED-SCHEME-RESCUE]: If fullExamPapers/ returned 0 official matches across ANY subject
    // (including Maths/English where SubjectGateAndSplittingRunner previously skipped markingSchemes/ lookup),
    // try hydrating from a cataloged official scheme in markingSchemes/ and re-run orchestration.
    // The SCHEME-VERIFY-GUARD immediately below will audit alignment before trusting it.
    const hasOfficialMatchAfterOrchestration = Array.from(orchestrationResult.markingSchemesMap?.values() || []).some(
        (s: any) => s && !s.isGeneric
    );
    if (
        !hasOfficialMatchAfterOrchestration &&
        !preResolvedOrchestrationResult &&
        !hasPhysicalUserUploadedScheme &&
        !inputMarkingScheme &&
        !shouldSkipDbDetectionForAnswerOnly &&
        individualQuestions.length > 0
    ) {
        let rescuedScheme: any | null = null;
        if (
            preInspectDbCandidate?.scheme &&
            !rejectedCandidatePaperIds.includes(String((preInspectDbCandidate.paper as any)?.id || ''))
        ) {
            rescuedScheme = preInspectDbCandidate.scheme;
        } else {
            const rescueLookup = await lookupCatalogedOfficialSchemeIfEligible({
                geometryResults,
                unsupportedPages: [],
                distinctUnsupportedSubjects: [],
                customText: options.customText,
                fileNames: uploadedFileNames,
                allowAllSubjects: true,
            });
            if (rescueLookup.catalogedScheme && !rescueLookup.skippedUnofficial) {
                rescuedScheme = rescueLookup.catalogedScheme;
            }
        }

        if (rescuedScheme) {
            console.log(
                `♻️ [HALF-CATALOGED-SCHEME-RESCUE] Hydrated official marking scheme from markingSchemes/ ("${rescuedScheme?.examDetails?.paperCode || 'unknown'}") after 0 fullExamPapers/ matches. Running orchestration + alignment verification.`
            );
            inputMarkingScheme = rescuedScheme;
            inputMarkingSchemeCameFromDb = true;
            if (rescuedScheme && typeof rescuedScheme === 'object' && (rescuedScheme as any)?.examDetails?.paperCode) {
                schemeForPersistence = rescuedScheme;
                msAlreadyInDb = true;
            }
            orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
                individualQuestions,
                classificationResult,
                effectiveExamPaperHint,
                inputMarkingScheme,
                subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
                subjectProfile,
                subjectGate,
                coverMeta,
                orchestrationOpts
            );
        }
    }

    // 🛡️ [SCHEME-VERIFY-GUARD]: Final LLM Question-to-Scheme Alignment Verifier.
    // Audits up to 4 representative questions against the resolved official marking scheme via
    // gemini-3.5-flash-lite (~$0.0005-$0.001). Prevents ANY wrong official mark scheme from poisoning grading
    // or corrupting the auto-catalog.
    let schemeRejectedByAlignmentGuard = false;
    const hasNonGenericResolvedScheme = Array.from(orchestrationResult.markingSchemesMap?.values() || []).some(
        (s: any) => s && !s.isGeneric
    );
    const hasParsedUploadedSchemeQuestions = Boolean(
        inputMarkingScheme &&
        typeof inputMarkingScheme === 'object' &&
        (inputMarkingScheme as any).questions &&
        Object.keys((inputMarkingScheme as any).questions).length > 0
    );
    if (hasPhysicalUserUploadedScheme && !inputMarkingSchemeCameFromDb && (hasNonGenericResolvedScheme || hasParsedUploadedSchemeQuestions)) {
        // 🔒 [USER-MS-LOCK]: NEVER silently strip a physically user-uploaded marking scheme!
        // Only pause (0 credits) if 0 student questions overlap with the uploaded scheme keys
        // AND the user has not explicitly clicked "Use my uploaded mark scheme anyway".
        const uploadedKeys = Object.keys((inputMarkingScheme as any)?.questions || {});
        const studentBaseQs = Array.from(
            new Set(
                (individualQuestions || [])
                    .map(q => getBaseQuestionNumber(String(q?.questionNumber || '')) || String(q?.questionNumber || '').trim())
                    .filter(Boolean)
            )
        );
        const soleUploadedKey = uploadedKeys.length === 1 ? String(uploadedKeys[0] || '').trim() : '';
        const isHolisticUploaded =
            (Boolean((inputMarkingScheme as any)?.isHolisticRubric) &&
                uploadedKeys.length === 1 &&
                !/^\d+/.test(soleUploadedKey)) ||
            studentBaseQs.length <= 1;
        const matchedAnyKey =
            isHolisticUploaded ||
            studentBaseQs.some(bq =>
                uploadedKeys.some(uk => (getBaseQuestionNumber(uk) || uk.replace(/\D/g, '')) === bq)
            );
        if (!matchedAnyKey && studentBaseQs.length > 0 && !options.forceUseUploadedScheme) {
            console.warn(
                `⏸️ [USER-MS-CHECK] 0/${studentBaseQs.length} student questions matched uploaded mark scheme keys [${uploadedKeys.slice(0, 6).join(', ')}]. Pausing with 0 credits so user can confirm or replace.`
            );
            const schemeName = formatUploadedSchemeFileNames([
                ...deferredSchemePdfFiles.map((f) => f?.originalname),
                ...(ctx.interceptedSchemeMeta || []).map((m: any) => m?.originalFileName),
            ]) || 'uploaded mark scheme';
            return await emitEarlyExit({
                ctx,
                mode: 'Question',
                userContent: options.customText || 'Uploaded document with marking scheme',
                globalQuestionText: options.customText || schemeName,
                aiContent: `⚠️ **Please Confirm Your Mark Scheme:** Your uploaded mark scheme (**${schemeName}**) did not seem to share matching question numbers with the student paper (${studentBaseQs.map(q => `Q${q}`).slice(0, 8).join(', ')}).\n\nNo credits were used. Would you like me to grade using your uploaded mark scheme anyway, or replace it with a different file?`,
                warning: 'CONTENT_REJECTED',
                aiMessageFields: {
                    canConfirmUploadedScheme: true,
                    canReplaceMarkScheme: true,
                    uploadedSchemeFileName: schemeName,
                    isPreCheckPause: true
                },
                extraOutputFields: {
                    canConfirmUploadedScheme: true,
                    canReplaceMarkScheme: true
                }
            });
        }
        console.log(`🔒 [USER-MS-LOCK] Keeping user-uploaded mark scheme active (${uploadedKeys.length} key(s), force=${Boolean(options.forceUseUploadedScheme)}).`);
    } else if (hasNonGenericResolvedScheme && !(orchestrationResult as any).alignmentVerified) {
        const isSchemeOnlyLookup = Boolean(inputMarkingSchemeCameFromDb && !(preInspectDbCandidate?.paper as any)?.id);
        const verifyRes = await verifySchemeAlignment({
            individualQuestions,
            markingSchemesMap: orchestrationResult.markingSchemesMap,
            tracker: usageTracker,
            failClosedOnError: isSchemeOnlyLookup,
            requirePositiveConfirmation: isSchemeOnlyLookup
        });

        if (!verifyRes.paperAligned) {
            console.warn(
                `🛡️ [SCHEME-VERIFY-GUARD] Paper-level scheme mismatch detected (${verifyRes.summary}) — stripping official scheme and falling back to General Marking Scheme Mode!`
            );
            schemeRejectedByAlignmentGuard = true;
            inputMarkingScheme = undefined;
            inputMarkingSchemeCameFromDb = false;
            if (shouldClearCoverMetaAfterSchemeMismatch({ schemeRejectedByAlignmentGuard, geometryResults })) {
                coverMeta = undefined;
            }
            orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
                individualQuestions,
                classificationResult,
                null,
                undefined,
                subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
                subjectProfile,
                subjectGate,
                coverMeta,
                {
                    skipDbDetectionReason: 'Scheme alignment verifier detected mismatch — falling back to General Marking Scheme Mode'
                }
            );
        } else if (verifyRes.mismatchedQuestionNumbers.length > 0) {
            const mismatchedBaseSet = new Set(
                verifyRes.mismatchedQuestionNumbers.map(q => getBaseQuestionNumber(q) || String(q || '').trim())
            );
            console.warn(
                `🛡️ [SCHEME-VERIFY-GUARD] Isolated question mismatch on [${verifyRes.mismatchedQuestionNumbers.join(', ')}] — downgrading those question(s) to General Marking Scheme Mode.`
            );
            const mismatchedQuestions = individualQuestions.filter(q =>
                mismatchedBaseSet.has(getBaseQuestionNumber(String(q.questionNumber || '')) || String(q.questionNumber || '').trim())
            );
            if (mismatchedQuestions.length > 0) {
                const genericRes = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
                    mismatchedQuestions,
                    classificationResult,
                    null,
                    undefined,
                    subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
                    subjectProfile,
                    subjectGate,
                    coverMeta,
                    {
                        skipDbDetectionReason: 'Scheme alignment verifier flagged isolated question mismatch'
                    }
                );
                for (const key of Array.from(orchestrationResult.markingSchemesMap.keys())) {
                    const keyStr = String(key || '');
                    const entry = orchestrationResult.markingSchemesMap.get(key);
                    const entryBase = getBaseQuestionNumber(String(entry?.questionNumber || keyStr.split('_')[0] || '')) || keyStr.split('_')[0];
                    if (mismatchedBaseSet.has(entryBase)) {
                        orchestrationResult.markingSchemesMap.delete(key);
                    }
                }
                for (const [k, v] of genericRes.markingSchemesMap.entries()) {
                    orchestrationResult.markingSchemesMap.set(k, v);
                }
                const genericByQ = new Map<string, any>();
                for (const gdr of genericRes.detectionResults || []) {
                    const qKey = String(gdr?.question?.questionNumber || '').trim();
                    if (qKey) {
                        genericByQ.set(qKey, {
                            ...gdr,
                            detectionResult: {
                                ...gdr.detectionResult,
                                found: false,
                                isModifiedQuestion: true
                            }
                        });
                    }
                }
                orchestrationResult.detectionResults = (orchestrationResult.detectionResults || []).map((dr: any) => {
                    const qKey = String(dr?.question?.questionNumber || '').trim();
                    const base = getBaseQuestionNumber(qKey) || qKey;
                    if (mismatchedBaseSet.has(base) && genericByQ.has(qKey)) {
                        return genericByQ.get(qKey);
                    }
                    return dr;
                });
                const finalDetected = orchestrationResult.detectionResults.filter((r: any) => r?.detectionResult?.found).length;
                orchestrationResult.detectionStats.detected = finalDetected;
                orchestrationResult.detectionStats.notDetected = orchestrationResult.detectionStats.totalQuestions - finalDetected;
                orchestrationResult.detectionStats.withMarkingScheme = orchestrationResult.detectionResults.filter(
                    (r: any) => r?.detectionResult?.found && Boolean(r?.detectionResult?.match?.markingScheme)
                ).length;
                orchestrationResult.detectionStats.withoutMarkingScheme =
                    finalDetected - orchestrationResult.detectionStats.withMarkingScheme;
                orchestrationResult.detectionStats.questionDetails = orchestrationResult.detectionResults.map((r: any) => ({
                    questionNumber: r?.question?.questionNumber,
                    detected: Boolean(r?.detectionResult?.found),
                    similarity: r?.detectionResult?.match?.confidence || 0,
                    matchedPaperTitle: r?.detectionResult?.match?.paperTitle,
                    hasMarkingScheme: Boolean(r?.detectionResult?.match?.markingScheme)
                }));
            }
        }
    }

    // Decoupled auto-catalog (dispatched ONLY after orchestration & alignment verification pass):
    // - Complete official mark schemes are persisted to `markingSchemes` even on lined-paper/notebook uploads.
    // - Never persists when the alignment guard rejected the scheme or cover series conflicts with scheme series.
    const schemeSeriesConflictsWithCover = Boolean(
        schemeForPersistence &&
        coverMeta?.examSeries &&
        (schemeForPersistence as any)?.examDetails?.exam_series &&
        hasSeriesConflict(
            coverMeta.examSeries,
            (schemeForPersistence as any).examDetails.exam_series,
            coverMeta.examBoard || (schemeForPersistence as any).examDetails.board
        )
    );
    const isScopedPartialScheme = Boolean((schemeForPersistence as any)?._isScopedPartialParse);
    const resolveArtifactForFile = (targetFile?: Express.Multer.File) =>
        resolveSharedArtifactForFile(targetFile, ctx);
    const primaryMsArtifact = deferredSchemePdfFiles.map((f) => resolveArtifactForFile(f)).find(Boolean);
    const canReparseFullDigitalMs = Boolean(
        isScopedPartialScheme &&
        primaryMsArtifact?.isDigitalTextRich &&
        primaryMsArtifact.pageTexts.length > 0
    );
    if (
        schemeForPersistence &&
        (!isScopedPartialScheme || canReparseFullDigitalMs) &&
        !schemeRejectedByAlignmentGuard &&
        !schemeSeriesConflictsWithCover
    ) {
        const paperStatedTotal =
            resolveCoverPriorityPaperTotal([
                ...(ctx.ejectedReferencePaperMeta?.ejectedGeometryResults || []),
                ...(geometryResults || []),
            ]) ||
            ctx.ejectedReferencePaperMeta?.coverTotalMarks ||
            null;

        const uploadEvidenceText = [
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.paper_code_hint || ''),
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.evidence_text_snippet || ''),
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.unofficial_reason || ''),
            options.customText || ''
        ].filter(Boolean).join(' ');

        const blankMappedPages = (allClassificationResults || [])
            .filter(r => (r.result as any)?._isBlankMappedPage || (r.result as any)?._isBlankQuestionPage || (r.result as any)?._excludedByScope)
            .map(r => {
                const qNums = [
                    ...(Array.isArray(r.result?.mapperHints) ? r.result.mapperHints : []),
                    ...(Array.isArray(r.result?.questions)
                        ? r.result.questions.map((q: any) => String(q.questionNumber || ''))
                        : [])
                ].filter(Boolean);
                const img = standardizedPages[r.pageIndex]?.imageData || '';
                return {
                    pageIndex: r.pageIndex,
                    questionNumbers: Array.from(new Set(qNums)),
                    imageData: img
                };
            })
            .filter(p => p.questionNumbers.length > 0 && Boolean(p.imageData));

        const attemptedQuestionPages = (allClassificationResults || [])
            .filter(r => !(r.result as any)?._isBlankMappedPage && !(r.result as any)?._isBlankQuestionPage)
            .map(r => {
                const qNums = [
                    ...(Array.isArray(r.result?.mapperHints) ? r.result.mapperHints : []),
                    ...(Array.isArray(r.result?.questions)
                        ? r.result.questions.map((q: any) => String(q.questionNumber || ''))
                        : [])
                ].filter(Boolean);
                const img = standardizedPages[r.pageIndex]?.imageData || '';
                return {
                    pageIndex: r.pageIndex,
                    questionNumbers: Array.from(new Set(qNums)),
                    imageData: img
                };
            })
            .filter(p => p.questionNumbers.length > 0 && Boolean(p.imageData));

        const msSourceIsDigitalPdf = deferredSchemePdfFiles.some((f) =>
            isDigitalPdfForAutoCatalog(resolveArtifactForFile(f))
        );
        const candidateQpFiles = (files || []).filter(
            (f: Express.Multer.File) =>
                f?.mimetype === 'application/pdf' &&
                !deferredSchemePdfFiles.includes(f) &&
                !(ctx.deferredExaminerReportPdfFiles || []).includes(f)
        );
        const qpFile =
            candidateQpFiles.find((f) => isDigitalPdfForAutoCatalog(resolveArtifactForFile(f))) ||
            candidateQpFiles[0];
        const qpArtifact = resolveArtifactForFile(qpFile);
        const qpSourceIsDigitalPdf = isDigitalPdfForAutoCatalog(qpArtifact);
        const digitalQpPageTexts = qpArtifact?.isDigitalTextRich ? qpArtifact.pageTexts : undefined;

        void dispatchAutoCatalogJob(
            {
                kind: 'official_ms_and_qp',
                parsedScheme: schemeForPersistence,
                ...(canReparseFullDigitalMs ? { fullDigitalMsPageTexts: primaryMsArtifact!.pageTexts } : {}),
                extractedQuestions: questionsSnapshot,
                paperStatedTotal,
                isUnofficialOrPracticePaper: hasGeometryUnofficialFlag,
                documentEvidenceText: uploadEvidenceText,
                blankMappedPages,
                attemptedQuestionPages,
                hasSeparateOfficialSchemeUpload: Boolean(deferredSchemePdfFiles.length > 0 || interceptedSchemeImages.length > 0),
                sourceIsDigitalPdf: msSourceIsDigitalPdf,
                msAlreadyInDb,
                qpAlreadyInDb: ctx.digitalPaperStructure?.source === 'db_qp',
                qpSourceIsDigitalPdf,
                digitalQpPageTexts,
                preExtractedDigitalQuestions:
                    ctx.digitalPaperStructure && ctx.digitalPaperStructure.questions.length > 0
                        ? ctx.digitalPaperStructure.questions
                        : undefined,
                auditContext: {
                    userId: userId || 'anonymous',
                    sessionId: options.sessionId || submissionId,
                    sourceFileName: deferredSchemePdfFiles[0]?.originalname || files?.[0]?.originalname,
                    ...(primaryMsArtifact?.sha256 ? { sourcePdfSha256: primaryMsArtifact.sha256 } : {})
                }
            },
            usageTracker
        );
    } else if (schemeSeriesConflictsWithCover) {
        console.warn(
            `🛡️ [AUTO-CATALOG] Skipped persisting — cover series "${coverMeta?.examSeries}" conflicts with scheme series "${(schemeForPersistence as any)?.examDetails?.exam_series}".`
        );
    } else if (!schemeForPersistence && !hasGeometryUnofficialFlag && individualQuestions.length >= 3) {
        const qpCoverMeta = extractCoverPaperMetadata({
            geometryResults,
            classificationReasoning: classificationResult?.reasoning || '',
            uploadedFileNames: files?.map((f: any) => f.originalname).filter(Boolean) || [],
        });

        const qpPaperStatedTotal =
            resolveCoverPriorityPaperTotal([
                ...(ctx.ejectedReferencePaperMeta?.ejectedGeometryResults || []),
                ...(geometryResults || []),
            ]) ||
            ctx.ejectedReferencePaperMeta?.coverTotalMarks ||
            null;

        const qpUploadEvidenceText = [
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.paper_code_hint || ''),
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.evidence_text_snippet || ''),
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.visual_observations || ''),
            ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.unofficial_reason || ''),
        ].filter(Boolean).join(' ');

        const qCountMatch = qpUploadEvidenceText.match(
            /\b(?:there\s+are|answer\s+all|total\s+of)\s+(\d{1,2})\s+questions?\b/i
        );
        const qpStatedQuestionCount = qCountMatch ? parseInt(qCountMatch[1], 10) : null;

        if (qpCoverMeta.hasCoverVerifiedMetadata && (qpPaperStatedTotal || qpStatedQuestionCount)) {
            const qpQuestionsSnapshot = individualQuestions.map(q => ({
                questionNumber: q.questionNumber,
                text: q.text,
                parentText: q.parentText,
                marks: (q as any).marks ?? (q as any).maxMarks ?? null
            }));

            const qpBlankMappedPages = (allClassificationResults || [])
                .filter(r => (r.result as any)?._isBlankMappedPage || (r.result as any)?._isBlankQuestionPage || (r.result as any)?._excludedByScope)
                .map(r => {
                    const qNums = [
                        ...(Array.isArray(r.result?.mapperHints) ? r.result.mapperHints : []),
                        ...(Array.isArray(r.result?.questions)
                            ? r.result.questions.map((q: any) => String(q.questionNumber || ''))
                            : [])
                    ].filter(Boolean);
                    const img = standardizedPages[r.pageIndex]?.imageData || '';
                    return {
                        pageIndex: r.pageIndex,
                        questionNumbers: Array.from(new Set(qNums)),
                        imageData: img
                    };
                })
                .filter(p => p.questionNumbers.length > 0 && Boolean(p.imageData));

            const qpAttemptedQuestionPages = (allClassificationResults || [])
                .filter(r => !(r.result as any)?._isBlankMappedPage && !(r.result as any)?._isBlankQuestionPage)
                .map(r => {
                    const qNums = [
                        ...(Array.isArray(r.result?.mapperHints) ? r.result.mapperHints : []),
                        ...(Array.isArray(r.result?.questions)
                            ? r.result.questions.map((q: any) => String(q.questionNumber || ''))
                            : [])
                    ].filter(Boolean);
                    const img = standardizedPages[r.pageIndex]?.imageData || '';
                    return {
                        pageIndex: r.pageIndex,
                        questionNumbers: Array.from(new Set(qNums)),
                        imageData: img
                    };
                })
                .filter(p => p.questionNumbers.length > 0 && Boolean(p.imageData));

            const resolveQpArtifactForCatalog = (targetFile?: Express.Multer.File) =>
                resolveSharedArtifactForFile(targetFile, ctx);
            const candidateQpFilesForCatalog = (files || []).filter(
                (f: Express.Multer.File) =>
                    f?.mimetype === 'application/pdf' &&
                    !deferredSchemePdfFiles.includes(f) &&
                    !(ctx.deferredExaminerReportPdfFiles || []).includes(f)
            );
            const qpFileForCatalog =
                candidateQpFilesForCatalog.find((f) => isDigitalPdfForAutoCatalog(resolveQpArtifactForCatalog(f))) ||
                candidateQpFilesForCatalog[0];
            const qpArtifactForCatalog = resolveQpArtifactForCatalog(qpFileForCatalog);
            const qpOnlySourceIsDigitalPdf = isDigitalPdfForAutoCatalog(qpArtifactForCatalog);
            const qpOnlyDigitalPageTexts = qpArtifactForCatalog?.isDigitalTextRich
                ? qpArtifactForCatalog.pageTexts
                : undefined;

            const detectedSubj = (geometryResults || []).find(g => g && !g.is_marking_scheme && g.detected_subject)?.detected_subject;
            const geoUnsupportedSubj = (geometryResults || []).find(g => g && !g.is_marking_scheme && g.unsupported_subject_name)?.unsupported_subject_name;
            const geoMetaFallback = extractQualTierAndPaperNumberFromGeometry(geometryResults || []);
            const rawQpSubject = geoUnsupportedSubj || (detectedSubj && detectedSubj !== 'UNSUPPORTED_SUBJECT' ? detectedSubj : undefined);
            const qpIdentity = resolvePaperIdentity({
                board: qpCoverMeta.detectedBoard,
                paperCodeHints: [qpCoverMeta.detectedPaperCode],
                examSeries: qpCoverMeta.detectedExamSeries,
                subject: rawQpSubject,
                qualification: geoMetaFallback.qualification,
                tier: geoMetaFallback.tier,
            });
            void dispatchAutoCatalogJob(
                {
                    kind: 'standalone_qp',
                    params: {
                        board: qpCoverMeta.detectedBoard,
                        paperCode: qpCoverMeta.detectedPaperCode,
                        examSeries: qpCoverMeta.detectedExamSeries,
                        subject: qpIdentity.subject || rawQpSubject,
                        qualification: qpIdentity.qualification || geoMetaFallback.qualification,
                        tier: qpIdentity.tier || geoMetaFallback.tier,
                        hasCoverVerifiedMetadata: qpCoverMeta.hasCoverVerifiedMetadata,
                        extractedQuestions: qpQuestionsSnapshot,
                        paperStatedTotal: qpPaperStatedTotal,
                        paperStatedQuestionCount: qpStatedQuestionCount,
                        isUnofficialOrPracticePaper: hasGeometryUnofficialFlag,
                        documentEvidenceText: qpUploadEvidenceText,
                        blankMappedPages: qpBlankMappedPages,
                        attemptedQuestionPages: qpAttemptedQuestionPages,
                        qpSourceIsDigitalPdf: qpOnlySourceIsDigitalPdf,
                        digitalQpPageTexts: qpOnlyDigitalPageTexts,
                        preExtractedDigitalQuestions:
                            ctx.digitalPaperStructure &&
                            ctx.digitalPaperStructure.source !== 'db_qp' &&
                            ctx.digitalPaperStructure.questions.length > 0
                                ? ctx.digitalPaperStructure.questions
                                : undefined,
                        ...(ctx.digitalPaperStructure?.optionalGroups?.length
                            ? { optionalGroups: ctx.digitalPaperStructure.optionalGroups }
                            : {}),
                        auditContext: {
                            userId: userId || 'anonymous',
                            sessionId: options.sessionId || submissionId,
                            sourceFileName: files?.[0]?.originalname
                        }
                    }
                },
                usageTracker
            );
        }
    }

    const markingSchemesMap = orchestrationResult.markingSchemesMap;
    const detectionResults = orchestrationResult.detectionResults;
    const detectionStats = orchestrationResult.detectionStats;
    classificationResult = orchestrationResult.updatedClassificationResult;
    // ^^^ This object now holds the DB-verified Question Numbers

    // Refine subjectProfile if DB Question Detection matched an exam paper
    const firstMatch = detectionResults.find((dr: any) => dr?.detectionResult?.found && dr?.detectionResult?.match)?.detectionResult?.match;
    if (firstMatch) {
        const dbResolvedProfile = resolveSubjectProfile({
            detectedSubject: geoSubjectVote,
            subject: firstMatch.subject || firstMatch.qualification,
            paperCode: firstMatch.paperCode || firstMatch.examCode,
            paperTitle: firstMatch.paperTitle
        });
        const gateProtectsProfile =
            subjectGate.confident &&
            subjectGate.key &&
            (subjectGate.key === subjectProfile.key ||
                (subjectProfile.key === 'UNIVERSAL_BYOMS' &&
                    subjectGate.key !== 'MATHS' &&
                    subjectGate.key !== 'ENGLISH_LANGUAGE' &&
                    subjectGate.key !== 'ENGLISH_LITERATURE'));
        if (dbResolvedProfile.key !== subjectProfile.key && gateProtectsProfile) {
            // A single DB match must not override a confident page-vote subject.
            console.log(
                `🛡️ [SUBJECT-GATE] Ignored DB-match subject refinement "${firstMatch.paperCode || firstMatch.paperTitle}" -> ${dbResolvedProfile.key}; keeping confident ${subjectProfile.key} (${subjectGate.key})`
            );
        } else if (dbResolvedProfile.key !== subjectProfile.key) {
            subjectProfile = dbResolvedProfile;
            console.log(
                `🧭 [SUBJECT-ROUTER] Refined from DB Match "${firstMatch.paperCode || firstMatch.paperTitle}" -> Profile="${subjectProfile.key}" | Paradigm="${subjectProfile.paradigm}"`
            );
        }
    }

    // Attach resolved subjectProfile & detected paperCode onto each scheme in markingSchemesMap so MarkingInstructionService & MarkingExecutor have direct access
    // Also compute truthful `resolvedMarkingSource` & any individual questions uncovered by the user's uploaded mark scheme
    const uncoveredSchemeQuestions: string[] = [];
    let hasNonGenericFromUploadedMs = false;
    if (markingSchemesMap && markingSchemesMap.size > 0) {
        for (const [mapKey, schemeEntry] of markingSchemesMap.entries()) {
            if (schemeEntry && typeof schemeEntry === 'object') {
                schemeEntry.subjectProfile = subjectProfile;
                if (geoPaperCodeHint && !schemeEntry.paperCode) {
                    schemeEntry.paperCode = geoPaperCodeHint;
                }
                if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object') {
                    schemeEntry.questionMarks.subjectProfile = subjectProfile;
                    if (geoPaperCodeHint && !schemeEntry.questionMarks.paperCode) {
                        schemeEntry.questionMarks.paperCode = geoPaperCodeHint;
                    }
                }
                if (hasPhysicalUserUploadedScheme && !inputMarkingSchemeCameFromDb && !schemeRejectedByAlignmentGuard) {
                    if (schemeEntry.isGeneric) {
                        schemeEntry.uncoveredByUploadedScheme = true;
                        const qLabel = String(schemeEntry.questionNumber || String(mapKey).split('_')[0] || '').trim();
                        if (qLabel && !uncoveredSchemeQuestions.includes(qLabel)) {
                            uncoveredSchemeQuestions.push(qLabel);
                        }
                    } else {
                        hasNonGenericFromUploadedMs = true;
                        schemeEntry.isUserUploadedLocked = true;
                        if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object') {
                            schemeEntry.questionMarks.isUserUploadedLocked = true;
                        }
                    }
                }
            }
        }
    }
    if (
        hasPhysicalUserUploadedScheme &&
        !inputMarkingSchemeCameFromDb &&
        inputMarkingScheme &&
        typeof inputMarkingScheme === 'object' &&
        (inputMarkingScheme as any).questions
    ) {
        ctx.parsedUserUploadedScheme = inputMarkingScheme;
    }
    ctx.uncoveredSchemeQuestions = uncoveredSchemeQuestions;
    const uploadedSchemeFileName = formatUploadedSchemeFileNames([
        ...deferredSchemePdfFiles.map((f) => f?.originalname),
        ...(ctx.interceptedSchemeMeta || []).map((m: any) => m?.originalFileName),
    ]);
    if (hasPhysicalUserUploadedScheme && !inputMarkingSchemeCameFromDb && !parsedCustomScheme && !inputMarkingScheme) {
        console.warn(`⚠️ [SCHEME-RESOLVER] User-uploaded mark scheme "${uploadedSchemeFileName || 'uploaded file'}" failed to parse (parseStatus=failed).`);
    }
    ctx.schemeResolution = resolveSchemeResolution({
        hasPhysicalUserUploadedScheme,
        inputMarkingScheme,
        inputMarkingSchemeCameFromDb,
        hasPastedRubric: Boolean(ctx.userInstructionProfile?.customRubricText || ctx.markingPolicy?.profile?.customRubricText),
        userConfirmedPaper: Boolean(userConfirmedPaper),
        fileName: uploadedSchemeFileName,
        individualQuestions,
        markingSchemesMap
    });
    if (ctx.schemeResolution.authority === 'locked' && markingSchemesMap && markingSchemesMap.size > 0) {
        for (const schemeEntry of markingSchemesMap.values()) {
            if (schemeEntry && typeof schemeEntry === 'object' && !schemeEntry.isGeneric) {
                schemeEntry.isUserUploadedLocked = true;
                if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object') {
                    schemeEntry.questionMarks.isUserUploadedLocked = true;
                }
            }
        }
    }
    ctx.resolvedMarkingSource = buildResolvedMarkingSource({
        hasPhysicalUserUploadedScheme,
        inputMarkingSchemeCameFromDb,
        hasNonGenericFromUploadedMs,
        uploadedSchemeFileName,
        uncoveredSchemeQuestions,
        markingSchemesMap,
    });

    // 📘 [EXAMINER-REPORT RESOLUTION & AUTO-CATALOG]:
    // Works across ALL subjects (English, Psychology, Economics, History, Geography, Sciences, Maths, etc.).
    // Uses freshly parsed uploaded Examiner Report PDF if present; otherwise checks Firestore `examinerReports/` ($0.00).
    try {
        const initialExaminerReport = examinerReportParserPromise ? await examinerReportParserPromise : null;
        const fallbackBoard = (schemeForPersistence as any)?.examDetails?.board || firstMatch?.board || coverMeta?.examBoard;
        const fallbackCode = (schemeForPersistence as any)?.examDetails?.paperCode || firstMatch?.paperCode || coverMeta?.paperCode || geoPaperCodeHint;
        const fallbackSeries = (schemeForPersistence as any)?.examDetails?.exam_series || firstMatch?.examSeries || coverMeta?.examSeries;
        const fallbackSubject = (schemeForPersistence as any)?.examDetails?.subject;

        const { activeExaminerReport } = await attachExaminerReportInsights({
            markingSchemesMap,
            activeExaminerReport: initialExaminerReport,
            fallbackBoard,
            fallbackCode,
            fallbackSeries,
            fallbackSubject
        });

        if (
            activeExaminerReport &&
            !activeExaminerReport._fromDbCache &&
            !schemeRejectedByAlignmentGuard &&
            !schemeSeriesConflictsWithCover
        ) {
            void dispatchAutoCatalogJob(
                {
                    kind: 'examiner_report',
                    report: activeExaminerReport,
                    auditContext: {
                        userId: userId || 'anonymous',
                        sessionId: options.sessionId || submissionId,
                        sourceFileName: deferredExaminerReportPdfFiles?.[0]?.originalname
                    }
                },
                usageTracker
            );
        }
    } catch (erErr) {
        console.warn('⚠️ [EXAMINER-REPORT] Non-fatal resolution/attach error:', erErr instanceof Error ? erErr.message : String(erErr));
    }

    // 📊 [LOGGING] Print Detection Statistics BEFORE re-indexing starts
    MarkingSchemeOrchestrationService.logDetectionStatistics(detectionStats, detectionResults);
    logQuestionDetectionComplete(); // End the overall Question Detection timer

    // 🛡️ [SIGNAL-BASED PAPER TYPE DETECTION]: 
    // Detect A-Level vs GCSE using structural signals instead of guesswork (Bible Rule 8).
    const isALevelPaper = allPagesOcrData.some((p: any) => {
        const ocr = p.ocrData;
        if (!ocr) return false;
        const blocks = ocr.mathBlocks || [];
        const pageHeight = ocr.dimensions?.height || 3500;
        const textLen = blocks.reduce((sum: number, b: any) => sum + (b.googleVisionText || b.text || '').length, 0);
        
        // Signal 1: High Density (Question Text)
        if (textLen < 300) return false;

        // Signal 2: Large Empty Space (The Answer Box)
        const sortedBlocks = [...blocks].sort((a: any, b: any) => (a.coordinates?.y || 0) - (b.coordinates?.y || 0));
        let maxGap = 0;
        
        for (let i = 1; i < sortedBlocks.length; i++) {
            const top = (sortedBlocks[i-1].coordinates?.y || 0) + (sortedBlocks[i-1].coordinates?.height || 0);
            const bottom = sortedBlocks[i].coordinates?.y || 0;
            const gap = bottom - top;
            if (gap > maxGap) maxGap = gap;
        }

        // Also check the gap from the final block to the bottom of the page
        if (sortedBlocks.length > 0) {
            const lastBlock = sortedBlocks[sortedBlocks.length - 1];
            const lastBottom = (lastBlock.coordinates?.y || 0) + (lastBlock.coordinates?.height || 0);
            const bottomGap = pageHeight - lastBottom;
            if (bottomGap > maxGap) maxGap = bottomGap;
        }
        
        return maxGap > (pageHeight * 0.20); // Large vertical gap (at least 20% of page)
    });

    if (process.env.LOG_REINDEX_DEBUG === 'true') {
        console.log(`\n🔄 [RE-INDEXING] 🛡️ Aligning physical pages... (Signal-Detected: ${isALevelPaper ? 'A-Level Type' : 'GCSE/Standard Type'})`);

        // 🔍 [RE-INDEX PROBE]: Verify pointer sync integrity
        classificationResult.questions.forEach((q: any) => {
            if (q.questionNumber === '11' || q.questionNumber === '1' || q.questionNumber?.startsWith('11')) {
                console.log(`🕵️ [PROBE] Q${q.questionNumber} | sourceImageIndex: ${q.sourceImageIndex} | text: ${q.text?.substring(0, 30)}...`);
            }
        });
    }

    // 1. Map pages to their Lowest VERIFIED Question Number (Sub-Question Aware)
    // 🛡️ [MULTI-ANCHOR REUSE]: We check sourceImageIndices (plural) to see if a page belongs to a question.
    // This preserves the existing logic for questions spanning multiple pages (like Q11 on P0/P23).
    const pageSortMap = standardizedPages.map((page, originalIdx) => {
        const matchedClassification = allClassificationResults.find(r => r.pageIndex === page.pageIndex) || allClassificationResults[originalIdx];
        const rawResult = matchedClassification?.result;
        const pageRawResult = rawResult || {
            category: 'metadata',
            questions: []
        };
        const physicalPageIndex = page.pageIndex;

        // 🛡️ [METADATA IDENTITY]: DO NOT force minSortWeight = Infinity for meta-pages.
        // ⚠️ [WARNING]: Cover pages MUST retain their question labels (identity) so the Zone Detector 
        // can find top-of-page anchors. Physical sorting is handled by the 'isMeta' flag alone.
        // Never add a page to [PIPELINE-META] if the Mapper assigned valid question number(s) to it
        // (unless explicitly excluded by user scope).
        const hasMappedQuestions = hasValidMappedQuestions(pageRawResult);
        const isExcludedByScope = Boolean((pageRawResult as any)?._excludedByScope);
        const isMeta = isExcludedByScope || ((pageRawResult?.category === 'metadata' || pageRawResult?.category === 'frontPage') && !hasMappedQuestions);

        // Detect whether this page contains a printed question prompt vs continuation text only
        const isContaminatedStemLocal = (q: any): boolean => {
            if (!q || !q.text) return false;
            const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const stem = norm(q.text);
            if (stem.length < 15) return false;
            const work = norm((q.studentWorkLines || []).map((l: any) => l?.text || l?.t || '').join(' ') || q.studentWork || '');
            return work.length > 0 && work.includes(stem.slice(0, 40));
        };

        const hasPrintedStem = Boolean(
            pageRawResult?.questions?.some((q: any) => {
                const t = (q.text || '').trim();
                return t.length > 20 && !isContinuationHeaderOnly(t) && !isContaminatedStemLocal(q);
            })
        );

        // 🏗️ TRUTH-FIRST: Look at database-verified questions and their SUB-SEQUENCES
        const isIntroStem = hasPrintedStem || Boolean((pageRawResult as any)._isIntroStemPage);
        const { minSortWeight, pageWeights, debugQList } = resolvePageMinSortWeight({
            questions: pageRawResult.questions,
            mapperHints: (pageRawResult as any).mapperHints,
            isIntroStem
        });

        if (pageWeights.length > 0 && process.env.LOG_REINDEX_DEBUG === 'true') {
            console.log(`   ⚖️ [PAGE-WEIGHT] Page ${originalIdx}: Weights=[${pageWeights.map(pw => `${pw.q}:${pw.w}`).join(', ')}] -> Selected: ${minSortWeight}`);
        }

        // Detect true Exam Front Cover so out-of-order loose image uploads never treat it as an interior blank page
        const pageOcrBlocks = (allPagesOcrData.find(o => o.pageIndex === page.pageIndex) || allPagesOcrData[originalIdx])?.ocrData?.mathBlocks || [];
        const pageOcrText = pageOcrBlocks.map((b: any) => b.googleVisionText || b.mathpixLatex || b.text || '').join(' ');
        const pageGeo = geometryResults?.[originalIdx];
        const isGeoCover = Boolean(pageGeo?.is_cover_page);
        const geoTextSnippet = `${pageGeo?.evidence_text_snippet || ''} ${pageGeo?.visual_observations || ''} ${pageGeo?.unofficial_reason || ''}`;
        const isReferenceInsert =
            Boolean(pageGeo?.is_reference_insert) ||
            (originalIdx > 0 && isSourceBookletOrInsertText(`${pageOcrText} ${geoTextSnippet}`));
        const isFrontCover = detectIsFrontCover({
            isGeoCover,
            originalIdx,
            isMeta,
            pageOcrText,
            mapperCategory: pageRawResult?.category,
            geoTextSnippet,
            isReferenceInsert
        });
        const hasVerifiedCoverEvidence = hasVerifiedFrontCoverEvidence({
            isGeoCover,
            pageOcrText,
            geoTextSnippet,
            isReferenceInsert
        });

        // Detect printed booklet page number from OCR first, falling back to preFlight geometry (essential for blank/meta pages skipped by Surgical OCR)
        const baseQForBooklet = minSortWeight !== Infinity ? Math.floor(minSortWeight) : undefined;
        const ocrBookletPage = extractBookletPageNumber(pageOcrBlocks, baseQForBooklet);
        const geoBookletPage =
            typeof pageGeo?.booklet_page_number === 'number' &&
            pageGeo.booklet_page_number >= 1 &&
            pageGeo.booklet_page_number <= 100
                ? pageGeo.booklet_page_number
                : null;
        const bookletPage = ocrBookletPage ?? geoBookletPage;
        const geoFirstQuestionNumber =
            typeof pageGeo?.first_question_number === 'number' &&
            pageGeo.first_question_number >= 1 &&
            pageGeo.first_question_number <= 100
                ? pageGeo.first_question_number
                : null;

        return {
            originalIdx,
            originalPageIndex: page.originalPageIndex,
            filename: page.originalFileName,
            minQ: minSortWeight === Infinity ? 999999 : minSortWeight,
            hasPrintedStem,
            bookletPage,
            geoFirstQuestionNumber,
            isMeta,
            isFrontCover,
            hasVerifiedCoverEvidence,
            isReferenceInsert,
            debugQ: [...new Set(debugQList)].join(', ')
        };
    });

    // Propagate isReferenceInsert onto trailing pages of the same PDF that follow a Source Booklet / Insert cover page
    for (let i = 2; i < pageSortMap.length; i++) {
        const entry = pageSortMap[i];
        const prev = pageSortMap[i - 1];
        if (
            !entry.isReferenceInsert &&
            prev.isReferenceInsert &&
            entry.filename === prev.filename &&
            (entry.minQ === 999999 || (typeof entry.bookletPage === 'number' && entry.bookletPage <= 8))
        ) {
            entry.isReferenceInsert = true;
            entry.isFrontCover = false;
        }
    }

    // Guard against Mapper labeling multiple interior blank/continuation pages as 'frontPage':
    // if >1 page claims to be a front cover, demote unverified mapper-only candidates so they
    // can be rescued into their booklet position (or pushed to the end) instead of jumping before Q1.
    demoteSpuriousFrontCovers(pageSortMap);

    // Option A (Safe Hybrid): Anchor unresolved interior blank/continuation pages (e.g. blank "Question 13 continued"
    // spreads skipped by Surgical OCR) using printed bookletPage interpolation and preFlight first_question_number.
    anchorUnresolvedMetaPagesByBooklet(pageSortMap);

    const { majorQuestionInversions: preBackfillInversions } = computeIsScrambledPdf({
        pageSortMap,
        isPdf: false,
        isMultiplePdfs: false
    });
    const isSequentialLooseUpload = !isPdf && !isMultiplePdfs && preBackfillInversions === 0;

    const isPastPaper = Array.from(markingSchemesMap.values()).some((m: any) => !m.isGeneric);
    // 🛡️ [ORPHAN & INTERIOR BOOKLET PAGE RESCUE]: 
    // Both GCSE and A-Level papers have unnumbered overflow/working pages, blank lined pages, or
    // "There are no questions printed on this page" filler pages in the middle/end of the booklet.
    // Rescue any page (including interior/trailing isMeta booklet pages) that follows a known question page
    // by inheriting `prev.minQ + 0.0001` so it stays in its physical booklet position instead of jumping to Page 0!
    // Leading cover pages (before any question appears, where prev.minQ === 999999) keep minQ = 999999 and stay at Page 0.
    // CRITICAL: Never backfill a true Front Cover (or an out-of-order loose image meta page from a different file, or the left-half of a Q1 spread).
    for (let i = 1; i < pageSortMap.length; i++) {
        const current = pageSortMap[i];
        const prev = pageSortMap[i - 1];
        const next = pageSortMap[i + 1];
        const isSpreadCoverBeforeQ1 = Boolean(
            current.isMeta &&
            next &&
            next.filename === current.filename &&
            next.minQ < 2
        );
        const isDifferentLooseFileMeta = Boolean(
            current.isMeta &&
            !isPdf &&
            !isMultiplePdfs &&
            !isSequentialLooseUpload &&
            current.filename !== prev.filename
        );
        if (
            current.minQ === 999999 &&
            prev.minQ !== 999999 &&
            !current.isFrontCover &&
            !current.isReferenceInsert &&
            !isSpreadCoverBeforeQ1 &&
            !isDifferentLooseFileMeta
        ) {
            current.minQ = prev.minQ + 0.0001;
        }
    }
    if (isPastPaper) {
        for (let i = pageSortMap.length - 2; i >= 0; i--) {
            const current = pageSortMap[i];
            const next = pageSortMap[i + 1];
            if (!current.isMeta && current.minQ === 999999 && next.minQ !== 999999) {
                current.minQ = Math.max(0, next.minQ - 0.0001);
            }
        }
    }

    // 🔍 [DEBUG-PROBE] Dump the Sorting Decision Matrix
    if (process.env.LOG_REINDEX_DEBUG === 'true') {
        console.log('🔍 [RE-INDEX DEBUG] Sorting Decision Matrix:');
        console.log('-----------------------------------------------------------------------------------------');
        console.log('| OrigIdx | Filename             | IsMeta | MinQ   | Detected Qs                        |');
        console.log('-----------------------------------------------------------------------------------------');
        pageSortMap.forEach(p => {
            const fName = p.filename.padEnd(20).slice(0, 20);
            const qList = p.debugQ.padEnd(34).slice(0, 34);
            console.log(`| ${String(p.originalIdx).padEnd(7)} | ${fName} | ${String(p.isMeta).padEnd(6)} | ${String(p.minQ).padEnd(6)} | ${qList} |`);
        });
        console.log('-----------------------------------------------------------------------------------------');
    }

    // 1.5 NON-DESTRUCTIVE ORPHAN FALLBACK:
    // Any page that still has no question number after neighbor backfill (e.g., a trailing blank/lined page)
    // is safely demoted to metadata so it preserves its physical sequence without crashing the pipeline.
    const unresolvedPages = pageSortMap.filter(p => !p.isMeta && p.minQ === 999999);
    if (unresolvedPages.length > 0) {
        console.warn(`⚠️ [SORT FALLBACK] Pages ${unresolvedPages.map(p => p.originalIdx).join(', ')} have no question anchors after backfill. Demoting to metadata to preserve physical sequence.`);
        unresolvedPages.forEach(p => {
            p.isMeta = true;
        });
    }

    // 2. LOGICAL SORT (The Straightener) - [IMAGES + SCRAMBLED PDFs]
    // Loose images are always straightened. Sequential PDFs preserve their exact physical sequence,
    // while PDFs generated from out-of-order phone photos (multiple question inversions or displaced cover)
    // are automatically straightened into logical question order.
    const uniqueStudentFilenames = new Set(pageSortMap.map(p => p.filename).filter(Boolean));
    const isSingleStudentPdf = Boolean((isPdf || isMultiplePdfs) && uniqueStudentFilenames.size === 1);
    let isBornDigitalSinglePdf = false;
    if (isSingleStudentPdf && ctx.intakePdfArtifacts && ctx.intakePdfArtifacts.size > 0) {
        const singleName = Array.from(uniqueStudentFilenames)[0];
        for (const art of ctx.intakePdfArtifacts.values()) {
            if (art && art.originalName === singleName && (art.isDigitalTextRich || art.hasDigitalTextLayer)) {
                isBornDigitalSinglePdf = true;
                break;
            }
        }
    }

    const {
        majorQuestionInversions,
        hasDisplacedFrontCover,
        isScrambledPdf
    } = computeIsScrambledPdf({
        pageSortMap,
        isPdf,
        isMultiplePdfs,
        isSingleStudentPdf,
        isBornDigitalSinglePdf
    });

    if ((!isPdf && !isMultiplePdfs) || isScrambledPdf) {
        if (isScrambledPdf) {
            console.log(
                `🔄 [PDF STRAIGHTENER] Detected out-of-order pages inside PDF (inversions=${majorQuestionInversions}, displacedCover=${hasDisplacedFrontCover}). Straightening into logical question order...`
            );
        }
        pageSortMap.sort(comparePageSortEntries);
    } else {
        console.log('🛡️ [PDF INTEGRITY] Straightener bypassed. Maintaining exact physical sequence of the PDF.');
    }

    if (process.env.LOG_REINDEX_DEBUG === 'true') {
        console.log(`\n🚀 [SORT-RESULT] Final Logical Order:`);
        console.log('-----------------------------------------------------------------------------------------');
        pageSortMap.forEach((p, i) => {
            console.log(`| Seq ${i} | OrigIdx ${p.originalIdx} | isMeta: ${p.isMeta} | minQ: ${p.minQ} |`);
        });
        console.log('-----------------------------------------------------------------------------------------');
    }

    // 3. Create Index Lookups
    const oldToNewIndex = new Map<number, number>();
    const newToOldIndex = new Map<number, number>();
    pageSortMap.forEach((item, newIdx) => {
        oldToNewIndex.set(item.originalIdx, newIdx);
        newToOldIndex.set(newIdx, item.originalIdx);
    });

    // 4. Re-build Arrays (Use immutable shallow clones to avoid in-loop index collision)
    const reindexedStandardPages: StandardizedPage[] = [];
    const reindexedOcrData: any[] = [];
    const reindexedClassificationResults: any[] = [];

    const snapshotOcrByPageIdx = new Map<number, any>();
    allPagesOcrData.forEach(o => snapshotOcrByPageIdx.set(o.pageIndex, o));
    const snapshotClsByPageIdx = new Map<number, any>();
    allClassificationResults.forEach(c => snapshotClsByPageIdx.set(c.pageIndex, c));

    for (let newIdx = 0; newIdx < pageSortMap.length; newIdx++) {
        const oldIdx = newToOldIndex.get(newIdx)!;

        const page = standardizedPages[oldIdx];
        const prevPageIdx = page.pageIndex;
        const ocr = snapshotOcrByPageIdx.get(prevPageIdx) || allPagesOcrData[oldIdx];
        const cls = snapshotClsByPageIdx.get(prevPageIdx) || allClassificationResults[oldIdx];

        const updatedPage = { ...page, pageIndex: newIdx };
        const updatedOcr = ocr ? { ...ocr, pageIndex: newIdx } : undefined;
        const updatedCls = cls ? { ...cls, pageIndex: newIdx } : undefined;

        reindexedStandardPages.push(updatedPage);
        if (updatedOcr) reindexedOcrData.push(updatedOcr);
        if (updatedCls) reindexedClassificationResults.push(updatedCls);
    }

    // 5. UPDATE GLOBAL REFERENCES
    standardizedPages = reindexedStandardPages;
    allPagesOcrData = reindexedOcrData;
    allClassificationResults = reindexedClassificationResults;

    if (process.env.LOG_REINDEX_DEBUG === 'true') {
        console.log(`✅ [RE-INDEXING] Completed. Pages have been straightened into Logical Order.`);
    }

    // 5. CRITICAL: Update Classification Result Indices to match New Integrity (DEEP FIX)
    // We must update questions, sub-questions, AND studentWorkLines to match the new Physical Index.
    // If we don't, the Zone Detector looks at Page 5 but ignores lines tagged as "Page 1".

    // Create a lookup: PostSplitIdx (from after ModeSplit) -> NewIdx
    const originalToNewIndexMap = new Map<number, number>();
    pageSortMap.forEach((p, newIdx) => {
        // The classification questions JSON was generated on the POST-split array (0 to N-1),
        // so we MUST use originalIdx (the array index) rather than originalPageIndex (physical upload index).
        originalToNewIndexMap.set(p.originalIdx, newIdx);
    });

    const updateNodeIndices = (node: any) => {
        reindexClassificationNodeIndices(node, originalToNewIndexMap);
    };

    if (classificationResult && classificationResult.questions) {
        classificationResult.questions.forEach(updateNodeIndices);
    }

    // Update nested question nodes in allClassificationResults (Note: r.pageIndex itself was ALREADY set to newIdx in Step 4!)
    allClassificationResults.forEach(r => {
        if (r.result?.questions && Array.isArray(r.result.questions)) {
            r.result.questions.forEach(updateNodeIndices);
        }
    });
    if (process.env.LOG_REINDEX_DEBUG === 'true') {
        console.log(`✅ [RE-INDEXING] Deep Pointer Update Complete. Lines now point to new physical pages.`);
    }

    // ========================= 7. REGENERATE OCR BLOCK IDs =========================
    // CRITICAL FIX: The OCR blocks still carry IDs from their original page index (e.g. "p8_ocr_1").
    // Since we moved the page to a new index (e.g. 10), we must rename the blocks to "p10_ocr_1".
    // Otherwise, the Zone Detector thinks these blocks belong to a different page and discards them.

    console.log(`\n🔄 [OCR RE-ID] Regenerating Global Block IDs to match new Page Indices...`);

    allPagesOcrData.forEach(page => {
        const newPageIndex = page.pageIndex; // This is already updated by the sort loop
        let blockCounter = 1;

        // 1. Update Math Blocks
        if (page.ocrData?.mathBlocks) {
            page.ocrData.mathBlocks.forEach((b: any) => {
                // Generate new ID: p{NewIndex}_ocr_{Seq}
                const newId = `p${newPageIndex}_ocr_${blockCounter++}`;

                // Preserve the old ID in metadata if needed for debugging, but update the main ID
                if (!b.metadata) b.metadata = {};
                b.metadata.originalBlockId = b.globalBlockId || b.id;

                b.globalBlockId = newId;
                b.id = newId; // Ensure legacy ID field is also updated
            });
        }

        // 2. Update Standard Blocks (if they exist)
        if (page.ocrData?.blocks) {
            page.ocrData.blocks.forEach((b: any) => {
                const newId = `p${newPageIndex}_ocr_${blockCounter++}`;
                b.globalBlockId = newId;
                b.id = newId;
            });
        }
    });
    console.log(`✅ [OCR RE-ID] Completed. Blocks are now synchronized with physical pages.`);

    // ========================= 8. REBUILD DIMENSIONS MAP =========================
    // CRITICAL FIX: The pageDimensionsMap was built BEFORE re-indexing. 
    // Now that pages have swapped indices, the old map keys point to the wrong physical page dimensions.
    // We must rebuild it to ensure coordinate calculations use the correct width/height for the new page order.

    pageDimensionsMap.clear(); // Clear old stale data
    standardizedPages.forEach((page) => {
        if (page.width && page.height && page.pageIndex != null) {
            pageDimensionsMap.set(page.pageIndex, { width: page.width, height: page.height });
        }
    });
    console.log(`✅ [DIMENSIONS REBUILD] Map refreshed for ${pageDimensionsMap.size} re-indexed pages.`);
    // =============================================================================
    // ===============================================================================
    // =====================================================================================

    // NEW: Extract dominant paper hint for consistent detection in mixed mode
    let dominantPaperHint: string | null = null;
    const paperCounts = new Map<string, number>();
    detectionResults.forEach(res => {
        if (res.detectionResult?.found && res.detectionResult?.match?.paperTitle) {
            const title = res.detectionResult.match.paperTitle;
            paperCounts.set(title, (paperCounts.get(title) || 0) + 1);
        }
    });

    let maxCount = 0;
    paperCounts.forEach((count, title) => {
        if (count > maxCount) {
            maxCount = count;
            dominantPaperHint = title;
        }
    });

    if (dominantPaperHint) {
        // console.log(`📍 [PIPELINE] Detected consensus paper: "${dominantPaperHint}". Will use as hint for question-only pages.`);
    }

    // [LOG MOVED] Detection statistics are now logged BEFORE re-indexing for better clarity.

    // Warn if suspected missing paper in database
    const detectionRate = detectionStats.totalQuestions > 0
        ? (detectionStats.detected / detectionStats.totalQuestions) * 100
        : 0;
    if (!shouldSkipDbDetectionForAnswerOnly && detectionRate < 20 && detectionStats.totalQuestions > 5) {
        console.log(`\n⚠️  \x1b[33m[WARNING] Suspected Missing Exam Paper in Database\x1b[0m`);
        console.log(`   Detection rate is very low (${detectionRate.toFixed(0)}%).`);
        console.log(`   This usually indicates that the exam paper is not in the database.`);
        console.log(`   Please verify that the correct paper is uploaded to Firestore.\n`);
    }

    // 🔍 DEBUG PROBE for Merge Mismatch
    allPagesOcrData.forEach(page => {
        const matches = allClassificationResults.filter(r => r.pageIndex === page.pageIndex);
        if (matches.length === 0) {
            console.error(`❌ [ZONE CRITICAL] Merge Mismatch! OCR Page ${page.pageIndex} has NO matching Classification Result.`);
            console.log(`   - OCR Index: ${page.pageIndex}`);
            console.log(`   - Available Class Indices: ${allClassificationResults.map(c => c.pageIndex).join(', ')}`);
        } else {
            // console.log(`✅ [ZONE OK] Page ${page.pageIndex} merged with ${matches.length} classification results.`);
        }
    });

    progressCallback(createProgressData(4, `Detected ${markingSchemesMap.size} question scheme(s).`, MULTI_IMAGE_STEPS));
    // ========================== END: ADD QUESTION DETECTION STAGE ==========================

    Object.assign(ctx, {
        actualModel, totalLLMTokens, inputMarkingScheme, subjectProfile, subjectGate, coverMeta,
        standardizedPages, allPagesOcrData, allClassificationResults, classificationResult,
        individualQuestions, pageDimensionsMap,
        markingSchemesMap, detectionResults, pageSortMap, oldToNewIndex, dominantPaperHint
    });
    return {};
}
