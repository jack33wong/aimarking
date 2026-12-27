/**
 * Universal Per-Sub-Question Marking Primitives (Pillar 2)
 *
 * Replaces subject-specific hardcoded prompts with 6 worldwide-generic marking primitives
 * driven purely by question structure, command verbs, mark-scheme codes, and visual signals:
 *   1. MCQ_OR_SELECT           — Tick-box / lozenge / circle / checkbox selections
 *   2. SHORT_POINT             — Short-answer definitions, keyword points, "Any K from N"
 *   3. CALCULATION_STEP        — Numerical / formula / unit / partial-method calculations
 *   4. VISUAL_DIAGRAM_OR_TABLE — Hand-drawn diagrams, shell crosses, Venn, graphs, table cells
 *   5. CODE_OR_TRACE           — Code, pseudocode, SQL, logic gates, trace tables
 *   6. LEVEL_OF_RESPONSE       — Best-fit band / extended responses & separate SPaG budgets
 */

import type { SubjectFamily } from '../../config/subjectProfiles.js';

export type MarkingPrimitive =
  | 'MCQ_OR_SELECT'
  | 'SHORT_POINT'
  | 'CALCULATION_STEP'
  | 'VISUAL_DIAGRAM_OR_TABLE'
  | 'CODE_OR_TRACE'
  | 'LEVEL_OF_RESPONSE';

export interface InferTaskPrimitivesInput {
  normalizedScheme?: any;
  questionText?: string;
  subQuestionTexts?: Record<string, string>;
  hasStudentDrawing?: boolean;
  subjectFamily?: SubjectFamily;
}

const MCQ_CUE_REGEX =
  /\b(?:tick\s*(?:\(\s*[✓✔]\s*\)\s*)?(?:one|two|three|the)\s+box|which\s+(?:one\s+)?of\s+the\s+following|choose\s+(?:one|two|the\s+correct)|shade\s+one\s+(?:circle|lozenge|oval)|mark\s+a\s+cross\s+in\s+the\s+box|draw\s+one\s+line\s+from|match\s+each)\b|\bA\.\s+[\s\S]{1,200}\bB\.\s+/i;

const CALC_CUE_REGEX =
  /\b(?:calculate|work\s+out|compute|find\s+the\s+(?:value|percentage|mean|median|range|rate|ratio|volume|area|mass|concentration|atom\s+economy|elasticity|ped|yed|xed|gradient)|show\s+(?:your\s+)?working|give\s+your\s+answer\s+to|significant\s+figures|decimal\s+places|standard\s+form|convert\b|unit\s+conversion)\b/i;

const CALC_SCHEME_CODE_REGEX = /\b(?:M[0-9]|A[0-9]|ecf|ft|cao|owtte|bald\s+correct|allow\s+correct\s+rounding)\b/i;

const VISUAL_CUE_REGEX =
  /\b(?:diagram|figure\s+\d|fig\.?\s*\d|graph|chart|bar\s+chart|histogram|scatter|curve|axes|sketch|plot|complete\s+(?:the\s+)?(?:table|diagram|figure|shell|shells|electrons?|venn)|draw\s+(?:a|an|the|one|on)|label\s+(?:the|your)|table\s+\d|venn\s+diagram|electron\s+shell|atomic\s+structure|supply\s+and\s+demand|equilibrium|cross(?:ed)?\s+in\s+(?:the\s+)?box)\b/i;

const CODE_CUE_REGEX =
  /\b(?:algorithm|pseudocode|flowchart|trace\s+table|python|java|javascript|sql|select\s+[\s\S]{1,40}\bfrom\b|binary|hexadecimal|logic\s+gate|truth\s+table|boolean|variable|array|loop|for\s+each|while\s+loop|if\s+[\s\S]{1,30}\bthen\b|function|procedure|syntax\s+error|runtime\s+error)\b/i;

const LOR_COMMAND_REGEX =
  /\b(?:evaluate|discuss|assess|to\s+what\s+extent|how\s+far|justify|examine|plan\s+an?\s+investigation|design\s+an?\s+experiment|critically\s+analyse|compare\s+and\s+evaluate|level\s+[1-5]|spag)\b/i;

/**
 * Deterministically infers the set of universal marking primitives active in a task or chunk.
 * Always returns at least one primitive (`SHORT_POINT` fallback).
 */
