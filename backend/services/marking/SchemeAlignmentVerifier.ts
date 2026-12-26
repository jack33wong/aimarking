import { ModelProvider } from '../../utils/ModelProvider.js';
import type { UsageTracker } from '../../utils/UsageTracker.js';
import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';

export type AlignmentStatus = 'aligned' | 'mismatch' | 'uncertain';

export interface AlignmentCheckItem {
  q: string;
  status: AlignmentStatus;
  reason: string;
}

export interface AlignmentSamplePair {
  questionNumber: string;
  questionText: string;
  schemeExcerpt: string;
  isMcq: boolean;
  richnessScore: number;
}

export interface SchemeAlignmentVerificationResult {
  skipped: boolean;
  paperAligned: boolean;
  checks: AlignmentCheckItem[];
  alignedCount: number;
  mismatchCount: number;
  uncertainCount: number;
  mismatchedQuestionNumbers: string[];
  summary: string;
  reason?: string;
}

export interface VerifySchemeAlignmentOptions {
  tracker?: UsageTracker;
  failClosedOnError?: boolean;
  requirePositiveConfirmation?: boolean;
  forceInTest?: boolean;
  maxSamples?: number;
}

const MAX_EXCERPT_CHARS = 500;
const MAX_QUESTION_CHARS = 550;
const MIN_QUESTION_CHARS = 8;

