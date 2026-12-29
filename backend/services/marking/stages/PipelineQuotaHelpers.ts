import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import { UserFacingError, type DetectedPaperGroup } from '../../../utils/UserFacingError.js';
import type { FreeTierPartialMarkingInfo } from './PipelineTypes.js';
import type { StandardizedPage } from '../../../types/markingRouter.js';
import type { MarkingTask } from '../../../types/index.js';
import { type PaperBucket, type InterceptedSchemeImageMeta } from '../PaperSplitterService.js';

export function filterPagesBySelectedRawIndices(params: {
    standardizedPages: StandardizedPage[];
    selectedRawPageIndices?: number[];
    files: Express.Multer.File[];
    isExplicitMarkSchemePdfFile: (f: Express.Multer.File) => boolean;
}): { standardizedPages: StandardizedPage[]; isUserSelectedPageChunk: boolean } {
    const { standardizedPages, selectedRawPageIndices, files, isExplicitMarkSchemePdfFile } = params;
    if (!Array.isArray(selectedRawPageIndices) || selectedRawPageIndices.length === 0) {
        return { standardizedPages, isUserSelectedPageChunk: false };
    }
    const selectedSet = new Set(
        selectedRawPageIndices.map(Number).filter(n => Number.isFinite(n))
    );
    if (selectedSet.size === 0) {
        return { standardizedPages, isUserSelectedPageChunk: false };
    }
    const filteredPages = standardizedPages.filter(page => {
        const rawIdx = (page as any)._rawPageIndex ?? page.pageIndex;
        if (selectedSet.has(rawIdx)) return true;
        const srcIdx = (page as any)._sourceIndex ?? (page as any)._fileIndex;
        const sourceFile = typeof srcIdx === 'number' ? files[srcIdx] : undefined;
        return Boolean(sourceFile && isExplicitMarkSchemePdfFile(sourceFile));
    });
    if (filteredPages.length > 0) {
        return { standardizedPages: filteredPages, isUserSelectedPageChunk: true };
    }
    return { standardizedPages, isUserSelectedPageChunk: false };
}

export interface FilePreRasterizationPlan {
    fileIndex: number;
    isDeferredMarkScheme: boolean;
    isExplicitMarkScheme: boolean;
    rawPageCount: number | null;
    globalRawOffset: number | null;
    selectedLocalPageIndices?: number[];
}

export async function buildPreRasterizationPlan(params: {
    files: Express.Multer.File[];
    isExplicitMarkSchemePdfFile: (f: Express.Multer.File) => boolean;
    hasNonSchemeStudentFiles: boolean;
    selectedRawPageIndices?: number[];
    getPdfPageCountFn?: (buf: Buffer) => Promise<number | null>;
}): Promise<{
    plans: FilePreRasterizationPlan[];
    totalKnownRawPages: number;
    hasUnknownPageCount: boolean;
    hasValidSelectedRawPages: boolean;
}> {
    const {
        files,
        isExplicitMarkSchemePdfFile,
        hasNonSchemeStudentFiles,
        selectedRawPageIndices,
        getPdfPageCountFn = PdfProcessingService.getPdfPageCount.bind(PdfProcessingService)
    } = params;

    const plans: FilePreRasterizationPlan[] = await Promise.all(
        files.map(async (file, fileIndex): Promise<FilePreRasterizationPlan> => {
            const isExplicitMarkScheme = isExplicitMarkSchemePdfFile(file);
            const isDeferredMarkScheme = hasNonSchemeStudentFiles && isExplicitMarkScheme;
            let rawPageCount: number | null = 0;

            if (isDeferredMarkScheme) {
                rawPageCount = 0;
            } else if (file?.mimetype === 'application/pdf') {
                rawPageCount = await getPdfPageCountFn(file.buffer);
            } else if (file?.mimetype?.startsWith('image/')) {
                rawPageCount = 1;
            }

            return {
                fileIndex,
                isDeferredMarkScheme,
                isExplicitMarkScheme,
                rawPageCount,
                globalRawOffset: null
            };
        })
    );

    let runningOffset = 0;
    let offsetUnknown = false;
    for (const plan of plans) {
        if (plan.isDeferredMarkScheme || plan.rawPageCount === 0) {
            plan.globalRawOffset = offsetUnknown ? null : runningOffset;
        } else if (plan.rawPageCount === null) {
            plan.globalRawOffset = null;
            offsetUnknown = true;
        } else {
            plan.globalRawOffset = offsetUnknown ? null : runningOffset;
            if (!offsetUnknown) {
                runningOffset += plan.rawPageCount;
            }
        }
    }

    const totalKnownRawPages = plans.reduce((sum, p) => sum + (p.rawPageCount ?? 0), 0);
    const hasUnknownPageCount = plans.some(p => p.rawPageCount === null);

    let hasValidSelectedRawPages = false;
    if (!hasUnknownPageCount && Array.isArray(selectedRawPageIndices) && selectedRawPageIndices.length > 0) {
        const selectedSet = new Set(
            selectedRawPageIndices.map(Number).filter(n => Number.isInteger(n) && n >= 0)
        );
        hasValidSelectedRawPages = Array.from(selectedSet).some(idx => idx < totalKnownRawPages);

        if (hasValidSelectedRawPages) {
            for (const plan of plans) {
                if (plan.isDeferredMarkScheme || plan.rawPageCount === 0 || plan.isExplicitMarkScheme) {
                    continue;
                }
                if (plan.globalRawOffset !== null && plan.rawPageCount !== null) {
                    const localIndices: number[] = [];
                    for (let localIdx = 0; localIdx < plan.rawPageCount; localIdx++) {
                        if (selectedSet.has(plan.globalRawOffset + localIdx)) {
                            localIndices.push(localIdx);
                        }
                    }
                    plan.selectedLocalPageIndices = localIndices;
                }
            }
        }
    }

    return {
        plans,
        totalKnownRawPages,
        hasUnknownPageCount,
        hasValidSelectedRawPages
    };
}

