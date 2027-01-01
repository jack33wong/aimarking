import crypto from 'crypto';
import type { Request } from 'express';
import type { ModelType } from '../../types/index.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { MarkingOutputService } from './MarkingOutputService.js';
import { createProgressData } from '../../utils/sseUtils.js';
import axios from 'axios';
import { getFirestore } from '../../config/firebase.js';
import { GradeBoundaryService } from './GradeBoundaryService.js';
import { ChatContextBuilder } from './ChatContextBuilder.js';
import { extractQuestionsFromClassification, extractOptionalGroupsFromClassification, getQuestionSortValue, getSuggestedFollowUps, calculateOverallScore, sanitizeForFirestore } from './MarkingHelpers.js';
export { sanitizeForFirestore };
import UsageTracker from '../../utils/UsageTracker.js';
import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import { getDefaultModel } from '../../config/aiModels.js';
import type { StandardizedPage, PageOcrResult } from '../../types/markingRouter.js';
import { createMarkingTasksFromClassification } from './MarkingExecutor.js';
import { MarkingSchemeOrchestrationService } from './MarkingSchemeOrchestrationService.js';
import { resolveDuplicateMarkSchemeMapping } from './DuplicateQuestionScopeService.js';
import { SessionManagementService } from '../sessionManagementService.js';
import { resolveSubjectProfile, type SubjectProfile } from '../../config/subjectProfiles.js';
import { REMARK_STEPS } from './stages/PipelineTypes.js';
import { compileMarkingPolicy } from './stages/PolicyCompiler.js';
import { parseUploadedMarkScheme, resolveSchemeResolution, attachExaminerReportInsights } from './stages/SchemeResolver.js';
import { executeMarkingTasksBatch } from './stages/TaskAndMarkingRunner.js';
import { updatePipelineCacheAfterRemark } from './MarkingPersistenceService.js';
import { isPageInScope, isQuestionInScope, isSystemGeneratedCustomText, parseMarkingScope, type MarkingScope } from './MarkingScopeUtils.js';
import { rehomeMisplacedSubQuestions } from './stages/ClassificationMappingStage.js';
import { verifySchemeAlignment } from './SchemeAlignmentVerifier.js';
import { reconcileAndValidatePaperBudgets } from '../../domain/marking/QuestionBudgetResolver.js';
import { normalizeFullPaperCode } from '../../domain/curriculum/index.js';
import { dispatchAutoCatalogJob } from './catalog/AutoCatalogEngine.js';

export type RemarkTargetAction = 'FULL_PAPER_REMARK' | 'PATCH_QUESTION' | 'RELABEL_SINGLE_QUESTION';

/**
 * Prevents conversational instructions inside a targeted `PATCH_QUESTION` remark
 * (e.g. "including pages attached to Q6") from creating a paper-wide `Q1–Q6` scope
 * or triggering `SCOPED-DENOMINATOR` stripping of unattempted sub-parts.
 */
export function resolveRemarkEffectiveScope(params: {
    remarkTargetAction: RemarkTargetAction;
    incomingScope: MarkingScope | null;
    cachedScope: MarkingScope | null;
}): MarkingScope | null {
    if (params.remarkTargetAction === 'PATCH_QUESTION') {
        if (params.incomingScope?.type === 'attempted_only') return params.incomingScope;
        return params.cachedScope?.type === 'attempted_only' ? params.cachedScope : null;
    }
    return params.incomingScope || params.cachedScope || null;
}

/**
 * Recovers prior sibling question results for a surgical `PATCH_QUESTION` remark even when
 * the initial marking assistant message in Firestore did not store `questionResponses`.
 */
export function extractPriorResultsForRemarkPatch(params: {
    cacheData?: any;
    sessionMessages?: any[];
}): any[] {
    const { cacheData, sessionMessages = [] } = params;
    if (Array.isArray(cacheData?.allQuestionResults) && cacheData.allQuestionResults.length > 0) {
        return JSON.parse(JSON.stringify(cacheData.allQuestionResults));
    }
    const msgs = Array.isArray(sessionMessages) ? sessionMessages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m?.role === 'assistant' && Array.isArray(m?.questionResponses) && m.questionResponses.length > 0) {
            return JSON.parse(JSON.stringify(m.questionResponses));
        }
    }
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        const ctxResults = m?.markingContext?.questionResults;
        if (m?.role === 'assistant' && Array.isArray(ctxResults) && ctxResults.length > 0) {
            return ctxResults.map((qr: any) => ({
                questionNumber: String(qr?.questionNumber || ''),
                questionText: qr?.questionText || '',
                score: qr?.score,
                studentWork: qr?.studentWork || '',
                annotations: Array.isArray(qr?.annotations) ? qr.annotations : [],
                pageIndex: qr?.pageIndex ?? 0,
                feedback: qr?.feedback,
                overallPerformanceSummary: qr?.overallPerformanceSummary || qr?.feedback,
            }));
        }
    }
    return [];
}

/**
 * Guards surgical `PATCH_QUESTION` remarks against grading a BLANK PAGE / filler page
 * (e.g. when the original mapping landed off-by-one onto "BLANK PAGE / SECTION B STARTS").
 */
