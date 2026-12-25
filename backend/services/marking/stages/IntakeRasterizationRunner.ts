import crypto from 'crypto';
import type { MarkingTask } from '../../../types/index.js';
import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import sharp from 'sharp';
import { ImageUtils } from '../../../utils/ImageUtils.js';
import { ImageGeometryService, isRecognizedAcademicSubject, type GeometryAnalysisResult, type PdfDocumentRoleResult } from '../ImageGeometryService.js';
import { resolveDocumentLayoutPolicy, formatUnsupportedLayoutMessage, hasOneNotePrintoutSignature, resolvePageLimits, type UserConfirmedPaperPayload } from '../PreFlightRules.js';
import { PreInspectService } from '../PreInspectService.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import axios from 'axios';
import { UserFacingError } from '../../../utils/UserFacingError.js';
import type { MarkingSessionContext } from '../../../types/sessionManagement.js';
import { getDefaultModel } from '../../../config/aiModels.js';
import { checkCredits } from '../../creditService.js';
import type { StandardizedPage, PageOcrResult } from '../../../types/markingRouter.js';
import { PaperSplitterService, type InterceptedSchemeImageMeta } from '../PaperSplitterService.js';
import { parseMarkingScope } from '../MarkingScopeUtils.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { ChatContextBuilder } from '../ChatContextBuilder.js';
import { createAIMessage } from '../../../utils/messageUtils.js';
import { MULTI_IMAGE_STEPS, formatMarkSchemeRequiredMessage, buildIntakePdfArtifact, type IntakePdfArtifact, type FreeTierPartialMarkingInfo, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';
import { formatRejectionTitle } from '../../../utils/TextNormalizationUtils.js';
import { filterPagesBySelectedRawIndices, buildPreRasterizationPlan, buildRawCombinedPageLimitError, planPreRasterFreeMultiPdfScope } from './PipelineQuotaHelpers.js';

export async function runIntakeRasterizationStage(ctx: PipelineExecutionContext): Promise<StageRunnerOutcome> {
    let { req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, questionOnlyResult, logStep } = ctx;
    // Determine authentication status early
    const userId = options.userId || null;
    const isAuthenticated = !!userId;

    // Extract options
    let model = options.model || 'auto';
    const examType = options.examType || 'GCE';
    const subject = options.subject || 'Mathematics';
    const level = options.level || 'A Level';
    const examBoard = options.examBoard || 'Edexcel';
    const paper = options.paper || '1';
    const year = options.year || '2023';
    const season = options.season || 'June';
    const inputQuestionNumber = options.questionNumber;
    let inputMarkingScheme = options.markingScheme;
    const userConfirmedPaper: UserConfirmedPaperPayload | undefined =
        options.userConfirmedPaper ||
        (typeof req.body?.userConfirmedPaper === 'string'
            ? (() => { try { return JSON.parse(req.body.userConfirmedPaper); } catch { return undefined; } })()
            : (req.body?.userConfirmedPaper && typeof req.body.userConfirmedPaper === 'object' ? req.body.userConfirmedPaper : undefined));
    const preInspectRejected = Boolean(
        options.preInspectRejected ||
        req.body?.preInspectRejected === true ||
        req.body?.preInspectRejected === 'true'
    );
    let preInspectReuse: ReturnType<typeof PreInspectService.consumeCachedGeometry> = {
        reusedByFileAndPage: new Map(),
        reusedPageCount: 0
    };
    let preInspectDbCandidate: {
        source: 'user_confirmed' | 'pre_inspect' | 'auto_catalog';
        paper: UserConfirmedPaperPayload;
        scheme?: any;
    } | null = null;
    let inputMarkingSchemeCameFromDb = false;

    // Determine selected tier (preserves 'fast' | 'thinking' | 'pro')
    const selectedTier = (options.model && options.model !== 'auto') ? options.model : getDefaultModel();
    actualModel = selectedTier;

    const debugClassification = process.env.DEBUG_RAW_CLASSIFICATION_RESPONSE === 'true';

    // Input Validation
    const logValidation = logStep('Input Validation', 'Validation');
    if (!files || files.length === 0) {
        throw new Error('No files uploaded.');
    }
    logValidation();

    // 🛡️ [DUPLICATE FILE DEDUPLICATION]:
    // If a user re-selects the student paper alongside the mark scheme (or attaches the same file twice),
    // deduplicate files with identical originalname + binary content in-place so the student paper is never rasterized or graded twice.
    if (files.length > 1) {
        const seenFileSignatures = new Set<string>();
        const dedupedFiles: Express.Multer.File[] = [];
        for (const file of files) {
            const cleanName = (file?.originalname || '').trim().toLowerCase();
            const contentHash = file?.buffer && file.buffer.length > 0
                ? crypto.createHash('sha256').update(file.buffer).digest('hex')
                : `${file?.size || 0}`;
            const sig = `${cleanName}::${contentHash}`;
            if (seenFileSignatures.has(sig)) {
                console.log(`🧹 [DEDUP-FILES] Dropping duplicate uploaded file "${file?.originalname}" (${file?.size || 0} bytes).`);
                continue;
            }
            seenFileSignatures.add(sig);
            dedupedFiles.push(file);
        }
        if (dedupedFiles.length > 0 && dedupedFiles.length < files.length) {
            files.length = 0;
            files.push(...dedupedFiles);
        }
    }

    // Sanitize and detect actual file types from binary magic bytes (protects against misnamed uploads / canvas exports)
    files.forEach(file => {
        if (file.buffer && file.buffer.length >= 4) {
            const buf = file.buffer;
            const pdfIdx = buf.indexOf('%PDF-');
            const isRealPdf = pdfIdx >= 0 && pdfIdx < 2048;
            const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
            const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
            const isWebp = buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';

            if (isRealPdf && file.mimetype !== 'application/pdf') {
                console.log(`🧼 [MIME-REPAIR] Corrected "${file.originalname}" to application/pdf based on %PDF- header.`);
                file.mimetype = 'application/pdf';
            } else if (file.mimetype === 'application/pdf' && !isRealPdf) {
                if (isJpeg) {
                    console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is JPEG. Correcting to image/jpeg.`);
                    file.mimetype = 'image/jpeg';
                } else if (isPng) {
                    console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is PNG. Correcting to image/png.`);
                    file.mimetype = 'image/png';
                } else if (isWebp) {
                    console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is WebP. Correcting to image/webp.`);
                    file.mimetype = 'image/webp';
                }
            }
        }
    });

    // Determine Input Type
    const firstMime = files[0].mimetype;
    let isPdf = files.length === 1 && firstMime === 'application/pdf';
    let isMultiplePdfs = files.length > 1 && files.every(f => f.mimetype === 'application/pdf');
    let isSingleImage = files.length === 1 && !isPdf && firstMime.startsWith('image/');
    let isMultipleImages = files.length > 1 && files.every(f => f.mimetype?.startsWith('image/'));
    let isMixedUpload = files.length > 1 && !isMultiplePdfs && !isMultipleImages && files.every(f =>
        f.mimetype === 'application/pdf' || f.mimetype?.startsWith('image/')
    );

    let inputType = isPdf
        ? 'PDF'
        : isMultiplePdfs
            ? 'Multiple PDFs'
            : isSingleImage
                ? 'Single Image'
                : isMultipleImages
                    ? 'Multiple Images'
                    : isMixedUpload
                        ? 'Mixed (Images + PDFs)'
                        : 'Unknown';
    console.log(`[INPUT TYPE] Detected: ${inputType} (${files.length} files)`);

    // --- Stage 1A One-Time Digital PDF Text Extraction ($0.00, Poppler pdftotext / GS fallback) ---
    const intakePdfArtifacts = new Map<number, IntakePdfArtifact>();
    const pdfTargets = files
        .map((file, idx) => ({ file, idx }))
        .filter(({ file }) => file?.mimetype === 'application/pdf' && file.buffer && file.buffer.length >= 8);
    if (pdfTargets.length > 0) {
        await Promise.all(
            pdfTargets.map(async ({ file, idx }) => {
                const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
                const extracted = await PdfProcessingService.extractPdfPagesText(file.buffer).catch(() => null);
                const artifact = buildIntakePdfArtifact({
                    fileIndex: idx,
                    originalName: file.originalname || `document-${idx}.pdf`,
                    sha256,
                    extracted,
                });
                intakePdfArtifacts.set(idx, artifact);
                console.log(
                    `📄 [INTAKE-PDF-TEXT] "${artifact.originalName}": ${artifact.pageCount}p | digital=${artifact.isDigitalTextRich} (bornDigital=${artifact.hasDigitalTextLayer}, nonEmpty=${artifact.nonEmptyPageCount}/${artifact.pageCount}, chars=${artifact.totalChars.toLocaleString()}${artifact.hasCorruptedGlyphs ? ', corruptedGlyphs=true' : ''})`
                );
            })
        );
    }
    ctx.intakePdfArtifacts = intakePdfArtifacts;

    // --- Hoisted Page Limits (shared DRY rule via PreFlightRules.ts) ---
    const pageLimits = resolvePageLimits(userId, (req as any).userPlan);
    const {
        userPlan,
        isFreeUser,
        isProOrUltra,
        maxPagesLimit: MAX_PAGES_LIMIT,
        maxFreePages: MAX_FREE_PAGES,
        maxRawCombinedPages: MAX_RAW_COMBINED_PAGES,
        effectiveMaxPages,
    } = pageLimits;
    const buildRawCombinedLimitError = (totalRawPages: number) =>
        buildRawCombinedPageLimitError(totalRawPages, MAX_RAW_COMBINED_PAGES);
    const pdfMaxPagesOption = isProOrUltra ? undefined : MAX_RAW_COMBINED_PAGES;
    const getPageLimitErrorMessage = (count?: number) =>
        buildRawCombinedLimitError(count || MAX_RAW_COMBINED_PAGES + 1).userMessage;

    const preFlightBucket = (options as any)?._preFlightPaperBucket;

    // --- Fast Pre-Rasterization Credit Balance Gate (10ms fail-fast if balance <= 0) ---
    if (!preFlightBucket && userId && userId !== 'anonymous') {
        const preFlightCreditCheck = await checkCredits(userId, 0.020, userPlan);
        if (!preFlightCreditCheck.canProceed) {
            throw new Error(preFlightCreditCheck.warning);
        }
    }

    // --- Declare variables at proper scope ---
    let standardizedPages: StandardizedPage[] = [];
    let lightweightPages: StandardizedPage[] = [];
    let geometryResults: any[] = [];
    let interceptedSchemeImages: string[] = [];
    const interceptedSchemeMeta: InterceptedSchemeImageMeta[] = [];
    let isUserSelectedPageChunk = false;
    let pagesEjected = false;
    let freeTierPartialMarkingInfo: FreeTierPartialMarkingInfo | undefined = undefined;
    let preUploadedOriginalFilesPromise: Promise<any> | undefined = undefined;
    let allPagesOcrData: PageOcrResult[] = [];
    let markingTasks: MarkingTask[] = [];
    let pdfContext: any = null;
    let pageDimensionsMap = new Map<number, { width: number; height: number }>();
    const earlyMarkingScope = parseMarkingScope(options.customText);
    let earlyPrunedPdfMarkingScope: ReturnType<typeof parseMarkingScope> = null;
    let resolvedLlmMarkingScope: ReturnType<typeof parseMarkingScope> = null;
    const sseThumbnailCache = new Map<number, string>();
    // LLM-first PDF document role classification (replaces brittle filename & header keyword regexes).
    // Reuses Pre-Inspect cached geometry or SHA-256 cache first ($0 extra); falls back to lite LLM text/vision.
    const pdfHeaderPeekMap = new Map<Express.Multer.File, Awaited<ReturnType<typeof PdfProcessingService.peekPdfMarkSchemeMetadata>>>();
    const pdfRoleMap = new Map<Express.Multer.File, PdfDocumentRoleResult>();
    const getExplicitUserFileRole = (f?: Express.Multer.File, idx?: number): 'student_work' | 'mark_scheme' | 'question_paper' | undefined => {
        if (!options.fileRoles || !f) return undefined;
        const resolvedIdx = typeof idx === 'number' && idx >= 0 ? idx : files.indexOf(f);
        if (resolvedIdx >= 0 && options.fileRoles[String(resolvedIdx)]) {
            return options.fileRoles[String(resolvedIdx)];
        }
        const lowerName = (f.originalname || '').trim().toLowerCase();
        if (lowerName && options.fileRoles[lowerName]) {
            return options.fileRoles[lowerName];
        }
        return undefined;
    };
    const classifyAndStorePdfRole = async (f: Express.Multer.File) => {
        const userRoleOverride = getExplicitUserFileRole(f);
        const hash = crypto.createHash('sha256').update(f.buffer).digest('hex');
        const preInspectCachedGeos = PreInspectService.getCachedFileGeometriesByHash(hash, userId || undefined);
        const roleRes = await ImageGeometryService.classifyPdfDocumentRole({
            pdfBuffer: f.buffer,
            originalName: f.originalname,
            usageTracker,
            preInspectCachedGeos,
            phase: 'preFlight'
        });
        if (userRoleOverride === 'mark_scheme') {
            console.log(`🏷️ [USER FILE ROLE] Overriding PDF "${f.originalname}" -> mark_scheme (user selection).`);
            roleRes.document_role = 'mark_scheme';
            roleRes.isDigitalMarkScheme = roleRes.hasTextLayer;
            roleRes.isStudentPaper = false;
        } else if (userRoleOverride === 'student_work' || userRoleOverride === 'question_paper') {
            if (roleRes.document_role === 'mark_scheme') {
                console.log(`🏷️ [USER FILE ROLE] Overriding PDF "${f.originalname}" -> ${userRoleOverride} (user selection).`);
            }
            roleRes.document_role = 'student_paper';
            roleRes.isDigitalMarkScheme = false;
            roleRes.isStudentPaper = true;
        }
        pdfRoleMap.set(f, roleRes);
        (f as any)._documentRole = roleRes.document_role;
        pdfHeaderPeekMap.set(f, {
            headerText: roleRes.headerText,
            hasTextLayer: roleRes.hasTextLayer,
            isDigitalMarkScheme: roleRes.isDigitalMarkScheme,
            isStudentPaper: roleRes.isStudentPaper,
            isExaminerReport: roleRes.isExaminerReport
        });
        if (roleRes.headerText) {
            (f as any)._pdfHeaderText = roleRes.headerText;
        }
    };
    if (!preFlightBucket && Array.isArray(files) && files.length > 0) {
        await Promise.all(
            files
                .filter(f => f?.mimetype === 'application/pdf' && f?.buffer)
                .map(classifyAndStorePdfRole)
        );
    }
    const isExplicitMarkSchemePdfFile = (f: Express.Multer.File) => {
        if (f?.mimetype !== 'application/pdf') return false;
        const userRoleOverride = getExplicitUserFileRole(f);
        if (userRoleOverride === 'mark_scheme') return true;
        if (userRoleOverride === 'student_work' || userRoleOverride === 'question_paper') return false;
        return pdfRoleMap.get(f)?.document_role === 'mark_scheme';
    };
    const isExaminerReportPdfFile = (f: Express.Multer.File) => {
        if (f?.mimetype !== 'application/pdf') return false;
        return pdfRoleMap.get(f)?.document_role === 'examiner_report';
    };
    let hasNonSchemeStudentFiles = files.some(f => !isExplicitMarkSchemePdfFile(f) && !isExaminerReportPdfFile(f));
    const deferredSchemePdfFiles: Express.Multer.File[] = [];
    const deferredExaminerReportPdfFiles: Express.Multer.File[] = [];

    // 🛡️ [SESSION-CONTEXT AUTO-MERGE FOR MARK SCHEME FOLLOW-UP]:
    // If the student uploaded ONLY a Mark Scheme PDF via the bottom chat bar in an existing session
    // that already has an unmarked uploaded student paper (paused or awaiting mark scheme),
    // automatically fetch and merge the earlier student file(s) from the session so we grade them together!
    if (!preFlightBucket && !hasNonSchemeStudentFiles && files.length > 0 && options.sessionId && !String(options.sessionId).startsWith('temp-')) {
        try {
            const { FirestoreService } = await import('../../firestoreService.js');
            const existingSession = await FirestoreService.getUnifiedSession(options.sessionId);
            const sessionMsgs = Array.isArray(existingSession?.messages) ? existingSession!.messages : [];
            const hasAlreadyMarkedPaper = sessionMsgs.some((m: any) => m?.role === 'assistant' && Boolean(m?.markingContext));
            if (!hasAlreadyMarkedPaper && sessionMsgs.length > 0) {
                const prevStudentUserMsg = [...sessionMsgs].reverse().find((m: any) =>
                    m?.role === 'user' &&
                    (
                        (Array.isArray(m.pdfContexts) && m.pdfContexts.length > 0) ||
                        (Array.isArray(m.imageDataArray) && m.imageDataArray.length > 0) ||
                        Boolean(m.imageLink)
                    )
                ) as any;

                if (prevStudentUserMsg) {
                    const recoveredFiles: Express.Multer.File[] = [];
                    const downloadAsMulterFile = async (url: string, fallbackName: string, fallbackMime: string) => {
                        if (!url || !/^https?:\/\//i.test(url)) return null;
                        try {
                            const resp = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 20000 });
                            const buf = Buffer.from(resp.data);
                            if (!buf || buf.length === 0) return null;
                            const mime = (resp.headers?.['content-type'] as string) || fallbackMime;
                            return {
                                fieldname: 'files',
                                originalname: fallbackName,
                                encoding: '7bit',
                                mimetype: mime.split(';')[0].trim(),
                                buffer: buf,
                                size: buf.length
                            } as Express.Multer.File;
                        } catch (dlErr) {
                            console.warn(`⚠️ [SESSION-MERGE] Failed to fetch prior student file "${fallbackName}":`, dlErr instanceof Error ? dlErr.message : String(dlErr));
                            return null;
                        }
                    };

                    if (Array.isArray(prevStudentUserMsg.pdfContexts) && prevStudentUserMsg.pdfContexts.length > 0) {
                        for (let i = 0; i < prevStudentUserMsg.pdfContexts.length; i++) {
                            const pdf = prevStudentUserMsg.pdfContexts[i];
                            const url = pdf?.url || prevStudentUserMsg.originalPdfLink || prevStudentUserMsg.imageLink;
                            const name = pdf?.originalFileName || `student-paper-${i + 1}.pdf`;
                            const f = await downloadAsMulterFile(url, name, 'application/pdf');
                            if (f) recoveredFiles.push(f);
                        }
                    } else if (Array.isArray(prevStudentUserMsg.imageDataArray) && prevStudentUserMsg.imageDataArray.length > 0) {
                        for (let i = 0; i < prevStudentUserMsg.imageDataArray.length; i++) {
                            const item = prevStudentUserMsg.imageDataArray[i];
                            const url = typeof item === 'string' ? item : item?.url;
                            const name = (typeof item === 'object' && item?.originalFileName) || `student-page-${i + 1}.jpg`;
                            const f = await downloadAsMulterFile(url, name, 'image/jpeg');
                            if (f) recoveredFiles.push(f);
                        }
                    } else if (prevStudentUserMsg.imageLink) {
                        const name = prevStudentUserMsg.originalFileName || prevStudentUserMsg.fileName || 'student-paper.jpg';
                        const mime = /\.pdf$/i.test(name) ? 'application/pdf' : 'image/jpeg';
                        const f = await downloadAsMulterFile(prevStudentUserMsg.imageLink, name, mime);
                        if (f) recoveredFiles.push(f);
                    }

                    if (recoveredFiles.length > 0) {
                        // Classify recovered PDFs via LLM/cache so isExplicitMarkSchemePdfFile knows they are student papers
                        await Promise.all(
                            recoveredFiles
                                .filter(f => f.mimetype === 'application/pdf' && f.buffer)
                                .map(classifyAndStorePdfRole)
                        );
                        files.unshift(...recoveredFiles);
                        hasNonSchemeStudentFiles = files.some(f => !isExplicitMarkSchemePdfFile(f) && !isExaminerReportPdfFile(f));
                        console.log(`🔗 [SESSION-MERGE] Automatically paired ${recoveredFiles.length} previously uploaded student file(s) from session ${options.sessionId} with the newly uploaded Mark Scheme!`);
                    }
                }
            }
        } catch (mergeErr) {
            console.warn('⚠️ [SESSION-MERGE] Non-fatal error while checking session for prior student files:', mergeErr instanceof Error ? mergeErr.message : String(mergeErr));
        }
    }

    // Recompute input type flags in case SESSION-MERGE added student file(s)
    isPdf = files.length === 1 && files[0].mimetype === 'application/pdf';
    isMultiplePdfs = files.length > 1 && files.every(f => f.mimetype === 'application/pdf');
    isSingleImage = files.length === 1 && !isPdf && files[0].mimetype?.startsWith('image/');
    isMultipleImages = files.length > 1 && files.every(f => f.mimetype?.startsWith('image/'));
    isMixedUpload = files.length > 1 && !isMultiplePdfs && !isMultipleImages && files.every(f =>
        f.mimetype === 'application/pdf' || f.mimetype?.startsWith('image/')
    );
    inputType = isPdf
        ? 'PDF'
        : isMultiplePdfs
            ? 'Multiple PDFs'
            : isSingleImage
                ? 'Single Image'
                : isMultipleImages
                    ? 'Multiple Images'
                    : isMixedUpload
                        ? 'Mixed (Images + PDFs)'
                        : 'Unknown';

    let deferVisionUntilAfterPageGate = false;
    let runVisionOrientationOnPages: (targetPages: StandardizedPage[]) => Promise<void> = async () => {};
    let logGeometryComplete: () => void = () => {};
    let newStandardizedPages: StandardizedPage[] = [];
    let newLightweightPages: StandardizedPage[] = [];
    let newGeometryResults: any[] = [];
    let disableDuplicateQuestionScoping = false;
    let lastRejectionReason = 'Image is blurry, blank, unreadable, or not mathematics content.';
    let isPageLandscape: (p?: StandardizedPage) => boolean = (p?: StandardizedPage) => Boolean(p && p.width > p.height);
    let documentLayoutPolicy: any = null;
    let isMajoritySpreadBatch = false;

    if (preFlightBucket) {
        standardizedPages = preFlightBucket.standardizedPages || [];
        lightweightPages = preFlightBucket.lightweightPages || [];
        geometryResults = preFlightBucket.geometryResults || [];
        interceptedSchemeImages = preFlightBucket.interceptedSchemeImages || [];
        if (Array.isArray(preFlightBucket.deferredSchemePdfFiles)) {
            deferredSchemePdfFiles.push(...preFlightBucket.deferredSchemePdfFiles);
        }
        if (Array.isArray(preFlightBucket.deferredExaminerReportPdfFiles)) {
            deferredExaminerReportPdfFiles.push(...preFlightBucket.deferredExaminerReportPdfFiles);
        }
        pagesEjected = interceptedSchemeImages.length > 0 || deferredSchemePdfFiles.length > 0;
    } else {
    // --- Conditional Routing (PDF first) ---
    if (isPdf || isMultiplePdfs) {
        // --- Multi-File / PDF Path ---
        progressCallback(createProgressData(1, `Preparing ${inputType} processing...`, MULTI_IMAGE_STEPS));

        // Stage 1: Standardization
        const preRasterPlan = await buildPreRasterizationPlan({
            files,
            isExplicitMarkSchemePdfFile,
            hasNonSchemeStudentFiles,
            selectedRawPageIndices: options.selectedRawPageIndices
        });

        if (isPdf) {
            const filePlan = preRasterPlan.plans[0];
            let effectiveSelectedPageIndices: number[] | undefined = filePlan?.selectedLocalPageIndices?.length
                ? filePlan.selectedLocalPageIndices
                : undefined;

            // Early page-range pruning for single PDF uploads when user explicitly requests physical page range (e.g. "mark page 1 to 3")
            if (
                !effectiveSelectedPageIndices &&
                earlyMarkingScope?.type === 'pages' &&
                earlyMarkingScope.minPage !== undefined &&
                earlyMarkingScope.maxPage !== undefined
            ) {
                const maxKnownPages = preRasterPlan.totalKnownRawPages || earlyMarkingScope.maxPage;
                const clampedStart = Math.max(1, earlyMarkingScope.minPage);
                const clampedEnd = Math.min(earlyMarkingScope.maxPage, maxKnownPages);
                if (clampedStart <= clampedEnd && clampedEnd < maxKnownPages) {
                    const indices: number[] = [];
                    const includeCoverForMetadata = clampedStart > 1;
                    if (includeCoverForMetadata) {
                        indices.push(0); // Preserve cover page (index 0) for exam paper code detection
                    }
                    for (let p = clampedStart; p <= clampedEnd; p++) {
                        indices.push(p - 1);
                    }
                    effectiveSelectedPageIndices = indices;
                    earlyPrunedPdfMarkingScope = includeCoverForMetadata
                        ? {
                            ...earlyMarkingScope,
                            minPage: 2,
                            maxPage: indices.length
                        }
                        : earlyMarkingScope;
                    console.log(`✂️ [EARLY-PDF-SCOPE] Pruning single PDF rasterization to ${indices.length}/${maxKnownPages} page(s) for scope "${earlyMarkingScope.label}" (0-based indices: ${indices.join(', ')}).`);
                }
            }

            const effectivePreRasterRawPages = effectiveSelectedPageIndices
                ? effectiveSelectedPageIndices.length
                : preRasterPlan.hasValidSelectedRawPages
                    ? preRasterPlan.plans.reduce((sum, p) => sum + (p.selectedLocalPageIndices?.length ?? 0), 0)
                    : preRasterPlan.totalKnownRawPages;
            if (!isProOrUltra && effectivePreRasterRawPages > MAX_RAW_COMBINED_PAGES) {
                throw buildRawCombinedLimitError(effectivePreRasterRawPages);
            }
            const expectedThumbnailCount = Math.min(
                25,
                earlyPrunedPdfMarkingScope?.type === 'pages' && (earlyPrunedPdfMarkingScope.minPage ?? 1) > 1
                    ? Math.max(1, effectivePreRasterRawPages - 1)
                    : effectivePreRasterRawPages
            );
            progressCallback({
                ...createProgressData(1, 'Converting PDF...', MULTI_IMAGE_STEPS),
                ...(expectedThumbnailCount > 0 ? { expectedThumbnailCount } : {})
            } as any);
            const pdfBuffer = files[0].buffer;
            const originalFileName = files[0].originalname || 'document.pdf';
            const hasSelectedPages = Boolean(effectiveSelectedPageIndices?.length);
            stepTimings['pdf_conversion'] = { start: Date.now() };

            // ⚡ FAST PRE-RASTERIZATION SUBJECT GATE (3 sample pages at 96 DPI, ~2-3s):
            // For large single PDFs (>6 pages) without a mark scheme or generic-rubric override,
            // sample start/middle/end pages at 96 DPI before spending 15-100s rasterizing every page at 220 DPI.
            // If all sampled pages are the same unsupported academic subject (and none is a mark scheme),
            // short-circuit immediately with the "Marking Scheme Required" prompt.
            const allowGenericOverride = Boolean(
                options.allowGenericSubjectMarking || req.body?.allowGenericSubjectMarking === 'true'
            );
            const hasPreInspectToken = Boolean(options.preInspectToken || req.body?.preInspectToken);
            // Standardized all-subject flow: never reject academic subjects before rasterization for missing MS;
            // Stage 2 automatically resolves official DB schemes first and falls back to General AI Rubric.
            const shouldRunFastSubjectSample = false;

            if (shouldRunFastSubjectSample) {
                try {
                    const candidateIndices = effectiveSelectedPageIndices?.length
                        ? effectiveSelectedPageIndices
                        : Array.from({ length: effectivePreRasterRawPages }, (_, i) => i);
                    const sampleIndices = Array.from(
                        new Set([
                            candidateIndices[0],
                            candidateIndices[Math.floor(candidateIndices.length / 2)],
                            candidateIndices[candidateIndices.length - 1]
                        ])
                    ).filter((n) => Number.isInteger(n) && n >= 0);

                    if (sampleIndices.length >= 2) {
                        const samplePages = await PdfProcessingService.convertPdfToImages(pdfBuffer, {
                            density: 96,
                            selectedPageIndices: sampleIndices
                        });
                        if (samplePages.length >= 2) {
                            const sampleGeos = await Promise.all(
                                samplePages.map((p) =>
                                    ImageGeometryService.analyze(
                                        p.imageData,
                                        p.width || 1000,
                                        p.height || 1400,
                                        'fast',
                                        usageTracker
                                    ).catch(() => null)
                                )
                            );
                            const validGeos = sampleGeos.filter((g): g is NonNullable<typeof g> => Boolean(g));
                            const anyMarkScheme = validGeos.some((g) => g.is_marking_scheme === true);
                            const allUnsupportedAcademic =
                                validGeos.length === samplePages.length &&
                                !anyMarkScheme &&
                                validGeos.every(
                                    (g) =>
                                        g.detected_subject === 'ENGLISH_LITERATURE' ||
                                        (g.detected_subject === 'UNSUPPORTED_SUBJECT' &&
                                            isRecognizedAcademicSubject(g.unsupported_subject_name))
                                );

                            if (allUnsupportedAcademic) {
                                const subjectName =
                                    validGeos[0].detected_subject === 'ENGLISH_LITERATURE'
                                        ? 'English Literature'
                                        : (validGeos[0].unsupported_subject_name || 'this subject').trim();
                                const hasHandwriting = validGeos.some((g) => g.has_handwriting === true);
                                const paperCodeHint = validGeos.map((g) => g.paper_code_hint).find(Boolean);
                                const guidedMessage = formatMarkSchemeRequiredMessage(subjectName);
                                const shortReason = `Unsupported subject (${subjectName}): Marking scheme required for this subject.`;

                                console.log(
                                    `⚡ [FAST SUBJECT GATE] Sampled ${validGeos.length}/${effectivePreRasterRawPages} pages at 96 DPI — all detected as ${subjectName} with no mark scheme. Short-circuiting before full 220 DPI rasterization.`
                                );

                                const fileSizeBytes = files[0].buffer.length;
                                const earlyPdfContext = {
                                    originalFileType: 'pdf' as const,
                                    originalPdfLink: null as string | null,
                                    originalPdfDataUrl: null as string | null,
                                    originalFileName,
                                    fileSize: fileSizeBytes,
                                    fileSizeMB: (fileSizeBytes / (1024 * 1024)).toFixed(2) + ' MB'
                                };
                                const uploadResult = await SessionManagementService.uploadOriginalFiles(
                                    files,
                                    userId || 'anonymous',
                                    submissionId,
                                    !!userId,
                                    earlyPdfContext
                                );
                                if (uploadResult.originalImageLinks?.[0]) {
                                    earlyPdfContext.originalPdfLink = uploadResult.originalImageLinks[0];
                                }
                                const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
                                    files,
                                    true,
                                    false,
                                    earlyPdfContext
                                );
                                const userMessage = SessionManagementService.createUserMessageForDatabase(
                                    {
                                        content: options.customText || 'Uploaded document for analysis',
                                        files,
                                        isPdf: true,
                                        isMultiplePdfs: false,
                                        sessionId: options.sessionId || submissionId,
                                        model: actualModel,
                                        pdfContext: earlyPdfContext
                                    },
                                    structuredImageDataArray,
                                    structuredPdfContexts,
                                    uploadResult.originalImageLinks
                                );
                                const aiMessage: any = createAIMessage({
                                    content: guidedMessage,
                                    messageId: req.body?.aiMessageId
                                });
                                aiMessage.requiresMarkingScheme = true;
                                aiMessage.detectedSubjectName = subjectName;
                                aiMessage.hasDetectedHandwriting = hasHandwriting;
                                aiMessage.uploadedPageCount = effectivePreRasterRawPages;
                                if (paperCodeHint) {
                                    aiMessage.paperCodeHint = paperCodeHint;
                                }
                                const fastGateInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                                    geometryResults: validGeos,
                                    standardizedPages: samplePages,
                                    files
                                });
                                if (fastGateInspection) {
                                    aiMessage.uploadedFileInspection = fastGateInspection;
                                }

                                const markingContext: MarkingSessionContext = {
                                    req,
                                    submissionId,
                                    startTime,
                                    userMessage,
                                    aiMessage,
                                    questionDetection: options.markingScheme,
                                    globalQuestionText: options.customText || originalFileName,
                                    sessionTitleOverride: formatRejectionTitle(guidedMessage, subjectName, true),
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
                                    requiresMarkingScheme: true,
                                    annotatedOutput: [],
                                    results: [],
                                    warning: 'CONTENT_REJECTED',
                                    processingStats: {
                                        totalLLMTokens: usageTracker.getTotalTokens(),
                                        mathpixCalls: 0
                                    },
                                    originalFileType: earlyPdfContext.originalFileType,
                                    originalPdfLink: earlyPdfContext.originalPdfLink,
                                    originalPdfDataUrl: earlyPdfContext.originalPdfDataUrl,
                                    originalFileName: earlyPdfContext.originalFileName
                                };
                                progressCallback({ type: 'complete', result: finalOutput });
                                console.log(`✅ [EARLY EXIT] Fast subject gate persisted rejected session: ${sessionResult.sessionId} | Reason: ${shortReason}`);
                                ctx.actualModel = actualModel;
                                ctx.totalLLMTokens = totalLLMTokens;
                                return { earlyReturn: finalOutput };
                            }
                        }
                    }
                } catch (fastSampleErr) {
                    console.warn('⚠️ [FAST SUBJECT GATE] Sample check failed, proceeding to full rasterization:', fastSampleErr);
                }
            }

            // Use pdfMaxPagesOption so Pro/Ultra have no limit and Free combined Question + Mark Scheme PDFs can exempt MS pages in Stage 2
            standardizedPages = await PdfProcessingService.convertPdfToImages(pdfBuffer, {
                ...(hasSelectedPages ? {} : { maxPages: pdfMaxPagesOption, maxPagesErrorMessage: getPageLimitErrorMessage }),
                ...(hasSelectedPages ? { selectedPageIndices: effectiveSelectedPageIndices } : {})
            });

            // Enforce Raw Combined Page Limit before Stage 2 mark-scheme exemption
            if (standardizedPages.length > MAX_RAW_COMBINED_PAGES) {
                throw buildRawCombinedLimitError(standardizedPages.length);
            }
            // Set originalFileName, _sourceIndex, and preserve global _rawPageIndex
            standardizedPages.forEach((page, idx) => {
                page.originalFileName = originalFileName;
                (page as any)._sourceIndex = 0;
                (page as any)._localPdfPageIndex = effectiveSelectedPageIndices
                    ? effectiveSelectedPageIndices[idx]
                    : page.pageIndex;
                (page as any)._rawPageIndex = effectiveSelectedPageIndices
                    ? effectiveSelectedPageIndices[idx]
                    : (filePlan?.globalRawOffset ?? 0) + page.pageIndex;
                page.pageIndex = idx;
            });

            if (stepTimings['pdf_conversion']) {
                stepTimings['pdf_conversion'].duration = Date.now() - stepTimings['pdf_conversion'].start;
            }
            if (standardizedPages.length === 0) throw new Error('PDF conversion yielded no pages.');
            progressCallback(createProgressData(1, `Converted PDF to ${standardizedPages.length} pages.`, MULTI_IMAGE_STEPS));
        } else if (isMultiplePdfs) {
            // Fast pre-rasterization combined page-count gate for multi-PDF uploads
            const effectivePreRasterRawPages = preRasterPlan.hasValidSelectedRawPages
                ? preRasterPlan.plans.reduce((sum, p) => sum + (p.selectedLocalPageIndices?.length ?? 0), 0)
                : preRasterPlan.totalKnownRawPages;
            if (!isProOrUltra && effectivePreRasterRawPages > MAX_RAW_COMBINED_PAGES) {
                throw buildRawCombinedLimitError(effectivePreRasterRawPages);
            }
            const preRasterFreeScope = planPreRasterFreeMultiPdfScope({
                files,
                plans: preRasterPlan.plans,
                hasValidSelectedRawPages: preRasterPlan.hasValidSelectedRawPages,
                isFreeUser,
                maxFreePages: MAX_FREE_PAGES,
                pdfHeaderPeekMap
            });
            if (preRasterFreeScope) {
                freeTierPartialMarkingInfo = preRasterFreeScope.partialMarkingInfo;
                for (const plan of preRasterPlan.plans) {
                    if (plan.isDeferredMarkScheme || plan.isExplicitMarkScheme) continue;
                    if (plan.fileIndex !== preRasterFreeScope.selectedFileIndex) {
                        plan.selectedLocalPageIndices = [];
                    } else if (preRasterFreeScope.paper1SelectedLocalPageIndices) {
                        plan.selectedLocalPageIndices = preRasterFreeScope.paper1SelectedLocalPageIndices;
                    }
                }
                console.log(
                    `⚡ [PRE-RASTER FREE AUTO-SCOPE] Free user uploaded ${preRasterFreeScope.partialMarkingInfo.totalUploadedPages} pages across multiple digital PDFs. Auto-marking "${preRasterFreeScope.partialMarkingInfo.markedLabel}" (${preRasterFreeScope.partialMarkingInfo.markedPageCount}p) and skipping ${preRasterFreeScope.partialMarkingInfo.skippedPaperGroups.length} remaining paper(s) before rasterization (0 wasted LLM calls).`
                );
            }

            // Multiple PDFs processing
            const expectedMultiPdfThumbnailCount = Math.min(
                25,
                files.reduce((sum, file, idx) => {
                    if (hasNonSchemeStudentFiles && (isExplicitMarkSchemePdfFile(file) || isExaminerReportPdfFile(file))) return sum;
                    const plan = preRasterPlan.plans[idx];
                    const pages = preRasterPlan.hasValidSelectedRawPages
                        ? (plan?.selectedLocalPageIndices?.length ?? 0)
                        : (plan?.rawPageCount ?? 0);
                    return sum + pages;
                }, 0)
            );
            progressCallback({
                ...createProgressData(1, `Converting ${files.length} PDFs in parallel...`, MULTI_IMAGE_STEPS),
                ...(expectedMultiPdfThumbnailCount > 0 ? { expectedThumbnailCount: expectedMultiPdfThumbnailCount } : {})
            } as any);
            stepTimings['pdf_conversion'] = { start: Date.now() };

            const pdfConversionPromises = files.map(async (file, index) => {
                if (hasNonSchemeStudentFiles && isExaminerReportPdfFile(file)) {
                    deferredExaminerReportPdfFiles.push(file);
                    console.log(`⏭️  [DEFERRED-ER-PDF] Holding Examiner Report PDF "${file.originalname}" off Stage 1 rasterization for lightweight digital-text parsing & auto-catalog.`);
                    return { index, pdfPages: [] };
                }
                if (hasNonSchemeStudentFiles && isExplicitMarkSchemePdfFile(file)) {
                    deferredSchemePdfFiles.push(file);
                    console.log(`⏭️  [DEFERRED-MS-PDF] Holding Mark Scheme PDF "${file.originalname}" off Stage 1 rasterization until DB pre-check.`);
                    return { index, pdfPages: [] };
                }
                const filePlan = preRasterPlan.plans[index];
                if (Array.isArray(filePlan?.selectedLocalPageIndices) && filePlan.selectedLocalPageIndices.length === 0) {
                    console.log(`⏭️  [PAGE-CHUNK] Skipping PDF ${index + 1} (${file.originalname}) before rasterization — 0 pages in selectedRawPageIndices.`);
                    return { index, pdfPages: [] };
                }
                try {
                    const hasSelectedPages = Boolean(filePlan?.selectedLocalPageIndices?.length);
                    const pdfPages = await PdfProcessingService.convertPdfToImages(file.buffer, {
                        ...(hasSelectedPages ? {} : { maxPages: pdfMaxPagesOption, maxPagesErrorMessage: getPageLimitErrorMessage }),
                        ...(hasSelectedPages ? { selectedPageIndices: filePlan!.selectedLocalPageIndices } : {})
                    });
                    if (pdfPages.length === 0) {
                        console.warn(`PDF ${index + 1} (${file.originalname}) yielded no pages.`);
                        return { index, pdfPages: [] };
                    }

                    // Enforce Raw Combined Page Limit per PDF
                    if (pdfPages.length > MAX_RAW_COMBINED_PAGES) {
                        throw buildRawCombinedLimitError(pdfPages.length);
                    }

                    // Store original index and preserve global _rawPageIndex before sequential re-indexing
                    pdfPages.forEach((page) => {
                        page.originalFileName = file.originalname || `pdf-${index + 1}.pdf`;
                        (page as any)._sourceIndex = index;
                        (page as any)._localPdfPageIndex = page.pageIndex;
                        if (filePlan?.globalRawOffset !== null && filePlan?.globalRawOffset !== undefined) {
                            (page as any)._rawPageIndex = filePlan.globalRawOffset + page.pageIndex;
                        }
                    });

                    return { index, pdfPages };
                } catch (error: any) {
                    console.error(`❌ Failed to convert PDF ${index + 1} (${file.originalname}):`, error);
                    
                    // 🛡️ LET CUSTOM UNREADABLE / USER-FACING ERRORS BUBBLE UP TO THE CONTROLLER
                    if (error instanceof UserFacingError || error.message?.includes('PDF_UNREADABLE') || error.message?.includes('limited to grading') || error.message?.includes('exceeds the maximum limit')) {
                        throw error;
                    }
                    
                    // 🚨 Fallback for generic size/complexity failures
                    throw new Error(`Failed to process document "${file.originalname}". The file may be too large or complex. Please try uploading it in smaller batches.`);
                }
            });

            const results = await Promise.all(pdfConversionPromises);

            // Combine results and maintain sequential page indices
            const allPdfPages: StandardizedPage[] = [];
            results.forEach((result: any) => {
                if (result && result.pdfPages && result.pdfPages.length > 0) {
                    result.pdfPages.forEach((page: any) => {
                        page.pageIndex = allPdfPages.length;
                        allPdfPages.push(page);
                    });
                }
            });

            if (stepTimings['pdf_conversion']) {
                stepTimings['pdf_conversion'].duration = Date.now() - stepTimings['pdf_conversion'].start;
            }

            standardizedPages = allPdfPages;

            // Enforce Raw Combined Ceiling for Multiple PDFs (Mark Scheme pages are exempted after Stage 2 Geometry)
            if (standardizedPages.length > MAX_RAW_COMBINED_PAGES) {
                throw buildRawCombinedLimitError(standardizedPages.length);
            }

            if (standardizedPages.length === 0) throw new Error('All PDF conversions yielded no pages.');
            progressCallback(createProgressData(1, `Converted ${files.length} PDFs to ${standardizedPages.length} total pages.`, MULTI_IMAGE_STEPS));
        }

        // Dimension extraction after conversion (reliable via sharp on buffers)
        progressCallback(createProgressData(1, `Extracting dimensions for ${standardizedPages.length} converted page(s)...`, MULTI_IMAGE_STEPS));
        try {
            await Promise.all(standardizedPages.map(async (page, i) => {
                if (page.width && page.height) return; // Already populated by PdfProcessingService
                const base64Data = page.imageData.split(',')[1];
                if (!base64Data) {
                    console.warn(`[DIMENSIONS - PDF Path] Invalid base64 data for page ${i}, skipping.`);
                    page.width = 0; page.height = 0; return;
                }
                const imageBuffer = Buffer.from(base64Data, 'base64');
                const metadata = await sharp(imageBuffer).metadata();
                if (!metadata.width || !metadata.height) {
                    console.warn(`[DIMENSIONS - PDF Path] Sharp failed to get valid dimensions for page ${i}.`);
                }
                page.width = metadata.width || 0;
                page.height = metadata.height || 0;
            }));
            progressCallback(createProgressData(1, 'Dimension extraction complete.', MULTI_IMAGE_STEPS));
        } catch (dimensionError) {
            console.error('❌ Error during PDF dimension extraction:', dimensionError);
            throw new Error(`Failed during PDF dimension extraction: ${dimensionError instanceof Error ? dimensionError.message : 'Unknown error'}`);
        }

        // Handle PDF upload and context setup
        if (isPdf && !isMultiplePdfs) {
            // Single PDF (single-page or multi-page) - set pdfContext
            const pageCount = standardizedPages.length;
            progressCallback(createProgressData(2, pageCount === 1 ? 'Processing as single converted page...' : 'Processing multi-page PDF...', MULTI_IMAGE_STEPS));

            // Defer original PDF upload to background (preUploadedOriginalFilesPromise) so Stage 1 doesn't block 2-5s
            const originalPdfLink = null;
            const originalPdfDataUrl = null;

            // Calculate file size for single PDF
            const fileSizeBytes = files[0].buffer.length;
            const fileSizeMB = (fileSizeBytes / (1024 * 1024)).toFixed(2);

            // Store PDF context for later use in the unified pipeline (originalPdfLink is back-filled by background upload)
            pdfContext = {
                originalFileType: 'pdf' as const,
                originalPdfLink,
                originalPdfDataUrl,
                originalFileName: files[0].originalname || 'document.pdf',
                fileSize: fileSizeBytes,
                fileSizeMB: fileSizeMB + ' MB'
            };
        } else if (isMultiplePdfs) {
            // Multiple PDFs - store all PDFs for later use (uploads deferred to background preUploadedOriginalFilesPromise)
            progressCallback(createProgressData(2, 'Processing multiple PDFs...', MULTI_IMAGE_STEPS));

            const pdfContexts: any[] = [];

            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const originalPdfLink = null;
                // Always create base64 URL for immediate display
                const originalPdfDataUrl = `data:application/pdf;base64,${file.buffer.toString('base64')}`;

                // Calculate file size
                const fileSizeBytes = file.buffer.length;
                const fileSizeMB = (fileSizeBytes / (1024 * 1024)).toFixed(2);

                const pdfContextItem = {
                    originalFileType: 'pdf' as const,
                    originalPdfLink,
                    originalPdfDataUrl,
                    originalFileName: file.originalname || `document-${i + 1}.pdf`,
                    fileSize: fileSizeBytes, // Store as bytes (number) to match simplified structure
                    fileSizeMB: fileSizeMB + ' MB', // Keep for display if needed
                    fileIndex: i
                };

                pdfContexts.push(pdfContextItem);
            }

            // Store multiple PDF contexts for later use in the unified pipeline
            pdfContext = {
                isMultiplePdfs: true,
                pdfContexts
            };
        }

        // Multi-page PDF or Multiple PDFs – Continue to common processing logic

        // One-line dimension logs per page
        standardizedPages.forEach((p: any) => {
            const ratio = p.height ? (p.width / p.height).toFixed(3) : '0.000';
        });

        // Fallback warning if any page still lacks dimensions
        standardizedPages.forEach((p: any, i: number) => {
            if (!p.width || !p.height) {
                console.warn(`[DIMENSIONS] Dimensions for page ${i} not set during standardization. Extraction needed (TODO).`);
                p.width = p.width || 0;
                p.height = p.height || 0;
            }
        });

    } else if (isSingleImage) {
        // ========================= START OF FIX =========================
        // --- Route Single Image to Unified Pipeline for Multi-Question Support ---
        progressCallback(createProgressData(2, 'Processing as single image with multi-question detection...', MULTI_IMAGE_STEPS));

        // Convert single image to standardized format for unified pipeline
        const rawFileData = `data:${files[0].mimetype};base64,${files[0].buffer.toString('base64')}`;
        const singleFileData = await ImageUtils.normalizeOrientation(rawFileData);

        // Standardize the single image as if it were a multi-image input
        standardizedPages = [{
            pageIndex: 0,
            imageData: singleFileData,
            originalFileName: files[0].originalname || 'single-image.png'
        }];

        // Extract dimensions for the single image
        progressCallback(createProgressData(2, 'Extracting image dimensions...', MULTI_IMAGE_STEPS));
        try {
            const base64Data = singleFileData.split(',')[1];
            if (base64Data) {
                const imageBuffer = Buffer.from(base64Data, 'base64');
                const metadata = await sharp(imageBuffer).metadata();
                if (metadata.width && metadata.height) {
                    standardizedPages[0].width = metadata.width;
                    standardizedPages[0].height = metadata.height;
                }
            }
        } catch (error) {
            console.warn(`[DIMENSIONS - Single Image] Failed to extract dimensions:`, error);
        }

        // Continue to unified pipeline processing (don't return here)
        // ========================== END OF FIX ==========================

    } else if (isMultipleImages) {
        // --- Multi-File / PDF Path (This code only runs if NOT isSingleImage) ---
        const selectedImageSet = Array.isArray(options.selectedRawPageIndices) && options.selectedRawPageIndices.length > 0
            ? new Set(options.selectedRawPageIndices.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < files.length))
            : null;
        const hasValidSelectedImagePages = Boolean(selectedImageSet && selectedImageSet.size > 0);
        const effectiveImageCount = hasValidSelectedImagePages ? selectedImageSet!.size : files.length;
        if (!isProOrUltra && effectiveImageCount > MAX_RAW_COMBINED_PAGES) {
            throw buildRawCombinedLimitError(effectiveImageCount);
        }

        progressCallback(createProgressData(1, `Preparing ${inputType} processing...`, MULTI_IMAGE_STEPS));

        // 1. Collect Images & Extract Dimensions in Parallel
        progressCallback(createProgressData(1, `Extracting dimensions for ${files.length} images...`, MULTI_IMAGE_STEPS));
        standardizedPages = await Promise.all(files.map(async (file, index): Promise<StandardizedPage | null> => {
            if (!file.mimetype.startsWith('image/')) return null;
            if (hasValidSelectedImagePages && !selectedImageSet!.has(index)) return null;
            try {
                const rawData = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
                const normalizedImageData = await ImageUtils.normalizeOrientation(rawData);
                
                const base64Data = normalizedImageData.split(',')[1];
                const imageBuffer = Buffer.from(base64Data, 'base64');
                const metadata = await sharp(imageBuffer).metadata();
                
                if (!metadata.width || !metadata.height) return null;
                const pageObj: StandardizedPage = {
                    pageIndex: index,
                    imageData: normalizedImageData,
                    originalFileName: file.originalname,
                    width: metadata.width,
                    height: metadata.height
                };
                (pageObj as any)._fileIndex = index;
                (pageObj as any)._rawPageIndex = index;
                return pageObj;
            } catch (imgDimError) {
                console.warn(`[DIMENSIONS - MultiImg Path] Failed to extract dimensions for image ${index}:`, imgDimError);
                return null;
            }
        }));
        standardizedPages = standardizedPages.filter((page): page is StandardizedPage => page !== null);

        // Re-assign pageIndex based on upload order (User Design)
        standardizedPages.forEach((page, index) => {
            page.pageIndex = index;
        });

        // Enforce Raw Combined Ceiling for Multiple Images (Mark Scheme pages are exempted after Stage 2 Geometry)
        if (!isProOrUltra && standardizedPages.length > MAX_RAW_COMBINED_PAGES) {
            throw buildRawCombinedLimitError(standardizedPages.length);
        }

        progressCallback(createProgressData(1, `Collected ${standardizedPages.length} image(s).`, MULTI_IMAGE_STEPS));

    } else if (isMixedUpload) {
        // --- Mixed Upload Path (Images + PDFs in the same batch) ---
        // NOTE: isPdf / isMultiplePdfs stay false so downstream image sorting still applies.
        const preRasterPlan = await buildPreRasterizationPlan({
            files,
            isExplicitMarkSchemePdfFile,
            hasNonSchemeStudentFiles,
            selectedRawPageIndices: options.selectedRawPageIndices
        });

        const effectivePreRasterRawPages = preRasterPlan.hasValidSelectedRawPages
            ? preRasterPlan.plans.reduce((sum, p) => sum + (p.selectedLocalPageIndices?.length ?? 0), 0)
            : preRasterPlan.totalKnownRawPages;
        if (!isProOrUltra && effectivePreRasterRawPages > MAX_RAW_COMBINED_PAGES) {
            throw buildRawCombinedLimitError(effectivePreRasterRawPages);
        }
        const preRasterMixedFreeScope = planPreRasterFreeMultiPdfScope({
            files,
            plans: preRasterPlan.plans,
            hasValidSelectedRawPages: preRasterPlan.hasValidSelectedRawPages,
            isFreeUser,
            maxFreePages: MAX_FREE_PAGES,
            pdfHeaderPeekMap
        });
        if (preRasterMixedFreeScope) {
            freeTierPartialMarkingInfo = preRasterMixedFreeScope.partialMarkingInfo;
            for (const plan of preRasterPlan.plans) {
                if (plan.isDeferredMarkScheme || plan.isExplicitMarkScheme) continue;
                if (files[plan.fileIndex]?.mimetype === 'application/pdf') {
                    if (plan.fileIndex !== preRasterMixedFreeScope.selectedFileIndex) {
                        plan.selectedLocalPageIndices = [];
                    } else if (preRasterMixedFreeScope.paper1SelectedLocalPageIndices) {
                        plan.selectedLocalPageIndices = preRasterMixedFreeScope.paper1SelectedLocalPageIndices;
                    }
                }
            }
            console.log(
                `⚡ [PRE-RASTER FREE AUTO-SCOPE] Free mixed upload: auto-marking "${preRasterMixedFreeScope.partialMarkingInfo.markedLabel}" (${preRasterMixedFreeScope.partialMarkingInfo.markedPageCount}p) and skipping ${preRasterMixedFreeScope.partialMarkingInfo.skippedPaperGroups.length} remaining PDF(s) before rasterization.`
            );
        }

        progressCallback(createProgressData(1, `Preparing mixed files (${files.length} files)...`, MULTI_IMAGE_STEPS));
        stepTimings['pdf_conversion'] = { start: Date.now() };

        const mixedConversionPromises = files.map(async (file, index): Promise<StandardizedPage[]> => {
            const filePlan = preRasterPlan.plans[index];
            if (file.mimetype === 'application/pdf') {
                if (hasNonSchemeStudentFiles && isExaminerReportPdfFile(file)) {
                    deferredExaminerReportPdfFiles.push(file);
                    console.log(`⏭️  [DEFERRED-ER-PDF] Holding Examiner Report PDF "${file.originalname}" off Stage 1 rasterization for lightweight digital-text parsing & auto-catalog.`);
                    return [];
                }
                if (hasNonSchemeStudentFiles && isExplicitMarkSchemePdfFile(file)) {
                    deferredSchemePdfFiles.push(file);
                    console.log(`⏭️  [DEFERRED-MS-PDF] Holding Mark Scheme PDF "${file.originalname}" off Stage 1 rasterization until DB pre-check.`);
                    return [];
                }
                if (Array.isArray(filePlan?.selectedLocalPageIndices) && filePlan.selectedLocalPageIndices.length === 0) {
                    console.log(`⏭️  [PAGE-CHUNK] Skipping PDF ${index + 1} (${file.originalname}) before rasterization — 0 pages in selectedRawPageIndices.`);
                    return [];
                }
                try {
                    const hasSelectedPages = Boolean(filePlan?.selectedLocalPageIndices?.length);
                    const pdfPages = await PdfProcessingService.convertPdfToImages(file.buffer, {
                        ...(hasSelectedPages ? {} : { maxPages: pdfMaxPagesOption, maxPagesErrorMessage: getPageLimitErrorMessage }),
                        ...(hasSelectedPages ? { selectedPageIndices: filePlan!.selectedLocalPageIndices } : {})
                    });
                    await Promise.all(pdfPages.map(async (page) => {
                        page.originalFileName = file.originalname || `pdf-${index + 1}.pdf`;
                        (page as any)._sourceIndex = index;
                        (page as any)._localPdfPageIndex = page.pageIndex;
                        if (filePlan?.globalRawOffset !== null && filePlan?.globalRawOffset !== undefined) {
                            (page as any)._rawPageIndex = filePlan.globalRawOffset + page.pageIndex;
                        }
                        if (page.width && page.height) return; // Already populated by PdfProcessingService
                        const base64Data = page.imageData.split(',')[1];
                        if (base64Data) {
                            const metadata = await sharp(Buffer.from(base64Data, 'base64')).metadata();
                            page.width = metadata.width || 0;
                            page.height = metadata.height || 0;
                        }
                    }));
                    return pdfPages;
                } catch (error: any) {
                    console.error(`❌ Failed to convert PDF in mixed batch (${file.originalname}):`, error);
                    if (error instanceof UserFacingError || error.message?.includes('PDF_UNREADABLE') || error.message?.includes('limited to grading') || error.message?.includes('exceeds the maximum limit')) throw error;
                    throw new Error(`Failed to process PDF "${file.originalname}".`);
                }
            } else if (file.mimetype?.startsWith('image/')) {
                if (Array.isArray(filePlan?.selectedLocalPageIndices) && filePlan.selectedLocalPageIndices.length === 0) {
                    return [];
                }
                try {
                    const rawData = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
                    const normalizedImageData = await ImageUtils.normalizeOrientation(rawData);
                    const base64Data = normalizedImageData.split(',')[1];
                    const metadata = await sharp(Buffer.from(base64Data, 'base64')).metadata();
                    if (!metadata.width || !metadata.height) return [];
                    const imgPage: StandardizedPage = {
                        pageIndex: 0, // Re-indexed sequentially below
                        imageData: normalizedImageData,
                        originalFileName: file.originalname || `image-${index + 1}.jpg`,
                        width: metadata.width,
                        height: metadata.height
                    };
                    (imgPage as any)._sourceIndex = index;
                    if (filePlan?.globalRawOffset !== null && filePlan?.globalRawOffset !== undefined) {
                        (imgPage as any)._rawPageIndex = filePlan.globalRawOffset;
                    }
                    return [imgPage];
                } catch (imgErr) {
                    console.warn(`[MIXED UPLOAD] Failed to process image ${file.originalname}:`, imgErr);
                    return [];
                }
            }
            return [];
        });

        const nestedPages = await Promise.all(mixedConversionPromises);
        if (stepTimings['pdf_conversion']) {
            stepTimings['pdf_conversion'].duration = Date.now() - stepTimings['pdf_conversion'].start;
        }

        // Flatten in original upload order and re-index sequentially
        standardizedPages = nestedPages.flat().map((page, idx) => ({
            ...page,
            pageIndex: idx
        }));

        if (standardizedPages.length > MAX_RAW_COMBINED_PAGES) {
            throw buildRawCombinedLimitError(standardizedPages.length);
        }

        // Store PDF context for any PDFs included in the mixed batch (upload deferred to background preUploadedOriginalFilesPromise)
        const pdfFiles = files.filter(f => f.mimetype === 'application/pdf');
        if (pdfFiles.length > 0) {
            const pdfContexts: any[] = [];
            for (let i = 0; i < pdfFiles.length; i++) {
                const file = pdfFiles[i];
                const originalFileIdx = files.indexOf(file);
                const originalPdfLink = null;
                const originalPdfDataUrl = `data:application/pdf;base64,${file.buffer.toString('base64')}`;

                const fileSizeBytes = file.buffer.length;
                const fileSizeMB = (fileSizeBytes / (1024 * 1024)).toFixed(2);
                pdfContexts.push({
                    originalFileType: 'pdf' as const,
                    originalPdfLink,
                    originalPdfDataUrl,
                    originalFileName: file.originalname || `document-${i + 1}.pdf`,
                    fileSize: fileSizeBytes,
                    fileSizeMB: fileSizeMB + ' MB',
                    fileIndex: originalFileIdx >= 0 ? originalFileIdx : i
                });
            }
            pdfContext = {
                isMultiplePdfs: true,
                pdfContexts
            };
        }

        progressCallback(createProgressData(1, `Prepared ${standardizedPages.length} total page(s) from mixed upload.`, MULTI_IMAGE_STEPS));

    } else {
        // This case should technically be caught by initial validation, but belt-and-suspenders.
        throw new Error("Unhandled submission type.");
    }

    // --- Guard against empty standardization ---
    if (standardizedPages.length === 0) {
        throw new Error('Standardization failed: No processable pages/images found.');
    }

    // Stamp pre-split raw page index (if not already stamped by pre-rasterization chunking) & detect 100% solid-black corrupted client canvas exports (<1ms via sharp.stats)
    await Promise.all(standardizedPages.map(async (page, idx) => {
        if ((page as any)._rawPageIndex === undefined) {
            (page as any)._rawPageIndex = idx;
        }
        if ((page as any)._sourceIndex === undefined) {
            try {
                const base64Data = page.imageData.split(',')[1];
                if (base64Data) {
                    const buf = Buffer.from(base64Data, 'base64');
                    const stats = await sharp(buf).stats();
                    if (stats.channels.length > 0 && stats.channels.every(c => c.max <= 2)) {
                        (page as any)._isSolidBlackCorrupted = true;
                        console.warn(`🖤 [CORRUPT-IMAGE GUARD] Page ${idx} (${page.originalFileName}) is 100% solid black (Safari canvas memory limit). Marking for ejection.`);
                    }
                }
            } catch {}
        }
    }));

    if (Array.isArray(options.selectedRawPageIndices) && options.selectedRawPageIndices.length > 0) {
        const filtered = filterPagesBySelectedRawIndices({
            standardizedPages,
            selectedRawPageIndices: options.selectedRawPageIndices,
            files,
            isExplicitMarkSchemePdfFile
        });
        if (filtered.isUserSelectedPageChunk) {
            standardizedPages = filtered.standardizedPages;
            isUserSelectedPageChunk = true;
            console.log(`✂️ [PAGE-CHUNK] Filtered to ${standardizedPages.length} user-selected page(s) (including any explicit Mark Scheme PDF pages).`);
        }
    }

    console.log(`📊 [RAW UPLOAD] User ${userId || 'anonymous'} (${userPlan}) uploaded ${standardizedPages.length} raw page(s) pre-geometry.`);

    // Stream lightweight converted PDF page thumbnails immediately so frontend animation shows actual PDF pages instead of a blank placeholder
    if (!preFlightBucket && (isPdf || isMultiplePdfs || isMixedUpload) && standardizedPages.length > 0) {
        try {
            const hasMetadataCoverOffset =
                earlyPrunedPdfMarkingScope?.type === 'pages' && (earlyPrunedPdfMarkingScope.minPage ?? 1) > 1;
            const scopedPreviewSource = hasMetadataCoverOffset
                ? standardizedPages.slice(1)
                : standardizedPages;
            const previewPages = scopedPreviewSource.slice(0, 25);
            const convertedThumbnails = await Promise.all(
                previewPages.map(async (p, previewIdx) => {
                    const thumb = await ImageUtils.createLightweightCopy(p.imageData, 260);
                    const pageIdx = hasMetadataCoverOffset ? previewIdx + 1 : previewIdx;
                    sseThumbnailCache.set(pageIdx, thumb);
                    return thumb;
                })
            );
            progressCallback({
                ...createProgressData(1, `Converted PDF to ${standardizedPages.length} page(s)...`, MULTI_IMAGE_STEPS),
                convertedThumbnails
            } as any);
        } catch (thumbErr) {
            console.warn('[PDF-THUMBNAILS] Failed to generate SSE preview thumbnails:', thumbErr);
        }
    }

    // --- 1. Vision Orientation Fix (Deterministic) ---
    // P3 Optimization: When raw pages exceed effectiveMaxPages (e.g. 65 > 50), defer Vision Orientation until
    // AFTER ImageGeometryService and the Page Gate so >50-page student batches fail-fast in ~2s instead of wasting 8.4s on Vision.
    // Normal batches (<= effectiveMaxPages) run Vision Orientation BEFORE Geometry to preserve sideways 2-page spread splitting.
    deferVisionUntilAfterPageGate = standardizedPages.length > effectiveMaxPages;

    runVisionOrientationOnPages = async (targetPages: StandardizedPage[]) => {
        progressCallback(createProgressData(2, `Detecting orientation via Google Vision for ${targetPages.length} image(s)...`, MULTI_IMAGE_STEPS));
        const logOrientationComplete = logStep('Vision Orientation Check', 'Google Cloud Vision');

        const { GoogleVisionService } = await import('../../ocr/GoogleVisionService.js');

        // ⚡ Skip orientation for pages from verified digital official Mark Scheme PDFs (>= 5 pages)
        // and for solid-black corrupted canvas exports.
        const pdfPageCountByName = new Map<string, number>();
        targetPages.forEach(p => {
            const name = p.originalFileName || '';
            if ((p as any)._sourceIndex !== undefined && /\.pdf$/i.test(name)) {
                pdfPageCountByName.set(name, (pdfPageCountByName.get(name) || 0) + 1);
            }
        });
        const isUprightMarkSchemePdfPage = (p: StandardizedPage) => {
            const name = p.originalFileName || '';
            if ((pdfPageCountByName.get(name) || 0) < 5) return false;
            const srcIdx = (p as any)._sourceIndex;
            const srcFile = typeof srcIdx === 'number' ? files[srcIdx] : undefined;
            if (srcFile) {
                return pdfRoleMap.get(srcFile)?.document_role === 'mark_scheme';
            }
            return false;
        };

        const orientationTargets = targetPages.filter(
            p => !isUprightMarkSchemePdfPage(p) && !(p as any)._isSolidBlackCorrupted
        );
        const skippedOrientationCount = targetPages.length - orientationTargets.length;
        if (skippedOrientationCount > 0) {
            console.log(`⏭️  [VISION ORIENTATION] Skipped ${skippedOrientationCount} upright Mark Scheme / corrupted page(s).`);
        }

        const ORIENTATION_BATCH_SIZE = 8;
        for (let b = 0; b < orientationTargets.length; b += ORIENTATION_BATCH_SIZE) {
            const batch = orientationTargets.slice(b, b + ORIENTATION_BATCH_SIZE);
            await Promise.all(batch.map(async (page) => {
                const base64Data = page.imageData.replace(/^data:image\/\w+;base64,/, '');
                const imageBuffer = Buffer.from(base64Data, 'base64');

                const { rotationNeeded, fullTextAnnotation, width: visionW, height: visionH } =
                    await GoogleVisionService.detectOrientationWithText(imageBuffer);

                if (rotationNeeded > 0) {
                    console.log(`🔄 [VISION ORIENTATION] Page ${page.pageIndex} needs ${rotationNeeded} degrees. Rotating...`);
                    const rotatedBuffer = await ImageUtils.rotateImage(page.imageData, rotationNeeded);
                    const mimeType = page.imageData.startsWith('data:') ? page.imageData.split(';')[0] : 'data:image/jpeg';
                    page.imageData = `${mimeType};base64,${rotatedBuffer.toString('base64')}`;
                    (page as any)._visionRotatedDegrees = rotationNeeded;

                    if (rotationNeeded === 90 || rotationNeeded === 270) {
                        const temp = page.width;
                        page.width = page.height;
                        page.height = temp;
                    }
                } else if (fullTextAnnotation) {
                    (page as any)._cachedVisionFullTextAnnotation = fullTextAnnotation;
                    (page as any)._cachedVisionDimensions = {
                        width: visionW || page.width,
                        height: visionH || page.height
                    };
                }

                (page as any)._lightweightImageData = await ImageUtils.createLightweightCopy(page.imageData, 800);
            }));
        }
        logOrientationComplete();
    };

    if (!deferVisionUntilAfterPageGate) {
        await runVisionOrientationOnPages(standardizedPages);
    } else {
        console.log(`⚡ [FAST-GATE] Raw upload (${standardizedPages.length} pages) exceeds ${effectiveMaxPages}-page limit. Running Semantic Geometry before Vision Orientation to check for Mark Scheme exemptions.`);
    }

    // --- 2. AI Semantic Geometry & Quality Check ---
    progressCallback(createProgressData(2, `Running semantic quality check on ${standardizedPages.length} image(s)...`, MULTI_IMAGE_STEPS));
    logGeometryComplete = logStep('Semantic Geometry Check', 'FAST (HARDCODED)');
    
    newStandardizedPages = [];
    newLightweightPages = [];
    newGeometryResults = [];
    pagesEjected = deferredSchemePdfFiles.length > 0;
    
    // --- 1.5 Create Tier 2 (Low-Res WEBP) for Gemini ---
    // Reuse pre-generated _lightweightImageData from Vision Orientation batch, or generate for skipped upright pages
    lightweightPages = await Promise.all(
        standardizedPages.map(async page => {
            const precomputedLight = (page as any)._lightweightImageData;
            delete (page as any)._lightweightImageData;
            return {
                ...page,
                imageData: (page as any)._isSolidBlackCorrupted
                    ? page.imageData
                    : (precomputedLight || await ImageUtils.createLightweightCopy(page.imageData, 800))
            };
        })
    );

    // ⚡ [EARLY DUPLICATE-QUESTION PRE-CHECK FOR >50-PAGE PDFs]:
    // Before burning 50+ individual preFlight Semantic Geometry calls (~$0.12), sample ONLY the first
    // 10 pages (1 Mapper batch, ~$0.011) to reject topic packs / duplicate-question PDFs immediately.
    // (Bundled Exam+MarkScheme PDFs have unique questions in pages 0..9, so they pass through cleanly.)
    disableDuplicateQuestionScoping = Boolean(
        (options as any)?.disableDuplicateQuestionScoping ||
        req.body?.disableDuplicateQuestionScoping === true ||
        req.body?.disableDuplicateQuestionScoping === 'true'
    );
    if (deferVisionUntilAfterPageGate && lightweightPages.length > effectiveMaxPages && disableDuplicateQuestionScoping) {
        const earlySamplePages = lightweightPages.slice(0, 10)
            .filter(p => Boolean(p.imageData))
            .map(p => ({
                imageData: p.imageData,
                fileName: p.originalFileName,
                pageIndex: p.pageIndex ?? 0
            }));
        if (earlySamplePages.length >= 2) {
            const { ClassificationMapper } = await import('../ClassificationMapper.js');
            const earlyMapperResults = await ClassificationMapper.mapQuestionsToPages(
                earlySamplePages,
                usageTracker,
                'fast',
                debugClassification
            );
            PaperSplitterService.assertNoDuplicateQuestionsInMapperResults(earlyMapperResults, {
                isPdf: standardizedPages.length > 0 && standardizedPages.every(p => /\.pdf$/i.test(p.originalFileName || '')),
                pageCount: standardizedPages.length,
                fileName: standardizedPages[0]?.originalFileName
            });
        }
    }

    const preInspectToken =
        (options as any)?.preInspectToken ||
        (typeof req.body?.preInspectToken === 'string' ? req.body.preInspectToken.trim() : undefined);
    preInspectReuse = PreInspectService.consumeCachedGeometry({
        preInspectToken,
        userId: userId || (req as any).user?.uid,
        files,
        usageTracker,
        targetSessionId: options.sessionId || submissionId,
    });

    // Pre-populate cached / corrupted slots first, then batch all remaining pages (8 pages/call) via ImageGeometryService.analyzeBatch
    const resolvedGeoSlots: Array<GeometryAnalysisResult | null> = new Array(lightweightPages.length).fill(null);
    const uncachedGeoTargets: Array<{
        slotIdx: number;
        imageData: string;
        width?: number;
        height?: number;
        isVerifiedDigitalSchemeSource: boolean;
    }> = [];

    lightweightPages.forEach((page, idx) => {
        const stdPage = standardizedPages[idx] as any;
        if (stdPage?._isSolidBlackCorrupted) {
            resolvedGeoSlots[idx] = {
                is_acceptable_quality: false,
                rejection_reason: 'Image is blank or solid black due to browser memory limits during upload.',
                needs_rotation: 0,
                is_two_page_spread: false,
                is_marking_scheme: false,
                is_supported_doc: false
            };
            return;
        }
        const fileIdx = stdPage?._sourceIndex ?? stdPage?._fileIndex ?? 0;
        const sourceFile = Array.isArray(files) ? files[fileIdx] : undefined;
        const isVerifiedDigitalSchemeSource = Boolean(
            sourceFile &&
            sourceFile.mimetype === 'application/pdf' &&
            pdfHeaderPeekMap.get(sourceFile)?.hasTextLayer &&
            pdfHeaderPeekMap.get(sourceFile)?.isDigitalMarkScheme
        );
        const visionRotatedDegrees = Number(stdPage?._visionRotatedDegrees || 0);
        if (preInspectReuse.reusedPageCount > 0 && visionRotatedDegrees === 0) {
            const isPdfSource =
                (sourceFile?.mimetype === 'application/pdf' || /\.pdf$/i.test(stdPage?.originalFileName || '')) &&
                stdPage?._sourceIndex !== undefined;
            const localRawPageIdx = isPdfSource
                ? (stdPage?.pageIndex ?? idx)
                : 0;
            const globalRawPageIdx = stdPage?._rawPageIndex ?? stdPage?.pageIndex ?? idx;
            const cachedGeo =
                preInspectReuse.reusedByFileAndPage.get(`${fileIdx}:${localRawPageIdx}`) ||
                preInspectReuse.reusedByFileAndPage.get(`${fileIdx}:${globalRawPageIdx}`);
            if (cachedGeo && !cachedGeo._analysisFailed) {
                const isPhysicallyLandscape = (page.width && page.height) ? (page.width > page.height * 1.05) : true;
                resolvedGeoSlots[idx] = {
                    ...cachedGeo,
                    ...(isVerifiedDigitalSchemeSource ? { is_marking_scheme: true } : {}),
                    is_two_page_spread: Boolean(cachedGeo.is_two_page_spread) && isPhysicallyLandscape,
                };
                return;
            }
        } else if (preInspectReuse.reusedPageCount > 0 && visionRotatedDegrees > 0) {
            console.log(
                `🔄 [PRE-INSPECT CACHE INVALIDATED] Page ${stdPage?.pageIndex ?? idx} was rotated ${visionRotatedDegrees}° by Vision Orientation — re-running upright geometry check.`
            );
        }
        uncachedGeoTargets.push({
            slotIdx: idx,
            imageData: page.imageData,
            width: page.width,
            height: page.height,
            isVerifiedDigitalSchemeSource
        });
    });

    if (uncachedGeoTargets.length > 0) {
        const batchedGeoResults = await ImageGeometryService.analyzeBatch(
            uncachedGeoTargets.map(t => ({ imageData: t.imageData, width: t.width, height: t.height })),
            'lite',
            usageTracker,
            'preFlight'
        );
        uncachedGeoTargets.forEach((target, bIdx) => {
            const analyzedGeo = batchedGeoResults[bIdx];
            resolvedGeoSlots[target.slotIdx] =
                target.isVerifiedDigitalSchemeSource && analyzedGeo
                    ? { ...analyzedGeo, is_marking_scheme: true }
                    : analyzedGeo;
        });
    }

    geometryResults = resolvedGeoSlots as GeometryAnalysisResult[];

    // Honor explicit user fileRoles overrides on every page (user selection ALWAYS wins over auto-detection)
    if (options.fileRoles && Object.keys(options.fileRoles).length > 0) {
        for (let i = 0; i < standardizedPages.length; i++) {
            const stdPage: any = standardizedPages[i];
            const geo = geometryResults[i];
            if (!geo) continue;
            const fileIdx = stdPage?._sourceIndex ?? stdPage?._fileIndex ?? 0;
            const sourceFile = Array.isArray(files) ? files[fileIdx] : undefined;
            const userRole = getExplicitUserFileRole(sourceFile, fileIdx);
            if (userRole === 'mark_scheme') {
                geo.is_marking_scheme = true;
                geo.is_supported_doc = true;
            } else if (userRole === 'student_work' || userRole === 'question_paper') {
                geo.is_marking_scheme = false;
            }
        }
    }

    lastRejectionReason = 'Image is blurry, blank, unreadable, or not mathematics content.';

    // 🛡️ [GENERIC GRID & UNSUPPORTED CANVAS LAYOUT POLICY]:
    // Evaluates symmetric N-up grids (1x2, 2x1, 2x2) with batch-consistency guards AND detects
    // unsupported OneNote / asymmetric-whitespace / drifting-gutter canvas exports with multi-signal corroboration.
    isPageLandscape = (p?: StandardizedPage) =>
        Boolean(p?.width && p?.height && p.width > p.height * 1.1);

    const hasExplicitOneNoteCoverOrFooter = geometryResults.some(g =>
        hasOneNotePrintoutSignature(`${g?.evidence_text_snippet || ''} ${g?.unsupported_layout_reason || ''} ${g?.rejection_reason || ''}`)
    );
    const hasAnyUnsupportedCanvasVote = geometryResults.some(
        g => g?.page_layout === 'unsupported_canvas' || g?.page_layout === '2x1'
    );

    // Only run pixel-level asymmetric whitespace check when OneNote/unsupported_canvas is suspected (0ms overhead for normal uploads)
    const asymmetricCanvasFlags: boolean[] =
        hasAnyUnsupportedCanvasVote || hasExplicitOneNoteCoverOrFooter
            ? await Promise.all(
                lightweightPages.map(async (p, idx) => {
                    const g = geometryResults[idx];
                    if (!p?.imageData || g?.is_marking_scheme || g?.detected_subject === 'NON_ACADEMIC') {
                        return false;
                    }
                    const res = await ImageUtils.detectAsymmetricCanvasWhitespace(p.imageData);
                    return res.isAsymmetricCanvas;
                })
            )
            : [];

    documentLayoutPolicy = resolveDocumentLayoutPolicy({
        pages: standardizedPages,
        geometryResults,
        asymmetricCanvasFlags,
        hasExplicitOneNoteCoverOrFooter
    });
    isMajoritySpreadBatch = documentLayoutPolicy.isMajoritySpreadBatch;

    if (documentLayoutPolicy.shouldRejectUnsupportedLayout) {
        const layoutRejectReason = documentLayoutPolicy.rejectionReason || 'Unsupported multi-page canvas layout detected.';
        console.warn(`⚠️ [GEOMETRY LAYOUT GUARD] Rejecting upload early: ${layoutRejectReason}`);
        logGeometryComplete();
        progressCallback(createProgressData(2, 'Unsupported page layout detected.', MULTI_IMAGE_STEPS));

        const guidedLayoutMessage = formatUnsupportedLayoutMessage(
            hasExplicitOneNoteCoverOrFooter || /onenote/i.test(layoutRejectReason)
        );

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

            const aiMessage: any = createAIMessage({
                content: guidedLayoutMessage,
                messageId: req.body?.aiMessageId
            });
            aiMessage.canUploadCorrectedFile = true;
            aiMessage.isUnsupportedLayout = true;
            const layoutInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                geometryResults,
                standardizedPages,
                interceptedSchemeMeta,
                files
            });
            if (layoutInspection) {
                aiMessage.uploadedFileInspection = layoutInspection;
                if (layoutInspection.subject) {
                    aiMessage.detectedSubjectName = layoutInspection.subject;
                }
                if (layoutInspection.paperCode) {
                    aiMessage.paperCodeHint = layoutInspection.paperCode;
                }
            }

            const markingContext: MarkingSessionContext = {
                req,
                submissionId,
                startTime,
                userMessage,
                aiMessage,
                questionDetection: options.markingScheme,
                globalQuestionText: options.customText || (files && files[0] ? files[0].originalname : 'Unsupported Layout'),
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
                canUploadCorrectedFile: true,
                isUnsupportedLayout: true,
                annotatedOutput: [],
                results: [],
                warning: 'CONTENT_REJECTED', // Exempts from credit deduction in MarkingController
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
            console.log(`✅ [EARLY EXIT] Persisted unsupported-layout session: ${sessionResult.sessionId} | Reason: ${layoutRejectReason}`);
            ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens;
            return { earlyReturn: finalOutput };
        } catch (persistError) {
            console.error('❌ [EARLY EXIT] Failed to persist unsupported-layout session:', persistError);
            throw new Error(guidedLayoutMessage);
        }
    }

    // 🛡️ [MARK-SCHEME FALSE-POSITIVE GUARD]:
    // In a multi-spread photographed exam booklet (e.g. 23 loose spreads of a teacher-marked script),
    // preFlight can occasionally misclassify 1 isolated spread as `is_marking_scheme: true` due to red
    // teacher annotations (M1/A1/B1) or "Question X continued" footers. If the flagged page is itself
    // a landscape spread (matching the student booklet) and no explicit mark-scheme PDF was uploaded,
    // rescue it so the question isn't silently dropped and BYOMS mode isn't falsely triggered.
    if (isMajoritySpreadBatch && deferredSchemePdfFiles.length === 0) {
        const flaggedSchemeIndices = standardizedPages
            .map((_, idx) => idx)
            .filter(idx => geometryResults[idx]?.is_marking_scheme === true);
        const isSmallIsolatedFraction =
            flaggedSchemeIndices.length > 0 &&
            flaggedSchemeIndices.length <= Math.max(1, Math.floor(standardizedPages.length * 0.1));
        if (isSmallIsolatedFraction) {
            flaggedSchemeIndices.forEach(idx => {
                const geo = geometryResults[idx];
                const page = standardizedPages[idx];
                const text = `${geo?.visual_observations || ''} ${geo?.evidence_text_snippet || ''}`;
                const hasExplicitSchemeKeyword = /\b(?:mark(?:ing)?\s*scheme|rubric|mark\s*grid|examiner\s*guidance|level\s*descriptors)\b/i.test(text);
                if (geo && !hasExplicitSchemeKeyword && (isPageLandscape(page) || geo.is_two_page_spread || geo.has_handwriting)) {
                    console.log(`🛡️ [MARK-SCHEME FALSE-POSITIVE GUARD] Rescued Page ${idx} from false-positive is_marking_scheme inside a ${standardizedPages.length}-page student booklet spread batch.`);
                    geo.is_marking_scheme = false;
                }
            });
        }
    }
    } // End of else (!preFlightBucket)
    Object.assign(ctx, {
        intakePdfArtifacts,
        actualModel, userId, isAuthenticated, model, examType, subject, level, examBoard, paper, year, season,
        inputQuestionNumber, inputMarkingScheme, userConfirmedPaper, preInspectRejected, preInspectReuse,
        preInspectDbCandidate, inputMarkingSchemeCameFromDb, selectedTier, debugClassification,
        isPdf, isMultiplePdfs, isSingleImage, isMultipleImages, isMixedUpload, inputType,
        userPlan, isFreeUser, isProOrUltra, MAX_PAGES_LIMIT, MAX_FREE_PAGES, MAX_RAW_COMBINED_PAGES, effectiveMaxPages,
        buildRawCombinedLimitError, pdfMaxPagesOption, getPageLimitErrorMessage, preFlightBucket,
        standardizedPages, lightweightPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta,
        isUserSelectedPageChunk, pagesEjected, freeTierPartialMarkingInfo, preUploadedOriginalFilesPromise, allPagesOcrData, markingTasks,
        pdfContext, pageDimensionsMap, earlyPrunedPdfMarkingScope, resolvedLlmMarkingScope, sseThumbnailCache,
        isExplicitMarkSchemePdfFile, deferredSchemePdfFiles, deferredExaminerReportPdfFiles, deferVisionUntilAfterPageGate, runVisionOrientationOnPages,
        logGeometryComplete, newStandardizedPages, newLightweightPages, newGeometryResults,
        disableDuplicateQuestionScoping, lastRejectionReason, isPageLandscape, documentLayoutPolicy, isMajoritySpreadBatch
    });
    return {};
}
