/**
 * ClassificationDbSkipGuard
 *
 * Strict 3-layer zero-regression guardrail allowing Heavy Classification on `gemini-helium`
 * to omit re-typing printed question text (`"t"`) ONLY on verified single-paper DB matches:
 *
 *  1. Single-Paper DB Lock (`resolveSingleDbPaperCandidate`):
 *     Requires exact `paperCode` + explicit `examSeries` (with 4-digit year) resolving to
 *     EXACTLY ONE `fullExamPapers` document (no ambiguous multi-year matches like `9MA0/01`,
 *     no unofficial/practice worksheets).
 *  2. Canary Chunk-0 + Late-Page Anti-Mix Verification (`verifyCanaryChunkAndLateAnchor`):
 *     - Chunk 0 always runs WITH full `"t"`. At least 2 distinct substantive questions must
 *       match the locked DB paper (text + bigrams + numeric-token agreement to catch modified
 *       shadow papers), with 0 clear contradictions.
 *     - At least 1 back-half `Pre-Flight` `evidence_text_snippet` must match the same locked
 *       DB paper (catches stapled/mixed-year worksheets for $0 extra LLM cost).
 *  3. DB Backfill + Single-Page Self-Healing Fallback (`backfillSkippedPrintedTextFromDb`):
 *     Hydrates omitted `"t"` from DB on Chunks 1..N and flags any missing/uncataloged `qn`
 *     so the caller re-runs ONLY that single page with full `"t"`.
 */

import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import { normQuestionKey } from '../../domain/curriculum/index.js';
import { isEvalColdCache } from '../../utils/EvalEnvironment.js';
import { hasUnofficialPaperIndicators, hasVerifiedUnofficialGeometryFlag } from './MarkingHelpers.js';
import { normalizeFullPaperCode } from './PreFlightRules.js';
import { hasSeriesConflict } from './questionDetectionService.js';

export interface DbSkipContext {
  preInspectDbCandidate?: any;
  geometryResults?: any[];
  geoPaperCodeHint?: string;
  customText?: string;
  /** True when user attached a Mark Scheme (so Auto-Catalog needs full verbatim question text) */
  hasUploadedMarkScheme?: boolean;
  /** True when any student/QP page comes from a born-digital PDF eligible for Auto-Catalog; false for scanned/photographed QPs */
  isDigitalQp?: boolean;
  /** Optional map of pageIndex -> true if page originates from a born-digital PDF (prevents reversing digital PDFs) */
  isBornDigitalByPageIndex?: Map<number, boolean>;
  /** Optional map of pageIndex -> embedded digital PDF page text (used to skip blank lined QP continuation pages) */
  pageTextByPageIndex?: Map<number, string>;
  /** Optional callback to atomically reverse a scanned multi-page PDF segment [startPos..endPos] across all pipeline arrays */
  onReversePageSegment?: (startPos: number, endPos: number) => void;
  /** Optional injection for deterministic offline unit tests */
  allDbPapers?: any[];
}

export const SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE = `\n\n**SLIM NON-DB QUESTION-TEXT MODE (CRITICAL — SAVES OUTPUT TOKENS)**:
- This paper is NOT in the official database and has NO attached mark scheme to auto-catalog.
- For every question and sub-question, write ONLY a concise **<= 10-word stem summary + printed mark allocation** in \`"t"\` (e.g. \`"Explain importance of AVN delay [2]"\`, \`"Define polysaccharide [2]"\`, \`"Calculate price elasticity of supply [4]"\`). Do NOT copy multi-sentence printed paragraphs, data extracts, or instructions verbatim.
- **ALWAYS preserve the exact printed mark allocation** (e.g. \`[2]\`, \`(4)\`, \`[6 marks]\`) at the end of \`"t"\` so mark budgets stay 100% accurate.
- **KEEP 100% FULL VERBATIM STUDENT WORK**: Never shorten, omit, or summarize handwritten/typed \`studentWorkLines\` (\`"w"\`), \`"d"\`, \`"dp"\`, or coordinates — transcribe every student word/equation completely.`;

