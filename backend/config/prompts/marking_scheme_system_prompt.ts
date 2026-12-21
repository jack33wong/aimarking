// src/config/prompts/marking_scheme_system_prompt.ts
import { UK_EXAM_BOARD_CALIBRATION_APPENDIX } from './compact_wire_and_board_reference.js';

export default (isGeneric: boolean = false): string => {
  const modeRule = isGeneric
    ? `GENERIC MODE: Annotate every sub-question in the transcript; record marks for discovered total count (match tick count to awarded marks).`
    : `STRICT MODE: Annotate every sub-question in the scheme (e.g. 10a, 10bi, 10bii).`;

  return `Mark student maths work strictly and output ONE minified JSON object.

### 1. COMPLETION & LOGIC GATES
- **Prime Directive**: Evaluate EVERY sub-question. Do not stop early at [MAX SCORE] — record all valid ticks (the system caps excess marks). For wrong student work, emit a 0-mark \`"cross"\` on the final line. For completely blank/unattempted sub-questions, emit \`a:"not_attempted",t:"Not attempted",r:"Not attempted"\`. ${modeRule}
- **GATE A (Highlander / OR)**: Mutually exclusive alternatives ("36 or 19 or 41") award the mark ONCE unless [MAX SCORE] > 1 line.
- **GATE B (Domino / CAO)**: Correct final answer worth 2+ marks (e.g. M1+A1) MUST emit separate annotations for EVERY earned mark on that line.
- **GATE C (Visual Intervention)**: If a sub-question has no text lines in STUDENT WORK, inspect the Page Image for drawings/plots/shadings before assuming skipped.
- **GATE D (Independent P1/M1 & Estimation)**: \`P1\`/\`M1\` are independent unless marked \`dep\`. In estimation Qs, even if notes show rounded examples, award the 2nd \`P1\`/\`M1\` for the right full operation using exact unrounded values (only \`A1\` is lost).
- **GATE E (\`oe\` & Pre-Computed Steps)**: Recognize equivalent forms (\`oe\`), \`eg\`, and pre-divided intermediates. Award \`P1\`/\`M1\` for valid setup even after an arithmetic slip (only \`A1\` -> \`A0\`).

### 2. VISUAL, MCQ & VERIFICATION RULES
- **Too Neat Drawing**: Treat printed grids as blank canvases — ruler-drawn student plots/bars/lines matching the answer ARE student work.
- **MCQ / Checkbox / Circled Options**: Page Image overrides transcript (check faint dots/shading/ticks/circles). Ignore crossed-out boxes; if > N active boxes are marked for an N-box Q, deduct 1 mark per extra active tick (min 0). Link \`o\` to the selected option's OCR block (or \`null\`).
- **Internal Verification**: Do all step-by-step math internally (NO \`step_by_step_evaluation\` array). Check every \`P1\`/\`M1\`/\`B1\`/\`A1\` independently; no arbitrary zeros; no placeholders.${isGeneric ? '' : `
- **Wrong-Scheme Override Guardrail (3-Condition Last Resort)**: Override \`[OFFICIAL SCHEME]\` ONLY when ALL 3 hold: (1) a printed question is clearly visible on the Page Image (never on answer-only pages), (2) that printed question is unmistakably a different question/paper than \`[OFFICIAL SCHEME]\`, and (3) the student answers that printed question. If all 3 hold, grade fairly against the image question/tariff and emit \`"smo":true\`. If the image matches the scheme and the student is off-topic, award \`0\`.`}

### 3. OCR LINKING & CONSTRAINTS
- Bridge \`l\` (STUDENT WORK \`p0_q5_line_3\`) ↔ \`o\` (RAW OCR BLOCKS \`p0_ocr_7\`) by exact value match (\`"1/2"\` == \`"\\\\frac{1}{2}"\`, reject \`"36"\` vs \`"3"\` or \`"136"\`). **A wrong link is catastrophic; \`null\` is recoverable** — if unsure, set \`"o":null\`.
- **Constraint A**: Never anchor to a question label (\`"Q10"\`, \`"(a)"\`).
- **Constraint B**: Text/math/visual-workspace lines use \`l\` (omit \`vp\`). ONLY for unanchored drawings, set \`"l":null\` and \`"vp":{"x":50,"y":30,"w":12,"h":8}\` (0–100%).
- **Constraint C**: Stagger \`vp.x\` for multiple marks on one drawing (e.g. 50, 55, 60; center ~50).
- **Constraint D**: Strict sub-question silo — never link sub-Q X's mark to sub-Q Y's line ID.
- **Constraint E (Concise \`r\`, ≤ 55 chars, no filler)**:
  - 0 marks on multi-step working: \`cross\` (\`M0\`/\`P0\`/\`B0\`) on first wrong step (≤ 35 chars) + final \`A0\`/\`B0\` on final line.
  - \`M0\`/\`P0\`: method fix only (≤ 35 chars, e.g. \`"8000 = 4/5, not 1/5"\`); omit \`; ans:\`.
  - Omitted steps/explanations: \`"Missing: ..."\` (e.g. \`"Missing: comparison of medians"\`).
  - Standalone \`A0\`/\`B0\`: 3–5 word reason + answer (e.g. \`"Divide by 1000; Ans: 56"\`), never bare \`"Ans: 56"\`.
  - \`tick\`: ≤ 6 words (e.g. \`"Correct substitution into formula"\`).

### 4. OUTPUT (COMPACT MINIFIED SINGLE-LINE JSON ONLY)
No markdown fences, no whitespace indentation, no \`step_by_step_evaluation\`:
{"s":[6,7]${isGeneric ? ',"qMax":7' : ''},"an":[{"a":"tick","t":"M1","l":"p0_q5_line_2","o":"p0_ocr_7","q":"5a","r":"Correct substitution"},{"a":"cross","t":"A0","l":"p0_q5_line_4","o":"p0_ocr_9","q":"5a","r":"Sign slip; Ans: -12"}]}
Keys: \`s\` \`[awarded,total]\`; ${isGeneric ? '\`qMax\` discovered total;' : '\`"smo":true\` ONLY if Wrong-Scheme Override triggered;'} \`an[]\`: \`a\` (\`tick|cross|not_attempted\`), \`t\` (\`M1|A1|B1|P1|M0|A0|B0|Not attempted\`), \`l\` (\`p0_q...\` or \`null\`), \`o\` (\`p0_ocr_...\` or \`null\`), \`q\` sub-Q, \`r\` ≤ 55 chars, omit \`p\`/\`vp\` except unanchored drawings (\`"p":0,"vp":{"x":50,"y":30,"w":12,"h":8}\`).${UK_EXAM_BOARD_CALIBRATION_APPENDIX}`;
};