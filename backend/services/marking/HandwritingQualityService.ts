/**
 * Handwriting Quality Service (v2 — Zero-False-Positive Vision-LLM Architecture)
 *
 * Design principles:
 * 1. Primary signal is the Marking Vision LLM (`handwritingRisks`), which already sees
 *    every full-resolution page image like a human examiner ($0 extra API calls).
 * 2. Raw OCR confidence and OCR-vs-Classification string diffs NEVER downgrade a script
 *    or invent handwriting issues (eliminating dotted-line, printed-unit, and Cloud Vision
 *    false positives on clean handwriting).
 * 3. Single-source rating derived strictly from surviving verified exam-mark risks:
 *    - 0 risks            -> Clear (0 notes)
 *    - 1 minor warn risk  -> Clear (1 exam tip — badge stays green)
 *    - >= 2 warn risks    -> Fair
 *    - >= 1 critical OR >= 3 risks -> Needs Care
 * 4. Optional `attachCropThumbnails` crops a tiny, crisp preview of each flagged stroke
 *    directly from the student's uploaded page image using sharp.
 */

export type HandwritingRating = 'clear' | 'fair' | 'needs_care';

export type HandwritingRiskCategory =
  | 'ambiguous_digit'
  | 'ambiguous_term'
  | 'overwritten_correction'
  | 'illegible_word'
  | 'faint_or_cramped';

export const VALID_HANDWRITING_RISK_CATEGORIES = new Set<HandwritingRiskCategory>([
  'ambiguous_digit',
  'ambiguous_term',
  'overwritten_correction',
  'illegible_word',
  'faint_or_cramped'
]);

/**
 * Shared Vision-LLM system instruction injected centrally into all vision marking prompts.
 * Designed for ultra-high precision (default [] on 90%+ of questions).
 */
export const HANDWRITING_RISK_SYSTEM_INSTRUCTION = `

**HANDWRITING EXAM-SCAN LEGIBILITY CHECK (ZERO-FALSE-POSITIVE MODE)**:
Include an optional top-level JSON field \`"handwritingRisks": []\` ONLY when a human GCSE/A-Level examiner reading a greyscale 200-DPI scan of THIS page would genuinely hesitate or risk misreading the student's handwriting in a way that could cost marks.
- Default to \`"handwritingRisks": []\` on 90%+ of questions. Clean, neat, or slightly slanted handwriting that a human reads easily MUST return \`[]\`.
- ONLY flag concrete visual risks belonging to one of these 5 categories:
  1. \`"ambiguous_digit"\`: a digit or maths symbol genuinely looks like another (e.g. \`4\` looks like \`9\`, \`5\` looks like \`S\`, \`1\` looks like \`7\`, faint/missing decimal point).
  2. \`"ambiguous_term"\`: messy letter formation makes a key technical word indistinguishable from another term (e.g. \`alkane\` vs \`alkene\`, \`mitosis\` vs \`meiosis\`).
  3. \`"overwritten_correction"\`: new digits/letters written directly on top of an old answer instead of neatly crossing out and rewriting.
  4. \`"illegible_word"\`: a word or expression is genuinely unreadable even with visual context.
  5. \`"faint_or_cramped"\`: very faint pencil or cramped/tangled working likely to become unreadable on a greyscale exam scan.
- NEVER flag: neat/readable handwriting, printed dotted answer lines under clear writing, printed units, crossed-out working, drawings/graphs (\`[DRAWING]\`), MCQ tick boxes, or spelling mistakes whose letters are clearly formed.
- Format (max 2 items per question):
  \`{ "line_id": "<exact student line ID>", "subQuestion": "<e.g. 2a>", "category": "<one of the 5 categories>", "writtenSnippet": "<what student intended>", "looksLike": "<what an examiner could misread it as; omit for faint_or_cramped>", "examinerRisk": "<6-12 word actionable real-exam tip>", "severity": "warn" | "critical" }\``;

export interface VisionHandwritingRisk {
  lineId: string;
  subQuestion?: string;
  pageIndex?: number;
  category: HandwritingRiskCategory;
  writtenSnippet: string;
  looksLike?: string;
  examinerRisk: string;
  severity: 'warn' | 'critical';
  bbox?: [number, number, number, number];
  bboxUnit?: 'pixels' | 'percentage';
  classificationText?: string;
  isWrongStep?: boolean;
  isPrinted?: boolean;
  corroboratedByOcr?: boolean;
}

export interface HandwritingOcrLink {
  lineId: string;
  classificationText: string;
  linkedOcrId?: string | null;
  ocrText?: string | null;
  ocrMatchStatus: 'MATCHED' | 'UNMATCHED' | 'VISUAL';
  confidenceRate?: number;
  isPrinted?: boolean;
  isWrongStep?: boolean;
  subQuestion?: string;
  pageIndex?: number;
  ocrSource?: string;
}

