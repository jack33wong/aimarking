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

  const getBlockText = (b: any): string =>
    (b?.googleVisionText || b?.mathpixLatex || b?.text || '').trim();

  const footerStart = Math.max(0, pageOcrBlocks.length - 8);
  const footerBlocks = pageOcrBlocks.slice(footerStart);

  // 1a. Check individual footer blocks for intact Edexcel barcode (e.g. "P 86176 A 04444")
  for (const b of footerBlocks) {
    const raw = getBlockText(b);
    const barcodeMatch = raw.match(/P\s*\d{5}\s*[A-Z]\s*0(\d{2})(\d{2})\b/i);
    if (barcodeMatch) {
      const pageNum = parseInt(barcodeMatch[1], 10);
      const totalNum = parseInt(barcodeMatch[2], 10);
      if (pageNum >= 1 && pageNum <= 100 && totalNum >= pageNum && totalNum <= 100) {
        return pageNum;
      }
    }
  }

  // 1b. Join trailing footer blocks to recover fragmented Pearson/Edexcel barcodes
  // (e.g. ["P 72 1", "4", "3", "A 0 1", "8", "2 8"] -> page 18 of 28).
  // Require NO extra digit immediately following the 4-digit page+total payload so out-of-order
  // OCR fragments (e.g. "A 0 1 1 3 2 8") never misparse a shifted page number (like 11 instead of 13).
  const trailingJoined = footerBlocks.map(getBlockText).filter(Boolean).join(' ');
  const fragmentedBarcodeMatch = trailingJoined.match(
    /P\s*\d[\d\s]{3,8}[A-Z]\s*0\s*(\d)\s*(\d)\s*(\d)\s*(\d)(?!\s*\d)/i
  );
  if (fragmentedBarcodeMatch) {
    const pageNum = parseInt(fragmentedBarcodeMatch[1] + fragmentedBarcodeMatch[2], 10);
    const totalNum = parseInt(fragmentedBarcodeMatch[3] + fragmentedBarcodeMatch[4], 10);
    if (pageNum >= 1 && pageNum <= 100 && totalNum >= pageNum && totalNum <= 100) {
      return pageNum;
    }
  }

  // 2. Fallback numeric footer scan, stopping BEFORE the first barcode-prefix block
  // so fragmented barcode digits ("4", "3", "2", "8") are never mistaken for booklet page numbers.
  if (pageOcrBlocks.length > 3) {
    const footerNumStart = Math.max(1, pageOcrBlocks.length - 8);
    let barcodeCutoff = pageOcrBlocks.length;
    for (let i = footerNumStart; i < pageOcrBlocks.length; i++) {
      const raw = getBlockText(pageOcrBlocks[i]);
      if (/^P\s*\d{2,}/i.test(raw) || /^A\s*0\d?/i.test(raw)) {
        barcodeCutoff = i;
        break;
      }
    }
    // When a barcode block is present, scan forward so the printed page number (e.g. "43")
    // wins over a trailing total-marks box digit (e.g. "4") right above the barcode.
    // When NO barcode is present (e.g. cropped/loose photo), scan backward so the bottom-most
    // printed page number (e.g. "26") wins over misread handwritten words (e.g. "so" -> "60").
    const hasBarcodeCutoff = barcodeCutoff < pageOcrBlocks.length;
    if (hasBarcodeCutoff) {
      for (let i = footerNumStart; i < barcodeCutoff; i++) {
        const raw = getBlockText(pageOcrBlocks[i]);
        const txt = raw.replace(/\s+/g, '');
        if (/^\d{1,2}$/.test(txt)) {
          const num = parseInt(txt, 10);
          if (num >= 1 && num <= 100 && !(i < 2 && num === baseQuestionNumber)) {
            return num;
          }
        }
      }
    } else {
      for (let i = barcodeCutoff - 1; i >= footerNumStart; i--) {
        const raw = getBlockText(pageOcrBlocks[i]);
        const txt = raw.replace(/\s+/g, '');
        if (/^\d{1,2}$/.test(txt)) {
          const num = parseInt(txt, 10);
          if (num >= 1 && num <= 100 && !(i < 2 && num === baseQuestionNumber)) {
            return num;
          }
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

function findTrailingReferenceBookletStartIdx(
  pageSortMap: Array<{ minQ: number; isReferenceInsert?: boolean; bookletPage?: number | null }>
): number {
  let maxSeenBookletPage = 0;
  for (let i = 0; i < pageSortMap.length; i++) {
    const entry = pageSortMap[i];
    if (i >= 2 && entry.isReferenceInsert === true) {
      const restAreUnanchored = pageSortMap.slice(i).every((p) => p.minQ === 999999 || p.isReferenceInsert === true);
      if (restAreUnanchored) return i;
    }
    if (
      i >= 2 &&
      typeof entry.bookletPage === 'number' &&
      entry.bookletPage > 0 &&
      entry.bookletPage <= 4 &&
      maxSeenBookletPage >= 6
    ) {
      const restAreUnanchored = pageSortMap.slice(i).every((p) => p.minQ === 999999 || p.isReferenceInsert === true);
      if (restAreUnanchored) return i;
    }
    if (typeof entry.bookletPage === 'number' && entry.bookletPage > maxSeenBookletPage) {
      maxSeenBookletPage = entry.bookletPage;
    }
  }
  return -1;
}

export function anchorUnresolvedMetaPagesByBooklet<
  T extends {
    minQ: number;
    isMeta: boolean;
    isFrontCover: boolean;
    bookletPage: number | null;
    geoFirstQuestionNumber?: number | null;
    isReferenceInsert?: boolean;
  }
>(pageSortMap: T[]): void {
  const trailingInsertStart = findTrailingReferenceBookletStartIdx(pageSortMap);
  const eligible = pageSortMap.filter(
    (p, idx) => p.isReferenceInsert !== true && (trailingInsertStart < 0 || idx < trailingInsertStart)
  );

  const anchoredByBooklet = eligible
    .filter((p) => p.minQ < 999999 && p.bookletPage !== null)
    .sort((a, b) => (a.bookletPage as number) - (b.bookletPage as number));

  for (let idx = 0; idx < pageSortMap.length; idx++) {
    const current = pageSortMap[idx];
    if (current.isReferenceInsert === true) continue;
    if (trailingInsertStart >= 0 && idx >= trailingInsertStart) continue;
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
  pageSortMap: Array<{
    minQ: number;
    isFrontCover: boolean;
    bookletPage?: number | null;
    debugQ?: string;
    isReferenceInsert?: boolean;
  }>;
  isPdf: boolean;
  isMultiplePdfs: boolean;
  isSingleStudentPdf?: boolean;
  isBornDigitalSinglePdf?: boolean;
}): { majorQuestionInversions: number; hasDisplacedFrontCover: boolean; isScrambledPdf: boolean } {
  const { pageSortMap, isPdf, isMultiplePdfs, isSingleStudentPdf, isBornDigitalSinglePdf } = params;
  const effectiveSinglePdf =
    isSingleStudentPdf !== undefined ? isSingleStudentPdf : (isPdf && !isMultiplePdfs);
  const trailingInsertStart = findTrailingReferenceBookletStartIdx(pageSortMap);
  const mainBody = (trailingInsertStart >= 0 ? pageSortMap.slice(0, trailingInsertStart) : pageSortMap).filter(
    (p) => p.isReferenceInsert !== true
  );

  const questionPagesInOrder = mainBody.filter((p) => p.minQ < 999999 && !p.isFrontCover);
  let majorQuestionInversions = 0;
  for (let i = 1; i < questionPagesInOrder.length; i++) {
    if (questionPagesInOrder[i].minQ + 0.5 < questionPagesInOrder[i - 1].minQ) {
      majorQuestionInversions++;
    }
  }
  const firstQuestionPageIdx = mainBody.findIndex((p) => p.minQ < 999999 && !p.isFrontCover);
  const firstPageIsAlreadyCover = Boolean(effectiveSinglePdf && mainBody[0]?.isFrontCover === true);
  const hasDisplacedFrontCover = firstPageIsAlreadyCover
    ? false
    : mainBody.some(
        (p, idx) => p.isFrontCover && p.minQ === 999999 && firstQuestionPageIdx >= 0 && idx > firstQuestionPageIdx
      );

  // Compiled topic packs / multi-section single PDFs (scoped sequentially into S2-, S3-, ...)
  // intentionally keep each question's original past-paper number (non-monotonic across pages).
  // Re-sorting them by question number scrambles their physical booklet order.
  const isSequentialScopedCompilationPdf =
    effectiveSinglePdf &&
    !hasDisplacedFrontCover &&
    mainBody.some((p) => typeof p.debugQ === 'string' && /\bS[2-9]\d*-/i.test(p.debugQ));

  // Single born-digital student PDFs (including BYOMS uploads where an attached mark scheme PDF
  // sets isMultiplePdfs=true) preserve their exact physical booklet sequence.
  const isProtectedBornDigitalSinglePdf = Boolean(
    effectiveSinglePdf && isBornDigitalSinglePdf && !hasDisplacedFrontCover
  );

  const bookletPages = mainBody
    .filter((p) => typeof p.bookletPage === 'number' && p.bookletPage > 0)
    .map((p) => p.bookletPage as number);
  let hasStrictlyIncreasingBookletPages =
    effectiveSinglePdf &&
    !hasDisplacedFrontCover &&
    bookletPages.length >= Math.max(3, Math.floor(mainBody.length * 0.5));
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
    !isProtectedBornDigitalSinglePdf &&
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
const CHOICE_BOX_PROMPT_REGEX =
  /indicate\s+which\s+question\s+you\s+are\s+answering|chosen\s+question\s+number|circle\s+the\s+number\s+of\s+the\s+question|write\s+the\s+question\s+number\s+in\s+the\s+box|answer\s+(?:only\s+)?one\s+question\s+from\s+this\s+section/i;

function getQuestionItemPageIndex(q: any, fallbackIdx: number = 0): number {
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
}

function getQuestionItemWorkText(q: any): string {
  const parts: string[] = [];
  if (typeof q?.studentWork === 'string' && q.studentWork.trim()) parts.push(q.studentWork);
  if (Array.isArray(q?.studentWorkLines)) {
    for (const l of q.studentWorkLines) {
      const t = typeof l === 'string' ? l : l?.text || l?.t || '';
      if (t) parts.push(String(t));
    }
  }
  return parts.join('\n').trim();
}

function extractCandidateNumsFromChoiceBox(text: string): string[] {
  const found: string[] = [];
  const regex = /\b(?:question|q\.?)\s*(\d{1,2})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text || '')) !== null) {
    const num = m[1].replace(/^0+(?=\d)/, '');
    if (num && !found.includes(num)) found.push(num);
  }
  return found;
}

function resolveChosenQuestionNumberFromChoiceBox(params: {
  choiceText: string;
  essayWorkText: string;
  candidateNums: string[];
  allQuestions: any[];
}): string | null {
  const { choiceText, essayWorkText, candidateNums, allQuestions } = params;
  const combined = `${choiceText}\n${essayWorkText}`;

  // 1. Explicit cross/mark in box or leading "Q13" / "Question 13" / "13." in student work
  const explicitCrossBefore = combined.match(/(?:\[\s*[xX✓✔]\s*\]|\(\s*[xX✓✔]\s*\)|\b[xX]\b)\s*(?:question|q\.?)\s*(\d{1,2})\b/i);
  if (explicitCrossBefore) {
    const n = explicitCrossBefore[1].replace(/^0+(?=\d)/, '');
    if (candidateNums.length === 0 || candidateNums.includes(n)) return n;
  }
  const explicitCrossAfter = combined.match(/\b(?:question|q\.?)\s*(\d{1,2})\s*(?:\[\s*[xX✓✔]\s*\]|\(\s*[xX✓✔]\s*\))/i);
  if (explicitCrossAfter) {
    const n = explicitCrossAfter[1].replace(/^0+(?=\d)/, '');
    if (candidateNums.length === 0 || candidateNums.includes(n)) return n;
  }
  const leadingChoice = essayWorkText.trim().match(/^(?:chosen\s+question(?:\s+number)?\s*[:\-]?\s*)?(?:question|q\.?)\s*(\d{1,2})\b/i);
  if (leadingChoice) {
    const n = leadingChoice[1].replace(/^0+(?=\d)/, '');
    if (candidateNums.length === 0 || candidateNums.includes(n)) return n;
  }

  // 2. Keyword overlap against candidate question stems present in `allQuestions`
  if (candidateNums.length >= 2 && essayWorkText.length >= 30) {
    const STOP = new Set(['that', 'this', 'with', 'from', 'they', 'them', 'their', 'have', 'will', 'would', 'could', 'about', 'which', 'there', 'because', 'more', 'most', 'also', 'into', 'than', 'then', 'when', 'where', 'what', 'been', 'were', 'being', 'some', 'such', 'other']);
    const tokenize = (s: string) =>
      new Set(
        String(s || '')
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !STOP.has(w))
      );
    const workTokens = tokenize(essayWorkText);
    let bestNum: string | null = null;
    let bestScore = 0;
    for (const cNum of candidateNums) {
      const stemObj = allQuestions.find(
        (q) => q && getScopedBaseQuestionNumber(String(q.questionNumber || '')) === cNum && typeof q.text === 'string' && q.text.trim().length > 10
      );
      if (!stemObj) continue;
      const stemTokens = tokenize(stemObj.text);
      let overlap = 0;
      stemTokens.forEach((tok) => {
        if (workTokens.has(tok)) overlap++;
      });
      if (overlap > bestScore) {
        bestScore = overlap;
        bestNum = cNum;
      }
    }
    if (bestNum && bestScore >= 2) return bestNum;
  }

  // 3. Fallback to first candidate number listed in the choice box
  return candidateNums[0] || null;
}

/**
 * Binds optional-choice answer-box pages (e.g. "Indicate which question you are answering...
 * Question 13 / Question 14") and their immediately following contiguous unnumbered / "Page N"
 * lined continuation sheets onto the resolved target question (e.g. Q13), eliminating phantom
 * questions (e.g. Q21-Q24).
 */
export function resolveChoiceBoxAndContinuationQuestions(
  questions: any[],
  opts?: { knownValidBaseQuestions?: Set<string>; pageTextsByIndex?: Map<number, string> }
): { mergedCount: number; resolvedChoiceQuestion?: string } {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { mergedCount: 0 };
  }

  const knownValid = opts?.knownValidBaseQuestions;
  let maxKnownBaseNum = 0;
  if (knownValid && knownValid.size > 0) {
    knownValid.forEach((k) => {
      const n = parseInt(String(k).replace(/^[ps]\d+[·\-]/i, ''), 10);
      if (Number.isInteger(n) && n > maxKnownBaseNum) maxKnownBaseNum = n;
    });
  }

  const isPhantomOrUnnumbered = (q: any): boolean => {
    if (!q) return false;
    const rawNum = String(q.questionNumber ?? '').trim();
    if (/^page\s+\d+$/i.test(rawNum)) return true;
    if (isUnnumberedQuestionLabel(rawNum)) return true;
    if (q.isSyntheticQuestionNumber === true) return true;
    if (knownValid && knownValid.size > 0 && maxKnownBaseNum > 0) {
      const base = getScopedBaseQuestionNumber(rawNum);
      if (base && !knownValid.has(base)) {
        const parsed = parseInt(base.replace(/^[ps]\d+[·\-]/i, ''), 10);
        if (Number.isInteger(parsed) && parsed > maxKnownBaseNum) return true;
      }
    }
    return false;
  };

  const indexed = questions
    .map((q, idx) => ({ q, idx, pageIndex: getQuestionItemPageIndex(q, idx) }))
    .sort((a, b) => a.pageIndex - b.pageIndex || a.idx - b.idx);

  let mergedCount = 0;
  let resolvedChoiceQuestion: string | undefined;
  const indicesToRemove = new Set<number>();

  for (let i = 0; i < indexed.length; i++) {
    const entry = indexed[i];
    if (indicesToRemove.has(entry.idx)) continue;
    const q = entry.q;
    if (!q) continue;

    const pText = opts?.pageTextsByIndex?.get(entry.pageIndex) || '';
    const choiceText = `${String(q.text || '')}\n${pText}`;
    if (!CHOICE_BOX_PROMPT_REGEX.test(choiceText)) continue;

    const candidateNums = extractCandidateNumsFromChoiceBox(choiceText);
    // Collect this choice-box item + all contiguous unnumbered/phantom continuation items
    const runEntries = [entry];
    let lastPage = entry.pageIndex;
    for (let j = i + 1; j < indexed.length; j++) {
      const next = indexed[j];
      if (indicesToRemove.has(next.idx)) continue;
      if (!isPhantomOrUnnumbered(next.q)) break;
      if (next.pageIndex - lastPage <= 2) {
        runEntries.push(next);
        lastPage = Math.max(lastPage, next.pageIndex);
      } else {
        break;
      }
    }

    const essayWorkText = runEntries.map((e) => getQuestionItemWorkText(e.q)).filter(Boolean).join('\n');
    const chosenNum = resolveChosenQuestionNumberFromChoiceBox({
      choiceText,
      essayWorkText,
      candidateNums,
      allQuestions: questions,
    });
    if (!chosenNum) continue;

    resolvedChoiceQuestion = chosenNum;

    // Find existing question stub for chosenNum (e.g. Q13 stem from DigitalPaperStructure or scheme)
    let targetEntry = indexed.find(
      (e) =>
        !indicesToRemove.has(e.idx) &&
        !runEntries.includes(e) &&
        e.q &&
        getScopedBaseQuestionNumber(String(e.q.questionNumber || '')) === chosenNum
    );

    const mergeInto = (target: any, src: any, srcPageIndex: number) => {
      const srcPages = Array.isArray(src.sourceImageIndices) && src.sourceImageIndices.length > 0
        ? src.sourceImageIndices
        : [srcPageIndex];
      const existingPages = Array.isArray(target.sourceImageIndices) && target.sourceImageIndices.length > 0
        ? target.sourceImageIndices
        : (typeof target.sourceImageIndex === 'number' ? [target.sourceImageIndex] : []);
      target.sourceImageIndices = Array.from(new Set([...existingPages, ...srcPages])).sort((a, b) => a - b);
      if (target.sourceImageIndex === undefined) {
        target.sourceImageIndex = target.sourceImageIndices[0];
      }

      const srcWork = String(src.studentWork || '').trim();
      if (srcWork) {
        target.studentWork = target.studentWork && String(target.studentWork).trim()
          ? `${String(target.studentWork).trim()}\n${srcWork}`
          : srcWork;
      }
      if (Array.isArray(src.studentWorkLines) && src.studentWorkLines.length > 0) {
        target.studentWorkLines = [...(Array.isArray(target.studentWorkLines) ? target.studentWorkLines : []), ...src.studentWorkLines];
      }
      if (src.hasStudentDrawing) target.hasStudentDrawing = true;
      if (target.isSyntheticQuestionNumber) delete target.isSyntheticQuestionNumber;
    };

    if (targetEntry) {
      for (const re of runEntries) {
        mergeInto(targetEntry.q, re.q, re.pageIndex);
        indicesToRemove.add(re.idx);
        mergedCount++;
      }
    } else {
      const primary = runEntries[0];
      primary.q.questionNumber = chosenNum;
      delete primary.q.isSyntheticQuestionNumber;
      primary.q.sourceImageIndices = Array.isArray(primary.q.sourceImageIndices) && primary.q.sourceImageIndices.length > 0
        ? primary.q.sourceImageIndices
        : [primary.pageIndex];
      if (primary.q.sourceImageIndex === undefined) primary.q.sourceImageIndex = primary.pageIndex;
      for (let k = 1; k < runEntries.length; k++) {
        mergeInto(primary.q, runEntries[k].q, runEntries[k].pageIndex);
        indicesToRemove.add(runEntries[k].idx);
        mergedCount++;
      }
    }
  }

  if (indicesToRemove.size > 0) {
    const kept = questions.filter((_, idx) => !indicesToRemove.has(idx));
    questions.length = 0;
    questions.push(...kept);
  }

  return { mergedCount, resolvedChoiceQuestion };
}