function truncateClean(text: string, maxChars: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 3).trim()}...`;
}

function summarizeMarkEntry(m: any): string {
  if (!m) return '';
  if (typeof m === 'string') return m.trim();
  if (typeof m !== 'object') return '';
  const parts: string[] = [];
  const label = m.mark ? String(m.mark).trim() : '';
  const ans = m.answer || m.text || m.description || m.criterion || '';
  const comments = m.comments || m.guidance || m.notes || m.details || '';
  if (label && ans) parts.push(`${label}: ${String(ans).trim()}`);
  else if (ans) parts.push(String(ans).trim());
  if (comments && String(comments).trim() !== String(ans).trim()) {
    parts.push(`[${String(comments).trim()}]`);
  }
  return parts.join(' ').trim();
}

function buildSchemeExcerptFromEntry(entry: any): string {
  if (!entry || typeof entry !== 'object') return '';
  const snippets: string[] = [];

  const qMarks = entry.questionMarks || {};
  const subAnswersMap = qMarks.subQuestionAnswersMap || entry.subQuestionAnswersMap;
  if (subAnswersMap && typeof subAnswersMap === 'object') {
    for (const [k, v] of Object.entries(subAnswersMap)) {
      if (v && String(v).trim()) snippets.push(`(${k}) ${String(v).trim()}`);
    }
  }

  const subMarks = qMarks.subQuestionMarks;
  if (subMarks && typeof subMarks === 'object') {
    for (const [subKey, val] of Object.entries(subMarks)) {
      if (Array.isArray(val)) {
        const line = val.map(summarizeMarkEntry).filter(Boolean).join(' | ');
        if (line) snippets.push(`[${subKey}] ${line}`);
      } else if (val && typeof val === 'object') {
        const vObj = val as any;
        if (Array.isArray(vObj.marks)) {
          const line = vObj.marks.map(summarizeMarkEntry).filter(Boolean).join(' | ');
          if (line) snippets.push(`[${subKey}] ${line}`);
        }
        if (Array.isArray(vObj.indicativeContent) && vObj.indicativeContent.length > 0) {
          snippets.push(`[${subKey} IC] ${vObj.indicativeContent.slice(0, 6).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ')}`);
        }
        if (Array.isArray(vObj.guidance) && vObj.guidance.length > 0) {
          snippets.push(`[${subKey} notes] ${vObj.guidance.slice(0, 4).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ')}`);
        }
      }
    }
  }

  const flatMarks = Array.isArray(qMarks.marks) ? qMarks.marks : Array.isArray(entry.marks) ? entry.marks : [];
  if (flatMarks.length > 0) {
    const line = flatMarks.map(summarizeMarkEntry).filter(Boolean).join(' | ');
    if (line) snippets.push(line);
  }

  const subMeta = entry.subQuestionMetadata || qMarks.subQuestionMetadata;
  if (subMeta && typeof subMeta === 'object') {
    for (const [subKey, meta] of Object.entries(subMeta)) {
      if (!meta || typeof meta !== 'object') continue;
      const mObj = meta as any;
      if (mObj.answer && String(mObj.answer).trim()) {
        snippets.push(`[${subKey} ans] ${String(mObj.answer).trim()}`);
      }
      if (Array.isArray(mObj.indicativeContent) && mObj.indicativeContent.length > 0) {
        snippets.push(`[${subKey} IC] ${mObj.indicativeContent.slice(0, 5).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ')}`);
      }
      if (Array.isArray(mObj.guidance) && mObj.guidance.length > 0) {
        snippets.push(`[${subKey} notes] ${mObj.guidance.slice(0, 3).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ')}`);
      }
    }
  }

  if (Array.isArray(entry.indicativeContent) && entry.indicativeContent.length > 0) {
    snippets.push(`IC: ${entry.indicativeContent.slice(0, 6).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ')}`);
  }
  if (Array.isArray(entry.levels) && entry.levels.length > 0) {
    const lvlStr = entry.levels
      .slice(0, 2)
      .map((l: any) => `${l?.level || l?.label || ''}: ${String(l?.descriptor || l?.description || '').trim()}`)
      .filter(Boolean)
      .join(' | ');
    if (lvlStr) snippets.push(lvlStr);
  }

  if (Array.isArray(entry.subQuestionAnswers) && entry.subQuestionAnswers.length > 0 && snippets.length === 0) {
    snippets.push(entry.subQuestionAnswers.slice(0, 5).map((x: any) => String(x || '').trim()).filter(Boolean).join(' | '));
  }

  // Fallback to top-level raw scheme fields (e.g. legacy curated Firestore docs)
  if (snippets.length === 0) {
    const topAnswer = String(entry.answer ?? entry.question_answer ?? '').trim();
    if (topAnswer) snippets.push(`ans: ${topAnswer}`);
    const topGuidanceRaw = entry.guidance ?? entry.additional_guidance;
    if (Array.isArray(topGuidanceRaw) && topGuidanceRaw.length > 0) {
      const gText = topGuidanceRaw.slice(0, 4).map((x: any) => String(x || '').trim()).filter(Boolean).join('; ');
      if (gText) snippets.push(`notes: ${gText}`);
    } else if (typeof topGuidanceRaw === 'string' && topGuidanceRaw.trim()) {
      snippets.push(`notes: ${topGuidanceRaw.trim()}`);
    }
  }

  // Deduplicate exact repeated snippets and never include `databaseQuestionText`
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const s of snippets) {
    const clean = s.replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    deduped.push(clean);
  }

  return truncateClean(deduped.join(' || '), MAX_EXCERPT_CHARS);
}

/**
 * Selects up to `maxSamples` (default 4) representative printed question + mark scheme pairs
 * spread across the exam paper for fast LLM alignment auditing.
 * Never includes `databaseQuestionText` in the excerpt so verification tests the actual scheme content.
 */