export interface HandwritingIssue {
  q: string;
  subQ?: string;
  pageIndex?: number;
  ocrText: string;
  intendedText?: string;
  note: string;
  confidenceRate?: number;
  category?: HandwritingRiskCategory;
  severity?: 'warn' | 'critical';
  cropDataUrl?: string;
  /** Internal positioning data used to generate cropDataUrl before stripping */
  bbox?: [number, number, number, number];
  bboxUnit?: 'pixels' | 'percentage';
}

export interface HandwritingSummaryPayload {
  rating: HandwritingRating;
  label: 'Clear' | 'Fair' | 'Needs Care';
  confidenceRate: number; // 0-1 rounded to 3 decimals (telemetry only)
  tip: string;
  issues: HandwritingIssue[];
  isTyped?: boolean;
  source?: 'vision_llm';
}

export interface PerQuestionHandwritingStats {
  q: string;
  avgConfidenceRate: number;
  minConfidenceRate: number;
  matchedCount: number;
  unmatchedCount: number;
  isWrongAnswer: boolean;
  mismatches: Array<{
    ocrText: string;
    intendedText: string;
    confidenceRate: number;
    isWrongStep: boolean;
    subQ?: string;
    pageIndex?: number;
  }>;
  visionRiskCount?: number;
}

export interface HandwritingAnalysisResult {
  summary: HandwritingSummaryPayload;
  perQuestion: PerQuestionHandwritingStats[];
  isVisionVerbatim?: boolean;
}

// Preserved for telemetry & typed-document detection only (never used to downgrade handwritten scripts)
export const HANDWRITING_THRESHOLDS = {
  CLEAR_AVG: 0.92,
  CLEAR_MIN_Q: 0.82,
  FAIR_AVG: 0.82,
  FAIR_MIN_Q: 0.70,
  LOW_LINE_CONF: 0.85,
  TYPED_CONF: 0.985,
  TYPED_PRINTED_RATIO: 0.9
} as const;

export const VISION_HANDWRITING_THRESHOLDS = {
  CLEAR_AVG: 0.80,
  CLEAR_MIN_Q: 0.72,
  FAIR_AVG: 0.68,
  FAIR_MIN_Q: 0.58,
  LOW_LINE_CONF: 0.72
} as const;

const cleanQNum = (raw: any): string =>
  String(raw ?? '').replace(/^Q/i, '').trim();

const UNICODE_SUB_MAP: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9'
};