export function assignFallbackQuestionNumbers(
  questions: any[],
  opts?: { knownValidBaseQuestions?: Set<string>; pageTextsByIndex?: Map<number, string> }
): Array<{ pageIndex: number; assignedQuestionNumber: string; reason: 'single_or_all_unnumbered' | 'footer_or_text_label' | 'neighbor_gap' | 'append_after_max' }> {
  if (!Array.isArray(questions) || questions.length === 0) return [];

  resolveChoiceBoxAndContinuationQuestions(questions, opts);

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

  let maxKnownBaseInt = 0;
  if (opts?.knownValidBaseQuestions && opts.knownValidBaseQuestions.size > 0) {
    opts.knownValidBaseQuestions.forEach((k) => {
      const n = parseInt(String(k).replace(/^[ps]\d+[·\-]/i, ''), 10);
      if (Number.isInteger(n) && n > maxKnownBaseInt) maxKnownBaseInt = n;
    });
  }

  const assignments: Array<{
    pageIndex: number;
    assignedQuestionNumber: string;
    reason: 'single_or_all_unnumbered' | 'footer_or_text_label' | 'neighbor_gap' | 'append_after_max';
  }> = [];
  const mergedOutItems = new Set<any>();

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
      } else if (maxKnownBaseInt > 0 && maxInt + 1 > maxKnownBaseInt) {
        // Bound against official paper question range: merge trailing unnumbered continuation
        // onto the nearest preceding numbered question instead of inventing a phantom Q(max+1).
        let targetQ: any = null;
        let bestPage = -Infinity;
        questions.forEach((cand, cIdx) => {
          if (!cand || cand === q || mergedOutItems.has(cand) || isUnnumberedQuestionLabel(cand.questionNumber)) return;
          const candPage = getQuestionPageIndex(cand, cIdx);
          if (candPage <= pageIndex && candPage >= bestPage) {
            bestPage = candPage;
            targetQ = cand;
          }
        });
        if (targetQ) {
          const srcPages = Array.isArray(q.sourceImageIndices) && q.sourceImageIndices.length > 0
            ? q.sourceImageIndices
            : [pageIndex];
          const existingPages = Array.isArray(targetQ.sourceImageIndices) && targetQ.sourceImageIndices.length > 0
            ? targetQ.sourceImageIndices
            : (typeof targetQ.sourceImageIndex === 'number' ? [targetQ.sourceImageIndex] : []);
          targetQ.sourceImageIndices = Array.from(new Set([...existingPages, ...srcPages])).sort((a: number, b: number) => a - b);
          const srcWork = String(q.studentWork || '').trim();
          if (srcWork) {
            targetQ.studentWork = targetQ.studentWork && String(targetQ.studentWork).trim()
              ? `${String(targetQ.studentWork).trim()}\n${srcWork}`
              : srcWork;
          }
          if (Array.isArray(q.studentWorkLines) && q.studentWorkLines.length > 0) {
            targetQ.studentWorkLines = [
              ...(Array.isArray(targetQ.studentWorkLines) ? targetQ.studentWorkLines : []),
              ...q.studentWorkLines,
            ];
          }
          if (q.hasStudentDrawing) targetQ.hasStudentDrawing = true;
          mergedOutItems.add(q);
          continue;
        }
        assignedInt = maxInt + 1;
        while (usedInts.has(assignedInt)) assignedInt++;
        reason = 'append_after_max';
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

  if (mergedOutItems.size > 0) {
    const kept = questions.filter((q) => !mergedOutItems.has(q));
    questions.length = 0;
    questions.push(...kept);
  }

  return assignments;
}