export const SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE = `\n\n**SLIM SCANNED-PAPER MODE (UPLOADED MARK SCHEME ATTACHED — PREVENTS COPYRIGHT RECITATION)**:
- An official/user mark scheme is already attached and this paper is a scanned/photographed document (not auto-cataloged as a digital QP).
- NEVER copy multi-sentence printed exam paragraphs, passages, data tables, or instructions verbatim into \`"t"\`.
- For every question and sub-question, write ONLY a concise **<= 10-word paraphrased topic summary + exact printed mark allocation** in \`"t"\` (e.g. \`"Calculate textile waste increase in standard form (1)"\`, \`"Explain how a cell becomes a cancer cell (2)"\`).
- **ALWAYS preserve exact \`"qn"\`, \`"pt"\`, and printed mark allocations** (e.g. \`[2]\`, \`(4)\`, \`[6 marks]\`) at the end of \`"t"\`.
- **KEEP 100% FULL VERBATIM STUDENT WORK**: Never shorten, omit, or summarize handwritten/typed \`studentWorkLines\` (\`"w"\`), MCQ crosses/ticks, \`"d"\`, \`"dp"\`, or coordinates — transcribe every student word/equation/selection completely.`;

export const ANTI_RECITATION_RETRY_SYSTEM_RULE = `\n\n**ANTI-RECITATION STUDENT-WORK-ONLY MODE (MANDATORY RETRY)**:
- A previous extraction attempt on this page triggered copyright recitation filtering.
- DO NOT quote, copy, or paraphrase any printed exam paper wording in \`"t"\`. Set \`"t": ""\` (or ONLY the printed mark bracket such as \`"(2)"\` or \`"[4]"\`) on every question and sub-question.
- Extract ONLY \`"qn"\`, \`"pt"\`, \`"og"\`, \`"d"\`/\`"dp"\`, and **100% FULL VERBATIM STUDENT WORK** (\`"w"\` — every handwritten line, equation, calculation, MCQ box cross/letter, and integer coordinate 0-100).`;

export interface QuestionTokenIndex {
  norm: string;
  wordSet: Set<string>;
  bigramSet: Set<string>;
  numbers: Set<string>;
}

export interface LockedDbPaperCandidate {
  paperId: string;
  displayLabel: string;
  board?: string;
  paperCode: string;
  examSeries?: string;
  parentStemByBaseQ: Map<string, string>;
  questionTextByBaseQ: Map<string, string>;
  subQuestionTextByKey: Map<string, string>;
  normalizedCorpus: string;
  wordSet: Set<string>;
  bigramSet: Set<string>;
  questionIndexByBaseQ: Map<string, QuestionTokenIndex>;
}

export interface CanaryAndLateAnchorResult {
  unlocked: boolean;
  matchedCanaryCount: number;
  probedCanaryCount: number;
  matchedLateCount: number;
  probedLateCount: number;
  reason: string;
}

export const SKIP_PRINTED_TEXT_SYSTEM_RULE = `\n\n**DB-VERIFIED PAPER MODE (SKIP PRINTED "t")**:
- Omit \`"t"\` (or set \`"t":""\`) on printed questions and sub-questions to save output tokens. Extract ONLY \`"qn"\`, \`"pt"\`, \`"d"\`/\`"dp"\`, and \`"w"\` (student handwriting + integer coordinates 0-100).
- **ESCAPE HATCH**: Include full \`"t"\` ONLY if a question has no printed number (\`"qn":"none"\`), looks custom/modified, or needs a 1-sentence \`"Context: ..."\` summary from a table/chart.`;

const SERIES_PATTERN =
  /\b((?:May\/June|Oct\/Nov|May\/Jun|Oct\/November|June|May|Summer|November|Nov|Autumn|January|Jan|Winter|March|Specimen)\s+20\d{2})\b/i;

