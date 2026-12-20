/**
 * Stage 2: Page Mapping, Booklet Ordering & Classification Helpers
 * Extracted from `MarkingPipelineService.ts` for modular maintainability.
 */

import { getQuestionSortValue } from '../MarkingHelpers.js';

export function isContinuationHeaderOnly(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return true;
  return (
    /^(?:question|q\.?)\s*\d+[a-z]?(?:\s*\([a-z0-9]+\))*\s*(?:continued|\(continued\))\.?$/i.test(t) ||
    /^continued\.?$/i.test(t) ||
    /^leave\s+blank$/i.test(t) ||
    /^do\s+not\s+write\s+in\s+this\s+area$/i.test(t)
  );
}

export function extractBookletPageNumber(pageOcrBlocks: any[], baseQuestionNumber?: number): number | null {
  if (!Array.isArray(pageOcrBlocks) || pageOcrBlocks.length === 0) return null;

  const footerStart = Math.max(0, pageOcrBlocks.length - 4);
  for (let i = footerStart; i < pageOcrBlocks.length; i++) {
    const raw = (
      pageOcrBlocks[i]?.googleVisionText ||
      pageOcrBlocks[i]?.mathpixLatex ||
      pageOcrBlocks[i]?.text ||
      ''
    ).trim();
    const barcodeMatch = raw.match(/P\s*\d{5}\s*[A-Z]\s*0(\d{2})(\d{2})\b/i);
    if (barcodeMatch) {
      const pageNum = parseInt(barcodeMatch[1], 10);
      const totalNum = parseInt(barcodeMatch[2], 10);
      if (pageNum >= 1 && pageNum <= 100 && totalNum >= pageNum && totalNum <= 100) {
        return pageNum;
      }
    }
  }

  if (pageOcrBlocks.length > 3) {
    const footerNumStart = Math.max(1, pageOcrBlocks.length - 4);
    for (let i = footerNumStart; i < pageOcrBlocks.length; i++) {
      const raw = (
        pageOcrBlocks[i]?.googleVisionText ||
        pageOcrBlocks[i]?.mathpixLatex ||
        pageOcrBlocks[i]?.text ||
        ''
      ).trim();
      const txt = raw.replace(/\s+/g, '');
      if (/^\d{1,2}$/.test(txt)) {
        const num = parseInt(txt, 10);
        if (num >= 1 && num <= 100 && !(i < 2 && num === baseQuestionNumber)) {
          return num;
        }
      }
    }
  }

  for (let i = 0; i < Math.min(4, pageOcrBlocks.length); i++) {
    const txt = (
      pageOcrBlocks[i]?.googleVisionText ||
      pageOcrBlocks[i]?.mathpixLatex ||
      pageOcrBlocks[i]?.text ||
      ''
    ).trim();
    if (/^\d{1,2}$/.test(txt)) {
      const num = parseInt(txt, 10);
      if (num >= 1 && num <= 100 && num !== baseQuestionNumber) {
        return num;
      }
    }
  }

  return null;
}

export function comparePageSortEntries(
  a: { isFrontCover: boolean; minQ: number; bookletPage: number | null; hasPrintedStem: boolean; originalIdx: number },
  b: { isFrontCover: boolean; minQ: number; bookletPage: number | null; hasPrintedStem: boolean; originalIdx: number }
): number {
  const aIsTrueCover = a.isFrontCover && a.minQ === 999999;
  const bIsTrueCover = b.isFrontCover && b.minQ === 999999;
  if (aIsTrueCover && !bIsTrueCover) return -1;
  if (!aIsTrueCover && bIsTrueCover) return 1;

  if (a.minQ === 999999 && b.minQ !== 999999) return 1;
  if (a.minQ !== 999999 && b.minQ === 999999) return -1;

  const aBaseQ = Math.floor(a.minQ);
  const bBaseQ = Math.floor(b.minQ);
  if (aBaseQ !== bBaseQ) {
    return aBaseQ - bBaseQ;
  }

  if (a.bookletPage !== null && b.bookletPage !== null && a.bookletPage !== b.bookletPage) {
    return a.bookletPage - b.bookletPage;
  }

  if (Math.abs(a.minQ - b.minQ) > 0.00001) {
    return a.minQ - b.minQ;
  }

  if (a.hasPrintedStem && !b.hasPrintedStem) return -1;
  if (!a.hasPrintedStem && b.hasPrintedStem) return 1;

  return a.originalIdx - b.originalIdx;
}