function isContinuationOnlyQuestionText(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return true;
  if (isContinuationHeaderOnly(t)) return true;
  if (/^\(\s*continued\s*\)\.?$/i.test(t)) return true;
  if (/^\(?\s*total\s+for\s+question\s+\d+\s*(?:=|is)\s*\d+\s*marks?\s*\)?\.?$/i.test(t)) return true;
  return false;
}

function normalizeRelativeSubPart(rawPart: unknown, baseNum: string): string {
  let clean = String(rawPart ?? '').trim().replace(/[()\s.]/g, '').toLowerCase();
  if (!clean) return '';
  const baseLower = String(baseNum || '').trim().toLowerCase();
  if (baseLower && clean.startsWith(baseLower) && /^[a-z]/i.test(clean.slice(baseLower.length))) {
    clean = clean.slice(baseLower.length);
  }
  return clean;
}

function getSingleLetterSubPart(q: any): { part: string; subObj: any } | null {
  if (!q || !Array.isArray(q.subQuestions) || q.subQuestions.length !== 1) return null;
  const subObj = q.subQuestions[0];
  if (!subObj || typeof subObj !== 'object') return null;
  const baseNum = getScopedBaseQuestionNumber(String(q.questionNumber || ''));
  const part = normalizeRelativeSubPart(subObj.part || subObj.questionNumber, baseNum);
  if (!part || !/^(?:[a-z]|[a-z](?:i{1,3}|iv))$/i.test(part)) return null;
  return { part: part.toLowerCase(), subObj };
}

