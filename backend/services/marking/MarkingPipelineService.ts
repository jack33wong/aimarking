import type { Request } from 'express';
import { MarkingInstructionService } from './MarkingInstructionService.js';
import { createProgressData } from '../../utils/sseUtils.js';
import type UsageTracker from '../../utils/UsageTracker.js';

import {
    isValidExamPaperHint,
    extractCoverPaperMetadata,
    computeGeoSubjectVote,
    detectIsFrontCover,
    hasVerifiedFrontCoverEvidence,
    demoteSpuriousFrontCovers
} from './stages/IntakePreFlightStage.js';
import {
    isContinuationHeaderOnly,
    extractBookletPageNumber,
    comparePageSortEntries,
    anchorUnresolvedMetaPagesByBooklet,
    computeIsScrambledPdf,
    extractLeadingBaseQNum,
    resolvePageMinSortWeight,
    getInstanceMinWeight
} from './stages/ClassificationMappingStage.js';
import {
    runFastDbPreCheck,
    type FastDbPreCheckLookupResult
} from './stages/SchemeCatalogStage.js';
import {
    recoverGenericTotalMarks,
    getAnnotationMarkVal,
    applyPointBasedGuillotine
} from './stages/MarkingVerificationStage.js';
import {
    MULTI_IMAGE_STEPS,
    type MarkingOptions,
    type PipelineExecutionContext
} from './stages/PipelineTypes.js';
import {
    filterPagesBySelectedRawIndices,
    buildPreRasterizationPlan,
    assertNoEarlyMultiCoverPdf,
    buildDetectedPaperGroupsHelper,
    buildFreePageLimitExceededMessage,
    buildOverdraftLimitExceededMessage,
    buildRawCombinedPageLimitError,
    buildPreRasterFreeMultiPdfLimitError,
    planPreRasterFreeMultiPdfScope,
    buildFreeTierPartialMarkingMarkdown,
    pruneUnattemptedOptionalTasks,
    extractPrintedTotalMarksFromQuestionText,
    type FilePreRasterizationPlan
} from './stages/PipelineQuotaHelpers.js';
import { runIntakeRasterizationStage } from './stages/IntakeRasterizationRunner.js';
import { runSubjectGateAndSplittingStage } from './stages/SubjectGateAndSplittingRunner.js';
import { runClassificationAndOcrStage } from './stages/ClassificationAndOcrRunner.js';
import { runSchemeAndReindexStage } from './stages/SchemeAndReindexRunner.js';
import { runTaskAndMarkingStage } from './stages/TaskAndMarkingRunner.js';
import { runOutputAndPersistenceStage } from './stages/OutputAndPersistenceRunner.js';
import { RemarkPipelineService } from './RemarkPipelineService.js';

export {
    isValidExamPaperHint,
    extractCoverPaperMetadata,
    computeGeoSubjectVote,
    detectIsFrontCover,
    hasVerifiedFrontCoverEvidence,
    demoteSpuriousFrontCovers,
    isContinuationHeaderOnly,
    extractBookletPageNumber,
    comparePageSortEntries,
    anchorUnresolvedMetaPagesByBooklet,
    computeIsScrambledPdf,
    extractLeadingBaseQNum,
    resolvePageMinSortWeight,
    getInstanceMinWeight,
    runFastDbPreCheck,
    recoverGenericTotalMarks,
    getAnnotationMarkVal,
    applyPointBasedGuillotine,
    filterPagesBySelectedRawIndices,
    buildPreRasterizationPlan,
    assertNoEarlyMultiCoverPdf,
    buildDetectedPaperGroupsHelper,
    buildFreePageLimitExceededMessage,
    buildOverdraftLimitExceededMessage,
    buildRawCombinedPageLimitError,
    buildPreRasterFreeMultiPdfLimitError,
    planPreRasterFreeMultiPdfScope,
    buildFreeTierPartialMarkingMarkdown,
    pruneUnattemptedOptionalTasks,
    extractPrintedTotalMarksFromQuestionText,
    type FastDbPreCheckLookupResult,
    type MarkingOptions,
    type FilePreRasterizationPlan
};

