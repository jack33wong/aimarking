import type { Request } from 'express';
import type { MarkingTask } from '../../../types/index.js';
import type { StandardizedPage, PageOcrResult } from '../../../types/markingRouter.js';
import type { QuestionResult } from '../../../types/marking.js';
import type UsageTracker from '../../../utils/UsageTracker.js';
import type { UserConfirmedPaperPayload } from '../PreFlightRules.js';
import type { PreInspectService } from '../PreInspectService.js';
import type { InterceptedSchemeImageMeta } from '../PaperSplitterService.js';
import type { parseMarkingScope } from '../MarkingScopeUtils.js';
import type { SubjectProfile, SubjectGate } from '../../../config/subjectProfiles.js';
import type { DetectedPaperGroup } from '../../../utils/UserFacingError.js';
import type { CoverExamMetadata, PaperIdentity } from '../../../domain/curriculum/index.js';
import type { BudgetAuditReport, DigitalPaperStructure } from '../../../domain/marking/QuestionBudgetResolver.js';
import type { MarkingPolicy } from './PolicyCompiler.js';
import type { ImmutableDocumentSet } from './DocumentIngestor.js';
import type { SchemeResolution } from './SchemeResolver.js';
import { resolveExecutionPlan } from '../../../config/aiModels.js';

export interface IntakePdfArtifact {
    fileIndex: number;
    originalName: string;
    sha256: string;
    pageCount: number;
    pageTexts: string[];
    totalChars: number;
    nonEmptyPageCount: number;
    isDigitalTextRich: boolean;
    hasDigitalTextLayer: boolean;
    hasCorruptedGlyphs: boolean;
}

/**
 * Builds an immutable Stage 1A digital PDF artifact from `PdfProcessingService.extractPdfPagesText`.
 * Never throws; gracefully classifies scanned/corrupted/failed PDFs as `isDigitalTextRich: false`.
 */
export function buildIntakePdfArtifact(params: {
    fileIndex: number;
    originalName: string;
    sha256: string;
    extracted: { pages: string[]; totalChars: number; hasCorruptedGlyphs: boolean } | null;
}): IntakePdfArtifact {
    const pages = Array.isArray(params.extracted?.pages) ? params.extracted!.pages : [];
    const pageCount = pages.length;
    const totalChars = Number(params.extracted?.totalChars ?? 0);
    const hasCorruptedGlyphs = Boolean(params.extracted?.hasCorruptedGlyphs);
    const nonEmptyPageCount = pages.filter((p) => String(p || '').replace(/\s+/g, '').length >= 40).length;
    const avgCharsPerPage = pageCount > 0 ? totalChars / pageCount : 0;
    const nonEmptyRatio = pageCount > 0 ? nonEmptyPageCount / pageCount : 0;
    const hasSufficientCoverage =
        pageCount >= 4
            ? nonEmptyRatio >= 0.5
            : (nonEmptyRatio >= 0.5 || avgCharsPerPage >= 80);
    const hasDigitalTextLayer = Boolean(
        params.extracted &&
        pageCount > 0 &&
        hasSufficientCoverage &&
        totalChars >= 120
    );
    const isDigitalTextRich = hasDigitalTextLayer && !hasCorruptedGlyphs;

    return {
        fileIndex: params.fileIndex,
        originalName: params.originalName,
        sha256: params.sha256,
        pageCount,
        pageTexts: pages,
        totalChars,
        nonEmptyPageCount,
        isDigitalTextRich,
        hasDigitalTextLayer,
        hasCorruptedGlyphs,
    };
}

/**
 * True when an uploaded PDF is genuinely born-digital (has a text layer across the document),
 * even if specialized math-symbol fonts triggered `hasCorruptedGlyphs` during `pdftotext` extraction.
 * Used to gate Mark Scheme Auto-Catalog after Vision parsing has already extracted a clean scheme.
 */
export function isDigitalPdfForAutoCatalog(artifact?: IntakePdfArtifact | null): boolean {
    return Boolean(artifact && (artifact.hasDigitalTextLayer || artifact.isDigitalTextRich));
}

export interface FreeTierPartialMarkingInfo {
    markedLabel: string;
    markedSubject?: string;
    markedPageCount: number;
    skippedPaperGroups: DetectedPaperGroup[];
    totalUploadedPages: number;
    maxFreePages: number;
}

export const MULTI_IMAGE_STEPS = [
    'Input Validation',
    'Standardization',
    'Preprocessing',
    'OCR & Classification',
    'Question Detection',
    'Segmentation',
    'Marking',
    'Output Generation'
];