function hasExplicitPrintedParentNumber(q: any, baseNum: string): boolean {
  const cleanBase = String(baseNum || '').replace(/^[ps]\d+[·\-]/i, '').trim();
  if (!cleanBase || !/^\d+$/.test(cleanBase)) return false;
  const texts: string[] = [];
  if (typeof q?.text === 'string' && q.text.trim()) texts.push(q.text.trim());
  if (Array.isArray(q?.subQuestions)) {
    for (const sq of q.subQuestions) {
      if (typeof sq?.text === 'string' && sq.text.trim()) texts.push(sq.text.trim());
    }
  }
  const escaped = cleanBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const explicitPatterns = [
    new RegExp(`^\\s*question\\s+${escaped}\\b`, 'i'),
    new RegExp(`^\\s*q\\.?\\s*${escaped}\\b`, 'i'),
    new RegExp(`^\\s*${escaped}\\s*\\([a-z]\\)`, 'i'),
    new RegExp(`^\\s*${escaped}\\s*\\.\\s*\\d+`, 'i'),
    new RegExp(`\\btotal\\s+for\\s+question\\s+${escaped}\\b`, 'i'),
  ];
  return texts.some((txt) => explicitPatterns.some((re) => re.test(txt)));
}

function collectQuestionPageIndices(q: any, fallbackIdx: number = 0): number[] {
  const pages = new Set<number>();
  if (Array.isArray(q?.sourceImageIndices)) {
    for (const p of q.sourceImageIndices) {
      if (typeof p === 'number' && Number.isFinite(p)) pages.add(p);
    }
  }
  if (typeof q?.sourceImageIndex === 'number' && Number.isFinite(q.sourceImageIndex)) {
    pages.add(q.sourceImageIndex);
  }
  if (typeof q?.pageIndex === 'number' && Number.isFinite(q.pageIndex)) {
    pages.add(q.pageIndex);
  }
  if (Array.isArray(q?.subQuestions)) {
    for (const sq of q.subQuestions) {
      if (Array.isArray(sq?.sourceImageIndices)) {
        for (const p of sq.sourceImageIndices) {
          if (typeof p === 'number' && Number.isFinite(p)) pages.add(p);
        }
      }
      if (typeof sq?.pageIndex === 'number' && Number.isFinite(sq.pageIndex)) {
        pages.add(sq.pageIndex);
      }
    }
  }
  if (pages.size === 0) pages.add(fallbackIdx);
  return Array.from(pages).sort((a, b) => a - b);
}