export function anchorUnresolvedMetaPagesByBooklet<
  T extends {
    minQ: number;
    isMeta: boolean;
    isFrontCover: boolean;
    bookletPage: number | null;
    geoFirstQuestionNumber?: number | null;
  }
>(pageSortMap: T[]): void {
  const anchoredByBooklet = pageSortMap
    .filter((p) => p.minQ < 999999 && p.bookletPage !== null)
    .sort((a, b) => (a.bookletPage as number) - (b.bookletPage as number));

  for (const current of pageSortMap) {
    if (current.minQ !== 999999 || current.isFrontCover) continue;

    if (current.bookletPage !== null && anchoredByBooklet.length > 0) {
      let prevAnchor: T | null = null;
      for (const anchor of anchoredByBooklet) {
        if ((anchor.bookletPage as number) < current.bookletPage) {
          prevAnchor = anchor;
        } else {
          break;
        }
      }
      if (prevAnchor) {
        const pageDelta = current.bookletPage - (prevAnchor.bookletPage as number);
        const baseQ = Math.floor(prevAnchor.minQ);
        current.minQ = baseQ + 0.99 + Math.min(0.0099, pageDelta * 0.0001);
        continue;
      }
    }

    if (
      typeof current.geoFirstQuestionNumber === 'number' &&
      Number.isInteger(current.geoFirstQuestionNumber) &&
      current.geoFirstQuestionNumber >= 1 &&
      current.geoFirstQuestionNumber <= 100
    ) {
      current.minQ = current.geoFirstQuestionNumber + 0.995;
    }
  }
}

export function computeIsScrambledPdf(params: {
  pageSortMap: Array<{ minQ: number; isFrontCover: boolean; bookletPage?: number | null; debugQ?: string }>;
  isPdf: boolean;
  isMultiplePdfs: boolean;
}): { majorQuestionInversions: number; hasDisplacedFrontCover: boolean; isScrambledPdf: boolean } {
  const { pageSortMap, isPdf, isMultiplePdfs } = params;
  const questionPagesInOrder = pageSortMap.filter((p) => p.minQ < 999999 && !p.isFrontCover);
  let majorQuestionInversions = 0;
  for (let i = 1; i < questionPagesInOrder.length; i++) {
    if (questionPagesInOrder[i].minQ + 0.5 < questionPagesInOrder[i - 1].minQ) {
      majorQuestionInversions++;
    }
  }
  const firstQuestionPageIdx = pageSortMap.findIndex((p) => p.minQ < 999999 && !p.isFrontCover);
  const hasDisplacedFrontCover = pageSortMap.some(
    (p, idx) => p.isFrontCover && p.minQ === 999999 && firstQuestionPageIdx >= 0 && idx > firstQuestionPageIdx
  );

  // Compiled topic packs / multi-section single PDFs (scoped sequentially into S2-, S3-, ...)
  // intentionally keep each question's original past-paper number (non-monotonic across pages).
  // Re-sorting them by question number scrambles their physical booklet order.
  const isSequentialScopedCompilationPdf =
    isPdf &&
    !isMultiplePdfs &&
    !hasDisplacedFrontCover &&
    pageSortMap.some((p) => typeof p.debugQ === 'string' && /\bS[2-9]\d*-/i.test(p.debugQ));

  const bookletPages = pageSortMap
    .filter((p) => typeof p.bookletPage === 'number' && p.bookletPage > 0)
    .map((p) => p.bookletPage as number);
  let hasStrictlyIncreasingBookletPages =
    isPdf &&
    !isMultiplePdfs &&
    !hasDisplacedFrontCover &&
    bookletPages.length >= Math.max(3, Math.floor(pageSortMap.length * 0.5));
  if (hasStrictlyIncreasingBookletPages) {
    for (let i = 1; i < bookletPages.length; i++) {
      if (bookletPages[i] <= bookletPages[i - 1]) {
        hasStrictlyIncreasingBookletPages = false;
        break;
      }
    }
  }

  const isScrambledPdf =
    (isPdf || isMultiplePdfs) &&
    !hasStrictlyIncreasingBookletPages &&
    !isSequentialScopedCompilationPdf &&
    (majorQuestionInversions >= 2 || (majorQuestionInversions >= 1 && hasDisplacedFrontCover));
  return { majorQuestionInversions, hasDisplacedFrontCover, isScrambledPdf };
}

import { getScopedBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';

export function extractLeadingBaseQNum(qNum: unknown): string {
  if (qNum === null || qNum === undefined) return '';
  const str = String(qNum).trim();
  if (!str) return '';
  const scoped = getScopedBaseQuestionNumber(str);
  if (scoped) return scoped;
  const cleaned = str.replace(/^(?:question|q)[.\s:]*/i, '');
  const match = cleaned.match(/^(\d+)/);
  return match ? match[1] : '';
}

export function resolvePageMinSortWeight(params: {
  questions?: any[];
  mapperHints?: string[];
  isIntroStem?: boolean;
}): { minSortWeight: number; pageWeights: Array<{ q: string; w: number }>; debugQList: string[] } {
  const { questions, mapperHints, isIntroStem = false } = params;
  const pageWeights: Array<{ q: string; w: number }> = [];
  const debugQList: string[] = [];

  const checkWeightRecursive = (node: any, parentQNum: string = '') => {
    if (!node) return;
    let qNumContext = parentQNum;

    if (!parentQNum) {
      const rootQNum = typeof node === 'string' ? node : node.questionNumber || node.part || '';
      qNumContext = String(rootQNum || '').trim();
    } else {
      const rawPart = typeof node === 'string' ? node : node.part || node.questionNumber || '';
      const cleanPart = String(rawPart || '').replace(/[()\s]/g, '').trim();
      if (cleanPart) {
        const isAlreadyPrefixed =
          cleanPart.toLowerCase().startsWith(parentQNum.toLowerCase()) &&
          (cleanPart.length === parentQNum.length || /^[^0-9]/.test(cleanPart.slice(parentQNum.length)));
        if (isAlreadyPrefixed) {
          qNumContext = cleanPart;
        } else if (/^\d/.test(cleanPart)) {
          qNumContext = parentQNum.endsWith('.') ? `${parentQNum}${cleanPart}` : `${parentQNum}.${cleanPart}`;
        } else {
          qNumContext = `${parentQNum}${cleanPart}`;
        }
      }
    }

    if (qNumContext) {
      debugQList.push(qNumContext);
      const weight = getQuestionSortValue(qNumContext);
      pageWeights.push({ q: qNumContext, w: weight });
    }

    if (typeof node === 'object' && Array.isArray(node.subQuestions)) {
      node.subQuestions.forEach((sub: any) => checkWeightRecursive(sub, qNumContext));
    }
  };

  if (Array.isArray(questions) && questions.length > 0) {
    questions.forEach((q: any) => checkWeightRecursive(q));
  } else if (Array.isArray(mapperHints) && mapperHints.length > 0) {
    let currentParentBase = '';
    mapperHints.forEach((rawHint: string) => {
      const qStr = String(rawHint || '').trim();
      if (!qStr) return;
      let effectiveQStr = qStr;
      if (/^\d+\.\d+/.test(qStr) && currentParentBase && !qStr.startsWith(`${currentParentBase}.`)) {
        effectiveQStr = `${currentParentBase}.${qStr}`;
      } else {
        const leading = extractLeadingBaseQNum(qStr);
        if (leading && !/^\d+\.\d+/.test(qStr)) {
          currentParentBase = leading;
        }
      }
      debugQList.push(effectiveQStr);
      pageWeights.push({ q: effectiveQStr, w: getQuestionSortValue(effectiveQStr) });
    });
  }

  let minSortWeight = Infinity;
  if (pageWeights.length > 0) {
    const specificWeights = pageWeights.filter((pw) => pw.w % 1 !== 0);
    const genericWeights = pageWeights.filter((pw) => pw.w % 1 === 0);

    if (specificWeights.length > 0) {
      minSortWeight = Math.min(...specificWeights.map((pw) => pw.w));
    } else if (genericWeights.length > 0) {
      const baseWeight = Math.min(...genericWeights.map((pw) => pw.w));
      minSortWeight = isIntroStem ? baseWeight + 0.00005 : baseWeight + 0.9;
    }
  }

  return { minSortWeight, pageWeights, debugQList };
}

export function getInstanceMinWeight(q: any, questionNumber: string): number {
  const qNumClean = String(questionNumber || '').trim();
  const weights: number[] = [];

  const collectWeights = (subs: any[], parentPrefix: string) => {
    if (!Array.isArray(subs)) return;
    for (const sq of subs) {
      if (!sq) continue;
      const rawPart = String(sq.part || sq.questionNumber || '').trim();
      let currentFull = parentPrefix;
      if (rawPart) {
        const cleanPart = rawPart.replace(/[()\s]/g, '');
        if (cleanPart) {
          const isAlreadyPrefixed =
            parentPrefix.length > 0 &&
            cleanPart.toLowerCase().startsWith(parentPrefix.toLowerCase()) &&
            (cleanPart.length === parentPrefix.length || /^[^0-9]/.test(cleanPart.slice(parentPrefix.length)));
          if (isAlreadyPrefixed) {
            currentFull = cleanPart;
          } else if (/^\d/.test(cleanPart)) {
            currentFull = parentPrefix.endsWith('.') ? `${parentPrefix}${cleanPart}` : `${parentPrefix}.${cleanPart}`;
          } else {
            currentFull = `${parentPrefix}${cleanPart}`;
          }
          const w = getQuestionSortValue(currentFull);
          if (Number.isFinite(w)) weights.push(w);
        }
      }
      if (Array.isArray(sq.subQuestions) && sq.subQuestions.length > 0) {
        collectWeights(sq.subQuestions, currentFull);
      }
    }
  };

  if (Array.isArray(q?.subQuestions) && q.subQuestions.length > 0) {
    collectWeights(q.subQuestions, qNumClean);
  }

  if (weights.length > 0) {
    return Math.min(...weights);
  }

  const baseW = getQuestionSortValue(qNumClean);
  return Number.isFinite(baseW) ? baseW : Infinity;
}

const UNNUMBERED_SENTINELS = new Set(['none', 'null', 'undefined', 'n/a', 'na', 'unknown', 'unnumbered']);

/**
 * Returns true when a questionNumber is missing, a sentinel placeholder (e.g. "none"),
 * or lacks any valid scoped/numeric base question number.
 */
export function isUnnumberedQuestionLabel(qNum: unknown): boolean {
  if (qNum === null || qNum === undefined) return true;
  const trimmed = String(qNum).trim();
  if (!trimmed) return true;
  if (UNNUMBERED_SENTINELS.has(trimmed.toLowerCase())) return true;
  return !getScopedBaseQuestionNumber(trimmed);
}

/**
 * Extracts an explicit printed question number from common exam footer/header
 * patterns inside question text (e.g. "(Total for Question 5 is 1 mark)").
 */
function extractExplicitQuestionNumberFromText(q: any): number | null {
  if (!q || typeof q !== 'object') return null;
  const candidateTexts: string[] = [];
  if (typeof q.text === 'string' && q.text.trim()) {
    candidateTexts.push(q.text);
  }
  if (Array.isArray(q.subQuestions)) {
    for (const sq of q.subQuestions) {
      if (sq && typeof sq.text === 'string' && sq.text.trim()) {
        candidateTexts.push(sq.text);
      }
    }
  }
  const patterns = [
    /\(\s*Total\s+for\s+Question\s+(\d{1,2})\s+is\s+\d+\s+marks?\s*\)/i,
    /\bTotal\s+for\s+Question\s+(\d{1,2})\b/i,
    /\bQuestion\s+(\d{1,2})\s+continued\b/i,
  ];
  for (const text of candidateTexts) {
    for (const pattern of patterns) {
      const m = text.match(pattern);
      if (m) {
        const parsed = parseInt(m[1], 10);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 60) {
          return parsed;
        }
      }
    }
  }
  return null;
}

