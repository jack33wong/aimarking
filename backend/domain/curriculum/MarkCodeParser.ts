/**
 * Unified Mark-Code Weight & Ordinal Parser
 *
 * Single source of truth shared across `MarkingSchemeParserService`, `ScoreAuditor`,
 * and `MarkingPipelineService.applyPointBasedGuillotine`.
 *
 * Supports:
 *   - UK Maths / Science / CS codes: M1, A1, B2, P1, C1, dM1, depM1, SC1, FT1, E1, K1, R1, U1
 *   - CIE / Science sequential ordinal codes: M1 + M2 = 1 mark each (without breaking Maths standalone B2 / A2 = 2 marks)
 *   - Explicit count / AP® FRQ / SQA Nat 5 codes: "+1", "1 mark", "2 marks", "1 pt", "1", "0"
 *   - Level-of-Response & Assessment Objective tags: AO1..AO6, L1..L6 (never misread AO2 as 2 marks)
 */

const AWARDED_MARK_CODE_REGEX = /\b(?:dM|depM|SC|FT|[BMAPCKEUR])(\d+)\b/i;
const ZERO_MARK_CODE_REGEX = /^(?:(?:dM|depM|SC|FT|[BMAPCKEUR])0|0)$/i;
const ORDINAL_CANDIDATE_CODE_REGEX = /\b([BMAPC])([1-9]\d*)\b/i;

/**
 * Parses the awarded integer mark weight of an annotation (`0` for crosses, circles, and `not_attempted`).
 */
export function parseAwardedMarkValue(text: unknown, action?: string): number {
  const act = String(action || '').toLowerCase();
  if (act === 'cross' || act === 'circle' || act === 'not_attempted') return 0;

  const raw = String(text ?? '').trim();
  if (!raw) return act === 'tick' ? 1 : 0;

  // Guard: LaTeX math expressions inside annotation text are not mark codes
  const isMathExpr = /[\\{}=\^_]/.test(raw) || raw.includes('sqrt') || raw.includes('frac');
  if (isMathExpr) {
    return act === 'tick' || act === 'mark' ? 1 : 0;
  }

  // Strip Assessment Objective & Level tags (e.g. AO1, AO2, L3) so AO2 is never misread as 2 marks
  const stripped = raw.replace(/\b(?:AO|L)\d+(?::\d+)?\b/gi, ' ').trim();
  if (!stripped) {
    return act === 'tick' ? 1 : 0;
  }

  if (ZERO_MARK_CODE_REGEX.test(stripped.replace(/[^a-zA-Z0-9]/g, ''))) {
    return 0;
  }

  const codeMatch = stripped.match(AWARDED_MARK_CODE_REGEX);
  if (codeMatch) return parseInt(codeMatch[1], 10);

  const explicitPts = stripped.match(/(?:^|\s|\()(?:\+)?(\d+)\s*(?:marks?|pts?|points?|m)(?:\)|$|\b)/i);
  if (explicitPts) return parseInt(explicitPts[1], 10);

  const plusMatch = stripped.match(/\+(\d+)/);
  if (plusMatch) return parseInt(plusMatch[1], 10);

  const fracMatch = stripped.match(/(\d+)\s*\/\s*\d+/);
  if (fracMatch) return parseInt(fracMatch[1], 10);

  const digits = stripped.replace(/\D/g, '');
  if (digits.length > 0) {
    const num = parseInt(digits, 10);
    if (!Number.isNaN(num)) return num;
  }

  return act === 'tick' || act === 'mark' ? 1 : 0;
}

/**
 * Parses attempted mark weight (counting `M0` / `B0` / `0` crosses as 1 attempted mark slot).
 */
export function parseAttemptedMarkWeight(text: unknown, action?: string): number {
  const act = String(action || '').toLowerCase();
  if (act === 'circle' || act === 'not_attempted') return 0;
  const clean = String(text ?? '').trim().replace(/[^a-zA-Z0-9]/g, '');
  if (ZERO_MARK_CODE_REGEX.test(clean) || act === 'cross') {
    const awardedStyle = parseAwardedMarkValue(text, 'tick');
    return awardedStyle > 0 ? awardedStyle : 1;
  }
  return parseAwardedMarkValue(text, action);
}