function extractSinglePrintedMarkFromText(text?: string): number {
  const t = String(text || '');
  if (!t) return 0;
  const m =
    t.match(/\[\s*(\d{1,2})\s*marks?\s*\]/i) ||
    t.match(/\(\s*(\d{1,2})\s*marks?\s*\)/i) ||
    t.match(/\(\s*(\d{1,2})\s*\)\s*$/m);
  if (!m) return 0;
  const val = parseInt(m[1], 10);
  return Number.isFinite(val) && val > 0 && val <= 45 ? val : 0;
}

/**
 * Deterministic post-classification / post-scheme structural reconciliation:
 * - Pass A: Merges orphan/synthetic split sub-parts (e.g. Q1[1e] on p0–p1 + Q7[7e "(continued)"] on p2)
 *   into a single unified Q7[7e] keeping printed prompt & all work lines in physical page order.
 * - Pass B: When an uploaded Mark Scheme is present, rebinds an orphan sub-part (e.g. Q1[1e] 14m)
 *   to the uniquely matching scheme key (e.g. 7e 14m) if no explicit printed parent number exists.
 */
export function reconcileOrphanSubQuestionSplits(
  questions: any[],
  opts?: { uploadedSchemeQuestions?: Record<string, any> }
): { mergedCount: number; reboundCount: number } {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { mergedCount: 0, reboundCount: 0 };
  }

  let mergedCount = 0;
  let reboundCount = 0;
  const indicesToRemove = new Set<number>();

  // Pass A: Adjacent Split Merge (e.g. Q1[e] + Q7[e (continued)] -> Q7[e])
  const indexed = questions
    .map((q, idx) => {
      const pages = collectQuestionPageIndices(q, idx);
      return { q, idx, minPage: pages[0], maxPage: pages[pages.length - 1], pages };
    })
    .sort((a, b) => a.minPage - b.minPage || a.idx - b.idx);

  for (let i = 0; i < indexed.length - 1; i++) {
    const early = indexed[i];
    if (indicesToRemove.has(early.idx)) continue;
    const later = indexed[i + 1];
    if (indicesToRemove.has(later.idx)) continue;

    const baseEarly = getScopedBaseQuestionNumber(String(early.q?.questionNumber || ''));
    const baseLater = getScopedBaseQuestionNumber(String(later.q?.questionNumber || ''));
    if (!baseEarly || !baseLater || baseEarly === baseLater) continue;

    const earlySub = getSingleLetterSubPart(early.q);
    const laterSub = getSingleLetterSubPart(later.q);
    if (!earlySub || !laterSub || earlySub.part !== laterSub.part) continue;

    const earlyIsOrphan =
      early.q.isSyntheticQuestionNumber === true ||
      (!hasExplicitPrintedParentNumber(early.q, baseEarly) && earlySub.part !== 'a');
    if (!earlyIsOrphan) continue;

    const contiguous = later.minPage <= early.maxPage + 1 && later.minPage >= early.minPage;
    if (!contiguous) continue;

    const laterIsContinuationOnly =
      isContinuationOnlyQuestionText(later.q.text || '') &&
      isContinuationOnlyQuestionText(laterSub.subObj.text || '');
    if (!laterIsContinuationOnly) continue;

    // Merge early into later (keep baseLater as the authoritative parent number)
    const earlyQText = String(early.q.text || '').trim();
    const earlySubText = String(earlySub.subObj.text || '').trim();
    later.q.text = earlyQText && !isContinuationOnlyQuestionText(earlyQText) ? earlyQText : '';
    laterSub.subObj.text = earlySubText && !isContinuationOnlyQuestionText(earlySubText) ? earlySubText : earlySubText || laterSub.subObj.text;
    laterSub.subObj.part = earlySub.part;

    const mergedWorkLines = [
      ...(Array.isArray(earlySub.subObj.studentWorkLines) ? earlySub.subObj.studentWorkLines : []),
      ...(Array.isArray(laterSub.subObj.studentWorkLines) ? laterSub.subObj.studentWorkLines : []),
    ];
    laterSub.subObj.studentWorkLines = mergedWorkLines;

    const mergedParentWorkLines = [
      ...(Array.isArray(early.q.studentWorkLines) ? early.q.studentWorkLines : []),
      ...(Array.isArray(later.q.studentWorkLines) ? later.q.studentWorkLines : []),
    ];
    if (mergedParentWorkLines.length > 0) {
      later.q.studentWorkLines = mergedParentWorkLines;
    }

    const earlyWorkStr = String(early.q.studentWork || '').trim();
    const laterWorkStr = String(later.q.studentWork || '').trim();
    if (earlyWorkStr || laterWorkStr) {
      later.q.studentWork = [earlyWorkStr, laterWorkStr].filter(Boolean).join('\n');
    }

    const earlySubPages = collectQuestionPageIndices(earlySub.subObj, early.minPage);
    const laterSubPages = collectQuestionPageIndices(laterSub.subObj, later.minPage);
    const mergedSubPages = Array.from(new Set([...earlySubPages, ...laterSubPages])).sort((a, b) => a - b);
    laterSub.subObj.sourceImageIndices = mergedSubPages;
    laterSub.subObj.pageIndex = mergedSubPages[0];

    const mergedAllPages = Array.from(new Set([...early.pages, ...later.pages])).sort((a, b) => a - b);
    later.q.sourceImageIndices = mergedAllPages;
    later.q.sourceImageIndex = mergedAllPages[0];
    later.q.pageIndex = mergedAllPages[0];

    if (early.q.hasStudentDrawing || earlySub.subObj.hasStudentDrawing) {
      later.q.hasStudentDrawing = true;
      laterSub.subObj.hasStudentDrawing = laterSub.subObj.hasStudentDrawing || earlySub.subObj.hasStudentDrawing;
    }
    const mergedDrawings = [
      ...(Array.isArray(early.q.studentDrawingPages) ? early.q.studentDrawingPages : []),
      ...(Array.isArray(later.q.studentDrawingPages) ? later.q.studentDrawingPages : []),
    ];
    if (mergedDrawings.length > 0) {
      later.q.studentDrawingPages = mergedDrawings.sort((a: any, b: any) => (a?.pageIndex ?? 0) - (b?.pageIndex ?? 0));
    }

    // Update bounds so a 3-way chain merges cleanly if present
    later.minPage = mergedAllPages[0];
    later.maxPage = mergedAllPages[mergedAllPages.length - 1];
    later.pages = mergedAllPages;
    delete later.q.isSyntheticQuestionNumber;

    indicesToRemove.add(early.idx);
    mergedCount++;
  }

  if (indicesToRemove.size > 0) {
    const kept = questions.filter((_, idx) => !indicesToRemove.has(idx));
    questions.length = 0;
    questions.push(...kept);
  }

  // Pass B: Uploaded MS Orphan Rebinding
  const msQuestions = opts?.uploadedSchemeQuestions;
  if (msQuestions && typeof msQuestions === 'object' && Object.keys(msQuestions).length > 0) {
    const schemeEntries: Array<{ rawKey: string; base: string; part: string; totalMarks: number }> = [];
    for (const [rawKey, entry] of Object.entries(msQuestions)) {
      const cleanKey = String(rawKey || '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
      const base = getScopedBaseQuestionNumber(cleanKey);
      if (!base) continue;
      const part = normalizeRelativeSubPart(cleanKey, base);
      const totalMarks = Number((entry as any)?.totalMarks ?? (entry as any)?.maxMarks ?? (entry as any)?.marks ?? 0) || 0;
      schemeEntries.push({ rawKey, base, part, totalMarks });
    }

    const existingBases = new Set(
      questions
        .map((q) => getScopedBaseQuestionNumber(String(q?.questionNumber || '')))
        .filter(Boolean)
    );

    for (const q of questions) {
      if (!q) continue;
      const baseQ = getScopedBaseQuestionNumber(String(q.questionNumber || ''));
      if (!baseQ) continue;
      const alreadyMatchesScheme = schemeEntries.some((se) => se.base === baseQ);
      if (alreadyMatchesScheme) continue;

      const singleSub = getSingleLetterSubPart(q);
      if (!singleSub) continue;

      const isOrphan =
        q.isSyntheticQuestionNumber === true ||
        (!hasExplicitPrintedParentNumber(q, baseQ) && singleSub.part !== 'a');
      if (!isOrphan) continue;

      const candidates = schemeEntries.filter(
        (se) => se.part === singleSub.part && !existingBases.has(se.base)
      );
      if (candidates.length !== 1) continue;

      const cand = candidates[0];
      const printedMarks = extractSinglePrintedMarkFromText(singleSub.subObj.text || q.text);
      if (printedMarks > 0 && cand.totalMarks > 0 && printedMarks !== cand.totalMarks) {
        continue;
      }

      existingBases.delete(baseQ);
      existingBases.add(cand.base);
      q.questionNumber = cand.base;
      delete q.isSyntheticQuestionNumber;
      reboundCount++;
    }
  }

  return { mergedCount, reboundCount };
}