const normalizeText = (s: string): string =>
  String(s || '')
    .replace(/[₀-₉]/g, ch => UNICODE_SUB_MAP[ch] || ch)
    .replace(/[→⟶←⟵↔⇌⇒⇐]/g, ' ')
    .replace(/·/g, '.')
    .toLowerCase()
    .replace(
      /\\(?:text|mathrm|mathbf|mathbb|operatorname|ce|left|right|quad|qquad|therefore|longrightarrow|longleftarrow|leftrightarrow|rightleftharpoons|Rightarrow|rightarrow|Leftarrow|leftarrow|to|times|cdot|frac|,|;|!)\b/g,
      ' '
    )
    .replace(/[\${}\[\]()\\_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const compactSemanticCore = (s: string): string =>
  normalizeText(s)
    .replace(/\s*([-+=×x*/])\s*/g, '$1')
    .replace(/\s+/g, '');

const truncateSnippet = (s: string, maxLen = 90): string => {
  const cleaned = String(s || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
};

function isSkippableWorkText(text: string): boolean {
  const t = String(text || '').trim();
  if (!t || t.length < 1) return true;
  if (/^\[(DRAWING|shaded\b|BLANK|DIAGRAM|crossed\s*out|circled\b|ticked\b|underlined\b|selected\b|scribbled\b)/i.test(t)) {
    return true;
  }
  return false;
}

const stripTrailingSubLabel = (raw?: string | null): string | undefined => {
  const s = String(raw ?? '').replace(/^Q/i, '').trim();
  return s || undefined;
};

const CATEGORY_PRIORITY: Record<HandwritingRiskCategory, number> = {
  illegible_word: 50,
  overwritten_correction: 45,
  ambiguous_digit: 40,
  ambiguous_term: 35,
  faint_or_cramped: 20
};

/**
 * Parses `[ID: <lineId>] <text>` entries from the prompt student work string.
 */
function parsePromptLineMap(ocrTextForPrompt: string): Map<string, string> {
  const lineTextMap = new Map<string, string>();
  if (typeof ocrTextForPrompt === 'string') {
    const lineRegex = /\[ID:\s*([^\]]+)\]\s*(.+)/g;
    let match: RegExpExecArray | null;
    while ((match = lineRegex.exec(ocrTextForPrompt)) !== null) {
      const id = match[1].trim();
      const text = match[2].trim();
      if (id && text) {
        lineTextMap.set(id, text);
      }
    }
  }
  return lineTextMap;
}

/**
 * Builds deterministic LLM-linked OCR pairs from raw AI annotations + prompt lines + OCR blocks.
 * Retained for typed-document detection, OCR telemetry, and optional corroboration of Vision risks.
 */
export function buildHandwritingOcrLinks(
  rawAnnotations: any[],
  ocrTextForPrompt: string,
  rawOcrBlocks: any[]
): HandwritingOcrLink[] {
  if (!Array.isArray(rawAnnotations) || rawAnnotations.length === 0) return [];

  const lineTextMap = parsePromptLineMap(ocrTextForPrompt);

  const ocrBlockMap = new Map<string, any>();
  if (Array.isArray(rawOcrBlocks)) {
    for (const block of rawOcrBlocks) {
      const ids = [block?.id, block?.globalBlockId].filter(Boolean);
      for (const id of ids) {
        ocrBlockMap.set(String(id), block);
      }
    }
  }

  const seenLineIds = new Set<string>();
  const links: HandwritingOcrLink[] = [];

  for (const anno of rawAnnotations) {
    if (!anno) continue;
    const status = String(anno.ocr_match_status || '').toUpperCase();
    if (status === 'VISUAL') continue;

    const lineId = String(anno.line_id || anno.step_id || '').trim();
    if (!lineId || seenLineIds.has(lineId)) continue;
    if (/visual_drawing/i.test(lineId)) continue;

    const classificationText = lineTextMap.get(lineId) || String(anno.student_text || '').trim();
    if (isSkippableWorkText(classificationText)) continue;

    seenLineIds.add(lineId);

    const linkedOcrId = anno.linked_ocr_id ? String(anno.linked_ocr_id).trim() : null;
    const block = linkedOcrId ? ocrBlockMap.get(linkedOcrId) : undefined;
    const isWrongStep = anno.action === 'cross' || anno.action === 'circle' || anno.action === 'partial';

    if (block) {
      const ocrText = String(block.text || block.mathpixLatex || '').trim();
      const conf =
        typeof block.mathpixConfidenceRate === 'number'
          ? block.mathpixConfidenceRate
          : typeof block.confidence === 'number'
            ? block.confidence
            : typeof block.mathpixConfidence === 'number'
              ? block.mathpixConfidence
              : undefined;

      links.push({
        lineId,
        classificationText,
        linkedOcrId,
        ocrText: ocrText || null,
        ocrMatchStatus: 'MATCHED',
        confidenceRate: conf,
        isPrinted: typeof block.isPrinted === 'boolean' ? block.isPrinted : undefined,
        isWrongStep,
        subQuestion: anno.subQuestion ? String(anno.subQuestion) : undefined,
        pageIndex: typeof anno.pageIndex === 'number' ? anno.pageIndex : undefined,
        ocrSource: typeof block.ocrSource === 'string' ? block.ocrSource : undefined
      });
    } else if (status === 'UNMATCHED' || !linkedOcrId) {
      links.push({
        lineId,
        classificationText,
        linkedOcrId: null,
        ocrText: null,
        ocrMatchStatus: 'UNMATCHED',
        isWrongStep,
        subQuestion: anno.subQuestion ? String(anno.subQuestion) : undefined,
        pageIndex: typeof anno.pageIndex === 'number' ? anno.pageIndex : undefined
      });
    }
  }

  return links;
}

/**
 * Resolves raw Vision-LLM `handwritingRisks` against physical step/annotation bounding boxes
 * and OCR metadata so each confirmed risk has an exact pageIndex, crop bbox, and zero-FP metadata.
 */
export function buildVisionHandwritingRisks(
  rawRisks: any[] | undefined,
  enrichedAnnotations: any[],
  stepsDataForMapping: any[],
  ocrTextForPrompt: string,
  rawOcrBlocks: any[]
): VisionHandwritingRisk[] {
  if (!Array.isArray(rawRisks) || rawRisks.length === 0) return [];

  const lineTextMap = parsePromptLineMap(ocrTextForPrompt);

  const stepById = new Map<string, any>();
  if (Array.isArray(stepsDataForMapping)) {
    for (const step of stepsDataForMapping) {
      const ids = [step?.line_id, step?.lineId, step?.relative_line_id, step?.globalBlockId].filter(Boolean);
      for (const id of ids) {
        if (!stepById.has(String(id))) stepById.set(String(id), step);
      }
    }
  }

  const annoByLineId = new Map<string, any>();
  if (Array.isArray(enrichedAnnotations)) {
    for (const anno of enrichedAnnotations) {
      const ids = [anno?.line_id, anno?.step_id, anno?.linked_ocr_id].filter(Boolean);
      for (const id of ids) {
        if (!annoByLineId.has(String(id))) annoByLineId.set(String(id), anno);
      }
    }
  }

  const ocrBlockById = new Map<string, any>();
  if (Array.isArray(rawOcrBlocks)) {
    for (const b of rawOcrBlocks) {
      const ids = [b?.id, b?.globalBlockId].filter(Boolean);
      for (const id of ids) ocrBlockById.set(String(id), b);
    }
  }

  const resolved: VisionHandwritingRisk[] = [];

  for (const raw of rawRisks.slice(0, 4)) {
    if (!raw || typeof raw !== 'object') continue;

    const categoryRaw = String(raw.category || '').trim().toLowerCase() as HandwritingRiskCategory;
    if (!VALID_HANDWRITING_RISK_CATEGORIES.has(categoryRaw)) continue;

    const lineId = String(raw.line_id || raw.lineId || raw.step_id || '').trim();
    const writtenSnippet = truncateSnippet(raw.writtenSnippet || raw.intendedText || '', 80);
    const looksLikeRaw = raw.looksLike ? truncateSnippet(raw.looksLike, 80) : undefined;
    const examinerRisk = truncateSnippet(raw.examinerRisk || raw.note || '', 140);
    const severity: 'warn' | 'critical' =
      String(raw.severity || '').toLowerCase() === 'critical' || categoryRaw === 'illegible_word'
        ? 'critical'
        : 'warn';

    if (!writtenSnippet || examinerRisk.length < 8) continue;

    const matchedAnno = lineId ? annoByLineId.get(lineId) : undefined;
    const matchedStep = lineId ? stepById.get(lineId) : undefined;
    const linkedOcrId = matchedAnno?.linked_ocr_id ? String(matchedAnno.linked_ocr_id) : undefined;
    const matchedOcr = linkedOcrId ? ocrBlockById.get(linkedOcrId) : undefined;

    const classificationText =
      (lineId ? lineTextMap.get(lineId) : undefined) ||
      (matchedStep?.text ? String(matchedStep.text).trim() : undefined) ||
      (matchedAnno?.student_text ? String(matchedAnno.student_text).trim() : undefined);

    // Reject drawings, crossed-out lines, MCQ ticks, and printed-only OCR blocks
    if (lineId && /visual_drawing/i.test(lineId)) continue;
    if (classificationText && isSkippableWorkText(classificationText)) continue;
    if (matchedOcr?.isPrinted === true) continue;

    // Resolve best bounding box for crisp handwriting crop preview
    let bbox: [number, number, number, number] | undefined;
    let bboxUnit: 'pixels' | 'percentage' | undefined;

    if (
      matchedOcr?.coordinates &&
      matchedOcr.coordinates.width > 0 &&
      matchedOcr.coordinates.height > 0
    ) {
      bbox = [
        Number(matchedOcr.coordinates.x),
        Number(matchedOcr.coordinates.y),
        Number(matchedOcr.coordinates.width),
        Number(matchedOcr.coordinates.height)
      ];
      bboxUnit = 'pixels';
    } else if (
      Array.isArray(matchedAnno?.bbox) &&
      matchedAnno.bbox.length === 4 &&
      matchedAnno.bbox[2] > 0 &&
      matchedAnno.bbox[3] > 0
    ) {
      bbox = [
        Number(matchedAnno.bbox[0]),
        Number(matchedAnno.bbox[1]),
        Number(matchedAnno.bbox[2]),
        Number(matchedAnno.bbox[3])
      ];
      bboxUnit = 'pixels';
    } else if (
      Array.isArray(matchedStep?.bbox) &&
      matchedStep.bbox.length === 4 &&
      matchedStep.bbox[2] > 0 &&
      matchedStep.bbox[3] > 0
    ) {
      bbox = [
        Number(matchedStep.bbox[0]),
        Number(matchedStep.bbox[1]),
        Number(matchedStep.bbox[2]),
        Number(matchedStep.bbox[3])
      ];
      bboxUnit = matchedStep.unit === 'percentage' ? 'percentage' : 'pixels';
    }

    const pageIndex =
      typeof raw.pageIndex === 'number'
        ? raw.pageIndex
        : typeof matchedAnno?.pageIndex === 'number'
          ? matchedAnno.pageIndex
          : typeof matchedStep?.pageIndex === 'number'
            ? matchedStep.pageIndex
            : undefined;

    const subQuestion = stripTrailingSubLabel(
      raw.subQuestion || matchedAnno?.subQuestion || matchedStep?.subQuestionLabel
    );

    const isWrongStep = Boolean(
      matchedAnno &&
      (matchedAnno.action === 'cross' || matchedAnno.action === 'circle' || matchedAnno.action === 'partial')
    );

    // Passive OCR corroboration (telemetry / tie-breaker only, never creates risks)
    const ocrText = matchedOcr ? String(matchedOcr.text || matchedOcr.mathpixLatex || '').trim() : '';
    const corroboratedByOcr = Boolean(
      ocrText &&
      compactSemanticCore(ocrText) !== compactSemanticCore(writtenSnippet) &&
      !compactSemanticCore(ocrText).includes(compactSemanticCore(writtenSnippet))
    );

    resolved.push({
      lineId: lineId || `risk_${resolved.length}`,
      ...(subQuestion ? { subQuestion } : {}),
      ...(typeof pageIndex === 'number' ? { pageIndex } : {}),
      category: categoryRaw,
      writtenSnippet,
      ...(looksLikeRaw ? { looksLike: looksLikeRaw } : {}),
      examinerRisk,
      severity,
      ...(bbox ? { bbox, bboxUnit } : {}),
      ...(classificationText ? { classificationText } : {}),
      isWrongStep,
      isPrinted: matchedOcr?.isPrinted === true,
      corroboratedByOcr
    });
  }

  return resolved;
}

export class HandwritingQualityService {
  /**
   * Computes zero-false-positive handwriting analysis strictly from Vision-LLM
   * `visionHandwritingRisks` (never downgrading based on noisy OCR confidence or OCR diffs).
   *
   * Rating calibration:
   * - 0 confirmed risks                 -> Clear (0 notes)
   * - 1 confirmed warn risk (0 crit)    -> Clear (1 exam tip)
   * - >= 2 confirmed warn risks         -> Fair
   * - >= 1 critical OR >= 3 risks       -> Needs Care
   */
  public static analyze(
    allQuestionResults: any[],
    options?: { isTypedScript?: boolean }
  ): HandwritingAnalysisResult | null {
    if (!Array.isArray(allQuestionResults) || allQuestionResults.length === 0) {
      return null;
    }

    // 1. Collect passive OCR telemetry & typed-document check (NEVER triggers downgrades)
    let totalMatched = 0;
    let totalPrinted = 0;
    let totalVisionOcr = 0;
    let hasAnyStudentSignal = false;
    const allMatchedConfidences: number[] = [];
    const perQuestion: PerQuestionHandwritingStats[] = [];

    const candidateRisks: Array<{
      q: string;
      risk: VisionHandwritingRisk;
      isWrongAnswer: boolean;
      _priority: number;
    }> = [];

    const seenRiskKeys = new Set<string>();

    for (const qr of allQuestionResults) {
      const qNum = cleanQNum(qr?.questionNumber ?? qr?.number ?? qr?.q);
      if (!qNum) continue;

      const links: HandwritingOcrLink[] = Array.isArray(qr?.handwritingOcrLinks)
        ? qr.handwritingOcrLinks
        : [];
      const visionRisks: VisionHandwritingRisk[] = Array.isArray(qr?.visionHandwritingRisks)
        ? qr.visionHandwritingRisks
        : [];

      const hasWorkText = typeof qr?.studentWork === 'string' && qr.studentWork.trim().length > 0;
      const hasAnnos = Array.isArray(qr?.annotations) && qr.annotations.length > 0;
      if (links.length > 0 || visionRisks.length > 0 || hasWorkText || hasAnnos) {
        hasAnyStudentSignal = true;
      }

      const awarded = Number(qr?.score?.awardedMarks ?? qr?.awardedMarks ?? 0);
      const total = Number(qr?.score?.totalMarks ?? qr?.totalMarks ?? 0);
      const isWrongAnswer = total > 0 && awarded < total;

      const qConfidences: number[] = [];
      let qMatched = 0;
      let qUnmatched = 0;

      for (const link of links) {
        if (link.ocrMatchStatus === 'MATCHED' && link.ocrText) {
          qMatched++;
          totalMatched++;
          if (link.isPrinted === true) totalPrinted++;
          if (link.ocrSource === 'vision_verbatim') totalVisionOcr++;
          const conf = typeof link.confidenceRate === 'number' ? link.confidenceRate : 0.95;
          qConfidences.push(conf);
          allMatchedConfidences.push(conf);
        } else if (link.ocrMatchStatus === 'UNMATCHED') {
          qUnmatched++;
        }
      }

      // 2. Precision Gate on Vision-LLM risks (filters OUT false positives)
      let validRisksForQ = 0;
      for (const risk of visionRisks) {
        if (!risk || !VALID_HANDWRITING_RISK_CATEGORIES.has(risk.category)) continue;
        if (risk.isPrinted === true) continue;
        if (risk.classificationText && isSkippableWorkText(risk.classificationText)) continue;

        const written = truncateSnippet(risk.writtenSnippet || '', 80);
        const looksLike = risk.looksLike ? truncateSnippet(risk.looksLike, 80) : undefined;
        const note = truncateSnippet(risk.examinerRisk || '', 140);
        if (!written || note.length < 8) continue;

        // Ambiguous digit/term MUST demonstrate an actual visual difference
        if (risk.category === 'ambiguous_digit' || risk.category === 'ambiguous_term') {
          if (!looksLike) continue;
          const coreWritten = compactSemanticCore(written);
          const coreLooks = compactSemanticCore(looksLike);
          if (!coreWritten || !coreLooks || coreWritten === coreLooks) continue;
        }

        // If looksLike was supplied on another category and matches written identically, drop looksLike
        const cleanLooksLike =
          looksLike && compactSemanticCore(looksLike) !== compactSemanticCore(written)
            ? looksLike
            : undefined;

        const dedupeLineKey = `${qNum}::${risk.lineId}`;
        const dedupeTextKey = `${qNum}::${compactSemanticCore(written)}`;
        if (seenRiskKeys.has(dedupeLineKey) || seenRiskKeys.has(dedupeTextKey)) continue;
        seenRiskKeys.add(dedupeLineKey);
        seenRiskKeys.add(dedupeTextKey);

        validRisksForQ++;

        const priority =
          (risk.severity === 'critical' ? 200 : 0) +
          (risk.isWrongStep ? 80 : isWrongAnswer ? 40 : 0) +
          (risk.corroboratedByOcr ? 25 : 0) +
          (CATEGORY_PRIORITY[risk.category] || 20);

        candidateRisks.push({
          q: qNum,
          risk: {
            ...risk,
            writtenSnippet: written,
            looksLike: cleanLooksLike,
            examinerRisk: note
          },
          isWrongAnswer,
          _priority: priority
        });
      }

      if (qMatched > 0 || qUnmatched > 0 || validRisksForQ > 0) {
        const avg = qConfidences.length > 0
          ? qConfidences.reduce((s, c) => s + c, 0) / qConfidences.length
          : 1;
        const min = qConfidences.length > 0 ? Math.min(...qConfidences) : 1;
        perQuestion.push({
          q: qNum,
          avgConfidenceRate: Number(avg.toFixed(3)),
          minConfidenceRate: Number(min.toFixed(3)),
          matchedCount: qMatched,
          unmatchedCount: qUnmatched,
          isWrongAnswer,
          mismatches: [],
          visionRiskCount: validRisksForQ
        });
      }
    }

    if (!hasAnyStudentSignal) {
      return null;
    }

    const overallAvg = allMatchedConfidences.length > 0
      ? allMatchedConfidences.reduce((s, c) => s + c, 0) / allMatchedConfidences.length
      : 1;
    const printedRatio = totalMatched > 0 ? totalPrinted / totalMatched : 0;
    const isVisionVerbatim = totalMatched > 0 && (totalVisionOcr / totalMatched) >= 0.5;

    const isTyped =
      candidateRisks.length === 0 &&
      (
        options?.isTypedScript === true ||
        (
          totalMatched > 0 &&
          printedRatio >= HANDWRITING_THRESHOLDS.TYPED_PRINTED_RATIO &&
          overallAvg >= HANDWRITING_THRESHOLDS.TYPED_CONF
        )
      );

    if (isTyped) {
      return {
        summary: {
          rating: 'clear',
          label: 'Clear',
          confidenceRate: Number(overallAvg.toFixed(3)),
          tip: 'Clean, legible working that is easy for examiners to follow.',
          issues: [],
          isTyped: true,
          source: 'vision_llm'
        },
        perQuestion,
        isVisionVerbatim
      };
    }

    // 3. Rank surviving risks and derive single-source rating (zero split-brain)
    candidateRisks.sort((a, b) => b._priority - a._priority);
    const selected = candidateRisks.slice(0, 3);
    const criticalCount = selected.filter(c => c.risk.severity === 'critical').length;
    const totalRisks = selected.length;

    let rating: HandwritingRating = 'clear';
    if (criticalCount >= 1 || totalRisks >= 3) {
      rating = 'needs_care';
    } else if (totalRisks >= 2) {
      rating = 'fair';
    } else {
      // 0 risks OR 1 minor warn risk -> badge stays Clear!
      rating = 'clear';
    }

    const label: 'Clear' | 'Fair' | 'Needs Care' =
      rating === 'clear' ? 'Clear' : rating === 'fair' ? 'Fair' : 'Needs Care';

    const issues: HandwritingIssue[] = selected.map(({ q, risk }) => ({
      q,
      ...(risk.subQuestion ? { subQ: risk.subQuestion } : {}),
      ...(typeof risk.pageIndex === 'number' ? { pageIndex: risk.pageIndex } : {}),
      ocrText: risk.looksLike || risk.writtenSnippet,
      ...(risk.looksLike ? { intendedText: risk.writtenSnippet } : {}),
      note: risk.examinerRisk,
      category: risk.category,
      severity: risk.severity,
      ...(risk.bbox ? { bbox: risk.bbox, bboxUnit: risk.bboxUnit } : {})
    }));

    const tip =
      totalRisks === 0
        ? 'Clean, exam-ready handwriting that is easy for examiners to read.'
        : rating === 'clear'
          ? 'Clear overall — 1 small clarity tip to protect marks on real exam scans.'
          : rating === 'fair'
            ? 'Mostly clear — tidy up these spots so examiners never misread them on greyscale scans.'
            : 'Some handwritten answers risk losing marks on greyscale exam scans — review the flagged spots below.';

    return {
      summary: {
        rating,
        label,
        confidenceRate: Number(overallAvg.toFixed(3)),
        tip,
        issues,
        source: 'vision_llm'
      },
      perQuestion,
      isVisionVerbatim
    };
  }

  /**
   * Crops a tight, readable JPEG thumbnail (`cropDataUrl`) for each surviving handwriting
   * issue directly from the student's standardized page images using sharp, then strips
   * internal bbox metadata before persistence.
   */
  public static async attachCropThumbnails(
    analysis: HandwritingAnalysisResult | null,
    standardizedPages: Array<{ imageData?: string; width?: number; height?: number }>
  ): Promise<void> {
    if (!analysis || !Array.isArray(analysis.summary.issues) || analysis.summary.issues.length === 0) {
      return;
    }

    let sharpFn: any = null;
    try {
      const sharpMod = await import('sharp');
      sharpFn = sharpMod.default || sharpMod;
    } catch {
      sharpFn = null;
    }

    for (const issue of analysis.summary.issues) {
      const bbox = issue.bbox;
      const bboxUnit = issue.bboxUnit;
      const pageIdx = issue.pageIndex;

      // Always strip internal bbox fields from persisted payload
      delete issue.bbox;
      delete issue.bboxUnit;

      if (!sharpFn || !bbox || typeof pageIdx !== 'number' || pageIdx < 0) continue;
      const page = standardizedPages[pageIdx];
      if (!page?.imageData) continue;

      try {
        const base64Body = page.imageData.includes('base64,')
          ? page.imageData.split('base64,')[1]
          : page.imageData;
        const imgBuf = Buffer.from(base64Body, 'base64');
        const meta = await sharpFn(imgBuf).metadata();
        const imgW = meta.width || page.width || 0;
        const imgH = meta.height || page.height || 0;
        if (imgW <= 0 || imgH <= 0) continue;

        let rawX = bbox[0];
        let rawY = bbox[1];
        let rawW = bbox[2];
        let rawH = bbox[3];

        if (bboxUnit === 'percentage') {
          rawX = (rawX / 100) * imgW;
          rawY = (rawY / 100) * imgH;
          rawW = (rawW / 100) * imgW;
          rawH = (rawH / 100) * imgH;
        }

        // Pad around the flagged line so the student immediately recognizes the surrounding strokes
        const padX = Math.max(24, Math.round(rawW * 0.18));
        const padY = Math.max(18, Math.round(rawH * 0.45));
        const minW = Math.min(imgW, 180);
        const minH = Math.min(imgH, 60);

        let left = Math.max(0, Math.round(rawX - padX));
        let top = Math.max(0, Math.round(rawY - padY));
        let width = Math.max(minW, Math.round(rawW + padX * 2));
        let height = Math.max(minH, Math.round(rawH + padY * 2));

        // Clamp within image bounds
        if (left + width > imgW) {
          left = Math.max(0, imgW - width);
          width = Math.min(width, imgW - left);
        }
        if (top + height > imgH) {
          top = Math.max(0, imgH - height);
          height = Math.min(height, imgH - top);
        }

        if (width < 16 || height < 16) continue;

        const cropBuf = await sharpFn(imgBuf)
          .extract({ left, top, width, height })
          .resize({ width: 360, height: 140, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 78 })
          .toBuffer();

        issue.cropDataUrl = `data:image/jpeg;base64,${cropBuf.toString('base64')}`;
      } catch (err) {
        console.warn(`⚠️ [HANDWRITING-CROP] Failed to crop Q${issue.q} on page ${pageIdx}:`, err);
      }
    }
  }

  /**
   * Formats compact handwriting signals (for backwards compatibility with any caller/test).
   * In v2, Vision-LLM issues are already exam-ready and do not require summary-LLM rewriting.
   */
  public static formatForSummaryPrompt(analysis: HandwritingAnalysisResult | null): string {
    if (!analysis || analysis.summary.isTyped) return '';
    const { summary } = analysis;

    const lines: string[] = [
      `HANDWRITING EXAM-SCAN SIGNALS (Verified rating: ${summary.label}):`
    ];

    if (!summary.issues || summary.issues.length === 0) {
      lines.push('- All attempted questions had clear, exam-ready handwriting with no major stroke ambiguity.');
    } else {
      for (const issue of summary.issues) {
        const label = issue.subQ ? `Q${issue.subQ}` : `Q${issue.q}`;
        const detail = issue.intendedText
          ? `could be misread as "${issue.ocrText}" vs intended "${issue.intendedText}"`
          : `"${issue.ocrText}"`;
        lines.push(`- ${label} [${issue.category || 'clarity'}]: ${detail} — ${issue.note}`);
      }
    }

    return lines.join('\n') + '\n\n';
  }

  /**
   * Merges deterministic handwriting analysis with optional LLM-refined tip & issue notes
   * while strictly grounding text against the verified base issues (prevents hallucination
   * and preserves cropDataUrl, category, and severity).
   */
  public static mergeSummaryHandwritingFeedback(
    base: HandwritingSummaryPayload,
    aiTipRaw: unknown,
    aiIssuesRaw: unknown
  ): HandwritingSummaryPayload {
    if (base.isTyped) return base;

    // For Vision-LLM v2 payloads, issues & tip are already directly produced by the Vision
    // examiner and grounded to exact cropped strokes — return directly without split-brain rewriting!
    if (base.source === 'vision_llm') {
      return base;
    }

    const aiTip = typeof aiTipRaw === 'string' && aiTipRaw.trim()
      ? aiTipRaw.trim()
      : base.tip;

    if (base.rating === 'clear' || !Array.isArray(base.issues) || base.issues.length === 0) {
      return {
        ...base,
        tip: aiTip,
        issues: base.rating === 'clear' && base.issues.length === 0 ? [] : base.issues
      };
    }

    const aiList = Array.isArray(aiIssuesRaw) ? aiIssuesRaw : [];
    const tokenize = (s: string): string[] =>
      normalizeText(s).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);

    const isGroundedInBase = (candidate: string, reference?: string): boolean => {
      const cand = candidate.trim();
      const ref = (reference || '').trim();
      if (!cand || !ref) return false;
      const candNorm = normalizeText(cand);
      const refNorm = normalizeText(ref);
      if (!candNorm || !refNorm) return false;
      if (refNorm.includes(candNorm) || candNorm.includes(refNorm)) return true;

      const candTokens = tokenize(cand);
      const refTokenSet = new Set(tokenize(ref));
      if (candTokens.length === 0 || refTokenSet.size === 0) return false;
      const matched = candTokens.filter(t => refTokenSet.has(t)).length;
      const precision = matched / candTokens.length;
      const recall = matched / refTokenSet.size;
      return precision >= 0.7 && recall >= 0.4;
    };

    const usedBaseIndices = new Set<number>();
    const cleanedAiIssues: HandwritingIssue[] = [];

    for (const it of aiList.slice(0, 3)) {
      if (!it || !it.q || (!it.ocrText && !it.note)) continue;
      const rawQ = String(it.q).replace(/^Q/i, '').trim();
      const mainMatch = rawQ.match(/^(\d+)/);
      const mainQ = mainMatch ? mainMatch[1] : rawQ;

      let matchedIdx = base.issues.findIndex(
        (b, idx) => !usedBaseIndices.has(idx) && b.subQ && b.subQ.toLowerCase() === rawQ.toLowerCase()
      );
      if (matchedIdx === -1) {
        matchedIdx = base.issues.findIndex(
          (b, idx) => !usedBaseIndices.has(idx) && (b.q === mainQ || b.q === rawQ)
        );
      }
      if (matchedIdx === -1) continue;

      usedBaseIndices.add(matchedIdx);
      const matchedBase = base.issues[matchedIdx];
      const subQ = matchedBase.subQ || (rawQ !== mainQ ? rawQ : undefined);
      const pageIndex = typeof matchedBase.pageIndex === 'number' ? matchedBase.pageIndex : undefined;

      const candidateOcr = String(it.ocrText || '').trim();
      const groundedOcr = isGroundedInBase(candidateOcr, matchedBase.ocrText)
        ? candidateOcr
        : matchedBase.ocrText;

      const candidateIntended = it.intendedText ? String(it.intendedText).trim() : '';
      const groundedIntended = matchedBase.intendedText
        ? (isGroundedInBase(candidateIntended, matchedBase.intendedText)
            ? candidateIntended
            : matchedBase.intendedText)
        : undefined;

      cleanedAiIssues.push({
        q: matchedBase.q || mainQ,
        ...(subQ ? { subQ } : {}),
        ...(typeof pageIndex === 'number' ? { pageIndex } : {}),
        ocrText: groundedOcr,
        ...(groundedIntended ? { intendedText: groundedIntended } : {}),
        note: String(it.note || matchedBase.note).trim(),
        ...(matchedBase.confidenceRate !== undefined ? { confidenceRate: matchedBase.confidenceRate } : {}),
        ...(matchedBase.category ? { category: matchedBase.category } : {}),
        ...(matchedBase.severity ? { severity: matchedBase.severity } : {}),
        ...(matchedBase.cropDataUrl ? { cropDataUrl: matchedBase.cropDataUrl } : {})
      });
    }

    return {
      ...base,
      tip: aiTip,
      issues: cleanedAiIssues.length > 0 ? cleanedAiIssues : base.issues
    };
  }
}