export function selectAlignmentSampleQuestions(params: {
  individualQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
  markingSchemesMap: Map<string, any>;
  maxSamples?: number;
}): AlignmentSamplePair[] {
  const { individualQuestions = [], markingSchemesMap, maxSamples = 4 } = params;
  if (!markingSchemesMap || markingSchemesMap.size === 0 || individualQuestions.length === 0) {
    return [];
  }

  const questionTextByBase = new Map<string, string[]>();
  for (const q of individualQuestions) {
    const rawNum = String(q?.questionNumber || '').trim();
    const baseNum = getBaseQuestionNumber(rawNum) || rawNum.replace(/^q\s*/i, '').replace(/^0+(?=\d)/, '');
    if (!baseNum) continue;
    const pieces = [q?.parentText || '', q?.text || '']
      .map((s) => String(s || '').trim())
      .filter((s) => s.length > 0 && !s.includes('MANUAL_REVIEW_REQUIRED_JSON_ERROR'));
    if (pieces.length === 0) continue;

    const existing = questionTextByBase.get(baseNum) || [];
    for (const piece of pieces) {
      if (!existing.some((e) => e === piece || e.includes(piece))) {
        existing.push(piece);
      }
    }
    questionTextByBase.set(baseNum, existing);
  }

  const candidates: AlignmentSamplePair[] = [];
  for (const [key, entry] of markingSchemesMap.entries()) {
    if (!entry || entry.isGeneric) continue;
    const rawQNum = String(entry.questionNumber || key.split('_')[0] || '').trim();
    const baseNum = getBaseQuestionNumber(rawQNum) || rawQNum;
    const qPieces = questionTextByBase.get(baseNum) || questionTextByBase.get(rawQNum) || [];
    const combinedQText = truncateClean(qPieces.join(' | '), MAX_QUESTION_CHARS);
    if (combinedQText.length < MIN_QUESTION_CHARS) continue;

    const schemeExcerpt = buildSchemeExcerptFromEntry(entry);
    if (!schemeExcerpt) continue;

    const isMcq =
      Number(entry.totalMarks || entry.parentQuestionMarks || 0) === 1 &&
      /\b(?:only\s+correct\s+answer|which\s+one\s+of\s+the\s+following)\b/i.test(`${combinedQText} ${schemeExcerpt}`);
    const hasSubstantiveNotes = schemeExcerpt.replace(/\b(?:only\s+correct\s+answer\s+is\s+[A-H]|[A-H])\b/gi, '').trim().length >= 30;
    const richnessScore = (hasSubstantiveNotes ? 1000 : 0) + Math.min(schemeExcerpt.length, 500);

    candidates.push({
      questionNumber: baseNum,
      questionText: combinedQText,
      schemeExcerpt,
      isMcq,
      richnessScore,
    });
  }

  // Fallback: when base-number pairing yields zero matches (e.g. mismatched numbering formats
  // such as "1(a)" vs "Q1"), pair non-empty questions with non-generic scheme entries in order
  // so `requirePositiveConfirmation` can still run an LLM check instead of silently skipping.
  if (candidates.length === 0) {
    const orderedQuestions = Array.from(questionTextByBase.entries())
      .map(([baseNum, pieces]) => ({
        baseNum,
        text: truncateClean(pieces.join(' | '), MAX_QUESTION_CHARS),
      }))
      .filter((q) => q.text.length >= MIN_QUESTION_CHARS);

    const orderedSchemes = Array.from(markingSchemesMap.entries())
      .filter(([, entry]) => entry && !entry.isGeneric)
      .map(([key, entry]) => {
        const rawQNum = String(entry.questionNumber || key.split('_')[0] || '').trim();
        const baseNum = getBaseQuestionNumber(rawQNum) || rawQNum;
        return {
          baseNum,
          entry,
          schemeExcerpt: buildSchemeExcerptFromEntry(entry),
        };
      })
      .filter((s) => Boolean(s.schemeExcerpt));

    const pairCount = Math.min(orderedQuestions.length, orderedSchemes.length, maxSamples);
    for (let i = 0; i < pairCount; i++) {
      const q = orderedQuestions[i];
      const s = orderedSchemes[i];
      const hasSubstantiveNotes = s.schemeExcerpt.replace(/\b(?:only\s+correct\s+answer\s+is\s+[A-H]|[A-H])\b/gi, '').trim().length >= 30;
      candidates.push({
        questionNumber: `QP Q${q.baseNum} vs MS Q${s.baseNum}`,
        questionText: q.text,
        schemeExcerpt: s.schemeExcerpt,
        isMcq: false,
        richnessScore: (hasSubstantiveNotes ? 1000 : 0) + Math.min(s.schemeExcerpt.length, 500),
      });
    }
  }

  if (candidates.length === 0) return [];
  if (candidates.length <= maxSamples) return candidates;

  // Prefer substantive candidates while keeping numeric paper order
  const substantive = candidates.filter((c) => c.richnessScore >= 1000);
  const pool = substantive.length >= 2 ? substantive : candidates;
  if (pool.length <= maxSamples) return pool;

  const n = pool.length;
  const targetIndices =
    maxSamples === 4
      ? [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1]
      : Array.from({ length: maxSamples }, (_, i) => Math.round((i * (n - 1)) / Math.max(1, maxSamples - 1)));
  const uniqueIndices = Array.from(new Set(targetIndices)).sort((a, b) => a - b);

  const selected = uniqueIndices.map((idx) => pool[idx]);

  // Ensure at least 1 early MCQ with substantive examiner notes is included when available
  const earlyMcq = pool.find((c) => c.isMcq && c.richnessScore >= 1000);
  if (earlyMcq && !selected.some((s) => s.questionNumber === earlyMcq.questionNumber)) {
    selected[0] = earlyMcq;
  }

  return selected.slice(0, maxSamples);
}