function hasNodeStudentWork(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.hasStudentDrawing === true) return true;
  if (Array.isArray(node.studentWorkLines) && node.studentWorkLines.length > 0) return true;
  if (typeof node.studentWork === 'string') {
    const t = node.studentWork.trim();
    if (t.length > 0 && t.toLowerCase() !== 'null') return true;
  }
  return false;
}

const PROMPT_STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'they', 'them', 'their', 'have', 'will', 'would', 'could',
  'about', 'which', 'there', 'because', 'more', 'most', 'also', 'into', 'than', 'then', 'when',
  'where', 'what', 'been', 'were', 'being', 'some', 'such', 'other', 'using', 'reference', 'extract',
  'information', 'provided', 'answer', 'question', 'marks', 'mark', 'likely', 'possible',
]);

function computePromptOverlap(textA: string, textB: string): number {
  const tokenize = (s: string) =>
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !PROMPT_STOP_WORDS.has(w))
    );
  const setA = tokenize(textA);
  const setB = tokenize(textB);
  if (setA.size < 2 || setB.size < 2) return 0;
  let overlap = 0;
  setA.forEach((tok) => {
    if (setB.has(tok)) overlap++;
  });
  return overlap / Math.min(setA.size, setB.size);
}

interface SchemeSubPartIndexEntry {
  exists: boolean;
  totalMarks: number;
  subParts: Set<string>;
  textByPart: Map<string, string>;
}

