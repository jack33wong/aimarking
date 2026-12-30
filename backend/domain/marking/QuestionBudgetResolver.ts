/**
 * Canonical Question Budget Resolver & Paper Budget Invariant Gate
 *
 * Single source of truth for Generic-Mode / QP-only / Digital-PDF mark budgets across ALL
 * exam boards (AQA decimal 01.1, Edexcel 1(a)(i), CIE 1 (a) (ii), OCR Roman numerals, single-part essays).
 *
 * Guarantees 3 universal mathematical invariants:
 *   1. No Parent-Mark Cloning: If a question has >= 2 child sub-questions, a child can NEVER
 *      inherit the parent question's total marks (eliminates 9×11=99, 9×17=153, 4/487).
 *   2. Exact Child Rollup: For every composite question with complete child budgets,
 *      `question.totalMarks === sum(subQuestionMaxScores[children])`.
 *   3. Full-Paper Checksum Audit: Verifies `sum(task.totalMarks) === coverTotalMarks` on every
 *      non-scoped full-paper upload and logs one clear `[BUDGET-AUDIT]` line.
 */

import {
  combineQuestionAndPart,
  extractQuestionScopePrefix,
  getBaseQuestionNumber,
} from '../../utils/TextNormalizationUtils.js';
import { normQuestionKey } from '../curriculum/index.js';

export interface DigitalPaperQuestion {
  questionNumber: string;
  text: string;
  parentText?: string;
  marks?: number;
  pageIndices?: number[];
}

export interface DigitalPaperStructure {
  source: 'db_qp' | 'llm_lite' | 'llm_helium';
  questions: DigitalPaperQuestion[];
  subQuestionMaxScoresByBase: Record<string, Record<string, number>>;
  questionTotalsByBase: Record<string, number>;
  extractedTotalMarks: number;
  expectedTotalMarks?: number | null;
  checksumMatched: boolean;
  pageQuestionLists?: string[][];
  optionalGroups?: Array<{ questions: string[]; choose: number }>;
}

export interface CanonicalQuestionBudget {
  baseQuestionNumber: string;
  totalMarks: number;
  subQuestionMaxScores: Record<string, number>;
  subQuestionTexts: Record<string, string>;
  hasIncompleteSubQuestionBudgets: boolean;
  source: 'db_qp' | 'digital_structure' | 'item_fallback';
}

export interface BudgetAuditReport {
  paperTotal: number | null;
  sumOfTasks: number;
  taskCount: number;
  status: 'OK' | 'MISMATCH';
  repairedQuestions: string[];
}

function cleanBaseNumber(raw?: string | number | null): string {
  const s = String(raw ?? '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
  const extracted = getBaseQuestionNumber(s);
  return extracted || s.replace(/\D/g, '');
}

function normalizeQuestionKeyForBase(
  baseQNum: string,
  rawSubKey: string,
  allowDiagonalRelative: boolean = false
): string {
  const cleanBase = cleanBaseNumber(baseQNum);
  const trimmed = String(rawSubKey ?? '').trim().replace(/^Q/i, '').replace(/[()\s]/g, '');
  if (!trimmed) return cleanBase;
  const unpadded = trimmed.replace(/^0+(?=\d)/, '');
  if (unpadded === cleanBase) {
    return allowDiagonalRelative && /^\d+$/.test(unpadded) ? `${cleanBase}.${unpadded}` : cleanBase;
  }
  // Already prefixed with "<base>." (e.g. "1.1", "10.2")
  if (unpadded.startsWith(`${cleanBase}.`)) return unpadded;
  // Already prefixed with "<base>" followed by a letter (e.g. "1a", "13ai")
  if (unpadded.startsWith(cleanBase) && /^[a-z]/i.test(unpadded.slice(cleanBase.length))) {
    return unpadded;
  }
  return combineQuestionAndPart(cleanBase, unpadded);
}

/**
 * Detects whether a score map uses pure numeric relative part keys (e.g. AQA `{ "1": 1, "2": 1, "3": 2 }`).
 * When true, a key matching `baseQNum` (e.g. `"1"` inside Q1, `"2"` inside Q2) represents diagonal sub-part
 * `1.1` / `2.2` — NOT the parent question total!
 */
function hasNumericRelativeSiblings(scoresMap?: Record<string, any> | null): boolean {
  if (!scoresMap || typeof scoresMap !== 'object') return false;
  const positiveNumericKeys = Object.entries(scoresMap)
    .filter(([, v]) => toPositiveMark(v) !== undefined)
    .map(([k]) => String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, ''))
    .filter(Boolean);
  return positiveNumericKeys.length >= 2 && positiveNumericKeys.every((k) => /^\d+$/.test(k));
}

