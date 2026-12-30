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
      if (nk && /\d/.test(nk)) scores.set(nk, Number(v) || 0);
    }
    for (const [k, v] of Object.entries(parsedScheme?.questions || {})) {
      const nk = normQuestionKey(k);
      if (!nk || !/\d/.test(nk) || scores.has(nk)) continue;
      const qObj = v as any;
      const marksArr = Array.isArray(qObj?.marks) ? qObj.marks : [];
      const isAoLabeled =
        marksArr.length > 0 &&
        marksArr.every((m: any) =>
          /^AO\d+(?::\d+)?$/i.test(String(typeof m === 'object' && m !== null ? (m.mark ?? m.code ?? '') : m).trim())
        );
      let fallbackScore = sumSchemeMarkWeights(qObj?.marks) || 0;
      const explicitTotal = Number(qObj?.totalMarks || qObj?.maxMarks || 0);
      const contentPlusSpag = Number(qObj?.contentMaxMarks || 0) + Number(qObj?.spagMaxMarks || 0);
      let levelsMax = 0;
      if (Array.isArray(qObj?.levels)) {
        for (const lvl of qObj.levels) {
          const nums = String(lvl?.maxMarks ?? lvl?.markRange ?? '').match(/\d+/g)?.map(Number) || [];
          if (nums.length > 0) levelsMax = Math.max(levelsMax, ...nums);
        }
      }
      if (!(fallbackScore > 0) || isAoLabeled || contentPlusSpag > 0 || levelsMax > 0) {
        fallbackScore = Math.max(fallbackScore, explicitTotal, contentPlusSpag, levelsMax);
      }
      scores.set(nk, fallbackScore || 0);
    }
    return scores;
  }

  static isMultiOptionPaperSubject(subject?: string, paperCode?: string): boolean {
    const s = String(subject || '').toLowerCase();
    const c = String(paperCode || '').toLowerCase();
    if (/\b(math|mathematics|further\s+maths|biology|chemistry|physics|combined\s+science|trilogy|synergy|english\s+language|computer\s+science)\b/i.test(s)) {
      return false;
    }
    if (/(?:^|[^a-z0-9])(8702|1et0|4et1|j352|c720|9et0|7712|7717|0475|9695|8145|1hi0|j410|j411|7041|7042|9hi0|0470|9489|8062|8063|1ra0|1rb0|j625|7062|9rs0|8035|1ga0|1gb0|j383|j384|7037|9ge0|0460|9696|8192|7192|7152|9pl0|wec11|wec12|wec13|wec14|wbs11|wbs12|wbs13|wbs14|9ec0|8ec0|7135|7136|9708)(?:[^a-z0-9]|$)/i.test(c)) {
      return true;
    }
    return /\b(english\s+literature|literature\s+in\s+english|history|religious\s+studies|geography|sociology|classical\s+civilisation|philosophy|politics|drama|theatre|film\s+studies|media\s+studies|law|economics|business|business\s+studies|psychology|accounting|physical\s+education|music|design\s+and\s+technology|environmental|global\s+perspectives|travel\s+and\s+tourism|citizenship|health\s+and\s+social\s+care|modern\s+languages|french|spanish|german|chinese|arabic)\b/i.test(s);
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
      const extractLeadingRoman = (p: string): string | null => {
        const m = p.match(/^((?:viii|vii|iii|vi|iv|ii|ix|i|v|x))(?:[a-z]|$)/i);
        return m && ROMANS.includes(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
      };
      const leadingRomans = subParts.map(extractLeadingRoman);
      const isRomanOnly =
        subParts.every((p) => ROMANS.includes(p)) ||
        (leadingRomans.every((r) => r !== null) &&
          leadingRomans.some((r) => r === 'i' || r === 'ii' || r === 'iii' || r === 'iv'));
      const letterIdx = isRomanOnly ? [] : (subParts.map((p) => p.match(/^([a-z])/)?.[1]).filter(Boolean) as string[]);

      if (isRomanOnly) {
        const presentRomans = Array.from(new Set(leadingRomans.filter(Boolean) as string[]));
        const maxIdx = Math.max(...presentRomans.map((r) => ROMANS.indexOf(r)));
        const missing = ROMANS.slice(0, maxIdx + 1)
          .filter((r) => !presentRomans.includes(r))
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

    const guidanceText = String(parsedScheme?.generalMarkingGuidance || '');
    const hasOptionalGuidanceCue = /\b(?:answer\s+(?:one|two|1|2)\s+question|choose\s+(?:one|two|1|2)\s+question|optional\s+(?:question|section))\b/i.test(guidanceText);
    const isMultiOptionScheme =
      parsedScheme?.examDetails?.hasOptionalQuestions === true ||
      hasOptionalGuidanceCue ||
      this.isMultiOptionPaperSubject(parsedScheme?.examDetails?.subject, parsedScheme?.examDetails?.paperCode);
    const hasStrongStructuralCompleteness =
      reasons.length === 0 &&
      dc?.isComplete !== false &&
      String(dc?.isComplete ?? '').toLowerCase() !== 'false' &&
      baseNums.length >= 3 &&
      schemeTotalMarks >= 40;

    const promotedSpagTotal = Object.values(parsedScheme?.questions || {}).reduce<number>(
      (sum, q: any) => sum + (Number(q?.spagMaxMarks || 0) || 0),
      0
    );

    if (!expectedTotalMarks) {
      if (isMultiOptionScheme && hasStrongStructuralCompleteness) {
        warnings.push(
          `Multi-option official scheme verified structurally (Q1–Q${maxBase}, ${schemeTotalMarks} total option marks; single paper total not stated on cover)`
        );
      } else {
        reasons.push('Cannot verify completeness: paper total marks not stated on question paper cover or mark scheme');
      }
    } else if (schemeTotalMarks !== expectedTotalMarks) {
      if (promotedSpagTotal > 0 && schemeTotalMarks - promotedSpagTotal === expectedTotalMarks) {
        warnings.push(
          `Scheme total (${schemeTotalMarks}) matches paper total (${expectedTotalMarks}) plus ${promotedSpagTotal} promoted SPaG marks`
        );
      } else if (isMultiOptionScheme && hasStrongStructuralCompleteness && schemeTotalMarks > expectedTotalMarks) {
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

  static extractPrintedMarksFromText(text?: string): number | null {
    const raw = String(text || '').trim();
    if (!raw) return null;

    // 1. Explicit "(Total for Question X = 8 marks)" / "(Total 8 marks)"
    const totalMatch = raw.match(/\(\s*total(?:\s+for\s+question\s+\d+[a-z]?)?\s*(?:=|:|is)?\s*(\d{1,2})\s*marks?\s*\)/i);
    if (totalMatch) {
      const n = parseInt(totalMatch[1], 10);
      if (n >= 1 && n <= 60) return n;
    }

    // 2. Explicit "[4 marks]" / "(4 marks)" / "[1 mark]"
    const explicitMarks = Array.from(raw.matchAll(/[[(]\s*(\d{1,2})\s*marks?\s*[\])]/gi));
    if (explicitMarks.length > 0) {
      const n = parseInt(explicitMarks[explicitMarks.length - 1][1], 10);
      if (n >= 1 && n <= 60) return n;
    }

    // 3. Trailing "(4)" or "[4]" at the end of a question/sub-question stem
    const trailingMatch = raw.match(/(?:^|\s)[\[(]\s*(\d{1,2})\s*[\])]\s*$/);
    if (trailingMatch) {
      const n = parseInt(trailingMatch[1], 10);
      if (n >= 1 && n <= 50) return n;
    }

    return null;
  }

  static selectBlankPagesForStandaloneQuestionPaper(
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string; marks?: number | null }>,
    blankMappedPages?: BlankMappedPageForCatalog[]
  ): {
    canComplete: boolean;
    pagesToExtract: BlankMappedPageForCatalog[];
    missingBases: string[];
    allMappedBases: string[];
  } {
    const allBaseSet = new Set<string>();
    const basesWithText = new Set<string>();

    for (const q of extractedQuestions || []) {
      const nk = normQuestionKey(String(q.questionNumber || ''));
      const base = nk ? getBaseQuestionNumber(nk) || nk : '';
      if (!base || !/^\d+$/.test(base)) continue;
      allBaseSet.add(base);
      if (String(q.text || '').trim().length > 0) {
        basesWithText.add(base);
      }
    }

    for (const p of blankMappedPages || []) {
      for (const qn of p.questionNumbers || []) {
        const nk = normQuestionKey(String(qn || ''));
        const base = nk ? getBaseQuestionNumber(nk) || nk : '';
        if (base && /^\d+$/.test(base)) allBaseSet.add(base);
      }
    }

    const baseNums = Array.from(allBaseSet)
      .map((b) => parseInt(b, 10))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    if (baseNums.length < 3 || baseNums[0] !== 1) {
      return { canComplete: false, pagesToExtract: [], missingBases: [], allMappedBases: baseNums.map(String) };
    }

    // Contiguity gate BEFORE spending any LLM tokens on blank-page extraction
    const maxBase = baseNums[baseNums.length - 1];
    const baseNumSet = new Set(baseNums);
    for (let i = 1; i <= maxBase; i++) {
      if (!baseNumSet.has(i)) {
        return { canComplete: false, pagesToExtract: [], missingBases: [], allMappedBases: baseNums.map(String) };
      }
    }

    const missingBases = baseNums.map(String).filter((b) => !basesWithText.has(b));
    if (missingBases.length === 0) {
      return { canComplete: true, pagesToExtract: [], missingBases: [], allMappedBases: baseNums.map(String) };
    }

    const coveredBases = new Set<string>();
    const pagesToExtract: BlankMappedPageForCatalog[] = [];
    for (const page of blankMappedPages || []) {
      if (!page?.imageData || !Array.isArray(page.questionNumbers) || page.questionNumbers.length === 0) continue;
      const pageBases = new Set(
        page.questionNumbers
          .map((q) => {
            const nk = normQuestionKey(String(q || ''));
            return nk ? getBaseQuestionNumber(nk) || nk : '';
          })
          .filter(Boolean)
      );
      if (missingBases.some((b) => pageBases.has(b))) {
        pagesToExtract.push(page);
        missingBases.forEach((b) => {
          if (pageBases.has(b)) coveredBases.add(b);
        });
      }
    }

    const allCovered = missingBases.every((b) => coveredBases.has(b));
    return {
      canComplete: allCovered && pagesToExtract.length > 0,
      pagesToExtract: allCovered ? pagesToExtract : [],
      missingBases,
      allMappedBases: baseNums.map(String),
    };
  }

  static assessStandaloneQuestionPaperCompleteness(params: {
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
    paperStatedTotal?: number | null;
    paperStatedQuestionCount?: number | null;
    subject?: string;
    paperCode?: string;
    coverEvidenceText?: string;
    optionalGroups?: Array<{ questions: string[]; choose: number }>;
  }): {
    isComplete: boolean;
    reasons: string[];
    warnings: string[];
    extractedTotalMarks: number;
    expectedTotalMarks: number | null;
    baseQuestionCount: number;
    subQuestionCount: number;
    questionMarksMap: Map<string, number>;
  } {
    const {
      extractedQuestions,
      paperStatedTotal,
      paperStatedQuestionCount,
      subject,
      paperCode,
      coverEvidenceText = '',
      optionalGroups,
    } = params;

    const reasons: string[] = [];
    const warnings: string[] = [];
    const expectedTotalMarks = toPositiveInt(paperStatedTotal);
    const expectedQuestionCount = toPositiveInt(paperStatedQuestionCount);

    // Group extracted items by base question, keeping text + resolved marks per key without double-counting
    const byBase = new Map<
      string,
      {
        parentText: string;
        parentMarks: number | null;
        subs: Map<string, { text: string; marks: number | null }>;
      }
    >();

    for (const q of extractedQuestions || []) {
      const nk = normQuestionKey(String(q.questionNumber || ''));
      if (!nk) continue;
      const base = getBaseQuestionNumber(nk) || nk;
      if (!/^\d+$/.test(base)) continue;

      if (!byBase.has(base)) {
        byBase.set(base, { parentText: '', parentMarks: null, subs: new Map() });
      }
      const entry = byBase.get(base)!;
      const text = String(q.text || '').trim();
      const explicitMarks = toPositiveInt(q.marks) ?? this.extractPrintedMarksFromText(text);

      if (nk === base) {
        if (text && !entry.parentText) entry.parentText = text;
        if (explicitMarks && !entry.parentMarks) entry.parentMarks = explicitMarks;
      } else {
        const existingSub = entry.subs.get(nk);
        entry.subs.set(nk, {
          text: existingSub?.text || text,
          marks: existingSub?.marks ?? explicitMarks,
        });
        if (q.parentText && !entry.parentText) {
          entry.parentText = String(q.parentText).trim();
        }
      }
    }

    const baseNums = Array.from(byBase.keys())
      .map((b) => parseInt(b, 10))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    if (baseNums.length < 3) {
      reasons.push(`Too few questions extracted (${baseNums.length}; minimum 3 required for standalone QP cataloging)`);
    }
    if (baseNums.length > 0 && baseNums[0] !== 1) {
      reasons.push(`Questions do not start at Q1 (starts at Q${baseNums[0]})`);
    }

    const missingBases: number[] = [];
    if (baseNums.length > 0) {
      const baseSet = new Set(baseNums);
      const maxBase = baseNums[baseNums.length - 1];
      for (let i = 1; i <= maxBase; i++) {
        if (!baseSet.has(i)) missingBases.push(i);
      }
    }
    if (missingBases.length > 0) {
      reasons.push(`Missing question number(s): ${missingBases.join(', ')}`);
    }

    // Compute double-count-safe marks per base question:
    // If leaf sub-questions have marks, sum ONLY leaf sub-questions; otherwise use parentMarks.
    const questionMarksMap = new Map<string, number>();
    let extractedTotalMarks = 0;
    let subQuestionCount = 0;
    const missingTextBases: string[] = [];
    const missingMarksBases: string[] = [];

    for (const num of baseNums) {
      const base = String(num);
      const entry = byBase.get(base)!;
      subQuestionCount += entry.subs.size;

      const hasAnySubText = Array.from(entry.subs.values()).some((s) => s.text.length > 0);
      if (!entry.parentText && !hasAnySubText) {
        missingTextBases.push(base);
      }

      let baseMarks = 0;
      if (entry.subs.size > 0) {
        let leafSum = 0;
        for (const [subKey, sub] of entry.subs.entries()) {
          if (sub.marks && sub.marks > 0) {
            questionMarksMap.set(subKey, sub.marks);
            leafSum += sub.marks;
          }
        }
        // Prefer leaf sum to prevent double-counting with parent "(Total for Question X = N marks)"
        baseMarks = leafSum > 0 ? leafSum : entry.parentMarks || 0;
      } else {
        baseMarks = entry.parentMarks || 0;
      }

      if (baseMarks > 0) {
        questionMarksMap.set(base, baseMarks);
        extractedTotalMarks += baseMarks;
      } else {
        missingMarksBases.push(base);
      }
    }

    if (missingTextBases.length > 0) {
      reasons.push(`Missing question text for Q${missingTextBases.join(', ')}`);
    }

    // Reject choice-box boilerplate stems (e.g. "Write the answer to your SECOND chosen question here")
    const CHOICE_BOX_BOILERPLATE_REGEX =
      /write\s+the\s+answer\s+to\s+your\s+(?:first|second|third|fourth|chosen)\s+chosen\s+question\s+here|indicate\s+which\s+question\s+you\s+are\s+answering\s+by\s+marking\s+a\s+cross/i;
    const boilerplateBases = baseNums
      .map(String)
      .filter((b) => {
        const entry = byBase.get(b);
        return Boolean(entry?.parentText && CHOICE_BOX_BOILERPLATE_REGEX.test(entry.parentText));
      });
    if (boilerplateBases.length > 0) {
      reasons.push(`Boilerplate answer-box stem extracted instead of real question for Q${boilerplateBases.join(', ')}`);
    }

    const hasOptionalQuestionDirective = baseNums.some((num) => {
      const txt = byBase.get(String(num))?.parentText || '';
      return /(?:^|[\n\r])\s*(?:EITHER|OR)\b|\b(?:answer\s+one\s+question|choose\s+one\s+question)\b/i.test(txt);
    });
    const hasExplicitOptionalGroups = Array.isArray(optionalGroups) && optionalGroups.length > 0;
    const isOptionalPaper =
      hasExplicitOptionalGroups ||
      this.isMultiOptionPaperSubject(subject, paperCode) ||
      hasOptionalQuestionDirective ||
      /\b(?:choose\s+(?:one|two|three)|answer\s+(?:one|two|either)|either\s+question|optional\s+(?:section|question))\b/i.test(
        coverEvidenceText
      );

    // Exact optional-group arithmetic when structured optionalGroups are provided (any language/subject):
    // mandatoryMarks + sum(group.choose * maxOptionMarks)
    let optionalAdjustedTotalMarks = extractedTotalMarks;
    let exactOptionalGroupsVerified = false;
    if (hasExplicitOptionalGroups && expectedTotalMarks) {
      const coveredByGroup = new Set<string>();
      let groupMarksSum = 0;
      let validGroups = true;
      for (const grp of optionalGroups!) {
        const choose = Number(grp?.choose);
        const qs = Array.isArray(grp?.questions)
          ? Array.from(new Set(grp.questions.map((q) => getBaseQuestionNumber(String(q)) || String(q).trim()).filter((q) => q && questionMarksMap.has(q))))
          : [];
        if (!Number.isInteger(choose) || choose < 1 || qs.length <= choose) {
          validGroups = false;
          continue;
        }
        const sortedMarks = qs.map((q) => questionMarksMap.get(q) || 0).sort((a, b) => b - a);
        groupMarksSum += sortedMarks.slice(0, choose).reduce((s, m) => s + m, 0);
        qs.forEach((q) => coveredByGroup.add(q));
      }
      if (validGroups && coveredByGroup.size > 0) {
        let mandatorySum = 0;
        for (const num of baseNums) {
          const base = String(num);
          if (!coveredByGroup.has(base)) {
            mandatorySum += questionMarksMap.get(base) || 0;
          }
        }
        optionalAdjustedTotalMarks = mandatorySum + groupMarksSum;
        exactOptionalGroupsVerified = optionalAdjustedTotalMarks === expectedTotalMarks;
      }
    } else if (isOptionalPaper && expectedTotalMarks && extractedTotalMarks > expectedTotalMarks) {
      let adjustedSum = 0;
      let prevOptionalMarks: number | null = null;
      let prevWasOptional = false;
      for (const num of baseNums) {
        const base = String(num);
        const marks = questionMarksMap.get(base) || 0;
        const txt = byBase.get(base)?.parentText || '';
        const explicitEitherOr = /(?:^|[\n\r])\s*(?:EITHER|OR)\b/i.test(txt);
        const sameHighTariffRun = marks >= 15 && prevOptionalMarks !== null && marks === prevOptionalMarks;
        const isOptionalEntry = explicitEitherOr || sameHighTariffRun;

        if (marks <= 0) {
          // Unextracted marks on an optional choice (e.g. attempted question in Answer Booklet without printed total):
          // do not break the active optional group run.
          continue;
        }
        if (isOptionalEntry && prevWasOptional && prevOptionalMarks === marks) {
          // Same optional choice group (e.g. Q3=30 after Q2=30, or Q5..Q17=40 after Q4=40) — count only 1 question!
          continue;
        }
        adjustedSum += marks;
        prevOptionalMarks = marks;
        prevWasOptional = explicitEitherOr || marks >= 15;
      }
      optionalAdjustedTotalMarks = adjustedSum;
    }

    if (expectedQuestionCount && baseNums.length !== expectedQuestionCount) {
      reasons.push(`Extracted question count (${baseNums.length}) does not match front-page question count (${expectedQuestionCount})`);
    }

    if (!expectedTotalMarks) {
      if (expectedQuestionCount && baseNums.length === expectedQuestionCount && missingMarksBases.length === 0) {
        warnings.push(`Verified by front-page question count (${expectedQuestionCount} questions, ${extractedTotalMarks} extracted marks)`);
      } else {
        reasons.push('Cannot verify standalone QP completeness: front-page total marks not detected');
      }
    } else if (extractedTotalMarks === expectedTotalMarks) {
      // Exact match!
    } else if (
      exactOptionalGroupsVerified &&
      missingBases.length === 0 &&
      missingMarksBases.length === 0
    ) {
      warnings.push(
        `Multi-option question paper verified via exact optionalGroups (${optionalAdjustedTotalMarks}/${expectedTotalMarks} marks; raw sum = ${extractedTotalMarks})`
      );
    } else if (
      !hasExplicitOptionalGroups &&
      isOptionalPaper &&
      missingBases.length === 0 &&
      (optionalAdjustedTotalMarks === expectedTotalMarks ||
        (extractedTotalMarks > expectedTotalMarks &&
          (missingMarksBases.length === 0 || optionalAdjustedTotalMarks <= expectedTotalMarks)))
    ) {
      warnings.push(
        optionalAdjustedTotalMarks === expectedTotalMarks
          ? `Multi-option question paper verified (1 question counted per optional group = ${optionalAdjustedTotalMarks}/${expectedTotalMarks} marks; raw sum across all Q1–Q${baseNums[baseNums.length - 1]} = ${extractedTotalMarks})`
          : `Multi-option question paper verified: raw sum of Q1–Q${baseNums[baseNums.length - 1]} (${extractedTotalMarks}) exceeds candidate paper total (${expectedTotalMarks}); 1-per-optional-group total = ${optionalAdjustedTotalMarks}`
      );
    } else {
      reasons.push(
        `Extracted question marks sum (${extractedTotalMarks}) does not match front-page total (${expectedTotalMarks})`
      );
    }

    return {
      isComplete: reasons.length === 0,
      reasons,
      warnings,
      extractedTotalMarks,
      expectedTotalMarks,
      baseQuestionCount: baseNums.length,
      subQuestionCount,
      questionMarksMap,
    };
  }

  static mergeExtractedBlankPageQuestions(
    existingQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>,
    blankPageQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>
  ): Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }> {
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
            ...(bq.marks && !merged[existingIdx].marks ? { marks: bq.marks } : {}),
          };
        } else if (bq.marks && !merged[existingIdx].marks) {
          merged[existingIdx] = { ...merged[existingIdx], marks: bq.marks };
        }
      } else {
        indexByNormKey.set(nk, merged.length);
        merged.push({
          questionNumber: bq.questionNumber,
          text,
          ...(bq.parentText ? { parentText: bq.parentText } : {}),
          ...(bq.marks ? { marks: bq.marks } : {}),
        });
      }
    }

    return merged;
  }
}
