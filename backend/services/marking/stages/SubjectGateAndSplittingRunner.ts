import { ImageUtils } from '../../../utils/ImageUtils.js';
import { MarkingPersistenceService } from '../MarkingPersistenceService.js';
import { isRecognizedAcademicSubject, type PageLayoutType } from '../ImageGeometryService.js';
import { filterAcademicUnsupportedPages, extractDistinctUnsupportedSubjects, findDistinctFullPaperCodes, lookupCatalogedOfficialSchemeIfEligible, rescueMinorityUnsupportedPagesInSupportedBatch, shouldRunUserCreditGate } from '../PreFlightRules.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { UserFacingError } from '../../../utils/UserFacingError.js';
import type { MarkingSessionContext } from '../../../types/sessionManagement.js';
import { formatRejectionTitle } from '../../../utils/TextNormalizationUtils.js';
import { checkCredits } from '../../creditService.js';
import { AdminAlertService } from '../../AdminAlertService.js';
import type { StandardizedPage } from '../../../types/markingRouter.js';
import { PaperSplitterService } from '../PaperSplitterService.js';
import { resolveUploadInstructionIntent, type UploadIntentGeometrySummary } from '../MarkingScopeUtils.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { ChatContextBuilder } from '../ChatContextBuilder.js';
import { createAIMessage } from '../../../utils/messageUtils.js';
import { computeGeoSubjectVote } from './IntakePreFlightStage.js';
import { MULTI_IMAGE_STEPS, getRealModelName, getRealApiName, formatMarkSchemeRequiredMessage, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';
import { refineMarkingPolicyWithIntent } from './PolicyCompiler.js';
import { emitEarlyExit } from './PipelineExitService.js';
import { MarkingPromptService } from '../MarkingPromptService.js';
import { assertNoEarlyMultiCoverPdf, buildDetectedPaperGroupsHelper, buildFreePageLimitExceededMessage, buildOverdraftLimitExceededMessage } from './PipelineQuotaHelpers.js';
import { resolveArtifactForFile } from './DocumentIngestor.js';

export function shouldSkipOcrVariantPreprocessing(params: {
    hasAnyHandwritingInDoc: boolean;
    geo: { has_handwriting?: boolean; is_marking_scheme?: boolean; is_two_page_spread?: boolean } | null | undefined;
    isBornDigitalPdfPage: boolean;
}): boolean {
    return Boolean(
        params.isBornDigitalPdfPage &&
        params.hasAnyHandwritingInDoc &&
        params.geo &&
        params.geo.has_handwriting === false &&
        !params.geo.is_marking_scheme &&
        !params.geo.is_two_page_spread
    );
}

export function syncSinglePaperBucketState<TStd, TLight, TGeo>(params: {
    standardizedPages: TStd[];
    lightweightPages: TLight[];
    geometryResults: TGeo[];
    interceptedSchemeImages: string[];
    paperBuckets: Array<{
        standardizedPages: TStd[];
        lightweightPages: TLight[];
        geometryResults: TGeo[];
        interceptedSchemeImages?: string[];
    }>;
}): {
    standardizedPages: TStd[];
    lightweightPages: TLight[];
    geometryResults: TGeo[];
    interceptedSchemeImages: string[];
} {
    const { paperBuckets } = params;
    if (!Array.isArray(paperBuckets) || paperBuckets.length !== 1) {
        return {
            standardizedPages: params.standardizedPages,
            lightweightPages: params.lightweightPages,
            geometryResults: params.geometryResults,
            interceptedSchemeImages: params.interceptedSchemeImages,
        };
    }
    const bucket = paperBuckets[0];
    return {
        standardizedPages: bucket.standardizedPages,
        lightweightPages: bucket.lightweightPages,
        geometryResults: bucket.geometryResults,
        interceptedSchemeImages: Array.isArray(bucket.interceptedSchemeImages)
            ? bucket.interceptedSchemeImages
            : params.interceptedSchemeImages,
    };
}

export async function runSubjectGateAndSplittingStage(ctx: PipelineExecutionContext): Promise<StageRunnerOutcome> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, logStep,
        userId, isAuthenticated, model, subject, level, examBoard, paper, year, season, inputQuestionNumber,
        inputMarkingScheme, userConfirmedPaper, preInspectRejected, preInspectReuse, preInspectDbCandidate,
        inputMarkingSchemeCameFromDb, selectedTier, debugClassification,
        isPdf, isMultiplePdfs, isSingleImage, isMultipleImages, isMixedUpload, inputType,
        userPlan, isFreeUser, isProOrUltra, MAX_PAGES_LIMIT, MAX_FREE_PAGES, MAX_RAW_COMBINED_PAGES, effectiveMaxPages,
        buildRawCombinedLimitError, pdfMaxPagesOption, getPageLimitErrorMessage, preFlightBucket,
        standardizedPages, lightweightPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta,
        isUserSelectedPageChunk, pagesEjected, preUploadedOriginalFilesPromise, allPagesOcrData, markingTasks,
        pdfContext, pageDimensionsMap, earlyPrunedPdfMarkingScope, resolvedLlmMarkingScope, sseThumbnailCache,
        isExplicitMarkSchemePdfFile, deferredSchemePdfFiles, deferVisionUntilAfterPageGate, runVisionOrientationOnPages,
        logGeometryComplete, newStandardizedPages, newLightweightPages, newGeometryResults,
        disableDuplicateQuestionScoping, lastRejectionReason, isPageLandscape, documentLayoutPolicy, isMajoritySpreadBatch,
        freeTierPartialMarkingInfo
    } = ctx;
    let hasUploadedMarkingScheme =
        deferredSchemePdfFiles.length > 0 ||
        geometryResults.some(g => g?.is_marking_scheme === true) ||
        Boolean(options.markingScheme);
    let bypassDuplicateQuestionGuard = Boolean(
        (options as any).bypassDuplicateQuestionGuard ||
        req.body?.bypassDuplicateQuestionGuard === true ||
        req.body?.bypassDuplicateQuestionGuard === 'true'
    );

    if (!preFlightBucket) {
    // 🛡️ [BYOMS DETECTION & DOCUMENT-LEVEL SUBJECT CONSENSUS]:
    // Check if any uploaded page in the batch is a Marking Scheme (or if a custom marking scheme was provided).
    // When a Marking Scheme is present, Universal BYOMS mode is enabled for any academic subject!
    let allowGenericSubject = Boolean(
        options.allowGenericSubjectMarking ||
        req.body?.allowGenericSubjectMarking === true ||
        req.body?.allowGenericSubjectMarking === 'true'
    );

    hasUploadedMarkingScheme =
        deferredSchemePdfFiles.length > 0 ||
        geometryResults.some(g => g?.is_marking_scheme === true) ||
        Boolean(options.markingScheme);

    const isMultiPageUpload = standardizedPages.length >= 2;
    const minorityRescue = (!hasUploadedMarkingScheme && !allowGenericSubject && isMultiPageUpload)
        ? rescueMinorityUnsupportedPagesInSupportedBatch(geometryResults)
        : { rescuedCount: 0 };
    if (minorityRescue.rescuedCount > 0) {
        console.log(
            `🛡️ [SUBJECT CONSENSUS RESCUE] Rescued ${minorityRescue.rescuedCount} minority non-Maths/English page(s) to match batch consensus subject "${minorityRescue.dominantSupportedSubject}".`
        );
    }
    const unsupportedPageResults = filterAcademicUnsupportedPages(geometryResults);
    const nonSchemePageCount = Math.max(1, geometryResults.filter(g => !g?.is_marking_scheme).length);
    const unsupportedRatio = unsupportedPageResults.length / nonSchemePageCount;

    const distinctUnsupportedSubjects = extractDistinctUnsupportedSubjects(unsupportedPageResults);

    // 📚 [PRE-INSPECT V2 & AUTO-CATALOGED OFFICIAL SCHEME LOOKUP] (shared DRY rule via PreFlightRules.ts):
    const studentPdfCount = files.filter(
        f => f?.mimetype === 'application/pdf' && !isExplicitMarkSchemePdfFile(f) && (f as any)._documentRole !== 'examiner_report'
    ).length;
    const nonSchemePaperCodes = findDistinctFullPaperCodes(
        geometryResults.filter(g => g && !g.is_marking_scheme).map(g => g?.paper_code_hint)
    );
    const isSingleUnsupportedPaper =
        distinctUnsupportedSubjects.length <= 1 ||
        (studentPdfCount <= 1 && nonSchemePaperCodes.length === 1);
    if (!hasUploadedMarkingScheme && userConfirmedPaper?.paperCode) {
        try {
            const { MarkingSchemeParserService } = await import('../MarkingSchemeParserService.js');
            const confirmedScheme = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
                userConfirmedPaper.paperCode,
                userConfirmedPaper.subject,
                userConfirmedPaper.examSeries,
                { requireExplicitSeriesIfAmbiguous: false }
            );
            preInspectDbCandidate = {
                source: 'user_confirmed',
                paper: userConfirmedPaper,
                scheme: confirmedScheme || undefined
            };
            if (confirmedScheme && unsupportedPageResults.length > 0) {
                inputMarkingScheme = confirmedScheme;
                hasUploadedMarkingScheme = true;
                inputMarkingSchemeCameFromDb = true;
                console.log(
                    `✅ [USER-CONFIRMED PAPER] Resolved DB scheme for "${userConfirmedPaper.paperCode}" (${userConfirmedPaper.examSeries || 'N/A'})`
                );
            }
        } catch {
            // Non-fatal: continue to normal lookup
        }
    } else if (!hasUploadedMarkingScheme && !preInspectRejected && preInspectReuse.matchedPaper) {
        preInspectDbCandidate = {
            source: 'pre_inspect',
            paper: preInspectReuse.matchedPaper,
            scheme: preInspectReuse.catalogedScheme || undefined
        };
        if (preInspectReuse.catalogedScheme && unsupportedPageResults.length > 0 && isSingleUnsupportedPaper && studentPdfCount <= 1) {
            inputMarkingScheme = preInspectReuse.catalogedScheme;
            hasUploadedMarkingScheme = true;
            inputMarkingSchemeCameFromDb = true;
            console.log(
                `♻️ [PRE-INSPECT SCHEME REUSE] Reusing official ${preInspectReuse.matchedPaper.subject || 'DB'} marking scheme for "${preInspectReuse.matchedPaper.paperCode}" (${preInspectReuse.matchedPaper.examSeries || 'N/A'}) — skipped duplicate DB lookup!`
            );
        }
    }

    if (!hasUploadedMarkingScheme && !preInspectRejected && unsupportedPageResults.length > 0 && isSingleUnsupportedPaper && studentPdfCount <= 1) {
        const { catalogedScheme, skippedUnofficial } = await lookupCatalogedOfficialSchemeIfEligible({
            geometryResults,
            unsupportedPages: unsupportedPageResults,
            distinctUnsupportedSubjects,
            customText: options.customText,
            fileNames: files.map((f) => f?.originalname || '').filter(Boolean)
        });
        if (skippedUnofficial) {
            console.log(
                `🛡️ [AUTO-CATALOG SCHEME] Skipped official DB scheme lookup — uploaded document contains unofficial/practice paper indicators.`
            );
        } else if (catalogedScheme) {
            inputMarkingScheme = catalogedScheme;
            hasUploadedMarkingScheme = true;
            inputMarkingSchemeCameFromDb = true;
            preInspectDbCandidate = {
                source: 'auto_catalog',
                paper: {
                    board: catalogedScheme.examDetails?.board,
                    paperCode: catalogedScheme.examDetails?.paperCode || catalogedScheme.examDetails?.paper,
                    examSeries: catalogedScheme.examDetails?.exam_series || catalogedScheme.examDetails?.date,
                    subject: catalogedScheme.examDetails?.subject,
                },
                scheme: catalogedScheme
            };
            const primarySubjName = distinctUnsupportedSubjects[0] || unsupportedPageResults[0]?.unsupported_subject_name || undefined;
            console.log(
                `📚 [AUTO-CATALOG SCHEME] Found official ${catalogedScheme.examDetails?.subject || primarySubjName} marking scheme in DB for "${catalogedScheme.examDetails?.paperCode}" (${catalogedScheme.examDetails?.exam_series || 'N/A'})! Grading automatically without requiring user mark scheme upload.`
            );
        }
    }

    // Standardized all-subject flow: if no user-attached or DB-cataloged official mark scheme was found
    // for recognized academic subjects (e.g. English Literature, Sciences, Humanities), automatically enable
    // General AI Rubric instead of rejecting and asking the user to click again.
    if (!hasUploadedMarkingScheme && !allowGenericSubject && unsupportedPageResults.length > 0) {
        allowGenericSubject = true;
        console.log(
            `🤖 [AUTO-GENERIC SCHEME] No official mark scheme attached or found in DB for ${distinctUnsupportedSubjects.join(' & ') || 'this subject'}. Auto-enabling General Marking Scheme for ${unsupportedPageResults.length} page(s).`
        );
    }

    if (allowGenericSubject && unsupportedPageResults.length > 0) {
        const primarySubjName = unsupportedPageResults[0]?.unsupported_subject_name || undefined;
        if (!options.subject && primarySubjName && distinctUnsupportedSubjects.length <= 1) {
            options.subject = primarySubjName;
        }
        geometryResults.forEach(g => {
            if (g && (g.detected_subject === 'UNSUPPORTED_SUBJECT' || g.detected_subject === 'ENGLISH_LITERATURE')) {
                g.is_supported_doc = true;
            }
        });
        console.log(
            `🤖 [GENERIC SUBJECT MODE] User opted into AI marking with general marking scheme (${distinctUnsupportedSubjects.join(' & ') || options.subject || 'General'}) without an official scheme. Unblocking ${unsupportedPageResults.length} page(s)...`
        );
    }

    // 🧠 [LLM UPLOAD INSTRUCTION INTENT & PRE-CHECK PAUSE]:
    // Interpret natural student instructions (e.g. "check hand written only", "first confirm if u can see the handwriting",
    // "only mark the questions I answered", "I skipped question 5 except for the first part") using a fast structured LLM call + deterministic fallback.
    // Also recover any pre-marking text instructions sent by the student earlier in the same session (e.g. between uploading
    // their paper and attaching the mark scheme) when the current upload has no explicit instruction or only a system wrapper.
    const bypassPreCheckPause = Boolean(
        (options as any).bypassPreCheckPause ||
        req.body?.bypassPreCheckPause === true ||
        req.body?.bypassPreCheckPause === 'true'
    );
    let effectiveIntentCustomText = (options.customText || '').trim();
    let effectiveBypassPreCheckPause = bypassPreCheckPause;
    const isSystemOrEmptyCustomText =
        !effectiveIntentCustomText ||
        /^(?:attached\s+marking\s+scheme|marking\s+with\s+ai|grading\s+|retrying\s+upload|mark\s+paper\s+anyway|i\s+have\s+uploaded\s+\d+\s+file)/i.test(effectiveIntentCustomText);

    if (!preFlightBucket && isSystemOrEmptyCustomText && options.sessionId && !String(options.sessionId).startsWith('temp-')) {
        try {
            const { FirestoreService } = await import('../../firestoreService.js');
            const existingSessionForInstructions = await FirestoreService.getUnifiedSession(options.sessionId);
            const sessionMsgs = Array.isArray(existingSessionForInstructions?.messages)
                ? existingSessionForInstructions!.messages
                : [];
            const hasAlreadyMarked = sessionMsgs.some((m: any) => m?.role === 'assistant' && Boolean(m?.markingContext));
            if (!hasAlreadyMarked && sessionMsgs.length > 0) {
                // Recover prior pre-marking user instructions (including substantive original file-upload messages)
                const priorChatInstructions = sessionMsgs
                    .filter((m: any) =>
                        m?.role === 'user' &&
                        typeof m.content === 'string' &&
                        m.content.trim().length >= 5 &&
                        !/^(?:attached\s+(?:marking\s+scheme|student\s+paper)|marking\s+with\s+ai|grading\s+|retrying\s+upload|mark\s+paper\s+anyway|i\s+have\s+uploaded\s+\d+\s+file|uploaded\s+document\s+for\s+(?:analysis|marking)|i\s+have\s+a\s+question\s+about\s+this\s+image)/i.test(m.content.trim())
                    )
                    .map((m: any) => m.content.trim());

                if (priorChatInstructions.length > 0) {
                    effectiveIntentCustomText = priorChatInstructions.join('\n');
                    // Also keep carried-forward instruction on options.customText so downstream marking/summary sees it
                    if (isSystemOrEmptyCustomText) {
                        options.customText = effectiveIntentCustomText;
                    }
                    // Do not pause again for pre-check when the user is now submitting the mark scheme / starting grading
                    effectiveBypassPreCheckPause = true;
                    console.log(`🧠 [SESSION-INSTRUCTIONS] Carrying forward ${priorChatInstructions.length} prior pre-marking instruction(s) from session ${options.sessionId} into grading scope.`);
                }
            }
        } catch (instErr) {
            console.warn('⚠️ [SESSION-INSTRUCTIONS] Failed to read prior session chat instructions:', instErr instanceof Error ? instErr.message : String(instErr));
        }
    }

    if (!preFlightBucket && effectiveIntentCustomText.length >= 3) {
        const nonSchemeGeoEntries = geometryResults
            .map((g, idx) => ({ g, oneBasedPage: idx + 1 }))
            .filter(({ g }) => Boolean(g && !g.is_marking_scheme && g.is_acceptable_quality !== false));
        const schemeGeoEntries = geometryResults
            .map((g, idx) => ({ g, oneBasedPage: idx + 1 }))
            .filter(({ g }) => Boolean(g && g.is_marking_scheme && g.is_acceptable_quality !== false));
        const handwrittenPages = nonSchemeGeoEntries
            .filter(({ g }) => g?.has_handwriting === true)
            .map(({ oneBasedPage }) => oneBasedPage);
        const geoSourceForHints = nonSchemeGeoEntries.length > 0 ? nonSchemeGeoEntries : schemeGeoEntries;
        const detectedSubjLabel = distinctUnsupportedSubjects.length > 0
            ? distinctUnsupportedSubjects.join(' & ')
            : (geoSourceForHints.some(({ g }) => g?.detected_subject === 'ENGLISH_LITERATURE')
                ? 'English Literature'
                : (geoSourceForHints.some(({ g }) => g?.detected_subject === 'ENGLISH_LANGUAGE')
                    ? 'GCSE English Language'
                    : 'Mathematics'));
        const detectedCodeHint = geoSourceForHints.map(({ g }) => g?.paper_code_hint).find(Boolean);
        const detectedBoardHint = geoSourceForHints.map(({ g }) => g?.exam_board).find(Boolean);
        const requiresExternalMs = unsupportedPageResults.length > 0 && !hasUploadedMarkingScheme && !allowGenericSubject;

        const geoIntentSummary: UploadIntentGeometrySummary = {
            totalPages: nonSchemeGeoEntries.length || standardizedPages.length,
            handwrittenPageCount: handwrittenPages.length,
            handwrittenOneBasedPages: handwrittenPages,
            acceptableQualityPageCount: nonSchemeGeoEntries.length,
            detectedSubjectName: detectedSubjLabel,
            paperCodeHint: detectedCodeHint,
            examBoardHint: detectedBoardHint,
            fileNames: files.map(f => f?.originalname || '').filter(Boolean),
            hasUploadedMarkingScheme,
            requiresExternalMarkingScheme: requiresExternalMs
        };

        const intentResult = await resolveUploadInstructionIntent({
            customText: effectiveIntentCustomText,
            geometrySummary: geoIntentSummary,
            bypassPreCheckPause: effectiveBypassPreCheckPause,
            tracker: usageTracker
        });

        if (intentResult.scope) {
            resolvedLlmMarkingScope = intentResult.scope;
            console.log(`🧠 [INTENT-SCOPE] Resolved marking scope from instruction: ${intentResult.scope.label} (type=${intentResult.scope.type})`);
        }
        if (ctx.markingPolicy) {
            ctx.markingPolicy = refineMarkingPolicyWithIntent(ctx.markingPolicy, {
                scope: intentResult.scope,
                profile: intentResult.profile
            });
            ctx.userInstructionProfile = ctx.markingPolicy.profile;
        } else if (intentResult.profile) {
            ctx.userInstructionProfile = intentResult.profile;
        }

        if (intentResult.action === 'PAUSE_FOR_CHECK' && intentResult.checkReply) {
            console.log(`⏸️ [PRE-CHECK PAUSE] User instruction requested pre-marking check (${intentResult.checkType || 'HANDWRITING_READABILITY'}). Pausing before OCR/Marking with 0 credits charged.`);
            progressCallback(createProgressData(2, 'Handwriting & file check complete.', MULTI_IMAGE_STEPS));

            const preCheckInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                geometryResults,
                standardizedPages,
                interceptedSchemeMeta,
                files
            });
            ctx.actualModel = actualModel;
            ctx.totalLLMTokens = totalLLMTokens;
            return await emitEarlyExit({
                ctx,
                mode: 'Question',
                aiContent: intentResult.checkReply,
                userContent: options.customText,
                globalQuestionText: options.customText || (files && files[0] ? files[0].originalname : 'File Check'),
                warning: 'CONTENT_REJECTED',
                mathpixCallCount: 0,
                includePdfContextFlat: true,
                aiMessageFields: {
                    isPreCheckPause: true,
                    detectedSubjectName: detectedSubjLabel,
                    hasDetectedHandwriting: handwrittenPages.length > 0,
                    handwrittenPageCount: handwrittenPages.length,
                    uploadedPageCount: geoIntentSummary.totalPages,
                    ...(detectedCodeHint ? { paperCodeHint: detectedCodeHint } : {}),
                    ...(requiresExternalMs ? { requiresMarkingScheme: true } : { canStartMarkingFromPreCheck: true }),
                    ...(preCheckInspection ? { uploadedFileInspection: preCheckInspection } : {})
                },
                extraOutputFields: {
                    requiresMarkingScheme: requiresExternalMs,
                    canStartMarkingFromPreCheck: !requiresExternalMs
                }
            });
        }

        // 📝 [TYPED ANSWER + PRINTED QUESTION OR MARK SCHEME IMAGE]:
        // When the uploaded image(s) are printed question sheet(s) or mark scheme/rubric screenshot(s)
        // with 0 handwritten pages AND the student typed/pasted their own answer directly in `customText`,
        // grade their typed answer directly using the uploaded image(s) as visual context.
        const hasPrintedQuestionImage = nonSchemeGeoEntries.some(({ g }) => g?.has_printed_questions === true);
        const isTypedAnswerWithQuestionImage =
            hasPrintedQuestionImage &&
            nonSchemeGeoEntries.some(({ g }) => g?.detected_subject !== 'NON_ACADEMIC');
        const isTypedAnswerWithSchemeOnly =
            schemeGeoEntries.length > 0 &&
            nonSchemeGeoEntries.length === 0;
        if (
            intentResult.containsTypedAnswer &&
            handwrittenPages.length === 0 &&
            (isTypedAnswerWithQuestionImage || isTypedAnswerWithSchemeOnly)
        ) {
            console.log(
                `📝 [TYPED ANSWER + ${isTypedAnswerWithSchemeOnly ? 'MARK SCHEME' : 'QUESTION'} IMAGE] Detected typed student answer in customText alongside ${nonSchemeGeoEntries.length} printed question page(s) and ${schemeGeoEntries.length} mark scheme page(s) (0 handwritten pages). Grading typed answer directly with visual context.`
            );
            progressCallback(createProgressData(6, 'Grading your typed answer...', MULTI_IMAGE_STEPS));

            const questionRefImages = nonSchemeGeoEntries
                .slice(0, 4)
                .map(({ oneBasedPage }) => {
                    const idx = oneBasedPage - 1;
                    return lightweightPages[idx]?.imageData || standardizedPages[idx]?.imageData;
                })
                .filter((img): img is string => typeof img === 'string' && img.length > 0);
            const schemeRefImages = schemeGeoEntries
                .slice(0, 4)
                .map(({ oneBasedPage }) => {
                    const idx = oneBasedPage - 1;
                    return standardizedPages[idx]?.imageData || lightweightPages[idx]?.imageData;
                })
                .filter((img): img is string => typeof img === 'string' && img.length > 0);
            const referenceImages = [...questionRefImages, ...schemeRefImages];

            const { ModelProvider } = await import('../../../utils/ModelProvider.js');
            const schemeInstruction = schemeRefImages.length > 0
                ? `2. The student also attached an official mark scheme (${schemeRefImages.length} image(s) after the question image(s)). Grade the student's **typed answer** strictly against the exact Assessment Objectives (AOs), mark allocations, and level descriptors shown in the attached mark scheme.\n`
                : `2. Grade the student's **typed answer** fairly and accurately using the appropriate qualification / exam board marking scheme (e.g. SQA National 5, GCSE, IGCSE, A-Level) and any mark allocation stated by the student or shown on the paper (e.g. /6).\n`;
            const typedInstructionPolicyBlock = MarkingPromptService.formatStudentInstruction(effectiveIntentCustomText, {
                profile: ctx.userInstructionProfile || ctx.markingPolicy?.profile || null
            });
            const typedMarkingSystemPrompt = (isTypedAnswerWithSchemeOnly
                ? (
                    `You are an expert exam marker and tutor. The student has uploaded marking scheme image(s) (with no handwritten script on the image) and typed or pasted their written response in the message.\n\n` +
                    `YOUR TASK:\n` +
                    `1. Read the attached marking scheme image(s) carefully (exam board, subject, Assessment Objectives, Level/Band descriptors, and mark allocations).\n` +
                    `2. Evaluate the student's **typed/pasted response** strictly against those exact criteria and Assessment Objectives.\n` +
                    `3. State an **estimated Level / Band and mark** prominently (if the student only submitted a single paragraph rather than a full essay, state clearly that it is an estimate based on the submitted paragraph if representative of a full response).\n` +
                    `4. Highlight strengths and specific technical, analytical, or structural errors with exact quotes from the student's response.\n` +
                    `5. Give concise, actionable advice to reach the next Level / Band.\n` +
                    `6. Format your response in clean, scannable Markdown. Do NOT claim you cannot see the mark scheme images and do NOT complain that the uploaded image has no handwriting.`
                )
                : (
                    `You are an expert exam marker and tutor. The student has uploaded a printed question sheet/source image (with no handwritten work on the image) and typed their own answer in the message.\n\n` +
                    `YOUR TASK:\n` +
                    `1. Identify the exact question the student is answering from their message and the attached question image(s).\n` +
                    schemeInstruction +
                    `3. Clearly evaluate **each point/reason** the student wrote (indicating clearly which points earn a mark ✅ and which are too vague, repetitive, or incorrect ❌).\n` +
                    `4. State the **final score** prominently (e.g. **Score: 3 / 6**), acknowledging if the student intentionally only wrote partial points.\n` +
                    `5. Give concise, actionable advice and concrete examples of additional valid points needed to reach full marks.\n` +
                    `6. Format your response in clean, scannable Markdown. Do NOT ask the student about handwriting readability or complain that the uploaded image has no handwriting.`
                )) + typedInstructionPolicyBlock;

            const subjectContextLine = [
                detectedBoardHint ? `Exam Board: ${detectedBoardHint}` : '',
                detectedSubjLabel ? `Subject: ${detectedSubjLabel}` : '',
                detectedCodeHint ? `Paper: ${detectedCodeHint}` : ''
            ].filter(Boolean).join(' | ');

            const typedMarkingUserPrompt =
                (subjectContextLine ? `Detected Context: ${subjectContextLine}\n\n` : '') +
                `Student Message (Question & Typed Answer):\n${effectiveIntentCustomText}`;

            const gradedRes = referenceImages.length > 0
                ? await ModelProvider.callGeminiChat(
                    typedMarkingSystemPrompt,
                    typedMarkingUserPrompt,
                    referenceImages,
                    actualModel as any,
                    false,
                    usageTracker,
                    'marking'
                )
                : await ModelProvider.callGeminiText(
                    typedMarkingSystemPrompt,
                    typedMarkingUserPrompt,
                    actualModel as any,
                    false,
                    usageTracker,
                    'marking'
                );

            const gradedMarkdown = (gradedRes.content || '').trim();
            if (gradedMarkdown.length > 0) {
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
                        content: options.customText,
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
                    content: gradedMarkdown,
                    messageId: req.body?.aiMessageId
                });
                aiMessage.detectedSubjectName = detectedSubjLabel;
                if (detectedCodeHint) {
                    aiMessage.paperCodeHint = detectedCodeHint;
                }
                const typedInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                    geometryResults,
                    standardizedPages,
                    interceptedSchemeMeta,
                    files
                });
                if (typedInspection) {
                    aiMessage.uploadedFileInspection = typedInspection;
                }

                const markingContext: MarkingSessionContext = {
                    req,
                    submissionId,
                    startTime,
                    userMessage,
                    aiMessage,
                    questionDetection: options.markingScheme,
                    globalQuestionText: options.customText || (files && files[0] ? files[0].originalname : 'Typed Answer Marking'),
                    mode: 'Question',
                    allQuestionResults: [],
                    files,
                    usageTokens: usageTracker.getTotalTokens(),
                    apiRequests: usageTracker.getTotalRequests(),
                    model: actualModel,
                    mathpixCallCount: 0,
                    totalCost: usageTracker.calculateCost(actualModel).total,
                    detectionResults: []
                };

                const sessionResult = await SessionManagementService.persistMarkingSession(markingContext);
                const finalOutput = {
                    success: true,
                    submissionId,
                    mode: 'Question',
                    sessionId: sessionResult.sessionId,
                    sessionTitle: sessionResult.sessionTitle,
                    unifiedSession: sessionResult.unifiedSession,
                    aiMessage,
                    annotatedOutput: [],
                    results: [],
                    processingStats: {
                        totalLLMTokens: usageTracker.getTotalTokens(),
                        mathpixCalls: 0
                    },
                    ...(pdfContext && {
                        originalFileType: pdfContext.originalFileType,
                        originalPdfLink: pdfContext.originalPdfLink,
                        originalPdfDataUrl: pdfContext.originalPdfDataUrl,
                        originalFileName: pdfContext.originalFileName,
                        ...(pdfContext.pdfContexts && {
                            pdfContexts: pdfContext.pdfContexts
                        })
                    })
                };

                progressCallback({ type: 'complete', result: finalOutput });
                ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens;
                return { earlyReturn: finalOutput };
            }
        }
    }

    if (!hasUploadedMarkingScheme && !allowGenericSubject && isMultiPageUpload && (unsupportedPageResults.length >= 2 || unsupportedRatio >= 0.4)) {
        const primaryUnsupported = unsupportedPageResults.find(g => g.rejection_reason && g.rejection_reason.trim()) || unsupportedPageResults[0];
        const combinedSubjLabel = distinctUnsupportedSubjects.join(' & ');
        const consensusRejectionReason = distinctUnsupportedSubjects.length > 1
            ? `Unsupported subjects (${combinedSubjLabel}): Marking schemes required for these subjects.`
            : (primaryUnsupported?.rejection_reason ||
                'The uploaded document belongs to an unsupported subject (e.g. Sciences, Humanities, or English Literature). AI Marking currently supports GCSE & A-Level Mathematics and GCSE English Language with official mark schemes and grade boundaries.');

        console.log(
            `🛡️ [SUBJECT CONSENSUS] Multi-page document consensus triggered (${unsupportedPageResults.length}/${standardizedPages.length} pages flagged as unsupported). Marking entire upload as unsupported: "${consensusRejectionReason}"`
        );

        geometryResults.forEach(g => {
            if (g && !g.is_marking_scheme) {
                g.is_supported_doc = false;
                g.rejection_reason = consensusRejectionReason;
                if (primaryUnsupported?.detected_subject && !g.detected_subject) {
                    g.detected_subject = primaryUnsupported.detected_subject;
                }
                if (primaryUnsupported?.unsupported_subject_name && !g.unsupported_subject_name) {
                    g.unsupported_subject_name = primaryUnsupported.unsupported_subject_name;
                }
            }
        });
        lastRejectionReason = consensusRejectionReason;
    } else if ((hasUploadedMarkingScheme || allowGenericSubject) && unsupportedPageResults.length > 0) {
        console.log(
            `🛡️ [${hasUploadedMarkingScheme ? 'BYOMS' : 'GENERIC SUBJECT'} MODE] ${hasUploadedMarkingScheme ? 'Uploaded Marking Scheme' : 'General Marking Scheme'} enabled alongside ${unsupportedPageResults.length} non-Maths/English page(s). Enabling Universal Subject Marking!`
        );
    }

    for (let i = 0; i < standardizedPages.length; i++) {
        const stdPage = standardizedPages[i];
        const lightPage = lightweightPages[i];
        const geo = geometryResults[i];

        // 1. Always drop unreadable / non-educational junk pages
        if (!geo.is_acceptable_quality) {
            lastRejectionReason = geo.rejection_reason || lastRejectionReason;
            const evidence = geo.evidence_text_snippet ? `\n   📄 Evidence: "${geo.evidence_text_snippet}"` : "";
            console.warn(`⚠️ [GEOMETRY] Dropping Page ${stdPage.pageIndex + 1} (quality check): ${lastRejectionReason}${evidence}`);
            continue;
        }

        // 2. 🛡️ THE INTERCEPTOR: Always eject marking scheme pages BEFORE subject rejection
        if (geo.is_marking_scheme) {
            console.log(`📄 [INTERCEPTOR] Page ${stdPage.pageIndex} is a Marking Scheme`);
            pagesEjected = true;
            interceptedSchemeImages.push(stdPage.imageData);
            interceptedSchemeMeta.push({
                imageData: stdPage.imageData,
                sourceIndex: (stdPage as any)._sourceIndex ?? (stdPage as any)._fileIndex,
                rawPageIndex: (stdPage as any)._rawPageIndex ?? stdPage.pageIndex,
                originalFileName: stdPage.originalFileName,
                paperCodeHint: geo.paper_code_hint || undefined,
                evidenceText: geo.evidence_text_snippet || undefined,
                detectedSubject: geo.detected_subject === 'UNSUPPORTED_SUBJECT'
                    ? (geo.unsupported_subject_name || undefined)
                    : geo.detected_subject
            });
            continue; // Skip pushing to student pages (exempt from student page quota)
        }

        // 3. Always drop explicitly non-academic pages (selfies, receipts, parking notices, etc.)
        if (geo.detected_subject === 'NON_ACADEMIC') {
            const rawReason = (geo.rejection_reason || '').trim();
            lastRejectionReason = rawReason || 'Not educational exam content: Please upload an academic exam question or student homework.';
            const evidence = geo.evidence_text_snippet ? `\n   📄 Evidence: "${geo.evidence_text_snippet}"` : "";
            console.warn(`⚠️ [GEOMETRY] Dropping Page ${stdPage.pageIndex + 1} (non-academic): ${lastRejectionReason}${evidence}`);
            continue;
        }

        // 4. Reject other academic subjects ONLY when NO marking scheme was uploaded AND user did not opt into general rubric
        if (geo.is_supported_doc === false && !hasUploadedMarkingScheme && !allowGenericSubject) {
            const rawReason = (geo.rejection_reason || '').trim();
            lastRejectionReason = rawReason || 'A marking scheme is required to grade this subject. Please upload the official marking scheme alongside your question paper or student answers (Maths and English Language can be marked without a marking scheme).';
            
            const reason = lastRejectionReason;
            const evidence = geo.evidence_text_snippet ? `\n   📄 Evidence: "${geo.evidence_text_snippet}"` : "";
            console.warn(`⚠️ [GEOMETRY] Dropping Page ${stdPage.pageIndex + 1} from grading pipeline (detected_subject=${geo.detected_subject || 'unknown'}, unsupported_subject=${geo.unsupported_subject_name || 'N/A'}): ${reason}${evidence}`);
            
            continue; // Gracefully filter out the page until mark scheme is provided
        }

        const isLandscapeAspect = isPageLandscape(stdPage);
        const resolvedLayout: PageLayoutType = documentLayoutPolicy.effectivePageLayouts[i] || '1x1';
        if (geo.is_two_page_spread && !isLandscapeAspect) {
            console.log(
                `🛡️ [GEOMETRY GUARD] Ignoring false-positive 2-page spread on Portrait Page ${stdPage.pageIndex} (${stdPage.width}x${stdPage.height}).`
            );
        }

        // Handle symmetric N-up grid splitting (1x2, 2x1, 2x2)
        if (resolvedLayout === '1x2' || resolvedLayout === '2x1' || resolvedLayout === '2x2') {
            const rows: 1 | 2 = (resolvedLayout === '2x1' || resolvedLayout === '2x2') ? 2 : 1;
            const cols: 1 | 2 = (resolvedLayout === '1x2' || resolvedLayout === '2x2') ? 2 : 1;
            console.log(
                `✂️ [GEOMETRY] Splitting ${resolvedLayout} grid for Page ${stdPage.pageIndex}` +
                `${resolvedLayout === '1x2' && !geo.is_two_page_spread ? ' (Batch Landscape Spread Sweep)' : ''}.`
            );
            const splitTiles = await ImageUtils.splitImageGrid(stdPage.imageData, rows, cols);
            // Drop completely blank split tiles (e.g. empty scanner-bed half of a single-sided sheet in a spread batch),
            // as long as at least one sibling tile has real content.
            const tileBlankChecks = splitTiles.length > 1
                ? await Promise.all(splitTiles.map(tile => ImageUtils.isImageBlank(tile.imageData)))
                : splitTiles.map(() => ({ isBlank: false, inkRatio: 1 }));
            const hasAnyNonBlankTile = tileBlankChecks.some(c => !c.isBlank);
            const activeTileEntries = splitTiles
                .map((tile, tileIdx) => ({ tile, tileIdx, blankCheck: tileBlankChecks[tileIdx] }))
                .filter(({ tileIdx, blankCheck }) => {
                    if (hasAnyNonBlankTile && blankCheck.isBlank) {
                        console.log(
                            `🧹 [GEOMETRY] Dropping blank split tile ${tileIdx + 1}/${splitTiles.length} of Page ${stdPage.pageIndex} (inkRatio=${(blankCheck.inkRatio * 100).toFixed(3)}%).`
                        );
                        return false;
                    }
                    return true;
                });
            // Generate full 800px lightweight copies from each kept split tile (instead of cutting an 800px image into tiny halves/quadrants!)
            const splitLightImages = await Promise.all(
                activeTileEntries.map(({ tile }) => ImageUtils.createLightweightCopy(tile.imageData, 800))
            );

            const rawBookletPage =
                typeof geo?.booklet_page_number === 'number' &&
                geo.booklet_page_number >= 1 &&
                geo.booklet_page_number <= 100
                    ? geo.booklet_page_number
                    : undefined;

            const computeTileBookletPage = (tileIdx: number): number | undefined => {
                if (rawBookletPage === undefined) return undefined;
                if (resolvedLayout === '1x2') {
                    if (rawBookletPage === 1) return tileIdx === 0 ? 1 : 2;
                    if (rawBookletPage % 2 === 0) {
                        // Standard UK exam spread: even page on left (e.g. 36), odd page on right (e.g. 37)
                        return tileIdx === 0 ? rawBookletPage : Math.min(100, rawBookletPage + 1);
                    }
                    // Pre-flight read the right-hand odd page (e.g. 37) -> left half is 36
                    return tileIdx === 0 ? rawBookletPage - 1 : rawBookletPage;
                }
                // For 2x1 and 2x2, increment in reading order (TL -> TR -> BL -> BR)
                return Math.min(100, rawBookletPage + tileIdx);
            };

            activeTileEntries.forEach(({ tile, tileIdx }, keptIdx) => {
                newStandardizedPages.push({
                    ...stdPage,
                    imageData: tile.imageData,
                    width: tile.width || Math.round((stdPage.width || 0) / cols),
                    height: tile.height || Math.round((stdPage.height || 0) / rows)
                });
                newLightweightPages.push({
                    ...lightPage,
                    imageData: splitLightImages[keptIdx],
                    width: Math.round((lightPage.width || 0) / cols),
                    height: Math.round((lightPage.height || 0) / rows)
                });
                newGeometryResults.push({
                    ...geo,
                    page_layout: '1x1',
                    is_two_page_spread: false,
                    is_cover_page: tileIdx === 0 ? geo.is_cover_page : false,
                    booklet_page_number: computeTileBookletPage(tileIdx)
                });
            });
        } else {
            newStandardizedPages.push(stdPage);
            newLightweightPages.push(lightPage);
            newGeometryResults.push(geo);
        }
    }

    // 🛡️ [PURE MARKING SCHEME SWEEP]:
    // If >= 75% of pages from a single multi-page source file (with at least 3 pages) were flagged as a Marking Scheme,
    // any remaining 1-2 pages from that same file are almost certainly diagram/formula pages of the scheme itself
    // that suffered a false negative. Sweep them into interceptedSchemeImages so they aren't graded as student work!
    if (interceptedSchemeImages.length >= 2 && newStandardizedPages.length > 0) {
        const getFileKey = (p: StandardizedPage) => `${(p as any)._sourceIndex ?? 'img'}_${p.originalFileName || 'default'}`;

        const fileStats = new Map<string, { total: number; scheme: number; name: string }>();
        for (let i = 0; i < standardizedPages.length; i++) {
            const key = getFileKey(standardizedPages[i]);
            const stat = fileStats.get(key) || { total: 0, scheme: 0, name: standardizedPages[i].originalFileName || 'default' };
            stat.total++;
            if (geometryResults[i]?.is_marking_scheme) {
                stat.scheme++;
            }
            fileStats.set(key, stat);
        }

        const pureSchemeFileKeys = new Set<string>();
        fileStats.forEach((stat, key) => {
            if (stat.total >= 3 && (stat.scheme / stat.total) >= 0.75) {
                pureSchemeFileKeys.add(key);
                console.log(`🧹 [INTERCEPTOR SWEEP] File "${stat.name}" is ${(stat.scheme / stat.total * 100).toFixed(0)}% Marking Scheme (${stat.scheme}/${stat.total}). Sweeping remaining leaked pages into scheme parser.`);
            }
        });

        if (pureSchemeFileKeys.size > 0) {
            const filteredStd: StandardizedPage[] = [];
            const filteredLight: StandardizedPage[] = [];
            const filteredGeo: any[] = [];
            for (let i = 0; i < newStandardizedPages.length; i++) {
                const page = newStandardizedPages[i];
                if (pureSchemeFileKeys.has(getFileKey(page))) {
                    console.log(`📄 [INTERCEPTOR SWEEP] Ejecting leaked scheme page ${page.pageIndex} from "${page.originalFileName}"`);
                    pagesEjected = true;
                    interceptedSchemeImages.push(page.imageData);
                    const sweptGeo = newGeometryResults[i];
                    interceptedSchemeMeta.push({
                        imageData: page.imageData,
                        sourceIndex: (page as any)._sourceIndex ?? (page as any)._fileIndex,
                        rawPageIndex: (page as any)._rawPageIndex ?? page.pageIndex,
                        originalFileName: page.originalFileName,
                        paperCodeHint: sweptGeo?.paper_code_hint || undefined,
                        evidenceText: sweptGeo?.evidence_text_snippet || undefined,
                        detectedSubject: sweptGeo?.detected_subject === 'UNSUPPORTED_SUBJECT'
                            ? (sweptGeo?.unsupported_subject_name || undefined)
                            : sweptGeo?.detected_subject
                    });
                } else {
                    filteredStd.push(page);
                    filteredLight.push(newLightweightPages[i]);
                    filteredGeo.push(newGeometryResults[i]);
                }
            }
            newStandardizedPages.length = 0;
            newStandardizedPages.push(...filteredStd);
            newLightweightPages.length = 0;
            newLightweightPages.push(...filteredLight);
            newGeometryResults.length = 0;
            newGeometryResults.push(...filteredGeo);
        }
    }

    // If ALL pages were ejected because the user ONLY uploaded a Marking Scheme (no student work or questions):
    // First check if this session already has a cached marked student paper in Firestore — if so, automatically
    // re-mark the cached student work using this uploaded mark scheme instead of rejecting and losing their paper!
    if (newStandardizedPages.length === 0 && interceptedSchemeImages.length > 0) {
        if (options.sessionId && !String(options.sessionId).startsWith('temp-')) {
            try {
                const { getFirestore } = await import('../../../config/firebase.js');
                const db = getFirestore();
                if (db) {
                    const cacheSnap = await db
                        .collection('unifiedSessions')
                        .doc(options.sessionId)
                        .collection('pipelineCache')
                        .doc('latest')
                        .get();
                    if (cacheSnap.exists) {
                        console.log(
                            `♻️ [FOLLOW-UP SCHEME] Mark-scheme-only upload detected on already-marked session ${options.sessionId}. Auto-routing to RemarkPipelineService.`
                        );
                        const { RemarkPipelineService } = await import('../RemarkPipelineService.js');
                        const uploadedSchemeFiles = files
                            .filter((f) => Boolean(f?.buffer))
                            .map((f) => ({
                                originalName: f.originalname || 'marking-scheme.png',
                                mimeType: f.mimetype || 'image/png',
                                base64Data: `data:${f.mimetype || 'image/png'};base64,${f.buffer.toString('base64')}`
                            }));
                        if (uploadedSchemeFiles.length > 0) {
                            const remarkResult = await RemarkPipelineService.executeRemarkPipeline(
                                req,
                                {
                                    sessionId: options.sessionId,
                                    uploadedSchemeFiles,
                                    model,
                                    userId: userId || undefined,
                                    aiMessageId: req.body?.aiMessageId,
                                    customText: options.customText,
                                    explicitMarkSchemeUpload: true
                                },
                                progressCallback,
                                usageTracker
                            );
                            ctx.actualModel = actualModel;
                            ctx.totalLLMTokens = totalLLMTokens;
                            return { earlyReturn: remarkResult };
                        }
                    }
                }
            } catch (autoRemarkErr) {
                console.warn(
                    `⚠️ [FOLLOW-UP SCHEME] Auto-remark fallback failed for session ${options.sessionId}; falling back to standard rejection:`,
                    autoRemarkErr instanceof Error ? autoRemarkErr.message : String(autoRemarkErr)
                );
            }
        }
        lastRejectionReason = 'It looks like you uploaded a Marking Scheme without any exam questions or student answers! Please upload your question paper or handwritten answers along with the marking scheme so I can grade them.';
    }

    // CRITICAL FIX: We MUST re-assign pageIndex = index for ALL files (PDFs and Images).
    // A previous developer incorrectly assumed the frontend uses a native PDF viewer that relies on physical page mapping.
    // In reality, PDFs are rasterized into images and the frontend displays the annotated *images*.
    // If we don't re-index after splitting/ejecting, downstream AI passes collapse duplicate indices, causing a fatal Merge Mismatch.
    standardizedPages = newStandardizedPages.map((page, index) => ({
        ...page,
        pageIndex: index
    }));
    
    lightweightPages = newLightweightPages.map((page, index) => ({
        ...page,
        pageIndex: index
    }));
    if (newStandardizedPages.length > 0) {
        geometryResults = newGeometryResults;
    }

    if (standardizedPages.length === 0) {
        console.log(`⚠️ [PIPELINE] All pages rejected by Geometry check. Short-circuiting gracefully.`);
        progressCallback(createProgressData(2, 'Content rejected by quality inspector.', MULTI_IMAGE_STEPS));

        const academicSubjectPages = geometryResults.filter(
            g => g && g.is_acceptable_quality !== false && g.is_supported_doc === false &&
            g.detected_subject !== 'NON_ACADEMIC' &&
            !/not educational|please upload an academic exam|non-academic/i.test(g.rejection_reason || '') &&
            (g.detected_subject === 'ENGLISH_LITERATURE' ||
             (g.detected_subject === 'UNSUPPORTED_SUBJECT' && isRecognizedAcademicSubject(g.unsupported_subject_name)))
        );
        const academicSubjectGeo = academicSubjectPages[0];

        const nonAcademicPages = geometryResults.filter(g => g && (
            g.detected_subject === 'NON_ACADEMIC' ||
            /not educational|please upload an academic exam|non-academic|invoice|receipt|selfie/i.test(g.rejection_reason || '')
        ));

        // A document is non-educational ONLY when no recognized academic subject pages were detected
        const isNonEducational =
            academicSubjectPages.length === 0 && (
                /not educational|please upload an academic exam|non-academic|invoice|receipt|selfie/i.test(lastRejectionReason) ||
                nonAcademicPages.length > 0
            );

        const isUnsupportedWithoutScheme =
            !isNonEducational &&
            interceptedSchemeImages.length === 0 &&
            Boolean(academicSubjectGeo);

        const detectedAcademicSubjectName = distinctUnsupportedSubjects.length > 1
            ? distinctUnsupportedSubjects.join(' & ')
            : (academicSubjectGeo?.detected_subject === 'ENGLISH_LITERATURE'
                ? 'English Literature'
                : (academicSubjectGeo?.unsupported_subject_name || 'this subject'));

        // Only trigger Admin Alert email when NO marking scheme was uploaded and NOT educational content
        if (interceptedSchemeImages.length === 0 && !isUnsupportedWithoutScheme) {
            void AdminAlertService.notifyCrash('MARKING', req, new Error(lastRejectionReason));
        }

        // If rejected due to an unsupported subject without a marking scheme, guide the user to attach their mark scheme
        const guidedRejectionReason = isUnsupportedWithoutScheme
            ? formatMarkSchemeRequiredMessage(detectedAcademicSubjectName)
            : (lastRejectionReason || 'Not educational exam content: Please upload an academic exam question or student homework.');

        // Persist the rejected session so it shows in Library and chat history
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
                    content: options.customText || 'Uploaded document for analysis',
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
            
            const hasDetectedHandwritingOnUpload = geometryResults.some(g => g?.has_handwriting === true);
            const detectedPaperCodeHints = Array.from(
                new Set(geometryResults.map(g => g?.paper_code_hint).filter(Boolean))
            );
            const aiMessage: any = createAIMessage({
                content: guidedRejectionReason || 'The uploaded image could not be processed because it is blurry, unreadable, or does not contain educational content.',
                messageId: req.body?.aiMessageId
            });
            const rejectedInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                geometryResults,
                standardizedPages: ctx.standardizedPages,
                interceptedSchemeMeta,
                files
            });
            if (rejectedInspection) {
                aiMessage.uploadedFileInspection = rejectedInspection;
                if (!aiMessage.paperCodeHint && rejectedInspection.paperCode) {
                    aiMessage.paperCodeHint = rejectedInspection.paperCode;
                }
            }
            const isMarkSchemeOnlyUpload = newStandardizedPages.length === 0 && interceptedSchemeImages.length > 0;
            if (isUnsupportedWithoutScheme) {
                aiMessage.requiresMarkingScheme = true;
                aiMessage.detectedSubjectName = detectedAcademicSubjectName;
                aiMessage.hasDetectedHandwriting = hasDetectedHandwritingOnUpload;
                aiMessage.uploadedPageCount = standardizedPages.length;
                if (detectedPaperCodeHints.length > 0) {
                    aiMessage.paperCodeHint = detectedPaperCodeHints[0];
                }
            } else if (isMarkSchemeOnlyUpload) {
                aiMessage.requiresStudentPaper = true;
                if (rejectedInspection?.subject) {
                    aiMessage.detectedSubjectName = rejectedInspection.subject;
                }
                if (detectedPaperCodeHints.length > 0) {
                    aiMessage.paperCodeHint = detectedPaperCodeHints[0];
                }
            }

            const markingContext: MarkingSessionContext = {
                req,
                submissionId,
                startTime,
                userMessage,
                aiMessage,
                questionDetection: options.markingScheme,
                // 🛡️ SAFE TITLE FALLBACK: Use custom text, OR the filename, OR a safe default
                globalQuestionText: options.customText || (files && files[0] ? files[0].originalname : 'Rejected Document'),
                sessionTitleOverride: formatRejectionTitle(
                    guidedRejectionReason,
                    detectedAcademicSubjectName,
                    isUnsupportedWithoutScheme
                ),
                mode: 'Question', // Fallback to Question Mode so no marking UI is rendered
                allQuestionResults: [],
                files,
                usageTokens: usageTracker.getTotalTokens(),
                apiRequests: usageTracker.getTotalRequests(),
                model: actualModel,
                mathpixCallCount: 0, // Bypassed Mathpix!
                totalCost: usageTracker.calculateCost(actualModel).total,
                detectionResults: []
            };

            const sessionResult = await SessionManagementService.persistMarkingSession(markingContext);
            
            const finalOutput = {
                success: true,
                submissionId,
                mode: 'Question',
                sessionId: sessionResult.sessionId,
                sessionTitle: sessionResult.sessionTitle,
                unifiedSession: sessionResult.unifiedSession,
                aiMessage,
                requiresMarkingScheme: isUnsupportedWithoutScheme,
                annotatedOutput: [],
                results: [],
                warning: "CONTENT_REJECTED",
                processingStats: {
                    totalLLMTokens: usageTracker.getTotalTokens(),
                    mathpixCalls: 0
                },
                // Attach the PDF/File context so the frontend renders the user's upload card
                ...(pdfContext && {
                    originalFileType: pdfContext.originalFileType,
                    originalPdfLink: pdfContext.originalPdfLink,
                    originalPdfDataUrl: pdfContext.originalPdfDataUrl,
                    originalFileName: pdfContext.originalFileName,
                    ...(pdfContext.pdfContexts && {
                        pdfContexts: pdfContext.pdfContexts
                    })
                })
            };

            progressCallback({ type: 'complete', result: finalOutput });
            console.log(`✅ [EARLY EXIT] Persisted rejected session: ${sessionResult.sessionId} | Reason: ${lastRejectionReason}`);
            ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens;
            return { earlyReturn: finalOutput };

        } catch (persistError) {
            console.error('❌ [EARLY EXIT] Failed to persist rejected session:', persistError);
            throw new Error(lastRejectionReason); // Fallback to hard crash if database fails
        }
    }

    logGeometryComplete();

    // 📚 [DETERMINISTIC MULTI-PAPER VALIDATION & BUCKETING]:
    // Run before Page/Credit gating so multi-paper loose-image uploads and combined multi-paper PDFs
    // fail-fast cleanly, and multi-PDF uploads reuse paperBuckets for both P2 picker and P5 fan-out.
    const paperBuckets = PaperSplitterService.splitIntoPaperBuckets({
        standardizedPages,
        lightweightPages,
        geometryResults,
        interceptedSchemeImages: interceptedSchemeMeta.length > 0 ? interceptedSchemeMeta : interceptedSchemeImages,
        deferredSchemePdfFiles,
        deferredExaminerReportPdfFiles: ctx.deferredExaminerReportPdfFiles,
        files
    });

    // Always sync single-bucket state back onto active pipeline arrays so primary+continuation
    // reordering (e.g. putting coded QP cover at index 0) and dropped partial MS screenshots apply
    // even when total page count is unchanged.
    if (paperBuckets.length === 1) {
        const syncedBucket = syncSinglePaperBucketState({
            standardizedPages,
            lightweightPages,
            geometryResults,
            interceptedSchemeImages,
            paperBuckets,
        });
        standardizedPages = syncedBucket.standardizedPages;
        lightweightPages = syncedBucket.lightweightPages;
        geometryResults = syncedBucket.geometryResults;
        interceptedSchemeImages = syncedBucket.interceptedSchemeImages;
    }

    // Early multi-cover-page rejection for single combined student PDFs (even when paired with a separate MS PDF)
    assertNoEarlyMultiCoverPdf({
        standardizedPages,
        geometryResults,
        bypassDuplicateQuestionGuard
    });

    // --- Post-Geometry Input Page & Credit Gating (Mark Scheme & ejected pages are exempt!) ---
    let studentRawPageCount = new Set(
        standardizedPages.map(p => (p as any)._rawPageIndex ?? p.pageIndex)
    ).size;
    console.log(`📊 [PAGE GATING] User ${userId || 'anonymous'} (${userPlan}): ${studentRawPageCount} student page(s) to grade (${standardizedPages.length} post-split page(s), ${interceptedSchemeImages.length} mark scheme page(s) exempted).`);

    // Pre-gate duplicate-question check for >50-page single-bucket uploads (before FREE_PAGE_LIMIT_EXCEEDED offers 25-page split buttons)
    const willTriggerOver50Gate =
        (isFreeUser && studentRawPageCount > MAX_FREE_PAGES) ||
        (!isProOrUltra && studentRawPageCount > MAX_PAGES_LIMIT);
    if (paperBuckets.length === 1 && willTriggerOver50Gate && lightweightPages.length > 0) {
        const firstWindow = lightweightPages.slice(0, 10);
        const midIdx = Math.max(10, Math.floor(lightweightPages.length / 2));
        const middleWindow = lightweightPages.slice(midIdx, midIdx + 10);
        const sampleMap = new Map<number, { imageData: string; fileName?: string; pageIndex: number }>();
        for (const p of [...firstWindow, ...middleWindow]) {
            const idx = p.pageIndex ?? 0;
            if (!sampleMap.has(idx) && p.imageData) {
                sampleMap.set(idx, {
                    imageData: p.imageData,
                    fileName: p.originalFileName,
                    pageIndex: idx
                });
            }
        }
        const sampleLightPages = Array.from(sampleMap.values()).sort((a, b) => a.pageIndex - b.pageIndex);
        if (sampleLightPages.length >= 2) {
            const { ClassificationMapper } = await import('../ClassificationMapper.js');
            const sampleMapperResults = await ClassificationMapper.mapQuestionsToPages(
                sampleLightPages,
                usageTracker,
                'fast',
                debugClassification
            );
            PaperSplitterService.assertNoDuplicateQuestionsInMapperResults(sampleMapperResults, {
                isPdf: standardizedPages.length > 0 && standardizedPages.every(p => /\.pdf$/i.test(p.originalFileName || '')),
                pageCount: studentRawPageCount,
                fileName: standardizedPages[0]?.originalFileName,
                hasUploadedMarkingScheme,
                bypassDuplicateQuestionGuard
            });
        }
    }

    const buildDetectedPaperGroups = () =>
        buildDetectedPaperGroupsHelper({
            paperBuckets,
            studentRawPageCount,
            maxFreePages: MAX_FREE_PAGES,
            files,
            interceptedSchemeMeta,
            computeSubjectVote: computeGeoSubjectVote
        });

    // 1. Free Plan Auto-Mark-First Policy (no hard page-limit wall; mark Paper 1 / first MAX_FREE_PAGES pages
    //    and show remaining papers/pages at the end with one-click Grade buttons + Upgrade to Pro CTA).
    if (isFreeUser && paperBuckets.length > 1) {
        const allGroups = buildDetectedPaperGroups() || [];
        const firstBucket = paperBuckets[0];
        let firstStd = firstBucket.standardizedPages;
        let firstLight = firstBucket.lightweightPages;
        let firstGeo = firstBucket.geometryResults;

        const firstUniqueRaw = Array.from(
            new Set(firstStd.map(p => (p as any)._rawPageIndex ?? p.pageIndex))
        ).sort((a, b) => a - b);

        const skippedGroups = allGroups.slice(1).map((g, idx) => ({ ...g, paperIndex: idx }));
        let markedLabel = allGroups[0]?.label || firstBucket.paperLabel;
        let markedCount = firstUniqueRaw.length;

        if (firstUniqueRaw.length > MAX_FREE_PAGES) {
            const allowedRawSet = new Set(firstUniqueRaw.slice(0, MAX_FREE_PAGES));
            const keptIndices: number[] = [];
            firstStd.forEach((p, idx) => {
                if (allowedRawSet.has((p as any)._rawPageIndex ?? p.pageIndex)) {
                    keptIndices.push(idx);
                }
            });
            firstStd = keptIndices.map((idx, newIdx) => ({ ...firstStd[idx], pageIndex: newIdx }));
            firstLight = keptIndices.map((idx, newIdx) => ({ ...firstLight[idx], pageIndex: newIdx }));
            firstGeo = keptIndices.map(idx => firstGeo[idx]);
            markedLabel = `${allGroups[0]?.label || firstBucket.paperLabel} (Pages 1–${MAX_FREE_PAGES})`;
            markedCount = MAX_FREE_PAGES;

            const overflowRaw = firstUniqueRaw.slice(MAX_FREE_PAGES);
            const firstGroup = allGroups[0];
            skippedGroups.unshift({
                paperIndex: 0,
                label: `${allGroups[0]?.label || firstBucket.paperLabel} (Pages ${MAX_FREE_PAGES + 1}–${firstUniqueRaw.length})`,
                subject: firstGroup?.subject,
                pageCount: overflowRaw.length,
                fileIndices: firstGroup?.fileIndices || [],
                rawPageIndices: overflowRaw,
                canGradeOnFree: overflowRaw.length <= MAX_FREE_PAGES,
                hasMarkScheme: Boolean(firstGroup?.hasMarkScheme),
                markSchemeCount: firstGroup?.markSchemeCount || 0,
                isPageChunk: true
            });
            skippedGroups.forEach((g, idx) => { g.paperIndex = idx; });
        }

        standardizedPages = firstStd.map((p, i) => ({ ...p, pageIndex: i }));
        lightweightPages = firstLight.map((p, i) => ({ ...p, pageIndex: i }));
        geometryResults = firstGeo;
        paperBuckets.splice(1);
        freeTierPartialMarkingInfo = {
            markedLabel,
            markedSubject: allGroups[0]?.subject,
            markedPageCount: markedCount,
            skippedPaperGroups: skippedGroups,
            totalUploadedPages: studentRawPageCount,
            maxFreePages: MAX_FREE_PAGES
        };
        studentRawPageCount = markedCount;
        console.log(
            `⚡ [FREE AUTO-MARK-FIRST] Marking Paper 1 "${markedLabel}" (${markedCount}p) and deferring ${skippedGroups.length} remaining paper(s) to post-marking summary.`
        );
    } else if (isFreeUser && studentRawPageCount > MAX_FREE_PAGES) {
        const orderedRawIndices = Array.from(
            new Set(standardizedPages.map(p => (p as any)._rawPageIndex ?? p.pageIndex))
        ).sort((a, b) => a - b);
        const keptRawSet = new Set(orderedRawIndices.slice(0, MAX_FREE_PAGES));
        const keptIndices: number[] = [];
        standardizedPages.forEach((p, idx) => {
            if (keptRawSet.has((p as any)._rawPageIndex ?? p.pageIndex)) {
                keptIndices.push(idx);
            }
        });

        const allFileIndices = Array.from(
            new Set([
                ...standardizedPages.map(
                    p => (p as any)._fileIndex ?? (p as any)._sourceIndex ?? (p as any)._rawPageIndex ?? p.pageIndex
                ),
                ...deferredSchemePdfFiles.map(msFile => files.indexOf(msFile)).filter(i => i >= 0)
            ])
        ).sort((a, b) => a - b);
        const ejectedSchemeRaw = Array.from(
            new Set(
                interceptedSchemeMeta
                    .map(m => m.rawPageIndex)
                    .filter((idx): idx is number => typeof idx === 'number' && Number.isFinite(idx))
            )
        ).sort((a, b) => a - b);
        const hasMs = deferredSchemePdfFiles.length > 0 || interceptedSchemeImages.length > 0;
        const msCount = deferredSchemePdfFiles.length + (interceptedSchemeImages.length > 0 ? 1 : 0);

        const skippedChunks: any[] = [];
        const remainingRaw = orderedRawIndices.slice(MAX_FREE_PAGES);
        for (let offset = 0; offset < remainingRaw.length; offset += MAX_FREE_PAGES) {
            const slice = remainingRaw.slice(offset, offset + MAX_FREE_PAGES);
            const startPage = MAX_FREE_PAGES + offset + 1;
            const endPage = MAX_FREE_PAGES + offset + slice.length;
            skippedChunks.push({
                paperIndex: skippedChunks.length,
                label: `Pages ${startPage}–${endPage}`,
                pageCount: slice.length,
                fileIndices: allFileIndices,
                rawPageIndices: Array.from(new Set([...slice, ...ejectedSchemeRaw])).sort((a, b) => a - b),
                canGradeOnFree: slice.length <= MAX_FREE_PAGES,
                hasMarkScheme: hasMs,
                markSchemeCount: msCount,
                isPageChunk: true
            });
        }

        const totalBeforeSlice = studentRawPageCount;
        standardizedPages = keptIndices.map((idx, newIdx) => ({ ...standardizedPages[idx], pageIndex: newIdx }));
        lightweightPages = keptIndices.map((idx, newIdx) => ({ ...lightweightPages[idx], pageIndex: newIdx }));
        geometryResults = keptIndices.map(idx => geometryResults[idx]);
        freeTierPartialMarkingInfo = {
            markedLabel: `Pages 1–${MAX_FREE_PAGES}`,
            markedPageCount: MAX_FREE_PAGES,
            skippedPaperGroups: skippedChunks,
            totalUploadedPages: totalBeforeSlice,
            maxFreePages: MAX_FREE_PAGES
        };
        studentRawPageCount = MAX_FREE_PAGES;
        console.log(
            `⚡ [FREE AUTO-MARK-FIRST] Single paper (${totalBeforeSlice}p > ${MAX_FREE_PAGES}p): auto-marking Pages 1–${MAX_FREE_PAGES} and deferring ${remainingRaw.length} remaining page(s) to post-marking summary.`
        );
    }
    if (!isProOrUltra && studentRawPageCount > MAX_PAGES_LIMIT) {
        throw new UserFacingError({
            code: 'PDF_PAGE_LIMIT_EXCEEDED',
            category: 'user_fixable',
            shouldAlertAdmin: false,
            userMessage:
                `You uploaded **${studentRawPageCount} student pages**, which exceeds the maximum limit of **${MAX_PAGES_LIMIT} pages** per submission.\n\n` +
                `**How to fix:** Please upload **1 paper at a time** (up to ${MAX_PAGES_LIMIT} student pages per submission).`,
            technicalMessage: `Total upload exceeds the maximum limit of ${MAX_PAGES_LIMIT} pages/images. Processed ${studentRawPageCount} pages.`
        });
    }

    // 2. Check Financial Limits (only charge estimated cost for student/question pages, never Mark Scheme pages)
    if (shouldRunUserCreditGate(req, userId)) {
        const exactEstimatedCost = studentRawPageCount * 0.020; // $0.02 per student page (Mathpix + Gemini tokens)
        const creditCheck = await checkCredits(userId, exactEstimatedCost, userPlan);

        if (!creditCheck.canProceed) {
            if (creditCheck.errorCode === 'OVERDRAFT_LIMIT_EXCEEDED') {
                const detectedPaperGroups = buildDetectedPaperGroups();
                const creditsNeeded = creditCheck.creditsNeeded ?? Math.ceil(exactEstimatedCost * 100);
                throw new UserFacingError({
                    code: 'OVERDRAFT_LIMIT_EXCEEDED',
                    category: 'user_fixable',
                    shouldAlertAdmin: false,
                    requiresUpgrade: true,
                    detectedPaperGroups,
                    userMessage: buildOverdraftLimitExceededMessage({
                        studentRawPageCount,
                        creditsNeeded,
                        remainingCredits: creditCheck.remaining,
                        detectedPaperGroups
                    }),
                    technicalMessage: creditCheck.warning || 'Overdraft safety limit exceeded.'
                });
            }
            throw new Error(creditCheck.warning);
        }
    }

    // If Vision Orientation was deferred on a >50 raw page upload that passed after Mark Scheme exemption, run it now on the surviving student pages
    if (deferVisionUntilAfterPageGate && standardizedPages.length > 0) {
        await runVisionOrientationOnPages(standardizedPages);
        lightweightPages = await Promise.all(
            standardizedPages.map(async page => {
                const precomputedLight = (page as any)._lightweightImageData;
                delete (page as any)._lightweightImageData;
                return {
                    ...page,
                    imageData: precomputedLight || await ImageUtils.createLightweightCopy(page.imageData, 800)
                };
            })
        );
    }

    // 🚀 [BACKGROUND ORIGINAL FILE UPLOAD]:
    // Start uploading original files in the background right after page & credit gating passes,
    // so Firebase Storage uploads run concurrently with Classification, OCR, and Marking instead of blocking ~35s at the end!
    preUploadedOriginalFilesPromise = isAuthenticated
        ? SessionManagementService.uploadOriginalFiles(
            files,
            userId || 'anonymous',
            submissionId,
            true,
            pdfContext
        )
        : undefined;

    // 📚 [MULTI-PAPER PARALLEL FAN-OUT & AGGREGATION]:
    // Single-paper uploads return 1 bucket and continue directly down the existing pipeline with zero regression.
    if (paperBuckets.length > 1) {
        progressCallback(
            createProgressData(
                2,
                `Detected ${paperBuckets.length} papers (${paperBuckets.map(b => `${b.paperLabel}: ${b.standardizedPages.length}p`).join(', ')}). Marking in parallel...`,
                MULTI_IMAGE_STEPS
            )
        );

        const subResults = await Promise.all(
            paperBuckets.map((bucket) => {
                const childProgressCallback = (evt: any) => {
                    if (evt?.type === 'complete') return; // Suppress premature complete from child runs
                    progressCallback(evt);
                };
                const childFiles = bucket.bucketFiles && bucket.bucketFiles.length > 0 ? bucket.bucketFiles : files;
                return ctx.executeSubPipeline(
                    req,
                    childFiles,
                    submissionId,
                    {
                        ...options,
                        _preFlightPaperBucket: {
                            ...bucket,
                            parentMarkingPolicy: ctx.markingPolicy,
                            parentUserInstructionProfile: ctx.userInstructionProfile,
                            parentResolvedLlmMarkingScope: resolvedLlmMarkingScope,
                            skipPersistenceAndComplete: true
                        }
                    } as any,
                    childProgressCallback,
                    usageTracker
                );
            })
        );

        const aggregated = await PaperSplitterService.aggregateMultiPaperResults(subResults);

        const { unifiedSession } = await MarkingPersistenceService.persistSession(
            files,
            options,
            submissionId,
            startTime,
            aggregated.sortedStandardizedPages,
            aggregated.updatedQuestionResults,
            aggregated.classificationResult,
            aggregated.allClassificationResults,
            aggregated.markingSchemesMap,
            aggregated.reindexedDetectionResults,
            options.customText || '',
            aggregated.finalAnnotatedOutput,
            aggregated.overallScore,
            aggregated.totalPossibleScore,
            aggregated.overallScoreText,
            isPdf,
            isMultiplePdfs || isMixedUpload,
            pdfContext,
            false,
            stepTimings,
            usageTracker.getTotalTokens(),
            aggregated.combinedQuestionResponses,
            usageTracker,
            usageTracker.getMathpixPages(),
            aggregated.allPagesOcrData,
            preUploadedOriginalFilesPromise,
            aggregated.precomputedPerformanceSummaryPromise,
            ctx.freeTierPartialMarkingInfo,
            ctx.resolvedMarkingSource,
            ctx.userInstructionProfile,
            ctx.parsedUserUploadedScheme
        );

        const finalOutput = {
            success: true,
            submissionId,
            processingStats: {
                apiUsed: getRealApiName(getRealModelName(actualModel)),
                modelUsed: getRealModelName(actualModel),
                selectedModel: actualModel,
                totalMarks: aggregated.totalPossibleScore,
                awardedMarks: aggregated.overallScore,
                questionCount: aggregated.updatedQuestionResults.length,
                usageTokens: usageTracker.getTotalTokens(),
                mathpixCalls: usageTracker.getMathpixPages()
            },
            annotatedOutput: aggregated.finalAnnotatedOutput,
            outputFormat: 'images',
            originalInputType: isPdf ? 'pdf' : 'images',
            unifiedSession,
            results: aggregated.updatedQuestionResults,
            metadata: {
                totalQuestions: aggregated.updatedQuestionResults.length,
                totalScore: aggregated.overallScore,
                maxScore: aggregated.totalPossibleScore,
                processingTime: (Date.now() - startTime) / 1000
            },
            sessionId: unifiedSession?.sessionId,
            sessionStats: unifiedSession?.sessionStats || null,
            ...(pdfContext && {
                originalFileType: pdfContext.originalFileType,
                originalPdfLink: pdfContext.originalPdfLink,
                originalPdfDataUrl: pdfContext.originalPdfDataUrl,
                originalFileName: pdfContext.originalFileName,
                ...(pdfContext.pdfContexts && { pdfContexts: pdfContext.pdfContexts })
            })
        };

        progressCallback({ type: 'complete', result: finalOutput });
        ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens;
        return { earlyReturn: finalOutput };
    }
    } // End of if (!preFlightBucket)

    // --- Preprocessing (Common for Multi-Page PDF & Multi-Image) ---
    progressCallback(createProgressData(2, `Preprocessing ${standardizedPages.length} image(s)...`, MULTI_IMAGE_STEPS));
    const logPreprocessingComplete = logStep('Preprocessing', 'image-processing');
    const hasAnyHandwritingInDoc = geometryResults.some(g => g?.has_handwriting === true);
    let fastPreprocessCount = 0;
    const preprocessedResults = await Promise.all(
        standardizedPages.map((page, idx) => {
            const geo = geometryResults[idx];
            const fileIdx = Number((page as any)?._sourceIndex ?? (page as any)?._fileIndex ?? 0);
            const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts?.get(fileIdx);
            const isBornDigitalPdfPage = Boolean(art?.isDigitalTextRich || art?.hasDigitalTextLayer);
            const skipOcrVariant = shouldSkipOcrVariantPreprocessing({
                hasAnyHandwritingInDoc,
                geo,
                isBornDigitalPdfPage
            });
            if (skipOcrVariant) fastPreprocessCount++;
            return ImageUtils.preProcessWithMetadata(page.imageData, skipOcrVariant ? { skipOcrVariant: true } : undefined);
        })
    );
    if (fastPreprocessCount > 0) {
        console.log(`⚡ [PREPROCESSING] Single-pass display-only preprocessing on ${fastPreprocessCount}/${standardizedPages.length} non-handwritten page(s).`);
    }

    // Update image data and dimensions directly from single-pass Sharp output (avoids decoding 24 WebPs a second time)
    for (let i = 0; i < standardizedPages.length; i++) {
        const page = standardizedPages[i];
        const { imageData: displayImageData, ocrImageData, width: newW, height: newH, captureMetrics } = preprocessedResults[i];
        page.imageData = displayImageData;
        if (ocrImageData) {
            (page as any).ocrImageData = ocrImageData;
        }
        if (captureMetrics) {
            (page as any).captureMetrics = captureMetrics;
        }
        if (newW && newH) {
            if (page.width !== newW || page.height !== newH) {
                console.log(`📐 [DIMENSIONS] Refreshed Page ${page.pageIndex} dimensions after preprocessing: ${page.width}x${page.height} -> ${newW}x${newH}`);
                page.width = newW;
                page.height = newH;
            }
        }
    }

    progressCallback(createProgressData(2, 'Image preprocessing complete.', MULTI_IMAGE_STEPS));
    logPreprocessingComplete();

    Object.assign(ctx, {
        actualModel, totalLLMTokens, inputMarkingScheme, inputMarkingSchemeCameFromDb, preInspectDbCandidate,
        standardizedPages, lightweightPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta,
        isUserSelectedPageChunk, pagesEjected, preUploadedOriginalFilesPromise, allPagesOcrData, markingTasks,
        pdfContext, pageDimensionsMap, earlyPrunedPdfMarkingScope, resolvedLlmMarkingScope, deferredSchemePdfFiles,
        hasUploadedMarkingScheme, bypassDuplicateQuestionGuard, freeTierPartialMarkingInfo,
        userInstructionProfile: ctx.userInstructionProfile
    });
    return {};
}