/**
 * MarkingPipelineService: Thin stage coordinator & public facade for the unified marking
 * and zero-reupload re-marking pipelines.
 *
 * Stage orchestration lives in `./stages/*Runner.ts` and `./RemarkPipelineService.ts`:
 *  1A. `IntakeRasterizationRunner`    — Input validation, PDF pre-rasterization, semantic geometry pre-flight
 *  1B. `SubjectGateAndSplittingRunner` — Layout/subject gates, multi-paper bucket splitting, page/credit quotas, Sharp preprocessing
 *  2.  `ClassificationAndOcrRunner`   — Mapper + Pass-2 Classification, stem donation, Question-Only handoff, concurrent MS parse + OCR
 *  3.  `SchemeAndReindexRunner`       — Auto-Catalog v2, 3-tier duplicate QP<->MS resolver, scheme orchestration, booklet straightening
 *  4.  `TaskAndMarkingRunner`         — Zone task assembly (`MarkingTaskFactory`), parallel marking + verifier, point-based guillotine
 *  5.  `OutputAndPersistenceRunner`   — Mixed Question-Only merge, grade boundaries, SVG/image rendering, Firestore session persistence
 */
export class MarkingPipelineService {
    static async executePipeline(
        req: Request,
        files: Express.Multer.File[],
        submissionId: string,
        options: MarkingOptions,
        progressCallback: (data: any) => void,
        usageTracker: UsageTracker
    ): Promise<any> {
        const startTime = Date.now();
        MarkingInstructionService.resetDebugLog();

        const stepTimings: { [key: string]: { start: number; duration?: number; subSteps?: { [key: string]: number } } } = {};
        const logStep = (stepName: string, modelInfo: string) => {
            const stepKey = stepName.toLowerCase().replace(/\s+/g, '_');
            stepTimings[stepKey] = { start: Date.now() };

            return () => {
                if (stepTimings[stepKey]) {
                    stepTimings[stepKey].duration = Date.now() - stepTimings[stepKey].start;
                    const green = '\x1b[32m';
                    const bold = '\x1b[1m';
                    const reset = '\x1b[0m';
                    const duration = stepTimings[stepKey].duration;
                    const durationSec = (duration / 1000).toFixed(1);
                    const stepNameUpper = stepName.toUpperCase();
                    const modelInfoUpper = modelInfo.toUpperCase();
                    console.log(`${bold}${green}✅ [${stepNameUpper}]${reset} ${bold}COMPLETED${reset} in ${bold}${durationSec}s${reset} (${green}${bold}${modelInfoUpper}${reset})`);
                }
            };
        };

        console.log(`\n🔄 ========== UNIFIED PIPELINE START ==========`);
        console.log(`🔄 ============================================\n`);

        progressCallback(createProgressData(0, 'Processing started', MULTI_IMAGE_STEPS));

        const ctx = {
            req,
            files,
            submissionId,
            options,
            progressCallback,
            usageTracker,
            executeSubPipeline: MarkingPipelineService.executePipeline.bind(MarkingPipelineService),
            startTime,
            stepTimings,
            totalLLMTokens: 0,
            actualModel: 'auto',
            questionOnlyResult: null,
            logStep
        } as PipelineExecutionContext;

        try {
            const s1a = await runIntakeRasterizationStage(ctx);
            if ('earlyReturn' in s1a) return s1a.earlyReturn;

            const s1b = await runSubjectGateAndSplittingStage(ctx);
            if ('earlyReturn' in s1b) return s1b.earlyReturn;

            const s2 = await runClassificationAndOcrStage(ctx);
            if ('earlyReturn' in s2) return s2.earlyReturn;

            const s3 = await runSchemeAndReindexStage(ctx);
            if ('earlyReturn' in s3) return s3.earlyReturn;

            const s4 = await runTaskAndMarkingStage(ctx);
            if ('earlyReturn' in s4) return s4.earlyReturn;

            return await runOutputAndPersistenceStage(ctx);
        } catch (error: any) {
            console.error('❌ Pipeline Error:', error);
            throw error;
        }
    }

    static async executeRemarkPipeline(
        req: Request,
        options: {
            sessionId: string;
            paperTitle?: string;
            questionNumber?: string | null;
            uploadedSchemeFiles?: Array<{ originalName: string; mimeType: string; base64Data: string }>;
            model?: string;
            userId?: string;
            aiMessageId?: string;
            customText?: string;
            explicitMarkSchemeUpload?: boolean;
        },
        progressCallback: (data: any) => void,
        usageTracker: UsageTracker
    ): Promise<any> {
        return RemarkPipelineService.executeRemarkPipeline(req, options, progressCallback, usageTracker);
    }
}