export function resolveRemarkTaskPagesForTargetQuestion(params: {
    task: any;
    targetQNum: string;
    allPagesOcrData: Array<{ pageIndex?: number; ocrData?: { text?: string; mathBlocks?: any[] } }>;
    standardizedPages: Array<{ pageIndex?: number; imageData?: string }>;
    customText?: string;
}): boolean {
    const { task, targetQNum, allPagesOcrData = [], standardizedPages = [] } = params;
    const cleanTarget = String(targetQNum || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    if (!task || !cleanTarget || !Array.isArray(allPagesOcrData) || allPagesOcrData.length === 0) {
        return false;
    }
    const targetBase = getBaseQuestionNumber(cleanTarget) || cleanTarget;
    const escaped = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const explicitQRegex = new RegExp(
        `total\\s+for\\s+question\\s+0*${escaped}(?:\\b|=)|\\bquestion\\s+0*${escaped}\\b`,
        'i'
    );
    const blankFillerRegex = /\bblank\s+page\b|\bsection\s+[a-z]\s+starts\s+on\s+the\s+next\s+page\b|\bthere\s+are\s+no\s+questions\s+printed\b/i;

    const getPageText = (pIdx: number): string => {
        const entry = allPagesOcrData.find((p, i) => Number(p?.pageIndex ?? i) === pIdx);
        return String(entry?.ocrData?.text || '').trim();
    };

    const currentPages: number[] = Array.isArray(task.sourcePages)
        ? task.sourcePages.map((p: any) => Number(p)).filter((n: number) => Number.isFinite(n))
        : [];
    const currentLooksBlankOrWrong =
        currentPages.length === 0 ||
        currentPages.every((pIdx) => {
            const text = getPageText(pIdx);
            if (!text) return true;
            if (explicitQRegex.test(text)) return false;
            return blankFillerRegex.test(text) || text.length < 40;
        });

    if (currentLooksBlankOrWrong) {
        const matchedOcr = allPagesOcrData.find((p, i) => {
            const pIdx = Number(p?.pageIndex ?? i);
            const text = String(p?.ocrData?.text || '').trim();
            if (!text || blankFillerRegex.test(text)) return false;
            if (/\bplease\s+check\s+the\s+examination\s+details\b/i.test(text)) return false;
            return explicitQRegex.test(text) && pIdx >= 0 && pIdx < standardizedPages.length;
        });
        if (!matchedOcr) return false;

        const matchedPageIdx = Number(matchedOcr.pageIndex ?? allPagesOcrData.indexOf(matchedOcr));
        const matchedStd = standardizedPages.find((p, i) => Number(p?.pageIndex ?? i) === matchedPageIdx) || standardizedPages[matchedPageIdx];
        if (!matchedStd) return false;

        task.sourcePages = [matchedPageIdx];
        task.pageIndex = matchedPageIdx;
        task.images = matchedStd.imageData ? [matchedStd.imageData] : [];
        task.imageData = matchedStd.imageData || '';
        task.mathBlocks = Array.isArray(matchedOcr.ocrData?.mathBlocks) ? matchedOcr.ocrData!.mathBlocks : [];
        task.subQuestionPageMap = { [cleanTarget]: [matchedPageIdx] };
        console.log(
            `🩹 [REMARK-PAGE-REPAIR] Re-targeted Q${cleanTarget} from [${currentPages.join(', ')}] (blank/filler) to page index ${matchedPageIdx}.`
        );
        return true;
    }

    // Composite missing-sub-part page rescue:
    // If a composite question (e.g. Q7 with 7a..7e) already has some work on its current pages
    // (e.g. 7a/7b) but other sub-parts (e.g. 7c/7d/7e) have zero student work, scan forward
    // through contiguous non-blank pages (stopping before Question N+1) and attach any pages
    // matching the missing sub-part headers or continuations.
    const subKeys = Array.from(
        new Set([
            ...Object.keys(task.markingScheme?.subQuestionMaxScores || {}),
            ...Object.keys(task.subQuestionPageMap || {}),
        ])
    )
        .map((k) => String(k || '').trim())
        .filter((k) => k && k !== targetBase && k.startsWith(targetBase) && /^[a-z]/i.test(k.slice(targetBase.length)));
    if (subKeys.length < 2) return false;

    const segResults: any[] = Array.isArray(task.aiSegmentationResults) ? task.aiSegmentationResults : [];
    const missingSubs = subKeys.filter((sk) => {
        const partSuffix = sk.slice(targetBase.length).toLowerCase();
        const hasSeg = segResults.some((s) => {
            const lbl = String(s?.subQuestionLabel || '').trim().toLowerCase();
            return (lbl === sk.toLowerCase() || lbl === partSuffix) && String(s?.content || '').trim().length > 0;
        });
        if (hasSeg) return false;
        const workStr = String(task.classificationStudentWork || '');
        const sectionRe = new RegExp(`\\[SUB-QUESTION\\s+${sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]([\\s\\S]*?)(?=\\[SUB-QUESTION|$)`, 'i');
        const m = workStr.match(sectionRe);
        return !(m && m[1] && m[1].trim().length > 10);
    });
    if (missingSubs.length === 0) return false;

    const maxCurrentPage = Math.max(...currentPages);
    const nextBaseNum = parseInt(targetBase, 10) + 1;
    const nextQuestionHeaderRe = Number.isInteger(nextBaseNum)
        ? new RegExp(`(?:^|\\n)\\s*(?:question\\s+${nextBaseNum}\\b|q\\.?\\s*${nextBaseNum}\\b|${nextBaseNum}\\s+[A-Z])`, 'i')
        : null;

    const currentSet = new Set(currentPages);
    const addedPages: number[] = [];
    const hasStdPage = (pIdx: number): boolean =>
        standardizedPages.some((sp, idx) => Number(sp?.pageIndex ?? idx) === pIdx);
    const sortedOcr = [...allPagesOcrData]
        .map((p, i) => ({ p, pageIndex: Number(p?.pageIndex ?? i) }))
        .filter((x) => Number.isFinite(x.pageIndex) && x.pageIndex >= 0 && hasStdPage(x.pageIndex))
        .sort((a, b) => a.pageIndex - b.pageIndex);

    const assignedSubMap: Record<string, number[]> = { ...(task.subQuestionPageMap || {}) };
    let lastMatchedMissingSub: string | null = null;
    for (const { p, pageIndex } of sortedOcr) {
        if (pageIndex <= maxCurrentPage || currentSet.has(pageIndex)) continue;
        const text = String(p?.ocrData?.text || '').trim();
        if (blankFillerRegex.test(text) || /\bplease\s+check\s+the\s+examination\s+details\b/i.test(text)) continue;
        if (nextQuestionHeaderRe && nextQuestionHeaderRe.test(text)) break;
        if (text.length < 60) continue;

        let matchedSubOnPage: string | null = null;
        for (const sk of missingSubs) {
            const suffix = sk.slice(targetBase.length).toLowerCase();
            const subHeaderRe = new RegExp(`\\(\\s*${suffix}\\s*\\)|\\b${targetBase}\\s*\\(?\\s*${suffix}\\s*\\)?\\b`, 'i');
            if (subHeaderRe.test(text)) {
                matchedSubOnPage = sk;
                break;
            }
        }
        if (matchedSubOnPage) {
            lastMatchedMissingSub = matchedSubOnPage;
            addedPages.push(pageIndex);
            assignedSubMap[matchedSubOnPage] = Array.from(
                new Set([...(assignedSubMap[matchedSubOnPage] || []).filter((px) => !currentSet.has(px)), pageIndex])
            ).sort((a, b) => a - b);
        } else if (lastMatchedMissingSub && pageIndex === (addedPages[addedPages.length - 1] ?? maxCurrentPage) + 1) {
            // Contiguous continuation page of the previous rescued sub-part (e.g. Q7e page 2)
            addedPages.push(pageIndex);
            assignedSubMap[lastMatchedMissingSub] = Array.from(
                new Set([...(assignedSubMap[lastMatchedMissingSub] || []).filter((px) => !currentSet.has(px)), pageIndex])
            ).sort((a, b) => a - b);
        }
    }

    if (addedPages.length === 0) return false;

    const mergedPages = Array.from(new Set([...currentPages, ...addedPages])).sort((a, b) => a - b);
    task.sourcePages = mergedPages;
    task.images = mergedPages
        .map((pIdx) => (standardizedPages.find((sp, i) => Number(sp?.pageIndex ?? i) === pIdx) || standardizedPages[pIdx])?.imageData)
        .filter(Boolean);
    task.mathBlocks = mergedPages.flatMap((pIdx) => {
        const entry = allPagesOcrData.find((p, i) => Number(p?.pageIndex ?? i) === pIdx);
        return Array.isArray(entry?.ocrData?.mathBlocks) ? entry!.ocrData!.mathBlocks : [];
    });
    task.subQuestionPageMap = assignedSubMap;
    console.log(
        `🩹 [REMARK-COMPOSITE-RESCUE] Expanded Q${cleanTarget} pages [${currentPages.join(', ')}] -> [${mergedPages.join(', ')}] for missing sub-part(s) [${missingSubs.join(', ')}].`
    );
    return true;
}

/**
 * Synthesizes a single targeted `MarkingTask` when a user explicitly asks to remark a question
 * (e.g. `PATCH_QUESTION` for Q6) that was omitted from the initial marking pass (e.g. excluded by
 * `attempted_only` scope). Returns `null` if no non-blank page matches `targetQNum`.
 */
export function synthesizeMissingRemarkTaskForTarget(params: {
    targetQNum: string;
    allPagesOcrData: Array<{ pageIndex?: number; ocrData?: { text?: string; mathBlocks?: any[] } }>;
    standardizedPages: Array<{ pageIndex?: number; imageData?: string; width?: number; height?: number }>;
    markingSchemesMap?: Map<string, any>;
    effectiveCustomScheme?: any;
    officialPaperDoc?: any;
    subjectProfile?: SubjectProfile;
    pageDimensionsMap?: Map<number, { width: number; height: number }>;
}): any | null {
    const {
        targetQNum,
        allPagesOcrData = [],
        standardizedPages = [],
        markingSchemesMap,
        effectiveCustomScheme,
        officialPaperDoc,
        subjectProfile,
        pageDimensionsMap,
    } = params;

    const cleanTarget = String(targetQNum || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    if (!cleanTarget || !Array.isArray(allPagesOcrData) || allPagesOcrData.length === 0) {
        return null;
    }
    const baseTarget = getBaseQuestionNumber(cleanTarget) || cleanTarget;
    const escaped = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const explicitQRegex = new RegExp(
        `total\\s+for\\s+question\\s+0*${escaped}(?:\\b|=)|\\bquestion\\s+0*${escaped}\\b|(?:^|\\n)\\s*0*${escaped}(?:[.)\\s]|$)`,
        'i'
    );
    const blankFillerRegex = /\bblank\s+page\b|\bsection\s+[a-z]\s+starts\s+on\s+the\s+next\s+page\b|\bthere\s+are\s+no\s+questions\s+printed\b/i;

    const matchedOcr = allPagesOcrData.find((p, i) => {
        const pIdx = Number(p?.pageIndex ?? i);
        const text = String(p?.ocrData?.text || '').trim();
        if (!text || blankFillerRegex.test(text)) return false;
        if (/\bplease\s+check\s+the\s+examination\s+details\b/i.test(text)) return false;
        return explicitQRegex.test(text) && pIdx >= 0 && pIdx < standardizedPages.length;
    });
    if (!matchedOcr) return null;

    const matchedPageIdx = Number(matchedOcr.pageIndex ?? allPagesOcrData.indexOf(matchedOcr));
    const matchedStd =
        standardizedPages.find((p, i) => Number(p?.pageIndex ?? i) === matchedPageIdx) ||
        standardizedPages[matchedPageIdx];
    if (!matchedStd) return null;

    const lookupSchemeEntry = (): any => {
        if (markingSchemesMap && markingSchemesMap.size > 0) {
            for (const key of [cleanTarget, baseTarget]) {
                if (markingSchemesMap.has(key)) return markingSchemesMap.get(key);
            }
            for (const [key, val] of markingSchemesMap.entries()) {
                const kClean = String(key || '').trim().replace(/^Q/i, '');
                if (
                    kClean === cleanTarget ||
                    kClean === baseTarget ||
                    kClean.startsWith(`${cleanTarget}_`) ||
                    kClean.startsWith(`${baseTarget}_`)
                ) {
                    return val;
                }
            }
        }

        const customQs = effectiveCustomScheme?.questions;
        if (customQs && typeof customQs === 'object') {
            let matchedQ: any = null;
            if (Array.isArray(customQs)) {
                matchedQ = customQs.find((q: any) => {
                    const qn = String(q?.questionNumber ?? q?.question_number ?? q?.number ?? '').replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
                    return qn === cleanTarget || (getBaseQuestionNumber(qn) || qn) === baseTarget;
                });
            } else {
                matchedQ =
                    customQs[cleanTarget] ||
                    customQs[`Q${cleanTarget}`] ||
                    customQs[`0${cleanTarget}`] ||
                    customQs[baseTarget] ||
                    null;
            }
            if (matchedQ && typeof matchedQ === 'object') {
                const subMax = effectiveCustomScheme?.subQuestionMaxScores;
                const directTotal = Number(
                    matchedQ.totalMarks ??
                    matchedQ.maxMarks ??
                    matchedQ.marksTotal ??
                    subMax?.[cleanTarget] ??
                    subMax?.[baseTarget] ??
                    (Array.isArray(matchedQ.marks) ? matchedQ.marks.filter((m: any) => m && typeof m === 'object').length : 0)
                );
                const resolvedTotal = Number.isFinite(directTotal) && directTotal > 0 ? directTotal : 1;
                return {
                    questionMarks: matchedQ,
                    totalMarks: resolvedTotal,
                    maxMarks: resolvedTotal,
                    isGeneric: false,
                    isUserUploadedLocked: true,
                    ...(subMax && typeof subMax === 'object' ? { subQuestionMaxScores: subMax } : {}),
                    ...(subjectProfile ? { subjectProfile } : {}),
                };
            }
        }

        const qList = officialPaperDoc?.questions || officialPaperDoc?.marking_scheme?.questions || officialPaperDoc?.markingScheme?.allQuestions;
        let officialQ: any = null;
        if (Array.isArray(qList)) {
            officialQ = qList.find((q: any) => {
                const qn = String(q?.questionNumber ?? q?.question_number ?? q?.number ?? '').replace(/^0+(?=\d)/, '');
                return qn === cleanTarget || (getBaseQuestionNumber(qn) || qn) === baseTarget;
            }) || null;
        } else if (qList && typeof qList === 'object') {
            officialQ = qList[cleanTarget] || qList[`0${cleanTarget}`] || qList[baseTarget] || null;
        }
        if (officialQ) {
            const officialTotal = Number(officialQ.marks ?? officialQ.totalMarks ?? officialQ.maxMarks ?? 1);
            const resolvedTotal = Number.isFinite(officialTotal) && officialTotal > 0 ? officialTotal : 1;
            return {
                questionMarks: officialQ,
                totalMarks: resolvedTotal,
                maxMarks: resolvedTotal,
                isGeneric: false,
                ...(subjectProfile ? { subjectProfile } : {}),
            };
        }

        const pageText = String(matchedOcr.ocrData?.text || '');
        const markMatch = pageText.match(new RegExp(`total\\s+for\\s+question\\s+0*${escaped}\\s*=\\s*(\\d+)\\s*marks?`, 'i'));
        const fallbackTotal = markMatch ? Number(markMatch[1]) : 1;
        return {
            isGeneric: true,
            totalMarks: Number.isFinite(fallbackTotal) && fallbackTotal > 0 ? fallbackTotal : 1,
            maxMarks: Number.isFinite(fallbackTotal) && fallbackTotal > 0 ? fallbackTotal : 1,
            ...(subjectProfile ? { subjectProfile } : {}),
        };
    };

    const resolvedScheme = lookupSchemeEntry();
    const resolvedTotal = Number(resolvedScheme?.totalMarks ?? resolvedScheme?.maxMarks ?? 1) || 1;
    const rawPageText = String(matchedOcr.ocrData?.text || '').trim();
    const dims = pageDimensionsMap?.get(matchedPageIdx) ||
        (matchedStd.width && matchedStd.height ? { width: matchedStd.width, height: matchedStd.height } : undefined);

    return {
        questionNumber: cleanTarget,
        questionText: rawPageText.slice(0, 1500),
        sourcePages: [matchedPageIdx],
        pageIndex: matchedPageIdx,
        images: matchedStd.imageData ? [matchedStd.imageData] : [],
        imageData: matchedStd.imageData || '',
        mathBlocks: Array.isArray(matchedOcr.ocrData?.mathBlocks) ? matchedOcr.ocrData!.mathBlocks : [],
        subQuestionPageMap: { [cleanTarget]: [matchedPageIdx] },
        markingScheme: resolvedScheme,
        totalMarks: resolvedTotal,
        maxMarks: resolvedTotal,
        ...(dims ? { pageDimensions: dims } : {}),
        isTargetedUserRemark: true,
        isScopedMarking: true,
    };
}

/**
 * Determines whether a remark targeting `targetQNum` should:
 *  - `FULL_PAPER_REMARK`: no specific target question requested
 *  - `PATCH_QUESTION`: multi-question session — re-grade ONLY `targetQNum` and merge back without renaming siblings
 *  - `RELABEL_SINGLE_QUESTION`: single-question upload — re-identify the whole photo as `targetQNum`
 */
export function planRemarkTargetAction(params: {
    targetQNum?: string | null;
    existingQuestions?: Array<{ questionNumber?: string | number | null }>;
    paperTitle?: string | null;
}): RemarkTargetAction {
    const target = String(params.targetQNum || '').trim();
    if (!target || target.toUpperCase() === 'ALL') {
        return 'FULL_PAPER_REMARK';
    }
    const distinctBases = new Set<string>();
    for (const q of params.existingQuestions || []) {
        const raw = String(q?.questionNumber ?? '').trim().replace(/^Q/i, '');
        const base = getBaseQuestionNumber(raw) || raw;
        if (base) distinctBases.add(base);
    }
    if (distinctBases.size >= 2) {
        return 'PATCH_QUESTION';
    }
    return 'RELABEL_SINGLE_QUESTION';
}

/**
 * Surgically merges newly re-marked question result(s) into an existing multi-question session's
 * results array, preserving every untouched question verbatim and sorting canonically.
 */
export function mergePatchedQuestionResults<T extends { questionNumber?: string | number | null }>(
    existingResults: T[],
    patchedResults: T[]
): T[] {
    const patchedByBase = new Map<string, T[]>();
    for (const pr of patchedResults || []) {
        const raw = String(pr?.questionNumber ?? '').trim().replace(/^Q/i, '');
        const base = getBaseQuestionNumber(raw) || raw;
        if (!base) continue;
        if (!patchedByBase.has(base)) patchedByBase.set(base, []);
        patchedByBase.get(base)!.push(pr);
    }

    const insertedBases = new Set<string>();
    const merged: T[] = [];

    for (const er of existingResults || []) {
        const raw = String(er?.questionNumber ?? '').trim().replace(/^Q/i, '');
        const base = getBaseQuestionNumber(raw) || raw;
        if (base && patchedByBase.has(base)) {
            if (!insertedBases.has(base)) {
                merged.push(...patchedByBase.get(base)!);
                insertedBases.add(base);
            }
            continue;
        }
        merged.push(er);
    }

    for (const [base, items] of patchedByBase.entries()) {
        if (!insertedBases.has(base)) {
            merged.push(...items);
            insertedBases.add(base);
        }
    }

    return merged.sort(
        (a, b) => getQuestionSortValue(String(a?.questionNumber ?? '')) - getQuestionSortValue(String(b?.questionNumber ?? ''))
    );
}

export class RemarkPipelineService {
    /**
     * Executes the zero-reupload re-marking pipeline.
     * Reuses cached OCR data & student page images to re-grade against an official past paper mark scheme
     * and updates the session in-place. Deducts 0 credits!
     */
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
        const startTime = Date.now();
        const schemeFileSummary = Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0
            ? options.uploadedSchemeFiles.map(f => `${f.originalName || 'unnamed'} (${f.mimeType || 'unknown'})`).join(', ')
            : 'none';
        console.log(`🚀 [REMARK-PIPELINE] Starting re-marking for session ${options.sessionId} | paper="${options.paperTitle || 'N/A'}" | question="${options.questionNumber || 'ALL'}" | schemeFiles=${options.uploadedSchemeFiles?.length || 0} [${schemeFileSummary}]`);

        // 1. Load Cache (loading_cache)
        progressCallback(createProgressData(0, 'Loading cached student work...', REMARK_STEPS));
        const db = getFirestore();
        if (!db) {
            throw new Error('Firestore is not available');
        }

        let resolvedSessionId = options.sessionId;
        let cacheDoc = await db.collection('unifiedSessions').doc(resolvedSessionId).collection('pipelineCache').doc('latest').get();

        if (!cacheDoc.exists) {
            const alternateId = resolvedSessionId.startsWith('sub-')
                ? resolvedSessionId.replace(/^sub-/, 'session-')
                : resolvedSessionId.startsWith('session-')
                ? resolvedSessionId.replace(/^session-/, 'sub-')
                : null;
            if (alternateId) {
                const altDoc = await db.collection('unifiedSessions').doc(alternateId).collection('pipelineCache').doc('latest').get();
                if (altDoc.exists) {
                    resolvedSessionId = alternateId;
                    cacheDoc = altDoc;
                }
            }
        }

        if (!cacheDoc.exists) {
            const sessionSnap = await db.collection('unifiedSessions').doc(options.sessionId).get();
            if (sessionSnap.exists) {
                const sData = sessionSnap.data() as any;
                if (sData?.pipelineCache) {
                    cacheDoc = { exists: true, data: () => sData.pipelineCache } as any;
                } else if (sData?.sessionId && sData.sessionId !== options.sessionId) {
                    const linkedDoc = await db.collection('unifiedSessions').doc(sData.sessionId).collection('pipelineCache').doc('latest').get();
                    if (linkedDoc.exists) {
                        resolvedSessionId = sData.sessionId;
                        cacheDoc = linkedDoc;
                    }
                }
            }
        }

        if (!cacheDoc.exists) {
            throw new Error(`Pipeline cache not found for session ${options.sessionId}. Please re-upload your document.`);
        }

        let cacheData = cacheDoc.data() as any;
        if (cacheData.cacheStorageUrl) {
            const resp = await axios.get(cacheData.cacheStorageUrl);
            cacheData = resp.data;
        }

        const pagesMeta = cacheData.pagesMeta || [];
        if (pagesMeta.length === 0) {
            throw new Error('No cached student pages found in pipeline cache.');
        }

        const standardizedPages: StandardizedPage[] = [];
        for (let i = 0; i < pagesMeta.length; i++) {
            const pm = pagesMeta[i];
            let imgData = '';
            if (pm.imageUrl) {
                if (pm.imageUrl.startsWith('data:')) {
                    imgData = pm.imageUrl;
                } else {
                    try {
                        const imgResp = await axios.get(pm.imageUrl, { responseType: 'arraybuffer' });
                        const contentType = imgResp.headers['content-type'] || 'image/jpeg';
                        const base64 = Buffer.from(imgResp.data).toString('base64');
                        imgData = `data:${contentType};base64,${base64}`;
                    } catch (fetchErr) {
                        console.error(`❌ [REMARK] Failed to fetch image from ${pm.imageUrl}:`, fetchErr);
                    }
                }
            }
            standardizedPages.push({
                pageIndex: pm.pageIndex ?? i,
                originalPageIndex: pm.originalPageIndex ?? i,
                originalFileName: pm.originalFileName || `page-${i + 1}.jpg`,
                width: pm.width,
                height: pm.height,
                imageData: imgData
            });
        }

        let classificationResult = JSON.parse(JSON.stringify(cacheData.classificationResult || { questions: [] }));
        let allClassificationResults = JSON.parse(JSON.stringify(cacheData.allClassificationResults || []));
        const allPagesOcrData: PageOcrResult[] = cacheData.allPagesOcrData || [];

        // Stage 0: Compile MarkingPolicy early so scope & instructions apply before task creation
        const cachedCustomText = typeof cacheData?.customText === 'string' && cacheData.customText.trim()
            ? cacheData.customText.trim()
            : undefined;
        let sessionOrigInstruction: string | undefined;
        if (!cachedCustomText) {
            try {
                const sessionSnapForText = await db.collection('unifiedSessions').doc(resolvedSessionId).get();
                const sessionMsgs: any[] = sessionSnapForText?.exists ? (sessionSnapForText.data()?.messages || []) : [];
                const origUserMsg = sessionMsgs.find((m: any) => m?.role === 'user' && typeof m?.content === 'string' && m.content.trim());
                const candidate = origUserMsg?.content?.trim() || '';
                if (candidate && !isSystemGeneratedCustomText(candidate)) {
                    sessionOrigInstruction = candidate;
                }
            } catch {
                // Non-fatal: continue without customText fallback
            }
        }
        const basePriorInstruction = cachedCustomText || sessionOrigInstruction;
        const incomingRemarkInstruction = typeof options.customText === 'string' && options.customText.trim()
            ? options.customText.trim()
            : undefined;
        const remarkPolicy = compileMarkingPolicy({
            customText: incomingRemarkInstruction,
            priorCustomText: basePriorInstruction,
            cachedProfile: cacheData?.userInstructionProfile || null
        });
        const resolvedCustomText: string | undefined = remarkPolicy.sanitizedInstruction || undefined;
        const remarkInstructionProfile = resolvedCustomText
            ? remarkPolicy.profile
            : (cacheData?.userInstructionProfile || null);
        let remarkScope = remarkPolicy.scope;

        // 2. Resolve Target Rubric: Either Custom Uploaded Mark Scheme OR Official Past Paper
        progressCallback(createProgressData(1, 'Fetching & validating mark scheme...', REMARK_STEPS));

        let parsedCustomScheme: any = undefined;

        // --- PATH A: USER UPLOADED CUSTOM MARK SCHEME FILES ---
        if (Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0) {
            const { MarkingSchemeParserService } = await import('./MarkingSchemeParserService.js');
            const decodedUploads = options.uploadedSchemeFiles.map(f => {
                const rawB64 = f.base64Data.includes(',') ? f.base64Data.split(',')[1] : f.base64Data;
                const buf = Buffer.from(rawB64, 'base64');
                const isPdfHeader = buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
                const isPdfDeclared = isPdfHeader || f.mimeType === 'application/pdf' || f.originalName?.toLowerCase().endsWith('.pdf');
                return { f, rawB64, buf, isPdfHeader, isPdfDeclared };
            });

            // Validate PDF headers upfront before cache lookup or rasterization
            for (const item of decodedUploads) {
                if (item.isPdfDeclared && !item.isPdfHeader) {
                    console.warn(`🛑 [REMARK-REJECTED] Uploaded file "${item.f.originalName || 'file'}" declared as PDF but lacks valid %PDF header.`);
                    throw new Error(`UNSUPPORTED_SCHEME_FORMAT: Could not read "${item.f.originalName || 'uploaded file'}" as a valid PDF. Please upload a standard PDF, JPG, PNG, or WebP file. Your existing marks have been kept.`);
                }
            }

            const pdfUploads: Express.Multer.File[] = [];
            const imageUploads: string[] = [];

            for (const { f, rawB64, buf, isPdfDeclared } of decodedUploads) {
                if (isPdfDeclared) {
                    pdfUploads.push({
                        fieldname: 'files',
                        originalname: f.originalName || 'marking-scheme.pdf',
                        encoding: '7bit',
                        mimetype: 'application/pdf',
                        buffer: buf,
                        size: buf.length,
                    } as Express.Multer.File);
                } else {
                    const probed = await ImageUtils.probeImageBuffer(buf);
                    if (!probed) {
                        console.warn(`🛑 [REMARK-REJECTED] Uploaded scheme file "${f.originalName || 'file'}" (mime=${f.mimeType || 'unknown'}, bytes=${buf.length}) is not a decodable image format.`);
                        throw new Error(`UNSUPPORTED_SCHEME_FORMAT: Could not read "${f.originalName || 'uploaded file'}" — unsupported or corrupted image format. Please upload a standard PDF, JPG, PNG, or WebP file. Your existing marks have been kept.`);
                    }
                    const normImg = await ImageUtils.normalizeOrientation(
                        f.base64Data.startsWith('data:') ? f.base64Data : `data:${f.mimeType || 'image/jpeg'};base64,${rawB64}`
                    );
                    imageUploads.push(normImg);
                }
            }

            if (pdfUploads.length === 0 && imageUploads.length === 0) {
                throw new Error('INVALID_MARKING_SCHEME: Could not read any pages from the uploaded file.');
            }

            const parsedRes = await parseUploadedMarkScheme({
                pdfFiles: pdfUploads,
                schemeImages: imageUploads,
                usageTracker,
                userId: options.userId || 'anonymous',
                sessionId: resolvedSessionId,
                sourceFileName: decodedUploads[0]?.f.originalName,
                maxRasterPages: 100,
                rasterDensity: 120,
                allowScopedSlicing: false,
                validateImagesWithGeometry: true,
                explicitMarkSchemeUpload: Boolean(options.explicitMarkSchemeUpload),
                logPrefix: '[REMARK-SCHEME]'
            });

            parsedCustomScheme = parsedRes.parsedScheme;
            if (!parsedCustomScheme || !parsedCustomScheme.questions || Object.keys(parsedCustomScheme.questions).length === 0) {
                throw new Error('INVALID_MARKING_SCHEME: Could not extract any valid marking scheme criteria from the uploaded file. Your existing marks have been kept.');
            }
            console.log(`✅ [REMARK-SCHEME] Validated & parsed custom marking scheme via ${parsedRes.tierUsed} with ${Object.keys(parsedCustomScheme.questions).length} question(s).`);
        }

        // --- PATH B: USER SELECTED OFFICIAL PAST PAPER ---
        const targetQNum = options.questionNumber && options.questionNumber !== 'ALL'
            ? String(options.questionNumber).replace(/^Q/i, '').trim()
            : null;

        const findOfficialPaperDoc = async (paperTitleStr?: string): Promise<any | null> => {
            if (!paperTitleStr) return null;
            const exactSnap = await db.collection('fullExamPapers').where('paperTitle', '==', paperTitleStr).limit(1).get();
            if (!exactSnap.empty) return exactSnap.docs[0].data();

            const targetCode = normalizeFullPaperCode(paperTitleStr);
            if (targetCode) {
                let byCodeSnap = await db.collection('fullExamPapers').where('paperCode', '==', targetCode).get();
                if (byCodeSnap.empty) {
                    byCodeSnap = await db.collection('fullExamPapers').where('metadata.exam_code', '==', targetCode).get();
                }
                if (!byCodeSnap.empty) {
                    const norm = (s: string) => (s || '').toLowerCase().replace(/\b(june|may|summer)\b/g, 'summer').replace(/[^a-z0-9]/g, '');
                    const targetNorm = norm(paperTitleStr);
                    const matched = byCodeSnap.docs.find(d => {
                        const data = d.data();
                        const series = data.examSeries || data.metadata?.exam_series || '';
                        return series && targetNorm.includes(norm(series));
                    }) || byCodeSnap.docs[0];
                    return matched.data();
                }
            }
            return null;
        };

        const officialPaperDoc = await findOfficialPaperDoc(options.paperTitle);

        const getOfficialQuestionFromDoc = (paperDoc: any, qNum: string): any | null => {
            if (!paperDoc) return null;
            const qList = paperDoc.questions || paperDoc.marking_scheme?.questions || paperDoc.markingScheme?.allQuestions;
            const baseTarget = getBaseQuestionNumber(qNum) || qNum;
            if (Array.isArray(qList)) {
                return qList.find((q: any) => {
                    const qn = String(q.questionNumber ?? q.question_number ?? q.number ?? '').replace(/^0+/, '');
                    return qn === qNum || getBaseQuestionNumber(qn) === baseTarget;
                }) || null;
            } else if (qList && typeof qList === 'object') {
                return qList[qNum] || qList[`0${qNum}`] || qList[baseTarget] || null;
            }
            return null;
        };

        const preRemarkExtractedQuestions = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);
        const remarkTargetAction = planRemarkTargetAction({
            targetQNum,
            existingQuestions: preRemarkExtractedQuestions,
            paperTitle: options.paperTitle
        });
        remarkScope = resolveRemarkEffectiveScope({
            remarkTargetAction,
            incomingScope: incomingRemarkInstruction ? parseMarkingScope(incomingRemarkInstruction) : null,
            cachedScope: cacheData?.userInstructionProfile?.scope || null,
        });

        if (targetQNum && remarkTargetAction === 'RELABEL_SINGLE_QUESTION') {
            const dbQObj = getOfficialQuestionFromDoc(officialPaperDoc, targetQNum);
            const officialStemText = dbQObj?.questionText || dbQObj?.question_text || dbQObj?.text || '';

            if (classificationResult?.questions?.length > 0) {
                classificationResult.questions.forEach((q: any) => {
                    q.questionNumber = targetQNum;
                    if (officialStemText) {
                        q.text = officialStemText;
                    }
                });
            }
            if (Array.isArray(allClassificationResults)) {
                allClassificationResults.forEach((cr: any) => {
                    const qArr = cr?.result?.questions || cr?.questions || [];
                    if (Array.isArray(qArr)) {
                        qArr.forEach((q: any) => {
                            q.questionNumber = targetQNum;
                            if (officialStemText) {
                                q.text = officialStemText;
                            }
                        });
                    }
                });
            }
        } else if (remarkTargetAction === 'PATCH_QUESTION') {
            console.log(
                `🩹 [REMARK-PATCH] Multi-question session detected (${preRemarkExtractedQuestions.length} Qs) — preserving sibling questions and patching Q${targetQNum} only.`
            );
        }

        let subjectProfile: SubjectProfile = resolveSubjectProfile({
            detectedSubject: cacheData.subjectProfileKey,
            subject: parsedCustomScheme?.examDetails?.subject || officialPaperDoc?.metadata?.subject || officialPaperDoc?.subject,
            paperCode: parsedCustomScheme?.examDetails?.paperCode || officialPaperDoc?.metadata?.exam_code || officialPaperDoc?.paperCode || options.paperTitle,
            paperTitle: options.paperTitle,
            customText: options.paperTitle
        });

        const individualQuestions = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);
        if (targetQNum && remarkTargetAction === 'RELABEL_SINGLE_QUESTION' && individualQuestions.length > 0) {
            const dbQObj = getOfficialQuestionFromDoc(officialPaperDoc, targetQNum);
            const officialStemText = dbQObj?.questionText || dbQObj?.question_text || dbQObj?.text || '';
            individualQuestions.forEach(iq => {
                iq.questionNumber = targetQNum;
                if (officialStemText) iq.text = officialStemText;
            });
        }

        let effectiveCustomScheme = parsedCustomScheme || (!options.paperTitle ? cacheData?.parsedCustomScheme : undefined);
        const effectiveRemarkPaperTitle =
            options.paperTitle ||
            (!effectiveCustomScheme && cacheData?.markingSource?.type === 'official' ? cacheData.markingSource.label : null);
        if (effectiveCustomScheme && effectiveCustomScheme.questions) {
            const msResolution = await resolveDuplicateMarkSchemeMapping(
                individualQuestions,
                effectiveCustomScheme,
                { tracker: usageTracker, model: 'fast' }
            );
            if (msResolution.didResolve) {
                effectiveCustomScheme = msResolution.resolvedMarkingScheme;
            }
        }

        let orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            individualQuestions,
            classificationResult,
            effectiveRemarkPaperTitle || null,
            effectiveCustomScheme,
            subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
            subjectProfile
        );

        let markingSchemesMap = orchestrationResult.markingSchemesMap;
        let detectionResults = orchestrationResult.detectionResults;
        classificationResult = orchestrationResult.updatedClassificationResult;

        const schemeResolution = resolveSchemeResolution({
            hasPhysicalUserUploadedScheme: Boolean(parsedCustomScheme || (!options.paperTitle && cacheData?.parsedCustomScheme)),
            inputMarkingScheme: effectiveCustomScheme,
            inputMarkingSchemeCameFromDb: false,
            hasPastedRubric: Boolean(remarkInstructionProfile?.customRubricText),
            userConfirmedPaper: Boolean(options.paperTitle),
            fileName: options.uploadedSchemeFiles?.[0]?.originalName,
            individualQuestions,
            markingSchemesMap
        });

        // Guard auto-resolved official schemes against misalignment (never strip locked user schemes or explicit paper selections)
        const hasNonGenericRemarkScheme = Boolean(
            markingSchemesMap && Array.from(markingSchemesMap.values()).some((s: any) => s && !s.isGeneric)
        );
        if (
            schemeResolution.authority !== 'locked' &&
            !options.paperTitle &&
            hasNonGenericRemarkScheme &&
            !(orchestrationResult as any).alignmentVerified
        ) {
            const verifyRes = await verifySchemeAlignment({
                individualQuestions,
                markingSchemesMap,
                tracker: usageTracker,
                failClosedOnError: false,
                requirePositiveConfirmation: false
            });
            if (!verifyRes.paperAligned) {
                console.warn(
                    `🛡️ [REMARK-SCHEME-VERIFY] Auto-resolved official scheme mismatch detected (${verifyRes.summary}) — falling back to Generic Rubric Mode.`
                );
                orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
                    individualQuestions,
                    classificationResult,
                    null,
                    undefined,
                    subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
                    subjectProfile
                );
                markingSchemesMap = orchestrationResult.markingSchemesMap;
                detectionResults = orchestrationResult.detectionResults;
                classificationResult = orchestrationResult.updatedClassificationResult;
            }
        }

        // 📚 [AUTO-CATALOG REMARK]: Dispatch uploaded official mark schemes via AutoCatalogEngine
        // (Cloud Tasks worker when configured, with completeness-gating & duplicate protection).
        if (parsedCustomScheme && !targetQNum && !parsedCustomScheme._isScopedPartialParse) {
            const questionsSnapshot = (individualQuestions || []).map((q: any) => ({
                questionNumber: q.questionNumber,
                text: q.text || q.questionText || '',
                parentText: q.parentText || ''
            }));
            const firstSchemeFile = options.uploadedSchemeFiles?.[0];
            const isFirstSchemePdf = Boolean(
                firstSchemeFile?.base64Data &&
                (/pdf/i.test(firstSchemeFile.mimeType || '') || /\.pdf$/i.test(firstSchemeFile.originalName || ''))
            );
            const sourcePdfSha256 = isFirstSchemePdf
                ? crypto.createHash('sha256').update(Buffer.from(firstSchemeFile!.base64Data, 'base64')).digest('hex')
                : undefined;
            void dispatchAutoCatalogJob(
                {
                    kind: 'official_ms_and_qp',
                    parsedScheme: parsedCustomScheme,
                    extractedQuestions: questionsSnapshot,
                    paperStatedTotal: null,
                    isUnofficialOrPracticePaper: false,
                    hasSeparateOfficialSchemeUpload: true,
                    auditContext: {
                        userId: options.userId || 'anonymous',
                        sessionId: resolvedSessionId,
                        sourceFileName: firstSchemeFile?.originalName,
                        ...(sourcePdfSha256 ? { sourcePdfSha256 } : {})
                    }
                },
                usageTracker
            );
        }

        const firstMatch = detectionResults.find((dr: any) => dr?.detectionResult?.found && dr?.detectionResult?.match)?.detectionResult?.match;
        if (firstMatch) {
            const dbResolvedProfile = resolveSubjectProfile({
                detectedSubject: cacheData.subjectProfileKey,
                subject: firstMatch.subject || firstMatch.qualification,
                paperCode: firstMatch.paperCode || firstMatch.examCode || options.paperTitle,
                paperTitle: firstMatch.paperTitle || options.paperTitle
            });
            if (dbResolvedProfile.key !== subjectProfile.key) {
                subjectProfile = dbResolvedProfile;
            }
        }

        // CRITICAL: Attach subjectProfile & scheme authority lock to every entry in markingSchemesMap so LoR vs M1/A1/B1 prompts work properly!
        if (markingSchemesMap && markingSchemesMap.size > 0) {
            for (const schemeEntry of markingSchemesMap.values()) {
                if (schemeEntry && typeof schemeEntry === 'object') {
                    schemeEntry.subjectProfile = subjectProfile;
                    if (schemeResolution.authority === 'locked' && !schemeEntry.isGeneric) {
                        schemeEntry.isUserUploadedLocked = true;
                    }
                    if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object') {
                        schemeEntry.questionMarks.subjectProfile = subjectProfile;
                        if (schemeResolution.authority === 'locked' && !schemeEntry.isGeneric) {
                            schemeEntry.questionMarks.isUserUploadedLocked = true;
                        }
                    }
                }
            }
        }

        // Attach DB-cached Examiner Report insights ($0.00) identically to Stage 5 of main pipeline
        try {
            await attachExaminerReportInsights({
                markingSchemesMap,
                fallbackBoard: effectiveCustomScheme?.examDetails?.board || firstMatch?.board || officialPaperDoc?.metadata?.exam_board || officialPaperDoc?.board,
                fallbackCode: effectiveCustomScheme?.examDetails?.paperCode || firstMatch?.paperCode || officialPaperDoc?.metadata?.exam_code || officialPaperDoc?.paperCode || normalizeFullPaperCode(options.paperTitle),
                fallbackSeries: effectiveCustomScheme?.examDetails?.exam_series || firstMatch?.examSeries || officialPaperDoc?.metadata?.exam_series || officialPaperDoc?.examSeries,
                fallbackSubject: effectiveCustomScheme?.examDetails?.subject || firstMatch?.subject || officialPaperDoc?.metadata?.subject || officialPaperDoc?.subject
            });
        } catch (erErr) {
            console.warn('⚠️ [REMARK-EXAMINER-REPORT] Non-fatal attach error:', erErr instanceof Error ? erErr.message : String(erErr));
        }

        // 3. Run Fast Marking & Output Generation (marking -> generating_output)
        progressCallback(createProgressData(2, 'Re-marking with official marking scheme...', REMARK_STEPS));

        const pageDimensionsMap = new Map<number, { width: number; height: number }>();
        standardizedPages.forEach(p => {
            if (p.width && p.height) pageDimensionsMap.set(p.pageIndex, { width: p.width, height: p.height });
        });

        // Attach classificationResult to allPagesOcrData pages so createMarkingTasksFromClassification links lines properly
        allPagesOcrData.forEach(page => {
            const matches = allClassificationResults.filter((r: any) => r.pageIndex === page.pageIndex);
            if (matches.length > 0) {
                (page as any).classificationResult = {
                    questions: matches.flatMap((m: any) => m.result?.questions || m.questions || [])
                };
            }
        });

        // Self-heal any misplaced sub-questions from earlier cached classification (e.g. 6c/6d/6e -> 7c/7d/7e)
        if (Array.isArray(classificationResult?.questions) && classificationResult.questions.length >= 2) {
            const rehomeRes = rehomeMisplacedSubQuestions({
                questions: classificationResult.questions,
                markingScheme: effectiveCustomScheme || markingSchemesMap,
            });
            if (rehomeRes.rehomedCount > 0) {
                console.log(
                    `🔀 [REMARK-SUBQ-REHOME] Re-homed ${rehomeRes.rehomedCount} misplaced sub-question(s): ${rehomeRes.moves.map(m => `${m.from}->${m.to}(p${m.pages.join(',')})`).join(', ')}`
                );
            }
        }

        let markingTasks = createMarkingTasksFromClassification(
            classificationResult,
            allPagesOcrData,
            markingSchemesMap,
            pageDimensionsMap,
            standardizedPages,
            allClassificationResults,
            []
        );

        const isScopedRemark = Boolean((targetQNum && remarkTargetAction !== 'PATCH_QUESTION') || remarkScope);
        if (remarkTargetAction === 'PATCH_QUESTION' && targetQNum) {
            const targetBase = getBaseQuestionNumber(targetQNum) || targetQNum;
            const patchedTasks = markingTasks.filter(task => {
                const tRaw = String(task.questionNumber || '').trim().replace(/^Q/i, '');
                const tBase = getBaseQuestionNumber(tRaw) || tRaw;
                return tRaw === targetQNum || tBase === targetBase;
            });
            if (patchedTasks.length > 0) {
                patchedTasks.forEach(t => {
                    (t as any).isTargetedUserRemark = true;
                    resolveRemarkTaskPagesForTargetQuestion({
                        task: t,
                        targetQNum,
                        allPagesOcrData,
                        standardizedPages,
                        customText: incomingRemarkInstruction,
                    });
                });
                markingTasks = patchedTasks;
                console.log(
                    `🎯 [REMARK-PATCH] Narrowed execution to ${markingTasks.length} task(s) for Q${targetQNum}.`
                );
            } else {
                const synthesizedTask = synthesizeMissingRemarkTaskForTarget({
                    targetQNum,
                    allPagesOcrData,
                    standardizedPages,
                    markingSchemesMap,
                    effectiveCustomScheme,
                    officialPaperDoc,
                    subjectProfile,
                    pageDimensionsMap,
                });
                if (synthesizedTask) {
                    markingTasks = [synthesizedTask];
                    if (markingSchemesMap && synthesizedTask.markingScheme && !markingSchemesMap.has(synthesizedTask.questionNumber)) {
                        markingSchemesMap.set(synthesizedTask.questionNumber, synthesizedTask.markingScheme);
                    }
                    console.log(
                        `🎯 [REMARK-PATCH] Q${targetQNum} was absent from initial marking tasks (e.g. excluded by attempted_only); synthesized targeted task on page ${synthesizedTask.pageIndex + 1}.`
                    );
                }
            }
        } else if (remarkScope && !targetQNum) {
            const scopedTasks = markingTasks.filter(task => {
                if (remarkScope.type === 'pages') {
                    const pages = Array.isArray(task.sourcePages) ? task.sourcePages : [];
                    if (pages.length > 0 && !pages.some(p => isPageInScope(p + 1, remarkScope))) {
                        return false;
                    }
                }
                return isQuestionInScope(task.questionNumber, remarkScope);
            });
            if (scopedTasks.length > 0) {
                console.log(
                    `🎯 [REMARK-SCOPE] Applied scope "${remarkScope.label || remarkScope.type}" (${scopedTasks.length}/${markingTasks.length} task(s)).`
                );
                markingTasks = scopedTasks;
            }
        }
        if (isScopedRemark) {
            markingTasks.forEach(t => {
                (t as any).isScopedMarking = true;
            });
        }

        reconcileAndValidatePaperBudgets({
            markingTasks,
            coverTotalMarks: null,
            isScopedMarking: isScopedRemark
        });

        const selectedTier = (options.model && options.model !== 'auto') ? options.model : getDefaultModel();
        const actualModel = selectedTier;

        const newlyMarkedQuestionResults: any[] = await executeMarkingTasksBatch({
            tasks: markingTasks,
            submissionId: resolvedSessionId,
            actualModel: actualModel as ModelType,
            allPagesOcrData,
            usageTracker,
            progressCallback,
            subjectProfile,
            customText: resolvedCustomText,
            studentInstructionOpts: {
                markedFileName: standardizedPages[0]?.originalFileName,
                profile: remarkInstructionProfile
            }
        });

        let allQuestionResults: any[] = newlyMarkedQuestionResults;
        if (remarkTargetAction === 'PATCH_QUESTION') {
            let preMsgs: any[] = [];
            try {
                const preSessionSnap = await db.collection('unifiedSessions').doc(resolvedSessionId).get();
                if (preSessionSnap.exists) {
                    const preData = preSessionSnap.data() as any;
                    preMsgs = Array.isArray(preData.messages)
                        ? preData.messages
                        : Array.isArray(preData.unifiedMessages)
                            ? preData.unifiedMessages
                            : [];
                }
            } catch (fetchErr) {
                console.warn('⚠️ [REMARK-PATCH] Could not load prior session messages for merge:', fetchErr);
            }
            const existingSessionResults = extractPriorResultsForRemarkPatch({
                cacheData,
                sessionMessages: preMsgs,
            });
            if (existingSessionResults.length > 0) {
                allQuestionResults = mergePatchedQuestionResults(existingSessionResults, newlyMarkedQuestionResults);
                console.log(
                    `🩹 [REMARK-PATCH] Merged ${newlyMarkedQuestionResults.length} patched result(s) into ${existingSessionResults.length} existing question(s) => ${allQuestionResults.length} total question(s).`
                );
            }
        }

        progressCallback(createProgressData(3, 'Updating grade boundaries & annotations...', REMARK_STEPS));

        const dummyFiles: any[] = standardizedPages.map((p, idx) => ({
            originalname: p.originalFileName || `page-${idx + 1}.jpg`,
            buffer: Buffer.from(p.imageData.replace(/^data:image\/[a-z]+;base64,/, ''), 'base64'),
            size: p.imageData.length
        }));

        let detectedQuestionForGrade: any = undefined;
        if (markingSchemesMap && markingSchemesMap.size > 0) {
            const allSchemes = Array.from(markingSchemesMap.values());
            const firstSchemeEntry = allSchemes.find((s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match) || allSchemes[0];
            detectedQuestionForGrade = firstSchemeEntry?.questionDetection || undefined;
        }

        const remarkOptionalGroups = extractOptionalGroupsFromClassification(allClassificationResults);
        const remarkAuthTotal =
            Number(cacheData?.authoritativePaperTotalMarks) > 0
                ? Number(cacheData.authoritativePaperTotalMarks)
                : null;
        const effectiveRemarkScopeLabel =
            remarkScope?.label ||
            (remarkTargetAction === 'PATCH_QUESTION' ? cacheData?.userInstructionProfile?.scope?.label : undefined) ||
            undefined;
        const { overallScore: preRemarkOverall, totalPossibleScore: preRemarkTotal } = calculateOverallScore(
            allQuestionResults,
            effectiveRemarkScopeLabel,
            remarkAuthTotal,
            remarkOptionalGroups
        );
        const isRemarkModifiedPaper = detectionResults?.some((r: any) => r.detectionResult?.isModifiedQuestion === true) || false;
        const remarkValidDetection = detectionResults?.find((r: any) => {
            const m = r?.detectionResult?.match;
            return r?.detectionResult?.found === true && m?.board && m.board !== 'Unknown' && m.board !== 'N/A' && m?.paperCode !== 'Generic Question';
        });
        const remarkFirstDetection = remarkValidDetection?.detectionResult?.match || detectionResults?.[0]?.detectionResult?.match || {};
        const isRemarkPastPaper = Boolean(
            remarkFirstDetection.board &&
            remarkFirstDetection.board !== 'Unknown' &&
            detectionResults?.some((r: any) => r.detectionResult?.found === true)
        );

        const gradeResult = await GradeBoundaryService.calculateGradeWithOrchestration(
            preRemarkOverall,
            preRemarkTotal,
            detectedQuestionForGrade,
            markingSchemesMap,
            { isScopedPartial: isScopedRemark }
        );

        const remarkMetaPageGradeText =
            isRemarkPastPaper &&
            !isRemarkModifiedPaper &&
            gradeResult.grade &&
            gradeResult.grade !== 'Partial Paper' &&
            gradeResult.grade !== 'N/A'
                ? gradeResult.grade
                : undefined;

        const {
            finalAnnotatedOutput,
            overallScore,
            totalPossibleScore,
            overallScoreText,
            updatedQuestionResults,
            sortedStandardizedPages
        } = await MarkingOutputService.generateOutput(
            standardizedPages,
            allQuestionResults,
            classificationResult,
            allClassificationResults,
            allPagesOcrData,
            dummyFiles,
            resolvedSessionId,
            {
                userId: options.userId,
                gradeText: remarkMetaPageGradeText,
                scopeLabel: effectiveRemarkScopeLabel,
                authoritativePaperTotalMarks: remarkAuthTotal,
                optionalGroups: remarkOptionalGroups,
            },
            markingSchemesMap,
            progressCallback,
            REMARK_STEPS
        );

        const remarkMarkingSource = parsedCustomScheme
            ? {
                type: 'user_uploaded' as const,
                label: options.uploadedSchemeFiles?.[0]?.originalName || 'Your Mark Scheme',
                ...(options.uploadedSchemeFiles?.[0]?.originalName ? { fileName: options.uploadedSchemeFiles[0].originalName } : {})
            }
            : (options.paperTitle
                ? { type: 'official' as const, label: options.paperTitle }
                : (cacheData?.markingSource || undefined));

        const richMarkingContext = await ChatContextBuilder.buildMarkingContext({
            allQuestionResults: updatedQuestionResults,
            questionDetection: detectionResults?.[0] || null,
            markingSchemesMap,
            detectionResults,
            overallScore: {
                awardedMarks: overallScore,
                totalMarks: totalPossibleScore,
                percentage: totalPossibleScore > 0 ? Math.round((overallScore / totalPossibleScore) * 100) : 0,
                scoreText: overallScoreText
            },
            gradeBoundaryResult: gradeResult,
            standardizedPages: sortedStandardizedPages,
            initialUserInstruction: resolvedCustomText,
            userInstructionProfile: remarkInstructionProfile,
            markingSource: remarkMarkingSource
        });

        // Persist updated customText, userInstructionProfile, markingSource & parsedCustomScheme for subsequent re-marks
        // (supports both inline Firestore docs and offloaded Cloud Storage cacheStorageUrl docs).
        void updatePipelineCacheAfterRemark({
            db,
            sessionId: resolvedSessionId,
            userId: options.userId,
            customText: resolvedCustomText,
            userInstructionProfile: remarkInstructionProfile,
            markingSource: remarkMarkingSource,
            parsedCustomScheme: effectiveCustomScheme,
            allQuestionResults: updatedQuestionResults
        });

        // 4. Update Session In-Place using SessionManagementService.createAIMessageForDatabase
        const sessionRef = db.collection('unifiedSessions').doc(resolvedSessionId);
        const sessionSnap = await sessionRef.get();
        if (!sessionSnap.exists) {
            throw new Error(`Unified session ${resolvedSessionId} not found`);
        }
        const sessionDoc = sessionSnap.data() as any;
        const existingMessages: any[] = Array.isArray(sessionDoc.messages)
            ? [...sessionDoc.messages]
            : Array.isArray(sessionDoc.unifiedMessages)
                ? [...sessionDoc.unifiedMessages]
                : [];

        let assistantIndex = -1;
        for (let i = existingMessages.length - 1; i >= 0; i--) {
            if (existingMessages[i].role === 'assistant') {
                assistantIndex = i;
                break;
            }
        }

        const preservedAiMessageId = assistantIndex >= 0
            ? existingMessages[assistantIndex].id
            : (options.aiMessageId || `ai-${Date.now()}`);

        const stepTimings: any = {};
        const dbAiMessage = await SessionManagementService.createAIMessageForDatabase({
            allQuestionResults: updatedQuestionResults,
            finalAnnotatedOutput,
            files: dummyFiles as any,
            actualModel,
            startTime,
            markingSchemesMap,
            detectionResults,
            globalQuestionText: classificationResult?.questions?.[0]?.text || '',
            resolvedAIMessageId: preservedAiMessageId,
            studentScore: {
                totalMarks: totalPossibleScore,
                awardedMarks: overallScore,
                scoreText: overallScoreText
            },
            grade: gradeResult.grade,
            predictedGrade: gradeResult.predictedGrade,
            gradeBoundaryType: gradeResult.boundaryType,
            gradeBoundaries: gradeResult.boundaries,
            markingContext: richMarkingContext,
            usageTracker,
            stepTimings,
            standardizedPages: sortedStandardizedPages,
            customText: resolvedCustomText
        });

        (dbAiMessage as any).suggestedFollowUps = await getSuggestedFollowUps();
        (dbAiMessage as any).requiresMarkingScheme = false;
        (dbAiMessage as any).timestamp = new Date().toISOString();

        (dbAiMessage as any).questionResponses = updatedQuestionResults.map(qr => sanitizeForFirestore({
            questionNumber: String(qr.questionNumber || ''),
            questionText: qr.questionText || '',
            markingScheme: qr.markingScheme || '',
            score: qr.score,
            annotations: Array.isArray(qr.annotations)
                ? [...qr.annotations].sort((a, b) => {
                    const subDiff = getQuestionSortValue(a.subQuestion) - getQuestionSortValue(b.subQuestion);
                    if (subDiff !== 0) return subDiff;
                    const pageDiff = Number(a.pageIndex ?? 0) - Number(b.pageIndex ?? 0);
                    if (pageDiff !== 0) return pageDiff;
                    return Number(a.bbox?.[1] ?? 0) - Number(b.bbox?.[1] ?? 0);
                })
                : qr.annotations,
            studentWork: qr.studentWork,
            pageIndex: qr.pageIndex,
            overallPerformanceSummary: qr.overallPerformanceSummary || qr.feedback,
            ...((qr as any).subQuestionRubrics ? { subQuestionRubrics: (qr as any).subQuestionRubrics } : {})
        })).sort((a, b) => getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber));

        if (assistantIndex >= 0) {
            existingMessages[assistantIndex] = dbAiMessage;
        } else {
            existingMessages.push(dbAiMessage);
        }

        // Attach uploaded custom marking scheme thumbnails/PDFs onto the session's user message
        // so the chat UI displays both the original student paper and the attached mark scheme.
        if (Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0) {
            try {
                let targetUserIdx = -1;
                const searchEnd = assistantIndex >= 0 ? assistantIndex - 1 : existingMessages.length - 1;
                for (let i = searchEnd; i >= 0; i--) {
                    if (existingMessages[i]?.role === 'user') {
                        targetUserIdx = i;
                        break;
                    }
                }
                if (targetUserIdx >= 0) {
                    const { ImageStorageService } = await import('../imageStorageService.js');
                    const userMsg = { ...existingMessages[targetUserIdx] };
                    const existingImages: any[] = Array.isArray(userMsg.imageDataArray)
                        ? [...userMsg.imageDataArray]
                        : [];
                    const existingPdfs: any[] = Array.isArray(userMsg.pdfContexts)
                        ? [...userMsg.pdfContexts]
                        : [];

                    const uploadedEntries = await Promise.all(
                        options.uploadedSchemeFiles.map(async (f, idx) => {
                            const name = f.originalName || `marking-scheme-${idx + 1}.png`;
                            const isPdf = f.mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
                            const rawB64 = f.base64Data.includes(',') ? f.base64Data.split(',')[1] : f.base64Data;
                            const fileSize = Buffer.byteLength(rawB64, 'base64');
                            try {
                                const url = isPdf
                                    ? await ImageStorageService.uploadPdf(
                                        f.base64Data,
                                        options.userId || 'anonymous',
                                        resolvedSessionId,
                                        name
                                    )
                                    : await ImageStorageService.uploadImage(
                                        f.base64Data,
                                        options.userId || 'anonymous',
                                        resolvedSessionId,
                                        'original',
                                        name
                                    );
                                return { isPdf, url, originalFileName: name, fileSize };
                            } catch (uploadErr) {
                                console.warn(`⚠️ [REMARK] Failed to upload scheme thumbnail "${name}":`, uploadErr);
                                return null;
                            }
                        })
                    );

                    const existingImgNames = new Set(existingImages.map((img: any) => String(img?.originalFileName || '').toLowerCase()));
                    const existingPdfNames = new Set(existingPdfs.map((pdf: any) => String(pdf?.originalFileName || '').toLowerCase()));
                    let addedCount = 0;

                    for (const entry of uploadedEntries) {
                        if (!entry || !entry.url) continue;
                        const lowerName = entry.originalFileName.toLowerCase();
                        if (entry.isPdf) {
                            if (!existingPdfNames.has(lowerName)) {
                                existingPdfs.push({
                                    url: entry.url,
                                    originalFileName: entry.originalFileName,
                                    fileSize: entry.fileSize
                                });
                                existingPdfNames.add(lowerName);
                                addedCount++;
                            }
                        } else {
                            if (!existingImgNames.has(lowerName)) {
                                existingImages.push({
                                    url: entry.url,
                                    originalFileName: entry.originalFileName,
                                    fileSize: entry.fileSize,
                                    pageIndex: existingImages.length
                                });
                                existingImgNames.add(lowerName);
                                addedCount++;
                            }
                        }
                    }

                    if (addedCount > 0) {
                        if (existingImages.length > 0) userMsg.imageDataArray = existingImages;
                        if (existingPdfs.length > 0) userMsg.pdfContexts = existingPdfs;
                        if (typeof userMsg.content === 'string' && /^I have uploaded \d+ file\(s\) for marking\.$/i.test(userMsg.content.trim())) {
                            const totalFiles = existingImages.length + existingPdfs.length;
                            userMsg.content = `I have uploaded ${totalFiles} file(s) for marking.`;
                        }
                        existingMessages[targetUserIdx] = userMsg;
                    }
                }
            } catch (schemeThumbErr) {
                console.warn('⚠️ [REMARK] Non-fatal error attaching scheme thumbnails to user message:', schemeThumbErr);
            }
        }

        const { generateSessionTitleFromDetectionResults } = await import('./questionDetectionService.js');
        const finalSessionTitle = detectionResults && detectionResults.length > 0
            ? generateSessionTitleFromDetectionResults(detectionResults, 'Marking')
            : `${options.paperTitle || 'Custom Mark Scheme'}${targetQNum ? ` Q${targetQNum}` : ''}`;

        const updatedSessionFields: any = {
            title: finalSessionTitle,
            sessionTitle: finalSessionTitle,
            messageType: 'Marking',
            usageMode: 'marking',
            isPastPaper: isRemarkPastPaper,
            studentScore: dbAiMessage.studentScore,
            detectedQuestion: dbAiMessage.detectedQuestion,
            messages: existingMessages,
            unifiedMessages: existingMessages,
            updatedAt: new Date().toISOString(),
            lastMessagePreview: {
                content: dbAiMessage.content,
                role: 'assistant',
                timestamp: dbAiMessage.timestamp
            }
        };

        await sessionRef.set(sanitizeForFirestore(updatedSessionFields), { merge: true });

        const unifiedSessionPayload = {
            ...sessionDoc,
            ...updatedSessionFields,
            id: resolvedSessionId,
            sessionId: resolvedSessionId,
            messages: existingMessages
        };

        import('../subjectMarkingResultService.js').then(({ persistMarkingResultToSubject }) => {
            persistMarkingResultToSubject(unifiedSessionPayload, dbAiMessage).catch(() => {});
        }).catch(() => {});

        const finalOutput = {
            success: true,
            submissionId: resolvedSessionId,
            sessionId: resolvedSessionId,
            sessionTitle: finalSessionTitle,
            unifiedSession: unifiedSessionPayload,
            aiMessage: dbAiMessage,
            annotatedOutput: finalAnnotatedOutput,
            outputFormat: 'images',
            results: updatedQuestionResults,
            metadata: {
                totalQuestions: updatedQuestionResults.length,
                totalScore: overallScore,
                maxScore: totalPossibleScore,
                processingTime: (Date.now() - startTime) / 1000
            },
            processingStats: {
                modelUsed: actualModel,
                totalMarks: totalPossibleScore,
                awardedMarks: overallScore,
                questionCount: updatedQuestionResults.length
            }
        };

        progressCallback({ type: 'complete', result: finalOutput });
        return finalOutput;
    }
}