export function assertNoEarlyMultiCoverPdf(params: {
    standardizedPages: StandardizedPage[];
    geometryResults: any[];
    bypassDuplicateQuestionGuard?: boolean;
}): void {
    const { standardizedPages, geometryResults, bypassDuplicateQuestionGuard } = params;
    if (bypassDuplicateQuestionGuard) {
        console.log(`⏭️  [COVER-CHECK] Bypassing early multi-cover PDF guard (user requested "Mark Paper Anyway").`);
        return;
    }
    const isPdfPage = (p: StandardizedPage) =>
        /\.pdf$/i.test(p.originalFileName || '') && (p as any)._sourceIndex !== undefined;
    const studentPdfSourceIndices = new Set(
        standardizedPages.filter(isPdfPage).map(p => Number((p as any)._sourceIndex))
    );
    const isSingleStudentPdf =
        studentPdfSourceIndices.size === 1 &&
        standardizedPages.length > 0 &&
        standardizedPages.every(isPdfPage);

    const SOURCE_OR_INSERT_COVER_RE = /\b(source\s+booklet|poetry\s+booklet|anthology\s+booklet|resource\s+booklet|reading\s+insert|extract\s+booklet|data\s+booklet|formulae?\s+(?:sheet|booklet)|insert\s+for\s+use|do\s+not\s+return\s+this\s+(?:\w+\s+)?booklet)\b/i;
    const COMPANION_BOOKLET_COVER_RE = /\b(question\s+booklet|answer\s+booklet|poetry\s+booklet|source\s+booklet|anthology|resource\s+booklet)\b/i;
    const normalizeCoverCode = (code?: string) =>
        String(code || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
    const extractCoverYear = (series?: string) =>
        String(series || '').match(/\b(20\d{2})\b/)?.[1] || '';

    const rawCoverIndices: number[] = [];
    (geometryResults || []).forEach((g, idx) => {
        if (!g?.is_cover_page || g?.is_marking_scheme || g?.is_reference_insert) {
            return;
        }
        const coverText = [g?.visual_observations, g?.evidence_text_snippet].filter(Boolean).join(' ');
        if (SOURCE_OR_INSERT_COVER_RE.test(coverText)) {
            return;
        }
        rawCoverIndices.push(idx);
    });

    // Exclude companion booklets of the SAME exam paper (same paper code & non-conflicting year):
    // 1. Trailing companion inserts/booklets (e.g. Source Booklet, Poetry Booklet — can be 16+ pages, no student handwriting).
    // 2. Question Booklet + Answer Booklet pairs (e.g. Edexcel 4ET1/01: pages 1-12 Question Booklet with no student work,
    //    followed by pages 13-32 Answer Booklet with student answers, followed by pages 33-48 Poetry Booklet).
    const coverIndices: number[] = [];
    if (rawCoverIndices.length > 0) {
        const firstIdx = rawCoverIndices[0];
        const firstGeo = geometryResults[firstIdx];
        const firstCode = normalizeCoverCode(firstGeo?.paper_code_hint);
        const firstYear = extractCoverYear(firstGeo?.exam_series);
        coverIndices.push(firstIdx);

        for (let i = 1; i < rawCoverIndices.length; i++) {
            const idx = rawCoverIndices[i];
            const g = geometryResults[idx];
            const code = normalizeCoverCode(g?.paper_code_hint);
            const year = extractCoverYear(g?.exam_series);
            const samePaperCode = Boolean(firstCode && code && firstCode === code);
            const conflictingYear = Boolean(firstYear && year && firstYear !== year);
            const nextCoverIdx = rawCoverIndices[i + 1] ?? standardizedPages.length;
            const prevCoverIdx = coverIndices[coverIndices.length - 1];
            const precedingSectionGeos = (geometryResults || []).slice(prevCoverIdx + 1, idx);
            const currentSectionGeos = (geometryResults || []).slice(idx + 1, nextCoverIdx);
            const subsequentGeos = (geometryResults || []).slice(idx + 1);
            const hasPrecedingHandwriting = precedingSectionGeos.some(
                (sg) => sg?.has_handwriting === true && !sg?.is_cover_page && !sg?.is_marking_scheme
            );
            const hasCurrentSectionHandwriting = currentSectionGeos.some(
                (sg) => sg?.has_handwriting === true && !sg?.is_cover_page && !sg?.is_marking_scheme
            );
            const hasSubsequentHandwriting = subsequentGeos.some(
                (sg) => sg?.has_handwriting === true && !sg?.is_cover_page && !sg?.is_marking_scheme
            );
            const remainingPages = standardizedPages.length - idx;
            const firstCoverText = [firstGeo?.visual_observations, firstGeo?.evidence_text_snippet].filter(Boolean).join(' ');
            const currentCoverText = [g?.visual_observations, g?.evidence_text_snippet].filter(Boolean).join(' ');
            const isTrailingBackCover = remainingPages === 1;
            const isExplicitCompanionBookletPair =
                samePaperCode &&
                !conflictingYear &&
                (COMPANION_BOOKLET_COVER_RE.test(firstCoverText) || COMPANION_BOOKLET_COVER_RE.test(currentCoverText));
            const isTrailingCompanionInsert =
                samePaperCode &&
                !conflictingYear &&
                !hasSubsequentHandwriting;
            const isSamePaperCompanionAnswerBooklet =
                samePaperCode &&
                !conflictingYear &&
                (!hasPrecedingHandwriting || precedingSectionGeos.filter(sg => sg?.has_handwriting === true && !sg?.is_cover_page).length <= 2) &&
                hasCurrentSectionHandwriting;

            if (isTrailingBackCover) {
                console.log(
                    `📄 [COVER-CHECK] Ignoring trailing back-cover page at final index ${idx} (0 subsequent pages).`
                );
                continue;
            }
            if (isTrailingCompanionInsert || isSamePaperCompanionAnswerBooklet || isExplicitCompanionBookletPair) {
                console.log(
                    `📄 [COVER-CHECK] Ignoring companion booklet cover at index ${idx} (same paper "${code}", ${isSamePaperCompanionAnswerBooklet ? 'Question Booklet -> Answer Booklet pair' : `trailing booklet, ${remainingPages}p, no handwriting`}).`
                );
                continue;
            }
            coverIndices.push(idx);
        }
    }

    if (
        isSingleStudentPdf &&
        coverIndices.length >= 2 &&
        (coverIndices[coverIndices.length - 1] - coverIndices[0]) >= 3
    ) {
        const fileName = standardizedPages[0]?.originalFileName;
        throw new UserFacingError({
            code: 'COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED',
            category: 'user_fixable',
            shouldAlertAdmin: false,
            userMessage:
                `This PDF${fileName ? ` ("${fileName}")` : ''} appears to contain **multiple exam papers combined into a single file** (${coverIndices.length} separate exam cover pages detected).\n\n` +
                `**How to fix:** Please upload **each exam paper as a separate PDF file** (e.g. Paper 1 PDF, Paper 2 PDF, Paper 3 PDF) so they can be graded accurately in parallel.`,
            technicalMessage: `Combined multi-paper PDF rejected before page gating: ${coverIndices.length} cover pages detected at indices [${coverIndices.join(', ')}].`
        });
    }
}

export function buildDetectedPaperGroupsHelper(params: {
    paperBuckets: PaperBucket[];
    studentRawPageCount: number;
    maxFreePages: number;
    files: Express.Multer.File[];
    interceptedSchemeMeta: InterceptedSchemeImageMeta[];
    computeSubjectVote: (geos: any[]) => string | undefined;
}): DetectedPaperGroup[] | undefined {
    const {
        paperBuckets,
        studentRawPageCount,
        maxFreePages,
        files,
        interceptedSchemeMeta,
        computeSubjectVote
    } = params;

    const formatPrettySubject = (subj: string | undefined, geos: any[]): string | undefined => {
        if (!subj) return undefined;
        if (subj === 'ENGLISH_LANGUAGE') return 'English Language';
        if (subj === 'ENGLISH_LITERATURE') return 'English Literature';
        if (subj === 'MATHS') return 'Mathematics';
        return geos.find((g: any) => g?.unsupported_subject_name)?.unsupported_subject_name || subj;
    };

    const ejectedSchemeRawPageIndices = Array.from(
        new Set(
            interceptedSchemeMeta
                .map(m => m.rawPageIndex)
                .filter((idx): idx is number => typeof idx === 'number' && Number.isFinite(idx))
        )
    ).sort((a, b) => a - b);

    const ejectedSchemeFileIndices = Array.from(
        new Set(
            interceptedSchemeMeta
                .map(m => m.sourceIndex)
                .filter((idx): idx is number => typeof idx === 'number' && Number.isFinite(idx))
        )
    ).sort((a, b) => a - b);

    if (paperBuckets.length === 1 && studentRawPageCount > maxFreePages) {
        const CHUNK_SIZE = 25;
        const b = paperBuckets[0];
        const studentRawIndices = Array.from(
            new Set(b.standardizedPages.map(p => (p as any)._rawPageIndex ?? p.pageIndex))
        ).sort((a, c) => a - c);
        const schemeFileIndices = (b.deferredSchemePdfFiles || [])
            .map(msFile => files.indexOf(msFile))
            .filter(i => i >= 0);
        const allFileIndices = Array.from(
            new Set([
                ...b.standardizedPages.map(
                    p => (p as any)._fileIndex ?? (p as any)._sourceIndex ?? (p as any)._rawPageIndex ?? p.pageIndex
                ),
                ...schemeFileIndices,
                ...ejectedSchemeFileIndices
            ])
        ).sort((a, c) => a - c);
        const subj = computeSubjectVote(b.geometryResults) || b.subjectHint;
        const prettySubj = formatPrettySubject(subj, b.geometryResults);
        const markSchemeCount =
            (b.deferredSchemePdfFiles?.length || 0) +
            ((b.interceptedSchemeImages?.length || 0) > 0 ? 1 : 0);

        const chunks: DetectedPaperGroup[] = [];
        for (let start = 0; start < studentRawIndices.length; start += CHUNK_SIZE) {
            const slice = studentRawIndices.slice(start, start + CHUNK_SIZE);
            const combinedRawIndices = Array.from(
                new Set([...slice, ...ejectedSchemeRawPageIndices])
            ).sort((a, c) => a - c);
            chunks.push({
                paperIndex: chunks.length,
                label: `Pages ${start + 1}–${start + slice.length}`,
                subject: prettySubj,
                pageCount: slice.length,
                fileIndices: allFileIndices,
                rawPageIndices: combinedRawIndices,
                canGradeOnFree: slice.length <= maxFreePages,
                hasMarkScheme: markSchemeCount > 0,
                markSchemeCount,
                isPageChunk: true
            });
        }
        return chunks.length > 1 ? chunks : undefined;
    }

    if (paperBuckets.length <= 1) return undefined;

    return paperBuckets.map((b, idx) => {
        const rawPageIndices = Array.from(
            new Set(b.standardizedPages.map(p => (p as any)._rawPageIndex ?? p.pageIndex))
        ).sort((a, c) => a - c);
        const schemeFileIndices = (b.deferredSchemePdfFiles || [])
            .map(msFile => files.indexOf(msFile))
            .filter(i => i >= 0);
        const fileIndices = Array.from(
            new Set([
                ...b.standardizedPages.map(
                    p => (p as any)._fileIndex ?? (p as any)._sourceIndex ?? (p as any)._rawPageIndex ?? p.pageIndex
                ),
                ...schemeFileIndices,
                ...(ejectedSchemeFileIndices.length === 1 ? ejectedSchemeFileIndices : [])
            ])
        ).sort((a, c) => a - c);
        const subj = computeSubjectVote(b.geometryResults) || b.subjectHint;
        const prettySubj = formatPrettySubject(subj, b.geometryResults);
        const markSchemeCount =
            (b.deferredSchemePdfFiles?.length || 0) +
            ((b.interceptedSchemeImages?.length || 0) > 0 ? 1 : 0);
        const distinctFileNames = Array.from(
            new Set(
                b.standardizedPages
                    .map(p => String((p as any).originalFileName || '').trim())
                    .filter(Boolean)
            )
        );
        const isGenericPaperLabel = /^Paper\s+\d+$/i.test(String(b.paperLabel || '').trim());
        const singleFileName = distinctFileNames.length === 1 ? distinctFileNames[0] : '';
        const groupLabel =
            isGenericPaperLabel && singleFileName && !String(b.paperLabel).toLowerCase().includes(singleFileName.toLowerCase())
                ? `${b.paperLabel} (${singleFileName})`
                : b.paperLabel;
        return {
            paperIndex: idx,
            label: groupLabel,
            subject: prettySubj,
            pageCount: rawPageIndices.length,
            fileIndices,
            rawPageIndices,
            canGradeOnFree: rawPageIndices.length <= maxFreePages,
            hasMarkScheme: markSchemeCount > 0,
            markSchemeCount
        };
    });
}

export function buildFreePageLimitExceededMessage(params: {
    studentRawPageCount: number;
    maxFreePages: number;
    detectedPaperGroups?: DetectedPaperGroup[];
}): string {
    const { studentRawPageCount, maxFreePages, detectedPaperGroups } = params;
    const isChunkedWorkbook = Boolean(detectedPaperGroups?.some(g => g.isPageChunk));
    const hasGroups = Boolean(detectedPaperGroups && detectedPaperGroups.length > 1);
    const paperBreakdownMd = hasGroups
        ? (isChunkedWorkbook
            ? `\n\nWe split your **${studentRawPageCount}-page** upload into **${detectedPaperGroups!.length} sections** (up to 25 pages each):\n`
            : `\n\nWe detected **${detectedPaperGroups!.length} papers** in your upload:\n`) +
          detectedPaperGroups!.map(g => `- **${g.label}:** ${g.pageCount} pages${g.hasMarkScheme ? ' (+ Mark Scheme)' : ''}`).join('\n')
        : '';
    const actionStepsMd = hasGroups
        ? (isChunkedWorkbook
            ? `**How to continue (no re-upload needed):**\n` +
              `1. **Grade 1 section now for free:** Select a page range below to mark it immediately without uploading again.\n` +
              `2. **Grade all ${studentRawPageCount} pages together:** Upgrade to Pro to unlock unlimited page limits.`
            : `**How to continue (no re-upload needed):**\n` +
              `1. **Grade 1 paper now for free:** Select a paper below to mark it immediately without uploading again.\n` +
              `2. **Grade all ${detectedPaperGroups!.length} papers together:** Upgrade to Pro to unlock unlimited page limits and multi-paper marking.`)
        : `**How to continue:**\n` +
          `1. **Grade for free (1 paper at a time):** Upload 1 paper per submission (up to ${maxFreePages} pages each).\n` +
          `2. **Grade multiple papers together:** Upgrade to Pro to unlock unlimited page limits and multi-paper marking.`;

    return (
        `You uploaded **${studentRawPageCount} pages**, which exceeds the **${maxFreePages}-page limit** per submission on the Free plan.${paperBreakdownMd}\n\n` +
        actionStepsMd
    );
}

export function buildOverdraftLimitExceededMessage(params: {
    studentRawPageCount: number;
    creditsNeeded: number;
    remainingCredits: number;
    detectedPaperGroups?: DetectedPaperGroup[];
}): string {
    const { studentRawPageCount, creditsNeeded, remainingCredits, detectedPaperGroups } = params;
    const isChunkedWorkbook = Boolean(detectedPaperGroups?.some(g => g.isPageChunk));
    const hasGroups = Boolean(detectedPaperGroups && detectedPaperGroups.length > 1);
    const paperBreakdownMd = hasGroups
        ? (isChunkedWorkbook
            ? `\n\nWe split your **${studentRawPageCount}-page** upload into **${detectedPaperGroups!.length} sections** (up to 25 pages each):\n`
            : `\n\nWe detected **${detectedPaperGroups!.length} papers** in your upload:\n`) +
          detectedPaperGroups!.map(g => `- **${g.label}:** ${g.pageCount} pages${g.hasMarkScheme ? ' (+ Mark Scheme)' : ''}`).join('\n')
        : '';
    const continueActionMd = isChunkedWorkbook
        ? `**How to continue:** Select **1 section** below to mark now without re-uploading, or top up / upgrade your plan to mark all ${studentRawPageCount} pages together.`
        : `**How to continue:** Select **1 paper** below to mark now without re-uploading, or top up / upgrade your plan to mark all papers together.`;

    return (
        `This upload (${studentRawPageCount} student pages, estimated **${creditsNeeded} credits**) exceeds your remaining balance (**${remainingCredits.toFixed(0)} credits**) and the 100-credit overdraft safety limit.${paperBreakdownMd}\n\n` +
        continueActionMd
    );
}

export function buildRawCombinedPageLimitError(
    totalRawPages: number,
    maxRawCombinedPages = 100
): UserFacingError {
    return new UserFacingError({
        code: 'PDF_PAGE_LIMIT_EXCEEDED',
        category: 'user_fixable',
        shouldAlertAdmin: false,
        requiresUpgrade: false,
        userMessage:
            `You uploaded **${totalRawPages} pages**, which exceeds the maximum limit of **${maxRawCombinedPages} pages/images** per submission.\n\n` +
            `**How to fix:**\n` +
            `1. Please upload **1 paper at a time** (a single unique exam paper with unique question numbers, up to ${maxRawCombinedPages} total pages including any mark scheme).\n` +
            `2. If your PDF is a combined booklet or workbook, split it into individual papers or smaller page ranges before uploading.`,
        technicalMessage: `Upload exceeds the maximum limit of ${maxRawCombinedPages} pages/images (uploaded ${totalRawPages} pages).`
    });
}

const BUNDLED_MS_FILENAME_RE = /(?:(?:with|and|\+|&)[-_\s]*(?:ms|mark[-_\s]?scheme)|(?:qp[-_+&\s]*ms|ms[-_+&\s]*qp))\b/i;
const OFFICIAL_PAPER_CODE_RE = /\b(?=[0-9A-Z]*\d)([0-9A-Z]{4,6}\/[0-9A-Z]{1,3})\b/;

function extractPreRasterPaperLabel(
    headerText: string | undefined,
    originalFileName: string | undefined,
    fallbackIndex: number
): string {
    const fromHeader = (headerText || '').toUpperCase().match(OFFICIAL_PAPER_CODE_RE)?.[1];
    if (fromHeader) return fromHeader;

    const cleanName = (originalFileName || '').replace(/\.pdf$/i, '');
    const fromName = cleanName.toUpperCase().replace(/[-_\s]+/g, '/').match(OFFICIAL_PAPER_CODE_RE)?.[1];
    if (fromName) return fromName;

    const readable = cleanName
        .replace(/[_-]\d{10,}$/, '')
        .replace(/[_-]+/g, ' ')
        .trim();
    return readable ? readable.slice(0, 48) : `Paper ${fallbackIndex + 1}`;
}

function extractPreRasterSubject(headerText: string | undefined, originalFileName: string | undefined): string | undefined {
    const combined = `${headerText || ''} ${originalFileName || ''}`;
    if (/\benglish\s+literature\b/i.test(combined)) return 'English Literature';
    if (/\benglish\s+language\b/i.test(combined)) return 'English Language';
    if (/\bfurther\s+mathematics\b/i.test(combined)) return 'Further Mathematics';
    if (/\bmathematics\b|\bmaths\b/i.test(combined)) return 'Mathematics';
    if (/\bbiology\b/i.test(combined)) return 'Biology';
    if (/\bchemistry\b/i.test(combined)) return 'Chemistry';
    if (/\bphysics\b/i.test(combined)) return 'Physics';
    return undefined;
}

/**
 * Zero-LLM, pre-rasterization fail-fast gate for Free users uploading 2+ verified digital student PDFs
 * whose combined page count already exceeds MAX_FREE_PAGES (e.g. 28p + 48p = 76p > 50p).
 *
 * Conservative safety guards:
 * - Only triggers when ALL non-MS student PDFs have a verified digital text layer (`hasTextLayer === true`)
 *   and are confirmed NOT digital mark schemes (`!isDigitalMarkScheme`), with no bundled QP+MS filename hints.
 * - Single-PDF uploads and scanned PDFs without text layers return `null` and fall through to Stage 2
 *   so Mark Scheme exemptions are never falsely skipped.
 */
export function buildPreRasterFreeMultiPdfLimitError(params: {
    files: Express.Multer.File[];
    plans: FilePreRasterizationPlan[];
    hasValidSelectedRawPages: boolean;
    isFreeUser: boolean;
    maxFreePages: number;
    pdfHeaderPeekMap: Map<Express.Multer.File, {
        headerText?: string;
        hasTextLayer?: boolean;
        isDigitalMarkScheme?: boolean;
        isStudentPaper?: boolean;
    }>;
}): UserFacingError | null {
    const {
        files,
        plans,
        hasValidSelectedRawPages,
        isFreeUser,
        maxFreePages,
        pdfHeaderPeekMap
    } = params;

    if (!isFreeUser || hasValidSelectedRawPages || files.length < 2) {
        return null;
    }

    const studentPdfPlans = plans.filter(
        p => !p.isDeferredMarkScheme && !p.isExplicitMarkScheme && (p.rawPageCount ?? 0) > 0 && files[p.fileIndex]?.mimetype === 'application/pdf'
    );
    if (studentPdfPlans.length < 2) {
        return null;
    }

    const totalStudentPages = studentPdfPlans.reduce((sum, p) => sum + (p.rawPageCount ?? 0), 0);
    if (totalStudentPages <= maxFreePages) {
        return null;
    }

    for (const plan of studentPdfPlans) {
        const file = files[plan.fileIndex];
        const peek = file ? pdfHeaderPeekMap.get(file) : undefined;
        if (!peek?.hasTextLayer || peek.isDigitalMarkScheme) {
            return null;
        }
        if (BUNDLED_MS_FILENAME_RE.test(file?.originalname || '')) {
            return null;
        }
    }

    const explicitSchemeFileIndices = plans
        .filter(p => p.isDeferredMarkScheme || p.isExplicitMarkScheme)
        .map(p => p.fileIndex);

    const detectedPaperGroups: DetectedPaperGroup[] = studentPdfPlans.map((plan, idx) => {
        const file = files[plan.fileIndex];
        const peek = file ? pdfHeaderPeekMap.get(file) : undefined;
        const pageCount = plan.rawPageCount ?? 0;
        const rawPageIndices =
            plan.globalRawOffset !== null && pageCount > 0
                ? Array.from({ length: pageCount }, (_, i) => plan.globalRawOffset! + i)
                : [];
        const fileIndices = Array.from(
            new Set([
                plan.fileIndex,
                ...(explicitSchemeFileIndices.length === 1 ? explicitSchemeFileIndices : [])
            ])
        ).sort((a, b) => a - b);

        return {
            paperIndex: idx,
            label: extractPreRasterPaperLabel(peek?.headerText, file?.originalname, idx),
            subject: extractPreRasterSubject(peek?.headerText, file?.originalname),
            pageCount,
            fileIndices,
            rawPageIndices,
            canGradeOnFree: pageCount <= maxFreePages,
            hasMarkScheme: explicitSchemeFileIndices.length === 1,
            markSchemeCount: explicitSchemeFileIndices.length === 1 ? 1 : 0
        };
    });

    return new UserFacingError({
        code: 'FREE_PAGE_LIMIT_EXCEEDED',
        category: 'user_fixable',
        shouldAlertAdmin: false,
        requiresUpgrade: true,
        detectedPaperGroups,
        userMessage: buildFreePageLimitExceededMessage({
            studentRawPageCount: totalStudentPages,
            maxFreePages,
            detectedPaperGroups
        }),
        technicalMessage: `Free accounts are limited to grading ${maxFreePages} pages at a time (pre-rasterization detected ${totalStudentPages} student pages across ${studentPdfPlans.length} digital PDFs). Upgrade to Pro to grade full past papers.`
    });
}

/**
 * Zero-LLM, pre-rasterization scope planner for Free users uploading 2+ verified digital student PDFs.
 * Instead of rejecting the upload or rasterizing Paper 2+, selects Paper 1 (capped at maxFreePages)
 * and records Paper 2+ in `partialMarkingInfo` so Paper 1 is marked immediately and Paper 2+ are
 * reported at the end with one-click Grade buttons + Upgrade to Pro CTA.
 */
export function planPreRasterFreeMultiPdfScope(params: {
    files: Express.Multer.File[];
    plans: FilePreRasterizationPlan[];
    hasValidSelectedRawPages: boolean;
    isFreeUser: boolean;
    maxFreePages: number;
    pdfHeaderPeekMap: Map<Express.Multer.File, {
        headerText?: string;
        hasTextLayer?: boolean;
        isDigitalMarkScheme?: boolean;
        isStudentPaper?: boolean;
    }>;
}): {
    selectedFileIndex: number;
    paper1SelectedLocalPageIndices?: number[];
    partialMarkingInfo: FreeTierPartialMarkingInfo;
} | null {
    const {
        files,
        plans,
        hasValidSelectedRawPages,
        isFreeUser,
        maxFreePages,
        pdfHeaderPeekMap
    } = params;

    if (!isFreeUser || hasValidSelectedRawPages || files.length < 2) {
        return null;
    }

    const studentPdfPlans = plans.filter(
        p => !p.isDeferredMarkScheme && !p.isExplicitMarkScheme && (p.rawPageCount ?? 0) > 0 && files[p.fileIndex]?.mimetype === 'application/pdf'
    );
    if (studentPdfPlans.length < 2) {
        return null;
    }

    for (const plan of studentPdfPlans) {
        const file = files[plan.fileIndex];
        const peek = file ? pdfHeaderPeekMap.get(file) : undefined;
        if (!peek?.hasTextLayer || peek.isDigitalMarkScheme) {
            return null;
        }
        if (BUNDLED_MS_FILENAME_RE.test(file?.originalname || '')) {
            return null;
        }
    }

    const totalUploadedPages = studentPdfPlans.reduce((sum, p) => sum + (p.rawPageCount ?? 0), 0);
    const explicitSchemeFileIndices = plans
        .filter(p => p.isDeferredMarkScheme || p.isExplicitMarkScheme)
        .map(p => p.fileIndex);

    const paper1Plan = studentPdfPlans[0];
    const paper1File = files[paper1Plan.fileIndex];
    const paper1Peek = paper1File ? pdfHeaderPeekMap.get(paper1File) : undefined;
    const paper1TotalPages = paper1Plan.rawPageCount ?? 0;
    const paper1Label = extractPreRasterPaperLabel(paper1Peek?.headerText, paper1File?.originalname, 0);
    const paper1Subject = extractPreRasterSubject(paper1Peek?.headerText, paper1File?.originalname);
    const paper1Capped = paper1TotalPages > maxFreePages;
    const paper1MarkedCount = paper1Capped ? maxFreePages : paper1TotalPages;
    const paper1SelectedLocalPageIndices = paper1Capped
        ? Array.from({ length: maxFreePages }, (_, i) => i)
        : undefined;

    const skippedPaperGroups: DetectedPaperGroup[] = [];

    // If Paper 1 itself exceeded maxFreePages, include its remaining pages as the first skipped chunk
    if (paper1Capped && paper1Plan.globalRawOffset !== null) {
        const remainingCount = paper1TotalPages - maxFreePages;
        const remainingRawIndices = Array.from(
            { length: remainingCount },
            (_, i) => paper1Plan.globalRawOffset! + maxFreePages + i
        );
        const fileIndices = Array.from(
            new Set([
                paper1Plan.fileIndex,
                ...(explicitSchemeFileIndices.length === 1 ? explicitSchemeFileIndices : [])
            ])
        ).sort((a, b) => a - b);
        skippedPaperGroups.push({
            paperIndex: skippedPaperGroups.length,
            label: `${paper1Label} (Pages ${maxFreePages + 1}–${paper1TotalPages})`,
            subject: paper1Subject,
            pageCount: remainingCount,
            fileIndices,
            rawPageIndices: remainingRawIndices,
            canGradeOnFree: remainingCount <= maxFreePages,
            hasMarkScheme: explicitSchemeFileIndices.length === 1,
            markSchemeCount: explicitSchemeFileIndices.length === 1 ? 1 : 0,
            isPageChunk: true
        });
    }

    for (let i = 1; i < studentPdfPlans.length; i++) {
        const plan = studentPdfPlans[i];
        const file = files[plan.fileIndex];
        const peek = file ? pdfHeaderPeekMap.get(file) : undefined;
        const pageCount = plan.rawPageCount ?? 0;
        const rawPageIndices =
            plan.globalRawOffset !== null && pageCount > 0
                ? Array.from({ length: pageCount }, (_, k) => plan.globalRawOffset! + k)
                : [];
        const fileIndices = Array.from(
            new Set([
                plan.fileIndex,
                ...(explicitSchemeFileIndices.length === 1 ? explicitSchemeFileIndices : [])
            ])
        ).sort((a, b) => a - b);

        skippedPaperGroups.push({
            paperIndex: skippedPaperGroups.length,
            label: extractPreRasterPaperLabel(peek?.headerText, file?.originalname, i),
            subject: extractPreRasterSubject(peek?.headerText, file?.originalname),
            pageCount,
            fileIndices,
            rawPageIndices,
            canGradeOnFree: pageCount <= maxFreePages,
            hasMarkScheme: explicitSchemeFileIndices.length === 1,
            markSchemeCount: explicitSchemeFileIndices.length === 1 ? 1 : 0
        });
    }

    return {
        selectedFileIndex: paper1Plan.fileIndex,
        paper1SelectedLocalPageIndices,
        partialMarkingInfo: {
            markedLabel: paper1Capped ? `${paper1Label} (Pages 1–${paper1MarkedCount})` : paper1Label,
            markedSubject: paper1Subject,
            markedPageCount: paper1MarkedCount,
            skippedPaperGroups,
            totalUploadedPages,
            maxFreePages
        }
    };
}

export function buildFreeTierPartialMarkingMarkdown(info: FreeTierPartialMarkingInfo): string {
    const isPageChunkOnly = info.skippedPaperGroups.every(g => g.isPageChunk);
    const header = isPageChunkOnly
        ? `📋 **Free Plan Summary** *(up to ${info.maxFreePages} pages per submission)*`
        : `📋 **Free Plan Summary** *(1 paper marked per submission)*`;
    const lines = [
        `- **${info.markedLabel}:** ${info.markedPageCount} page${info.markedPageCount === 1 ? '' : 's'} *(marked)*`,
        ...info.skippedPaperGroups.map(
            g => `- **${g.label}:** ${g.pageCount} page${g.pageCount === 1 ? '' : 's'} *(not marked)*`
        )
    ];
    const footer = isPageChunkOnly
        ? `Select the remaining pages below to mark them next (no re-upload needed), or **Upgrade to Pro** for unlimited pages and multi-paper marking.`
        : `Select a remaining paper below to mark it next (no re-upload needed), or **Upgrade to Pro** to mark multiple papers together with unlimited pages.`;

    return `\n\n---\n${header}\n${lines.join('\n')}\n\n${footer}`;
}

const OPTIONAL_CHOICE_DIRECTIVE_RE =
    /\b(?:answer\s+one\s+question|choose\s+one\s+question|indicate\s+which\s+question\s+you\s+are\s+answering)\b|(?:^|[\n\r])\s*(?:EITHER|OR)\b|\*\*\[\d+\]\*\*:\s*(?:EITHER|OR)\b/i;

const PRINTED_TOTAL_LINE_MARKS_RE =
    /\(\s*Total\s+for\s+Question\s+\d+\s*(?:is|=)\s*(\d+)\s*(?:marks?|pts?|points?)\s*\)|\[\s*Total\s*:?\s*(\d+)\s*(?:marks?|pts?|points?)?\s*\]|\(\s*Total\s*:?\s*(\d+)\s*(?:marks?|pts?|points?)\s*\)/i;
const PRINTED_LABELED_MARKS_RE =
    /\[\s*(\d{1,3})\s*(?:marks?|pts?|points?)\s*\]|\(\s*(\d{1,3})\s*(?:marks?|pts?|points?)\s*\)/i;
const PRINTED_TRAILING_BRACKET_MARKS_RE = /\[\s*(\d{1,2})\s*\]\s*$/m;
const PRINTED_TRAILING_PAREN_MARKS_RE = /(?:^|[\s.,;:!?])\(\s*(\d{1,2})\s*\)\s*$/m;

export function extractPrintedTotalMarksFromQuestionText(questionText?: string): number {
    if (!questionText) return 0;

    // 1. Explicit total line (e.g. "(Total for Question 4 is 6 marks)", "[Total: 8 marks]")
    const totalMatch = questionText.match(PRINTED_TOTAL_LINE_MARKS_RE);
    if (totalMatch) {
        const val = Number(totalMatch[1] || totalMatch[2] || totalMatch[3] || 0);
        if (Number.isFinite(val) && val > 0 && val <= 100) return val;
    }

    // 2. Explicit labeled mark tag (e.g. "[3 marks]", "(5 pts)", "[4 points]")
    const labeledMatch = questionText.match(PRINTED_LABELED_MARKS_RE);
    if (labeledMatch) {
        const val = Number(labeledMatch[1] || labeledMatch[2] || 0);
        if (Number.isFinite(val) && val > 0 && val <= 100) return val;
    }

    // 3. Trailing bracketed mark count (e.g. CIE/OCR/WJEC "[3]", 1..40)
    const bracketMatch = questionText.match(PRINTED_TRAILING_BRACKET_MARKS_RE);
    if (bracketMatch) {
        const val = Number(bracketMatch[1] || 0);
        if (Number.isFinite(val) && val >= 1 && val <= 40) return val;
    }

    // 4. Trailing parenthesized mark count preceded by whitespace/punctuation (e.g. Edexcel "(5)", never "f(2)", 1..30)
    const parenMatch = questionText.match(PRINTED_TRAILING_PAREN_MARKS_RE);
    if (parenMatch) {
        const val = Number(parenMatch[1] || 0);
        if (Number.isFinite(val) && val >= 1 && val <= 30) return val;
    }

    return 0;
}

const HANDWRITTEN_NOISE_BOILERPLATE_RE =
    /^(?:\[\s*QT\b[^\]]*\]|do\s+not\s+write(?:\s+in\s+this\s+area)?|turn\s+over|blank\s+page)$/i;
