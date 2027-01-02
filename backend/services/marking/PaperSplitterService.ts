import type { StandardizedPage, PageOcrResult } from '../../types/markingRouter.js';
import type { GeometryAnalysisResult } from './ImageGeometryService.js';
import type { QuestionResult } from '../../types/marking.js';
import { UserFacingError } from '../../utils/UserFacingError.js';
import { getScopedBaseQuestionNumber, mergeSubPartLabels } from '../../utils/TextNormalizationUtils.js';

export interface InterceptedSchemeImageMeta {
    imageData: string;
    sourceIndex?: number;
    rawPageIndex?: number;
    originalFileName?: string;
    paperCodeHint?: string;
    evidenceText?: string;
    detectedSubject?: string;
}

export interface PaperBucket {
    paperIndex: number;
    paperLabel: string;
    paperCodeHint?: string;
    subjectHint?: string;
    standardizedPages: StandardizedPage[];
    lightweightPages: StandardizedPage[];
    geometryResults: GeometryAnalysisResult[];
    interceptedSchemeImages: string[];
    deferredSchemePdfFiles: Express.Multer.File[];
    deferredExaminerReportPdfFiles?: Express.Multer.File[];
    bucketFiles?: Express.Multer.File[];
}

export interface SinglePaperCoreSubResult {
    paperIndex: number;
    paperLabel: string;
    sortedStandardizedPages: StandardizedPage[];
    updatedQuestionResults: QuestionResult[];
    classificationResult: any;
    allClassificationResults: any[];
    markingSchemesMap: Map<string, any>;
    reindexedDetectionResults: any[];
    finalAnnotatedOutput: string[];
    overallScore: number;
    totalPossibleScore: number;
    overallScoreText: string;
    allPagesOcrData: PageOcrResult[];
    combinedQuestionResponses: any[];
    precomputedPerformanceSummaryPromise: Promise<{
        summary: string;
        durationMs: number;
        startTime: number;
    }>;
    subjectProfile: any;
}

function normalizePaperCode(code?: string): string {
    if (!code || typeof code !== 'string') return '';
    const trimmed = code.trim().toUpperCase().replace(/1M11/g, '1MA1');
    // Extract canonical exam code like 1MA1/1H, 8300/2F, 8461/1H, 8700/1, J560/04, etc.
    const match = trimmed.match(/\b([0-9A-Z]{4,6}\/[0-9A-Z]{1,3}|8700\/[12]|8300\/[123][FH]?|1MA1\/[123][FH]?|J560\/0[1-6]|J351\/0[12]|1EN0\/0[12])\b/);
    if (match) return match[1];
    // Or "PAPER 1", "PAPER 2", "PAPER 3"
    const paperNum = trimmed.match(/\bPAPER\s*([1234])\b/);
    if (paperNum) return `PAPER_${paperNum[1]}`;
    return '';
}

function extractPaperCodeFromFilename(fileName?: string): string {
    if (!fileName || typeof fileName !== 'string') return '';
    const normalized = fileName.replace(/1m11/ig, '1MA1');
    const match = normalized.match(/(?:^|[^a-z0-9]|edexcel|aqa|ocr|wjec|eduqas|cie)(1ma1|8300|8700|8702|8461|8462|8463|8464|j560|j351|9ma0|wma1[1-4]|wma0[1-3]|wme0[1-3]|wst0[1-3]|wfm0[1-3]|wdm11|wdm01|1bi0|1ch0|1ph0|1en0|1et0|1sc0)[-_\/ ]([0-9]{1,2}[a-z]?|[a-z][0-9]{1,2})\b/i);
    if (match) {
        return `${match[1].toUpperCase()}/${match[2].toUpperCase()}`;
    }
    return '';
}

function extractPaperToken(raw?: string): string {
    if (!raw || typeof raw !== 'string') return '';
    const code = extractPaperCodeFromFilename(raw) || normalizePaperCode(raw);
    if (code) {
        if (code.includes('/')) {
            return code.split('/')[1].toUpperCase();
        }
        if (code.startsWith('PAPER_')) {
            return code.slice('PAPER_'.length);
        }
    }
    const paperMatch = raw.match(/(?:^|[^a-z0-9])paper[-_\s]*([1-4][fh]?)\b/i);
    if (paperMatch) return paperMatch[1].toUpperCase();
    const pMatch = raw.match(/(?:^|[^a-z0-9])p([1-4][fh]?)(?:[-_\s.]|$)/i);
    if (pMatch) return pMatch[1].toUpperCase();
    return '';
}

function getPaperTokenSortOrder(paperToken?: string, paperCodeHint?: string): number {
    const candidates = [paperToken];
    if (paperCodeHint) {
        if (paperCodeHint.includes('/')) {
            candidates.push(paperCodeHint.split('/')[1]);
        } else if (paperCodeHint.toUpperCase().startsWith('PAPER_')) {
            candidates.push(paperCodeHint.slice('PAPER_'.length));
        } else {
            candidates.push(paperCodeHint);
        }
    }
    for (const c of candidates) {
        if (!c) continue;
        const m = String(c).trim().match(/^0*([1-9])(?:[A-Za-z]|$)/);
        if (m) {
            return parseInt(m[1], 10);
        }
    }
    return Infinity;
}

function paperTokensMatch(a?: string, b?: string): boolean {
    if (!a || !b) return false;
    const ua = a.toUpperCase();
    const ub = b.toUpperCase();
    if (ua === ub) return true;
    const tierA = ua.match(/[FH]$/)?.[0] || '';
    const tierB = ub.match(/[FH]$/)?.[0] || '';
    if (tierA && tierB && tierA !== tierB) return false;
    const numA = ua.replace(/[FH]$/, '').replace(/^0+/, '');
    const numB = ub.replace(/[FH]$/, '').replace(/^0+/, '');
    return Boolean(numA && numB && numA === numB);
}

function getEffectivePageSubject(geo?: GeometryAnalysisResult): string {
    if (!geo) return 'MATHS';
    if (geo.detected_subject === 'UNSUPPORTED_SUBJECT' && geo.unsupported_subject_name) {
        return geo.unsupported_subject_name.trim().toUpperCase();
    }
    if (geo.detected_subject === 'ENGLISH_LITERATURE') return 'ENGLISH_LITERATURE';
    if (geo.detected_subject === 'ENGLISH_LANGUAGE') return 'ENGLISH_LANGUAGE';
    return 'MATHS';
}

function extractSubjectHintFromFilename(fileName?: string): string {
    if (!fileName || typeof fileName !== 'string') return '';
    const m = fileName.match(
        /(?:^|[^a-z])(biology|chemistry|physics|math(?:ematics)?|english(?:\s*[-_]?\s*(?:lit(?:erature)?|lang(?:uage)?))?|computer[-_\s]*science|economics|psychology|geography|history|business)(?:[^a-z]|$)/i
    );
    if (!m) return '';
    const token = m[1].toLowerCase().replace(/[-_\s]+/g, ' ').trim();
    if (token === 'math' || token === 'mathematics') return 'MATHS';
    if (token.startsWith('english')) {
        return /\blit(?:erature)?\b/.test(token) ? 'ENGLISH_LITERATURE' : 'ENGLISH_LANGUAGE';
    }
    return token.toUpperCase();
}

function getMajoritySubjectHint(geo: GeometryAnalysisResult[]): string {
    const counts = new Map<string, number>();
    geo.forEach(g => {
        const s = getEffectivePageSubject(g);
        counts.set(s, (counts.get(s) || 0) + 1);
    });
    let best = 'MATHS';
    let bestCount = 0;
    counts.forEach((cnt, s) => {
        if (cnt > bestCount) {
            bestCount = cnt;
            best = s;
        }
    });
    return best;
}

function normalizeBoard(raw?: string): string {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (s.includes('edexcel') || s.includes('pearson')) return 'EDEXCEL';
    if (s.includes('aqa')) return 'AQA';
    if (s.includes('ocr')) return 'OCR';
    if (s.includes('wjec') || s.includes('eduqas')) return 'WJEC';
    if (s.includes('cambridge') || s.includes('cie') || s.includes('caie')) return 'CIE';
    return s.toUpperCase();
}

function normalizeSeries(raw?: string): string {
    const s = String(raw || '').trim();
    if (!s) return '';
    const yearMatch = s.match(/\b(20\d{2}|19\d{2})\b/);
    const year = yearMatch ? yearMatch[1] : '';
    let sitting = '';
    if (/\b(nov(?:ember)?|autumn|winter)\b/i.test(s)) sitting = 'NOV';
    else if (/\b(may|jun(?:e)?|summer)\b/i.test(s)) sitting = 'JUN';
    else if (/\b(jan(?:uary)?)\b/i.test(s)) sitting = 'JAN';
    else if (/\b(mar(?:ch)?)\b/i.test(s)) sitting = 'MAR';
    else if (/\b(spec(?:imen)?|sample)\b/i.test(s)) sitting = 'SPECIMEN';
    if (sitting && year) return `${sitting}-${year}`;
    if (year) return `YEAR-${year}`;
    return s.toUpperCase();
}

function normalizeTier(tierRaw?: string, codeRaw?: string): string {
    const t = String(tierRaw || '').trim();
    if (/\b(higher|^h$)\b/i.test(t)) return 'HIGHER';
    if (/\b(foundation|^f$)\b/i.test(t)) return 'FOUNDATION';
    const c = String(codeRaw || '').trim();
    if (/(?:\/|-|\s|\d)H$/i.test(c)) return 'HIGHER';
    if (/(?:\/|-|\s|\d)F$/i.test(c)) return 'FOUNDATION';
    return t.toUpperCase();
}

function resolveBucketCodeHint(pages: StandardizedPage[], geo: GeometryAnalysisResult[]): string {
    const coverCode = geo
        .filter(g => g?.is_cover_page)
        .map(g => normalizePaperCode(g?.paper_code_hint))
        .find(Boolean);
    if (coverCode) return coverCode;

    const fileCode = pages.map(p => extractPaperCodeFromFilename(p?.originalFileName)).find(Boolean);
    if (fileCode) return fileCode;

    const counts = new Map<string, number>();
    geo.forEach(g => {
        const c = normalizePaperCode(g?.paper_code_hint);
        if (c) counts.set(c, (counts.get(c) || 0) + 1);
    });
    let bestCode = '';
    let bestCount = 0;
    counts.forEach((cnt, code) => {
        if (cnt >= 2 && cnt > bestCount) {
            bestCount = cnt;
            bestCode = code;
        }
    });
    return bestCode;
}

const STEM_STOP_WORDS = new Set([
    'the', 'and', 'for', 'that', 'with', 'from', 'this', 'are',
    'work', 'out', 'find', 'write', 'down', 'give', 'your', 'answer',
    'show', 'diagram', 'shows', 'figure', 'table', 'below', 'marks', 'mark'
]);

function collectStudentWorkText(node: any): string {
    if (!node || typeof node !== 'object') return '';
    const parts: string[] = [];
    if (typeof node.studentWork === 'string') {
        parts.push(node.studentWork);
    }
    if (Array.isArray(node.studentWorkLines)) {
        for (const line of node.studentWorkLines) {
            if (typeof line === 'string') {
                parts.push(line);
            } else if (line && typeof line.text === 'string') {
                parts.push(line.text);
            }
        }
    }
    if (Array.isArray(node.subQuestions)) {
        for (const sq of node.subQuestions) {
            const nested = collectStudentWorkText(sq);
            if (nested) parts.push(nested);
        }
    }
    return parts.join(' ');
}

