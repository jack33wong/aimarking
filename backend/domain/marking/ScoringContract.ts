/**
 * Unified Scoring Contract & Cross-Layer Invariant Gate
 *
 * Single source of truth deciding whether a question is scored:
 *   - `HOLISTIC` (Level-of-Response / essay / qualitative band tags — score comes from `s[0]/s[1]` / `rubric`, NEVER by summing ticks)
 *   - `ADDITIVE` (Point-based / numeric mark codes `M1`, `A1`, `B1`, `+1` — score comes from summing verified marks against budget)
 */

export type QuestionScoringMode = 'ADDITIVE' | 'HOLISTIC';

export interface ScoringModeResolution {
  mode: QuestionScoringMode;
  reason: 'wire_mode' | 'rubric_eval' | 'scheme_paradigm' | 'annotation_signature' | 'default';
}

const EXPLICIT_ADDITIVE_CODE_RE = /\b(?:dM|depM|SC|FT|[BMAPCKEUR])\d+\b/i;
const PLUS_MARK_CODE_RE = /^\+\d+$/;
const HOLISTIC_STAMP_RE = /\b(\d+)\s*\/\s*(\d+)\s*[·•|\-–]\s*(?:(?:KAA|AO[1-6]|EV)\s+)?L([1-6])\b/i;
const QUALITATIVE_BAND_TAG_RE = /^(?:\[?\s*(?:L[1-6]|AO[1-6]|(?:KAA|EV)\s+L[1-6])\b)/i;

function normalizeWireMode(raw: unknown): QuestionScoringMode | undefined {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return undefined;
  if (s === 'HOLISTIC' || s === 'LEVEL_OF_RESPONSE' || s === 'LOR' || s === 'SINGLE_AO_LOR' || s === 'DUAL_AO_LOR') {
    return 'HOLISTIC';
  }
  if (s === 'ADDITIVE' || s === 'POINT_BASED' || s === 'KEYWORD_POINT' || s === 'CALCULATION_STEP') {
    return 'ADDITIVE';
  }
  return undefined;
}

export function resolveQuestionScoringMode(params: {
  wireMode?: unknown;
  rubricEvaluation?: any;
  annotations?: any[] | null;
  scheme?: any;
  studentScore?: any;
}): ScoringModeResolution {
  const { wireMode, rubricEvaluation, annotations, scheme, studentScore } = params;

  // Priority 1: Explicit wire mode emitted by Marking LLM
  const normalizedWire = normalizeWireMode(wireMode);
  if (normalizedWire) {
    return { mode: normalizedWire, reason: 'wire_mode' };
  }

  // Priority 2: Explicit holistic rubricEvaluation
  if (rubricEvaluation && typeof rubricEvaluation === 'object') {
    const rt = String(rubricEvaluation.scoringType || rubricEvaluation.type || '').toUpperCase();
    if (rt && rt !== 'POINT_BASED') {
      return { mode: 'HOLISTIC', reason: 'rubric_eval' };
    }
    if (rt === 'POINT_BASED') {
      return { mode: 'ADDITIVE', reason: 'rubric_eval' };
    }
  }

  // Priority 3: Scheme declares Level-of-Response paradigm or level descriptors
  const schemeType = String(scheme?.scoringType || '').toUpperCase();
  const schemeParadigm = String(scheme?.paradigm || '').toUpperCase();
  if (
    schemeType === 'SINGLE_AO_LOR' ||
    schemeType === 'DUAL_AO_LOR' ||
    schemeParadigm === 'LEVEL_OF_RESPONSE' ||
    (Array.isArray(scheme?.levels) && scheme.levels.length > 0)
  ) {
    return { mode: 'HOLISTIC', reason: 'scheme_paradigm' };
  }

  // Priority 4: Qualitative LoR annotation signature (when NO explicit additive mark codes exist)
  const annList = Array.isArray(annotations) ? annotations : [];
  if (annList.length > 0) {
    const hasExplicitAdditiveCode = annList.some((a) => {
      const txt = String(a?.text || a?.t || '').trim();
      return EXPLICIT_ADDITIVE_CODE_RE.test(txt) || PLUS_MARK_CODE_RE.test(txt);
    });

    if (!hasExplicitAdditiveCode) {
      const hasHolisticStamp = annList.some((a) =>
        HOLISTIC_STAMP_RE.test(String(a?.text || a?.t || '').trim())
      );
      if (hasHolisticStamp) {
        return { mode: 'HOLISTIC', reason: 'annotation_signature' };
      }

      const qualTagCount = annList.filter((a) => {
        const txt = String(a?.text || a?.t || '').trim();
        return QUALITATIVE_BAND_TAG_RE.test(txt) && /[a-z]{3,}/i.test(txt);
      }).length;
      const totalMarks = Number(studentScore?.totalMarks ?? studentScore?.[1] ?? scheme?.totalMarks ?? 0);
      const guidance = String(scheme?.generalMarkingGuidance || '');
      if (
        qualTagCount >= 2 &&
        (totalMarks >= 6 || /\[PARADIGM:\s*LEVEL_OF_RESPONSE\]/i.test(guidance))
      ) {
        return { mode: 'HOLISTIC', reason: 'annotation_signature' };
      }
    }
  }

  return { mode: 'ADDITIVE', reason: 'default' };
}

export function synthesizeHolisticRubricEvaluation(params: {
  studentScore?: any;
  annotations?: any[] | null;
  overallFeedback?: string;
  scheme?: any;
}): {
  scoringType: 'SINGLE_AO_LOR';
  awardedLevel: number;
  levelLabel: string;
  awardedMarks: number;
  maxMarks: number;
  rubricStamp: string;
  aoBreakdown: any[];
  coaching: { rationale: string } | null;
} {
  const { studentScore, annotations, overallFeedback, scheme } = params;
  const annList = Array.isArray(annotations) ? annotations : [];

  let stampText = '';
  let stampAwarded: number | undefined;
  let stampMax: number | undefined;
  let stampLevel: number | undefined;

  for (const a of annList) {
    const txt = String(a?.text || a?.t || '').trim();
    const m = txt.match(HOLISTIC_STAMP_RE);
    if (m) {
      stampText = txt;
      stampAwarded = parseInt(m[1], 10);
      stampMax = parseInt(m[2], 10);
      stampLevel = parseInt(m[3], 10);
      break;
    }
  }

  const rawMax = Number(
    studentScore?.totalMarks ??
      (Array.isArray(studentScore) ? studentScore[1] : undefined) ??
      stampMax ??
      scheme?.totalMarks ??
      0
  );
  const maxMarks = Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 0;

  const rawAwarded = Number(
    studentScore?.awardedMarks ??
      (Array.isArray(studentScore) ? studentScore[0] : undefined) ??
      stampAwarded ??
      0
  );
  const clampedAwarded = Math.max(
    0,
    maxMarks > 0 ? Math.min(Math.round(Number.isFinite(rawAwarded) ? rawAwarded : 0), maxMarks) : Math.round(Number.isFinite(rawAwarded) ? rawAwarded : 0)
  );

  let awardedLevel = stampLevel && stampLevel >= 1 && stampLevel <= 6 ? stampLevel : 0;
  if (!awardedLevel) {
    if (maxMarks > 0) {
      const ratio = clampedAwarded / maxMarks;
      if (ratio >= 0.76) awardedLevel = 4;
      else if (ratio >= 0.51) awardedLevel = 3;
      else if (ratio >= 0.26) awardedLevel = 2;
      else awardedLevel = clampedAwarded > 0 ? 1 : 0;
    } else {
      awardedLevel = clampedAwarded > 0 ? 1 : 0;
    }
  }

  const rubricStamp = stampText || `[${clampedAwarded}/${maxMarks} · L${awardedLevel}]`;
  const levelLabel = awardedLevel > 0 ? `Level ${awardedLevel}` : 'Unclassified';
  const rationale = typeof overallFeedback === 'string' && overallFeedback.trim()
    ? overallFeedback.trim()
    : '';

  return {
    scoringType: 'SINGLE_AO_LOR',
    awardedLevel,
    levelLabel,
    awardedMarks: clampedAwarded,
    maxMarks,
    rubricStamp,
    aoBreakdown: [],
    coaching: rationale ? { rationale } : null,
  };
}

export function validateAndAuditPaperScoringInvariants(params: {
  allQuestionResults: any[];
  overallScore: number;
  totalPossibleScore: number;
  pageScoresMap?: Map<number, Array<{ awarded: number; total: number; scoreText?: string }>>;
}): { ok: boolean; violations: string[] } {
  const { allQuestionResults, overallScore, pageScoresMap } = params;
  const violations: string[] = [];
  const results = Array.isArray(allQuestionResults) ? allQuestionResults : [];

  let sumAwarded = 0;
  for (const qr of results) {
    if (!qr) continue;
    const qLabel = `Q${qr.questionNumber ?? '?'}`;
    const awarded = Number(qr.score?.awardedMarks ?? 0);
    const total = Number(qr.score?.totalMarks ?? qr.totalMarks ?? 0);
    sumAwarded += awarded;

    if (total > 0 && (awarded < 0 || awarded > total)) {
      violations.push(`${qLabel}: score out of bounds (${awarded}/${total})`);
    }

    const rubric = qr.rubricEvaluation;
    if (rubric && typeof rubric === 'object') {
      const rAwarded = Number(rubric.awardedMarks);
      const rMax = Number(rubric.maxMarks);
      if (Number.isFinite(rAwarded) && rAwarded !== awarded) {
        violations.push(`${qLabel}: rubricEvaluation.awardedMarks (${rAwarded}) !== score.awardedMarks (${awarded}) — auto-synced`);
        rubric.awardedMarks = awarded;
      }
      if (total > 0 && Number.isFinite(rMax) && rMax !== total) {
        violations.push(`${qLabel}: rubricEvaluation.maxMarks (${rMax}) !== score.totalMarks (${total}) — auto-synced`);
        rubric.maxMarks = total;
      }
      if (typeof rubric.rubricStamp === 'string' && total > 0) {
        const fracMatch = rubric.rubricStamp.match(/\b(\d+)\s*\/\s*(\d+)\b/);
        if (fracMatch && `${fracMatch[1]}/${fracMatch[2]}` !== `${awarded}/${total}`) {
          violations.push(`${qLabel}: rubricStamp (${fracMatch[1]}/${fracMatch[2]}) !== score (${awarded}/${total}) — auto-synced`);
          rubric.rubricStamp = rubric.rubricStamp.replace(
            /\b\d+\s*\/\s*\d+\b/,
            `${awarded}/${total}`
          );
        }
      }
      if (Array.isArray(rubric.aoBreakdown) && rubric.aoBreakdown.length === 1 && rubric.aoBreakdown[0]) {
        if (Number(rubric.aoBreakdown[0].awardedMarks) !== awarded) {
          rubric.aoBreakdown[0].awardedMarks = awarded;
        }
        if (total > 0 && Number(rubric.aoBreakdown[0].maxMarks) !== total) {
          rubric.aoBreakdown[0].maxMarks = total;
        }
      }
    }
  }

  if (pageScoresMap && pageScoresMap.size > 0 && sumAwarded === overallScore) {
    let pageAwardedSum = 0;
    for (const entries of pageScoresMap.values()) {
      for (const e of entries) {
        pageAwardedSum += Number(e?.awarded || 0);
      }
    }
    if (pageAwardedSum !== overallScore) {
      violations.push(`Page circles sum (${pageAwardedSum}) !== overallScore (${overallScore})`);
    }
  }

  if (violations.length > 0) {
    console.warn(`🚨 [SCORING-INVARIANT-VIOLATION] ${violations.join(' | ')}`);
  }

  return { ok: violations.length === 0, violations };
}
