import crypto from 'crypto';
import type { ModelType } from '../../../types/index.js';
import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import { ImageUtils } from '../../../utils/ImageUtils.js';
import { createProgressData } from '../../../utils/sseUtils.js';
import { extractQuestionsFromClassification, extractOptionalGroupsFromClassification, hasUnofficialPaperIndicators, hasVerifiedUnofficialGeometryFlag } from '../MarkingHelpers.js';
import UsageTracker from '../../../utils/UsageTracker.js';
import { UserFacingError } from '../../../utils/UserFacingError.js';
import type { MarkingSessionContext } from '../../../types/sessionManagement.js';
import { getScopedBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import { resolveExecutionPlan } from '../../../config/aiModels.js';
import type { StandardizedPage, PageOcrResult } from '../../../types/markingRouter.js';
import { OCRService } from '../../ocr/OCRService.js';
import { extractPageClassificationText, resolvePageOcrStrategy } from '../../ocr/ScriptRoutingUtils.js';
import { ClassificationService } from '../ClassificationService.js';
import { ClassificationMapper, type PageMap } from '../ClassificationMapper.js';
import { DigitalPaperStructureService } from '../DigitalPaperStructureService.js';
import { MarkingSchemeOrchestrationService } from '../MarkingSchemeOrchestrationService.js';
import { PaperSplitterService } from '../PaperSplitterService.js';
import { QuestionModeHandlerService } from '../QuestionModeHandlerService.js';
import { ModeSplitService } from '../ModeSplitService.js';
import { parseMarkingScope, extractPastedQuestionPromptFromCustomText, applyScopeAndBlankPageHandling } from '../MarkingScopeUtils.js';
import { hasExplicitWrittenQuestionNumber, matchUnnumberedSeparateAnswerToReferencePdf, type ReferenceQuestionCandidate } from '../SeparateAnswerMatcher.js';
import { extractPrintedTotalMarksFromQuestionText } from './PipelineQuotaHelpers.js';
import { SessionManagementService } from '../../sessionManagementService.js';
import { ChatContextBuilder } from '../ChatContextBuilder.js';
import { createAIMessage } from '../../../utils/messageUtils.js';
import { resolveSubjectProfile, computeSubjectGate, type SubjectProfile, type SubjectGate } from '../../../config/subjectProfiles.js';
import { isValidExamPaperHint, computeGeoSubjectVote, extractPaperCodeFromHint, resolveCoverPriorityPaperTotal } from './IntakePreFlightStage.js';
import {
    inferExamBoardFromCode,
    inferSubjectFromCode,
    inferQualificationFromCode,
    normalizeExamBoardName,
    extractQualTierAndPaperNumberFromGeometry,
    type CoverExamMetadata
} from '../../../domain/curriculum/index.js';
import { extractLeadingBaseQNum, getInstanceMinWeight, isUnnumberedQuestionLabel, assignFallbackQuestionNumbers, reconcileOrphanSubQuestionSplits, isContinuationHeaderOnly } from './ClassificationMappingStage.js';
import { resolveArtifactForFile } from './DocumentIngestor.js';
import { detectMarkSchemePageFromText } from '../../../domain/marking/MarkSchemePageDetector.js';
import { backfillSchemeExamDetailsFromCover, parseUploadedMarkScheme, formatUploadedSchemeFileNames } from './SchemeResolver.js';
import { dispatchAutoCatalogJob } from '../catalog/AutoCatalogEngine.js';
import { verifySchemeAlignment } from '../SchemeAlignmentVerifier.js';
import { hasSeriesConflict } from '../questionDetectionService.js';
import { MULTI_IMAGE_STEPS, isDigitalPdfForAutoCatalog, type PipelineExecutionContext, type StageRunnerOutcome } from './PipelineTypes.js';

/**
 * Extracts a flat sub-question part label from a classification instance that was emitted without a
 * structured `subQuestions` array (e.g. `{ questionNumber: '6', part: 'e' }` or `{ questionNumber: '6d' }`).
 * Returns `null` for structured parent questions and standalone base/scoped questions (e.g. `7`, `10`, `P2-2`).
 */
export function extractFlatSubQuestionPart(question: any, baseQuestionNumber: string): string | null {
    if (!question) return null;
    if (Array.isArray(question.subQuestions) && question.subQuestions.length > 0) return null;

    if (typeof question.part === 'string' && question.part.trim().length > 0) {
        const cleanedPart = question.part.trim().replace(/[()\s]/g, '').toLowerCase();
        if (cleanedPart.length > 0) return cleanedPart;
    }

    const rawQNum = String(question.questionNumber || '').trim();
    const base = String(baseQuestionNumber || '').trim();
    if (!rawQNum || !base || rawQNum.toLowerCase() === base.toLowerCase()) return null;

    const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = rawQNum.match(new RegExp(`^${escapedBase}\\s*(?:\\(([a-z]|[ivx]+)\\)|([a-z]|[ivx]+))$`, 'i'));
    if (!match) return null;
    return String(match[1] || match[2] || '').toLowerCase() || null;
}

const EJECTED_STIMULUS_HEADING_REGEX =
    /\b(?:figure|table|graph|diagram|map)\s+\d+(?:\.\d+)?\b|\b(?:extract|source)\s+(?:[a-z]\b|\d{1,2}\b)\b/i;
const EJECTED_STIMULUS_DIRECTIVE_OR_LABEL_REGEX =
    /\b(?:figure|table|graph|diagram|map)\s+\d+(?:\.\d+)?\s*:|\b(?:extract|source)\s+(?:[a-z]\b|\d{1,2}\b)\b|\bread\s+(?:figures?|extracts?|sources?)\b/i;
const EJECTED_PART_PROMPT_START_REGEX =
    /^\s*(?:PMT\s+)?(?:\d+\s*\(?(?:[a-z]|[ivx]+)\)?|\((?:[a-z]|[ivx]+)\))\s+(?:refer\s+to|with\s+reference\s+to)\b/i;

/**
 * Determines whether a born-digital Reference QP page contains genuine stimulus/extract/figure material
 * worth carrying over after SEPARATE-ANSWER DEMUX. Rejects dotted answer-space prompt pages such as RefPage_18.
 */
export function isEligibleEjectedStimulusText(
    rawText: string,
    opts?: { isInsert?: boolean; category?: string }
): boolean {
    if (!rawText || typeof rawText !== 'string') return false;
    const trimmed = rawText.trim();
    if (!trimmed || !EJECTED_STIMULUS_HEADING_REGEX.test(trimmed)) return false;

    const isInsert = Boolean(opts?.isInsert);
    if (!isInsert) {
        const dotCount = (trimmed.match(/\./g) || []).length;
        if (trimmed.length >= 200 && dotCount / trimmed.length > 0.30) {
            return false;
        }
        const stripped = trimmed
            .replace(/(?:\.\s*){2,}/g, ' ')
            .replace(/_{2,}/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (trimmed.length >= 400 && stripped.length < 350) {
            return false;
        }
    }

    const isQuestionPromptPage =
        opts?.category === 'questionOnly' &&
        !EJECTED_STIMULUS_DIRECTIVE_OR_LABEL_REGEX.test(trimmed);
    const startsWithPartPrompt = EJECTED_PART_PROMPT_START_REGEX.test(trimmed);
    if (isQuestionPromptPage || (startsWithPartPrompt && !isInsert)) return false;

    return true;
}

/**
 * Vision-backed cross-check before trusting text-only `FAST-DIGITAL-MAPPER`.
 * Returns `false` when more than 25% of pages that Vision Pre-Flight flagged as containing
 * printed questions lack embedded PDF text (< 30 non-whitespace chars), indicating a hybrid
 * scanned-paper-with-typed-answers PDF that must route through the Vision Mapper.
 */
export function hasSufficientDigitalTextForPrintedPages(
    digitalMapperTexts: Array<{ pageIndex: number; text: string }>,
    geometryResults: Array<{ has_printed_questions?: boolean } | null | undefined>
): { sufficient: boolean; printedQuestionPages: number; emptyPrintedPages: number } {
    let printedQuestionPages = 0;
    let emptyPrintedPages = 0;
    for (let i = 0; i < geometryResults.length; i++) {
        if (geometryResults[i]?.has_printed_questions !== true) continue;
        printedQuestionPages++;
        const compactLen = String(digitalMapperTexts[i]?.text || '').replace(/\s+/g, '').length;
        if (compactLen < 30) {
            emptyPrintedPages++;
        }
    }
    const sufficient =
        printedQuestionPages < 2 ||
        (emptyPrintedPages < 2 && emptyPrintedPages / printedQuestionPages <= 0.10);
    return { sufficient, printedQuestionPages, emptyPrintedPages };
}

function collectExplicitUserStudentIndices(
    standardizedPages: Array<any>,
    fileRoles?: Record<string, string>
): Set<number> {
    const indices = new Set<number>();
    if (!fileRoles || Object.keys(fileRoles).length === 0) return indices;
    for (let i = 0; i < standardizedPages.length; i++) {
        const p: any = standardizedPages[i];
        const srcIdx = p?._sourceIndex ?? p?._fileIndex;
        const lowerName = String(p?.originalFileName || '').toLowerCase().trim();
        const role =
            (typeof srcIdx === 'number' && fileRoles[String(srcIdx)]) ||
            (lowerName && fileRoles[lowerName]) ||
            undefined;
        if (role === 'student_work' || role === 'question_paper') {
            indices.add(i);
        }
    }
    return indices;
}

/**
 * Identifies leaked mark-scheme pages caught by downstream Helium (`Mapper` or `Classification`)
 * across any language/subject — while protecting explicit user `fileRoles`, handwritten 2-page spreads,
 * and refusing to eject every page in a submission.
 */
export function extractHeliumRectifiedMarkSchemePages(
    allClassificationResults: Array<{ pageIndex: number; mapperCategory?: string; result?: { category?: string } }>,
    geometryResults: Array<{ is_marking_scheme?: boolean; has_handwriting?: boolean; is_two_page_spread?: boolean } | undefined>,
    explicitUserStudentIndices: Set<number> = new Set()
): number[] {
    const totalPages = Math.max(allClassificationResults?.length || 0, geometryResults?.length || 0);
    if (totalPages <= 1) return [];

    const rectified: number[] = [];
    const seen = new Set<number>();
    for (const entry of allClassificationResults || []) {
        const idx = entry?.pageIndex;
        if (typeof idx !== 'number' || idx < 0 || seen.has(idx)) continue;
        const isMs = entry?.result?.category === 'markScheme' || entry?.mapperCategory === 'markScheme';
        if (!isMs) continue;
        if (explicitUserStudentIndices.has(idx)) continue;
        const geo = geometryResults?.[idx];
        if (geo?.is_marking_scheme) continue;
        // Zero-false-positive guard: never eject a 2-page photographed handwritten exam spread
        if (geo?.is_two_page_spread === true && geo?.has_handwriting === true) continue;
        seen.add(idx);
        rectified.push(idx);
    }

    // Never eject every page in the upload (must leave at least 1 student/question page)
    if (rectified.length >= totalPages) return [];
    return rectified.sort((a, b) => a - b);
}

/**
 * Atomically ejects rectified mark-scheme pages into `interceptedSchemeImages` / `interceptedSchemeMeta`
 * and re-indexes all parallel pipeline arrays (`standardizedPages`, `lightweightPages`, `geometryResults`,
 * `allClassificationResults` including nested question/line indices, `allPagesOcrData`, `pageDimensionsMap`)
 * to consecutive 0-based indices so downstream stages remain strictly 1:1 aligned.
 */
export function ejectRectifiedMarkSchemePagesFromPipelineArrays(params: {
    ejectedPageIndices: number[];
    standardizedPages: StandardizedPage[];
    lightweightPages: StandardizedPage[];
    geometryResults: any[];
    allClassificationResults: any[];
    allPagesOcrData?: PageOcrResult[];
    pageDimensionsMap?: Map<number, any>;
    interceptedSchemeImages: string[];
    interceptedSchemeMeta: any[];
}): {
    standardizedPages: StandardizedPage[];
    lightweightPages: StandardizedPage[];
    geometryResults: any[];
    allClassificationResults: any[];
    allPagesOcrData?: PageOcrResult[];
    pageDimensionsMap?: Map<number, any>;
    oldToNewIndex: Map<number, number>;
    rescuedImages: string[];
} {
    const ejectedSet = new Set(params.ejectedPageIndices);
    const rescuedImages: string[] = [];

    for (const idx of params.ejectedPageIndices) {
        const p: any = params.standardizedPages[idx];
        const geo = params.geometryResults[idx];
        if (geo) {
            geo.is_marking_scheme = true;
            geo.document_role = 'mark_scheme';
            geo.is_supported_doc = true;
        }
        if (p?.imageData) {
            params.interceptedSchemeImages.push(p.imageData);
            rescuedImages.push(p.imageData);
            params.interceptedSchemeMeta.push({
                imageData: p.imageData,
                sourceIndex: p._sourceIndex ?? p._fileIndex,
                rawPageIndex: p._rawPageIndex ?? p.pageIndex,
                originalFileName: p.originalFileName,
                paperCodeHint: geo?.paper_code_hint || undefined,
                evidenceText: geo?.evidence_text_snippet || undefined,
                detectedSubject: geo?.detected_subject === 'UNSUPPORTED_SUBJECT'
                    ? (geo?.unsupported_subject_name || undefined)
                    : geo?.detected_subject
            });
        }
    }

    const oldToNewIndex = new Map<number, number>();
    const newStandardizedPages: StandardizedPage[] = [];
    const newLightweightPages: StandardizedPage[] = [];
    const newGeometryResults: any[] = [];

    for (let oldIdx = 0; oldIdx < params.standardizedPages.length; oldIdx++) {
        if (ejectedSet.has(oldIdx)) continue;
        const newIdx = newStandardizedPages.length;
        oldToNewIndex.set(oldIdx, newIdx);
        newStandardizedPages.push({
            ...params.standardizedPages[oldIdx],
            pageIndex: newIdx
        });
        if (params.lightweightPages[oldIdx]) {
            newLightweightPages.push({
                ...params.lightweightPages[oldIdx],
                pageIndex: newIdx
            });
        }
        if (params.geometryResults[oldIdx] !== undefined) {
            newGeometryResults.push(params.geometryResults[oldIdx]);
        }
    }

    const remapNodeIndices = (node: any, fallbackNewIdx: number) => {
        if (!node || typeof node !== 'object') return;
        const mappedNodeIdx = typeof node.pageIndex === 'number'
            ? (oldToNewIndex.get(node.pageIndex) ?? fallbackNewIdx)
            : fallbackNewIdx;
        node.pageIndex = mappedNodeIdx;
        if (typeof node.sourceImageIndex === 'number') {
            node.sourceImageIndex = oldToNewIndex.get(node.sourceImageIndex) ?? mappedNodeIdx;
        }
        if (Array.isArray(node.sourceImageIndices)) {
            node.sourceImageIndices = node.sourceImageIndices
                .map((si: number) => oldToNewIndex.get(si))
                .filter((si: number | undefined): si is number => si !== undefined);
            if (node.sourceImageIndices.length === 0) {
                node.sourceImageIndices = [mappedNodeIdx];
            }
        }
        if (Array.isArray(node.studentWorkLines)) {
            for (const line of node.studentWorkLines) {
                if (!line || typeof line !== 'object') continue;
                const lineNewIdx = typeof line.pageIndex === 'number'
                    ? (oldToNewIndex.get(line.pageIndex) ?? mappedNodeIdx)
                    : mappedNodeIdx;
                line.pageIndex = lineNewIdx;
                if (line.position && typeof line.position === 'object') {
                    line.position.pageIndex = typeof line.position.pageIndex === 'number'
                        ? (oldToNewIndex.get(line.position.pageIndex) ?? lineNewIdx)
                        : lineNewIdx;
                }
            }
        }
        if (Array.isArray(node.studentDrawingPages)) {
            node.studentDrawingPages = node.studentDrawingPages
                .map((d: any) => {
                    if (!d || typeof d !== 'object') return null;
                    const dNewIdx = typeof d.pageIndex === 'number'
                        ? oldToNewIndex.get(d.pageIndex)
                        : mappedNodeIdx;
                    if (dNewIdx === undefined) return null;
                    return {
                        ...d,
                        pageIndex: dNewIdx,
                        ...(d.position && typeof d.position === 'object' && typeof d.position.pageIndex === 'number'
                            ? { position: { ...d.position, pageIndex: oldToNewIndex.get(d.position.pageIndex) ?? dNewIdx } }
                            : {})
                    };
                })
                .filter(Boolean)
                .sort((a: any, b: any) => a.pageIndex - b.pageIndex);
        }
        if (Array.isArray(node.subQuestions)) {
            for (const sq of node.subQuestions) {
                remapNodeIndices(sq, mappedNodeIdx);
            }
        }
    };

    const newAllClassificationResults = (params.allClassificationResults || [])
        .filter((entry: any) => !ejectedSet.has(entry?.pageIndex))
        .map((entry: any) => {
            const newIdx = oldToNewIndex.get(entry.pageIndex) ?? entry.pageIndex;
            const clonedQuestions = Array.isArray(entry?.result?.questions)
                ? entry.result.questions.map((q: any) => {
                      const clonedQ = { ...q };
                      remapNodeIndices(clonedQ, newIdx);
                      return clonedQ;
                  })
                : [];
            return {
                ...entry,
                pageIndex: newIdx,
                result: {
                    ...entry.result,
                    questions: clonedQuestions
                }
            };
        });

    let newAllPagesOcrData: PageOcrResult[] | undefined = undefined;
    if (Array.isArray(params.allPagesOcrData)) {
        newAllPagesOcrData = params.allPagesOcrData
            .filter(entry => !ejectedSet.has(entry?.pageIndex))
            .map(entry => ({
                ...entry,
                pageIndex: oldToNewIndex.get(entry.pageIndex) ?? entry.pageIndex
            }));
    }

    let newPageDimensionsMap: Map<number, any> | undefined = undefined;
    if (params.pageDimensionsMap instanceof Map) {
        newPageDimensionsMap = new Map<number, any>();
        params.pageDimensionsMap.forEach((val, oldKey) => {
            const newKey = oldToNewIndex.get(oldKey);
            if (newKey !== undefined) {
                newPageDimensionsMap!.set(newKey, val);
            }
        });
    }

    return {
        standardizedPages: newStandardizedPages,
        lightweightPages: newLightweightPages,
        geometryResults: newGeometryResults,
        allClassificationResults: newAllClassificationResults,
        allPagesOcrData: newAllPagesOcrData,
        pageDimensionsMap: newPageDimensionsMap,
        oldToNewIndex,
        rescuedImages
    };
}

/**
 * Post-OCR safety net (Hook 1B): identifies any remaining student page whose Stage-3 OCR text
 * strongly matches a printed/screenshot Mark Scheme (e.g. when Vision Orientation was deferred
 * before Stage 2 or Pre-Flight missed a dense screenshot).
 */
export function findLeakedMarkSchemePagesInOcr(
    allPagesOcrData: Array<{ pageIndex: number; ocrData?: { text?: string; mathBlocks?: any[] } }>,
    geometryResults: Array<{ is_marking_scheme?: boolean; has_handwriting?: boolean; is_two_page_spread?: boolean; is_cover_page?: boolean } | undefined>,
    explicitUserStudentIndices: Set<number> = new Set()
): Array<{ pageIndex: number; matchedSignals: string[]; score: number }> {
    const leaked: Array<{ pageIndex: number; matchedSignals: string[]; score: number }> = [];
    for (const pageOcr of allPagesOcrData || []) {
        const idx = pageOcr?.pageIndex;
        if (typeof idx !== 'number' || idx < 0) continue;
        if (explicitUserStudentIndices.has(idx)) continue;
        const geo = geometryResults?.[idx];
        if (geo?.is_marking_scheme) continue;

        let text = String(pageOcr?.ocrData?.text || '').trim();
        if (!text && Array.isArray(pageOcr?.ocrData?.mathBlocks)) {
            text = pageOcr.ocrData.mathBlocks
                .map((b: any) => String(b?.googleVisionText || b?.mathpixLatex || b?.text || '').trim())
                .filter(Boolean)
                .join(' ');
        }
        if (!text) continue;

        const det = detectMarkSchemePageFromText(text, {
            hasHandwriting: geo?.has_handwriting,
            isTwoPageSpread: geo?.is_two_page_spread,
            isCoverPage: geo?.is_cover_page
        });
        if (det.confidence === 'high') {
            leaked.push({ pageIndex: idx, matchedSignals: det.matchedSignals, score: det.score });
        }
    }
    return leaked;
}

/**
 * Atomically compacts all parallel pipeline arrays when ejecting a Reference Question Paper PDF
 * during SEPARATE-ANSWER DEMUX, returning the compacted arrays alongside the ejected geometry entries
 * so cover priority totals and paper codes remain available downstream.
 */
export function compactPipelineArraysAfterReferenceEjection<
    TStd extends { pageIndex: number },
    TLw extends { pageIndex: number },
    TGeo,
    TCls extends { pageIndex: number; result?: any }
>(params: {
    ejectedRefPageIndices: Set<number>;
    standardizedPages: TStd[];
    lightweightPages: TLw[];
    geometryResults: TGeo[];
    allClassificationResults: TCls[];
    pageDimensionsMap?: Map<number, any>;
}): {
    standardizedPages: TStd[];
    lightweightPages: TLw[];
    geometryResults: TGeo[];
    allClassificationResults: TCls[];
    pageDimensionsMap: Map<number, any>;
    ejectedGeometryResults: TGeo[];
    oldToCompactedIdx: Map<number, number>;
} {
    const {
        ejectedRefPageIndices,
        standardizedPages,
        lightweightPages,
        geometryResults,
        allClassificationResults,
        pageDimensionsMap,
    } = params;

    const keptStandardized: TStd[] = [];
    const keptLightweight: TLw[] = [];
    const keptGeometry: TGeo[] = [];
    const ejectedGeometryResults: TGeo[] = [];
    const keptClassifications: TCls[] = [];
    const oldToCompactedIdx = new Map<number, number>();
    const newDimensionsMap = new Map<number, any>();

    for (let i = 0; i < standardizedPages.length; i++) {
        const page = standardizedPages[i];
        const oldIdx = page.pageIndex;
        const geo = geometryResults[oldIdx] ?? geometryResults[i];
        if (ejectedRefPageIndices.has(oldIdx)) {
            if (geo !== undefined) ejectedGeometryResults.push(geo);
            continue;
        }
        const newIdx = keptStandardized.length;
        oldToCompactedIdx.set(oldIdx, newIdx);
        keptStandardized.push({ ...page, pageIndex: newIdx });
        const lw = lightweightPages.find(p => p?.pageIndex === oldIdx) ?? lightweightPages[i];
        if (lw) keptLightweight.push({ ...lw, pageIndex: newIdx });
        if (geo !== undefined) keptGeometry.push(geo);
        if (pageDimensionsMap instanceof Map && pageDimensionsMap.has(oldIdx)) {
            newDimensionsMap.set(newIdx, pageDimensionsMap.get(oldIdx));
        }
    }

    const remapNodePageIdx = (node: any, newIdx: number) => {
        if (!node || typeof node !== 'object') return;
        node.pageIndex = newIdx;
        node.sourceImageIndex = newIdx;
        node.sourceImageIndices = [newIdx];
        if (Array.isArray(node.studentWorkLines)) {
            node.studentWorkLines.forEach((l: any) => {
                if (l && typeof l === 'object') {
                    l.pageIndex = newIdx;
                    if (l.position) l.position.pageIndex = newIdx;
                }
            });
        }
        if (Array.isArray(node.studentDrawingPages)) {
            node.studentDrawingPages = node.studentDrawingPages
                .map((d: any) => {
                    if (!d || typeof d !== 'object') return null;
                    return {
                        ...d,
                        pageIndex: newIdx,
                        ...(d.position && typeof d.position === 'object' && typeof d.position.pageIndex === 'number'
                            ? { position: { ...d.position, pageIndex: newIdx } }
                            : {})
                    };
                })
                .filter(Boolean);
        }
        if (Array.isArray(node.subQuestions)) {
            node.subQuestions.forEach((sq: any) => remapNodePageIdx(sq, newIdx));
        }
    };

    for (const cls of allClassificationResults) {
        const newIdx = oldToCompactedIdx.get(cls.pageIndex);
        if (newIdx !== undefined) {
            if (Array.isArray(cls.result?.questions)) {
                cls.result.questions.forEach((q: any) => remapNodePageIdx(q, newIdx));
            }
            keptClassifications.push({
                ...cls,
                pageIndex: newIdx,
            });
        }
    }

    return {
        standardizedPages: keptStandardized,
        lightweightPages: keptLightweight,
        geometryResults: keptGeometry,
        allClassificationResults: keptClassifications,
        pageDimensionsMap: newDimensionsMap,
        ejectedGeometryResults,
        oldToCompactedIdx,
    };
}

/**
 * Post-classification safety net: downgrades any `questionAnswer` page that has printed question text
 * (>= 10 chars) and ZERO student work lines and ZERO student drawings back to `questionOnly`, so a
 * single noisy Pre-Flight/Mapper flag on a blank Reference QP PDF cannot defeat SEPARATE-ANSWER DEMUX.
 */
export function downgradeZeroStudentWorkPagesToQuestionOnly(
    allClassificationResults: Array<{ pageIndex: number; result?: any }>
): number[] {
    const nodeHasStudentWork = (node: any): boolean => {
        if (!node || typeof node !== 'object') return false;
        if (node.hasStudentDrawing === true) return true;
        if (Array.isArray(node.studentDrawingPages) && node.studentDrawingPages.length > 0) return true;
        if (Array.isArray(node.studentWorkLines)) {
            const hasLine = node.studentWorkLines.some((l: any) => {
                const txt = typeof l === 'string' ? l : (l?.text || '');
                return String(txt || '').trim().length > 0;
            });
            if (hasLine) return true;
        }
        if (typeof node.studentWork === 'string') {
            const sw = node.studentWork.trim();
            if (sw.length > 0 && sw.toLowerCase() !== 'null') return true;
        }
        if (Array.isArray(node.subQuestions) && node.subQuestions.some(nodeHasStudentWork)) {
            return true;
        }
        return false;
    };

    const nodeHasPrintedText = (node: any): boolean => {
        if (!node || typeof node !== 'object') return false;
        const txt = String(node.text || node.questionText || '').trim();
        if (txt.length >= 10 && txt.toLowerCase() !== 'null') return true;
        if (Array.isArray(node.subQuestions) && node.subQuestions.some(nodeHasPrintedText)) {
            return true;
        }
        return false;
    };

    const downgraded: number[] = [];
    for (const item of allClassificationResults || []) {
        if (item?.result?.category !== 'questionAnswer') continue;
        if (item.result.classificationFailed === true) continue;
        const qs = Array.isArray(item.result.questions) ? item.result.questions : [];
        if (qs.length === 0) continue;
        if (!qs.some(nodeHasStudentWork) && qs.some(nodeHasPrintedText)) {
            item.result.category = 'questionOnly';
            downgraded.push(item.pageIndex);
            console.log(
                `🧹 [ZERO-WORK-DOWNGRADE] Page ${item.pageIndex} classified as questionAnswer had 0 student work lines and 0 drawings — downgrading to 'questionOnly'.`
            );
        }
    }
    return downgraded;
}

export async function runClassificationAndOcrStage(ctx: PipelineExecutionContext): Promise<StageRunnerOutcome> {
    let {
        req, files, submissionId, options, progressCallback, usageTracker, startTime, stepTimings, totalLLMTokens, actualModel, questionOnlyResult, logStep,
        userId, isAuthenticated, model, subject, level, examBoard, paper, year,
        inputMarkingScheme, userConfirmedPaper, preInspectRejected, preInspectReuse, preInspectDbCandidate,
        inputMarkingSchemeCameFromDb, debugClassification,
        isPdf, isMultiplePdfs, isMixedUpload, MAX_RAW_COMBINED_PAGES, getPageLimitErrorMessage, preFlightBucket,
        standardizedPages, lightweightPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta,
        isUserSelectedPageChunk, pagesEjected, preUploadedOriginalFilesPromise, allPagesOcrData,
        pdfContext, pageDimensionsMap, earlyPrunedPdfMarkingScope, resolvedLlmMarkingScope, sseThumbnailCache,
        isExplicitMarkSchemePdfFile, deferredSchemePdfFiles, deferredExaminerReportPdfFiles,
        hasUploadedMarkingScheme, bypassDuplicateQuestionGuard
    } = ctx;
    // --- Stage 2: Parallel OCR/Classify (Common for Multi-Page PDF & Multi-Image) ---

    // --- 🧭 EARLY SUBJECT ROUTING (BEFORE CLASSIFICATION & STAGE 3 OCR) ---
    const geoSubjectVote = computeGeoSubjectVote(geometryResults);
    const geoUnsupportedSubjName = geometryResults
        .filter(g => !g?.is_marking_scheme)
        .map(g => g?.unsupported_subject_name)
        .find(Boolean);
    const customSchemeSubject = (inputMarkingScheme as any)?.examDetails?.subject || geoUnsupportedSubjName;
    const bucketGeoHints = [...new Set(
        geometryResults
            .filter(g => g?.is_cover_page && g?.paper_code_hint)
            .map(g => String(g?.paper_code_hint).trim())
            .filter(Boolean)
    )];
    const geoPaperCodeHint = preFlightBucket?.paperCodeHint
        || (bucketGeoHints.length > 0 ? bucketGeoHints.join(' ') : [...new Set(
            geometryResults
                .map(g => g?.paper_code_hint)
                .filter((h): h is string => Boolean(h) && !/^P\d{5}A\d*$/i.test(String(h).trim()))
                .map(h => String(h).trim())
        )].join(' '));
    const bucketFileNames = standardizedPages
        .map(p => p?.originalFileName || '')
        .filter(Boolean);
    const uploadedFileNames = bucketFileNames.length > 0
        ? bucketFileNames
        : (Array.isArray(files) ? files.map(f => f?.originalname || '') : []);

    let subjectProfile: SubjectProfile = resolveSubjectProfile({
        detectedSubject: geoSubjectVote,
        subject: customSchemeSubject,
        paperCode: geoPaperCodeHint || (inputMarkingScheme as any)?.examDetails?.paperCode,
        customText: options.customText,
        fileNames: uploadedFileNames
    });

    progressCallback(createProgressData(3, `Running Classification on ${lightweightPages.length} pages...`, MULTI_IMAGE_STEPS));

    // --- Perform Classification on ALL Images (Question & Student Work) ---
    const logClassificationComplete = logStep('Classification', actualModel);

    // Parse explicit user marking scope from Student Input early so Stage-2 Classification
    // can skip out-of-scope pages/questions ($0 Stage-2 LLM cost) before meta-page filtering.
    const markingScope = earlyPrunedPdfMarkingScope || resolvedLlmMarkingScope || parseMarkingScope(options.customText);
    if (markingScope) {
        console.log(`🎯 [MARKING-SCOPE] Parsed explicit user scope: ${markingScope.label}`);
    }

    const allowDuplicateQuestionScoping = !Boolean(
        (options as any)?.disableDuplicateQuestionScoping ||
        req.body?.disableDuplicateQuestionScoping === true ||
        req.body?.disableDuplicateQuestionScoping === 'true'
    );

    const isEnglishProseMode =
        subjectProfile.key === 'ENGLISH_LANGUAGE' ||
        subjectProfile.key === 'ENGLISH_LITERATURE';
    const hasUploadedMarkSchemeForCls = Boolean(
        (Array.isArray(interceptedSchemeImages) && interceptedSchemeImages.length > 0) ||
        (Array.isArray(deferredSchemePdfFiles) && deferredSchemePdfFiles.length > 0) ||
        inputMarkingScheme
    );

    // ⚡ Fast text-only Mapper for born-digital PDFs (0 Vision tokens; ~$0.001 instead of ~$0.019 on 32p).
    // Automatically falls back to Vision Mapper if ineligible, mismatched, or errored.
    let preComputedDigitalPageMaps: PageMap[] | null = null;
    if (
        ctx.intakePdfArtifacts &&
        ctx.intakePdfArtifacts.size > 0 &&
        lightweightPages.length >= 2 &&
        geometryResults.length === lightweightPages.length &&
        standardizedPages.length === lightweightPages.length &&
        geometryResults.some(g => g?.has_printed_questions === true)
    ) {
        const seenPdfPages = new Set<string>();
        const digitalMapperTexts: Array<{ pageIndex: number; text: string }> = [];
        let allPagesDigitalAndUnique = true;
        for (let i = 0; i < standardizedPages.length; i++) {
            const stdP = standardizedPages[i] as any;
            const fileIdx = Number(stdP?._sourceIndex ?? stdP?._fileIndex ?? 0);
            const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts.get(fileIdx);
            const localPdfIdx = Number(stdP?._localPdfPageIndex ?? stdP?.originalPageIndex ?? stdP?.pageIndex);
            const pairKey = `${fileIdx}:${localPdfIdx}`;
            if (
                !art?.isDigitalTextRich ||
                !Number.isInteger(localPdfIdx) ||
                localPdfIdx < 0 ||
                localPdfIdx >= art.pageTexts.length ||
                seenPdfPages.has(pairKey)
            ) {
                allPagesDigitalAndUnique = false;
                break;
            }
            seenPdfPages.add(pairKey);
            digitalMapperTexts.push({
                pageIndex: lightweightPages[i].pageIndex,
                text: art.pageTexts[localPdfIdx] || '',
            });
        }
        if (allPagesDigitalAndUnique && digitalMapperTexts.length === lightweightPages.length) {
            const textCoverageCheck = hasSufficientDigitalTextForPrintedPages(
                digitalMapperTexts,
                geometryResults
            );
            if (!textCoverageCheck.sufficient) {
                console.warn(
                    `⚠️ [FAST-DIGITAL-MAPPER] Aborting text-only mapper: ${textCoverageCheck.emptyPrintedPages}/${textCoverageCheck.printedQuestionPages} printed-question page(s) lack embedded PDF text — falling back to Vision Mapper.`
                );
                allPagesDigitalAndUnique = false;
            }
        }
        if (allPagesDigitalAndUnique && digitalMapperTexts.length === lightweightPages.length) {
            const coverGeo = geometryResults.find((g) => g?.is_cover_page);
            const coverTotalRaw = Number(coverGeo?.paper_total_marks_hint);
            const coverTotalMarks = Number.isFinite(coverTotalRaw) && coverTotalRaw > 0 ? coverTotalRaw : null;
            const coverBoard = coverGeo?.exam_board || geometryResults.find((g) => g?.exam_board)?.exam_board;
            const coverSeries = coverGeo?.exam_series || geometryResults.find((g) => g?.exam_series)?.exam_series;

            const structure = await DigitalPaperStructureService.resolveDigitalPaperStructure({
                pageTexts: digitalMapperTexts,
                geometryResults,
                board: coverBoard,
                paperCode: geoPaperCodeHint,
                examSeries: coverSeries,
                coverTotalMarks,
                tracker: usageTracker,
            });
            ctx.digitalPaperStructure = structure;

            if (structure?.pageQuestionLists && structure.pageQuestionLists.length === lightweightPages.length) {
                preComputedDigitalPageMaps = ClassificationMapper.buildDigitalPageMapsFromTextResult({
                    pagesQuestionLists: structure.pageQuestionLists,
                    pageIndices: digitalMapperTexts.map((p) => p.pageIndex),
                    geometryResults,
                    pageTexts: digitalMapperTexts,
                });
                console.log(
                    `⚡ [DIGITAL-STRUCTURE] Reused unified paper structure (${structure.source}, ${structure.extractedTotalMarks}/${structure.expectedTotalMarks ?? '?'}m) for page mapping — skipped duplicate Mapper LLM call!`
                );
            } else {
                preComputedDigitalPageMaps = await ClassificationMapper.mapDigitalPdfPages({
                    pageTexts: digitalMapperTexts,
                    geometryResults,
                    tracker: usageTracker,
                    markingScopeLabel: markingScope?.type === 'questions' ? markingScope.label : undefined,
                });
            }
        }
    }

    // Classify ALL images at once for better cross-page context (solves continuation page question number detection)
    // 🛑 CRITICAL: We pass the lightweightPages (Tier 2) which was already generated before Semantic Geometry
    // This prevents Gemini from doing massive inference on 2000px Mathpix images.
    const isDigitalQpForCls = standardizedPages.length > 0 && standardizedPages.some((p: any) => {
        const fileIdx = Number(p?._sourceIndex ?? p?._fileIndex ?? 0);
        const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts?.get(fileIdx);
        return isDigitalPdfForAutoCatalog(art);
    });
    const isBornDigitalByPageIndex = new Map<number, boolean>();
    const pageTextByPageIndex = new Map<number, string>();
    for (let i = 0; i < standardizedPages.length; i++) {
        const p: any = standardizedPages[i];
        const fileIdx = Number(p?._sourceIndex ?? p?._fileIndex ?? 0);
        const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts?.get(fileIdx);
        isBornDigitalByPageIndex.set(i, Boolean(art?.isDigitalTextRich || art?.hasDigitalTextLayer));
        if (art?.isDigitalTextRich && Array.isArray(art.pageTexts)) {
            const localPdfIdx = Number(p?._localPdfPageIndex ?? p?.originalPageIndex ?? p?.pageIndex ?? i);
            const txt = art.pageTexts[localPdfIdx];
            if (typeof txt === 'string' && txt.length > 0) {
                pageTextByPageIndex.set(i, txt);
            }
        }
    }
    const onReversePageSegment = (startPos: number, endPos: number) => {
        if (startPos < 0 || endPos <= startPos || endPos >= standardizedPages.length) return;
        const reverseSubRange = <T,>(arr: T[]) => {
            if (!Array.isArray(arr) || endPos >= arr.length) return;
            const rev = arr.slice(startPos, endPos + 1).reverse();
            for (let k = 0; k < rev.length; k++) {
                arr[startPos + k] = rev[k];
            }
        };
        reverseSubRange(standardizedPages);
        reverseSubRange(lightweightPages);
        reverseSubRange(geometryResults);
        for (let idx = startPos; idx <= endPos; idx++) {
            if (standardizedPages[idx]) standardizedPages[idx] = { ...standardizedPages[idx], pageIndex: idx };
            if (lightweightPages[idx]) lightweightPages[idx] = { ...lightweightPages[idx], pageIndex: idx };
        }
        if (pageDimensionsMap instanceof Map) {
            const snapshot = new Map<number, any>();
            for (let idx = startPos; idx <= endPos; idx++) {
                if (pageDimensionsMap.has(idx)) snapshot.set(idx, pageDimensionsMap.get(idx));
            }
            for (let idx = startPos; idx <= endPos; idx++) {
                pageDimensionsMap.delete(idx);
            }
            snapshot.forEach((val, oldIdx) => {
                const newIdx = startPos + (endPos - oldIdx);
                pageDimensionsMap!.set(newIdx, val);
            });
        }
    };
    let allClassificationResults = await ClassificationService.classifyMultipleImages(
        lightweightPages,
        actualModel as ModelType,  // Cast to ModelType
        debugClassification,  // debug (controlled by ENV)
        usageTracker,  // Pass tracker for auto-recording
        preComputedDigitalPageMaps ? (preComputedDigitalPageMaps as any) : isEnglishProseMode,
        preComputedDigitalPageMaps ? isEnglishProseMode : undefined,
        markingScope,
        allowDuplicateQuestionScoping,
        options.customText,
        {
            preInspectDbCandidate,
            geometryResults,
            geoPaperCodeHint,
            customText: options.customText,
            hasUploadedMarkScheme: hasUploadedMarkSchemeForCls,
            isDigitalQp: isDigitalQpForCls,
            isBornDigitalByPageIndex,
            pageTextByPageIndex,
            onReversePageSegment
        }
    );

    logClassificationComplete();

    // 🛡️ [HELIUM-MS-RECTIFY]: Downstream Helium (Mapper & Classification) saw every page (any language/subject)
    // and may flag leaked mark-scheme pages that Lite Pre-Flight + OCR regex missed.
    // Eject them cleanly BEFORE ModeSplit, OCR, and schemeParserPromise so they are parsed as the user's MS
    // and never transcribed as student work!
    const preOcrExplicitStudentIndices = collectExplicitUserStudentIndices(standardizedPages, options.fileRoles);
    const heliumRectifiedIndices = extractHeliumRectifiedMarkSchemePages(
        allClassificationResults,
        geometryResults,
        preOcrExplicitStudentIndices
    );
    if (heliumRectifiedIndices.length > 0 && standardizedPages.length > heliumRectifiedIndices.length) {
        console.log(
            `🛡️ [HELIUM-MS-RECTIFY] Downstream Helium rectified ${heliumRectifiedIndices.length} leaked mark-scheme page(s) before OCR/Marking: [${heliumRectifiedIndices.map(i => `p${i}(${standardizedPages[i]?.originalFileName || 'image'})`).join(', ')}]`
        );
        const ejected = ejectRectifiedMarkSchemePagesFromPipelineArrays({
            ejectedPageIndices: heliumRectifiedIndices,
            standardizedPages,
            lightweightPages,
            geometryResults,
            allClassificationResults,
            pageDimensionsMap,
            interceptedSchemeImages,
            interceptedSchemeMeta
        });
        standardizedPages = ejected.standardizedPages;
        lightweightPages = ejected.lightweightPages;
        geometryResults = ejected.geometryResults;
        allClassificationResults = ejected.allClassificationResults;
        if (ejected.pageDimensionsMap) {
            pageDimensionsMap = ejected.pageDimensionsMap;
        }
        pagesEjected = true;
        hasUploadedMarkingScheme = true;
    }

    // Downgrade phantom `questionAnswer` pages with printed question text and 0 student work/drawings
    // back to `questionOnly` before computing `answeredBaseQuestions` and running SEPARATE-ANSWER DEMUX.
    downgradeZeroStudentWorkPagesToQuestionOnly(allClassificationResults);

    // Refine subjectProfile using extracted classification question text BEFORE Stage 3 OCR runs
    if (subjectProfile.key === 'MATHS') {
        const classTextSample = allClassificationResults
            .flatMap(r => r.result?.questions || [])
            .map((q: any) => `${q.text || ''} ${q.questionText || ''}`)
            .join(' ')
            .substring(0, 2000);
        if (classTextSample.trim()) {
            subjectProfile = resolveSubjectProfile({
                detectedSubject: geoSubjectVote,
                paperCode: geoPaperCodeHint,
                customText: options.customText,
                fileNames: uploadedFileNames,
                rawTextHint: classTextSample
            });
        }
    }

    console.log(
        `🧭 [SUBJECT-ROUTER] Paper="${geoPaperCodeHint || uploadedFileNames[0] || 'Upload'}" -> Profile="${subjectProfile.key}" | Paradigm="${subjectProfile.paradigm}" | OCR="${subjectProfile.ocrStrategy}"`
    );

    // 🛡️ [SUBJECT GATE]: Confidence-aware subject verdict from explicit per-page votes.
    // Used to restrict DB question detection to papers of the same subject and to stop a single
    // DB match from overriding the routed subject.
    const subjectGate: SubjectGate = computeSubjectGate({
        geometryResults,
        resolvedProfileKey: subjectProfile.key,
        paperCodeHint: geoPaperCodeHint,
        subjectNameHint: subjectProfile.displayName,
        hasUploadedMarkingScheme: Boolean((inputMarkingScheme as any)?.questions)
    });
    console.log(
        `🛡️ [SUBJECT-GATE] ${subjectGate.confident ? `Confident=${subjectGate.key}` : 'Not confident'} | ${subjectGate.reason}`
    );

    // --- 🛡️ BLANK CONTINUATION / OVERFLOW PAGE FILTER ---
    // 1. Collect all base question numbers (e.g. "15" from "15a") that have actual student work
    const answeredBaseQuestions = new Set<string>();
    for (const item of allClassificationResults) {
        if (item.result?.category === 'questionAnswer' && Array.isArray(item.result?.questions)) {
            for (const q of item.result.questions) {
                const baseNum = extractLeadingBaseQNum(q.questionNumber);
                if (baseNum) answeredBaseQuestions.add(baseNum);
            }
        }
    }

    // Helper to detect if extracted question text is just a "Question X continued" or English booklet "Extra space" stub
    const isContinuationStubText = (text?: string): boolean => {
        if (!text) return true;
        let cleaned = text
            .replace(/question\s*\d+[a-z0-9().\s]*continued\.?/gi, '')
            .replace(/turn\s+over/gi, '')
            .replace(/leave\s+blank/gi, '')
            .replace(/do\s+not\s+write\s+(in\s+|outside\s+)?this\s+(area|box)/gi, '')
            .replace(/total\s+for\s+question\s+\d+\s+is\s+\d+\s+marks?/gi, '');

        for (const pattern of subjectProfile.overflowBoilerplatePatterns) {
            cleaned = cleaned.replace(new RegExp(pattern.source, 'gi'), '');
        }
        cleaned = cleaned.trim();
        // If nothing meaningful remains after stripping continuation boilerplate, it's a blank overflow sheet
        return cleaned.length < 10;
    };

    // 2. Inspect questionOnly pages and reclassify blank overflow/continuation pages to 'metadata'
    for (const item of allClassificationResults) {
        if (item.result?.category === 'questionOnly') {
            const questions = Array.isArray(item.result.questions) ? item.result.questions : [];

            // Filter out individual question stubs that are just "Question X continued" or already answered on an earlier page
            const realUnansweredQuestions = questions.filter((q: any) => {
                const qText = q.text || q.questionText || '';
                const subQuestions = Array.isArray(q.subQuestions) ? q.subQuestions : [];
                const hasSubQuestionText = subQuestions.some((sq: any) => !isContinuationStubText(sq.text || sq.questionText));
                const baseNum = extractLeadingBaseQNum(q.questionNumber);

                // Preserve explicit blank-page unattempted stubs from Map Pass (e.g. Q22, Q23, Q24)
                // as long as their base question was NOT already answered on an earlier page.
                if (q.isUnattempted === true && baseNum && !answeredBaseQuestions.has(baseNum)) {
                    return true;
                }

                const isStub = isContinuationStubText(qText) && !hasSubQuestionText;
                const isAlreadyAnsweredBaseQ = Boolean(baseNum && answeredBaseQuestions.has(baseNum) && isStub);

                return !isStub && !isAlreadyAnsweredBaseQ;
            });

            if (realUnansweredQuestions.length === 0) {
                console.log(
                    `🧹 [OVERFLOW-FILTER] Page ${item.pageIndex} classified as questionOnly has only continuation headers/stubs. Reclassifying to 'metadata'.`
                );
                item.result.category = 'metadata';
                item.result.questions = [];
            } else if (realUnansweredQuestions.length !== questions.length) {
                item.result.questions = realUnansweredQuestions;
            }
        }
    }

    // --- 🌟 SEPARATE ANSWER & HYBRID DONOR STEM HARVESTING ---
    // When a student writes answers on separate notebook pages (or partially on the booklet and
    // partially on notebook pages), `questionOnly` pages contain the printed question stems and
    // sub-question prompts for questions answered in `answeredBaseQuestions`.
    // 1. Harvest printed stems & sub-question texts from `questionOnly` pages into `donatedStemsByQNum`.
    // 2. If an entire uploaded source file has ZERO `questionAnswer` pages (a pure Reference Question Paper PDF)
    //    while other files have student work, eject all pages of that Reference Question Paper from
    //    `standardizedPages` and `allClassificationResults` so they are never OCR'd by Mathpix or rendered in output!
    // 3. In multi-page exams (> 3 pages) that have student work, reclassify any remaining `questionOnly`
    //    pages inside partially-answered booklets to `'metadata'` so `QuestionModeHandlerService` does not solve them.
    const donatedStemsByQNum = new Map<string, {
        text: string;
        subQuestionsMap: Map<string, string>;
        donorImageData?: string;
    }>();
    let ejectedPureReferenceFiles = false;

    if (answeredBaseQuestions.size > 0) {
        for (const item of allClassificationResults) {
            if (item.result?.category === 'questionOnly' && Array.isArray(item.result?.questions)) {
                const donorPage = standardizedPages.find(p => p.pageIndex === item.pageIndex);
                for (const q of item.result.questions) {
                    const baseNum = extractLeadingBaseQNum(q.questionNumber);
                    if (!baseNum || !answeredBaseQuestions.has(baseNum)) continue;

                    if (!donatedStemsByQNum.has(baseNum)) {
                        donatedStemsByQNum.set(baseNum, {
                            text: '',
                            subQuestionsMap: new Map<string, string>(),
                            donorImageData: donorPage?.imageData
                        });
                    }
                    const entry = donatedStemsByQNum.get(baseNum)!;
                    const qText = (q.text || (q as any).questionText || '').trim();
                    if (qText && qText !== 'null' && qText.length > entry.text.length) {
                        entry.text = qText;
                    }

                    const harvestSubQuestions = (subs: any[], prefix: string = '') => {
                        if (!Array.isArray(subs)) return;
                        for (const sq of subs) {
                            const rawPart = String(sq.part || '').replace(/[()\s]/g, '').toLowerCase();
                            const fullPart = prefix ? `${prefix}${rawPart}` : rawPart;
                            const sqText = (sq.text || (sq as any).questionText || '').trim();
                            if (fullPart && sqText && sqText !== 'null') {
                                const existingSqText = entry.subQuestionsMap.get(fullPart) || '';
                                if (sqText.length > existingSqText.length) {
                                    entry.subQuestionsMap.set(fullPart, sqText);
                                }
                            }
                            if (Array.isArray(sq.subQuestions)) {
                                harvestSubQuestions(sq.subQuestions, fullPart);
                            }
                        }
                    };
                    harvestSubQuestions(q.subQuestions);
                }
            }
        }

        // Detect Pure Reference Question Paper files (files with >= 2 pages and 0 `questionAnswer` pages)
        const getSourceFileKey = (p: StandardizedPage) =>
            `${(p as any)._sourceIndex ?? 'img'}_${p.originalFileName || 'default'}`;

        const fileAnswerCounts = new Map<string, { total: number; answered: number; questionOnly: number; isPdf: boolean; isBornDigital: boolean; hasHandwriting: boolean; name: string }>();
        for (const page of standardizedPages) {
            const key = getSourceFileKey(page);
            const isPdfFile = /\.pdf$/i.test(page.originalFileName || '');
            const fileIdx = Number((page as any)?._sourceIndex ?? (page as any)?._fileIndex ?? 0);
            const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts?.get(fileIdx);
            const isBornDigital = Boolean(art?.isDigitalTextRich || art?.hasDigitalTextLayer);
            const stat = fileAnswerCounts.get(key) || { total: 0, answered: 0, questionOnly: 0, isPdf: isPdfFile, isBornDigital, hasHandwriting: false, name: page.originalFileName || 'default' };
            stat.total++;
            if (isBornDigital) stat.isBornDigital = true;
            const geo = geometryResults[page.pageIndex];
            if (geo?.has_handwriting === true && !geo?.is_cover_page) {
                stat.hasHandwriting = true;
            }
            const cls = allClassificationResults.find(r => r.pageIndex === page.pageIndex);
            if (cls?.result?.category === 'questionAnswer') {
                stat.answered++;
            } else if (cls?.result?.category === 'questionOnly') {
                stat.questionOnly++;
            }
            fileAnswerCounts.set(key, stat);
        }

        const hasSubstantialAnsweredFile = Array.from(fileAnswerCounts.values()).some(
            s => s.answered > 0 && (!s.isBornDigital || s.answered / Math.max(1, s.total) > 0.1)
        );
        const pureReferenceFileKeys = new Set<string>();
        if (hasSubstantialAnsweredFile && fileAnswerCounts.size >= 2) {
            fileAnswerCounts.forEach((stat, key) => {
                // Only eject genuine reference question papers (must have questionOnly pages, and when a
                // markingScope is active, either donated stems OR confirmed blank PDF with 0 handwriting
                // so out-of-scope student-work images skipped by markingScope are kept unmarked in output).
                // Allow <= 10% (max 2) noisy qa pages on a multi-page born-digital Reference QP PDF.
                const isPureBlankReferencePdf = stat.isPdf && !stat.hasHandwriting;
                const isResilientBlankDigitalRef =
                    stat.isPdf &&
                    stat.isBornDigital &&
                    stat.total >= 4 &&
                    stat.answered <= Math.min(2, Math.floor(stat.total * 0.1));
                if (
                    stat.total >= 2 &&
                    stat.questionOnly > 0 &&
                    (stat.answered === 0 || isResilientBlankDigitalRef) &&
                    (!markingScope || donatedStemsByQNum.size > 0 || isPureBlankReferencePdf)
                ) {
                    pureReferenceFileKeys.add(key);
                    console.log(
                        `📑 [SEPARATE-ANSWER DEMUX] Ejecting Reference Question Paper "${stat.name}" (${stat.total} pages, ${stat.answered} noisy qa) after harvesting ${donatedStemsByQNum.size} question stem(s).`
                    );
                }
            });
        }

        if (pureReferenceFileKeys.size > 0) {
            // --- 🎯 TIER 1 & TIER 2: UNNUMBERED LOOSE ANSWER STEM DISAMBIGUATION ---
            // If the loose handwritten sheet(s) have NO printed question text and NO explicit written question number
            // (so Classification defaulted them to a single fallback Q# like "1"), never blindly hydrate Q1 from the PDF.
            // Instead, match student instruction + handwritten heading/opening lines against all Reference PDF questions;
            // if still ambiguous, pause (0 credits) and ask the student for the question number.
            if (answeredBaseQuestions.size === 1) {
                const soleBaseQNum = Array.from(answeredBaseQuestions)[0];

                // Harvest ALL questionOnly candidates from the pure Reference Question Paper file(s)
                const refCandidatesMap = new Map<string, ReferenceQuestionCandidate>();
                for (const item of allClassificationResults) {
                    const donorPage = standardizedPages.find(p => p.pageIndex === item.pageIndex);
                    if (!donorPage || !pureReferenceFileKeys.has(getSourceFileKey(donorPage))) continue;
                    if (item.result?.category !== 'questionOnly' || !Array.isArray(item.result?.questions)) continue;

                    for (const q of item.result.questions) {
                        const baseNum = extractLeadingBaseQNum(q.questionNumber);
                        if (!baseNum) continue;
                        if (!refCandidatesMap.has(baseNum)) {
                            refCandidatesMap.set(baseNum, {
                                baseQNum: baseNum,
                                text: '',
                                subQuestionsMap: new Map<string, string>(),
                                donorImageData: donorPage.imageData
                            });
                        }
                        const entry = refCandidatesMap.get(baseNum)!;
                        const qText = (q.text || (q as any).questionText || '').trim();
                        if (qText && qText !== 'null' && qText.length > entry.text.length) {
                            entry.text = qText;
                        }
                    }
                }

                const refCandidates = Array.from(refCandidatesMap.values()).filter(c => c.text.trim().length > 0);
                if (refCandidates.length >= 2) {
                    const looseStudentLines: string[] = [];
                    let looseHasPrintedStem = false;
                    for (const cls of allClassificationResults) {
                        const page = standardizedPages.find(p => p.pageIndex === cls.pageIndex);
                        if (!page || pureReferenceFileKeys.has(getSourceFileKey(page))) continue;
                        if (cls.result?.category !== 'questionAnswer' || !Array.isArray(cls.result?.questions)) continue;
                        for (const q of cls.result.questions) {
                            const qText = (q.text || (q as any).questionText || '').trim();
                            if (qText && qText !== 'null' && qText.length >= 15) {
                                looseHasPrintedStem = true;
                            }
                            if (Array.isArray(q.studentWorkLines)) {
                                for (const l of q.studentWorkLines) {
                                    const txt = typeof l === 'string' ? l : (l?.text || '');
                                    if (txt.trim()) looseStudentLines.push(txt.trim());
                                }
                            } else if (typeof (q as any).studentWork === 'string' && (q as any).studentWork.trim()) {
                                looseStudentLines.push(...(q as any).studentWork.split('\n').map((s: string) => s.trim()).filter(Boolean));
                            }
                        }
                    }

                    const isUnnumberedLooseAnswer =
                        !looseHasPrintedStem &&
                        !hasExplicitWrittenQuestionNumber(looseStudentLines, soleBaseQNum);

                    if (isUnnumberedLooseAnswer) {
                        // Guard: prevent accidentally hydrating fallback Q1 from Page 2 onto an unnumbered essay
                        donatedStemsByQNum.delete(soleBaseQNum);

                        const matchRes = matchUnnumberedSeparateAnswerToReferencePdf({
                            candidates: refCandidates,
                            customText: options.customText || '',
                            markingScope,
                            studentLines: looseStudentLines,
                            paperLabel: geoPaperCodeHint
                        });

                        if (matchRes.status === 'matched' && matchRes.matchedBaseQNum && matchRes.matchedCandidate) {
                            const targetQNum = matchRes.matchedBaseQNum;
                            console.log(
                                `🎯 [SEPARATE-ANSWER MATCHER] Matched unnumbered loose answer -> Q${targetQNum} (confidence=${matchRes.confidence}, score=${matchRes.score} vs runnerUp=${matchRes.runnerUpScore})`
                            );
                            for (const cls of allClassificationResults) {
                                const page = standardizedPages.find(p => p.pageIndex === cls.pageIndex);
                                if (!page || pureReferenceFileKeys.has(getSourceFileKey(page))) continue;
                                if (cls.result?.category !== 'questionAnswer' || !Array.isArray(cls.result?.questions)) continue;
                                for (const q of cls.result.questions) {
                                    q.questionNumber = targetQNum;
                                }
                            }
                            answeredBaseQuestions.delete(soleBaseQNum);
                            answeredBaseQuestions.add(targetQNum);
                            donatedStemsByQNum.set(targetQNum, {
                                text: matchRes.matchedCandidate.text,
                                subQuestionsMap: matchRes.matchedCandidate.subQuestionsMap,
                                donorImageData: matchRes.matchedCandidate.donorImageData
                            });
                        } else if (matchRes.status === 'ambiguous' && matchRes.clarificationReply && !preFlightBucket) {
                            console.log(
                                `⏸️ [SEPARATE-ANSWER PAUSE] Unnumbered loose answer is ambiguous across ${refCandidates.length} PDF questions (top=${matchRes.score}, runnerUp=${matchRes.runnerUpScore}). Pausing with 0 credits charged to ask user for question number.`
                            );
                            progressCallback(createProgressData(3, 'Waiting for question number confirmation...', MULTI_IMAGE_STEPS));

                            const uploadResult = preUploadedOriginalFilesPromise
                                ? await preUploadedOriginalFilesPromise
                                : await SessionManagementService.uploadOriginalFiles(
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
                                    content: options.customText || 'Uploaded exam paper and handwritten answer',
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
                                content: matchRes.clarificationReply,
                                messageId: req.body?.aiMessageId
                            });
                            aiMessage.isPreCheckPause = true;
                            aiMessage.canStartMarkingFromPreCheck = true;
                            aiMessage.detectedSubjectName = subjectProfile.displayName;
                            if (geoPaperCodeHint) {
                                aiMessage.paperCodeHint = geoPaperCodeHint;
                            }
                            const pauseInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                                geometryResults,
                                standardizedPages,
                                interceptedSchemeMeta,
                                files
                            });
                            if (pauseInspection) {
                                aiMessage.uploadedFileInspection = pauseInspection;
                                if (!aiMessage.paperCodeHint && pauseInspection.paperCode) {
                                    aiMessage.paperCodeHint = pauseInspection.paperCode;
                                }
                            }

                            const markingContext: MarkingSessionContext = {
                                req,
                                submissionId,
                                startTime,
                                userMessage,
                                aiMessage,
                                questionDetection: options.markingScheme,
                                globalQuestionText: options.customText || (files && files[0] ? files[0].originalname : 'Question Clarification'),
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
                                canStartMarkingFromPreCheck: true,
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
                            ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens; ctx.questionOnlyResult = questionOnlyResult;
                            return { earlyReturn: finalOutput };
                        }
                    }
                }
            }

            // Preserve full Reference QP metadata (cover total, all questions, optional groups)
            // before ejecting blank QP pages so Stage 4 can synthesize $0.00 Not attempted results
            // for omitted compulsory questions on substantial separate-answer full-paper attempts.
            const ejectedRefPageIndices = new Set<number>(
                standardizedPages
                    .filter(p => pureReferenceFileKeys.has(getSourceFileKey(p)))
                    .map(p => p.pageIndex)
            );
            const ejectedRefClassifications = allClassificationResults.filter(cls =>
                ejectedRefPageIndices.has(cls.pageIndex)
            );
            const ejectedCoverTotal =
                resolveCoverPriorityPaperTotal(geometryResults || []) ||
                resolveCoverPriorityPaperTotal(
                    (geometryResults || []).filter((_g, idx) => ejectedRefPageIndices.has(idx))
                ) ||
                null;
            const ejectedOptionalGroups = extractOptionalGroupsFromClassification(ejectedRefClassifications);
            const ejectedQuestionsByBase = new Map<string, {
                baseQNum: string;
                text: string;
                subQuestionsMap: Map<string, string>;
                printedMarks?: number;
            }>();
            const collectRefSubQuestions = (subs: any[], targetMap: Map<string, string>, prefix: string = '') => {
                if (!Array.isArray(subs)) return;
                for (const sq of subs) {
                    const rawPart = String(sq?.part || '').replace(/[()\s]/g, '').toLowerCase();
                    const fullPart = prefix ? `${prefix}${rawPart}` : rawPart;
                    const sqText = String(sq?.text || sq?.questionText || '').trim();
                    if (fullPart && sqText && sqText !== 'null') {
                        const existing = targetMap.get(fullPart) || '';
                        if (sqText.length > existing.length) targetMap.set(fullPart, sqText);
                    }
                    if (Array.isArray(sq?.subQuestions)) {
                        collectRefSubQuestions(sq.subQuestions, targetMap, fullPart);
                    }
                }
            };
            for (const cls of ejectedRefClassifications) {
                const qs = Array.isArray(cls.result?.questions) ? cls.result.questions : [];
                for (const q of qs) {
                    const baseNum = extractLeadingBaseQNum(q?.questionNumber);
                    if (!baseNum) continue;
                    if (!ejectedQuestionsByBase.has(baseNum)) {
                        ejectedQuestionsByBase.set(baseNum, {
                            baseQNum: baseNum,
                            text: '',
                            subQuestionsMap: new Map<string, string>(),
                        });
                    }
                    const entry = ejectedQuestionsByBase.get(baseNum)!;
                    const qText = String(q?.text || (q as any)?.questionText || '').trim();
                    if (qText && qText !== 'null' && qText.length > entry.text.length) {
                        entry.text = qText;
                    }
                    collectRefSubQuestions(q?.subQuestions, entry.subQuestionsMap);
                    const qMarksDirect = Number((q as any)?.marks || 0);
                    if (Number.isInteger(qMarksDirect) && qMarksDirect > 0 && (!entry.printedMarks || qMarksDirect > entry.printedMarks)) {
                        entry.printedMarks = qMarksDirect;
                    }
                }
            }
            for (const entry of ejectedQuestionsByBase.values()) {
                const combinedText = [entry.text, ...Array.from(entry.subQuestionsMap.values())].filter(Boolean).join('\n');
                const parsedPrinted = extractPrintedTotalMarksFromQuestionText(combinedText);
                if (parsedPrinted > 0 && (!entry.printedMarks || parsedPrinted > entry.printedMarks)) {
                    entry.printedMarks = parsedPrinted;
                }
            }
            const ejectedGeometryResults = Array.from(ejectedRefPageIndices)
                .sort((a, b) => a - b)
                .map(idx => geometryResults?.[idx])
                .filter(Boolean);

            const ejectedStimulusPages: Array<{ pageIndex: number; text: string; imageData?: string; isInsert?: boolean }> = [];
            for (const page of standardizedPages) {
                if (!ejectedRefPageIndices.has(page.pageIndex)) continue;
                const geo = geometryResults?.[page.pageIndex];
                const isInsert = Boolean(geo?.is_reference_insert);
                if (geo?.is_cover_page && !isInsert) continue;
                const fileIdx = Number((page as any)?._sourceIndex ?? (page as any)?._fileIndex ?? 0);
                const art = resolveArtifactForFile(files[fileIdx], ctx) || ctx.intakePdfArtifacts?.get(fileIdx);
                const localPdfIdx = Number((page as any)?._localPdfPageIndex ?? page.originalPageIndex ?? page.pageIndex);
                const rawText = art?.isDigitalTextRich && Array.isArray(art.pageTexts)
                    ? String(art.pageTexts[localPdfIdx] || '').trim()
                    : String(pageTextByPageIndex.get(page.pageIndex) || '').trim();
                const cls = allClassificationResults.find(r => r.pageIndex === page.pageIndex);
                if (!isEligibleEjectedStimulusText(rawText, { isInsert, category: cls?.result?.category })) continue;
                ejectedStimulusPages.push({
                    pageIndex: page.pageIndex,
                    text: rawText.length > 3500 ? `${rawText.slice(0, 3497).trimEnd()}...` : rawText,
                    imageData: page.imageData,
                    isInsert,
                });
            }

            ctx.ejectedReferencePaperMeta = {
                coverTotalMarks: ejectedCoverTotal,
                questionsByBase: ejectedQuestionsByBase,
                optionalGroups: ejectedOptionalGroups,
                stimulusPages: ejectedStimulusPages,
                ejectedGeometryResults,
            };

            const compacted = compactPipelineArraysAfterReferenceEjection({
                ejectedRefPageIndices,
                standardizedPages,
                lightweightPages,
                geometryResults,
                allClassificationResults,
                pageDimensionsMap,
            });
            standardizedPages = compacted.standardizedPages;
            lightweightPages = compacted.lightweightPages;
            geometryResults = compacted.geometryResults;
            allClassificationResults = compacted.allClassificationResults;
            pageDimensionsMap = compacted.pageDimensionsMap;
            ejectedPureReferenceFiles = true;
        }
    }

    const hasMarkingSchemeForGuard = Boolean(
        deferredSchemePdfFiles.length > 0 ||
        interceptedSchemeImages.length > 0 ||
        geometryResults.some(g => g?.is_marking_scheme === true) ||
        Boolean(inputMarkingScheme)
    );
    const bypassDupGuardForClassification = Boolean(
        (options as any).bypassDuplicateQuestionGuard ||
        req.body?.bypassDuplicateQuestionGuard === true ||
        req.body?.bypassDuplicateQuestionGuard === 'true'
    );

    const sourceFileByPageIndex = new Map<number, string>(
        standardizedPages.map(p => [p.pageIndex, p.originalFileName || ''])
    );
    await PaperSplitterService.verifySinglePaperClassification(allClassificationResults, {
        isPdf: standardizedPages.length > 0 && standardizedPages.every(p => /\.pdf$/i.test(p.originalFileName || '')),
        pageCount: standardizedPages.length,
        fileName: standardizedPages[0]?.originalFileName,
        isUserSelectedPageChunk,
        hasUploadedMarkingScheme: hasMarkingSchemeForGuard,
        bypassDuplicateQuestionGuard: bypassDupGuardForClassification,
        sourceFileByPageIndex,
        isVerifiedSingleExamPaper: Boolean(ctx.digitalPaperStructure?.checksumMatched),
        usageTracker
    });

    // Apply explicit user marking scope (parsed above) and blank-page preservation before meta-page filtering
    const hasAnyStudentWorkBeforeScope =
        answeredBaseQuestions.size > 0 ||
        allClassificationResults.some(r => r.result?.category === 'questionAnswer');

    const { excludedPageIndices, preservedBlankQuestionPageIndices } = applyScopeAndBlankPageHandling({
        allClassificationResults,
        markingScope,
        hasAnyStudentWork: hasAnyStudentWorkBeforeScope,
        ejectedPureReferenceFiles
    });

    if (excludedPageIndices.length > 0) {
        console.log(`✂️ [MARKING-SCOPE] Excluded out-of-scope page indices: ${excludedPageIndices.join(', ')} (${markingScope?.label})`);
        // Narrow the frontend scanning thumbnails down to only the in-scope pages (e.g. "mark Q1, Q2" -> 1-2 pages instead of all 20)
        try {
            const excludedSet = new Set(excludedPageIndices);
            const inScopeEntries = standardizedPages
                .map((page, idx) => ({ page, idx }))
                .filter(({ idx }) => !excludedSet.has(idx))
                .slice(0, 25);
            if (inScopeEntries.length > 0 && inScopeEntries.length < standardizedPages.length) {
                const scopedThumbnails = await Promise.all(
                    inScopeEntries.map(async ({ page, idx }) => {
                        const cached = sseThumbnailCache.get(idx);
                        if (cached) return cached;
                        return ImageUtils.createLightweightCopy(page.imageData, 260);
                    })
                );
                progressCallback({
                    ...createProgressData(3, `Focusing on ${inScopeEntries.length} in-scope page(s)...`, MULTI_IMAGE_STEPS),
                    convertedThumbnails: scopedThumbnails
                } as any);
            }
        } catch (scopeThumbErr) {
            console.warn('[PDF-THUMBNAILS] Failed to narrow SSE preview thumbnails to marking scope:', scopeThumbErr);
        }
    }
    if (preservedBlankQuestionPageIndices.length > 0) {
        console.log(`📋 [BLANK-QUESTION-KEEP] Preserved blank question page(s) [${preservedBlankQuestionPageIndices.join(', ')}] in Marking Mode so the total denominator reflects the full exam.`);
    }

    // ========================= CATEGORY OVERRIDE (BEFORE SPLIT) =========================
    // [REMOVED] Override 1: Drawing-only pages → questionOnly
    // User requested to preserve drawing detection even if text is minimal.
    /*
    const questionAnswerPages = allClassificationResults.filter(r => r.result?.category === 'questionAnswer');
    if (questionAnswerPages.length > 0) {
        const allWorkIsDrawingsOnly = questionAnswerPages.every(r => {
            const questions = r.result?.questions || [];
            return questions.every((q: any) => {
                const hasDrawing = q.hasStudentDrawing === true;
                // Summarize all work lines (top-level + sub-questions)
                const workLines = [
                    ...(q.studentWorkLines || []),
                    ...(q.subQuestions?.flatMap((sq: any) => sq.studentWorkLines || []) || [])
                ];
                // Only override if there is a drawing but almost zero text work
                const hasMinimalText = workLines.length < 2;
                return hasDrawing && hasMinimalText;
            });
        });

        if (allWorkIsDrawingsOnly) {
            console.log('📐 [DRAWING OVERRIDE] All student work is drawings only, overriding to questionOnly');
            questionAnswerPages.forEach(r => {
                if (r.result) r.result.category = 'questionOnly';
            });
        }
    }
    */

    // Override 3: 90% Student Work Rule
    // If >= 90% of the document has student work, treat the remaining questionOnly pages (that actually contain questions) as student work too
    // (Likely a neat drawing or subtle work the AI missed)
    const hasPageQuestions = (r: any) =>
        (Array.isArray(r.result?.questions) && r.result.questions.length > 0) ||
        (Array.isArray((r.result as any)?.mapperHints) && (r.result as any).mapperHints.length > 0);

    const nonMetadataPages = allClassificationResults.filter(r =>
        r.result?.category !== 'metadata' &&
        r.result?.category !== 'frontPage' &&
        (r.result?.category === 'questionAnswer' || hasPageQuestions(r))
    );
    const studentWorkPages = nonMetadataPages.filter(r => r.result?.category === 'questionAnswer');

    const hasQuestionOnlyToOverride = !markingScope && allClassificationResults.some(r => r.result?.category === 'questionOnly');
    if (hasQuestionOnlyToOverride && nonMetadataPages.length > 5 && (studentWorkPages.length / nonMetadataPages.length) >= 0.9) {
        console.log(`🚀 [OVERRIDE] 90% Rule Triggered: ${studentWorkPages.length}/${nonMetadataPages.length} pages have student work. Overriding questionOnly pages with questions to questionAnswer for consistency.`);
        allClassificationResults.forEach(r => {
            if (r.result?.category === 'questionOnly') {
                r.result.category = hasPageQuestions(r) ? 'questionAnswer' : 'metadata';
            }
        });
    } else if (hasQuestionOnlyToOverride && nonMetadataPages.length > 2 && (studentWorkPages.length / nonMetadataPages.length) > 0.5) {
        // 50% Consistency Rule — preserve explicitly verified blank unattempted pages so we don't waste OCR/LLM calls on empty sheets
        console.log(`🚀 [OVERRIDE] 50% Rule Triggered: ${studentWorkPages.length}/${nonMetadataPages.length} pages have student work. Overriding non-blank questionOnly pages with questions to questionAnswer.`);
        allClassificationResults.forEach(r => {
            if (r.result?.category === 'questionOnly') {
                const geo = geometryResults?.[r.pageIndex];
                const isExplicitlyBlankPage =
                    Boolean((r.result as any)?._isBlankMappedPage || (r.result as any)?._isBlankQuestionPage) ||
                    geo?.has_handwriting === false;
                if (!isExplicitlyBlankPage) {
                    r.result.category = hasPageQuestions(r) ? 'questionAnswer' : 'metadata';
                }
            }
        });
    }

    // Override 2: FrontPage → questionOnly ONLY when the entire upload is frontPage/metadata (0 student work AND 0 questionOnly pages with questions)
    const hasActualStudentWork = allClassificationResults.some(r => r.result?.category === 'questionAnswer');
    const hasQuestionPagesWithContent = allClassificationResults.some(r => r.result?.category === 'questionOnly' && hasPageQuestions(r));
    const hasFrontPages = allClassificationResults.some(r => r.result?.category === 'frontPage');

    if (!hasActualStudentWork && !hasQuestionPagesWithContent && hasFrontPages) {
        console.log('📄 [FRONTPAGE OVERRIDE] Pure cover/frontPage upload detected, converting frontPages to questionOnly for text-only response');
        allClassificationResults.forEach(r => {
            if (r.result?.category === 'frontPage') {
                r.result.category = 'questionOnly';
            }
        });
    }

    // Save original results & pages BEFORE split for mode detection and source/reading passage preservation
    const originalClassificationResults = [...allClassificationResults];
    const preSplitStandardizedPages = [...standardizedPages];

    // ========================= PERFECT SPLIT: USE MODE SPLIT SERVICE =========================
    const splitResult = ModeSplitService.splitMixedContent(standardizedPages, allClassificationResults);

    // Extract split structures for later use
    const questionOnlyPages = splitResult.questionOnlyPages;
    const questionOnlyClassificationResults = splitResult.questionOnlyClassificationResults;

    // Use final structures for pipeline
    standardizedPages = splitResult.finalPages;
    allClassificationResults = splitResult.finalClassificationResults;
    //=================================================================================================


    // Combine questions from all images
    // Merge questions with same questionNumber across pages (for multi-page questions like Q21)
    const questionsByNumber = new Map<string, Array<{ question: any; pageIndex: number }>>();
    const questionsWithoutNumber: Array<{ question: any; pageIndex: number }> = [];

    allClassificationResults.forEach(({ pageIndex, result }) => {
        if (result.questions && Array.isArray(result.questions)) {
            result.questions.forEach((question: any) => {
                const qNum = question.questionNumber;
                const individualPageIndex = question.pageIndex !== undefined ? question.pageIndex : pageIndex;

                // Only merge if questionNumber is a real numbered/scoped label (not missing or sentinel like "none")
                if (!isUnnumberedQuestionLabel(qNum)) {
                    // Extract the scoped base number (e.g. '12' from '12.1'/'12a', 'S2-4' from 'S2-4a', 'P4-2' from 'P4-2a')
                    const baseNumStr = getScopedBaseQuestionNumber(String(qNum)) || String(qNum);
                    
                    if (!questionsByNumber.has(baseNumStr)) {
                        questionsByNumber.set(baseNumStr, []);
                    }
                    questionsByNumber.get(baseNumStr)!.push({
                        question,
                        pageIndex: individualPageIndex
                    });
                } else {
                    // No visible question number (or sentinel "none") - keep as separate unnumbered entry
                    questionsWithoutNumber.push({
                        question,
                        pageIndex: individualPageIndex
                    });
                }
            });
        }
    });


    // Merge questions with same questionNumber
    const allQuestions: any[] = [];

    // Helper to hydrate missing question & sub-question stems from donatedStemsByQNum
    const hydrateQuestionWithDonatedStems = (qObj: any, baseQNum: string) => {
        const donated = donatedStemsByQNum.get(baseQNum);
        if (!donated) return qObj;

        // Mark this question as residing on a separate handwritten answer sheet (no physical printed stem on page)
        qObj.isSeparateAnswerSheet = true;

        // 1. Hydrate main question stem if missing or contaminated/short (e.g. "You are advised to plan..." header on an answer page)
        const currentText = (qObj.text && qObj.text !== 'null') ? String(qObj.text).trim() : '';
        if (donated.text && (!currentText || currentText.length < 10 || donated.text.length > currentText.length * 1.5)) {
            qObj.text = currentText && !donated.text.toLowerCase().includes(currentText.toLowerCase().slice(0, 25))
                ? `${donated.text}\n${currentText}`
                : donated.text;
        }

        // 2. Hydrate existing sub-questions and inject any sub-question texts from the donor PDF
        const existingSubQs = Array.isArray(qObj.subQuestions) ? qObj.subQuestions : [];
        const normalizePartKey = (p: string) =>
            String(p || '').replace(new RegExp(`^0*${baseQNum}`, 'i'), '').replace(/[()\s]/g, '').toLowerCase();

        existingSubQs.forEach((sq: any) => {
            sq.isSeparateAnswerSheet = true;
            const partKey = normalizePartKey(sq.part || '');
            const donatedSqText = donated.subQuestionsMap.get(partKey);
            const curSqText = (sq.text && sq.text !== 'null') ? String(sq.text).trim() : '';
            if ((!curSqText || curSqText.length < 5) && donatedSqText) {
                sq.text = donatedSqText;
            }
        });

        // If the notebook question has no subQuestions array yet, but donatedStems has sub-question prompts,
        // attach them to qObj.text so both Question Detection and the Marking AI see the full sub-question wording & marks
        if (donated.subQuestionsMap.size > 0) {
            const fullStemParts: string[] = [];
            if (qObj.text && qObj.text !== 'null') fullStemParts.push(String(qObj.text).trim());
            donated.subQuestionsMap.forEach((sqText, partKey) => {
                const alreadyInMain = fullStemParts.some(p => p.toLowerCase().includes(sqText.toLowerCase().slice(0, 25)));
                if (!alreadyInMain) {
                    fullStemParts.push(`(${partKey}) ${sqText}`);
                }
            });
            qObj.text = fullStemParts.join('\n');
        }

        return qObj;
    };

    const hasInstanceStudentWork = (q: any): boolean => {
        if (!q) return false;
        if (q.hasStudentDrawing === true) return true;
        if (Array.isArray(q.studentWorkLines) && q.studentWorkLines.length > 0) return true;
        if (q.studentWork && q.studentWork !== 'null' && String(q.studentWork).trim().length > 0) return true;
        if (Array.isArray(q.subQuestions)) {
            return q.subQuestions.some((sq: any) => hasInstanceStudentWork(sq));
        }
        return false;
    };

    // Process merged questions
    questionsByNumber.forEach((questionInstances, questionNumber) => {
        if (questionInstances.length === 1) {
            // Single page - hydrate with donated stems if needed
            const { question, pageIndex } = questionInstances[0];
            hydrateQuestionWithDonatedStems(question, questionNumber);
            const page = standardizedPages.find(p => p.pageIndex === pageIndex);
            allQuestions.push({
                ...question,
                sourceImage: page?.originalFileName || 'unknown',
                sourceImageIndex: pageIndex
            });
        } else {
            // Multiple pages with same questionNumber - merge them
            const isVerbatimProse = subjectProfile?.ocrStrategy === 'VISION_VERBATIM';
            const isContaminatedStem = (q: any): boolean => {
                if (!q || !q.text) return false;
                const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const stem = norm(q.text);
                if (stem.length < 15) return false;
                const work = norm((q.studentWorkLines || []).map((l: any) => l?.text || l?.t || '').join(' ') || q.studentWork || '');
                return work.length > 0 && work.includes(stem.slice(0, 40));
            };

            const sortedInstances = [...questionInstances].sort((a, b) => {
                const textA = a.question.text || '';
                const textB = b.question.text || '';

                const isBlankA = textA.toUpperCase().includes('BLANK PAGE');
                const isBlankB = textB.toUpperCase().includes('BLANK PAGE');
                if (isBlankA && !isBlankB) return 1;
                if (!isBlankA && isBlankB) return -1;

                if (isVerbatimProse) {
                    const cA = isContaminatedStem(a.question);
                    const cB = isContaminatedStem(b.question);
                    if (cA && !cB) return 1;
                    if (!cA && cB) return -1;
                }

                const wA = getInstanceMinWeight(a.question, questionNumber);
                const wB = getInstanceMinWeight(b.question, questionNumber);
                if (Math.abs(wA - wB) > 0.00001) {
                    return wA - wB;
                }

                return textB.length - textA.length;
            });

            const pageWithText = sortedInstances[0];

            // 🛡️ ANCHOR FIX: Always anchor `sourceImageIndex` to the first page that has actual student work,
            // NOT `pageWithText` (which may be a blank printed booklet page in hybrid mode).
            const firstInstanceWithWork = questionInstances.find(inst => hasInstanceStudentWork(inst.question)) || pageWithText;
            const anchorPageIndex = firstInstanceWithWork.pageIndex;

            const combinedStudentWork = questionInstances
                .map(({ question }) => question.studentWork)
                .filter(sw => sw && sw !== 'null' && sw.trim().length > 0)
                .join('\n');

            const hasAnyStructuredOrPartInstance = questionInstances.some(({ question }) =>
                (Array.isArray(question.subQuestions) && question.subQuestions.length > 0) ||
                Boolean(extractFlatSubQuestionPart(question, questionNumber))
            );
            const combinedParentLines: any[] = [];
            questionInstances.forEach(({ question, pageIndex }) => {
                if (hasAnyStructuredOrPartInstance && extractFlatSubQuestionPart(question, questionNumber)) {
                    return;
                }
                if (question.studentWorkLines && Array.isArray(question.studentWorkLines)) {
                    question.studentWorkLines.forEach((line: any) => {
                        combinedParentLines.push({
                            ...line,
                            pageIndex: line.pageIndex !== undefined ? line.pageIndex : pageIndex
                        });
                    });
                }
            });

            const mergedSubQuestionsMap = new Map<string, any>();
            const subQuestionPageIndices = new Set<number>();

            const mergeSubQuestionsRecursive = (existingMap: Map<string, any>, incomingSubQuestions: any[], pIdx: number) => {
                incomingSubQuestions.forEach((subQ: any) => {
                    const part = subQ.part || '';
                    if (hasInstanceStudentWork(subQ)) {
                        subQuestionPageIndices.add(pIdx);
                    }

                    if (!existingMap.has(part)) {
                        existingMap.set(part, {
                            ...subQ,
                            pageIndex: pIdx,
                            studentWorkLines: subQ.studentWorkLines || [],
                            subQuestions: subQ.subQuestions ? [] : undefined
                        });
                    }

                    const existing = existingMap.get(part)!;

                    // Prefer anchoring sub-question pageIndex to the page that actually has student work
                    if (hasInstanceStudentWork(subQ) && (!existing.studentWorkLines || existing.studentWorkLines.length === 0)) {
                        existing.pageIndex = pIdx;
                    }
                    if (hasInstanceStudentWork(subQ)) {
                        const existingIndices: number[] = Array.isArray(existing.sourceImageIndices)
                            ? existing.sourceImageIndices
                            : (existing.pageIndex !== undefined ? [existing.pageIndex] : []);
                        existing.sourceImageIndices = [...new Set([...existingIndices, pIdx])].sort((a, b) => a - b);
                    }

                    if (subQ.text && subQ.text !== 'null') {
                        const incomingText = String(subQ.text).trim();
                        if (!existing.text) {
                            existing.text = subQ.text;
                        } else if (
                            incomingText.length > 15 &&
                            !String(existing.text).toLowerCase().includes(incomingText.toLowerCase().slice(0, 30))
                        ) {
                            existing.text = `${String(existing.text).trim()}\n${incomingText}`;
                        }
                    }

                    if (subQ.studentWork && subQ.studentWork !== 'null' && subQ.studentWork.trim().length > 0) {
                        if (existing.studentWork && !existing.studentWork.includes(subQ.studentWork)) {
                            existing.studentWork += '\n' + subQ.studentWork;
                        } else if (!existing.studentWork) {
                            existing.studentWork = subQ.studentWork;
                        }
                    }

                    if (subQ.studentWorkLines && Array.isArray(subQ.studentWorkLines)) {
                        subQ.studentWorkLines.forEach((newLine: any) => {
                            const stampedLine = {
                                ...newLine,
                                pageIndex: newLine.pageIndex !== undefined ? newLine.pageIndex : pIdx
                            };

                            const isDuplicate = existing.studentWorkLines.some((l: any) =>
                                l.text === stampedLine.text &&
                                l.position?.x === stampedLine.position?.x &&
                                l.position?.y === stampedLine.position?.y
                            );
                            if (!isDuplicate) existing.studentWorkLines.push(stampedLine);
                        });
                    }

                    if (subQ.hasStudentDrawing) {
                        existing.hasStudentDrawing = true;
                        if (!existing.studentDrawingPosition && subQ.studentDrawingPosition) {
                            existing.studentDrawingPosition = subQ.studentDrawingPosition;
                        }
                        if (!Array.isArray(existing.studentDrawingPages)) {
                            existing.studentDrawingPages = [];
                        }
                        const existingDrawingEntry = existing.studentDrawingPages.find((d: any) => d && d.pageIndex === pIdx);
                        if (existingDrawingEntry) {
                            if (!existingDrawingEntry.position && subQ.studentDrawingPosition) {
                                existingDrawingEntry.position = subQ.studentDrawingPosition;
                            }
                        } else {
                            existing.studentDrawingPages.push({
                                pageIndex: pIdx,
                                ...(subQ.studentDrawingPosition ? { position: subQ.studentDrawingPosition } : {})
                            });
                            existing.studentDrawingPages.sort((a: any, b: any) => a.pageIndex - b.pageIndex);
                        }
                        if (existing.studentWork && !existing.studentWork.includes('[DRAWING]')) {
                            existing.studentWork += '\n[DRAWING]';
                        } else if (!existing.studentWork) {
                            existing.studentWork = '[DRAWING]';
                        }
                    }

                    if (subQ.subQuestions && Array.isArray(subQ.subQuestions)) {
                        if (!existing.subQuestionsMap) existing.subQuestionsMap = new Map<string, any>();
                        mergeSubQuestionsRecursive(existing.subQuestionsMap, subQ.subQuestions, pIdx);
                    }
                });
            };

            const finalizeSubQuestions = (subQsMap: Map<string, any>): any[] => {
                return Array.from(subQsMap.values()).map(subQ => {
                    if (subQ.subQuestionsMap) {
                        subQ.subQuestions = finalizeSubQuestions(subQ.subQuestionsMap);
                        delete subQ.subQuestionsMap;
                    }
                    return subQ;
                });
            };

            questionInstances.forEach(({ question, pageIndex }) => {
                if (question.subQuestions && Array.isArray(question.subQuestions) && question.subQuestions.length > 0) {
                    mergeSubQuestionsRecursive(mergedSubQuestionsMap, question.subQuestions, pageIndex);
                    return;
                }
                const flatPart = extractFlatSubQuestionPart(question, questionNumber);
                if (flatPart) {
                    const syntheticSubQ: any = {
                        part: flatPart,
                        text: question.text,
                        studentWork: question.studentWork,
                        studentWorkLines: Array.isArray(question.studentWorkLines) ? question.studentWorkLines : [],
                        hasStudentDrawing: question.hasStudentDrawing,
                        studentDrawingPosition: question.studentDrawingPosition,
                    };
                    mergeSubQuestionsRecursive(mergedSubQuestionsMap, [syntheticSubQ], pageIndex);
                }
            });

            // Only include pages that actually contain student work in `sourceImageIndices` if at least one exists,
            // EXCEPT always preserve pages containing distinct unattempted sub-questions (e.g. Q19b blank on its own page
            // while Q19a is answered on another page) so the AI sees the blank sub-question image and marks it Not attempted.
            const unattemptedSubQuestionPageIndices = new Set<number>();
            const collectUnattemptedSubPages = (subQsMap: Map<string, any>) => {
                subQsMap.forEach((subQ: any) => {
                    if (subQ.subQuestionsMap && subQ.subQuestionsMap.size > 0) {
                        collectUnattemptedSubPages(subQ.subQuestionsMap);
                    } else if (!hasInstanceStudentWork(subQ) && typeof subQ.pageIndex === 'number') {
                        unattemptedSubQuestionPageIndices.add(subQ.pageIndex);
                    }
                });
            };
            collectUnattemptedSubPages(mergedSubQuestionsMap);

            const workPageIndices = questionInstances
                .filter(inst => hasInstanceStudentWork(inst.question))
                .map(inst => inst.pageIndex);
            const basePageIndices = workPageIndices.length > 0
                ? workPageIndices
                : questionInstances.map(({ pageIndex }) => pageIndex);
            const allPageIndices = [
                ...new Set([
                    ...basePageIndices,
                    ...Array.from(subQuestionPageIndices),
                    ...Array.from(unattemptedSubQuestionPageIndices)
                ])
            ].sort((a, b) => a - b);

            const anyParentDrawing = questionInstances.some(({ question }) => Boolean(question.hasStudentDrawing));
            const parentDrawingPagesMap = new Map<number, { pageIndex: number; position?: any }>();
            questionInstances.forEach(({ question, pageIndex }) => {
                if (!Boolean(question.hasStudentDrawing)) return;
                const existingEntry = parentDrawingPagesMap.get(pageIndex);
                if (existingEntry) {
                    if (!existingEntry.position && question.studentDrawingPosition) {
                        existingEntry.position = question.studentDrawingPosition;
                    }
                } else {
                    parentDrawingPagesMap.set(pageIndex, {
                        pageIndex,
                        ...(question.studentDrawingPosition ? { position: question.studentDrawingPosition } : {})
                    });
                }
            });
            const parentDrawingPages = Array.from(parentDrawingPagesMap.values()).sort((a, b) => a.pageIndex - b.pageIndex);
            const drawingInst =
                questionInstances.find(({ question }) => Boolean(question.hasStudentDrawing && question.studentDrawingPosition)) ||
                questionInstances.find(({ question }) => Boolean(question.hasStudentDrawing));
            let mergedParentText = pageWithText.question.text && pageWithText.question.text !== 'null'
                ? String(pageWithText.question.text).trim()
                : String(questionInstances[0].question.text || '');
            for (const inst of sortedInstances.slice(1)) {
                const candidateText = String(inst.question?.text || '').trim();
                if (!candidateText || candidateText === 'null' || candidateText.length <= 20) continue;
                if (candidateText.toUpperCase().includes('BLANK PAGE')) continue;
                if (isContinuationHeaderOnly(candidateText)) continue;
                if (isContaminatedStem(inst.question)) continue;
                if (mergedParentText && mergedParentText.toLowerCase().includes(candidateText.toLowerCase().slice(0, 30))) continue;
                mergedParentText = mergedParentText ? `${mergedParentText}\n${candidateText}` : candidateText;
            }
            let mergedParentStudentWork = combinedStudentWork || firstInstanceWithWork.question.studentWork || null;
            if (anyParentDrawing) {
                if (mergedParentStudentWork && !mergedParentStudentWork.includes('[DRAWING]')) {
                    mergedParentStudentWork += '\n[DRAWING]';
                } else if (!mergedParentStudentWork) {
                    mergedParentStudentWork = '[DRAWING]';
                }
            }

            const merged = {
                ...pageWithText.question,
                questionNumber: questionNumber,
                text: mergedParentText,
                studentWork: mergedParentStudentWork,
                studentWorkLines: combinedParentLines.length > 0 ? combinedParentLines : (firstInstanceWithWork.question.studentWorkLines || []),
                hasStudentDrawing: anyParentDrawing || pageWithText.question.hasStudentDrawing,
                ...(parentDrawingPages.length > 0 ? { studentDrawingPages: parentDrawingPages } : {}),
                ...(pageWithText.question.studentDrawingPosition || drawingInst?.question?.studentDrawingPosition
                    ? { studentDrawingPosition: pageWithText.question.studentDrawingPosition || drawingInst?.question?.studentDrawingPosition }
                    : {}),
                sourceImage: standardizedPages.find(p => p.pageIndex === anchorPageIndex)?.originalFileName || 'unknown',
                sourceImageIndex: anchorPageIndex,
                sourceImageIndices: allPageIndices,
                subQuestions: mergedSubQuestionsMap.size > 0
                    ? finalizeSubQuestions(mergedSubQuestionsMap)
                    : firstInstanceWithWork.question.subQuestions || [],
                confidence: Math.max(...questionInstances.map(({ question }) => question.confidence || 0.9))
            };

            hydrateQuestionWithDonatedStems(merged, questionNumber);
            allQuestions.push(merged);
        }
    });

    // Add questions without question number (can't be merged)
    questionsWithoutNumber.forEach(({ question, pageIndex }) => {
        const page = standardizedPages.find(p => p.pageIndex === pageIndex);
        allQuestions.push({
            ...question,
            sourceImage: page?.originalFileName || 'unknown',
            sourceImageIndex: pageIndex,
            sourceImageIndices: [pageIndex]
        });
    });

    // Assign deterministic collision-free fallback question numbers to any unnumbered pages
    // (e.g. cropped/cut-off printed numbers labeled "none") so MarkingTaskFactory never drops them.
    const fallbackAssignments = assignFallbackQuestionNumbers(allQuestions);
    for (const assignment of fallbackAssignments) {
        console.log(
            `🏷️ [UNNUMBERED-FALLBACK] Page ${assignment.pageIndex + 1} had no visible question number -> assigned Q${assignment.assignedQuestionNumber} (${assignment.reason})`
        );
    }

    const orphanReconcile = reconcileOrphanSubQuestionSplits(allQuestions);
    if (orphanReconcile.mergedCount > 0 || orphanReconcile.reboundCount > 0) {
        console.log(
            `🔗 [ORPHAN-SUBQ-RECONCILE] Merged ${orphanReconcile.mergedCount} split orphan sub-question(s), rebound ${orphanReconcile.reboundCount}.`
        );
    }

    // Sort questions by question number (natural sort for numbers like 1, 2, 3, 10, 11)
    allQuestions.sort((a, b) => {
        const numA = parseInt(a.questionNumber) || 0;
        const numB = parseInt(b.questionNumber) || 0;
        return numA - numB;
    });

    // Hydrate single answers-only question with pasted question prompt from customText when no printed question was detected
    if (allQuestions.length === 1) {
        const soleQ = allQuestions[0];
        const existingText = String(soleQ?.text || '').trim();
        const hasSubQText = Array.isArray(soleQ?.subQuestions) && soleQ.subQuestions.some((sq: any) => String(sq?.text || '').trim().length > 0);
        if (!existingText && !hasSubQText) {
            const pastedPrompt = extractPastedQuestionPromptFromCustomText(options.customText);
            if (pastedPrompt) {
                soleQ.text = pastedPrompt;
                soleQ.isSeparateAnswerSheet = true;
                console.log(`📝 [CUSTOM-TEXT QUESTION] Hydrated answers-only Q${soleQ.questionNumber} with pasted question prompt from Student Input (${pastedPrompt.length} chars).`);
            }
        }
    }

    // Create combined classification result with enhanced mixed content detection
    // TRUST stage-2 results (and overrides) over stage-1 mapper
    const hasAnyStudentWork = allClassificationResults.some(r => r.result?.category === "questionAnswer");
    const hasMixedContent = allClassificationResults.some(r => r.result?.category !== allClassificationResults[0]?.result?.category);

    // Determine combined category using stage-2 results
    const allCategories = allClassificationResults.map(r => r.result?.category).filter(Boolean);
    const combinedCategory: "questionOnly" | "questionAnswer" | "metadata" =
        allCategories.every(cat => cat === "questionOnly") ? "questionOnly" :
            allCategories.every(cat => cat === "metadata" || cat === "frontPage") ? "metadata" :
                "questionAnswer";

    let classificationResult = {
        category: combinedCategory,
        reasoning: allClassificationResults[0]?.result?.reasoning || 'Multi-image classification',
        questions: allQuestions,
        text: (allClassificationResults[0]?.result?.questions && allClassificationResults[0]?.result?.questions[0]) ? allClassificationResults[0]?.result?.questions[0].text : (allClassificationResults[0]?.result?.extractedQuestionText || allClassificationResults[0]?.result?.text || ''),
        apiUsed: allClassificationResults[0]?.result?.apiUsed || 'Unknown',
        usageTokens: allClassificationResults.reduce((sum, { result }) => sum + (result.usageTokens || 0), 0),
        hasMixedContent: hasMixedContent,
        hasAnyStudentWork: hasAnyStudentWork,
        hasFrontPages: hasFrontPages
    };

    // Add classification tokens to total usage
    if (classificationResult.usageTokens) {
        totalLLMTokens += classificationResult.usageTokens;
        // Note: Tokens already recorded by ClassificationMapper.mapQuestionsToPages()
    }

    // For question mode, use the questions array; for marking mode, use extractedQuestionText
    const globalQuestionText = classificationResult?.questions && classificationResult.questions.length > 0
        ? classificationResult.questions[0].text
        : '';

    // ========================= AUTO-ROTATION =========================
    // Check for rotation detected by AI and correct the image
    // This ensures OCR and Annotation work on the upright image
    const rotationPromises = allClassificationResults.map(async ({ pageIndex, result }, index) => {
        // Handle Rotation (90deg, -90deg, 180deg)
        const rotation = result.rotation;
        if (rotation && typeof rotation === 'number' && rotation !== 0) {
            const page = standardizedPages.find(p => p.pageIndex === pageIndex);
            if (!page) {
                console.warn(`⚠️ [ROTATION] Could not find page for index ${pageIndex}, skipping rotation.`);
                return;
            }
            console.log(`🔄 [ROTATION] Page ${pageIndex + 1} (${page.originalFileName}) detected rotation: ${rotation}°`);
            try {
                const rotatedBuffer = await ImageUtils.rotateImage(page.imageData, rotation);
                page.imageData = `data:image/png;base64,${rotatedBuffer.toString('base64')}`;

                // Swap dimensions if 90 or 270
                if (rotation === 90 || rotation === 270) {
                    const temp = page.width;
                    page.width = page.height;
                    page.height = temp;
                }
                console.log(`✅ [ROTATION] Page ${pageIndex + 1} rotated successfully.`);
            } catch (rotError) {
                console.error(`❌ [ROTATION] Failed to rotate page ${pageIndex + 1}:`, rotError);
            }
        }
    });
    await Promise.all(rotationPromises);

    // ========================= MARK METADATA PAGES =========================
    // Log metadata pages (they will skip OCR processing)
    allClassificationResults.forEach(({ pageIndex, result }, index) => {
        const isMetadataPage = result.category === "metadata";

        if (isMetadataPage) {
            const fileName = standardizedPages.find(p => p.pageIndex === pageIndex)?.originalFileName || 'unknown';
        }
    });

    // ========================= ENHANCED MODE DETECTION =========================
    // Check ORIGINAL results (before split), not filtered marking-only results
    const hasStudentWorkPages = originalClassificationResults.some(r => r.result?.category === 'questionAnswer');
    const hasQuestionOnlyPages = originalClassificationResults.every(r =>
        r.result?.category === 'questionOnly' ||
        r.result?.category === 'frontPage' ||
        r.result?.category === 'metadata'
    );
    const isQuestionMode = hasQuestionOnlyPages && originalClassificationResults.length > 0 && !hasStudentWorkPages;
    // Simplified binary mode: either pure Question Mode (no student work) or pure Marking Mode (no mixed mode)
    const isMixedContent = false;

    const fileNamePaperHintMatch = uploadedFileNames
        .join(' ')
        .replace(/1m11/ig, '1MA1')
        .match(/(?:^|[^a-z0-9]|edexcel|aqa|ocr|wjec|eduqas|cie)(1ma1|4ma1|4mb1|8300|8700|8702|8461|8462|8463|8464|j560|j351|j352|h230|h235|h240|h245|7356|7357|7366|7367|9ma0|8ma0|9fm0|8fm0|wma1[1-4]|wma0[1-3]|wme0[1-3]|wst0[1-3]|wfm0[1-3]|wdm11|wdm01|1bi0|1ch0|1ph0|1sc0|1en0|1et0|4ea1|4eb1|4et1|4bi1|4ch1|4ph1|0500|0522|0990|0580|0606|9709|9231|c700|c720)[-_\/ ]([0-9]{1,2}[a-z]?|[a-z][0-9]{1,2})\b/i);
    const fileNamePaperHint = fileNamePaperHintMatch
        ? `${fileNamePaperHintMatch[1].toUpperCase()}/${fileNamePaperHintMatch[2].toUpperCase()}`
        : undefined;
    const extractedGeoPaperCode = extractPaperCodeFromHint(geoPaperCodeHint);
    const preInspectMeta = !preInspectRejected ? preInspectReuse?.extractedMeta : undefined;
    const cleanGeoPaperHint =
        extractedGeoPaperCode ||
        fileNamePaperHint ||
        extractPaperCodeFromHint(preInspectMeta?.paperCode);
    const validatedCustomHint = isValidExamPaperHint(options.customText) ? options.customText!.trim() : undefined;
    const userConfirmedHintStr = userConfirmedPaper
        ? [userConfirmedPaper.board, userConfirmedPaper.paperCode, userConfirmedPaper.examSeries].filter(Boolean).join(' ').trim() || userConfirmedPaper.displayLabel
        : undefined;
    const preInspectMatchedHintStr = (!preInspectRejected && preInspectReuse.matchedPaper)
        ? [preInspectReuse.matchedPaper.board, preInspectReuse.matchedPaper.paperCode, preInspectReuse.matchedPaper.examSeries].filter(Boolean).join(' ').trim() || preInspectReuse.matchedPaper.displayLabel
        : undefined;
    // Priority hierarchy: 1) User-confirmed paper -> 2) Explicit typed instruction -> 3) Unmodified Pre-Inspect hint -> 4) Geometry/filename hint (unless rejected) -> 5) Full DB detection
    let effectiveExamPaperHint =
        userConfirmedHintStr ||
        validatedCustomHint ||
        preInspectMatchedHintStr ||
        (preInspectRejected ? undefined : cleanGeoPaperHint);

    // Extract cover/geometry & pre-inspect metadata (board, series, subject, paperCode, tier, paperNumber, qualification)
    // so DB-miss fallback titles stay meaningful (e.g. "AQA Chemistry 8462 · June 2023 Higher Q1–Q9")
    const allGeosForCover = [
        ...(ctx.ejectedReferencePaperMeta?.ejectedGeometryResults || []),
        ...(geometryResults || []),
    ];
    const nonSchemeGeos = allGeosForCover.filter(g => g && !g.is_marking_scheme);
    const coverTextOnly = nonSchemeGeos
        .map(g => `${g?.evidence_text_snippet || ''} ${g?.visual_observations || ''}`.trim())
        .filter(Boolean)
        .join(' ');
    const SCAN_APP_FILENAME_REGEX = /\b(?:adobe\s*scan|camscanner|scanner|scan|screenshot|whatsapp|img_\d|photo)\b/i;
    const examFileNames = uploadedFileNames.filter(name => !SCAN_APP_FILENAME_REGEX.test(name));
    const examFileNamesJoined = examFileNames.join(' ');
    const coverEvidenceText = [coverTextOnly, examFileNamesJoined].filter(Boolean).join(' ');

    const isMeaningfulCoverField = (v?: string | null): boolean =>
        Boolean(v && !/^(unknown|n\/a|none|general|generic question)$/i.test(String(v).trim()));

    const coverPaperCode =
        extractedGeoPaperCode ||
        fileNamePaperHint ||
        (isMeaningfulCoverField(preInspectMeta?.paperCode) ? preInspectMeta!.paperCode!.trim() : undefined);

    const rawGeoBoard = nonSchemeGeos
        .find(g => isMeaningfulCoverField(g?.exam_board))
        ?.exam_board?.trim();
    const coverExamBoard =
        (rawGeoBoard ? normalizeExamBoardName(rawGeoBoard) : undefined) ||
        (isMeaningfulCoverField(preInspectMeta?.examBoard) ? normalizeExamBoardName(preInspectMeta!.examBoard) : undefined) ||
        inferExamBoardFromCode(coverPaperCode);

    const geoExamSeries = nonSchemeGeos
        .map(g => g?.exam_series)
        .find(s => isMeaningfulCoverField(s))
        ?.trim();
    const preInspectSeries = isMeaningfulCoverField(preInspectMeta?.examSeries)
        ? preInspectMeta!.examSeries!.trim()
        : undefined;
    const coverSeriesMatch = (!geoExamSeries && !preInspectSeries)
        ? coverEvidenceText.match(/\b((?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)(?:\s*\/\s*(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec))?|Summer|Winter|Autumn|Spring)\s+(20\d{2})\b/i)
        : null;
    const coverCompactDateMatch = (!geoExamSeries && !preInspectSeries && !coverSeriesMatch && examFileNamesJoined)
        ? examFileNamesJoined.match(/\b(20[12]\d)(0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\b/)
        : null;
    const COMPACT_MONTH_NAMES: Record<string, string> = {
        '01': 'January', '02': 'February', '03': 'March', '04': 'April',
        '05': 'May', '06': 'June', '07': 'July', '08': 'August',
        '09': 'September', '10': 'October', '11': 'November', '12': 'December'
    };
    const coverYearOnlyMatch = (!geoExamSeries && !preInspectSeries && !coverSeriesMatch && !coverCompactDateMatch && examFileNamesJoined)
        ? examFileNamesJoined.match(/\b(20[12]\d)\b/)
        : null;
    const coverExamSeries =
        geoExamSeries ||
        preInspectSeries ||
        (coverSeriesMatch
            ? `${coverSeriesMatch[1].split(/\s*\/\s*/).map(p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join('/')} ${coverSeriesMatch[2]}`
            : (coverCompactDateMatch
                ? `${COMPACT_MONTH_NAMES[coverCompactDateMatch[2]] || ''} ${coverCompactDateMatch[1]}`.trim()
                : (coverYearOnlyMatch ? coverYearOnlyMatch[1] : undefined)));

    const geoSubjectLabel =
        geoSubjectVote === 'MATHS'
            ? 'Mathematics'
            : geoSubjectVote === 'ENGLISH_LANGUAGE'
                ? 'English Language'
                : geoSubjectVote === 'ENGLISH_LITERATURE'
                    ? 'English Literature'
                    : undefined;
    const coverSubjectHint = /\bfurther\s+math(?:ematics|s)?\b/i.test(coverTextOnly)
        ? 'Further Mathematics'
        : (inferSubjectFromCode(coverPaperCode) ||
            (isMeaningfulCoverField(preInspectMeta?.subject) ? preInspectMeta!.subject!.trim() : undefined) ||
            (isMeaningfulCoverField(geoUnsupportedSubjName) ? String(geoUnsupportedSubjName).trim() : undefined) ||
            geoSubjectLabel);

    const { qualification: geoQual, tier: geoTier, paperNumber: geoPaperNum } =
        extractQualTierAndPaperNumberFromGeometry(allGeosForCover, coverPaperCode);
    const coverTier = geoTier || preInspectMeta?.tier;
    const coverPaperNumber = geoPaperNum || preInspectMeta?.paperNumber;
    const coverQualification = geoQual || preInspectMeta?.qualification || inferQualificationFromCode(coverPaperCode);

    const coverMeta: CoverExamMetadata | undefined = (
        coverExamBoard ||
        coverExamSeries ||
        coverSubjectHint ||
        coverPaperCode ||
        coverTier ||
        coverPaperNumber ||
        coverQualification
    )
        ? {
            ...(coverExamBoard ? { examBoard: coverExamBoard } : {}),
            ...(coverExamSeries ? { examSeries: coverExamSeries } : {}),
            ...(coverSubjectHint ? { subject: coverSubjectHint } : {}),
            ...(coverPaperCode ? { paperCode: coverPaperCode } : {}),
            ...(coverTier ? { tier: coverTier } : {}),
            ...(coverPaperNumber ? { paperNumber: coverPaperNumber } : {}),
            ...(coverQualification ? { qualification: coverQualification } : {})
        }
        : undefined;

    // Propagate verified geometry examSeries into cleanGeoPaperHint (e.g. "4EA1/01" -> "4EA1/01 May 2025")
    // so QuestionDetectionService never cross-matches an uncataloged official sitting against an older year's paper.
    // Skip appending the series for unofficial/mock/practice papers (which often carry a synthetic future date like
    // "November 2026" while reusing real past paper questions under that paper code).
    const isUnofficialOrMockDoc =
        hasUnofficialPaperIndicators(uploadedFileNames.join(' ')) ||
        hasVerifiedUnofficialGeometryFlag(geometryResults);
    if (
        effectiveExamPaperHint &&
        effectiveExamPaperHint === cleanGeoPaperHint &&
        geoExamSeries &&
        !isUnofficialOrMockDoc &&
        !/\b20\d{2}\b/.test(effectiveExamPaperHint)
    ) {
        effectiveExamPaperHint = `${cleanGeoPaperHint} ${geoExamSeries}`.trim();
    }

    console.log(`🔍 [MODE DETECTION] Analysis (AFTER overrides):`);
    console.log(`  - All question-only: ${isQuestionMode}`);
    console.log(`  - Has mixed content: ${isMixedContent}`);
    console.log(`  - Has any student work: ${hasStudentWorkPages}`);
    console.log(`  - Selected mode: ${isQuestionMode ? 'Question Mode' : 'Marking Mode'}`);

    if (isQuestionMode) {
        const hasQuestions = classificationResult?.questions && classificationResult.questions.length > 0;

        // 🛑 Intercept Cover Pages or Non-Maths/Metadata Pages with 0 questions before they hit the handler
        if (!hasQuestions) {
            const isCoverPage = (classificationResult as any)?.hasFrontPages === true ||
                (classificationResult as any)?.category === 'frontPage' ||
                (classificationResult as any)?.pages?.some((p: any) => p.category === 'frontPage');

            console.log(`📄 [${isCoverPage ? 'COVER PAGE ONLY' : 'NO ACADEMIC QUESTIONS'}] No questions found. Bypassing solver to return warning.`);

            // 1. Create the proactive AI chat message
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

            const uploadNoun = isPdf ? 'PDF' : 'image';
            const earlyExitText = isCoverPage
                ? "I see you've uploaded an exam cover page. To generate a grade, please upload the pages containing the student's handwritten answers. If you want to see how to solve a problem, just upload the question page!"
                : `No academic questions or student work were detected in the uploaded ${uploadNoun}. Please upload an exam question paper or student homework.`;

            const aiMessage: any = createAIMessage({
                content: earlyExitText,
                messageId: req.body?.aiMessageId
            });
            const earlyExitInspection = ChatContextBuilder.buildUploadedFileInspectionSummary({
                geometryResults,
                standardizedPages,
                interceptedSchemeMeta,
                files
            });
            if (earlyExitInspection) {
                aiMessage.uploadedFileInspection = earlyExitInspection;
                if (earlyExitInspection.subject) {
                    aiMessage.detectedSubjectName = earlyExitInspection.subject;
                }
                if (earlyExitInspection.paperCode) {
                    aiMessage.paperCodeHint = earlyExitInspection.paperCode;
                }
            }

            // 2. Persist the session to Firestore so the chat panel actually loads it
            const sessionResult = await SessionManagementService.persistMarkingSession({
                req,
                submissionId,
                startTime,
                userMessage,
                aiMessage,
                questionDetection: undefined,
                globalQuestionText: options.customText || '',
                mode: 'Question',
                allQuestionResults: [],
                files,
                usageTokens: totalLLMTokens,
                apiRequests: usageTracker.getTotalRequests(),
                model: actualModel,
                mathpixCallCount: usageTracker.getMathpixPages(),
                totalCost: usageTracker.calculateCost(actualModel).total,
                detectionResults: []
            });

            const finalOutput = {
                success: true,
                mode: 'Question',
                sessionId: sessionResult.sessionId,
                unifiedSession: sessionResult.unifiedSession,
                aiMessage: sessionResult.unifiedSession?.messages?.find((m: any) => m.role === 'assistant') || aiMessage,
                sessionTitle: sessionResult.unifiedSession?.title || (isCoverPage ? 'Cover Page' : 'Rejected Upload'),
                annotatedOutput: [],
                results: [],
                warning: isCoverPage ? "COVER_PAGE_ONLY" : "NOT_MATHS_CONTENT"
            };

            // 3. Fire the complete event directly to the frontend UI
            progressCallback({ type: 'complete', result: finalOutput });

            console.log(`   - sessionId: ${finalOutput.sessionId}`);
            console.log(`   - warning: ${finalOutput.warning} applied`);
            
            ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens; ctx.questionOnlyResult = questionOnlyResult;
            return { earlyReturn: finalOutput };
        }

        // ========================= ENHANCED QUESTION MODE (Normal Flow) =========================
        // 1. Preserve reading passage / source insert pages dropped by ModeSplit (e.g. SQA RUAE passages on pages 2-3)
        const questionPageIndexSet = new Set(standardizedPages.map(p => p.pageIndex));
        const maxQuestionPageIndex = standardizedPages.reduce((max, p) => Math.max(max, p.pageIndex), -1);
        const originalCategoryByPageIdx = new Map<number, string>();
        originalClassificationResults.forEach(r => {
            if (typeof r?.pageIndex === 'number' && r?.result?.category) {
                originalCategoryByPageIdx.set(r.pageIndex, r.result.category);
            }
        });
        const isBlankOrFillerMetaPage = (geo: any): boolean => {
            if (!geo) return false;
            const obsAndSnippet = `${geo.visual_observations || ''} ${geo.evidence_text_snippet || ''}`.toLowerCase();
            return /\b(blank\s+page|mostly\s+blank|nearly\s+blank|intentionally\s+left\s+blank|do\s+not\s+write\s+on\s+this\s+page|open\s+out\s+for\s+questions|acknowledgement\s+of\s+copyright|copyright\s+acknowledgement|end\s+of\s+question\s+paper|empty\s+page)\b/i.test(obsAndSnippet);
        };
        const referencePassagePages = preSplitStandardizedPages.filter((page) => {
            if (questionPageIndexSet.has(page.pageIndex)) return false;
            const geo = geometryResults[page.pageIndex];
            const origCat = originalCategoryByPageIdx.get(page.pageIndex);
            if (geo?.is_marking_scheme || geo?.is_cover_page || origCat === 'frontPage') return false;
            if (isBlankOrFillerMetaPage(geo)) return false;
            // Preserve explicit reference/source inserts anywhere in the PDF, plus pre-question metadata pages
            // (e.g. embedded SQA reading passages on pages 2-3 before questions on page 4), while dropping
            // trailing unflagged blank/copyright filler pages after the last question page.
            return Boolean(geo?.is_reference_insert) || (origCat === 'metadata' && page.pageIndex < maxQuestionPageIndex);
        });
        if (referencePassagePages.length > 0) {
            console.log(`📖 [QUESTION MODE] Preserved ${referencePassagePages.length} reading passage / source insert page(s): [${referencePassagePages.map(p => p.pageIndex).join(', ')}]`);
        }

        // 2. Parse user-attached Mark Scheme (deferred PDF or intercepted images) for Question Mode + auto-catalog
        let questionModeCustomScheme: any = inputMarkingScheme || undefined;
        if (!questionModeCustomScheme && pagesEjected && (interceptedSchemeImages.length > 0 || deferredSchemePdfFiles.length > 0)) {
            const schemeParserModel = resolveExecutionPlan('fast', 'markingScheme').modelName;
            const logQmSchemeParserComplete = logStep('Custom Scheme Parsing', schemeParserModel);
            try {
                const sourceFileName = formatUploadedSchemeFileNames([
                ...deferredSchemePdfFiles.map((f) => f?.originalname),
                ...(interceptedSchemeMeta || []).map((m: any) => m?.originalFileName),
                files?.find(isExplicitMarkSchemePdfFile)?.originalname,
            ]);
                const parsedRes = await parseUploadedMarkScheme({
                    pdfFiles: deferredSchemePdfFiles,
                    schemeImages: interceptedSchemeImages,
                    usageTracker,
                    userId,
                    sessionId: options.sessionId || submissionId,
                    sourceFileName,
                    ctxForArtifacts: ctx,
                    maxRasterPages: MAX_RAW_COMBINED_PAGES,
                    maxPagesErrorMessage: getPageLimitErrorMessage,
                    rasterDensity: 130,
                    allowScopedSlicing: false,
                    logPrefix: '[QUESTION MODE MS]'
                });
                if (parsedRes.parsedScheme) {
                    questionModeCustomScheme = parsedRes.parsedScheme;
                }
            } catch (qmMsErr) {
                console.warn('⚠️ [QUESTION MODE MS] Failed to parse attached mark scheme:', qmMsErr instanceof Error ? qmMsErr.message : String(qmMsErr));
            } finally {
                logQmSchemeParserComplete();
            }
        }

        // 2b. Backfill missing/placeholder examDetails (e.g. paperCode="Uploaded" on SQA MS covers) from coverMeta
        backfillSchemeExamDetailsFromCover(questionModeCustomScheme, coverMeta);

        // 3. Background Auto-Catalog for official mark scheme / QP backfill in Question Mode
        if (questionModeCustomScheme) {
            const qmSeriesConflict = Boolean(
                coverMeta?.examSeries &&
                questionModeCustomScheme?.examDetails?.exam_series &&
                hasSeriesConflict(
                    coverMeta.examSeries,
                    questionModeCustomScheme.examDetails.exam_series,
                    coverMeta.examBoard || questionModeCustomScheme.examDetails.board
                )
            );
            if (!qmSeriesConflict) {
                const paperStatedTotal = resolveCoverPriorityPaperTotal(geometryResults);
                const uploadEvidenceText = [
                    ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.paper_code_hint || ''),
                    ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.evidence_text_snippet || ''),
                    ...geometryResults.filter(g => !g?.is_marking_scheme).map(g => g?.unofficial_reason || ''),
                    options.customText || ''
                ].filter(Boolean).join(' ');
                const qmQuestionsSnapshot = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);
                const hasGeoUnofficial = hasVerifiedUnofficialGeometryFlag(geometryResults);

                const qmMsFile = deferredSchemePdfFiles[0];
                const qmMsArtifact = resolveArtifactForFile(qmMsFile, ctx);
                const msSourceIsDigitalPdf = deferredSchemePdfFiles.some((f) =>
                    isDigitalPdfForAutoCatalog(resolveArtifactForFile(f, ctx))
                );
                const candidateQpFiles = (files || []).filter(
                    (f: Express.Multer.File) =>
                        f?.mimetype === 'application/pdf' &&
                        !deferredSchemePdfFiles.includes(f) &&
                        !(ctx.deferredExaminerReportPdfFiles || []).includes(f)
                );
                const qpFile =
                    candidateQpFiles.find((f) => isDigitalPdfForAutoCatalog(resolveArtifactForFile(f, ctx))) ||
                    candidateQpFiles[0];
                const qpArtifact = resolveArtifactForFile(qpFile, ctx);
                const qpSourceIsDigitalPdf = isDigitalPdfForAutoCatalog(qpArtifact);
                const digitalQpPageTexts = qpArtifact?.isDigitalTextRich ? qpArtifact.pageTexts : undefined;

                void dispatchAutoCatalogJob(
                    {
                        kind: 'official_ms_and_qp',
                        parsedScheme: questionModeCustomScheme,
                        extractedQuestions: qmQuestionsSnapshot,
                        paperStatedTotal,
                        isUnofficialOrPracticePaper: hasGeoUnofficial,
                        documentEvidenceText: uploadEvidenceText,
                        blankMappedPages: [],
                        attemptedQuestionPages: standardizedPages.map((p) => ({
                            pageIndex: p.pageIndex,
                            questionNumbers: qmQuestionsSnapshot
                                .filter(q => q.sourceImageIndex === p.pageIndex)
                                .map(q => String(q.questionNumber || ''))
                                .filter(Boolean),
                            imageData: p.imageData
                        })).filter(p => p.questionNumbers.length > 0 && Boolean(p.imageData)),
                        hasSeparateOfficialSchemeUpload: Boolean(deferredSchemePdfFiles.length > 0 || interceptedSchemeImages.length > 0),
                        sourceIsDigitalPdf: msSourceIsDigitalPdf,
                        msAlreadyInDb: Boolean(inputMarkingSchemeCameFromDb),
                        qpSourceIsDigitalPdf,
                        digitalQpPageTexts,
                        preExtractedDigitalQuestions:
                            ctx.digitalPaperStructure &&
                            ctx.digitalPaperStructure.source !== 'db_qp' &&
                            ctx.digitalPaperStructure.questions.length > 0
                                ? ctx.digitalPaperStructure.questions
                                : undefined,
                        auditContext: {
                            userId: userId || 'anonymous',
                            sessionId: options.sessionId || submissionId,
                            sourceFileName: deferredSchemePdfFiles[0]?.originalname || files?.[0]?.originalname,
                            ...(qmMsArtifact?.sha256 ? { sourcePdfSha256: qmMsArtifact.sha256 } : {})
                        }
                    },
                    usageTracker
                );
            } else {
                console.warn(`🛡️ [AUTO-CATALOG] Skipped persisting in Question Mode — cover series "${coverMeta?.examSeries}" conflicts with scheme series "${questionModeCustomScheme?.examDetails?.exam_series}".`);
            }
        }

        // If questions DO exist, proceed to the solver as normal
        questionOnlyResult = await QuestionModeHandlerService.handleQuestionMode({
            classificationResult,
            standardizedPages,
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
                            // Ignore parse errors
                        }
                    }
                },
                end: () => { }
            } as any,
            startTime,
            logStep,
            usageTracker,
            examPaperHint: effectiveExamPaperHint ?? null,
            subjectProfile,
            coverMeta,
            referencePassagePages,
            customMarkingScheme: questionModeCustomScheme,
            customText: options.customText,
            userInstructionProfile: ctx.userInstructionProfile
        });

        const pureQuestionResult: any = {
            mode: 'Question',
            sessionId: questionOnlyResult?.sessionId,
            unifiedSession: questionOnlyResult?.unifiedSession,
            message: questionOnlyResult?.message,
            annotatedOutput: [],
            results: []
        };

        ctx.actualModel = actualModel; ctx.totalLLMTokens = totalLLMTokens; ctx.questionOnlyResult = questionOnlyResult;
        return { earlyReturn: pureQuestionResult };
    }

    // ========================= ENHANCED MARKING MODE =========================
    // Marking mode: Handle mixed content with both marking and question analysis

    if (isMixedContent) {
        console.log(`🔄 [MIXED CONTENT] Processing ${standardizedPages.length} images with mixed content`);
        console.log(`  - Student work images: ${standardizedPages.filter((_, i) => allClassificationResults[i]?.result?.category === "questionAnswer").length}`);
        console.log(`  - Question-only images: ${standardizedPages.filter((_, i) => allClassificationResults[i]?.result?.category === "questionOnly").length}`);
    }

    // ========================= CLASSIFICATION-DRIVEN OCR ROUTING =========================
    // Identify which pages actually need OCR based on Gemini's classification
    let pagesToOcr: Set<number>;
    
    if (standardizedPages.length === 1) {
        // FIX: Single-image uploads MUST ALWAYS be OCR'd. Do not trust classification to drop them.
        pagesToOcr = new Set([0]);
        console.log(`🎯 [OCR ROUTING] Single image detected. Forcing OCR on the only page.`);
    } else if (allClassificationResults && allClassificationResults.length > 0) {
        // Surgical Routing: Only OCR pages that have questions or student work (skip blank unattempted question pages)
        const validIndices = allClassificationResults
            .filter(r =>
                (r.result?.category === 'questionAnswer' || r.result?.category === 'questionOnly') &&
                !(r.result as any)?._isBlankQuestionPage &&
                !(r.result as any)?._isBlankMappedPage
            )
            .map(r => r.pageIndex);
        pagesToOcr = new Set(validIndices);
        console.log(`🎯 [OCR ROUTING] Surgical Mathpix routing: Skipping ${standardizedPages.length - pagesToOcr.size} non-exam pages.`);
    } else {
        // Fail-safe: If AI fails, OCR everything
        console.warn(`⚠️ [OCR ROUTING] Classification failed or returned empty! Defaulting to OCRing all ${standardizedPages.length} pages.`);
        pagesToOcr = new Set(standardizedPages.map(p => p.pageIndex));
    }

    // Extract questions from Classification BEFORE OCR so we can fast-check DB before LLM scheme parsing
    const individualQuestions = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);

    // 🛡️ [USER-UPLOADED MARKING SCHEME PRIORITY — 4-TIER EXACT CASCADE]:
    // When the user physically uploads a Marking Scheme (PDF or images), NEVER silently substitute
    // a DB scheme via cover-metadata guessing. Instead, run the exact 4-tier cascade inside
    // `schemeParserPromise` below:
    //   Tier 0: Exact binary PDF SHA-256 cache ($0.00)
    //   Tier 1: Canonical watermark-stripped digital-text SHA-256 cache ($0.00)
    //   Tier 2: Question-scoped digital-text parse reusing Stage 1A intakePdfArtifacts (fast model)
    //   Tier 3: Image SHA-256 cache / 120-DPI Vision parse (always user's exact uploaded pages)
    const hasGeometryUnofficialFlag = hasVerifiedUnofficialGeometryFlag(geometryResults);
    const preResolvedOrchestrationResult: Awaited<ReturnType<typeof MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup>> | null = null;
    if (pagesEjected && (interceptedSchemeImages.length > 0 || deferredSchemePdfFiles.length > 0) && !inputMarkingScheme) {
        console.log(`🔒 [USER-MS-PRIORITY] User uploaded marking scheme detected (${deferredSchemePdfFiles.length} PDF(s), ${interceptedSchemeImages.length} image(s)). Bypassing DB cover-guess override and running 4-tier exact cascade.`);
    }

    // 🧠 [4-TIER SCHEME PARSER]: Runs concurrently with OCR below via unified SchemeResolver.
    let schemeParserPromise: Promise<any | null> = (async () => {
        if (!pagesEjected || (interceptedSchemeImages.length === 0 && deferredSchemePdfFiles.length === 0)) return null;
        const schemeParserModel = resolveExecutionPlan('fast', 'markingScheme').modelName;
        const logSchemeParserComplete = logStep('Custom Scheme Parsing', schemeParserModel);
        try {
            const sourceFileName = formatUploadedSchemeFileNames([
                ...deferredSchemePdfFiles.map((f) => f?.originalname),
                ...(interceptedSchemeMeta || []).map((m: any) => m?.originalFileName),
                files?.find(isExplicitMarkSchemePdfFile)?.originalname,
            ]);
            const studentTargetQs = Array.from(
                new Set(
                    (individualQuestions || [])
                        .map(q => String(q?.questionNumber || '').trim())
                        .filter(Boolean)
                )
            );
            const allowScopedSlicing = Boolean(markingScope) || (studentTargetQs.length > 0 && studentTargetQs.length <= 4);

            const parsedRes = await parseUploadedMarkScheme({
                pdfFiles: deferredSchemePdfFiles,
                schemeImages: interceptedSchemeImages,
                usageTracker,
                userId,
                sessionId: options.sessionId || submissionId,
                sourceFileName,
                ctxForArtifacts: ctx,
                maxRasterPages: MAX_RAW_COMBINED_PAGES,
                maxPagesErrorMessage: getPageLimitErrorMessage,
                rasterDensity: 120,
                targetQuestionNumbers: studentTargetQs,
                allowScopedSlicing,
                logPrefix: '[SCHEME PARSER]'
            });
            logSchemeParserComplete();

            if (parsedRes.parsedScheme && Object.keys(parsedRes.parsedScheme).length > 0) {
                console.log(`✅ [SCHEME PARSER] Extracted marking scheme via ${parsedRes.tierUsed} (${schemeParserModel}).`);
                if (process.env.LOG_CUSTOM_SCHEME_JSON === 'true') {
                    console.log(`\n📄 [CUSTOM-SCHEME-DEBUG] Pretty JSON of Parsed Scheme:`);
                    console.log(JSON.stringify(parsedRes.parsedScheme, null, 2));
                    console.log(`----------------------------------------------------\n`);
                }
                return parsedRes.parsedScheme;
            }
            console.warn(`⚠️ [SCHEME PARSER] Parser returned empty object (parseStatus=${parsedRes.parseStatus}).`);
            return null;
        } catch (err) {
            logSchemeParserComplete();
            if (err instanceof UserFacingError) {
                throw err;
            }
            console.error(`⚠️ [SCHEME PARSER] Exception during custom marking scheme parsing. Proceeding with generic fallback. Error:`, err instanceof Error ? err.message : String(err));
            return null;
        }
    })();
    // Prevent Node.js unhandledRejection crash if schemeParserPromise rejects while OCR is still running;
    // the rejection is still rethrown when awaited below.
    schemeParserPromise.catch(() => {});

    // 📘 [EXAMINER-REPORT PARSER]: Runs concurrently via lightweight digital-text lite LLM (~$0.004, 0 image rasterization).
    // Strictly separate from deferredSchemePdfFiles so Mark Scheme JSON is never polluted.
    const examinerReportParserPromise: Promise<any | null> = (async () => {
        if (!Array.isArray(deferredExaminerReportPdfFiles) || deferredExaminerReportPdfFiles.length === 0) return null;
        try {
            const { ExaminerReportParserService } = await import('../ExaminerReportParserService.js');
            const erFile = deferredExaminerReportPdfFiles[0];
            return await ExaminerReportParserService.parseDigitalPdfExaminerReport({
                pdfBuffer: erFile.buffer,
                fallbackExamDetails: {
                    board: coverMeta?.examBoard || undefined,
                    paperCode: coverMeta?.paperCode || geoPaperCodeHint || undefined,
                    exam_series: coverMeta?.examSeries || undefined,
                },
                usageTracker,
                originalFileName: erFile.originalname,
            });
        } catch (err) {
            console.warn('⚠️ [EXAMINER-REPORT] Concurrent parse skipped:', err instanceof Error ? err.message : String(err));
            return null;
        }
    })();
    examinerReportParserPromise.catch(() => {});

    progressCallback(createProgressData(3, `Running Precision OCR on ${pagesToOcr.size} pages...`, MULTI_IMAGE_STEPS));
    const logOcrComplete = logStep(
        'OCR Processing',
        subjectProfile.ocrStrategy === 'VISION_VERBATIM' ? 'google-vision' : 'mathpix'
    );

    const runPrecisionOcrBatched = async () => {
        const results: PageOcrResult[] = [];
        const BATCH_SIZE = 5;
        for (let i = 0; i < standardizedPages.length; i += BATCH_SIZE) {
            const batch = standardizedPages.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(batch.map(async (page) => {
                // Skip Mathpix completely if this page was ejected by Classification
                if (!pagesToOcr.has(page.pageIndex)) {
                    return {
                        pageIndex: page.pageIndex,
                        ocrData: { text: '', mathBlocks: [], rawResponse: null } as any, // Empty mock response
                        classificationText: '' 
                    };
                }

                const pageClassText = extractPageClassificationText(allClassificationResults, page.pageIndex);
                const pageNeedsLatexOcr = Boolean(geometryResults[page.pageIndex]?.needs_latex_ocr);
                const {
                    strategy: effectiveOcrStrategy,
                    routedForUnsupportedScript,
                    upgradedToMathpixForEquations
                } = resolvePageOcrStrategy(
                    subjectProfile.ocrStrategy,
                    pageClassText,
                    pageNeedsLatexOcr
                );
                if (routedForUnsupportedScript) {
                    console.log(`🌐 [OCR-SCRIPT-ROUTE] Page ${page.pageIndex}: Detected Mathpix-unsupported script -> routing OCR to VISION_VERBATIM (Google Vision)`);
                } else if (upgradedToMathpixForEquations) {
                    console.log(`∑ [OCR-EQUATION-UPGRADE] Page ${page.pageIndex}: Pre-Flight flagged needs_latex_ocr + symbolic LaTeX detected -> upgrading OCR to MATHPIX_LATEX`);
                }

                const canReuseCachedVision =
                    effectiveOcrStrategy === 'VISION_VERBATIM' &&
                    !(page as any)._visionRotatedDegrees &&
                    !(page as any)._wasSplit &&
                    Boolean((page as any)._cachedVisionFullTextAnnotation);

                let ocrResult = await OCRService.processImage(
                    (page as any).ocrImageData || page.imageData,
                    {
                        pageIndex: page.pageIndex,
                        ocrStrategy: effectiveOcrStrategy,
                        ...(canReuseCachedVision ? {
                            precomputedVisionAnnotation: (page as any)._cachedVisionFullTextAnnotation,
                            precomputedVisionDimensions: (page as any)._cachedVisionDimensions
                        } : {})
                    },
                    false,
                    'auto',
                    {}, // Empty hint
                    usageTracker
                );

                // Safe fallback: if Google Vision returned zero blocks on an unsupported-script route, retry with default strategy
                if (routedForUnsupportedScript && (!ocrResult?.mathBlocks || ocrResult.mathBlocks.length === 0)) {
                    console.warn(`⚠️ [OCR-SCRIPT-ROUTE] Page ${page.pageIndex}: Google Vision returned 0 blocks; falling back to ${subjectProfile.ocrStrategy}`);
                    ocrResult = await OCRService.processImage(
                        (page as any).ocrImageData || page.imageData,
                        { pageIndex: page.pageIndex, ocrStrategy: subjectProfile.ocrStrategy },
                        false,
                        'auto',
                        {}, // Empty hint
                        usageTracker
                    );
                }
                return {
                    pageIndex: page.pageIndex,
                    ocrData: ocrResult,
                    classificationText: '' // We backfill this later
                };
            }));
            results.push(...batchResults);
        }
        return results;
    };

    allPagesOcrData = await runPrecisionOcrBatched();
    logOcrComplete();

    // 🛡️ [HOOK 1B — POST-OCR MARK-SCHEME SAFETY NET]:
    // Covers deferred-Vision-Orientation paths or pages that only obtained OCR text in Stage 3.
    const explicitUserStudentIndices = collectExplicitUserStudentIndices(standardizedPages, options.fileRoles);
    const leakedMsPages = findLeakedMarkSchemePagesInOcr(
        allPagesOcrData,
        geometryResults,
        explicitUserStudentIndices
    );
    if (leakedMsPages.length > 0 && standardizedPages.length > leakedMsPages.length) {
        console.log(
            `🚨 [POST-OCR-MS-RESCUE] Intercepted ${leakedMsPages.length} leaked mark-scheme page(s) after Stage-3 OCR: ${leakedMsPages.map(l => `p${l.pageIndex}[${l.matchedSignals.join(',')}]`).join(', ')}`
        );
        const ejected = ejectRectifiedMarkSchemePagesFromPipelineArrays({
            ejectedPageIndices: leakedMsPages.map(l => l.pageIndex),
            standardizedPages,
            lightweightPages,
            geometryResults,
            allClassificationResults,
            allPagesOcrData,
            pageDimensionsMap,
            interceptedSchemeImages,
            interceptedSchemeMeta
        });
        standardizedPages = ejected.standardizedPages;
        lightweightPages = ejected.lightweightPages;
        geometryResults = ejected.geometryResults;
        allClassificationResults = ejected.allClassificationResults;
        if (ejected.allPagesOcrData) {
            allPagesOcrData = ejected.allPagesOcrData;
        }
        if (ejected.pageDimensionsMap) {
            pageDimensionsMap = ejected.pageDimensionsMap;
        }
        const rescuedImagesForParse = ejected.rescuedImages;
        if (rescuedImagesForParse.length > 0) {
            pagesEjected = true;
            hasUploadedMarkingScheme = true;
        }
        if (rescuedImagesForParse.length > 0 && deferredSchemePdfFiles.length === 0) {
            const previousSchemePromise = schemeParserPromise;
            schemeParserPromise = (async () => {
                const prev = await previousSchemePromise.catch(() => null);
                if (prev && Object.keys(prev).length > 0) return prev;
                const parsedRes = await parseUploadedMarkScheme({
                    pdfFiles: [],
                    schemeImages: interceptedSchemeImages,
                    usageTracker,
                    userId,
                    sessionId: options.sessionId || submissionId,
                    ctxForArtifacts: ctx,
                    maxRasterPages: MAX_RAW_COMBINED_PAGES,
                    maxPagesErrorMessage: getPageLimitErrorMessage,
                    rasterDensity: 120,
                    targetQuestionNumbers: Array.from(
                        new Set((individualQuestions || []).map(q => String(q?.questionNumber || '').trim()).filter(Boolean))
                    ),
                    allowScopedSlicing: false,
                    logPrefix: '[POST-OCR-SCHEME-PARSER]'
                });
                return parsedRes.parsedScheme && Object.keys(parsedRes.parsedScheme).length > 0
                    ? parsedRes.parsedScheme
                    : null;
            })();
            schemeParserPromise.catch(() => {});
        }
    }

    // Backfill the globalQuestionText that we now have from the completed Classification pass
    allPagesOcrData.forEach(ocr => {
         ocr.classificationText = globalQuestionText;
    });

    // [DEBUG] Verify Data Integrity immediately after OCR
    if (allPagesOcrData.length > 1) {
        const page1Data = allPagesOcrData[1]?.ocrData;
        if (page1Data?.mathBlocks?.length) {
            // NOTE: OCR 'isHandwritten' flags are unreliable. 
            // We pass all blocks to ensure no data loss and let AI determine context.
            const sample = page1Data.mathBlocks.find(b => (b as any).isHandwritten || !b.isPrinted) || page1Data.mathBlocks[0];
            /*
            console.log(`[PIPELINE DEBUG] Page 1 OCR Data Check:`);
            console.log(`   - Total Blocks: ${page1Data.mathBlocks.length}`);
            console.log(`   - Sample HW Block Check:`, JSON.stringify({
                text: (sample.mathpixLatex || sample.googleVisionText || '').substring(0, 20),
                hasCoords: !!sample.coordinates,
                coords: sample.coordinates
            }));
            */
        } else {
            // console.log(`[PIPELINE DEBUG] Page 1 OCR Data has NO mathBlocks!`);
        }
    }

    // Aggregate Mathpix calls from OCR results
    // Mathpix calls are now automatically tracked by UsageTracker via recordMathpix()
    // No need to manually sum totalMathpixCalls

    progressCallback(createProgressData(3, 'OCR & Classification complete.', MULTI_IMAGE_STEPS));
    // ========================== END: IMPLEMENT STAGE 2 ==========================

    Object.assign(ctx, {
        actualModel, totalLLMTokens, questionOnlyResult, inputMarkingScheme, inputMarkingSchemeCameFromDb,
        hasUploadedMarkingScheme,
        standardizedPages, lightweightPages, geometryResults, interceptedSchemeImages, interceptedSchemeMeta,
        pagesEjected, allPagesOcrData, pageDimensionsMap,
        geoSubjectVote, geoPaperCodeHint, uploadedFileNames, subjectProfile, markingScope,
        allClassificationResults, subjectGate, questionOnlyPages, questionOnlyClassificationResults,
        allQuestions, hasAnyStudentWork, hasMixedContent, classificationResult, globalQuestionText,
        isQuestionMode, isMixedContent, validatedCustomHint, effectiveExamPaperHint, coverMeta, individualQuestions,
        hasGeometryUnofficialFlag, preResolvedOrchestrationResult, schemeParserPromise, examinerReportParserPromise
    });
    return {};
}