/**
 * Sums integer weights from parsed mark-scheme `marks` arrays (`[{ mark: "M1" }, { mark: "A1" }]` -> `2`).
 */
export function sumSchemeMarkWeights(marks: unknown): number {
  if (typeof marks === 'number') return marks;
  if (!Array.isArray(marks)) return 0;

  return marks.reduce((sum: number, m: any) => {
    if (typeof m === 'object' && m !== null && typeof m.weight === 'number' && m.weight > 0) {
      return sum + m.weight;
    }
    const code = String(typeof m === 'object' && m !== null ? (m.mark ?? m.code ?? '') : m).trim();
    if (!code) return sum;

    const explicitCount = code.match(/(?:^|\s|\()(?:\+)?(\d+)\s*(?:marks?|pts?|points?|m)(?:\)|$|\b)/i);
    if (explicitCount) return sum + Number(explicitCount[1]);

    const bareNum = code.match(/^\+?(\d+)$/);
    if (bareNum) return sum + Number(bareNum[1]);

    const codeNum = code.match(/^(?:dM|depM|M|A|B|P|C|K|E|R|U|SC|FT)\s*(\d+)$/i);
    if (codeNum) return sum + Number(codeNum[1]);

    if (/^AO\d+(?::\d+)?$/i.test(code)) return sum + 1;
    return sum;
  }, 0);
}

/**
 * Computes effective mark values per annotation inside a single sub-question bucket,
 * resolving CIE / Science sequential ordinal mark codes (`M1, M2` = 1 mark each, or `M2 + M0` on a 2-mark budget)
 * WITHOUT turning a standalone Maths `B2` on a 1-mark official budget into 1 mark!
 */
export function computeBucketEffectiveMarkValues(
  annotations: any[],
  subBudget: number,
  options: { bypassSubGuillotineForGeneric?: boolean } = {}
): Map<any, number> {
  const effectiveMap = new Map<any, number>();
  const bypass = Boolean(options.bypassSubGuillotineForGeneric);
  const hasExplicitSubBudget = subBudget > 0 && subBudget < 99 && !bypass;

  const nonMeta = (annotations || []).filter(
    (a) => a && a.action !== 'not_attempted' && !a.isUnattempted && a.action !== 'circle'
  );

  const letterOrdinals = new Map<string, Set<number>>();
  let rawAttemptedWeightSum = 0;

  for (const ann of nonMeta) {
    const rawCode = String(ann.text || '').trim().replace(/\b(?:AO|L)\d+\b/gi, ' ').trim();
    const m = rawCode.match(ORDINAL_CANDIDATE_CODE_REGEX);
    if (m) {
      const letter = m[1].toUpperCase();
      const num = parseInt(m[2], 10);
      if (num >= 1) {
        if (!letterOrdinals.has(letter)) letterOrdinals.set(letter, new Set());
        letterOrdinals.get(letter)!.add(num);
      }
    }
    rawAttemptedWeightSum += parseAttemptedMarkWeight(ann.text || '0', ann.action);
  }

  const ordinalLetters = new Set<string>();
  for (const [letter, nums] of letterOrdinals.entries()) {
    if (nums.has(1) && Array.from(nums).some((n) => n >= 2)) {
      ordinalLetters.add(letter);
    }
  }

  // Require >= 2 annotations in the bucket before inferring ordinal indexing from budget overflow,
  // so a single standalone `B2` (2 marks) on a 1-mark official budget is properly guillotined.
  const treatBucketCodesAsOrdinal = Boolean(
    hasExplicitSubBudget &&
      nonMeta.length >= 2 &&
      nonMeta.length <= subBudget &&
      rawAttemptedWeightSum > subBudget
  );

  for (const ann of annotations || []) {
    const rawVal = parseAwardedMarkValue(ann?.text || '0', ann?.action);
    if (rawVal > 1) {
      const rawCode = String(ann?.text || '').trim().replace(/\b(?:AO|L)\d+\b/gi, ' ').trim();
      const m = rawCode.match(ORDINAL_CANDIDATE_CODE_REGEX);
      if (m && (ordinalLetters.has(m[1].toUpperCase()) || treatBucketCodesAsOrdinal)) {
        effectiveMap.set(ann, 1);
        continue;
      }
    }
    effectiveMap.set(ann, rawVal);
  }

  return effectiveMap;
}
