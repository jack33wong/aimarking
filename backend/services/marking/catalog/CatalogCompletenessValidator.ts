import { getBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import {
  normQuestionKey,
  compareCanonicalQuestionKeys,
  sumSchemeMarkWeights,
} from '../../../domain/curriculum/index.js';

export interface CompletenessReport {
  isComplete: boolean;
  reasons: string[];
  warnings: string[];
  schemeTotalMarks: number;
  expectedTotalMarks: number | null;
  expectedTotalSource: 'question_paper' | 'mark_scheme' | null;
  baseQuestionCount: number;
  subQuestionCount: number;
}

export interface BlankMappedPageForCatalog {
  pageIndex: number;
  questionNumbers: string[];
  imageData: string;
}

function toPositiveInt(v: any): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Resolves extracted paper text for a scheme key `nk` (e.g. "7b" or "13c").
 * If `nk` has no direct match in `textMap`, rolls up any extracted child sub-question texts
 * under the same base question whose normalized key starts with `nk` (e.g. "7bi" + "7bii" -> "7b"),
 * excluding any child key that has its own standalone entry in `schemeKeys`.
 */
export function resolveSubQuestionTextWithChildRollup(
  nk: string,
  baseNum: string,
  textMap: Map<string, string>,
  schemeKeys: Set<string>
): string {
  const direct = textMap.get(nk);
  if (direct && direct.trim()) return direct.trim();

  const childEntries = Array.from(textMap.entries())
    .filter(([k, val]) => {
      if (!val || !val.trim()) return false;
      if ((getBaseQuestionNumber(k) || k) !== baseNum) return false;
      if (!k.startsWith(nk) || k.length <= nk.length) return false;
      if (schemeKeys.has(k)) return false;
      return true;
    })
    .sort(([a], [b]) => compareCanonicalQuestionKeys(a, b));

  if (childEntries.length === 0) return '';
  return childEntries.map(([, val]) => val.trim()).join('\n');
}

export class CatalogCompletenessValidator {
  static collectSchemeScores(parsedScheme: any): Map<string, number> {
    const scores = new Map<string, number>();
    for (const [k, v] of Object.entries(parsedScheme?.subQuestionMaxScores || {})) {
      const nk = normQuestionKey(k);
      if (nk) scores.set(nk, Number(v) || 0);
    }
    for (const [k, v] of Object.entries(parsedScheme?.questions || {})) {
      const nk = normQuestionKey(k);
      if (!nk || scores.has(nk)) continue;
      scores.set(nk, sumSchemeMarkWeights((v as any)?.marks) || 0);
    }
    return scores;
  }

  static isMultiOptionPaperSubject(subject?: string, paperCode?: string): boolean {
    const s = String(subject || '').toLowerCase();
    const c = String(paperCode || '').toLowerCase();
    if (/\b(math|mathematics|further\s+maths|biology|chemistry|physics|combined\s+science|trilogy|synergy|english\s+language|computer\s+science)\b/i.test(s)) {
      return false;
    }
    if (/(?:^|[^a-z0-9])(8702|1et0|j352|c720|9et0|7712|7717|0475|9695|8145|1hi0|j410|j411|7041|7042|9hi0|0470|9489|8062|8063|1ra0|1rb0|j625|7062|9rs0|8035|1ga0|1gb0|j383|j384|7037|9ge0|0460|9696|8192|7192|7152|9pl0|wec11|wec12|wec13|wec14|wbs11|wbs12|wbs13|wbs14|9ec0|8ec0|7135|7136|9708)(?:[^a-z0-9]|$)/i.test(c)) {
      return true;
    }
    return /\b(english\s+literature|literature\s+in\s+english|history|religious\s+studies|geography|sociology|classical\s+civilisation|philosophy|politics|drama|theatre|film\s+studies|media\s+studies|law|economics|business|business\s+studies|psychology)\b/i.test(s);
  }

  static assessSchemeCompleteness(parsedScheme: any, paperStatedTotal?: number | null): CompletenessReport {
    const reasons: string[] = [];
    const warnings: string[] = [];
    const scores = this.collectSchemeScores(parsedScheme);
    const schemeTotalMarks = Array.from(scores.values()).reduce((s, m) => s + m, 0);

    const dc = parsedScheme?.documentCompleteness;
    if (dc && (dc.isComplete === false || String(dc.isComplete).toLowerCase() === 'false')) {
      reasons.push(`Mark scheme reported as incomplete${dc.reason ? `: ${dc.reason}` : ''}`);
    }

    const zeroScoreKeys = Array.from(scores.entries()).filter(([, m]) => !(m > 0)).map(([k]) => k);
    if (zeroScoreKeys.length > 0) {
      reasons.push(`Missing max score for: ${zeroScoreKeys.join(', ')}`);
    }

    const baseNums = Array.from(
      new Set(
        Array.from(scores.keys())
          .map((k) => Number(getBaseQuestionNumber(k)))
          .filter((n) => Number.isInteger(n) && n > 0)
      )
    ).sort((a, b) => a - b);
    const maxBase = baseNums.length > 0 ? baseNums[baseNums.length - 1] : 0;
    if (baseNums.length === 0) {
      reasons.push('No numbered questions found');
    } else {
      const missingBases: number[] = [];
      for (let i = 1; i <= maxBase; i++) {
        if (!baseNums.includes(i)) missingBases.push(i);
      }
      if (missingBases.length > 0) reasons.push(`Missing question(s): ${missingBases.join(', ')}`);
    }

    const reportedLast = toPositiveInt(getBaseQuestionNumber(String(dc?.lastQuestion || '')));
    if (reportedLast && reportedLast > maxBase) {
      reasons.push(`Mark scheme reports last question ${reportedLast} but only Q1–Q${maxBase} were extracted`);
    }

    let subQuestionCount = 0;
    for (const base of baseNums) {
      const b = String(base);
      const subParts = Array.from(scores.keys())
        .filter((k) => getBaseQuestionNumber(k) === b && k !== b)
        .map((k) => k.slice(b.length));
      subQuestionCount += subParts.length;
      if (subParts.length === 0) continue;

      const decimalIdx = subParts.map((p) => p.match(/^\.(\d+)/)?.[1]).filter(Boolean).map(Number);
      const ROMANS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];
      const isRomanOnly = subParts.every((p) => ROMANS.includes(p));
      const letterIdx = isRomanOnly ? [] : (subParts.map((p) => p.match(/^([a-z])/)?.[1]).filter(Boolean) as string[]);

      if (isRomanOnly) {
        const maxIdx = Math.max(...subParts.map((p) => ROMANS.indexOf(p)));
        const missing = ROMANS.slice(0, maxIdx + 1)
          .filter((r) => !subParts.includes(r))
          .map((r) => `${b}${r}`);
        if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
      }

      if (decimalIdx.length > 0) {
        const uniq = Array.from(new Set(decimalIdx)).sort((x, y) => x - y);
        const max = uniq[uniq.length - 1];
        const missing: string[] = [];
        for (let i = 1; i <= max; i++) {
          if (!uniq.includes(i)) missing.push(`${b}.${i}`);
        }
        if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
      }

      if (letterIdx.length > 0) {
        const uniq = Array.from(new Set(letterIdx)).sort();
        const maxCode = uniq[uniq.length - 1].charCodeAt(0);
        const missing: string[] = [];
        for (let c = 97; c <= maxCode; c++) {
          const ch = String.fromCharCode(c);
          if (!uniq.includes(ch)) missing.push(`${b}${ch}`);
        }
        if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
      }
    }

    const schemeStatedTotal = toPositiveInt(
      parsedScheme?.examDetails?.paperTotalMarks ?? parsedScheme?.examDetails?.totalMarks
    );
    const paperTotal = toPositiveInt(paperStatedTotal);
    let expectedTotalMarks: number | null = null;
    let expectedTotalSource: CompletenessReport['expectedTotalSource'] = null;
    if (paperTotal) {
      expectedTotalMarks = paperTotal;
      expectedTotalSource = 'question_paper';
      if (schemeStatedTotal && schemeStatedTotal !== paperTotal) {
        warnings.push(`Mark scheme states ${schemeStatedTotal} marks but question paper states ${paperTotal}`);
      }
    } else if (schemeStatedTotal) {
      expectedTotalMarks = schemeStatedTotal;
      expectedTotalSource = 'mark_scheme';
    }

    const isMultiOptionScheme =
      parsedScheme?.examDetails?.hasOptionalQuestions === true ||
      this.isMultiOptionPaperSubject(parsedScheme?.examDetails?.subject, parsedScheme?.examDetails?.paperCode);
    const hasStrongStructuralCompleteness =
      reasons.length === 0 && dc?.isComplete === true && baseNums.length >= 4 && schemeTotalMarks >= 60;

    if (!expectedTotalMarks) {
      if (isMultiOptionScheme && hasStrongStructuralCompleteness) {
        warnings.push(
          `Multi-option official scheme verified structurally (Q1–Q${maxBase}, ${schemeTotalMarks} total option marks; single paper total not stated on cover)`
        );
      } else {
        reasons.push('Cannot verify completeness: paper total marks not stated on question paper cover or mark scheme');
      }
    } else if (schemeTotalMarks !== expectedTotalMarks) {
      if (isMultiOptionScheme && hasStrongStructuralCompleteness && schemeTotalMarks > expectedTotalMarks) {
        warnings.push(
          `Multi-option official scheme: sum of all optional questions (${schemeTotalMarks} marks) exceeds candidate paper total (${expectedTotalMarks} marks)`
        );
      } else {
        reasons.push(
          `Mark scheme total (${schemeTotalMarks}) does not match paper total (${expectedTotalMarks}, from ${expectedTotalSource?.replace('_', ' ')})`
        );
      }
    }

    return {
      isComplete: reasons.length === 0,
      reasons,
      warnings,
      schemeTotalMarks,
      expectedTotalMarks,
      expectedTotalSource,
      baseQuestionCount: baseNums.length,
      subQuestionCount,
    };
  }

  static assessQuestionPaperCompleteness(
    parsedScheme: any,
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>
  ): { isComplete: boolean; reasons: string[]; warnings: string[] } {
    const reasons: string[] = [];
    const warnings: string[] = [];
    const scores = this.collectSchemeScores(parsedScheme);

    const extractedTexts = new Map<string, string>();
    for (const q of extractedQuestions || []) {
      const nk = normQuestionKey(String(q.questionNumber || ''));
      const text = String(q.text || '').trim();
      if (nk && text && !extractedTexts.has(nk)) extractedTexts.set(nk, text);
    }
    const extractedBases = new Set(Array.from(extractedTexts.keys()).map((k) => getBaseQuestionNumber(k) || k));
    const schemeBases = new Set(Array.from(scores.keys()).map((k) => getBaseQuestionNumber(k) || k));

    const missingBases = Array.from(schemeBases)
      .filter((b) => !extractedBases.has(b))
      .sort(compareCanonicalQuestionKeys);
    if (missingBases.length > 0) {
      reasons.push(`Question paper is missing question(s): ${missingBases.join(', ')}`);
    }

    const schemeKeySet = new Set<string>(scores.keys());
    const missingText: string[] = [];
    for (const nk of scores.keys()) {
      const base = getBaseQuestionNumber(nk) || nk;
      if (missingBases.includes(base)) continue;
      const hasSubs = Array.from(scores.keys()).some((k) => k !== base && (getBaseQuestionNumber(k) || k) === base);
      if (nk === base && hasSubs) continue;
      const resolvedText = resolveSubQuestionTextWithChildRollup(nk, base, extractedTexts, schemeKeySet);
      if (!resolvedText) missingText.push(nk);
    }
    if (missingText.length > 0) {
      reasons.push(`No question text extracted for: ${missingText.sort(compareCanonicalQuestionKeys).join(', ')}`);
    }

    const extraBases = Array.from(extractedBases).filter((b) => !schemeBases.has(b));
    if (extraBases.length > 0) {
      warnings.push(`Ignoring question number(s) not in mark scheme: ${extraBases.join(', ')}`);
    }

    return { isComplete: reasons.length === 0, reasons, warnings };
  }

  static selectBlankPagesCoveringMissingQuestions(
    parsedScheme: any,
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>,
    blankMappedPages?: BlankMappedPageForCatalog[]
  ): {
    canComplete: boolean;
    pagesToExtract: BlankMappedPageForCatalog[];
    missingBases: string[];
  } {
    if (!Array.isArray(blankMappedPages) || blankMappedPages.length === 0) {
      return { canComplete: false, pagesToExtract: [], missingBases: [] };
    }

    const scores = this.collectSchemeScores(parsedScheme);
    const extractedTexts = new Map<string, string>();
    for (const q of extractedQuestions || []) {
      const nk = normQuestionKey(String(q.questionNumber || ''));
      const text = String(q.text || '').trim();
      if (nk && text && !extractedTexts.has(nk)) extractedTexts.set(nk, text);
    }

    const schemeKeySet = new Set<string>(scores.keys());
    const missingBaseSet = new Set<string>();
    for (const nk of scores.keys()) {
      const base = getBaseQuestionNumber(nk) || nk;
      const hasSubs = Array.from(scores.keys()).some((k) => k !== base && (getBaseQuestionNumber(k) || k) === base);
      if (nk === base && hasSubs) continue;
      const resolvedText = resolveSubQuestionTextWithChildRollup(nk, base, extractedTexts, schemeKeySet);
      if (!resolvedText) missingBaseSet.add(base);
    }

    const missingBases = Array.from(missingBaseSet).sort(compareCanonicalQuestionKeys);
    if (missingBases.length === 0) {
      return { canComplete: false, pagesToExtract: [], missingBases: [] };
    }

    const coveredBases = new Set<string>();
    const pagesToExtract: BlankMappedPageForCatalog[] = [];
    for (const page of blankMappedPages) {
      if (!page?.imageData || !Array.isArray(page.questionNumbers) || page.questionNumbers.length === 0) {
        continue;
      }
      const pageBases = new Set(
        page.questionNumbers
          .map((q) => {
            const nk = normQuestionKey(String(q || ''));
            return nk ? getBaseQuestionNumber(nk) || nk : '';
          })
          .filter(Boolean)
      );
      const overlapsMissing = missingBases.some((b) => pageBases.has(b));
      if (overlapsMissing) {
        pagesToExtract.push(page);
        missingBases.forEach((b) => {
          if (pageBases.has(b)) coveredBases.add(b);
        });
      }
    }

    const allMissingCovered = missingBases.every((b) => coveredBases.has(b));
    if (!allMissingCovered || pagesToExtract.length === 0) {
      return { canComplete: false, pagesToExtract: [], missingBases };
    }

    return { canComplete: true, pagesToExtract, missingBases };
  }

  static mergeExtractedBlankPageQuestions(
    existingQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
    blankPageQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>
  ): Array<{ questionNumber?: string | null; text?: string; parentText?: string }> {
    const merged = (existingQuestions || []).map((q) => ({ ...q }));
    const indexByNormKey = new Map<string, number>();
    merged.forEach((q, idx) => {
      const nk = normQuestionKey(String(q.questionNumber || ''));
      if (nk && !indexByNormKey.has(nk)) indexByNormKey.set(nk, idx);
    });

    for (const bq of blankPageQuestions || []) {
      const nk = normQuestionKey(String(bq.questionNumber || ''));
      const text = String(bq.text || '').trim();
      if (!nk || !text) continue;
      const existingIdx = indexByNormKey.get(nk);
      if (existingIdx !== undefined) {
        if (!String(merged[existingIdx].text || '').trim()) {
          merged[existingIdx] = {
            ...merged[existingIdx],
            text,
            ...(bq.parentText && !merged[existingIdx].parentText ? { parentText: bq.parentText } : {}),
          };
        }
      } else {
        indexByNormKey.set(nk, merged.length);
        merged.push({
          questionNumber: bq.questionNumber,
          text,
          ...(bq.parentText ? { parentText: bq.parentText } : {}),
        });
      }
    }

    return merged;
  }
}