/**
 * Deterministically assigns collision-free numeric fallback questionNumbers to any
 * unnumbered questions (e.g. cut-off/missing printed question numbers that Heavy
 * Classification labeled as "none" or left blank) so MarkingTaskFactory never
 * silently drops them.
 *
 * Rules:
 * - First check explicit printed footer/continuation text (e.g. "(Total for Question 5 is 1 mark)").
 * - If an unnumbered item sits in an exact 1-question sequential gap (same-page or neighboring pages)
 *   where the middle integer is unused, assign that gap number.
 * - Otherwise assign maxExistingNum + 1 (starting at 1 if no numbered questions exist),
 *   preventing false collisions with existing numbered questions in any mark scheme.
 */
export function assignFallbackQuestionNumbers(
  questions: any[]
): Array<{ pageIndex: number; assignedQuestionNumber: string; reason: 'single_or_all_unnumbered' | 'footer_or_text_label' | 'neighbor_gap' | 'append_after_max' }> {
  if (!Array.isArray(questions) || questions.length === 0) return [];

  const usedInts = new Set<number>();
  let maxInt = 0;
  const pageNumberedEntries = new Map<number, number[]>();

  const getQuestionPageIndex = (q: any, fallbackIdx: number): number => {
    if (typeof q?.sourceImageIndex === 'number' && Number.isFinite(q.sourceImageIndex)) {
      return q.sourceImageIndex;
    }
    if (Array.isArray(q?.sourceImageIndices) && q.sourceImageIndices.length > 0 && typeof q.sourceImageIndices[0] === 'number') {
      return q.sourceImageIndices[0];
    }
    if (typeof q?.pageIndex === 'number' && Number.isFinite(q.pageIndex)) {
      return q.pageIndex;
    }
    return fallbackIdx;
  };

  questions.forEach((q, idx) => {
    if (!q || isUnnumberedQuestionLabel(q.questionNumber)) return;
    const baseStr = getScopedBaseQuestionNumber(String(q.questionNumber));
    const parsedInt = parseInt(baseStr.replace(/^[ps]\d+[·\-]/i, ''), 10);
    if (Number.isInteger(parsedInt) && parsedInt > 0) {
      usedInts.add(parsedInt);
      if (parsedInt > maxInt) maxInt = parsedInt;
      const pIdx = getQuestionPageIndex(q, idx);
      const list = pageNumberedEntries.get(pIdx) || [];
      list.push(parsedInt);
      pageNumberedEntries.set(pIdx, list);
    }
  });

  const unnumberedItems = questions
    .map((q, idx) => ({ q, idx, pageIndex: getQuestionPageIndex(q, idx) }))
    .filter(({ q }) => q && isUnnumberedQuestionLabel(q.questionNumber))
    .sort((a, b) => a.pageIndex - b.pageIndex || a.idx - b.idx);

  if (unnumberedItems.length === 0) return [];

  const assignments: Array<{
    pageIndex: number;
    assignedQuestionNumber: string;
    reason: 'single_or_all_unnumbered' | 'footer_or_text_label' | 'neighbor_gap' | 'append_after_max';
  }> = [];

  for (const { q, pageIndex } of unnumberedItems) {
    let assignedInt: number;
    let reason: 'single_or_all_unnumbered' | 'footer_or_text_label' | 'neighbor_gap' | 'append_after_max';

    const explicitNum = extractExplicitQuestionNumberFromText(q);
    if (explicitNum !== null && !usedInts.has(explicitNum)) {
      assignedInt = explicitNum;
      reason = 'footer_or_text_label';
    } else if (usedInts.size === 0) {
      assignedInt = maxInt + 1;
      reason = 'single_or_all_unnumbered';
    } else {
      // Find nearest earlier and later numbered pages (with sorted entries per page)
      let prevNum: number | null = null;
      let prevPage = -Infinity;
      let nextNum: number | null = null;
      let nextPage = Infinity;

      for (const [pIdx, nums] of pageNumberedEntries.entries()) {
        if (nums.length === 0) continue;
        const sortedNums = [...nums].sort((a, b) => a - b);
        if (pIdx < pageIndex && pIdx > prevPage) {
          prevPage = pIdx;
          prevNum = sortedNums[sortedNums.length - 1];
        } else if (pIdx > pageIndex && pIdx < nextPage) {
          nextPage = pIdx;
          nextNum = sortedNums[0];
        }
      }

      const samePageNums = [...(pageNumberedEntries.get(pageIndex) || [])].sort((a, b) => a - b);
      let gapNum: number | null = null;

      // 1. Internal gap on the same page
      for (let i = 0; i < samePageNums.length - 1; i++) {
        if (samePageNums[i + 1] - samePageNums[i] === 2 && !usedInts.has(samePageNums[i] + 1)) {
          gapNum = samePageNums[i] + 1;
          break;
        }
      }
      // 2. Gap between previous page's last Q and this page's first Q (e.g. Page 0 Q4, Page 1 [none, Q6])
      if (gapNum === null && prevNum !== null && samePageNums.length > 0 && samePageNums[0] - prevNum === 2 && !usedInts.has(prevNum + 1)) {
        gapNum = prevNum + 1;
      }
      // 3. Gap between this page's last Q and next page's first Q
      if (gapNum === null && samePageNums.length > 0 && nextNum !== null && nextNum - samePageNums[samePageNums.length - 1] === 2 && !usedInts.has(samePageNums[samePageNums.length - 1] + 1)) {
        gapNum = samePageNums[samePageNums.length - 1] + 1;
      }
      // 4. Gap between strictly earlier and later pages
      if (gapNum === null && prevNum !== null && nextNum !== null && nextNum - prevNum === 2 && !usedInts.has(prevNum + 1)) {
        gapNum = prevNum + 1;
      }

      if (gapNum !== null) {
        assignedInt = gapNum;
        reason = 'neighbor_gap';
      } else {
        assignedInt = maxInt + 1;
        while (usedInts.has(assignedInt)) assignedInt++;
        reason = 'append_after_max';
      }
    }

    usedInts.add(assignedInt);
    if (assignedInt > maxInt) maxInt = assignedInt;

    const assignedStr = String(assignedInt);
    q.questionNumber = assignedStr;
    if (reason !== 'footer_or_text_label') {
      q.isSyntheticQuestionNumber = true;
    }
    if (!Array.isArray(q.sourceImageIndices) || q.sourceImageIndices.length === 0) {
      q.sourceImageIndices = [pageIndex];
    }
    if (q.sourceImageIndex === undefined) {
      q.sourceImageIndex = pageIndex;
    }

    const list = pageNumberedEntries.get(pageIndex) || [];
    list.push(assignedInt);
    pageNumberedEntries.set(pageIndex, list);

    assignments.push({ pageIndex, assignedQuestionNumber: assignedStr, reason });
  }

  return assignments;
}