const ALIGNMENT_SYSTEM_PROMPT = `You are a strict Exam Paper & Mark Scheme Alignment Auditor.
Your sole job is ZERO FALSE POSITIVES: verify whether each [CANDIDATE MARK SCHEME] genuinely belongs to the EXACT SAME exam question as [EXTRACTED QUESTION].

Rules:
- Flag "status": "mismatch" whenever the scheme tests a DIFFERENT topic, scenario, entity, data/numbers, diagram, or exam sitting (for example: January 2024 vs Summer 2024 of the same paper code, or a modified/shadow question).
- Flag "status": "uncertain" ONLY if the scheme contains nothing but a bare letter or number (e.g. "B" or "4.5") with no explanation, formula, or topic clues to verify.
- Flag "status": "aligned" ONLY when the question topic, entities, numbers, and mark criteria genuinely match.
- Be conservative: a wrong official mark scheme is far worse than falling back to a generic marking scheme.

Respond with strict JSON only:
{
  "paperAligned": boolean,
  "checks": [{ "q": string, "status": "aligned" | "mismatch" | "uncertain", "reason": string }],
  "summary": string
}`;

function parseVerifierJson(raw: string): any | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function verifySchemeAlignment(params: {
  individualQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
  markingSchemesMap: Map<string, any>;
  options?: VerifySchemeAlignmentOptions;
} & VerifySchemeAlignmentOptions): Promise<SchemeAlignmentVerificationResult> {
  const mergedOpts: VerifySchemeAlignmentOptions = {
    ...(params.options || {}),
    tracker: params.tracker ?? params.options?.tracker,
    failClosedOnError: params.failClosedOnError ?? params.options?.failClosedOnError,
    requirePositiveConfirmation: params.requirePositiveConfirmation ?? params.options?.requirePositiveConfirmation,
    forceInTest: params.forceInTest ?? params.options?.forceInTest,
    maxSamples: params.maxSamples ?? params.options?.maxSamples,
  };

  if (process.env.ENABLE_LLM_SCHEME_VERIFIER === 'false') {
    return {
      skipped: true,
      paperAligned: true,
      checks: [],
      alignedCount: 0,
      mismatchCount: 0,
      uncertainCount: 0,
      mismatchedQuestionNumbers: [],
      summary: 'LLM scheme alignment verifier disabled via env',
      reason: 'disabled_by_env',
    };
  }

  const isMockedCall =
    Boolean((ModelProvider.callGeminiText as any)?._isMockFunction) ||
    Boolean((ModelProvider.callGeminiText as any)?.mock);
  if (process.env.NODE_ENV === 'test' && !mergedOpts.forceInTest && !isMockedCall) {
    return {
      skipped: true,
      paperAligned: true,
      checks: [],
      alignedCount: 0,
      mismatchCount: 0,
      uncertainCount: 0,
      mismatchedQuestionNumbers: [],
      summary: 'Skipped in unmocked test environment',
      reason: 'skipped_in_unmocked_test',
    };
  }

  const samples = selectAlignmentSampleQuestions({
    individualQuestions: params.individualQuestions,
    markingSchemesMap: params.markingSchemesMap,
    maxSamples: mergedOpts.maxSamples ?? 4,
  });

  if (samples.length === 0) {
    return {
      skipped: true,
      paperAligned: true,
      checks: [],
      alignedCount: 0,
      mismatchCount: 0,
      uncertainCount: 0,
      mismatchedQuestionNumbers: [],
      summary: 'No printed question + scheme pairs available to verify',
      reason: 'no_printed_questions',
    };
  }

  const userPrompt = samples
    .map(
      (s) =>
        `=== QUESTION ${s.questionNumber} ===\n[EXTRACTED QUESTION]: ${s.questionText}\n[CANDIDATE MARK SCHEME]: ${s.schemeExcerpt}`
    )
    .join('\n\n');

  try {
    const response = await ModelProvider.callGeminiText(
      ALIGNMENT_SYSTEM_PROMPT,
      userPrompt,
      'lite',
      true,
      mergedOpts.tracker,
      'preFlight'
    );

    const parsed = parseVerifierJson(response?.content || '');
    if (!parsed || !Array.isArray(parsed.checks)) {
      if (mergedOpts.failClosedOnError) {
        return {
          skipped: false,
          paperAligned: false,
          checks: [],
          alignedCount: 0,
          mismatchCount: 0,
          uncertainCount: 0,
          mismatchedQuestionNumbers: [],
          summary: 'Scheme alignment verifier returned invalid JSON (fail-closed)',
          reason: 'verifier_error_fail_closed',
        };
      }
      return {
        skipped: true,
        paperAligned: true,
        checks: [],
        alignedCount: 0,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: 'Scheme alignment verifier returned invalid JSON (fail-open)',
        reason: 'verifier_error_fail_open',
      };
    }

    const checks: AlignmentCheckItem[] = parsed.checks
      .filter((c: any) => c && typeof c === 'object')
      .map((c: any) => {
        const rawStatus = String(c.status || '').toLowerCase().trim();
        const status: AlignmentStatus =
          rawStatus === 'aligned' ? 'aligned' : rawStatus === 'mismatch' ? 'mismatch' : 'uncertain';
        return {
          q: String(c.q || '').trim().replace(/^q\s*/i, ''),
          status,
          reason: String(c.reason || '').trim(),
        };
      });

    const alignedCount = checks.filter((c) => c.status === 'aligned').length;
    const mismatchCount = checks.filter((c) => c.status === 'mismatch').length;
    const uncertainCount = checks.filter((c) => c.status === 'uncertain').length;
    const mismatchedQuestionNumbers = checks.filter((c) => c.status === 'mismatch' && c.q).map((c) => c.q);

    const paperAligned = !(
      mismatchCount >= 2 ||
      (mismatchCount >= 1 && alignedCount === 0) ||
      (parsed.paperAligned === false && mismatchCount >= 1) ||
      (Boolean(mergedOpts.requirePositiveConfirmation) && alignedCount === 0)
    );

    const summary =
      String(parsed.summary || '').trim() ||
      `aligned=${alignedCount}, mismatch=${mismatchCount}, uncertain=${uncertainCount}`;

    return {
      skipped: false,
      paperAligned,
      checks,
      alignedCount,
      mismatchCount,
      uncertainCount,
      mismatchedQuestionNumbers,
      summary,
      reason: paperAligned ? 'verified_aligned' : 'scheme_mismatch_detected',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ [SCHEME-VERIFY-GUARD] LLM alignment verifier error: ${errMsg}`);
    if (mergedOpts.failClosedOnError) {
      return {
        skipped: false,
        paperAligned: false,
        checks: [],
        alignedCount: 0,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: `Verifier exception (fail-closed): ${errMsg}`,
        reason: 'verifier_error_fail_closed',
      };
    }
    return {
      skipped: true,
      paperAligned: true,
      checks: [],
      alignedCount: 0,
      mismatchCount: 0,
      uncertainCount: 0,
      mismatchedQuestionNumbers: [],
      summary: `Verifier exception (fail-open): ${errMsg}`,
      reason: 'verifier_error_fail_open',
    };
  }
}