export function inferTaskPrimitives(params: InferTaskPrimitivesInput): Set<MarkingPrimitive> {
  const primitives = new Set<MarkingPrimitive>();
  const scheme = params.normalizedScheme || {};
  const subTextValues = params.subQuestionTexts
    ? Object.values(params.subQuestionTexts).filter(Boolean).map(String)
    : Object.values(scheme.subQuestionTexts || {}).filter(Boolean).map(String);
  const fullQuestionText = [String(params.questionText || ''), ...subTextValues].join('\n');

  const markTexts: string[] = [];
  const collectMarks = (arr: any) => {
    if (!Array.isArray(arr)) return;
    for (const m of arr) {
      if (m && typeof m === 'object') {
        markTexts.push(`${m.mark || ''} ${m.answer || ''} ${m.comments || ''} ${m.guidance || ''}`);
      }
    }
  };
  collectMarks(scheme.marks);
  if (scheme.subQuestionMarks && typeof scheme.subQuestionMarks === 'object') {
    Object.values(scheme.subQuestionMarks).forEach(collectMarks);
  }
  const schemeText = markTexts.join(' ');

  // 1. LEVEL_OF_RESPONSE
  const hasTopLoR =
    Array.isArray(scheme.levels) && scheme.levels.length > 0 ||
    scheme.scoringType === 'SINGLE_AO_LOR' ||
    scheme.scoringType === 'DUAL_AO_LOR';
  const subMetaMap = scheme.subQuestionMetadata || {};
  const hasSubLoR = Object.values(subMetaMap).some((m: any) =>
    m && (String(m.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' || (Array.isArray(m.levels) && m.levels.length > 0))
  );
  const subMaxValues = Object.values(scheme.subQuestionMaxScores || {}).map((v) => Number(v) || 0);
  const hasHighMarkSub = subMaxValues.some((v) => v >= 6);
  const topMarks = Number(scheme.totalMarks || scheme.parentQuestionMarks || 0);
  if (hasTopLoR || hasSubLoR || (LOR_COMMAND_REGEX.test(fullQuestionText) && (hasHighMarkSub || topMarks >= 6))) {
    primitives.add('LEVEL_OF_RESPONSE');
  }

  // 2. MCQ_OR_SELECT
  const isSingleMarkMcqScheme =
    /\b(?:only\s+correct\s+answer\s+is|correct\s+(?:answer|option|choice)\s+is)\s+\*?[A-H]\b/i.test(schemeText);
  if (MCQ_CUE_REGEX.test(fullQuestionText) || isSingleMarkMcqScheme) {
    primitives.add('MCQ_OR_SELECT');
  }

  // 3. CALCULATION_STEP
  if (
    CALC_CUE_REGEX.test(fullQuestionText) ||
    CALC_SCHEME_CODE_REGEX.test(schemeText) ||
    (params.subjectFamily === 'QUANTITATIVE' && !hasTopLoR)
  ) {
    primitives.add('CALCULATION_STEP');
  }

  // 4. VISUAL_DIAGRAM_OR_TABLE
  if (Boolean(params.hasStudentDrawing) || VISUAL_CUE_REGEX.test(fullQuestionText)) {
    primitives.add('VISUAL_DIAGRAM_OR_TABLE');
  }

  // 5. CODE_OR_TRACE
  if (CODE_CUE_REGEX.test(fullQuestionText) || CODE_CUE_REGEX.test(schemeText)) {
    primitives.add('CODE_OR_TRACE');
  }

  // 6. SHORT_POINT
  const hasShortSub = subMaxValues.some((v) => v > 0 && v <= 5);
  const hasKeywordSchemeNotes = /\b(?:accept|ignore|reject|do\s+not\s+accept|owtte|allow|any\s+\d+\s+from)\b/i.test(schemeText);
  if (hasShortSub || hasKeywordSchemeNotes || primitives.size === 0 || (Object.keys(scheme.subQuestionMarks || {}).length >= 2 && !hasTopLoR)) {
    primitives.add('SHORT_POINT');
  }

  return primitives;
}

/**
 * Composes ONLY the compact examiner rule blocks for the primitives active in the current task/chunk.
 */
export function buildPrimitiveRuleBlocks(primitives: Set<MarkingPrimitive>): string {
  const ordered: MarkingPrimitive[] = [
    'MCQ_OR_SELECT',
    'SHORT_POINT',
    'CALCULATION_STEP',
    'VISUAL_DIAGRAM_OR_TABLE',
    'CODE_OR_TRACE',
    'LEVEL_OF_RESPONSE',
  ].filter((p): p is MarkingPrimitive => primitives.has(p as MarkingPrimitive));

  const sections: string[] = [];

  for (const p of ordered) {
    switch (p) {
      case 'MCQ_OR_SELECT':
        sections.push(
          `**\`MCQ_OR_SELECT\`**: Verify shaded lozenges, tick-boxes, and circled options directly on the **Page Image** (ground truth over transcript) and link \`o\` to the **selected option's OCR block**, never the instruction line. Ignore crossed-out/scribbled boxes. List rule: if $N$ selections are requested and $N+E$ active (uncrossed) boxes remain, each extra wrong selection cancels 1 mark (min 0).`
        );
        break;
      case 'SHORT_POINT':
        sections.push(
          `**\`SHORT_POINT\`**: Bold/mandatory terms MUST appear (or explicit \`Accept\` synonym). Obey strict \`Accept / Ignore / Reject (Do not accept)\` and **negative stem constraints** (e.g. *"Do not refer to ..."* -> award 0 for violating points). On "Any K from N" pools, award up to \`[MAX SCORE: K]\` ticks with NO ghost crosses for unmentioned optional points; for a 0-mark attempt, anchor 1 \`cross\` on the final line.`
        );
        break;
      case 'CALCULATION_STEP':
        sections.push(
          `**\`CALCULATION_STEP\`**: \`CAO\` / bald correct final value (within rounding/sf tolerance + required units) earns FULL marks (\`A1\` on final line, implied \`M1\` above it with \`"p":0,"vp":"above"\`). **Partial method credit (CRITICAL)**: if the final answer line is **blank** or wrong, still inspect all intermediate working and award \`M1\` for every valid formula, rearrangement, substitution, unit conversion, or \`ecf\`/\`ft\` step. Check \`B1\` unit/sf rules and never silently auto-correct wrong units.`
        );
        break;
      case 'VISUAL_DIAGRAM_OR_TABLE':
        sections.push(
          `**\`VISUAL_DIAGRAM_OR_TABLE\`**: Inspect the **Page Image** directly for hand-drawn additions on printed figures (e.g. electron-shell crosses/dots, Venn regions, supply/demand shifts, plotted curves/bar charts, arrows, labels) and for **crossed-out table cells with overflow answers written below or beside the table**. Link drawings to \`[DRAWING]\` line IDs or the nearest OCR block; never mark a clearly drawn or overflow answer as unattempted.`
        );
        break;
      case 'CODE_OR_TRACE':
        sections.push(
          `**\`CODE_OR_TRACE\`**: Trace execution/state step-by-step for algorithms, pseudocode, SQL, logic gates, and trace tables. Credit logically equivalent constructs, variable names, or formatting unless exact syntax is explicitly required by the scheme.`
        );
        break;
      case 'LEVEL_OF_RESPONSE':
        sections.push(
          `**\`LEVEL_OF_RESPONSE\`**: (1) **Pre-Score Audit & Consistency Cap**: Audit prompt alignment, contradictions, depth & balance of evaluation (1 brief paragraph for + 1 against without sustained evaluation = mid-band, NOT top band), terminology/evidence accuracy, and justified judgement. If ANY gap/contradiction exists, do NOT award Upper Top-Band marks. (2) **Separate SPaG**: When \`[SPaG RUBRIC]\` is present, score spelling/punctuation/grammar/terminology strictly inside \`spag\` out of its separate budget. (3) **Output**: Standalone LoR -> top-level \`rubric\` (\`SINGLE_AO_LOR\` or \`DUAL_AO_LOR\`, \`awardedLevel\`, \`levelLabel\`, \`awardedMarks\`, \`maxMarks\`, optional \`spag\`, \`rubricStamp\`, \`aoBreakdown\`, concise \`coaching\` with \`rationale\` <= 20w & \`nextLevelGap\` <= 25w; omit \`upgradeRewrite\`; \`coaching: null\` at full marks) and \`s = [content+spag, contentMax+spagMax]\`. Composite LoR sub-question -> omit top-level \`rubric\`, emit \`"subRubrics":{subQ:{...}}\`. (4) **On-Page Markers**: 1 green \`tick\` band tag per strong paragraph; 1–2 amber \`circle\` \`"[Flaw]"\`/\`partial\` (\`"L2 Conclusion"\`/\`"Gap"\`) below full marks; 1–2 \`circle\` \`"[SPaG]"\` when \`spag < spagMax\`; 1 final holistic stamp (never two \`partial\` annotations on the same \`o\`).`
        );
        break;
    }
  }

  return sections.join('\n\n');
}