export const REMARK_STEPS = [
    'Loading cached student work...',
    'Fetching official mark scheme...',
    'Re-marking with official marking scheme...',
    'Updating grade boundaries & annotations...'
];

export function getRealModelName(modelType: string): string {
    return resolveExecutionPlan(modelType, 'marking').modelName;
}

export function getRealApiName(modelName: string): string {
    if (modelName.includes('gemini') || modelName.includes('argon')) {
        return 'Google Gemini API';
    }
    if (modelName.includes('gpt') || modelName.includes('openai')) {
        return 'OpenAI API';
    }
    return 'Google Gemini API';
}

export function formatMarkSchemeRequiredMessage(rawReasonOrSubject: string): string {
    let subjectName = rawReasonOrSubject.trim();
    const subjectMatch = rawReasonOrSubject.match(/Unsupported subject\s*\(([^)]+)\)/i);
    if (subjectMatch) {
        subjectName = subjectMatch[1].trim();
    }
    if (!subjectName || /^(this subject|other|unknown|none)$/i.test(subjectName)) {
        subjectName = 'this subject';
    }

    return `📋 **Marking Scheme Required (${subjectName}):** AI Marking includes built-in official past paper mark schemes for **GCSE & A-Level Mathematics** and **GCSE English Language**. For **${subjectName}** (and all other subjects), you can either attach your own marking scheme or let AI grade it using a general mark scheme!\n\n💡 **Want me to mark this paper right now?** Click **Mark with AI (General Mark Scheme)** below to start grading immediately, or click **Attach Marking Scheme** to upload the official/teacher marking scheme (marking scheme pages are free and do not count toward your page limit!).`;
}

export interface MarkingOptions {
    model?: string;
    examType?: string;
    subject?: string;
    level?: string;
    examBoard?: string;
    paper?: string;
    year?: string;
    season?: string;
    questionNumber?: string;
    markingScheme?: string;
    userId?: string;
    sessionId?: string;
    customText?: string;
    allowGenericSubjectMarking?: boolean;
    selectedRawPageIndices?: number[];
    preInspectToken?: string;
    userConfirmedPaper?: UserConfirmedPaperPayload;
    preInspectRejected?: boolean;
    fileRoles?: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'>;
    forceUseUploadedScheme?: boolean;
}

export interface StageRunnerOutcome {
    earlyReturn?: any;
}

export type ExecuteSubPipelineFn = (
    req: Request,
    files: Express.Multer.File[],
    submissionId: string,
    options: MarkingOptions,
    progressCallback: (data: any) => void,
    usageTracker: UsageTracker
) => Promise<any>;

export interface PipelineExecutionContext {
    // Core invocation args & performance tracking
    req: Request;
    files: Express.Multer.File[];
    submissionId: string;
    options: MarkingOptions;
    progressCallback: (data: any) => void;
    usageTracker: UsageTracker;
    executeSubPipeline: ExecuteSubPipelineFn;
    startTime: number;
    stepTimings: { [key: string]: { start: number; duration?: number; subSteps?: { [key: string]: number } } };
    totalLLMTokens: number;
    actualModel: string;
    questionOnlyResult: any;
    logStep: (stepName: string, modelInfo: string) => () => void;

