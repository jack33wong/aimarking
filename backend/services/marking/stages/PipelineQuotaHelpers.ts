import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import { UserFacingError, type DetectedPaperGroup } from '../../../utils/UserFacingError.js';
import type { StandardizedPage } from '../../../types/markingRouter.js';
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
}): void {
    const { standardizedPages, geometryResults } = params;
    const isPdfPage = (p: StandardizedPage) =>
        /\.pdf$/i.test(p.originalFileName || '') && (p as any)._sourceIndex !== undefined;
    const studentPdfSourceIndices = new Set(
        standardizedPages.filter(isPdfPage).map(p => Number((p as any)._sourceIndex))
    );
    const isSingleStudentPdf =
        studentPdfSourceIndices.size === 1 &&
        standardizedPages.length > 0 &&
        standardizedPages.every(isPdfPage);

    const SOURCE_OR_INSERT_COVER_RE = /\b(source\s+booklet|reading\s+insert|extract\s+booklet|data\s+booklet|formulae?\s+(?:sheet|booklet)|insert\s+for\s+use|do\s+not\s+return\s+this\s+booklet)\b/i;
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

    // Exclude companion Source Booklet / Insert cover pages appended at the end of the SAME exam paper
    // (e.g. Edexcel IAL Economics WEC11/01 Question Paper + 3-page Source Booklet with the same paper code & year).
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
            const subsequentGeos = (geometryResults || []).slice(idx + 1);
            const hasSubsequentHandwriting = subsequentGeos.some(
                (sg) => sg?.has_handwriting === true && !sg?.is_cover_page && !sg?.is_marking_scheme
            );
            const hasSubsequentPrintedQuestions = subsequentGeos.some(
                (sg) => sg?.has_printed_questions === true && !sg?.is_cover_page && !sg?.is_marking_scheme && !sg?.is_reference_insert
            );
            const remainingPages = standardizedPages.length - idx;
            const isTrailingCompanionInsert =
                samePaperCode &&
                !conflictingYear &&
                !hasSubsequentHandwriting &&
                (!hasSubsequentPrintedQuestions || remainingPages <= 6);

            if (isTrailingCompanionInsert) {
                console.log(
                    `📄 [COVER-CHECK] Ignoring companion insert/source-booklet cover at index ${idx} (same paper "${code}", ${remainingPages} trailing page(s), no subsequent handwriting).`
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
        return {
            paperIndex: idx,
            label: b.paperLabel,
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