function buildSchemeSubPartIndex(markingScheme: any): Map<string, SchemeSubPartIndexEntry> {
  const index = new Map<string, SchemeSubPartIndexEntry>();
  if (!markingScheme) return index;

  const ensure = (base: string): SchemeSubPartIndexEntry => {
    if (!index.has(base)) {
      index.set(base, { exists: true, totalMarks: 0, subParts: new Set(), textByPart: new Map() });
    }
    return index.get(base)!;
  };

  const registerKey = (rawKey: string, val: any) => {
    const cleanKey = String(rawKey || '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
    const base = getScopedBaseQuestionNumber(cleanKey);
    if (!base) return;
    const entry = ensure(base);
    const relPart = normalizeRelativeSubPart(cleanKey, base);
    const marksVal = Number(val?.totalMarks ?? val?.maxMarks ?? val?.marks ?? (typeof val === 'number' ? val : 0)) || 0;
    if (relPart) {
      entry.subParts.add(relPart);
      const qText = String(val?.questionText ?? val?.text ?? val?.question ?? '').trim();
      if (qText && !entry.textByPart.has(relPart)) {
        entry.textByPart.set(relPart, qText);
      }
    } else if (marksVal > entry.totalMarks) {
      entry.totalMarks = marksVal;
    }
  };

  if (markingScheme instanceof Map) {
    for (const [mapKey, entryObj] of markingScheme.entries()) {
      if (!entryObj || typeof entryObj !== 'object' || entryObj.isGeneric) continue;
      const baseFromKey = getScopedBaseQuestionNumber(String(entryObj.questionNumber || String(mapKey).split('_')[0] || ''));
      if (!baseFromKey) continue;
      const info = ensure(baseFromKey);
      const tMarks = Number(entryObj.totalMarks ?? entryObj.maxMarks ?? 0) || 0;
      if (tMarks > info.totalMarks) info.totalMarks = tMarks;
      const subNums = Array.isArray(entryObj.subQuestionNumbers) ? entryObj.subQuestionNumbers : [];
      for (const sn of subNums) registerKey(String(sn), null);
      if (entryObj.subQuestionMaxScores && typeof entryObj.subQuestionMaxScores === 'object') {
        for (const [sk, sv] of Object.entries(entryObj.subQuestionMaxScores)) registerKey(sk, sv);
      }
      if (entryObj.questionMarks?.subQuestionMarks && typeof entryObj.questionMarks.subQuestionMarks === 'object') {
        for (const [sk, sv] of Object.entries(entryObj.questionMarks.subQuestionMarks)) registerKey(sk, sv);
      }
      if (entryObj.subQuestionTexts && typeof entryObj.subQuestionTexts === 'object') {
        for (const [sk, sv] of Object.entries(entryObj.subQuestionTexts)) {
          const rel = normalizeRelativeSubPart(sk, baseFromKey);
          if (rel && typeof sv === 'string' && sv.trim()) info.textByPart.set(rel, sv.trim());
        }
      }
    }
    return index;
  }

  const rawQs = markingScheme?.questions;
  if (rawQs && typeof rawQs === 'object') {
    if (Array.isArray(rawQs)) {
      for (const qObj of rawQs) {
        const qn = String(qObj?.questionNumber ?? qObj?.question_number ?? qObj?.number ?? '').trim();
        if (qn) registerKey(qn, qObj);
      }
    } else {
      for (const [k, v] of Object.entries(rawQs)) {
        registerKey(k, v);
      }
    }
  }
  if (markingScheme?.subQuestionMaxScores && typeof markingScheme.subQuestionMaxScores === 'object') {
    for (const [k, v] of Object.entries(markingScheme.subQuestionMaxScores)) {
      registerKey(k, v);
    }
  }
  return index;
}

/**
 * Deterministic sub-question ownership gate:
 * Re-homes misplaced student-work sub-questions (e.g. `6c/6d/6e` attached to 1-mark MCQ `Q6`
 * after a Mapper sliding-window conflict) back onto their rightful owner (`7c/7d/7e`).
 * Supports both scheme-backed matching (official/uploaded MS) and prompt-backed matching (Generic Mode).
 */
export function rehomeMisplacedSubQuestions(params: {
  questions: any[];
  markingScheme?: any;
}): { rehomedCount: number; moves: Array<{ from: string; to: string; part: string; pages: number[] }> } {
  const questions = params.questions;
  const moves: Array<{ from: string; to: string; part: string; pages: number[] }> = [];
  if (!Array.isArray(questions) || questions.length < 2) {
    return { rehomedCount: 0, moves };
  }

  const schemeIndex = buildSchemeSubPartIndex(params.markingScheme);
  const donorBaseDirty = new Set<any>();

  for (const donorQ of questions) {
    if (!donorQ || !Array.isArray(donorQ.subQuestions) || donorQ.subQuestions.length === 0) continue;
    const baseDonor = getScopedBaseQuestionNumber(String(donorQ.questionNumber || ''));
    if (!baseDonor) continue;
    const donorScheme = schemeIndex.get(baseDonor);
    const removeIndices = new Set<number>();

    for (let si = 0; si < donorQ.subQuestions.length; si++) {
      const sq = donorQ.subQuestions[si];
      if (!sq || typeof sq !== 'object') continue;
      const relPart = normalizeRelativeSubPart(sq.part || sq.questionNumber, baseDonor);
      if (!relPart || !/^[a-z](?:i{1,3}|iv)?$/i.test(relPart)) continue;
      if (!hasNodeStudentWork(sq)) continue;

      // Never move a sub-question that IS legitimately present in the donor's marking scheme
      if (donorScheme?.exists && donorScheme.subParts.has(relPart)) continue;
      const isInvalidInDonorScheme = Boolean(donorScheme?.exists && !donorScheme.subParts.has(relPart));

      let bestCandidate: {
        targetQ: any;
        baseTarget: string;
        targetSq: any | null;
        overlap: number;
        schemeBacked: boolean;
      } | null = null;

      for (const targetQ of questions) {
        if (!targetQ || targetQ === donorQ) continue;
        const baseTarget = getScopedBaseQuestionNumber(String(targetQ.questionNumber || ''));
        if (!baseTarget || baseTarget === baseDonor) continue;

        const targetSubs = Array.isArray(targetQ.subQuestions) ? targetQ.subQuestions : [];
        const targetSq = targetSubs.find((ts: any) => normalizeRelativeSubPart(ts?.part || ts?.questionNumber, baseTarget) === relPart) || null;

        // Never overwrite a sub-question that already has student work
        if (targetSq && hasNodeStudentWork(targetSq)) continue;

        const targetScheme = schemeIndex.get(baseTarget);
        const overlap = Math.max(
          computePromptOverlap(sq.text || '', targetSq?.text || ''),
          computePromptOverlap(sq.text || '', targetScheme?.textByPart.get(relPart) || '')
        );
        const targetHasPartInScheme = Boolean(targetScheme?.subParts.has(relPart));

        const donorNum = parseInt(baseDonor.replace(/^[ps]\d+[·\-]/i, ''), 10);
        const targetNum = parseInt(baseTarget.replace(/^[ps]\d+[·\-]/i, ''), 10);
        const isAdjacent = Number.isInteger(donorNum) && Number.isInteger(targetNum) && Math.abs(targetNum - donorNum) <= 2;

        const schemeBackedMatch =
          isInvalidInDonorScheme &&
          targetHasPartInScheme &&
          (overlap >= 0.30 || (isAdjacent && Boolean(targetSq)));
        const promptBackedMatch =
          !donorScheme?.subParts.has(relPart) &&
          Boolean(targetSq) &&
          overlap >= 0.45;

        if (!schemeBackedMatch && !promptBackedMatch) continue;

        const cand = { targetQ, baseTarget, targetSq, overlap, schemeBacked: schemeBackedMatch };
        if (
          !bestCandidate ||
          (cand.schemeBacked && !bestCandidate.schemeBacked) ||
          (cand.schemeBacked === bestCandidate.schemeBacked && cand.overlap > bestCandidate.overlap)
        ) {
          bestCandidate = cand;
        }
      }

      if (!bestCandidate) continue;

      const sqPages = collectQuestionPageIndices(sq, donorQ.sourceImageIndex ?? 0);
      if (bestCandidate.targetSq) {
        const dest = bestCandidate.targetSq;
        if (Array.isArray(sq.studentWorkLines) && sq.studentWorkLines.length > 0) {
          dest.studentWorkLines = [
            ...(Array.isArray(dest.studentWorkLines) ? dest.studentWorkLines : []),
            ...sq.studentWorkLines,
          ];
        }
        if (typeof sq.studentWork === 'string' && sq.studentWork.trim()) {
          dest.studentWork = dest.studentWork && String(dest.studentWork).trim()
            ? `${String(dest.studentWork).trim()}\n${sq.studentWork.trim()}`
            : sq.studentWork.trim();
        }
        if (sq.hasStudentDrawing) {
          dest.hasStudentDrawing = true;
          if (!dest.studentDrawingPosition && sq.studentDrawingPosition) {
            dest.studentDrawingPosition = sq.studentDrawingPosition;
          }
          if (Array.isArray(sq.studentDrawingPages) && sq.studentDrawingPages.length > 0) {
            dest.studentDrawingPages = [
              ...(Array.isArray(dest.studentDrawingPages) ? dest.studentDrawingPages : []),
              ...sq.studentDrawingPages,
            ];
          }
        }
        if (!dest.text && sq.text) dest.text = sq.text;
        dest.sourceImageIndices = Array.from(new Set([...collectQuestionPageIndices(dest, sqPages[0]), ...sqPages])).sort((a, b) => a - b);
        dest.pageIndex = sqPages[0];
      } else {
        if (!Array.isArray(bestCandidate.targetQ.subQuestions)) {
          bestCandidate.targetQ.subQuestions = [];
        }
        bestCandidate.targetQ.subQuestions.push({
          ...sq,
          part: `${bestCandidate.baseTarget}${relPart}`,
          sourceImageIndices: sqPages,
          pageIndex: sqPages[0],
        });
      }

      const targetPages = collectQuestionPageIndices(bestCandidate.targetQ, sqPages[0]);
      bestCandidate.targetQ.sourceImageIndices = Array.from(new Set([...targetPages, ...sqPages])).sort((a, b) => a - b);
      bestCandidate.targetQ.sourceImageIndex = bestCandidate.targetQ.sourceImageIndices[0];

      moves.push({ from: `${baseDonor}${relPart}`, to: `${bestCandidate.baseTarget}${relPart}`, part: relPart, pages: sqPages });
      removeIndices.add(si);
      donorBaseDirty.add(donorQ);
    }

    if (removeIndices.size > 0) {
      donorQ.subQuestions = donorQ.subQuestions.filter((_: any, idx: number) => !removeIndices.has(idx));
    }
  }

  // Recompute sourceImageIndices for any donor whose misplaced sub-questions were removed
  for (const donorQ of donorBaseDirty) {
    const remainingPages = new Set<number>();
    if (Array.isArray(donorQ.studentWorkLines)) {
      for (const l of donorQ.studentWorkLines) {
        if (typeof l?.pageIndex === 'number' && Number.isFinite(l.pageIndex)) {
          remainingPages.add(l.pageIndex);
        }
      }
    }
    if (Array.isArray(donorQ.subQuestions)) {
      for (const sq of donorQ.subQuestions) {
        collectQuestionPageIndices(sq, -1).forEach((p) => {
          if (p >= 0) remainingPages.add(p);
        });
      }
    }
    if (remainingPages.size === 0) {
      const oldPages = collectQuestionPageIndices(donorQ, 0);
      remainingPages.add(oldPages[0]);
    }
    const sorted = Array.from(remainingPages).sort((a, b) => a - b);
    donorQ.sourceImageIndices = sorted;
    donorQ.sourceImageIndex = sorted[0];
    donorQ.pageIndex = sorted[0];
  }

  return { rehomedCount: moves.length, moves };
}
