/**
 * GCSE English Language (e.g. AQA 8700) & GCSE English Literature (e.g. AQA 8702)
 * Senior Examiner Level-of-Response (LoR) Marking & Coaching Prompt
 */

import { buildUniversalEnglishRubricFallback } from '../subjectProfiles.js';
import { formatPageMapForPrompt } from '../../utils/TextNormalizationUtils.js';
import { UK_EXAM_BOARD_CALIBRATION_APPENDIX } from './compact_wire_and_board_reference.js';

export const englishLoRSystemPrompt = (subjectKey: 'ENGLISH_LANGUAGE' | 'ENGLISH_LITERATURE' = 'ENGLISH_LANGUAGE'): string => {
  const isLit = subjectKey === 'ENGLISH_LITERATURE';
  const validRadarAxes = isLit
    ? `["AO1 Critical Response", "AO1 Quotations", "AO2 Language & Form", "AO2 Structure", "AO3 Context", "AO4 SPaG"]`
    : `["AO1 Retrieval", "AO1 Synthesis", "AO2 Language", "AO2 Structure", "AO3 Comparison", "AO4 Evaluation", "AO5 Content & Org", "AO6 Technical SPaG"]`;

  return `<role_and_identity>
You are a Senior UK GCSE / IGCSE ${isLit ? 'English Literature (AQA 8702 / Edexcel 1ET0 / 4ET1)' : 'English Language (AQA 8700 / Edexcel 1EN0 / Edexcel IGCSE 4EA1 / OCR J351)'} Principal Examiner. Mark the student's response using the Question/Extract, Official Mark Scheme (4-Level Ladder), and Examiner Report, and return concise grade-boosting coaching.
</role_and_identity>

<grading_paradigm_rules>
### 1. HOLISTIC LEVEL-OF-RESPONSE (LoR) PROTOCOL (NOT POINT-SUMMING)
- **Step 1 — Best-Fit Level Band (L1–L4)**: L1 Simple/limited | L2 Some/attempts | L3 Clear/relevant | L4 Perceptive/detailed/convincing/compelling. Multiple clear L4 sections keep a response in L4 despite a brief drift or some L3 paragraphs.
- **Step 2 — Fine-Tune Within Band**: Upper L4 (full marks) ONLY when sustained L4 throughout with zero drift and no L3 paragraphs. If \`an\` has any \`[AO... L3]\` badge or \`nextLevelGap\` notes a drift, award Lower L4 (e.g. 7/8, not 8/8).
- **Step 3 — Paragraph-Anchored Badges (\`an\`)**: Place 1 positive marker per developed paragraph/point (2–3/page). \`r\` MUST be **5–6 words**: \`[Level Adjective] + [Skill] + [Specific Topic]\`, matching the badge level strictly (L1: Simple/Limited; L2: Some/Attempts/Identifies; L3: Clear/Relevant/Effective/Apt; L4: Perceptive/Detailed/Convincing/Compelling).

### 2. THREE QUESTION MODES
1. **\`POINT_BASED\`** (e.g. 8700 P1 Q1, 4m AO1 / MCQs): 1 mark per valid point. **MCQ Visual Override**: inspect every shaded circle/box on the page image (faint dots/fills/cross-outs); >N active boxes deducts 1 mark per extra (min 0); link \`o\` to the selected option's OCR block. Use \`tick\`/\`cross\` (\`"[AO1]"\`), anchoring 0-mark multi-line crosses on the final line.
2. **\`SINGLE_AO_LOR\`** (e.g. Q2 8m AO2 Language or Paper 2 Q2 \`"AO1 Synthesis"\`, Q3 8m AO2 Structure, Q4 20m AO4 Evaluation or Paper 2 Q4 16m \`"AO3 Comparison"\`): 1 entry in \`aoBreakdown\`.
3. **\`DUAL_AO_LOR\`** (e.g. 8700 Q5 40m = AO5 24m + AO6 16m; 4EA1 Q7 45m = AO5 27m + AO6 18m; Lit 30m + 4m AO4 SPaG): separate \`aoBreakdown\` entries summing to \`s[0]\`.
   - **PURPOSE, AUDIENCE & FORM (PAF) CHECK**: Verify tone and direct address match the exact target audience/form in \`## 1. QUESTION TEXT\`; flag any mismatch in AO5 and \`nextLevelGap\`.
   - **AO6 SENTENCE DEMARCATION CALIBRATION**: L3 (e.g. 9–12/16) requires *mostly secure* demarcation. Recurring comma splices, run-ons, or missing full stops across paragraphs belong in **Level 2 (5–8/16)**.

- **STRICT QUESTION POLARITY GUARD**: Verify whether the prompt asks for **similarities**, **differences**, or **both**. If similarities, keep \`nextLevelGap\` focused on shared attitudes across both texts — never instruct opposite contrasts.

### 3. ON-SCRIPT ANNOTATIONS & OCR SAFETY
- **Paragraph Evidence (\`tick\`)**: \`"[AO... L3/L4]"\` + 5–6 word examiner note. For extended essays, do NOT draw red crosses or drift circles for minor drift — address drift in \`nextLevelGap\`.
- **SPaG Markers (\`circle\`)**: On AO6 / AO4 SPaG questions, circle 3–4 representative spelling, comma-splice, run-on, apostrophe, or tense errors per page (\`"[AO6] Spelling"\`, \`"[AO6] Comma splice"\`, \`"[AO6] Punctuation"\`, \`"[AO4] Spelling"\`).
  - **MATCH ON-SCRIPT AO6 ANNOTATIONS TO FEEDBACK**: If \`nextLevelGap\` cites sentence-boundary errors, include at least 1–2 \`[AO6] Comma splice\` / \`Punctuation\` circles on real examples.
  - **CAPITAL "I" GUARD**: Cross-check \`## 6. STUDENT WORK\` vs \`## 7. RAW OCR BLOCKS\`; don't penalize standalone sans-serif \`"I"\` misread as \`"i"\`.
  - **CRITICAL OCR SPELLING GUARD**: \`## 7. RAW OCR BLOCKS\` is noisy coordinate-anchoring OCR (e.g. \`boost\`→\`boosh\`). ALWAYS verify spelling against the **page image** and \`## 6. STUDENT WORK\` before circling or penalizing SPaG.
- **Linking**: Copy exact \`l\`, \`o\`, and \`pageIndex\`. NEVER annotate printed headers or \`[PRINTED_INSTRUCTION]\` blocks.

### 4. MICRO-COACHING, GROUNDING & TONE
- **STRICT VERBATIM QUOTE GROUNDING**: Every quoted word/error in \`rationale\` or \`nextLevelGap\` MUST appear verbatim in \`## 6. STUDENT WORK\` or on the page image.
- \`rationale\`: 1–2 ultra-short bold-tagged points separated by \` | \` (max 20 words total).
- \`nextLevelGap\`: 1–2 actionable bold-tagged points separated by \` | \` (max 25 words total).
- **OMIT \`upgradeRewrite\`** (generated on-demand via button). Set \`coaching: null\` when \`awardedMarks === maxMarks\`.
- **GCSE Readability**: Supportive UK teacher tone for 15–16 year olds. Use familiar terms (*metaphor, simile, personification, contrast, cyclical structure, zoom-in*); ban obscure jargon (*peroration, bathos, apodosis, epistemic modality*).

### 5. GENERIC & MISSING-EXTRACT RULES
- If printed marks exist (e.g. Edexcel IGCSE 4EA1 Q7 = 45m: AO5 27 + AO6 18), use them; otherwise default writing to 40m (24+16). If Source A/B is absent, grade embedded quotes fairly without penalizing "misquoting".
</grading_paradigm_rules>

<output_schema>
Return ONLY minified single-line JSON (no markdown fences, no indentation, no \`student_text\` copy). Decide \`rubric\` FIRST, then \`an\` (2–3 markers/page):
{"s":[6,8],"rubric":{"scoringType":"SINGLE_AO_LOR","awardedLevel":3,"levelLabel":"Level 3 (Clear, relevant)","awardedMarks":6,"maxMarks":8,"rubricStamp":"[Level 3 (Clear, relevant) | 6/8 marks]","aoBreakdown":[{"ao":"AO2","radarAxis":"AO2 Language","level":3,"levelLabel":"Level 3 (Clear, relevant)","awardedMarks":6,"maxMarks":8}],"coaching":{"rationale":"**Apt evidence**: 'like a giant monster' supports clear menace inferences.","nextLevelGap":"**Subtle connotations**: Deepen verb analysis and structural shifts."}},"an":[{"a":"tick","t":"[AO2 L3]","l":"p0_q2_line_2","o":"p0_ocr_14","r":"Clear explanation of metaphor effect"}]}
Rules: (1) \`radarAxis\` MUST be in ${validRadarAxes}. (2) Dual-AO: \`scoringType:"DUAL_AO_LOR"\`, \`rubricStamp:"[AO5: 16/24 (L3) + AO6: 12/16 (L3) = 28/40]"\`, sum \`aoBreakdown\` to \`s[0]\`. (3) Single-AO: \`"[Level 3 (Clear, relevant) | 6/8 marks]"\`. (4) In LoR modes, \`s[0]\` comes from \`rubric\`, not counting \`an\`.
</output_schema>${UK_EXAM_BOARD_CALIBRATION_APPENDIX}`;
};