    // Stage 1A state
    markingPolicy?: MarkingPolicy;
    documentSet?: ImmutableDocumentSet;
    intakePdfArtifacts?: Map<number, IntakePdfArtifact>;
    paperIdentity?: PaperIdentity;
    userId: string | null;
    isAuthenticated: boolean;
    model: string;
    examType: string;
    subject: string;
    level: string;
    examBoard: string;
    paper: string;
    year: string;
    season: string;
    inputQuestionNumber?: string;
    inputMarkingScheme: any;
    userConfirmedPaper?: UserConfirmedPaperPayload;
    preInspectRejected: boolean;
    preInspectReuse: ReturnType<typeof PreInspectService.consumeCachedGeometry>;
    preInspectDbCandidate: {
        source: 'user_confirmed' | 'pre_inspect' | 'auto_catalog';
        paper: UserConfirmedPaperPayload;
        scheme?: any;
    } | null;
    inputMarkingSchemeCameFromDb: boolean;
    selectedTier: string;
    debugClassification: boolean;
    isPdf: boolean;
    isMultiplePdfs: boolean;
    isSingleImage: boolean;
    isMultipleImages: boolean;
    isMixedUpload: boolean;
    inputType: string;
    userPlan: 'free' | 'pro' | 'ultra' | 'admin_test';
    isFreeUser: boolean;
    isProOrUltra: boolean;
    MAX_PAGES_LIMIT: number;
    MAX_FREE_PAGES: number;
    MAX_RAW_COMBINED_PAGES: number;
    effectiveMaxPages: number;
    buildRawCombinedLimitError: (totalRawPages: number) => any;
    pdfMaxPagesOption?: number;
    getPageLimitErrorMessage: (count?: number) => string;
    preFlightBucket: any;
    standardizedPages: StandardizedPage[];
    lightweightPages: StandardizedPage[];
    geometryResults: any[];
    interceptedSchemeImages: string[];
    interceptedSchemeMeta: InterceptedSchemeImageMeta[];
    isUserSelectedPageChunk: boolean;
    pagesEjected: boolean;
    preUploadedOriginalFilesPromise?: Promise<any>;
    allPagesOcrData: PageOcrResult[];
    markingTasks: MarkingTask[];
    pdfContext: any;
    pageDimensionsMap: Map<number, { width: number; height: number }>;
    earlyPrunedPdfMarkingScope: ReturnType<typeof parseMarkingScope>;
    resolvedLlmMarkingScope: ReturnType<typeof parseMarkingScope>;
    sseThumbnailCache: Map<number, string>;
    isExplicitMarkSchemePdfFile: (f: Express.Multer.File) => boolean;
    deferredSchemePdfFiles: Express.Multer.File[];
    deferredExaminerReportPdfFiles: Express.Multer.File[];
    deferVisionUntilAfterPageGate: boolean;
    runVisionOrientationOnPages: (targetPages: StandardizedPage[]) => Promise<void>;
    logGeometryComplete: () => void;
    newStandardizedPages: StandardizedPage[];
    newLightweightPages: StandardizedPage[];
    newGeometryResults: any[];
    disableDuplicateQuestionScoping: boolean;
    lastRejectionReason: string;
    isPageLandscape: (p?: StandardizedPage) => boolean;
    documentLayoutPolicy: any;
    isMajoritySpreadBatch: boolean;

    // Stage 1B state
    hasUploadedMarkingScheme: boolean;
    bypassDuplicateQuestionGuard: boolean;
    freeTierPartialMarkingInfo?: FreeTierPartialMarkingInfo;
    userInstructionProfile?: import('../MarkingScopeUtils.js').UserInstructionProfile | null;

    // Stage 2 state
    geoSubjectVote: any;
    geoPaperCodeHint: string;
    uploadedFileNames: string[];
    subjectProfile: SubjectProfile;
    markingScope: ReturnType<typeof parseMarkingScope>;
    allClassificationResults: any[];
    subjectGate: SubjectGate;
    questionOnlyPages: StandardizedPage[];
    questionOnlyClassificationResults: any[];
    allQuestions: any[];
    hasAnyStudentWork: boolean;
    hasMixedContent: boolean;
    classificationResult: any;
    globalQuestionText: string;
    isQuestionMode: boolean;
    isMixedContent: boolean;
    validatedCustomHint?: string;
    effectiveExamPaperHint?: string;
    coverMeta?: CoverExamMetadata;
    individualQuestions: any[];
    hasGeometryUnofficialFlag: boolean;
    preResolvedOrchestrationResult: any;
    schemeParserPromise: Promise<any | null>;
    examinerReportParserPromise?: Promise<any | null>;
    digitalPaperStructure?: DigitalPaperStructure | null;
    ejectedReferencePaperMeta?: import('../../../domain/marking/QuestionBudgetResolver.js').EjectedReferencePaperMeta;

    // Stage 3 (Scheme & Reindex) state
    markingSchemesMap: Map<string, any>;
    detectionResults: any[];
    pageSortMap: any[];
    oldToNewIndex: Map<number, number>;
    dominantPaperHint: string | null;
    uncoveredSchemeQuestions?: string[];
    resolvedMarkingSource?: {
        type: 'official' | 'user_uploaded' | 'modified' | 'general';
        label?: string;
        fileName?: string;
        uncoveredQuestions?: string[];
    };
    parsedUserUploadedScheme?: any;
    schemeResolution?: SchemeResolution;

    // Stage 4 (Task & Marking) state
    budgetAuditReport?: BudgetAuditReport;
    allQuestionResults: QuestionResult[];
}