function extractRelativePart(baseQNum: string, fullKey: string): string {
  const cleanBase = cleanBaseNumber(baseQNum);
  const trimmed = String(fullKey ?? '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
  if (!trimmed || trimmed === cleanBase) return '';
  if (trimmed.startsWith(`${cleanBase}.`)) return trimmed.slice(cleanBase.length + 1);
  if (trimmed.startsWith(cleanBase) && /^[a-z]/i.test(trimmed.slice(cleanBase.length))) {
    return trimmed.slice(cleanBase.length);
  }
  return trimmed.replace(/^\.+/, '');
}

function toPositiveMark(val: unknown): number | undefined {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Looks up a sub-question mark from any board-keyed score map (`"1"`, `".1"`, `"1.1"`, `"a"`, `"1a"`, `"ai"`, `"1ai"`).
 * Strictly refuses to fall back to the bare parent key (`scoresMap[cleanBase]`) for a distinct child sub-question.
 */
export function lookupCanonicalSubQuestionMark(
  baseQuestionNumber: string,
  rawSubKey: string,
  scoresMap?: Record<string, number> | null
): number | undefined {
  if (!scoresMap || typeof scoresMap !== 'object') return undefined;
  const cleanBase = cleanBaseNumber(baseQuestionNumber);
  const raw = String(rawSubKey ?? '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
  if (!raw) return undefined;

  const isDistinctChild = raw !== cleanBase;
  const isRelNumericMap = hasNumericRelativeSiblings(scoresMap);
  const canonicalFull = normalizeQuestionKeyForBase(cleanBase, raw);
  const relPart = isDistinctChild ? extractRelativePart(cleanBase, canonicalFull) : '';

  const candidates: string[] = [
    raw,
    canonicalFull,
    normQuestionKey(raw),
    normQuestionKey(canonicalFull),
  ];
  if (isDistinctChild && relPart) {
    candidates.push(relPart);
    candidates.push(`.${relPart}`);
    candidates.push(normQuestionKey(relPart));
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    // Hard anti-parent-leak guard: never read bare parent total for a distinct child sub-question
    // (EXCEPT when the map consists exclusively of >= 2 pure numeric relative sibling parts like {"1":1,"2":1,...})
    if (isDistinctChild && !isRelNumericMap && cand.replace(/^0+(?=\d)/, '') === cleanBase) continue;
    const direct = toPositiveMark((scoresMap as any)[cand]);
    if (direct !== undefined) return direct;
  }

  // Secondary normalized-key scan for keys with stray whitespace/punctuation/leading zeros
  const targetNorms = new Set(candidates.map((c) => normQuestionKey(c)).filter(Boolean));
  for (const [k, v] of Object.entries(scoresMap)) {
    const cleanK = String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    if (isDistinctChild && !isRelNumericMap && cleanK === cleanBase) continue;
    const val = toPositiveMark(v);
    if (val === undefined) continue;
    const nk = normQuestionKey(cleanK);
    const fullK = cleanK && isDistinctChild ? normQuestionKey(normalizeQuestionKeyForBase(cleanBase, cleanK, isRelNumericMap)) : '';
    if (targetNorms.has(nk) || (fullK && targetNorms.has(fullK))) {
      return val;
    }
  }

  return undefined;
}

/**
 * Removes structural ancestor container keys from a sub-question score map when their child leaf
 * sub-questions are also present (e.g. drops `11a: 5` when `11ai..11av` exist), preventing
 * parent+leaf double-counting while preserving sibling Roman parts (`i, ii, iii`).
 */
export function pruneAncestorSubQuestionKeys(
  baseQNum: string,
  scoreMap?: Record<string, number> | null
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!scoreMap || typeof scoreMap !== 'object') return out;
  const cleanBase = cleanBaseNumber(baseQNum);

  const entries: Array<{ key: string; rel: string; val: number }> = [];
  for (const [k, v] of Object.entries(scoreMap)) {
    const val = toPositiveMark(v);
    if (val === undefined) continue;
    const rel = extractRelativePart(cleanBase, k).toLowerCase();
    entries.push({ key: k, rel, val });
  }

  const isStructuralAncestor = (pRel: string, cRel: string): boolean => {
    if (!pRel || !cRel || pRel === cRel) return false;
    // 1. Dot-nested (e.g. "1.1" -> "1.1.1")
    if (cRel.startsWith(`${pRel}.`)) return true;
    // 2. Single non-Roman letter -> Roman numeral suffix (e.g. "a" -> "ai..av"; NEVER "i" -> "ii")
    if (pRel.length === 1 && /^[a-z]$/i.test(pRel) && !/^[ivx]$/i.test(pRel) && cRel.startsWith(pRel)) {
      const suffix = cRel.slice(pRel.length);
      if (/^(?:i{1,3}|iv|vi{0,3}|ix|x)$/i.test(suffix)) return true;
    }
    // 3. Numeric -> numeric + single letter (e.g. "1.1" -> "1.1a")
    if (/^\d+(?:\.\d+)*$/.test(pRel) && cRel.startsWith(pRel)) {
      const suffix = cRel.slice(pRel.length);
      if (/^[a-z]$/i.test(suffix)) return true;
    }
    return false;
  };

  for (const item of entries) {
    const descendants = entries.filter((other) => isStructuralAncestor(item.rel, other.rel));
    if (descendants.length > 0) {
      const descSum = descendants.reduce((acc, d) => acc + d.val, 0);
      if (descendants.length >= 2 || descSum >= item.val) {
        continue;
      }
    }
    out[item.key] = item.val;
  }

  return out;
}

/**
 * Normalizes a sub-question map (relative or full keys) into canonical full keys (`1.1`, `1a`, `13ai`).
 */
function normalizeChildScoreMap(
  baseQNum: string,
  rawMap?: Record<string, number> | null
): Record<string, number> {
  const cleanBase = cleanBaseNumber(baseQNum);
  const out: Record<string, number> = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  const allowDiag = hasNumericRelativeSiblings(rawMap);
  for (const [k, v] of Object.entries(rawMap)) {
    const mark = toPositiveMark(v);
    if (mark === undefined) continue;
    const fullKey = normalizeQuestionKeyForBase(cleanBase, k, allowDiag);
    if (!fullKey || fullKey === cleanBase) continue;
    if (!(out[fullKey] > 0)) {
      out[fullKey] = mark;
    }
  }
  return pruneAncestorSubQuestionKeys(cleanBase, out);
}

/**
 * Builds `subQuestionMaxScoresByBase` and `questionTotalsByBase` maps from a flat list of extracted questions.
 */
export function buildStructureMapsFromQuestions(questions: DigitalPaperQuestion[]): {
  subQuestionMaxScoresByBase: Record<string, Record<string, number>>;
  questionTotalsByBase: Record<string, number>;
  extractedTotalMarks: number;
} {
  const subQuestionMaxScoresByBase: Record<string, Record<string, number>> = {};
  const parentTotalsByBase: Record<string, number> = {};

  for (const q of questions || []) {
    const rawKey = String(q?.questionNumber || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    if (!rawKey) continue;
    const base = cleanBaseNumber(rawKey);
    if (!base) continue;
    const mark = toPositiveMark(q?.marks);
    if (mark === undefined) continue;

    if (rawKey === base) {
      parentTotalsByBase[base] = mark;
    } else {
      const fullKey = normalizeQuestionKeyForBase(base, rawKey);
      if (!subQuestionMaxScoresByBase[base]) subQuestionMaxScoresByBase[base] = {};
      if (!(subQuestionMaxScoresByBase[base][fullKey] > 0)) {
        subQuestionMaxScoresByBase[base][fullKey] = mark;
      }
    }
  }

  const questionTotalsByBase: Record<string, number> = {};
  const allBases = new Set([...Object.keys(parentTotalsByBase), ...Object.keys(subQuestionMaxScoresByBase)]);
  let extractedTotalMarks = 0;

  for (const base of allBases) {
    const subs = subQuestionMaxScoresByBase[base]
      ? pruneAncestorSubQuestionKeys(base, subQuestionMaxScoresByBase[base])
      : undefined;
    if (subs) {
      subQuestionMaxScoresByBase[base] = subs;
    }
    const subKeys = subs ? Object.keys(subs) : [];
    const total = subKeys.length > 0
      ? subKeys.reduce((acc, k) => acc + (subs![k] || 0), 0)
      : (parentTotalsByBase[base] || 0);
    if (total > 0) {
      questionTotalsByBase[base] = total;
      extractedTotalMarks += total;
    }
  }

  return { subQuestionMaxScoresByBase, questionTotalsByBase, extractedTotalMarks };
}

/**
 * Resolves the canonical mark budget for a Generic-Mode / QP-only question group.
 * Strict priority:
 *   1. DB QP sub-question marks (`itemMatch.subQuestionMaxScores` / `masterMatch.subQuestionMaxScores`)
 *   2. Unified Digital Paper Structure (`digitalPaperStructure.subQuestionMaxScoresByBase[base]`)
 *   3. Printed `[X marks]` in `questionText` (`estimatedTextMarks`)
 *   4. Single-part / non-cloned `itemMatch.marks`
 */
export function resolveGenericGroupBudget(params: {
  baseQuestionNumber: string;
  groupItems: Array<{
    rawQNum: string;
    questionText?: string;
    itemMatch?: any;
    estimatedTextMarks?: number;
  }>;
  masterMatch?: any;
  digitalPaperStructure?: DigitalPaperStructure | null;
}): CanonicalQuestionBudget {
  const cleanBase = cleanBaseNumber(params.baseQuestionNumber);
  const { groupItems, masterMatch, digitalPaperStructure } = params;

  const dbSubMap = masterMatch?.subQuestionMaxScores || null;
  const digitalSubMap = digitalPaperStructure?.subQuestionMaxScoresByBase?.[cleanBase] || null;
  const dbParentMarks = toPositiveMark(masterMatch?.parentQuestionMarks ?? masterMatch?.marks) ?? 0;
  const digitalParentMarks = toPositiveMark(digitalPaperStructure?.questionTotalsByBase?.[cleanBase]) ?? 0;

  const subQTexts: Record<string, string> = {};
  if (masterMatch?.subQuestionTexts && typeof masterMatch.subQuestionTexts === 'object') {
    for (const [k, v] of Object.entries(masterMatch.subQuestionTexts)) {
      if (typeof v === 'string' && v.trim()) {
        const rel = extractRelativePart(cleanBase, String(k)) || String(k).trim().replace(/^\.+/, '');
        if (rel) subQTexts[rel] = v.trim();
      }
    }
  }

  const normalizedDbSubs = normalizeChildScoreMap(cleanBase, dbSubMap);
  const normalizedDigitalSubs = normalizeChildScoreMap(cleanBase, digitalSubMap);

  // Collect all distinct child keys across groupItems, DB QP, and Digital Paper Structure
  const childKeySet = new Set<string>();
  const itemByChildKey = new Map<string, (typeof groupItems)[number]>();
  for (const item of groupItems) {
    const raw = String(item.rawQNum || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    if (!raw || raw === cleanBase) continue;
    const fullChild = normalizeQuestionKeyForBase(cleanBase, raw);
    childKeySet.add(fullChild);
    itemByChildKey.set(fullChild, item);
    if (item.questionText?.trim()) {
      const rel = extractRelativePart(cleanBase, fullChild);
      if (rel && !subQTexts[rel]) {
        subQTexts[rel] = item.questionText.trim();
      }
    }
  }
  for (const k of Object.keys(normalizedDbSubs)) childKeySet.add(k);
  for (const k of Object.keys(normalizedDigitalSubs)) childKeySet.add(k);

  const childKeys = Array.from(childKeySet);
  const subQMaxScores: Record<string, number> = {};
  let usedDbQp = false;
  let usedDigital = false;
  let missingAnyChild = false;

  if (childKeys.length > 0) {
    for (const childKey of childKeys) {
      const item = itemByChildKey.get(childKey);
      const itemDbSubs = item?.itemMatch?.subQuestionMaxScores;

      let resolved =
        lookupCanonicalSubQuestionMark(cleanBase, childKey, itemDbSubs) ??
        lookupCanonicalSubQuestionMark(cleanBase, childKey, dbSubMap);
      if (resolved !== undefined) {
        usedDbQp = true;
      } else {
        resolved = lookupCanonicalSubQuestionMark(cleanBase, childKey, digitalSubMap);
        if (resolved !== undefined) {
          usedDigital = true;
        }
      }

      if (resolved === undefined) {
        resolved = toPositiveMark(item?.estimatedTextMarks);
      }

      if (resolved === undefined) {
        const candidateItemMark = toPositiveMark(item?.itemMatch?.marks);
        const isClonedParent =
          candidateItemMark !== undefined &&
          childKeys.length >= 2 &&
          dbParentMarks > 1 &&
          candidateItemMark === dbParentMarks;
        const isExplicitSubMatch = Boolean(item?.itemMatch?.subQuestionNumber) || groupItems.length === 1;
        if (candidateItemMark !== undefined && !isClonedParent && isExplicitSubMatch) {
          resolved = candidateItemMark;
        }
      }

      if (resolved !== undefined && resolved > 0) {
        subQMaxScores[childKey] = resolved;
      } else {
        missingAnyChild = true;
      }
    }

    // Invariant 1 (Anti-Parent-Cloning): Never allow N >= 2 children to all equal the parent total
    const scoreKeys = Object.keys(subQMaxScores);
    if (
      scoreKeys.length >= 2 &&
      dbParentMarks > 1 &&
      scoreKeys.every((k) => subQMaxScores[k] === dbParentMarks)
    ) {
      scoreKeys.forEach((k) => delete subQMaxScores[k]);
      return {
        baseQuestionNumber: cleanBase,
        totalMarks: dbParentMarks,
        subQuestionMaxScores: {},
        subQuestionTexts: subQTexts,
        hasIncompleteSubQuestionBudgets: true,
        source: usedDbQp ? 'db_qp' : usedDigital ? 'digital_structure' : 'item_fallback',
      };
    }

    // Invariant 2 (Exact Child Rollup)
    const prunedSubQMaxScores = pruneAncestorSubQuestionKeys(cleanBase, subQMaxScores);
    const prunedScoreKeys = Object.keys(prunedSubQMaxScores);
    if (!missingAnyChild && prunedScoreKeys.length > 0) {
      const totalMarks = prunedScoreKeys.reduce((acc, k) => acc + prunedSubQMaxScores[k], 0);
      return {
        baseQuestionNumber: cleanBase,
        totalMarks,
        subQuestionMaxScores: prunedSubQMaxScores,
        subQuestionTexts: subQTexts,
        hasIncompleteSubQuestionBudgets: false,
        source: usedDbQp ? 'db_qp' : usedDigital ? 'digital_structure' : 'item_fallback',
      };
    }

    // Partial missing child budgets: clear poisoned/incomplete sub-budgets so GUI/prompt don't cap at partial sums.
    // Preserve authoritative DB/digital parent total when available; otherwise 0 so MarkingTaskFactory can recover.
    const authoritativeParent = dbParentMarks || digitalParentMarks || 0;
    return {
      baseQuestionNumber: cleanBase,
      totalMarks: authoritativeParent,
      subQuestionMaxScores: {},
      subQuestionTexts: subQTexts,
      hasIncompleteSubQuestionBudgets: true,
      source: dbParentMarks > 0 ? 'db_qp' : digitalParentMarks > 0 ? 'digital_structure' : 'item_fallback',
    };
  }

  // Single-part question (no child sub-questions, e.g. 40-mark essay or 8-mark standalone question)
  const singleItem = groupItems[0];
  const singleEstimated = toPositiveMark(singleItem?.estimatedTextMarks) ?? 0;
  const singleItemMark = toPositiveMark(singleItem?.itemMatch?.marks) ?? 0;
  const totalMarks = dbParentMarks || digitalParentMarks || singleEstimated || singleItemMark || 0;
  const source: CanonicalQuestionBudget['source'] =
    dbParentMarks > 0 ? 'db_qp' : digitalParentMarks > 0 ? 'digital_structure' : 'item_fallback';

  return {
    baseQuestionNumber: cleanBase,
    totalMarks,
    subQuestionMaxScores: {},
    subQuestionTexts: subQTexts,
    hasIncompleteSubQuestionBudgets: totalMarks <= 0,
    source,
  };
}

/**
 * Hard Mathematical Invariant Gate (Pillar 3) — runs once BEFORE Stage 4 Marking starts on every paper.
 * Repairs parent-mark cloning, backfills missing Generic-Mode budgets from unified DigitalPaperStructure,
 * enforces exact child rollup, and emits a single `[BUDGET-AUDIT]` checksum line.
 */
export function reconcileAndValidatePaperBudgets(params: {
  markingTasks: any[];
  digitalPaperStructure?: DigitalPaperStructure | null;
  coverTotalMarks?: number | null;
  isScopedMarking?: boolean;
}): BudgetAuditReport {
  const { markingTasks = [], digitalPaperStructure, coverTotalMarks = null, isScopedMarking = false } = params;
  const repairedQuestions: string[] = [];

  for (const task of markingTasks) {
    const scheme = task?.markingScheme;
    if (!scheme || typeof scheme !== 'object') continue;
    const baseQNum = cleanBaseNumber(task.questionNumber);
    if (!baseQNum) continue;

    const getChildEntries = (map: Record<string, any>): Array<[string, number]> =>
      Object.entries(map || {})
        .filter(([k, v]) => {
          const cleanK = String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
          return cleanK !== baseQNum && Number(v) > 0;
        })
        .map(([k, v]) => [k, Number(v)]);

    let childEntries = getChildEntries(scheme.subQuestionMaxScores || {});
    const digitalSubMap = digitalPaperStructure?.subQuestionMaxScoresByBase?.[baseQNum];
    const normalizedDigitalSubs = normalizeChildScoreMap(baseQNum, digitalSubMap);
    const hasDigitalSubs = Object.keys(normalizedDigitalSubs).length > 0;

    // Detect cloned-parent anomaly: >= 2 children ALL equal to same value > 1 matching parentQuestionMarks or overflowing cover total
    const detectClonedParent = (entries: Array<[string, number]>): { poisoned: boolean; repeatedVal: number } => {
      if (entries.length < 2) return { poisoned: false, repeatedVal: 0 };
      const vals = entries.map(([, v]) => v);
      const first = vals[0];
      if (!(first > 1) || !vals.every((v) => v === first)) return { poisoned: false, repeatedVal: 0 };
      const childSum = vals.reduce((a, b) => a + b, 0);
      const matchParent = toPositiveMark(scheme.questionDetection?.match?.parentQuestionMarks);
      const matchesParent = matchParent !== undefined && first === matchParent;
      const overflowsCover = Boolean(coverTotalMarks && coverTotalMarks > 0 && childSum > coverTotalMarks);
      return { poisoned: matchesParent || overflowsCover, repeatedVal: first };
    };

    const initialAnomaly = detectClonedParent(childEntries);
    const taskHasScopePrefix = Boolean(extractQuestionScopePrefix(String(task.questionNumber || '')));
    const printedTotalMatch = String(task.questionText || '').match(/total\s+for\s+question\s+\d+\s*(?:=|is)\s*(\d{1,3})\s*marks?/i);
    const printedTotalMarks = printedTotalMatch ? Number(printedTotalMatch[1]) : 0;
    const isLowMarkStandaloneMcq = printedTotalMarks > 0 && printedTotalMarks <= 2;

    // 1. Digital Structure Backfill & Checksum-Verified Reconciliation (Generic Mode only)
    const digitalChecksumOk = Boolean(digitalPaperStructure?.checksumMatched);
    const digitalSubSum = hasDigitalSubs
      ? Object.values(normalizedDigitalSubs).reduce((a, b) => a + b, 0)
      : 0;
    if (
      scheme.isGeneric &&
      !taskHasScopePrefix &&
      !isLowMarkStandaloneMcq &&
      hasDigitalSubs &&
      (childEntries.length === 0 ||
        !(Number(scheme.totalMarks) > 0) ||
        initialAnomaly.poisoned ||
        (digitalChecksumOk && Number(scheme.totalMarks) !== digitalSubSum))
    ) {
      scheme.subQuestionMaxScores = { ...normalizedDigitalSubs };
      scheme.totalMarks = digitalSubSum;
      scheme.parentQuestionMarks = digitalSubSum;
      scheme.hasIncompleteSubQuestionBudgets = false;
      repairedQuestions.push(baseQNum);
      continue;
    }
    if (scheme.isGeneric && !taskHasScopePrefix && !isLowMarkStandaloneMcq && !hasDigitalSubs && digitalChecksumOk) {
      const digitalBaseTotal = toPositiveMark(digitalPaperStructure?.questionTotalsByBase?.[baseQNum]);
      if (digitalBaseTotal && Number(scheme.totalMarks) !== digitalBaseTotal) {
        scheme.totalMarks = digitalBaseTotal;
        scheme.parentQuestionMarks = digitalBaseTotal;
        scheme.hasIncompleteSubQuestionBudgets = false;
        repairedQuestions.push(baseQNum);
        continue;
      }
    }

    // 2. Anti-Parent-Cloning Repair
    if (initialAnomaly.poisoned) {
      const dbRecovery = normalizeChildScoreMap(baseQNum, scheme.questionDetection?.match?.subQuestionMaxScores);
      if (Object.keys(dbRecovery).length > 0) {
        scheme.subQuestionMaxScores = dbRecovery;
        const sum = Object.values(dbRecovery).reduce((a, b) => a + b, 0);
        scheme.totalMarks = sum;
        scheme.parentQuestionMarks = sum;
        scheme.hasIncompleteSubQuestionBudgets = false;
      } else {
        scheme.subQuestionMaxScores = {};
        scheme.totalMarks = initialAnomaly.repeatedVal;
        scheme.parentQuestionMarks = initialAnomaly.repeatedVal;
        scheme.hasIncompleteSubQuestionBudgets = true;
      }
      repairedQuestions.push(baseQNum);
      continue;
    }

    // 3. Exact Child Rollup (prune nested parent+leaf duplicates first, e.g. 11a + 11ai..11av)
    if (scheme.subQuestionMaxScores && typeof scheme.subQuestionMaxScores === 'object') {
      const rawChildCount = Object.keys(scheme.subQuestionMaxScores).length;
      const prunedMap = pruneAncestorSubQuestionKeys(baseQNum, scheme.subQuestionMaxScores);
      if (Object.keys(prunedMap).length < rawChildCount) {
        scheme.subQuestionMaxScores = prunedMap;
        repairedQuestions.push(baseQNum);
      }
    }
    childEntries = getChildEntries(scheme.subQuestionMaxScores || {});
    if (childEntries.length > 0) {
      const childSum = childEntries.reduce((acc, [, v]) => acc + v, 0);
      const currentTotal = Number(scheme.totalMarks || 0);
      if (
        scheme.isGeneric ||
        currentTotal <= 0 ||
        currentTotal > childSum * 2
      ) {
        if (currentTotal !== childSum) {
          scheme.totalMarks = childSum;
          scheme.parentQuestionMarks = childSum;
          repairedQuestions.push(baseQNum);
        }
      }
    }

    // 4. Deterministic In-Scope Missing Sub-Question Recovery (e.g. prevents dropped Q1.8)
    // Only triggers for generic/digital-structure tasks where a sub-question known in DigitalPaperStructure
    // is missing from the task's extracted sub-questions AND confirmed present in OCR on task.sourcePages.
    // Guards:
    //  - Never cross-contaminate scope-prefixed questions (e.g. S4-1) with unscoped DigitalPaperStructure entries.
    //  - Never graft sub-questions onto a low-mark standalone MCQ (printed total <= 2 marks).
    if (
      scheme.isGeneric &&
      !taskHasScopePrefix &&
      !isLowMarkStandaloneMcq &&
      digitalPaperStructure?.questions?.length &&
      Array.isArray(task.sourcePages) &&
      task.sourcePages.length > 0 &&
      Array.isArray(task.mathBlocks) &&
      task.mathBlocks.length > 0
    ) {
      const knownSubNorms = new Set<string>();
      const addKnown = (raw: string) => {
        const nk = normQuestionKey(String(raw || '').trim());
        if (nk && nk !== normQuestionKey(baseQNum)) knownSubNorms.add(nk);
      };
      Object.keys(task.subQuestionPageMap || {}).forEach(addKnown);
      Object.keys(scheme.subQuestionTexts || {}).forEach(addKnown);
      if (Array.isArray(scheme.subQuestionNumbers)) {
        scheme.subQuestionNumbers.forEach(addKnown);
      }

      const sourcePageSet = new Set<number>(task.sourcePages.map((p: any) => Number(p)));
      const pageOcrTextByPage = new Map<number, string>();
      for (const b of task.mathBlocks) {
        const pIdx = Number((b as any)?.pageIndex);
        if (!sourcePageSet.has(pIdx)) continue;
        const txt = String((b as any)?.text || (b as any)?.mathpixLatex || (b as any)?.googleVisionText || '').trim();
        if (!txt) continue;
        pageOcrTextByPage.set(pIdx, `${pageOcrTextByPage.get(pIdx) || ''} ${txt}`);
      }

      const recoveredLabels: string[] = [];
      for (const dq of digitalPaperStructure.questions) {
        const rawDqKey = String(dq?.questionNumber || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
        if (!rawDqKey || rawDqKey === baseQNum) continue;
        if (cleanBaseNumber(rawDqKey) !== baseQNum) continue;
        const fullKey = normalizeQuestionKeyForBase(baseQNum, rawDqKey);
        const dqNorm = normQuestionKey(fullKey);
        if (!fullKey || fullKey === baseQNum || knownSubNorms.has(dqNorm)) continue;
        const dqMarks = toPositiveMark(dq?.marks);
        if (!dqMarks) continue;

        const dqText = String(dq?.text || '').trim();
        const dotPartMatch = fullKey.match(/^(\d+)\.(\d+)$/);
        const paddedMajor = dotPartMatch ? `0?${dotPartMatch[1]}` : '';
        const partRegex = dotPartMatch
          ? new RegExp(`(?:^|\\s)${paddedMajor}\\s*[.\\s]\\s*${dotPartMatch[2]}(?:\\s|$)`)
          : null;
        const textSnippet = dqText.toLowerCase().replace(/\s+/g, ' ').slice(0, 28);

        let matchedPage: number | null = null;
        for (const [pIdx, pOcr] of pageOcrTextByPage.entries()) {
          const ocrLower = pOcr.toLowerCase().replace(/\s+/g, ' ');
          const matchedByNumber = Boolean(partRegex && partRegex.test(ocrLower));
          const matchedByText = textSnippet.length >= 16 && ocrLower.includes(textSnippet);
          if (matchedByNumber || matchedByText) {
            matchedPage = pIdx;
            break;
          }
        }
        if (matchedPage === null) continue;

        knownSubNorms.add(dqNorm);
        if (!scheme.subQuestionMaxScores || typeof scheme.subQuestionMaxScores !== 'object') {
          scheme.subQuestionMaxScores = {};
        }
        scheme.subQuestionMaxScores[fullKey] = dqMarks;
        if (!scheme.subQuestionTexts || typeof scheme.subQuestionTexts !== 'object') {
          scheme.subQuestionTexts = {};
        }
        if (dqText && !scheme.subQuestionTexts[fullKey]) {
          scheme.subQuestionTexts[fullKey] = dqText;
        }
        if (!Array.isArray(scheme.subQuestionNumbers)) {
          scheme.subQuestionNumbers = [];
        }
        if (!scheme.subQuestionNumbers.includes(fullKey)) {
          scheme.subQuestionNumbers.push(fullKey);
        }
        if (!task.subQuestionPageMap || typeof task.subQuestionPageMap !== 'object') {
          task.subQuestionPageMap = {};
        }
        task.subQuestionPageMap[fullKey] = [matchedPage];

        const workMarker = `[SUB-QUESTION ${fullKey}]`;
        const currentWork = String(task.classificationStudentWork || '');
        if (!currentWork.toLowerCase().includes(workMarker.toLowerCase())) {
          task.classificationStudentWork =
            `${currentWork}${currentWork.trim() ? '\n\n' : ''}${workMarker}\n(Check attached page image and RAW OCR BLOCKS for student answer)`;
        }
        recoveredLabels.push(fullKey);
      }

      if (recoveredLabels.length > 0) {
        const updatedChildEntries = getChildEntries(scheme.subQuestionMaxScores || {});
        if (updatedChildEntries.length > 0) {
          const updatedSum = updatedChildEntries.reduce((acc, [, v]) => acc + v, 0);
          scheme.totalMarks = updatedSum;
          scheme.parentQuestionMarks = updatedSum;
        }
        if (!repairedQuestions.includes(baseQNum)) repairedQuestions.push(baseQNum);
        console.log(
          `🔧 [SUBQ-RECOVERY] Q${baseQNum}: Recovered missing in-scope sub-question(s) [${recoveredLabels.join(', ')}] from DigitalPaperStructure.`
        );
      }
    }
  }

  const sumOfTasks = markingTasks.reduce((acc, t) => acc + Number(t?.markingScheme?.totalMarks || 0), 0);
  const status: 'OK' | 'MISMATCH' =
    !coverTotalMarks || coverTotalMarks <= 0 || isScopedMarking || sumOfTasks === coverTotalMarks
      ? 'OK'
      : 'MISMATCH';

  console.log(
    `📐 [BUDGET-AUDIT] paperTotal=${coverTotalMarks ?? 'N/A'} | sum=${sumOfTasks} | tasks=${markingTasks.length} | source=${digitalPaperStructure?.source || 'pipeline'} | status=${status}${repairedQuestions.length > 0 ? ` | repaired=[Q${Array.from(new Set(repairedQuestions)).join(',Q')}]` : ''}`
  );

  return {
    paperTotal: coverTotalMarks && coverTotalMarks > 0 ? coverTotalMarks : null,
    sumOfTasks,
    taskCount: markingTasks.length,
    status,
    repairedQuestions: Array.from(new Set(repairedQuestions)),
  };
}