function isOpeningQuestionStemOnPage(q: any): string {
    const qNumStr = String(q?.questionNumber ?? '').trim();
    const baseMatch = qNumStr.match(/^(\d+)/);
    if (!baseMatch) return '';

    const trailingPart = qNumStr.slice(baseMatch[0].length).replace(/[().\s]/g, '').toLowerCase();
    if (trailingPart && trailingPart !== 'a' && trailingPart !== 'i' && trailingPart !== 'ai') {
        return '';
    }

    if (Array.isArray(q?.subQuestions) && q.subQuestions.length > 0) {
        const firstSub = q.subQuestions[0];
        const firstSubPart = String(firstSub?.part || '').replace(/[()\s.]/g, '').toLowerCase();
        const firstNested = Array.isArray(firstSub?.subQuestions) && firstSub.subQuestions.length > 0
            ? firstSub.subQuestions[0]
            : undefined;
        const firstNestedPart = firstNested
            ? String(firstNested?.part || '').replace(/[()\s.]/g, '').toLowerCase()
            : '';
        const effectiveFirstPart = firstNestedPart
            ? mergeSubPartLabels(firstSubPart, firstNestedPart).toLowerCase()
            : firstSubPart;
        if (effectiveFirstPart !== '' && !['a', 'i', '1', 'ai'].includes(effectiveFirstPart)) {
            return '';
        }
    }

    const cleanField = (val: any): string => {
        const s = String(val ?? '').trim();
        return s === 'null' || s === 'undefined' ? '' : s;
    };
    const mainRaw = cleanField(q?.text) || cleanField(q?.questionText);
    const firstSub = Array.isArray(q?.subQuestions) && q.subQuestions.length > 0 ? q.subQuestions[0] : undefined;
    const firstNestedSub = Array.isArray(firstSub?.subQuestions) && firstSub.subQuestions.length > 0 ? firstSub.subQuestions[0] : undefined;
    const firstSubRaw =
        cleanField(firstSub?.text) ||
        cleanField(firstSub?.questionText) ||
        cleanField(firstNestedSub?.text) ||
        cleanField(firstNestedSub?.questionText);
    const combinedRaw = [mainRaw, firstSubRaw].filter(Boolean).join(' ').trim();
    if (!combinedRaw) return '';

    if (
        /(?:\b(?:question|q)\s*\d*[a-z0-9().\s]*continued\b|\b\d+\s*\(\s*continued\s*\)|\(\s*continued\s*\))/i.test(combinedRaw) ||
        /^\s*(?:\(?[b-z]\)|\((?:ii+|iv|v|vi+|[2-9])\)|(?:ii+|iv|v|vi+|[2-9])\))/i.test(combinedRaw) ||
        (/^\s*[a-z]/.test(combinedRaw) && !/^\s*[a-z](?:\([a-z0-9,\s]+\))?\s*=/.test(combinedRaw))
    ) {
        return '';
    }

    const rawText = combinedRaw
        .replace(/turn over/gi, ' ')
        .replace(/leave blank/gi, ' ')
        .replace(/do not write in this area/gi, ' ')
        .replace(/total for question[^\n]*marks/gi, ' ')
        .replace(/blank page/gi, ' ')
        .replace(/context:\s*based on[^\n]*/gi, ' ')
        .replace(/indicate which question you are answering[^\n.]*\.?/gi, ' ')
        .replace(/if you change your mind[^\n.]*\.?/gi, ' ')
        .replace(/chosen question number[^\n]*/gi, ' ')
        .replace(/write your answers? (?:here|in the spaces? provided)[^\n.]*\.?/gi, ' ')
        .replace(/put a cross in (?:the|one) box[^\n.]*\.?/gi, ' ')
        .replace(/answer\s+(?:one|two|three|four|any|all|\d+)\s+questions?\s+from\s+this\s+section[^\n.]*\.?/gi, ' ')
        .replace(/section\s+[a-z]\b[:.\-\s]*/gi, ' ')
        .replace(/if\s+you\s+change\s+your\s+mind[^\n.]*\.?/gi, ' ')
        .replace(/put\s+a\s+line\s+through\s+the\s+box[^\n.]*\.?/gi, ' ')
        .trim();

    if (rawText.length < 20) return '';

    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const studentWorkText = collectStudentWorkText(q);
    const normStem = norm(rawText);
    const normWork = norm(studentWorkText);
    if (normStem.length >= 10 && normWork.includes(normStem.slice(0, 35))) {
        return '';
    }

    return rawText;
}

function tokenizeQuestionStem(stem: string): Set<string> {
    const tokens = new Set<string>();
    const matches = stem.toLowerCase().match(/[a-z0-9]+/g) || [];
    for (const tok of matches) {
        if (/^\d+$/.test(tok)) {
            tokens.add(tok);
        } else if (tok.length >= 3 && !STEM_STOP_WORDS.has(tok)) {
            tokens.add(tok);
        }
    }
    return tokens;
}

function getValidPastPaperMatch(sub: SinglePaperCoreSubResult): any | null {
    const valid = (sub.reindexedDetectionResults || []).find((r: any) => {
        const m = r?.detectionResult?.match;
        return r?.detectionResult?.found &&
            m &&
            !m.isGeneric &&
            m.paperCode &&
            m.paperCode !== 'Generic Question' &&
            m.board &&
            m.board !== 'Unknown' &&
            m.board !== 'N/A';
    });
    return valid?.detectionResult?.match || null;
}