function normalizeText(s: string): string {
  return String(s || '')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[$^{}\\_]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/(^|\s)\.+|\.+(\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumericTokens(text: string): Set<string> {
  const nums = new Set<string>();
  const matches = String(text || '').match(/\b\d+(?:\.\d+)?\b/g) || [];
  for (const m of matches) {
    // Keep meaningful numeric values: >= 2 digits or decimals (avoid matching bare "(1)" / "(2)" mark numbers)
    if (m.length >= 2 || m.includes('.')) {
      nums.add(m);
    }
  }
  return nums;
}

function buildTokenIndex(rawText: string): QuestionTokenIndex {
  const norm = normalizeText(rawText);
  const words = norm ? norm.split(' ').filter(Boolean) : [];
  const wordSet = new Set(words);
  const bigramSet = new Set<string>();
  for (let i = 0; i < words.length - 1; i++) {
    bigramSet.add(`${words[i]} ${words[i + 1]}`);
  }
  return {
    norm,
    wordSet,
    bigramSet,
    numbers: extractNumericTokens(rawText),
  };
}

function extractQuestionTextAndSubs(
  qData: any,
  baseQ: string,
  subTextMap: Map<string, string>
): { parentStem: string; combined: string } {
  const parentText = String(
    qData?.question_text || qData?.text || qData?.question || qData?.questionText || ''
  ).trim();
  const contextText = String(qData?.context || '').trim();
  const stemParts: string[] = [];
  if (contextText) stemParts.push(contextText);
  if (parentText) stemParts.push(parentText);
  const parentStem = stemParts.join('\n').trim();
  const parts: string[] = [...stemParts];

  const walkSubs = (subs: any[], prefix: string) => {
    if (!Array.isArray(subs)) return;
    for (const sq of subs) {
      if (!sq || typeof sq !== 'object') continue;
      let rawPart = normQuestionKey(
        sq.question_part || sq.part || sq.sub_question_number || sq.subQuestion || sq.label || ''
      );
      if (baseQ && rawPart.startsWith(baseQ.toLowerCase()) && rawPart.length > baseQ.length) {
        rawPart = rawPart.slice(baseQ.length).replace(/^[.\-_]+/, '');
      }
      const fullPart = rawPart ? `${prefix}${rawPart}` : prefix;
      const sqText = String(
        sq.question_text || sq.text || sq.question || sq.questionText || sq.sub_question || ''
      ).trim();
      if (sqText) {
        parts.push(sqText);
        if (fullPart) {
          subTextMap.set(`${baseQ}${fullPart}`, sqText);
        }
      }
      const nested = sq.sub_questions || sq.subQuestions || sq.parts;
      if (Array.isArray(nested) && nested.length > 0) {
        walkSubs(nested, fullPart);
      }
    }
  };

  const subs = qData?.sub_questions || qData?.subQuestions || qData?.parts;
  if (Array.isArray(subs)) walkSubs(subs, '');
  return { parentStem, combined: parts.join('\n').trim() };
}

function buildLockedCandidate(paper: any): LockedDbPaperCandidate | null {
  const meta = paper?.metadata || {};
  const paperCode = String(meta.exam_code || meta.code || '').trim();
  const examSeries = String(meta.exam_series || meta.series || '').trim() || undefined;
  const board = String(meta.exam_board || meta.board || '').trim() || undefined;
  const paperId = String(paper?.id || `${board || ''}|${paperCode}|${examSeries || ''}`).trim();
  const displayLabel = [board, paperCode, examSeries].filter(Boolean).join(' ') || paperId;

  const parentStemByBaseQ = new Map<string, string>();
  const questionTextByBaseQ = new Map<string, string>();
  const subQuestionTextByKey = new Map<string, string>();
  const questionIndexByBaseQ = new Map<string, QuestionTokenIndex>();
  const corpusParts: string[] = [];

  const rawQuestions = paper?.questions;
  const entries: Array<[string, any]> = Array.isArray(rawQuestions)
    ? rawQuestions.map((q: any, idx: number) => [
        String(q?.question_number || q?.questionNumber || idx + 1),
        q,
      ])
    : rawQuestions && typeof rawQuestions === 'object'
      ? Object.entries(rawQuestions)
      : [];

  for (const [rawKey, qData] of entries) {
    if (!qData || typeof qData !== 'object') continue;
    const baseQ = getBaseQuestionNumber(String(qData.question_number || qData.questionNumber || rawKey)) || String(rawKey).trim();
    if (!baseQ) continue;
    const { parentStem, combined } = extractQuestionTextAndSubs(qData, baseQ, subQuestionTextByKey);
    if (!combined) continue;
    if (parentStem) {
      const existingStem = parentStemByBaseQ.get(baseQ);
      parentStemByBaseQ.set(baseQ, existingStem ? `${existingStem}\n${parentStem}` : parentStem);
    }
    const existing = questionTextByBaseQ.get(baseQ);
    const merged = existing ? `${existing}\n${combined}` : combined;
    questionTextByBaseQ.set(baseQ, merged);
    questionIndexByBaseQ.set(baseQ, buildTokenIndex(merged));
    corpusParts.push(combined);
  }

  if (questionTextByBaseQ.size < 3) {
    return null;
  }

  const corpusIndex = buildTokenIndex(corpusParts.join(' '));
  return {
    paperId,
    displayLabel,
    board,
    paperCode,
    examSeries,
    parentStemByBaseQ,
    questionTextByBaseQ,
    subQuestionTextByKey,
    normalizedCorpus: corpusIndex.norm,
    wordSet: corpusIndex.wordSet,
    bigramSet: corpusIndex.bigramSet,
    questionIndexByBaseQ,
  };
}

/**
 * Layer 1: Resolve a single unambiguous `fullExamPapers` candidate using exact paperCode + examSeries (with year).
 * Rejects ambiguous multi-year matches (e.g. `9MA0/01` matching 6 older papers) and unofficial uploads.
 */
export async function resolveSingleDbPaperCandidate(
  params: DbSkipContext
): Promise<LockedDbPaperCandidate | null> {
  if (process.env.ENABLE_CLASSIFICATION_DB_SKIP_TEXT === 'false') return null;

  const geometryResults = Array.isArray(params.geometryResults) ? params.geometryResults : [];
  if (hasVerifiedUnofficialGeometryFlag(geometryResults)) return null;

  const combinedHints = [
    params.geoPaperCodeHint || '',
    ...geometryResults.map((g) => g?.paper_code_hint || ''),
    ...geometryResults.map((g) => g?.unofficial_reason || ''),
    params.customText || '',
  ]
    .filter(Boolean)
    .join(' ');
  if (hasUnofficialPaperIndicators(combinedHints)) return null;

  const prePaper = params.preInspectDbCandidate?.paper;
  const directPaperId = prePaper?.id ? String(prePaper.id).trim() : '';

  const rawCodeHint =
    prePaper?.paperCode ||
    params.geoPaperCodeHint ||
    geometryResults.find((g) => g?.is_cover_page && g?.paper_code_hint)?.paper_code_hint ||
    '';
  const normalizedTargetCode = normalizeFullPaperCode(String(rawCodeHint || ''));

  const rawSeriesHint =
    prePaper?.examSeries ||
    geometryResults.find((g) => !g?.is_marking_scheme && g?.is_cover_page && g?.exam_series)?.exam_series ||
    geometryResults.find((g) => !g?.is_marking_scheme && g?.exam_series)?.exam_series ||
    combinedHints.match(SERIES_PATTERN)?.[1] ||
    '';
  const targetSeries = String(rawSeriesHint || '').trim();
  const targetYear = targetSeries.match(/\b(20\d{2})\b/)?.[1];

  // Require explicit paperCode + series(year), unless preInspectDbCandidate already holds a single doc ID
  if (!directPaperId && (!normalizedTargetCode || !targetYear)) {
    return null;
  }

  let allDbPapers: any[] = [];
  if (Array.isArray(params.allDbPapers)) {
    allDbPapers = params.allDbPapers;
  } else {
    if (process.env.NODE_ENV === 'test' || isEvalColdCache()) {
      return null;
    }
    try {
      const { QuestionDetectionService } = await import('./questionDetectionService.js');
      const qds = QuestionDetectionService.getInstance();
      allDbPapers = (await qds.getExamPapersList()) || [];
    } catch {
      return null;
    }
  }

  const normCode = (c: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');

  let matches: any[] = [];
  if (directPaperId) {
    matches = allDbPapers.filter((p) => String(p?.id || '') === directPaperId);
  }
  if (matches.length === 0 && normalizedTargetCode && targetYear) {
    matches = allDbPapers.filter((paper: any) => {
      const meta = paper?.metadata || {};
      const dbCode = normalizeFullPaperCode(normCode(meta.exam_code || meta.code || '')) || normCode(meta.exam_code || meta.code || '');
      if (dbCode !== normalizedTargetCode) return false;
      const pSeries = String(meta.exam_series || meta.series || '').trim();
      if (!pSeries || !pSeries.includes(targetYear)) return false;
      if (targetSeries && hasSeriesConflict(targetSeries.toLowerCase(), pSeries)) return false;
      return true;
    });
  }

  // Strict single-paper lock: 0 matches or >1 ambiguous matches -> refuse to skip printed text
  if (matches.length !== 1) return null;

  return buildLockedCandidate(matches[0]);
}

function scoreOverlap(
  probeText: string,
  targetNorm: string,
  targetWordSet: Set<string>,
  targetBigramSet: Set<string>
): { exactContain: boolean; wordRatio: number; bigramRatio: number } {
  const norm = normalizeText(probeText);
  const words = norm ? norm.split(' ').filter(Boolean) : [];
  if (words.length === 0) return { exactContain: false, wordRatio: 0, bigramRatio: 0 };

  if (targetNorm.includes(norm)) {
    return { exactContain: true, wordRatio: 1, bigramRatio: 1 };
  }

  let wordHits = 0;
  for (const w of words) {
    if (targetWordSet.has(w)) wordHits++;
  }
  const totalBigrams = Math.max(1, words.length - 1);
  let bigramHits = 0;
  for (let i = 0; i < words.length - 1; i++) {
    if (targetBigramSet.has(`${words[i]} ${words[i + 1]}`)) bigramHits++;
  }
  return {
    exactContain: false,
    wordRatio: wordHits / words.length,
    bigramRatio: bigramHits / totalBigrams,
  };
}

/**
 * Layer 2: Verify BOTH Canary Chunk-0 (>= 2 distinct questions matching text + numeric tokens, 0 contradictions)
 * AND back-half Pre-Flight `evidence_text_snippet` (>= 1 match, < 2 contradictions) before unlocking skip-"t".
 */
export function verifyCanaryChunkAndLateAnchor(params: {
  lockedPaper: LockedDbPaperCandidate;
  canaryQuestions: Array<{
    questionNumber?: string | null;
    text?: string | null;
    subQuestions?: Array<{ part?: string; text?: string }>;
  }>;
  geometryResults?: Array<any>;
  totalPages: number;
}): CanaryAndLateAnchorResult {
  const { lockedPaper, canaryQuestions, geometryResults = [], totalPages } = params;

  // --- Check A: Canary Chunk-0 Multi-Question Verification ---
  const groupedByBaseQ = new Map<string, string[]>();
  for (const q of canaryQuestions || []) {
    const rawQn = String(q?.questionNumber || '').trim();
    const baseQ = getBaseQuestionNumber(rawQn) || rawQn;
    if (!baseQ || /^none$/i.test(baseQ)) continue;
    const chunks: string[] = [];
    if (q?.text && q.text.trim()) chunks.push(q.text.trim());
    if (Array.isArray(q?.subQuestions)) {
      for (const sq of q.subQuestions) {
        if (sq?.text && sq.text.trim()) chunks.push(sq.text.trim());
      }
    }
    if (chunks.length === 0) continue;
    const existing = groupedByBaseQ.get(baseQ) || [];
    existing.push(...chunks);
    groupedByBaseQ.set(baseQ, existing);
  }

  let probedCanaryCount = 0;
  let matchedCanaryCount = 0;
  let contradictedCanaryCount = 0;

  for (const [baseQ, texts] of groupedByBaseQ.entries()) {
    const combined = texts.join(' ');
    const norm = normalizeText(combined);
    const words = norm ? norm.split(' ').filter(Boolean) : [];
    if (norm.length < 20 || words.length < 4) continue;

    probedCanaryCount++;
    const qIdx = lockedPaper.questionIndexByBaseQ.get(baseQ);
    const targetNorm = qIdx ? qIdx.norm : lockedPaper.normalizedCorpus;
    const targetWordSet = qIdx ? qIdx.wordSet : lockedPaper.wordSet;
    const targetBigramSet = qIdx ? qIdx.bigramSet : lockedPaper.bigramSet;

    const overlap = scoreOverlap(combined, targetNorm, targetWordSet, targetBigramSet);
    const textMatches = overlap.exactContain || (overlap.wordRatio >= 0.72 && overlap.bigramRatio >= 0.45);

    // Numeric-token agreement guard: prevents shadow/modified papers with tweaked numbers from unlocking!
    let numericOk = true;
    const probeNums = extractNumericTokens(combined);
    if (probeNums.size >= 2 && qIdx) {
      let numHits = 0;
      for (const n of probeNums) {
        if (qIdx.numbers.has(n)) numHits++;
      }
      numericOk = numHits / probeNums.size >= 0.6;
    } else if (probeNums.size >= 2 && !qIdx) {
      numericOk = false;
    }

    if (textMatches && numericOk) {
      matchedCanaryCount++;
    } else if (overlap.wordRatio < 0.35 || !numericOk) {
      contradictedCanaryCount++;
    }
  }

  if (probedCanaryCount < 2) {
    return {
      unlocked: false,
      matchedCanaryCount,
      probedCanaryCount,
      matchedLateCount: 0,
      probedLateCount: 0,
      reason: `insufficient_canary_questions (${probedCanaryCount}/2)`,
    };
  }
  if (contradictedCanaryCount > 0) {
    return {
      unlocked: false,
      matchedCanaryCount,
      probedCanaryCount,
      matchedLateCount: 0,
      probedLateCount: 0,
      reason: `canary_contradiction_or_modified_numbers (${contradictedCanaryCount})`,
    };
  }
  if (matchedCanaryCount < 2) {
    return {
      unlocked: false,
      matchedCanaryCount,
      probedCanaryCount,
      matchedLateCount: 0,
      probedLateCount: 0,
      reason: `canary_insufficient_matches (${matchedCanaryCount}/${probedCanaryCount})`,
    };
  }

  // --- Check B: Late-Page Anti-Mix Verification (reuses Pre-Flight evidence_text_snippet) ---
  const backHalfStart = Math.floor(Math.max(0, totalPages) / 2);
  let probedLateCount = 0;
  let matchedLateCount = 0;
  let contradictedLateCount = 0;

  for (let idx = backHalfStart; idx < geometryResults.length; idx++) {
    const g = geometryResults[idx];
    if (!g || g.is_cover_page || g.is_marking_scheme || g.has_printed_questions === false) continue;
    const snippet = String(g.evidence_text_snippet || '').trim();
    if (!snippet || /^question\s+\d+\s+continued$/i.test(snippet)) continue;
    const norm = normalizeText(snippet);
    const words = norm ? norm.split(' ').filter(Boolean) : [];
    if (norm.length < 20 || words.length < 4) continue;

    probedLateCount++;
    const overlap = scoreOverlap(snippet, lockedPaper.normalizedCorpus, lockedPaper.wordSet, lockedPaper.bigramSet);
    if (overlap.exactContain || (overlap.wordRatio >= 0.65 && overlap.bigramRatio >= 0.35)) {
      matchedLateCount++;
    } else if (overlap.wordRatio < 0.45) {
      contradictedLateCount++;
    }
  }

  if (probedLateCount === 0) {
    return {
      unlocked: false,
      matchedCanaryCount,
      probedCanaryCount,
      matchedLateCount,
      probedLateCount,
      reason: 'no_late_page_anchor_snippets',
    };
  }
  if (contradictedLateCount >= 2 || matchedLateCount < 1) {
    return {
      unlocked: false,
      matchedCanaryCount,
      probedCanaryCount,
      matchedLateCount,
      probedLateCount,
      reason: `late_page_mismatch (matched=${matchedLateCount}/${probedLateCount}, contradicted=${contradictedLateCount})`,
    };
  }

  return {
    unlocked: true,
    matchedCanaryCount,
    probedCanaryCount,
    matchedLateCount,
    probedLateCount,
    reason: 'verified_canary_and_late_anchor',
  };
}

/**
 * Layer 3: Hydrate omitted `"t"` fields on skipped-text pages from the locked DB paper.
 * Returns any base question numbers missing from DB so the caller can self-heal ONLY those pages.
 */
export function backfillSkippedPrintedTextFromDb(
  pageQuestions: any[],
  lockedPaper: LockedDbPaperCandidate
): { hydratedCount: number; missingBaseQs: string[] } {
  let hydratedCount = 0;
  const missingSet = new Set<string>();

  for (const q of pageQuestions || []) {
    if (!q || typeof q !== 'object') continue;
    const rawQn = String(q.questionNumber || '').trim();
    const baseQ = getBaseQuestionNumber(rawQn) || rawQn;
    const hasText = typeof q.text === 'string' && q.text.trim().length >= 5;

    if (!hasText) {
      if (!baseQ || /^none$/i.test(baseQ)) {
        missingSet.add('none');
      } else {
        const hasSubs = Array.isArray(q.subQuestions) && q.subQuestions.length > 0;
        const dbText = hasSubs
          ? (lockedPaper.parentStemByBaseQ.get(baseQ) || lockedPaper.questionTextByBaseQ.get(baseQ))
          : lockedPaper.questionTextByBaseQ.get(baseQ);
        if (dbText) {
          q.text = dbText;
          hydratedCount++;
        } else {
          missingSet.add(baseQ);
        }
      }
    }

    if (Array.isArray(q.subQuestions)) {
      for (const sq of q.subQuestions) {
        if (!sq || typeof sq !== 'object') continue;
        const sqHasText = typeof sq.text === 'string' && sq.text.trim().length >= 3;
        if (!sqHasText) {
          const rawNormPart = normQuestionKey(sq.part || '');
          const cleanPart =
            baseQ && rawNormPart.startsWith(baseQ.toLowerCase()) && rawNormPart.length > baseQ.length
              ? rawNormPart.slice(baseQ.length).replace(/^[.\-_]+/, '')
              : rawNormPart;
          const scopedKey = baseQ && cleanPart ? `${baseQ}${cleanPart}` : '';
          const rawStartsWithBase = Boolean(baseQ && rawNormPart.startsWith(baseQ.toLowerCase()));
          const dbSubText =
            (scopedKey ? lockedPaper.subQuestionTextByKey.get(scopedKey) : undefined) ||
            (rawStartsWithBase ? lockedPaper.subQuestionTextByKey.get(rawNormPart) : undefined);
          if (dbSubText) {
            sq.text = dbSubText;
            hydratedCount++;
          } else {
            // Check whether this is a bare parent container stub (e.g. "4b" when "4bi"/"4bii" exist in DB).
            // Never borrow text from another question (like Q1b/Q2c/Q3aii) and don't self-heal container stubs.
            let hasChildInDb = false;
            if (scopedKey) {
              for (const k of lockedPaper.subQuestionTextByKey.keys()) {
                if (k !== scopedKey && k.startsWith(scopedKey)) {
                  hasChildInDb = true;
                  break;
                }
              }
            }
            if (!hasChildInDb) {
              missingSet.add(baseQ || 'none');
            }
          }
        }
      }
    }
  }

  return { hydratedCount, missingBaseQs: Array.from(missingSet) };
}