const HANDWRITTEN_NOISE_SERIAL_RE =
    /^[A-Z]\s*\d[\d\sA-Z]{3,}$/;

function isNoiseHandwrittenBlock(
    text: string,
    options?: { ignoreBarePageNumbers?: boolean }
): boolean {
    const trimmed = String(text || '').trim();
    if (!trimmed) return true;
    if (HANDWRITTEN_NOISE_BOILERPLATE_RE.test(trimmed)) return true;
    if (/\[PRINTED_INSTRUCTION\b/i.test(trimmed)) return true;
    if (HANDWRITTEN_NOISE_SERIAL_RE.test(trimmed)) return true;
    if (options?.ignoreBarePageNumbers && /^\d{1,2}$/.test(trimmed)) return true;
    return false;
}

export function isMarkingTaskUnattempted(
    task: MarkingTask,
    options?: { ignoreBarePageNumbers?: boolean; nonHandwrittenPageSet?: Set<number> }
): boolean {
    const hasClassificationWork = (task.aiSegmentationResults || []).some(r => {
        const content = (r?.content || '').trim();
        return content.length > 0 && content !== '--';
    });
    if (hasClassificationWork) return false;

    const sourcePageSet = Array.isArray(task.sourcePages) && task.sourcePages.length > 0
        ? new Set(task.sourcePages.map(p => Number(p)))
        : null;
    const hasHandwrittenOcr = (task.mathBlocks || []).some(b => {
        if (b?.isHandwritten !== true) return false;
        if (sourcePageSet && typeof b?.pageIndex === 'number' && !sourcePageSet.has(Number(b.pageIndex))) {
            return false;
        }
        if (
            options?.nonHandwrittenPageSet &&
            typeof b?.pageIndex === 'number' &&
            options.nonHandwrittenPageSet.has(Number(b.pageIndex))
        ) {
            return false;
        }
        const txt = ((b as any).text || (b as any).mathpixLatex || '').trim();
        if (!txt) return false;
        return !isNoiseHandwrittenBlock(txt, options);
    });
    if (hasHandwrittenOcr) return false;

    const cleanedWork = (task.classificationStudentWork || '')
        .replace(/^Student's Work:\s*/i, '')
        .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
        .trim();
    if (cleanedWork.length > 0) return false;

    return true;
}

/**
 * Prunes unattempted optional EITHER/OR choice questions (e.g. Edexcel 4ET1/01 Q3, Q4-Q8, Q10-Q17)
 * before Stage 4 Marking so they do not waste Marking LLM calls or clutter the UI with "0/40 Not attempted".
 *
 * Conservative safety guards:
 * - Never prunes if 0 tasks have student work (blank paper upload).
 * - Only prunes an unattempted task if its own questionText or its source page's OCR/geometry text
 *   contains an explicit optional-choice directive (EITHER / OR / "Answer ONE question" / "Choose ONE"),
 *   or it belongs to a classification `optionalGroups` choice.
 * - Compulsory unattempted questions (e.g. Section A Q1 or Maths Q5) are always preserved.
 */
export function pruneUnattemptedOptionalTasks(params: {
    markingTasks: MarkingTask[];
    allPagesOcrData?: Array<{ pageIndex?: number; ocrData?: { text?: string; blocks?: Array<{ text?: string }> }; classificationText?: string }>;
    geometryResults?: Array<{ evidence_text_snippet?: string; visual_observations?: string; has_handwriting?: boolean }>;
    allClassificationResults?: Array<{
        pageIndex?: number;
        result?: {
            category?: string;
            optionalGroups?: Array<{ questions?: string[]; choose?: number }>;
        };
    }>;
}): {
    keptTasks: MarkingTask[];
    prunedQuestionNumbers: string[];
} {
    const {
        markingTasks,
        allPagesOcrData = [],
        geometryResults = [],
        allClassificationResults = [],
    } = params;
    if (!Array.isArray(markingTasks) || markingTasks.length <= 1) {
        return { keptTasks: markingTasks || [], prunedQuestionNumbers: [] };
    }

    const nonHandwrittenPageSet = new Set<number>();
    const optionalGroupQuestionNums = new Set<string>();
    for (const entry of allClassificationResults) {
        if (entry?.result?.category === 'questionOnly' && typeof entry.pageIndex === 'number') {
            nonHandwrittenPageSet.add(entry.pageIndex);
        }
        const groups = entry?.result?.optionalGroups;
        if (Array.isArray(groups)) {
            for (const g of groups) {
                for (const q of g?.questions || []) {
                    const cleanQ = String(q || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
                    if (cleanQ) optionalGroupQuestionNums.add(cleanQ);
                }
            }
        }
    }
    geometryResults.forEach((geo, pIdx) => {
        if (geo?.has_handwriting === false) {
            nonHandwrittenPageSet.add(pIdx);
        }
    });

    const attemptedCount = markingTasks.filter(
        t => !isMarkingTaskUnattempted(t, { nonHandwrittenPageSet })
    ).length;
    if (attemptedCount === 0) {
        return { keptTasks: markingTasks, prunedQuestionNumbers: [] };
    }

    const pageTextByIndex = new Map<number, string>();
    for (const p of allPagesOcrData) {
        if (typeof p?.pageIndex !== 'number') continue;
        const blockTexts = Array.isArray(p.ocrData?.blocks)
            ? p.ocrData!.blocks!.map(b => b?.text || '').join('\n')
            : '';
        const combined = [p.ocrData?.text || '', blockTexts, p.classificationText || ''].filter(Boolean).join('\n');
        if (combined) {
            pageTextByIndex.set(p.pageIndex, combined);
        }
    }

    const keptTasks: MarkingTask[] = [];
    const prunedQuestionNumbers: string[] = [];

    for (const task of markingTasks) {
        const sourcePages = Array.isArray(task.sourcePages) ? task.sourcePages : [];
        const pageTexts = sourcePages.map(pIdx => {
            const ocrTxt = pageTextByIndex.get(pIdx) || '';
            const geoTxt = [
                geometryResults[pIdx]?.evidence_text_snippet || '',
                geometryResults[pIdx]?.visual_observations || ''
            ].filter(Boolean).join('\n');
            return `${ocrTxt}\n${geoTxt}`;
        }).join('\n');

        const cleanTaskQ = String(task.questionNumber || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
        const isOptionalChoice =
            OPTIONAL_CHOICE_DIRECTIVE_RE.test(task.questionText || '') ||
            OPTIONAL_CHOICE_DIRECTIVE_RE.test(pageTexts) ||
            optionalGroupQuestionNums.has(cleanTaskQ);

        if (
            isOptionalChoice &&
            isMarkingTaskUnattempted(task, { ignoreBarePageNumbers: true, nonHandwrittenPageSet })
        ) {
            prunedQuestionNumbers.push(String(task.questionNumber || '?'));
        } else {
            keptTasks.push(task);
        }
    }

    return { keptTasks, prunedQuestionNumbers };
}