function stripLeadingBaseQ(raw: string, baseQ: string): string {
    const trimmed = String(raw || '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
    if (baseQ && trimmed.startsWith(baseQ) && trimmed.length > baseQ.length) {
        const nextChar = trimmed[baseQ.length];
        // Only strip baseQ when followed by a separator or letter (not when clean === baseQ or another digit)
        if (/[^0-9]/.test(nextChar)) {
            return trimmed.slice(baseQ.length).toLowerCase().replace(/[().\s]/g, '');
        }
    }
    return trimmed.toLowerCase().replace(/[().\s]/g, '');
}

function extractPageSubPartsForBase(qObj: any, baseQ: string): string[] {
    const subParts = new Set<string>();
    const rawQ = String(qObj?.questionNumber ?? '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
    if (baseQ && rawQ.startsWith(baseQ) && rawQ.length > baseQ.length) {
        const nextChar = rawQ[baseQ.length];
        if (/[^0-9]/.test(nextChar)) {
            const trailing = rawQ.slice(baseQ.length).toLowerCase().replace(/[().\s]/g, '');
            if (trailing) subParts.add(trailing);
        }
    }

    if (Array.isArray(qObj?.subQuestions)) {
        for (const sq of qObj.subQuestions) {
            const rawPart = typeof sq === 'string'
                ? sq
                : String(sq?.part || sq?.subQuestion || sq?.q || sq?.id || '');
            const cleanRaw = rawPart.trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '').toLowerCase().replace(/[().\s]/g, '');
            if (!cleanRaw || (baseQ && cleanRaw === baseQ)) continue;
            const topPart = stripLeadingBaseQ(rawPart, baseQ);
            if (!topPart) continue;

            // Guard A: Inspect only top-level sq.subQuestions and combine topPart with its direct nested parts
            // (e.g. "a" + "ii" -> "aii") rather than flattening to "a" or recursing deeply (so (b)(i) -> "bi", not "i").
            if (typeof sq === 'object' && sq !== null && Array.isArray(sq.subQuestions) && sq.subQuestions.length > 0) {
                let addedNested = false;
                for (const nestedSq of sq.subQuestions) {
                    const nestedRaw = typeof nestedSq === 'string'
                        ? nestedSq
                        : String(nestedSq?.part || nestedSq?.subQuestion || nestedSq?.q || nestedSq?.id || '');
                    const nestedPart = stripLeadingBaseQ(nestedRaw, baseQ);
                    if (nestedPart) {
                        subParts.add(mergeSubPartLabels(topPart, nestedPart).toLowerCase());
                        addedNested = true;
                    }
                }
                if (!addedNested) {
                    subParts.add(topPart);
                }
            } else {
                subParts.add(topPart);
            }
        }
    }

    return Array.from(subParts);
}

function isOpeningSubPart(part: string): boolean {
    return part === 'a' || part === 'ai' || part === '1' || part === 'i';
}

function isNestedUnderPartA(part: string): boolean {
    return part === 'ai' || part === 'aii' || part === 'aiii' || part === 'aiv' ||
        part === 'i' || part === 'ii' || part === 'iii' || part === 'iv';
}

function isHierarchicalParentAndChildQNum(a: string, b: string, baseQ: string): boolean {
    if (a === b) return false;
    const isOneBareAndOneSub = (a === baseQ && b !== baseQ) || (b === baseQ && a !== baseQ);
    if (isOneBareAndOneSub) return true;
    const partA = a.startsWith(baseQ) ? a.slice(baseQ.length) : a;
    const partB = b.startsWith(baseQ) ? b.slice(baseQ.length) : b;
    if ((partA === 'a' && isNestedUnderPartA(partB)) || (partB === 'a' && isNestedUnderPartA(partA))) {
        return true;
    }
    return false;
}

function getPrimarySubLetterRank(part: string): number | null {
    if (!part) return null;
    const romanMap: Record<string, number> = {
        i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10
    };
    if (romanMap[part] !== undefined) {
        return romanMap[part];
    }
    if (/^[a-z]/.test(part)) {
        return part.charCodeAt(0) - 96;
    }
    if (/^\d+$/.test(part)) {
        return parseInt(part, 10);
    }
    return null;
}

export class PaperSplitterService {
    /**
     * Post-classification single-paper guard:
     * Rejects loose-image or combined-PDF uploads where >= 2 main question numbers
     * appear on different pages with completely different printed opening question stems,
     * or where opening sub-parts (e.g. 2(a) / 2(a)(i)) reset across multiple pages.
     */
    static assertSinglePaperClassification(
        allClassificationResults: Array<{ pageIndex: number; result?: any }>,
        options: {
            isPdf?: boolean;
            pageCount?: number;
            fileName?: string;
            isUserSelectedPageChunk?: boolean;
            hasUploadedMarkingScheme?: boolean;
            bypassDuplicateQuestionGuard?: boolean;
            sourceFileByPageIndex?: Map<number, string> | Record<number, string>;
            isVerifiedSingleExamPaper?: boolean;
        } = {}
    ): void {
        if (options.bypassDuplicateQuestionGuard) {
            console.log(`⏭️  [PAPER-SPLITTER] Bypassing duplicate-question guard (user requested "Mark Paper Anyway").`);
            return;
        }

        const getSourceFile = (pIdx: number): string => {
            if (!options.sourceFileByPageIndex) return '';
            if (options.sourceFileByPageIndex instanceof Map) {
                return String(options.sourceFileByPageIndex.get(pIdx) || '').trim().toLowerCase();
            }
            return String(options.sourceFileByPageIndex[pIdx] || '').trim().toLowerCase();
        };

        const stemsByBaseQ = new Map<string, Array<{ pageIndex: number; normalizedQNum: string; tokens: Set<string>; hasWork: boolean; sourceFile: string }>>();
        const subPartsByBaseQAndPage = new Map<
            string,
            Map<number, { subParts: Set<string>; hasOpeningStem: boolean; hasStudentWork: boolean; openingStemTokens: Set<string> }>
        >();
        const allSeenBaseQNumbers = new Set<string>();

        for (const entry of allClassificationResults || []) {
            const pageIndex = entry?.pageIndex;
            const questions = entry?.result?.questions;
            if (pageIndex === undefined || !Array.isArray(questions)) continue;

            for (const q of questions) {
                const rawQNum = String(q?.questionNumber ?? '').trim().replace(/^q/i, '');
                const baseQ = getScopedBaseQuestionNumber(rawQNum);
                if (!baseQ) continue;
                allSeenBaseQNumbers.add(baseQ);
                const normalizedQNum = rawQNum.toLowerCase().replace(/[().\s]/g, '').replace(/^0+(?=\d)/, '');

                // Collect sub-parts per (baseQ, pageIndex) — ALWAYS record even when sub-parts are empty
                // so cross-page bare stimulus pages (e.g., Q6 table p.15 -> Q6(a) p.16) are recognized.
                const extractedSubParts = extractPageSubPartsForBase(q, baseQ);
                const stem = isOpeningQuestionStemOnPage(q);
                const stemTokens = stem ? tokenizeQuestionStem(stem) : new Set<string>();
                const hasWork = collectStudentWorkText(q).trim().length > 0;
                if (!subPartsByBaseQAndPage.has(baseQ)) {
                    subPartsByBaseQAndPage.set(baseQ, new Map());
                }
                const pageMap = subPartsByBaseQAndPage.get(baseQ)!;
                const existingPageInfo = pageMap.get(pageIndex) || {
                    subParts: new Set<string>(),
                    hasOpeningStem: false,
                    hasStudentWork: false,
                    openingStemTokens: new Set<string>()
                };
                for (const sp of extractedSubParts) {
                    existingPageInfo.subParts.add(sp);
                }
                if (stem.length >= 20) {
                    existingPageInfo.hasOpeningStem = true;
                    stemTokens.forEach(t => existingPageInfo.openingStemTokens.add(t));
                }
                if (hasWork) {
                    existingPageInfo.hasStudentWork = true;
                }
                pageMap.set(pageIndex, existingPageInfo);

                if (!stem) continue;

                const tokens = stemTokens;
                if (tokens.size < 4) continue;

                const list = stemsByBaseQ.get(baseQ) || [];
                list.push({ pageIndex, normalizedQNum, tokens, hasWork, sourceFile: getSourceFile(pageIndex) });
                stemsByBaseQ.set(baseQ, list);
            }
        }

        // Normalize bare Roman sub-parts (e.g. "i", "ii") to carry forward a preceding non-"a" parent letter
        // ("b".."h") on the same or earlier page when there is no intervening "a" reset.
        // Example: Q4(b) on p.8 -> Q4(i) on p.9 becomes "bi" (continuation of 4(b), NOT a new Q4 opening stem).
        const isBareRomanPart = (p: string) => /^(?:i{1,3}|iv|vi{0,3}|ix|x)$/.test(p);
        subPartsByBaseQAndPage.forEach((pageMap) => {
            const sortedEntries = Array.from(pageMap.entries()).sort((a, b) => a[0] - b[0]);
            let lastNonALetter: string | null = null;
            for (const [, info] of sortedEntries) {
                const rawParts = Array.from(info.subParts);
                const hasPartA = rawParts.some(p => p === 'a' || /^a(?:i{1,3}|iv|vi{0,3}|ix|x)$/.test(p));
                if (hasPartA) {
                    lastNonALetter = null;
                    continue;
                }
                const pageNonALetters = rawParts
                    .filter(p => /^[b-h](?:i{1,3}|iv|vi{0,3}|ix|x)?$/.test(p))
                    .map(p => p[0]);
                const effectiveParentLetter = pageNonALetters.length > 0
                    ? pageNonALetters[pageNonALetters.length - 1]
                    : lastNonALetter;
                if (effectiveParentLetter) {
                    const updated = new Set<string>();
                    for (const p of rawParts) {
                        if (isBareRomanPart(p)) {
                            updated.add(`${effectiveParentLetter}${p}`);
                        } else {
                            updated.add(p);
                        }
                    }
                    info.subParts = updated;
                }
                if (pageNonALetters.length > 0) {
                    lastNonALetter = pageNonALetters[pageNonALetters.length - 1];
                }
            }
        });

        const conflictingQuestionNumbers = new Set<string>();
        const samePageConflictingQuestionNumbers = new Set<string>();
        let hasRepeatedSingleQuestionConflict = false;

        stemsByBaseQ.forEach((entries, baseQ) => {
            let pairConflictCount = 0;
            for (let i = 0; i < entries.length; i++) {
                for (let j = i + 1; j < entries.length; j++) {
                    const samePage = entries[i].pageIndex === entries[j].pageIndex;
                    if (samePage && entries[i].normalizedQNum !== entries[j].normalizedQNum) {
                        // On the same page, Q1 (scenario stem) + Q1a (first sub-part) belong to the same question;
                        // only flag same-page duplicates when the exact same question number appears twice.
                        continue;
                    }
                    // Cross-page bare parent stem (e.g. "2" vs "2a") or parent sub-part vs nested child (e.g. "3a" vs "3ai"/"3i") belong to the same question
                    if (isHierarchicalParentAndChildQNum(entries[i].normalizedQNum, entries[j].normalizedQNum, baseQ)) {
                        continue;
                    }
                    // Also check subPartsByBaseQAndPage for hierarchical parent->child continuation across pages
                    // (when Classification outputs questionNumber: "3" on both Page N with part "a" and Page N+1 with part "i"/"ii")
                    if (!samePage) {
                        const pageMap = subPartsByBaseQAndPage.get(baseQ);
                        const partsI = Array.from(pageMap?.get(entries[i].pageIndex)?.subParts || []);
                        const partsJ = Array.from(pageMap?.get(entries[j].pageIndex)?.subParts || []);
                        // Cross-page bare parent stimulus page (no sub-parts, e.g., Q6 table p.15) -> sub-question page (e.g., Q6(a) p.16)
                        const isStimulusToSubParts =
                            (entries[i].pageIndex < entries[j].pageIndex && partsI.length === 0 && partsJ.length > 0) ||
                            (entries[j].pageIndex < entries[i].pageIndex && partsJ.length === 0 && partsI.length > 0);
                        if (isStimulusToSubParts) {
                            continue;
                        }
                        const isPageIParentAOnly = partsI.includes('a') && !partsI.some(isNestedUnderPartA);
                        const isPageJNestedA = partsJ.some(isNestedUnderPartA) && !partsJ.includes('a');
                        const isPageJParentAOnly = partsJ.includes('a') && !partsJ.some(isNestedUnderPartA);
                        const isPageINestedA = partsI.some(isNestedUnderPartA) && !partsI.includes('a');
                        if ((isPageIParentAOnly && isPageJNestedA) || (isPageJParentAOnly && isPageINestedA)) {
                            continue;
                        }
                        // Cross-file merged primary QP (blank prompt) vs separate student continuation answer PDF
                        if (
                            entries[i].sourceFile &&
                            entries[j].sourceFile &&
                            entries[i].sourceFile !== entries[j].sourceFile &&
                            (!entries[i].hasWork || !entries[j].hasWork)
                        ) {
                            continue;
                        }
                        // Checksum-verified single official exam paper: two blank pages (e.g. Section C overview vs lined answer booklet)
                        if (
                            options.isVerifiedSingleExamPaper === true &&
                            !entries[i].hasWork &&
                            !entries[j].hasWork
                        ) {
                            continue;
                        }
                    }

                    const tokensA = entries[i].tokens;
                    const tokensB = entries[j].tokens;
                    let intersectionSize = 0;
                    tokensA.forEach(t => {
                        if (tokensB.has(t)) intersectionSize++;
                    });
                    const overlap = intersectionSize / Math.min(tokensA.size, tokensB.size);
                    if (overlap < 0.30) {
                        conflictingQuestionNumbers.add(baseQ);
                        pairConflictCount++;
                        if (samePage) {
                            samePageConflictingQuestionNumbers.add(baseQ);
                        }
                    }
                }
            }
            if (entries.length >= 3 && pairConflictCount >= 2) {
                hasRepeatedSingleQuestionConflict = true;
            }
        });

        const subQuestionResetBaseNumbers = new Set<string>();
        subPartsByBaseQAndPage.forEach((pageMap, baseQ) => {
            const sortedPages = Array.from(pageMap.entries())
                .sort((a, b) => a[0] - b[0])
                .map(([pageIndex, info]) => ({
                    pageIndex,
                    subParts: Array.from(info.subParts),
                    hasOpeningStem: info.hasOpeningStem,
                    hasStudentWork: info.hasStudentWork,
                    openingStemTokens: info.openingStemTokens
                }));

            const pagesWithOpeningSubPart = sortedPages.filter(p => p.subParts.some(isOpeningSubPart));
            if (pagesWithOpeningSubPart.length < 2) {
                return;
            }

            // Out-of-order / continuation / hierarchical-child / reprinted-prompt guard:
            // 1. A genuine duplicate-question reset on part (a) / (i) / (1) must have a real printed
            //    opening stem (>= 20 chars, non-continuation) on the subsequent page.
            // 2. If the earlier page had parent part "a" (intro/diagram for 3(a) without nested "ai"/"i")
            //    and the subsequent page has nested Roman child parts ("ai"/"i", "aii"/"ii") without bare "a",
            //    that is hierarchical progression (3(a) intro -> 3(a)(i), 3(a)(ii)), NEVER a reset!
            // 3. Edexcel IAL / A-Level overview-page pattern: Page N lists all sub-parts (e.g. 12a-12e, no student work),
            //    and Page N+1 reprints the SAME 12(a) stem above the lined answer space — same question, NEVER a reset!
            const firstOpeningPage = pagesWithOpeningSubPart[0];
            const firstHasBareAWithoutNested =
                firstOpeningPage.subParts.includes('a') &&
                !firstOpeningPage.subParts.some(isNestedUnderPartA);

            const validSubsequentOpeningPages = pagesWithOpeningSubPart.slice(1).filter(p => {
                if (!p.hasOpeningStem) return false;
                const isHierarchicalRomanContinuationOfA =
                    firstHasBareAWithoutNested &&
                    !p.subParts.includes('a') &&
                    p.subParts.some(isNestedUnderPartA);
                if (isHierarchicalRomanContinuationOfA) {
                    return false;
                }
                // Check if subsequent page reprints the SAME opening stem (e.g. overview page -> answer page)
                if (firstOpeningPage.openingStemTokens.size >= 3 && p.openingStemTokens.size >= 3) {
                    let shared = 0;
                    p.openingStemTokens.forEach(t => {
                        if (firstOpeningPage.openingStemTokens.has(t)) shared++;
                    });
                    const overlap = shared / Math.min(firstOpeningPage.openingStemTokens.size, p.openingStemTokens.size);
                    if (overlap >= 0.30) {
                        return false;
                    }
                }
                // Cross-file merged continuation: blank prompt in primary QP -> student work in separate continuation PDF
                const firstSrc = getSourceFile(firstOpeningPage.pageIndex);
                const currSrc = getSourceFile(p.pageIndex);
                if (firstSrc && currSrc && firstSrc !== currSrc && !firstOpeningPage.hasStudentWork && p.hasStudentWork) {
                    return false;
                }
                // Adjacent question-only overview page (listing >= 2 sub-parts with no student work) -> immediate answer page for part (a)
                if (
                    p.pageIndex === firstOpeningPage.pageIndex + 1 &&
                    firstOpeningPage.subParts.length >= 2 &&
                    !firstOpeningPage.hasStudentWork &&
                    p.subParts.length === 1
                ) {
                    return false;
                }
                return true;
            });

            if (validSubsequentOpeningPages.length >= 1) {
                subQuestionResetBaseNumbers.add(baseQ);
            }
        });

        if (
            conflictingQuestionNumbers.size >= 2 ||
            samePageConflictingQuestionNumbers.size >= 2 ||
            hasRepeatedSingleQuestionConflict ||
            subQuestionResetBaseNumbers.size >= 1
        ) {
            const sortedConflicts = Array.from(
                new Set([...conflictingQuestionNumbers, ...subQuestionResetBaseNumbers])
            ).sort((a, b) => Number(a) - Number(b));

            // 🛡️ AUTO-PROCEED ON LOW-RISK CASES:
            // 1. Isolated single-question reset/conflict inside a multi-question sequential exam paper (>= 3 distinct base questions), OR
            // 2. BYOMS upload with an explicit marking scheme attached where only 1 question is flagged.
            const isIsolatedSingleQuestionInMultiQuestionPaper =
                sortedConflicts.length === 1 &&
                !hasRepeatedSingleQuestionConflict &&
                samePageConflictingQuestionNumbers.size < 2 &&
                (allSeenBaseQNumbers.size >= 3 || Boolean(options.hasUploadedMarkingScheme));

            if (isIsolatedSingleQuestionInMultiQuestionPaper) {
                console.log(
                    `🛡️ [PAPER-SPLITTER] Auto-proceeding past isolated single-question conflict on Q${sortedConflicts[0]} (distinctBaseQs=${allSeenBaseQNumbers.size}, hasUploadedMarkingScheme=${Boolean(options.hasUploadedMarkingScheme)}).`
                );
                return;
            }

            const sampleQs = sortedConflicts.slice(0, 5).map(q => `Q${q}`).join(', ');
            console.warn(
                `⚠️ [PAPER-SPLITTER] Conflicting question stems or sub-question resets detected on ${sortedConflicts.map(q => `Q${q}`).join(', ')} (isPdf=${Boolean(options.isPdf)}, pages=${options.pageCount ?? 'unknown'}, isUserSelectedPageChunk=${Boolean(options.isUserSelectedPageChunk)}).`
            );

            if (options.isPdf) {
                throw new UserFacingError({
                    code: 'COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED',
                    category: 'user_fixable',
                    shouldAlertAdmin: false,
                    userMessage:
                        `This PDF${options.fileName ? ` ("${options.fileName}")` : ''} contains **duplicate question numbers** (${sampleQs}) — such as a topic pack, compiled worksheet, or combined multi-paper PDF.\n\n` +
                        `**Duplicate question numbers are not currently supported.** Please upload a **single unique exam paper** (or upload each exam paper as a separate PDF file with unique question numbers).`,
                    technicalMessage: `Combined multi-paper / duplicate-question PDF rejected after classification: conflicting questions on Q${sortedConflicts.join(', Q')}.`
                });
            }

            throw new UserFacingError({
                code: 'MULTI_PAPER_LOOSE_IMAGES_NOT_SUPPORTED',
                category: 'user_fixable',
                shouldAlertAdmin: false,
                userMessage:
                    `Your upload contains **duplicate question numbers** (${sampleQs}) — such as a topic pack, compiled worksheet, or multiple exam papers.\n\n` +
                    `**Duplicate question numbers are not currently supported.** Please upload a **single unique exam paper** (1 paper at a time for loose images, or each exam paper as a separate PDF file).`,
                technicalMessage: `Multi-paper / duplicate-question loose image upload rejected after classification: conflicting questions on Q${sortedConflicts.join(', Q')}.`
            });
        }
    }

    /**
     * Async wrapper around synchronous `assertSinglePaperClassification` that adds a lightweight
     * `gemini-3.5-flash-lite` semantic tie-breaker on borderline conflicts (e.g. unusual worldwide
     * numbering, stimulus pages, reprinted prompts) so single exam papers never false-crash.
     */
    static async verifySinglePaperClassification(
        allClassificationResults: Array<{ pageIndex: number; result?: any }>,
        options: {
            isPdf?: boolean;
            pageCount?: number;
            fileName?: string;
            isUserSelectedPageChunk?: boolean;
            hasUploadedMarkingScheme?: boolean;
            bypassDuplicateQuestionGuard?: boolean;
            sourceFileByPageIndex?: Map<number, string> | Record<number, string>;
            isVerifiedSingleExamPaper?: boolean;
            usageTracker?: any;
        } = {}
    ): Promise<void> {
        let syncError: UserFacingError;
        try {
            PaperSplitterService.assertSinglePaperClassification(allClassificationResults, options);
            return;
        } catch (err: any) {
            const isDupCode =
                err instanceof UserFacingError &&
                (err.code === 'COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED' ||
                    err.code === 'MULTI_PAPER_LOOSE_IMAGES_NOT_SUPPORTED');
            if (!isDupCode) throw err;
            syncError = err;
        }

        // Fast-reject unmistakable multi-paper base resets (e.g. Q1..Q4+ followed by Q1 again) when no MS is attached
        if (!options.hasUploadedMarkingScheme) {
            const seenMaxByPage: Array<{ pageIndex: number; baseNums: number[] }> = [];
            for (const entry of [...(allClassificationResults || [])].sort((a, b) => (a.pageIndex ?? 0) - (b.pageIndex ?? 0))) {
                const nums = (entry?.result?.questions || [])
                    .map((q: any) => Number(getScopedBaseQuestionNumber(String(q?.questionNumber ?? ''))))
                    .filter((n: number) => Number.isFinite(n) && n >= 1);
                if (nums.length > 0) seenMaxByPage.push({ pageIndex: entry.pageIndex, baseNums: nums });
            }
            let maxSeen = 0;
            let sawQ1 = false;
            let sawClearMultiPaperReset = false;
            for (const row of seenMaxByPage) {
                if (maxSeen >= 4 && sawQ1 && row.baseNums.includes(1)) {
                    sawClearMultiPaperReset = true;
                    break;
                }
                if (row.baseNums.includes(1)) sawQ1 = true;
                maxSeen = Math.max(maxSeen, ...row.baseNums);
            }
            if (sawClearMultiPaperReset) {
                throw syncError;
            }
        }

        const { ModelProvider } = await import('../../utils/ModelProvider.js');
        const textFn = ModelProvider.callGeminiText as any;
        const isTextMocked = Boolean(textFn?._isMockFunction || textFn?.mock);
        if (process.env.NODE_ENV === 'test' && !isTextMocked) {
            throw syncError;
        }

        // Build compact text digest of the page sequence + flagged question stems
        const getSourceFileLabel = (pIdx: number): string => {
            if (!options.sourceFileByPageIndex) return '';
            if (options.sourceFileByPageIndex instanceof Map) {
                return String(options.sourceFileByPageIndex.get(pIdx) || '').trim();
            }
            return String(options.sourceFileByPageIndex[pIdx] || '').trim();
        };
        const distinctSourceFiles = new Set<string>();
        for (const entry of allClassificationResults || []) {
            const sf = getSourceFileLabel(entry?.pageIndex);
            if (sf) distinctSourceFiles.add(sf.toLowerCase());
        }
        const includeSourceFileLabels = distinctSourceFiles.size > 1;

        const pageSummaries = [...(allClassificationResults || [])]
            .sort((a, b) => (a.pageIndex ?? 0) - (b.pageIndex ?? 0))
            .map(entry => {
                const qs = Array.isArray(entry?.result?.questions) ? entry.result.questions : [];
                if (qs.length === 0) return '';
                const sf = includeSourceFileLabels ? getSourceFileLabel(entry.pageIndex) : '';
                const items = qs.map((q: any) => {
                    const qn = String(q?.questionNumber ?? '').trim();
                    const parts = extractPageSubPartsForBase(q, getScopedBaseQuestionNumber(qn));
                    const workFlag = collectStudentWorkText(q).trim().length > 0 ? '[has-work]' : '[blank-prompt]';
                    const stemRaw = String(q?.text || q?.subQuestions?.[0]?.text || '')
                        .replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 140);
                    return `Q${qn}${parts.length > 0 ? `[${parts.join(',')}]` : ''} ${workFlag}${stemRaw ? `: "${stemRaw}"` : ''}`;
                });
                return `P${entry.pageIndex + 1}${sf ? ` [file=${sf}]` : ''}: ${items.join(' | ')}`;
            })
            .filter(Boolean)
            .slice(0, 40)
            .join('\n');

        const verifiedNote = options.isVerifiedSingleExamPaper
            ? 'Primary PDF passed single-paper checksum verification.\n'
            : '';

        try {
            const resp = await ModelProvider.callGeminiText(
                'You are an exam-structure verifier. Return JSON ONLY: {"isDuplicatePackOrMultiPaper":boolean,"reason":string}. ' +
                'Return true ONLY if the upload genuinely contains multiple exam papers, a topic pack, or duplicate unrelated questions sharing the same question number. ' +
                'Return false if it is ONE single exam paper — including: ' +
                '(1) a primary Question Paper PDF with blank/unanswered questions merged with a separate student continuation/typed answer PDF answering those questions (even if the student pasted or paraphrased a prompt), ' +
                '(2) optional-choice section overview pages followed by lined answer booklet pages for the same question numbers, ' +
                '(3) stimulus/table page -> sub-questions, (a) intro -> (a)(i)/(ii), (b) -> (i), reprinted prompt above answer lines, optional OR questions, or minor numbering/OCR quirks.',
                `Flagged guard message: ${syncError.message}\n${verifiedNote}\nDocument outline:\n${pageSummaries}`,
                'lite',
                true,
                options.usageTracker,
                'preFlight',
                'NONE'
            );
            const clean = String(resp?.content || '').replace(/```(?:json)?\s*|\s*```/gi, '').trim();
            const parsed = JSON.parse(clean);
            if (parsed && parsed.isDuplicatePackOrMultiPaper === false) {
                console.log(
                    `🛡️ [PAPER-SPLITTER-LLM] Tie-breaker cleared false duplicate alert (${syncError.message}) — reason: ${parsed.reason || 'single exam paper'}`
                );
                return;
            }
        } catch (llmErr) {
            console.warn('⚠️ [PAPER-SPLITTER-LLM] Tie-breaker call/parse failed; keeping original guard verdict:', llmErr);
        }

        throw syncError;
    }

    /**
     * Lightweight pre-gate duplicate-question guard for >50-page uploads:
     * Inspects sampled ClassificationMapper PageMap[] results (deduplicated by pageIndex)
     * before FREE_PAGE_LIMIT_EXCEEDED offers 25-page chunking buttons.
     */
    static assertNoDuplicateQuestionsInMapperResults(
        mapperPageResults: Array<{ pageIndex: number; flatQuestions?: string[]; category?: string }>,
        options: {
            isPdf?: boolean;
            pageCount?: number;
            fileName?: string;
            hasUploadedMarkingScheme?: boolean;
            bypassDuplicateQuestionGuard?: boolean;
        } = {}
    ): void {
        if (options.bypassDuplicateQuestionGuard) {
            return;
        }
        if (!Array.isArray(mapperPageResults) || mapperPageResults.length === 0) return;

        // Deduplicate by pageIndex so ClassificationMapper's internal 2-page overlap is never counted twice
        const dedupedByPage = new Map<number, Set<string>>();
        for (const p of mapperPageResults) {
            if (p?.pageIndex === undefined || p?.pageIndex === null) continue;
            if (p.category === 'frontPage' || p.category === 'metadata') continue;
            const flat = Array.isArray(p.flatQuestions) ? p.flatQuestions : [];
            if (flat.length === 0) continue;

            if (!dedupedByPage.has(p.pageIndex)) {
                dedupedByPage.set(p.pageIndex, new Set());
            }
            const set = dedupedByPage.get(p.pageIndex)!;
            for (const qLabel of flat) {
                const cleaned = String(qLabel || '').trim();
                if (cleaned) set.add(cleaned);
            }
        }

        const sortedPages = Array.from(dedupedByPage.entries()).sort((a, b) => a[0] - b[0]);
        if (sortedPages.length < 2) return;

        // Track opening sub-parts per (baseQ, subPart) -> Set<pageIndex>
        const openingPagesByKey = new Map<string, { baseQ: string; pages: Set<number> }>();
        // Track base question resets (must have already appeared on an earlier page, with a higher baseQ seen in between)
        const firstSeenPageByBaseQ = new Map<string, number>();
        const maxNumSeenSinceFirst = new Map<string, number>();
        const resetBaseQs = new Set<string>();
        const allSeenBaseQNumbers = new Set<string>();

        for (const [pageIndex, labelSet] of sortedPages) {
            const baseQsOnPage = new Set<string>();

            for (const label of labelSet) {
                const raw = label.replace(/^q/i, '').replace(/^0+(?=\d)/, '');
                const m = raw.match(/^(\d+)(.*)$/);
                if (!m) continue;
                const baseQ = m[1].replace(/^0+(?=\d)/, '');
                const subPart = m[2].toLowerCase().replace(/[().\s]/g, '');

                baseQsOnPage.add(baseQ);
                allSeenBaseQNumbers.add(baseQ);

                // Guard B: Only treat "a", "ai", "1", or "i" (top-level Roman) as opening sub-parts
                if (subPart && isOpeningSubPart(subPart)) {
                    const key = `${baseQ}:${subPart}`;
                    if (!openingPagesByKey.has(key)) {
                        openingPagesByKey.set(key, { baseQ, pages: new Set() });
                    }
                    openingPagesByKey.get(key)!.pages.add(pageIndex);
                }
            }

            const baseNumsOnPage = Array.from(baseQsOnPage)
                .map(q => ({ baseQ: q, num: Number(q) }))
                .filter(item => Number.isFinite(item.num) && item.num >= 1);

            const maxOnThisPage = baseNumsOnPage.reduce((mx, item) => Math.max(mx, item.num), 0);

            // Check if any baseQ on this page already appeared on an earlier page AND had a higher question on an earlier intermediate page
            for (const { baseQ, num } of baseNumsOnPage) {
                const firstPage = firstSeenPageByBaseQ.get(baseQ);
                if (firstPage !== undefined && firstPage < pageIndex) {
                    const maxAfterFirst = maxNumSeenSinceFirst.get(baseQ) ?? num;
                    if (maxAfterFirst > num) {
                        resetBaseQs.add(baseQ);
                    }
                } else if (firstPage === undefined) {
                    firstSeenPageByBaseQ.set(baseQ, pageIndex);
                    maxNumSeenSinceFirst.set(baseQ, Math.max(num, maxOnThisPage));
                }
            }

            // Update maxNumSeenSinceFirst for all previously seen baseQs AFTER checking resets on this page
            firstSeenPageByBaseQ.forEach((firstPageIdx, prevBaseQ) => {
                if (firstPageIdx < pageIndex) {
                    const prevMax = maxNumSeenSinceFirst.get(prevBaseQ) ?? Number(prevBaseQ);
                    if (maxOnThisPage > prevMax) {
                        maxNumSeenSinceFirst.set(prevBaseQ, maxOnThisPage);
                    }
                }
            });
        }

        const openingResetBaseQs = new Set<string>();
        openingPagesByKey.forEach(({ baseQ, pages }) => {
            if (pages.size >= 2) {
                openingResetBaseQs.add(baseQ);
            }
        });

        const hasDownwardReset = resetBaseQs.size >= 2 && (resetBaseQs.has('1') || resetBaseQs.has('2'));
        if (openingResetBaseQs.size >= 1 || hasDownwardReset) {
            const conflictList = Array.from(new Set([...openingResetBaseQs, ...resetBaseQs]))
                .sort((a, b) => Number(a) - Number(b));

            const isIsolatedSingleQuestionInMultiQuestionPaper =
                conflictList.length === 1 &&
                !hasDownwardReset &&
                (allSeenBaseQNumbers.size >= 3 || Boolean(options.hasUploadedMarkingScheme));

            if (isIsolatedSingleQuestionInMultiQuestionPaper) {
                console.log(
                    `🛡️ [MAPPER-PRECHECK] Auto-proceeding past isolated single-question reset on Q${conflictList[0]} (distinctBaseQs=${allSeenBaseQNumbers.size}, hasUploadedMarkingScheme=${Boolean(options.hasUploadedMarkingScheme)}).`
                );
                return;
            }

            const sampleQs = conflictList.slice(0, 5).map(q => `Q${q}`).join(', ');
            console.warn(
                `⚠️ [MAPPER-PRECHECK] Duplicate question numbers / sub-question resets detected on ${conflictList.map(q => `Q${q}`).join(', ')} (isPdf=${Boolean(options.isPdf)}, pages=${options.pageCount ?? 'unknown'}).`
            );

            if (options.isPdf) {
                throw new UserFacingError({
                    code: 'COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED',
                    category: 'user_fixable',
                    shouldAlertAdmin: false,
                    userMessage:
                        `This PDF${options.fileName ? ` ("${options.fileName}")` : ''} contains **duplicate question numbers** (${sampleQs}) — such as a topic pack, compiled worksheet, or combined multi-paper PDF.\n\n` +
                        `**Duplicate question numbers are not currently supported.** Please upload a **single unique exam paper** (or upload each exam paper as a separate PDF file with unique question numbers).`,
                    technicalMessage: `Combined multi-paper / duplicate-question PDF rejected in >50-page mapper pre-check: conflicting questions on Q${conflictList.join(', Q')}.`
                });
            }

            throw new UserFacingError({
                code: 'MULTI_PAPER_LOOSE_IMAGES_NOT_SUPPORTED',
                category: 'user_fixable',
                shouldAlertAdmin: false,
                userMessage:
                    `Your upload contains **duplicate question numbers** (${sampleQs}) — such as a topic pack, compiled worksheet, or multiple exam papers.\n\n` +
                    `**Duplicate question numbers are not currently supported.** Please upload a **single unique exam paper** (1 paper at a time for loose images, or each exam paper as a separate PDF file).`,
                technicalMessage: `Multi-paper / duplicate-question loose image upload rejected in >50-page mapper pre-check: conflicting questions on Q${conflictList.join(', Q')}.`
            });
        }
    }

    /**
     * Deterministic multi-PDF paper splitter & 1-paper fast path.
     * - Single-paper uploads (1 PDF or loose images) return 1 bucket directly.
     * - Multi-paper uploads are supported ONLY as >=2 separate student PDFs.
     * - Mixed PDF+loose images are rejected deterministically.
     */
    static splitIntoPaperBuckets(params: {
        standardizedPages: StandardizedPage[];
        lightweightPages: StandardizedPage[];
        geometryResults: GeometryAnalysisResult[];
        interceptedSchemeImages: Array<string | InterceptedSchemeImageMeta>;
        deferredSchemePdfFiles: Express.Multer.File[];
        deferredExaminerReportPdfFiles?: Express.Multer.File[];
        files: Express.Multer.File[];
    }): PaperBucket[] {
        const {
            standardizedPages,
            lightweightPages,
            geometryResults,
            interceptedSchemeImages,
            deferredSchemePdfFiles,
            deferredExaminerReportPdfFiles = []
        } = params;

        const normalizedSchemes: InterceptedSchemeImageMeta[] = (interceptedSchemeImages || []).map(item =>
            typeof item === 'string' ? { imageData: item } : item
        );

        if (standardizedPages.length === 0) {
            return [{
                paperIndex: 0,
                paperLabel: 'Paper 1',
                standardizedPages,
                lightweightPages,
                geometryResults,
                interceptedSchemeImages: normalizedSchemes.map(s => s.imageData),
                deferredSchemePdfFiles,
                deferredExaminerReportPdfFiles,
                bucketFiles: params.files
            }];
        }

        // CRITICAL: geometryResults is 1:1 aligned with post-split standardizedPages[idx]
        const alignedGeo: GeometryAnalysisResult[] = standardizedPages.map((_, idx) => {
            return geometryResults[idx] || {
                is_acceptable_quality: true,
                needs_rotation: 0,
                is_two_page_spread: false,
                is_marking_scheme: false,
                is_supported_doc: true
            };
        });

        const isPdfPage = (p: StandardizedPage) =>
            /\.pdf$/i.test(p.originalFileName || '') && (p as any)._sourceIndex !== undefined;

        const studentPdfSourceIndices = Array.from(
            new Set(
                standardizedPages
                    .filter(isPdfPage)
                    .map(p => Number((p as any)._sourceIndex))
            )
        );
        const looseImagePages = standardizedPages.filter(p => !isPdfPage(p));

        // Allow 1 blank Reference Question Paper PDF (0 handwritten non-cover pages) paired with
        // handwritten loose answer images — handled downstream by SEPARATE-ANSWER DEMUX.
        const isSingleBlankReferencePdfWithHandwrittenImages = (() => {
            if (studentPdfSourceIndices.length !== 1 || looseImagePages.length === 0) return false;
            const pdfSrcIdx = studentPdfSourceIndices[0];
            let pdfPageCount = 0;
            let pdfHasHandwriting = false;
            let looseHasHandwriting = false;
            standardizedPages.forEach((p, idx) => {
                const g = alignedGeo[idx];
                if (isPdfPage(p) && Number((p as any)._sourceIndex) === pdfSrcIdx) {
                    pdfPageCount++;
                    if (g?.has_handwriting === true && !g?.is_cover_page) {
                        pdfHasHandwriting = true;
                    }
                } else if (!isPdfPage(p)) {
                    if (g?.has_handwriting === true) {
                        looseHasHandwriting = true;
                    }
                }
            });
            return pdfPageCount > 0 && !pdfHasHandwriting && looseHasHandwriting;
        })();

        // Guard C: Mixed student PDF(s) + loose student image(s)
        if (studentPdfSourceIndices.length >= 1 && looseImagePages.length > 0 && !isSingleBlankReferencePdfWithHandwrittenImages) {
            throw new UserFacingError({
                code: 'MIXED_MULTI_PAPER_UPLOAD_NOT_SUPPORTED',
                category: 'user_fixable',
                shouldAlertAdmin: false,
                userMessage:
                    `Mixing PDF exam papers and loose student answer images in the same upload is not supported.\n\n` +
                    `**How to fix:** Please upload each exam paper as its own PDF file, or upload 1 paper at a time.`,
                technicalMessage: `Mixed student PDF(s) (${studentPdfSourceIndices.length}) and loose student image(s) (${looseImagePages.length}) rejected.`
            });
        }
        if (isSingleBlankReferencePdfWithHandwrittenImages) {
            console.log(
                `📑 [PAPER-SPLITTER] Allowing 1 blank Reference Question Paper PDF + ${looseImagePages.length} handwritten loose answer image(s) in a single bucket for separate-answer stem harvesting.`
            );
        }

        // 1-Paper Zero-Regression Fast Path (0 or 1 student PDF)
        if (studentPdfSourceIndices.length <= 1) {
            const singleCode = resolveBucketCodeHint(standardizedPages, alignedGeo) || undefined;
            const singleSubj = getMajoritySubjectHint(alignedGeo);
            return [{
                paperIndex: 0,
                paperLabel: singleCode || 'Paper 1',
                paperCodeHint: singleCode,
                subjectHint: singleSubj,
                standardizedPages,
                lightweightPages,
                geometryResults: alignedGeo,
                interceptedSchemeImages: normalizedSchemes.map(s => s.imageData),
                deferredSchemePdfFiles,
                deferredExaminerReportPdfFiles,
                bucketFiles: params.files
            }];
        }

        // Deterministic Multi-PDF Bucketing (Strategy 1: >= 2 separate student PDFs)
        const bucketsBySource = new Map<number, {
            sourceIndex: number;
            std: StandardizedPage[];
            light: StandardizedPage[];
            geo: GeometryAnalysisResult[];
        }>();

        standardizedPages.forEach((p, idx) => {
            const srcIdx = Number((p as any)._sourceIndex);
            if (!bucketsBySource.has(srcIdx)) {
                bucketsBySource.set(srcIdx, { sourceIndex: srcIdx, std: [], light: [], geo: [] });
            }
            const entry = bucketsBySource.get(srcIdx)!;
            entry.std.push(p);
            entry.light.push(lightweightPages[idx]);
            entry.geo.push(alignedGeo[idx]);
        });

        const orderedEntries = studentPdfSourceIndices
            .map(srcIdx => bucketsBySource.get(srcIdx))
            .filter((v): v is NonNullable<typeof v> => Boolean(v && v.std.length > 0));

        // Single-Exam Reference QP PDF Handling (2 non-MS PDFs: 1 handwritten student PDF + 1 blank Reference QP PDF):
        // Users frequently attach the official blank Question Paper PDF alongside their child's completed exam script
        // (and mark scheme). Never split that into 2 student buckets (which breaks mark-scheme pairing and doubles page count).
        if (orderedEntries.length === 2) {
            const inspectPdfEntry = (entry: typeof orderedEntries[number]) => {
                const handwrittenPageCount = entry.geo.filter(
                    g => g?.has_handwriting === true && !g?.is_cover_page && !g?.is_marking_scheme
                ).length;
                const hasHandwriting = handwrittenPageCount > 0;
                const hwRatio = handwrittenPageCount / Math.max(1, entry.geo.length);
                const printedQuestionPages = entry.geo.filter(
                    g => g?.has_printed_questions === true && !g?.is_cover_page && !g?.is_marking_scheme && !g?.is_reference_insert
                ).length;
                const codeHint = resolveBucketCodeHint(entry.std, entry.geo) || '';
                const subjHint = getMajoritySubjectHint(entry.geo) || '';
                const yearHint =
                    entry.geo
                        .map(g => String(g?.exam_series || '').match(/\b(20\d{2})\b/)?.[1])
                        .find(Boolean) || '';
                const fileName = entry.std[0]?.originalFileName || 'document.pdf';
                return { entry, handwrittenPageCount, hasHandwriting, hwRatio, printedQuestionPages, codeHint, subjHint, yearHint, fileName };
            };

            const [infoA, infoB] = orderedEntries.map(inspectPdfEntry);
            const isCleanPair = (s: typeof infoA, b: typeof infoA) =>
                (s.hasHandwriting && !b.hasHandwriting) ||
                (s.hwRatio >= 0.5 && s.printedQuestionPages === 0 && b.printedQuestionPages >= 3 && b.handwrittenPageCount <= 2 && b.hwRatio <= 0.10);
            const studentInfo = isCleanPair(infoA, infoB)
                ? infoA
                : isCleanPair(infoB, infoA)
                    ? infoB
                    : null;
            const blankQpInfo = studentInfo === infoA ? infoB : studentInfo === infoB ? infoA : null;

            if (studentInfo && blankQpInfo && blankQpInfo.printedQuestionPages >= 1) {
                const hasConflictingCode = Boolean(
                    studentInfo.codeHint && blankQpInfo.codeHint && studentInfo.codeHint !== blankQpInfo.codeHint
                );
                const hasConflictingSubject = Boolean(
                    studentInfo.subjHint && blankQpInfo.subjHint && studentInfo.subjHint !== blankQpInfo.subjHint
                );
                const hasConflictingYear = Boolean(
                    studentInfo.yearHint && blankQpInfo.yearHint && studentInfo.yearHint !== blankQpInfo.yearHint
                );

                if (!hasConflictingCode && !hasConflictingSubject && !hasConflictingYear) {
                    const resolvedCode = studentInfo.codeHint || blankQpInfo.codeHint || undefined;
                    const resolvedSubj = studentInfo.subjHint || blankQpInfo.subjHint || undefined;

                    // Case 2A: Student PDF already contains printed exam questions + handwriting -> drop redundant blank QP PDF
                    if (studentInfo.printedQuestionPages >= 1) {
                        console.log(
                            `🧹 [PAPER-SPLITTER] Dropping redundant blank Reference Question Paper PDF "${blankQpInfo.fileName}" (${blankQpInfo.entry.std.length}p) — student PDF "${studentInfo.fileName}" (${studentInfo.entry.std.length}p) already contains printed questions + handwriting for the same exam.`
                        );
                        return [{
                            paperIndex: 0,
                            paperLabel: resolvedCode || 'Paper 1',
                            paperCodeHint: resolvedCode,
                            subjectHint: resolvedSubj,
                            standardizedPages: studentInfo.entry.std.map((p, i) => ({ ...p, pageIndex: i })),
                            lightweightPages: studentInfo.entry.light.map((p, i) => ({ ...p, pageIndex: i })),
                            geometryResults: studentInfo.entry.geo,
                            interceptedSchemeImages: normalizedSchemes.map(s => s.imageData),
                            deferredSchemePdfFiles,
                            deferredExaminerReportPdfFiles,
                            bucketFiles: params.files
                        }];
                    }

                    // Case 2B: Student PDF is handwritten answers-only (0 printed question pages) -> merge with blank QP PDF for stem harvesting
                    console.log(
                        `📑 [PAPER-SPLITTER] Merging 1 blank Reference Question Paper PDF "${blankQpInfo.fileName}" (${blankQpInfo.entry.std.length}p) + 1 handwritten answers-only PDF "${studentInfo.fileName}" (${studentInfo.entry.std.length}p) into a single bucket for separate-answer stem harvesting.`
                    );
                    const mergedStd = [...blankQpInfo.entry.std, ...studentInfo.entry.std].map((p, i) => ({ ...p, pageIndex: i }));
                    const mergedLight = [...blankQpInfo.entry.light, ...studentInfo.entry.light].map((p, i) => ({ ...p, pageIndex: i }));
                    const mergedGeo = [...blankQpInfo.entry.geo, ...studentInfo.entry.geo];
                    return [{
                        paperIndex: 0,
                        paperLabel: resolvedCode || 'Paper 1',
                        paperCodeHint: resolvedCode,
                        subjectHint: resolvedSubj,
                        standardizedPages: mergedStd,
                        lightweightPages: mergedLight,
                        geometryResults: mergedGeo,
                        interceptedSchemeImages: normalizedSchemes.map(s => s.imageData),
                        deferredSchemePdfFiles,
                        deferredExaminerReportPdfFiles,
                        bucketFiles: params.files
                    }];
                }
            }
        }

        // Identity-Based Multi-Document Continuation Merging:
        // When exactly 1 student PDF carries an explicit paper code or cover page and the remaining
        // student PDF(s) are uncoded continuation documents (e.g. typed essays in "Untitled document-6.pdf")
        // with no conflicting exam year/cover, merge them into a single exam bucket so a paired official
        // Mark Scheme PDF attaches cleanly instead of throwing AMBIGUOUS_MARK_SCHEME_PAIRING.
        if (orderedEntries.length >= 2) {
            const inspectedAll = orderedEntries.map((entry) => {
                const codeHint = resolveBucketCodeHint(entry.std, entry.geo) || '';
                const hasCoverPage = entry.geo.some((g) => g?.is_cover_page === true);
                const subjHint = getMajoritySubjectHint(entry.geo) || '';
                const yearHint =
                    entry.geo
                        .map((g) => String(g?.exam_series || '').match(/\b(20\d{2})\b/)?.[1])
                        .find(Boolean) || '';
                const fileName = entry.std[0]?.originalFileName || 'document.pdf';
                return { entry, codeHint, hasCoverPage, subjHint, yearHint, fileName };
            });

            const codedOrCover = inspectedAll.filter((info) => Boolean(info.codeHint) || info.hasCoverPage);
            const uncodedContinuations = inspectedAll.filter((info) => !info.codeHint && !info.hasCoverPage);

            if (codedOrCover.length === 1 && uncodedContinuations.length === inspectedAll.length - 1) {
                const primary = codedOrCover[0];
                const hasConflictingYear = uncodedContinuations.some(
                    (c) => Boolean(primary.yearHint && c.yearHint && primary.yearHint !== c.yearHint)
                );

                if (!hasConflictingYear) {
                    const orderedForMerge = [primary, ...uncodedContinuations];
                    const mergedStd = orderedForMerge
                        .flatMap((info) => info.entry.std)
                        .map((p, i) => ({ ...p, pageIndex: i }));
                    const mergedLight = orderedForMerge
                        .flatMap((info) => info.entry.light)
                        .map((p, i) => ({ ...p, pageIndex: i }));
                    const mergedGeo = orderedForMerge.flatMap((info) => info.entry.geo);
                    const continuationSourceIndices = new Set(
                        uncodedContinuations.map((c) => c.entry.sourceIndex)
                    );
                    const continuationNames = new Set(
                        uncodedContinuations.map((c) => c.fileName.toLowerCase())
                    );
                    // Prefer the full official MS PDF over partial embedded MS screenshots inside continuation PDFs
                    const retainedSchemeImages =
                        deferredSchemePdfFiles.length > 0
                            ? normalizedSchemes
                                  .filter((s) => {
                                      const fromContinuationSrc =
                                          s.sourceIndex !== undefined &&
                                          continuationSourceIndices.has(s.sourceIndex);
                                      const fromContinuationName =
                                          Boolean(s.originalFileName) &&
                                          continuationNames.has(String(s.originalFileName).toLowerCase());
                                      return !fromContinuationSrc && !fromContinuationName;
                                  })
                                  .map((s) => s.imageData)
                            : normalizedSchemes.map((s) => s.imageData);

                    console.log(
                        `📑 [PAPER-SPLITTER] Merged primary "${primary.fileName}" (${primary.codeHint || 'cover'}, ${primary.entry.std.length}p) + ${uncodedContinuations.length} uncoded continuation PDF(s) [${uncodedContinuations.map((c) => `${c.fileName} (${c.entry.std.length}p)`).join(', ')}] into 1 exam bucket` +
                            (deferredSchemePdfFiles.length > 0 && retainedSchemeImages.length < normalizedSchemes.length
                                ? ` (dropped ${normalizedSchemes.length - retainedSchemeImages.length} redundant partial MS screenshot(s) in favour of full MS PDF)`
                                : '') +
                            '.'
                    );

                    return [{
                        paperIndex: 0,
                        paperLabel: primary.codeHint || 'Paper 1',
                        paperCodeHint: primary.codeHint || undefined,
                        subjectHint: primary.subjHint || undefined,
                        standardizedPages: mergedStd,
                        lightweightPages: mergedLight,
                        geometryResults: mergedGeo,
                        interceptedSchemeImages: retainedSchemeImages,
                        deferredSchemePdfFiles,
                        deferredExaminerReportPdfFiles,
                        bucketFiles: params.files
                    }];
                }
            }
        }

        const builtBuckets = orderedEntries.map((entry, bIdx) => {
            const codeHint = resolveBucketCodeHint(entry.std, entry.geo) || undefined;
            const firstFileName = entry.std[0]?.originalFileName || '';
            const paperToken = extractPaperToken(codeHint || firstFileName);
            const subjHint = getMajoritySubjectHint(entry.geo);
            return {
                sourceIndex: entry.sourceIndex,
                originalUploadOrderIdx: bIdx,
                paperToken,
                paperSortOrder: getPaperTokenSortOrder(paperToken, codeHint),
                bucket: {
                    paperIndex: bIdx,
                    paperLabel: codeHint || `Paper ${bIdx + 1}`,
                    paperCodeHint: codeHint,
                    subjectHint: subjHint,
                    standardizedPages: entry.std.map((p, i) => ({ ...p, pageIndex: i })),
                    lightweightPages: entry.light.map((p, i) => ({ ...p, pageIndex: i })),
                    geometryResults: entry.geo,
                    interceptedSchemeImages: [] as string[],
                    deferredSchemePdfFiles: [] as Express.Multer.File[],
                    deferredExaminerReportPdfFiles: [] as Express.Multer.File[]
                } as PaperBucket
            };
        });

        // Canonical bucket sorting (e.g. 1H -> 2H -> 3H) regardless of OS file-picker selection order
        const finiteOrders = new Set(
            builtBuckets.map(b => b.paperSortOrder).filter(n => Number.isFinite(n))
        );
        if (finiteOrders.size >= 2) {
            builtBuckets.sort((a, b) => {
                const subjCmp = (a.bucket.subjectHint || '').localeCompare(b.bucket.subjectHint || '');
                if (subjCmp !== 0) return subjCmp;
                if (a.paperSortOrder !== b.paperSortOrder) return a.paperSortOrder - b.paperSortOrder;
                return a.originalUploadOrderIdx - b.originalUploadOrderIdx;
            });
            builtBuckets.forEach((b, idx) => {
                b.bucket.paperIndex = idx;
                if (!b.bucket.paperCodeHint) {
                    b.bucket.paperLabel = `Paper ${idx + 1}`;
                }
            });
        }

        const matchSchemeToUniqueBucket = (
            code: string,
            token: string,
            subjectHint: string
        ) => {
            const codeMatches = code
                ? builtBuckets.filter(b => b.bucket.paperCodeHint && b.bucket.paperCodeHint === code)
                : [];
            if (codeMatches.length === 1) {
                return codeMatches[0];
            }

            const tokenMatches = token
                ? builtBuckets.filter(b => paperTokensMatch(token, b.paperToken))
                : [];
            if (tokenMatches.length === 1) {
                return tokenMatches[0];
            }
            if (tokenMatches.length > 1 && subjectHint) {
                const narrowed = tokenMatches.filter(b => b.bucket.subjectHint === subjectHint);
                if (narrowed.length === 1) {
                    return narrowed[0];
                }
            }

            if (tokenMatches.length === 0 && subjectHint) {
                const subjMatches = builtBuckets.filter(b => b.bucket.subjectHint === subjectHint);
                if (subjMatches.length === 1) {
                    return subjMatches[0];
                }
            }

            return null;
        };

        // Pair Stage-2 interceptedSchemeImages to buckets
        const unmatchedStage2SchemeNames = new Set<string>();
        for (const item of normalizedSchemes) {
            if (item.sourceIndex !== undefined) {
                const bySrc = builtBuckets.find(b => b.sourceIndex === item.sourceIndex);
                if (bySrc) {
                    bySrc.bucket.interceptedSchemeImages.push(item.imageData);
                    continue;
                }
            }
            const contentSignal = [item.paperCodeHint, item.evidenceText].filter(Boolean).join(' ');
            const itemCode =
                extractPaperCodeFromFilename(contentSignal) ||
                normalizePaperCode(item.paperCodeHint) ||
                normalizePaperCode(item.evidenceText) ||
                extractPaperCodeFromFilename(item.originalFileName) ||
                normalizePaperCode(item.originalFileName);
            const itemToken =
                extractPaperToken(itemCode) ||
                extractPaperToken(contentSignal) ||
                extractPaperToken(item.originalFileName);
            const itemSubject =
                (item.detectedSubject && !/^(MATHS|UNKNOWN|UNSUPPORTED_SUBJECT)$/i.test(item.detectedSubject.trim())
                    ? item.detectedSubject.trim().toUpperCase()
                    : '') ||
                extractSubjectHintFromFilename(contentSignal) ||
                extractSubjectHintFromFilename(item.originalFileName);
            const matched = matchSchemeToUniqueBucket(itemCode, itemToken, itemSubject);
            if (matched) {
                matched.bucket.interceptedSchemeImages.push(item.imageData);
            } else {
                unmatchedStage2SchemeNames.add(item.originalFileName || 'markscheme');
            }
        }

        if (unmatchedStage2SchemeNames.size > 0) {
            const firstUnmatchedName = Array.from(unmatchedStage2SchemeNames)[0];
            throw new UserFacingError({
                code: 'AMBIGUOUS_MARK_SCHEME_PAIRING',
                category: 'user_fixable',
                shouldAlertAdmin: false,
                userMessage:
                    `Could not determine which paper the marking scheme "${firstUnmatchedName}" belongs to. ` +
                    `Please include the paper code in the marking scheme filename (e.g. 1MA1-1H-MS.pdf) or upload 1 paper + 1 marking scheme at a time.`,
                technicalMessage: `Ambiguous Stage-2 mark scheme pairing for "${firstUnmatchedName}" across ${builtBuckets.length} student PDFs.`
            });
        }

        // Pair deferredSchemePdfFiles to buckets (order-independent)
        const unmatchedSchemes: Array<{ msFile: Express.Multer.File; msCode: string; msToken: string; msSubject: string; originalIdx: number }> = [];
        let hasConflictingPositionalIdentity = false;

        deferredSchemePdfFiles.forEach((msFile, idx) => {
            const name = msFile?.originalname || '';
            const pdfHeaderText = typeof (msFile as any)?._pdfHeaderText === 'string' ? (msFile as any)._pdfHeaderText : '';
            let msCode =
                (pdfHeaderText ? (extractPaperCodeFromFilename(pdfHeaderText) || normalizePaperCode(pdfHeaderText)) : '') ||
                extractPaperCodeFromFilename(name) ||
                normalizePaperCode(name);
            let msToken =
                extractPaperToken(msCode) ||
                (pdfHeaderText ? extractPaperToken(pdfHeaderText) : '') ||
                extractPaperToken(name);
            const msSubject =
                (pdfHeaderText ? extractSubjectHintFromFilename(pdfHeaderText) : '') ||
                extractSubjectHintFromFilename(name);

            if (!msCode && !pdfHeaderText && msFile?.buffer) {
                const headerSample = msFile.buffer.toString('latin1', 0, Math.min(msFile.buffer.length, 65536));
                const headerCode = extractPaperCodeFromFilename(headerSample) || normalizePaperCode(headerSample);
                if (headerCode) {
                    msCode = headerCode;
                    if (!msToken) msToken = extractPaperToken(headerCode);
                }
            }

            const matched = matchSchemeToUniqueBucket(msCode, msToken, msSubject);
            if (matched) {
                matched.bucket.deferredSchemePdfFiles.push(msFile);
                return;
            }

            // Check if this scheme had an explicit identity that contradicts its positional bucket
            const positional = builtBuckets.find(b => b.originalUploadOrderIdx === idx);
            if ((msCode && (!positional || positional.bucket.paperCodeHint !== msCode)) ||
                (msToken && (!positional || !paperTokensMatch(msToken, positional.paperToken))) ||
                (msSubject && (!positional || positional.bucket.subjectHint !== msSubject))) {
                hasConflictingPositionalIdentity = true;
            }

            unmatchedSchemes.push({ msFile, msCode, msToken, msSubject, originalIdx: idx });
        });

        if (unmatchedSchemes.length > 0) {
            const canUsePositionalFallback =
                deferredSchemePdfFiles.length === builtBuckets.length &&
                !hasConflictingPositionalIdentity &&
                unmatchedSchemes.every(u => {
                    const target = builtBuckets.find(b => b.originalUploadOrderIdx === u.originalIdx);
                    return Boolean(target && target.bucket.deferredSchemePdfFiles.length === 0);
                });

            if (canUsePositionalFallback) {
                unmatchedSchemes.forEach(u => {
                    const target = builtBuckets.find(b => b.originalUploadOrderIdx === u.originalIdx);
                    if (target) {
                        target.bucket.deferredSchemePdfFiles.push(u.msFile);
                    }
                });
            } else {
                const firstUnmatched = unmatchedSchemes[0].msFile;
                throw new UserFacingError({
                    code: 'AMBIGUOUS_MARK_SCHEME_PAIRING',
                    category: 'user_fixable',
                    shouldAlertAdmin: false,
                    userMessage:
                        `Could not determine which paper the marking scheme "${firstUnmatched?.originalname || 'markscheme.pdf'}" belongs to. ` +
                        `Please include the paper code in the marking scheme filename (e.g. 1MA1-1H-MS.pdf) or upload 1 paper + 1 marking scheme at a time.`,
                    technicalMessage: `Ambiguous mark scheme pairing for "${firstUnmatched?.originalname}" across ${builtBuckets.length} student PDFs.`
                });
            }
        }

        // Soft-pair any deferred Examiner Report PDFs to matching buckets (never throws)
        deferredExaminerReportPdfFiles.forEach((erFile) => {
            const name = erFile?.originalname || '';
            const pdfHeaderText = typeof (erFile as any)?._pdfHeaderText === 'string' ? (erFile as any)._pdfHeaderText : '';
            const erCode =
                (pdfHeaderText ? (extractPaperCodeFromFilename(pdfHeaderText) || normalizePaperCode(pdfHeaderText)) : '') ||
                extractPaperCodeFromFilename(name) ||
                normalizePaperCode(name);
            const erToken =
                extractPaperToken(erCode) ||
                (pdfHeaderText ? extractPaperToken(pdfHeaderText) : '') ||
                extractPaperToken(name);
            const erSubject =
                (pdfHeaderText ? extractSubjectHintFromFilename(pdfHeaderText) : '') ||
                extractSubjectHintFromFilename(name);
            const matched = matchSchemeToUniqueBucket(erCode, erToken, erSubject);
            if (matched) {
                matched.bucket.deferredExaminerReportPdfFiles = matched.bucket.deferredExaminerReportPdfFiles || [];
                matched.bucket.deferredExaminerReportPdfFiles.push(erFile);
            }
        });

        // Build isolated per-bucket `bucketFiles` and remap `_sourceIndex`/`_fileIndex` to 0 when studentFile exists
        builtBuckets.forEach((b) => {
            const studentFile = Array.isArray(params.files) ? params.files[b.sourceIndex] : undefined;
            if (studentFile) {
                b.bucket.bucketFiles = [
                    studentFile,
                    ...b.bucket.deferredSchemePdfFiles,
                    ...(b.bucket.deferredExaminerReportPdfFiles || [])
                ];
                b.bucket.standardizedPages = b.bucket.standardizedPages.map((p) => ({
                    ...p,
                    _sourceIndex: 0,
                    _fileIndex: 0
                } as StandardizedPage));
                b.bucket.lightweightPages = b.bucket.lightweightPages.map((p) => ({
                    ...p,
                    _sourceIndex: 0,
                    _fileIndex: 0
                } as StandardizedPage));
            }
        });

        const result = builtBuckets.map(b => b.bucket);
        console.log(
            `📚 [PAPER-SPLITTER] Split ${standardizedPages.length} pages into ${result.length} deterministic PDF bucket(s): ` +
            result.map((b, idx) => `P${idx + 1}(${b.paperLabel}, ${b.standardizedPages.length}p, ms=${b.deferredSchemePdfFiles.length}, er=${b.deferredExaminerReportPdfFiles?.length || 0})`).join(', ')
        );
        return result;
    }

    /**
     * Merges the results of multiple parallel single-paper pipeline runs into one unified output:
     * - Offsets pageIndex / sourceImageIndices so pages are contiguous [P1..., P2..., P3...]
     * - Prefixes question numbers as "P1·1", "P2·1", "P3·1" so Q1s across papers never collide
     * - Builds either a Same-Subject Combined AI Summary (with Overall + Paper 1..N tabs)
     *   or a Cross-Subject Tabbed AI Summary (e.g. Biology tab + Chemistry tab, no fake combined grade).
     */
    static async aggregateMultiPaperResults(
        inputSubResults: SinglePaperCoreSubResult[]
    ): Promise<{
        sortedStandardizedPages: StandardizedPage[];
        updatedQuestionResults: QuestionResult[];
        classificationResult: any;
        allClassificationResults: any[];
        markingSchemesMap: Map<string, any>;
        reindexedDetectionResults: any[];
        finalAnnotatedOutput: string[];
        overallScore: number;
        totalPossibleScore: number;
        overallScoreText: string;
        allPagesOcrData: PageOcrResult[];
        combinedQuestionResponses: any[];
        precomputedPerformanceSummaryPromise: Promise<{
            summary: string;
            durationMs: number;
            startTime: number;
        }>;
    }> {
        const subResults = inputSubResults;
        if (subResults.length === 1) {
            const single = subResults[0];
            return {
                sortedStandardizedPages: single.sortedStandardizedPages,
                updatedQuestionResults: single.updatedQuestionResults,
                classificationResult: single.classificationResult,
                allClassificationResults: single.allClassificationResults,
                markingSchemesMap: single.markingSchemesMap,
                reindexedDetectionResults: single.reindexedDetectionResults,
                finalAnnotatedOutput: single.finalAnnotatedOutput,
                overallScore: single.overallScore,
                totalPossibleScore: single.totalPossibleScore,
                overallScoreText: single.overallScoreText,
                allPagesOcrData: single.allPagesOcrData,
                combinedQuestionResponses: single.combinedQuestionResponses,
                precomputedPerformanceSummaryPromise: single.precomputedPerformanceSummaryPromise
            };
        }

        const mergedStandardizedPages: StandardizedPage[] = [];
        const mergedQuestionResults: QuestionResult[] = [];
        const mergedClassificationQuestions: any[] = [];
        const mergedAllClassificationResults: any[] = [];
        const mergedMarkingSchemesMap = new Map<string, any>();
        const mergedDetectionResults: any[] = [];
        const mergedAnnotatedOutput: string[] = [];
        const mergedOcrData: PageOcrResult[] = [];
        const mergedQuestionResponses: any[] = [];

        let totalAwarded = 0;
        let totalPossible = 0;
        let pageOffset = 0;

        const prefixQNum = (paperIdx: number, qNum: any): string => {
            const raw = String(qNum ?? '').trim();
            if (!raw) return `P${paperIdx + 1}·1`;
            if (/^P\d+[·.-]/i.test(raw)) return raw;
            return `P${paperIdx + 1}·${raw.replace(/^Q/i, '')}`;
        };

        for (let i = 0; i < subResults.length; i++) {
            const sub = subResults[i];
            const currentOffset = pageOffset;
            const pageCount = sub.sortedStandardizedPages.length;

            // 1. Offset standardized pages
            sub.sortedStandardizedPages.forEach((p, idx) => {
                mergedStandardizedPages.push({
                    ...p,
                    pageIndex: currentOffset + idx,
                    originalPageIndex: currentOffset + idx
                });
            });

            // 2. Concatenate annotated output buffers
            mergedAnnotatedOutput.push(...sub.finalAnnotatedOutput);

            // 3. Offset & prefix question results
            sub.updatedQuestionResults.forEach(qr => {
                const prefixedQ = prefixQNum(i, qr.questionNumber);
                const newPageIdx = (qr.pageIndex ?? 0) + currentOffset;
                const newSourceIndices = Array.isArray(qr.sourceImageIndices)
                    ? qr.sourceImageIndices.map(idx => idx + currentOffset)
                    : [newPageIdx];
                const newAnnotations = Array.isArray(qr.annotations)
                    ? qr.annotations.map(a => ({
                        ...a,
                        pageIndex: (a.pageIndex ?? qr.pageIndex ?? 0) + currentOffset,
                        subQuestion: a.subQuestion ? prefixQNum(i, a.subQuestion) : a.subQuestion
                    }))
                    : [];

                mergedQuestionResults.push({
                    ...qr,
                    questionNumber: prefixedQ,
                    pageIndex: newPageIdx,
                    sourceImageIndices: newSourceIndices,
                    annotations: newAnnotations
                });
            });

            // 4. Offset & prefix classification questions
            if (Array.isArray(sub.classificationResult?.questions)) {
                sub.classificationResult.questions.forEach((q: any) => {
                    mergedClassificationQuestions.push({
                        ...q,
                        questionNumber: prefixQNum(i, q.questionNumber),
                        pageIndex: (q.pageIndex ?? 0) + currentOffset,
                        sourceImageIndex: (q.sourceImageIndex ?? 0) + currentOffset,
                        sourceImageIndices: Array.isArray(q.sourceImageIndices)
                            ? q.sourceImageIndices.map((idx: number) => idx + currentOffset)
                            : [(q.sourceImageIndex ?? 0) + currentOffset]
                    });
                });
            }

            if (Array.isArray(sub.allClassificationResults)) {
                sub.allClassificationResults.forEach(cr => {
                    mergedAllClassificationResults.push({
                        ...cr,
                        pageIndex: (cr.pageIndex ?? 0) + currentOffset
                    });
                });
            }

            // 5. Merge markingSchemesMap with paper prefix to avoid collisions
            if (sub.markingSchemesMap) {
                for (const [key, val] of sub.markingSchemesMap.entries()) {
                    const basePart = key.split('_')[0];
                    const rest = key.slice(basePart.length);
                    const prefixedKey = `${prefixQNum(i, basePart)}${rest}`;
                    mergedMarkingSchemesMap.set(prefixedKey, val);
                }
            }

            // 6. Offset & prefix detectionResults (for ExamPaperTab)
            if (Array.isArray(sub.reindexedDetectionResults)) {
                sub.reindexedDetectionResults.forEach(dr => {
                    const newDr = { ...dr };
                    if (newDr.question) {
                        newDr.question = {
                            ...newDr.question,
                            questionNumber: prefixQNum(i, newDr.question.questionNumber),
                            sourceImageIndex: (newDr.question.sourceImageIndex ?? 0) + currentOffset
                        };
                    }
                    mergedDetectionResults.push(newDr);
                });
            }

            // 7. Offset OCR data
            if (Array.isArray(sub.allPagesOcrData)) {
                sub.allPagesOcrData.forEach(o => {
                    mergedOcrData.push({
                        ...o,
                        pageIndex: (o.pageIndex ?? 0) + currentOffset
                    });
                });
            }

            if (Array.isArray(sub.combinedQuestionResponses)) {
                sub.combinedQuestionResponses.forEach(r => {
                    mergedQuestionResponses.push({
                        ...r,
                        questionNumber: prefixQNum(i, r.questionNumber)
                    });
                });
            }

            totalAwarded += sub.overallScore || 0;
            totalPossible += sub.totalPossibleScore || 0;
            pageOffset += pageCount;
        }

        const overallScoreText = `${totalAwarded}/${totalPossible}`;

        // 8. Build Aggregated Performance Summary (Same-Subject Combined vs Cross-Subject Tabbed)
        const precomputedPerformanceSummaryPromise = (async () => {
            const start = Date.now();
            try {
                const resolvedSummaries = await Promise.all(
                    subResults.map(s => s.precomputedPerformanceSummaryPromise)
                );

                const parsedPayloads: Array<{
                    idx: number;
                    label: string;
                    subjectKey: string;
                    subjectName: string;
                    qualificationSignature: string;
                    payload: any;
                }> = [];

                for (let i = 0; i < resolvedSummaries.length; i++) {
                    const raw = resolvedSummaries[i]?.summary;
                    if (!raw || typeof raw !== 'string' || !raw.trim().startsWith('{')) continue;
                    try {
                        const obj = JSON.parse(raw.trim());
                        if (obj && obj._type === 'AI_SUMMARY_V2') {
                            // Prefix question references inside each paper's summary so clicking jumps to P{i+1}·Q{n}
                            if (Array.isArray(obj.mastered)) {
                                obj.mastered = obj.mastered.map((m: any) => ({
                                    ...m,
                                    q: m.q ? prefixQNum(i, m.q) : m.q
                                }));
                            }
                            if (Array.isArray(obj.focusNext)) {
                                obj.focusNext = obj.focusNext.map((f: any) => ({
                                    ...f,
                                    q: f.q ? prefixQNum(i, f.q) : f.q
                                }));
                            }
                            if (Array.isArray(obj.questionCoaching)) {
                                obj.questionCoaching = obj.questionCoaching.map((qc: any) => ({
                                    ...qc,
                                    q: qc.q ? prefixQNum(i, qc.q) : qc.q
                                }));
                            }

                            const firstMatch =
                                getValidPastPaperMatch(subResults[i]) ||
                                subResults[i]?.reindexedDetectionResults?.find((r: any) => r?.detectionResult?.found && r?.detectionResult?.match)?.detectionResult?.match ||
                                {};
                            const subjName = (obj.examInfo?.subject || firstMatch.subject || subResults[i].subjectProfile?.displayName || 'Paper').trim();
                            const code = obj.examInfo?.examCode || firstMatch.paperCode || subResults[i].paperLabel || `Paper ${i + 1}`;
                            const rawBoard = obj.examInfo?.examBoard || firstMatch.board || '';
                            const rawSeries = obj.examInfo?.examSeries || firstMatch.examSeries || firstMatch.year || '';
                            const rawTier = obj.examInfo?.tier || firstMatch.tier || '';

                            const normBoard = normalizeBoard(rawBoard);
                            const normSeries = normalizeSeries(rawSeries);
                            const normTier = normalizeTier(rawTier, code);

                            const aw = obj.score?.awardedMarks ?? subResults[i].overallScore ?? 0;
                            const tot = obj.score?.totalMarks ?? subResults[i].totalPossibleScore ?? 0;
                            const gradeTag = obj.grading?.grade && obj.grading.grade !== 'N/A' ? ` (${obj.grading.grade})` : '';
                            const subjectKey = String(obj.subjectKey || subResults[i].subjectProfile?.key || subjName).toUpperCase();
                            const subjectNameUpper = subjName.toUpperCase();

                            parsedPayloads.push({
                                idx: i,
                                label: `${code}: ${aw}/${tot}${gradeTag}`,
                                subjectKey,
                                subjectName: subjectNameUpper,
                                qualificationSignature: [subjectKey, subjectNameUpper, normBoard, normSeries, normTier].join('::'),
                                payload: obj
                            });
                        }
                    } catch {
                        // Ignore malformed summary JSON
                    }
                }

                if (parsedPayloads.length === 0) {
                    return { summary: resolvedSummaries[0]?.summary || '', durationMs: Date.now() - start, startTime: start };
                }

                if (parsedPayloads.length === 1) {
                    return {
                        summary: JSON.stringify(parsedPayloads[0].payload),
                        durationMs: Date.now() - start,
                        startTime: start
                    };
                }

                // Determine whether all papers belong to the exact same qualification sitting:
                // same subject + same exam board + same exam series/year + same tier (e.g. Higher vs Foundation).
                // If any of these differ, treat them as separate tabbed papers (hasCombinedOverview: false).
                const distinctQualificationSittings = new Set(parsedPayloads.map(p => p.qualificationSignature));
                const isSameQualificationSitting = distinctQualificationSittings.size === 1;

                if (!isSameQualificationSitting) {
                    // CASE B: Cross-Subject OR Different Year/Series OR Different Tier Upload
                    // Do NOT invent a combined score/grade/radar across incompatible papers; expose per-paper tabs.
                    const firstPayload = {
                        ...parsedPayloads[0].payload,
                        hasCombinedOverview: false,
                        paperSummaries: parsedPayloads.map(p => {
                            const info = p.payload.examInfo || {};
                            const metaParts = [info.examCode, info.examSeries, info.tier].filter(Boolean);
                            const metaTag = metaParts.length > 0 ? ` (${metaParts.join(' • ')})` : '';
                            return {
                                label: `${info.subject || 'Paper'}${metaTag} • ${p.payload.score?.awardedMarks ?? 0}/${p.payload.score?.totalMarks ?? 0}`,
                                summary: p.payload
                            };
                        })
                    };
                    return {
                        summary: JSON.stringify(firstPayload),
                        durationMs: Date.now() - start,
                        startTime: start
                    };
                }

                // CASE A: Same Subject, Multiple Papers (e.g. Edexcel Maths Papers 1, 2, 3)
                const base = parsedPayloads[0].payload;
                const combinedPercentage = totalPossible > 0 ? Math.round((totalAwarded / totalPossible) * 100) : 0;

                // Sum grade boundaries across all papers if every paper has boundaries
                let combinedBoundaries: Record<string, number> | undefined = undefined;
                let combinedGrade: string | null = null;
                const allHaveBoundaries = parsedPayloads.every(
                    p => p.payload.grading?.boundaries && Object.keys(p.payload.grading.boundaries).length > 0
                );
                if (allHaveBoundaries) {
                    combinedBoundaries = {};
                    const gradeKeys = Object.keys(parsedPayloads[0].payload.grading.boundaries);
                    for (const gKey of gradeKeys) {
                        const sumMark = parsedPayloads.reduce(
                            (acc, p) => acc + (Number(p.payload.grading.boundaries[gKey]) || 0),
                            0
                        );
                        if (sumMark > 0) combinedBoundaries[gKey] = sumMark;
                    }
                    const sortedDesc = Object.entries(combinedBoundaries)
                        .map(([g, m]) => ({ g, m }))
                        .sort((a, b) => b.m - a.m);
                    const matched = sortedDesc.find(b => totalAwarded >= b.m);
                    if (matched) {
                        combinedGrade = /^\d+$/.test(matched.g) ? `Grade ${matched.g}` : matched.g;
                    }
                }

                // Merge radar axes across all papers of the same subject
                const axisMap = new Map<string, { awarded: number; total: number; assessed: boolean; fallbackScores: number[] }>();
                parsedPayloads.forEach(p => {
                    (p.payload.radar || []).forEach((pt: any) => {
                        const entry = axisMap.get(pt.axis) || { awarded: 0, total: 0, assessed: false, fallbackScores: [] };
                        entry.awarded += Number(pt.awarded || 0);
                        entry.total += Number(pt.total || 0);
                        if (pt.assessed) entry.assessed = true;
                        if (typeof pt.score === 'number') entry.fallbackScores.push(pt.score);
                        axisMap.set(pt.axis, entry);
                    });
                });

                const combinedRadar = Array.from(axisMap.entries()).map(([axis, data]) => ({
                    axis,
                    awarded: data.awarded,
                    total: data.total,
                    assessed: data.assessed,
                    score: data.total > 0
                        ? Math.round((data.awarded / data.total) * 100)
                        : (data.fallbackScores.length > 0
                            ? Math.round(data.fallbackScores.reduce((a, b) => a + b, 0) / data.fallbackScores.length)
                            : 0)
                }));

                const paperBreakdownHeadline = parsedPayloads
                    .map((p, idx) => {
                        const code = p.payload.examInfo?.examCode || `Paper ${idx + 1}`;
                        const aw = p.payload.score?.awardedMarks ?? 0;
                        const tot = p.payload.score?.totalMarks ?? 0;
                        const gr = p.payload.grading?.grade && p.payload.grading.grade !== 'N/A' ? ` (${p.payload.grading.grade})` : '';
                        return `${code}: ${aw}/${tot}${gr}`;
                    })
                    .join(' • ');

                const combinedCodes = Array.from(
                    new Set(parsedPayloads.map(p => p.payload.examInfo?.examCode).filter(Boolean))
                ).join(', ');

                const combinedPayload = {
                    ...base,
                    headline: paperBreakdownHeadline,
                    examInfo: base.examInfo
                        ? {
                            ...base.examInfo,
                            examCode: combinedCodes || base.examInfo.examCode
                        }
                        : null,
                    score: {
                        awardedMarks: totalAwarded,
                        totalMarks: totalPossible,
                        percentage: combinedPercentage,
                        questionsTotal: parsedPayloads.reduce((s, p) => s + Number(p.payload.score?.questionsTotal || 0), 0),
                        questionsFullMarks: parsedPayloads.reduce((s, p) => s + Number(p.payload.score?.questionsFullMarks || 0), 0),
                        questionsAttempted: parsedPayloads.reduce((s, p) => s + Number(p.payload.score?.questionsAttempted || 0), 0)
                    },
                    grading: combinedBoundaries
                        ? {
                            grade: combinedGrade,
                            predictedGrade: combinedGrade,
                            boundaries: combinedBoundaries
                        }
                        : base.grading,
                    radar: combinedRadar,
                    mastered: parsedPayloads.flatMap(p => (p.payload.mastered || []).slice(0, 2)).slice(0, 5),
                    focusNext: parsedPayloads.flatMap(p => (p.payload.focusNext || []).slice(0, 2)).slice(0, 5),
                    questionCoaching: parsedPayloads.flatMap(p => p.payload.questionCoaching || []),
                    hasCombinedOverview: true,
                    paperSummaries: parsedPayloads.map(p => ({
                        label: p.label,
                        summary: p.payload
                    }))
                };

                return {
                    summary: JSON.stringify(combinedPayload),
                    durationMs: Date.now() - start,
                    startTime: start
                };
            } catch (err) {
                console.warn('⚠️ [MULTI-PAPER SUMMARY] Failed to aggregate summaries:', err);
                return { summary: '', durationMs: Date.now() - start, startTime: start };
            }
        })();

        return {
            sortedStandardizedPages: mergedStandardizedPages,
            updatedQuestionResults: mergedQuestionResults,
            classificationResult: {
                category: 'questionAnswer',
                questions: mergedClassificationQuestions,
                hasAnyStudentWork: true,
                hasMixedContent: false
            },
            allClassificationResults: mergedAllClassificationResults,
            markingSchemesMap: mergedMarkingSchemesMap,
            reindexedDetectionResults: mergedDetectionResults,
            finalAnnotatedOutput: mergedAnnotatedOutput,
            overallScore: totalAwarded,
            totalPossibleScore: totalPossible,
            overallScoreText,
            allPagesOcrData: mergedOcrData,
            combinedQuestionResponses: mergedQuestionResponses,
            precomputedPerformanceSummaryPromise
        };
    }
}