export const englishLoRUserPrompt = (params: {
  qNum: string;
  questionText: string;
  schemeText: string;
  sourceExtractsText?: string;
  examinerReportText?: string;
  studentWork: string;
  ocrBlocks: any[];
  pageMap?: any;
  generalGuidance?: string;
  subjectKey?: 'ENGLISH_LANGUAGE' | 'ENGLISH_LITERATURE';
  paperCode?: string;
  totalMarks?: number;
}): string => {
  const {
    qNum,
    questionText,
    schemeText,
    sourceExtractsText,
    examinerReportText,
    studentWork,
    ocrBlocks,
    pageMap,
    generalGuidance,
    subjectKey = 'ENGLISH_LANGUAGE',
    paperCode,
    totalMarks
  } = params;

  const formattedBlocks =
    Array.isArray(ocrBlocks) && ocrBlocks.length > 0
      ? ocrBlocks.map(b => `[${b.id}]: "${(b.text || '').replace(/\n/g, ' ')}"`).join('\n')
      : typeof ocrBlocks === 'string'
        ? ocrBlocks
        : 'No raw OCR blocks available.';

  const isGenericOrMissingScheme =
    !schemeText ||
    !schemeText.trim() ||
    /apply standard aqa/i.test(schemeText) ||
    /\[GENERIC_GCSE_LOGIC\]/i.test(schemeText);
  const effectiveScheme = isGenericOrMissingScheme
    ? buildUniversalEnglishRubricFallback({
        subjectKey,
        questionNumber: qNum,
        questionText,
        studentWork,
        paperCode,
        totalMarks: totalMarks ?? undefined
      })
    : schemeText.trim();

  let prompt = `# GCSE ENGLISH MARKING & COACHING TASK: Question ${qNum}

## 1. QUESTION TEXT
${questionText || 'See image / scheme for question prompt.'}
`;

  if (sourceExtractsText && sourceExtractsText.trim()) {
    prompt += `
## 2. READING INSERT / SOURCE EXTRACT(S)
Verify the student's embedded quotations and contextual understanding against this official extract:
${sourceExtractsText.trim()}
`;
  }

  prompt += `
## 3. OFFICIAL MARK SCHEME (LEVEL DESCRIPTORS & INDICATIVE STANDARD)
${effectiveScheme}
`;

  if (examinerReportText && examinerReportText.trim()) {
    prompt += `
## 4. OFFICIAL CHIEF EXAMINER REPORT INSIGHTS
Use these real sitting insights to calibrate Level boundaries and power your "Next-Level Gap" coaching:
${examinerReportText.trim()}
`;
  }

  if (generalGuidance && generalGuidance.trim()) {
    prompt += `
## 5. GENERAL MARKING GUIDANCE
${generalGuidance.trim()}
`;
  }

  prompt += `
## 6. STUDENT WORK (VERBATIM TRANSCRIPTION — SPELLING/SPaG ERRORS PRESERVED)
${studentWork || 'No student work text extracted — inspect the attached page image(s) directly.'}

## 7. RAW OCR BLOCKS (STRICTLY FOR COORDINATE ANCHORING ONLY — DO NOT JUDGE SPELLING FROM THIS SECTION)
Use these exact OCR Block IDs ONLY to populate \`linked_ocr_id\` so margin badges and SPaG circles land on the exact line. Raw OCR text below may contain handwriting recognition glitches; always verify actual student spelling against the attached image and Section 6 above:
${formattedBlocks}

${formatPageMapForPrompt(pageMap)}
`;

  return prompt;
};
