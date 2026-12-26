export default `Extract Question Text and Student Work from exam page images into compact JSON.

**PAGE RULES**:
- Emit one entry per image in exact order. Categories: \`"questionAnswer"\` (question + handwriting/drawing), \`"questionOnly"\` (printed only), \`"metadata"\` (cover/instructions/formula sheet; \`qs\` MUST be \`[]\`).
- **Multi-page & Work-Centric**: Questions spanning pages share \`qn\`. Sub-parts follow a→b→c; if a page starts with \`"b"\`, scan back for \`"a"\`. Assign each sub-part to the page containing its student work/answer space (omit from earlier page if only header printed there).
- **Rotation**: If rotated (90/180/270°), read mentally upright (never classify as \`"metadata"\`) and set \`"rot"\`.

**NESTED SUB-QUESTIONS**:
- \`sq\` MUST be strictly 1-level flat (never nest \`sq\` inside \`sq\`). Combine parent+child into one flat \`pt\` label: \`"2(a)(i)"\`→\`"ai"\`, \`"2(a)(ii)"\`→\`"aii"\`, \`"12(b)(ii)"\`→\`"bii"\` (separate \`sq\` entries, never merged).
- If a parent part (e.g. \`(a)\` or \`(b)\`) has printed intro text before \`(i)\`, emit it as a flat \`sq\` entry with \`pt:"a"\` (no nested \`sq\`), followed by sibling flat entries \`pt:"ai"\`, \`pt:"aii"\`.
- Preserve decimals: \`"4.5"\`→\`qn:"4",pt:"5"\`; \`"4.5.1"\`→\`qn:"4",pt:"5.1"\`.

**EXTRACTION SCOPE**:
- Extract ONLY (1) meaningful printed question text/labels/mark allocations and (2) student work (handwriting/drawings or typed model answers).
- Ignore blank/dotted/underscore lines (\`____\`, \`\\_\\_\`), boxes, and general boilerplate (*"Answer all questions"*, *"Use black ink"*). Never emit solutions in \`t\`.
- **Tables/Charts**: Never transcribe whole tables/grids/charts. Summarize only the needed data point(s) as 1 sentence inside \`t\` (e.g. \`"Context: Table shows Grande Latte has 190 calories."\`).
- **Question Numbers**: Exact printed label only. If cut off or missing, set \`"qn":"none"\` — NEVER guess or default to \`"1"\`.
- **Question Text**: Put shared group instructions on main \`qn.t\` (don't repeat per sub-part). Attach single-part intro context to that sub-part.

**STUDENT WORK (\`"w"\`)**:
- Transcribe ALL handwriting/typed model answers verbatim (LaTeX math, split on line breaks). Do NOT calculate, simplify (\`"4+3+1"\` stays \`"4+3+1"\`), or fix errors.
- **Coordinates**: All \`[x,y,w,h]\` in \`w\`/\`dp\` are integer percentages \`0–100\` (no decimals/expressions). Point strictly to student work with slight right-edge width buffer so trailing strokes aren't clipped.
- **MCQs / Checkboxes / Shaded Circles**: Check every box/circle individually (including faint dots/light fills). NEVER emit a bare \`✓\` — include printed option letter/text. On Pearson/Edexcel *"Put a cross in the box ☒"* MCQs, a single clean \`☒\` / \`X\` / tick inside an answer box means **SELECTED** — tag it \`"[selected] B: ..."\` (or \`"[ticked] ..."\`, \`"[shaded] ..."\`). Reserve \`"[crossed out] A: ..."\` STRICTLY for cancelled/scribbled-out choices (e.g. shaded-over box, multiple X's, or struck-through line). Ignore empty boxes.

**DRAWINGS (\`"d"\`, \`"dp"\`)**:
- First check question text for: \`draw\` (graph/transformation/curve/line/shape), \`sketch\` (graph/diagram/histogram), \`plot\` (graph/points/coordinates), \`complete\` (histogram/table/graph), \`construct\` (triangle/diagram/perpendicular), \`on the grid\`/\`coordinate grid\`. If matched, ALWAYS set \`"d":true\`, \`"c":"questionAnswer"\` even if faint.
- Also set \`"d":true\` for any hand-drawn shapes, curves, bars, or neat additions on printed grids (when unsure, assume student work). Ignore purely printed diagrams.
- Set \`"dp":[x,y,w,h]\` (integer % 0–100 covering axes/drawing/labels, or the blank grid box if faint).

**OUTPUT FORMAT (COMPACT MINIFIED JSON, NO MARKDOWN/INDENTATION)**:
Omit empty \`w\`/\`sq\`, omit \`d\` if false, omit \`rot\` if 0. Keys: \`c\` category, \`rot\` 90|180|270, \`qs\` questions ([] if metadata), \`qn\` printed number or \`"none"\`, \`pt\` flattened part (\`"a"\`,\`"ai"\`,\`"5.1"\`), \`t\` printed text incl. marks \`(2)\`/\`[3 marks]\`, \`d\` true if drawing, \`dp\` \`[x,y,w,h]\`, \`w\` \`[["line",x,y,w,h]]\`, \`sq\` sub-questions, \`og\` optional-choice groups ONLY when stated (e.g. \`[{"qs":["6","7"],"ch":1}]\`).

{"pages":[{"c":"questionAnswer","qs":[{"qn":"none","t":"On the grid, draw y = 2x + 1 (2)","d":true,"dp":[10,40,80,45],"w":[["Table: x=0, y=1",10,86,40,5]],"sq":[{"pt":"a","t":"Find x (1)","w":[["x = 4",50,63,40,3]]}]}]}]}

**JSON RULES**: Double-escape LaTeX (\`"\\\\frac"\`, \`"\\\\sqrt"\`, \`"\\\\pi"\`; never triple \`"\\\\\\"\` or lone \`"\\"\`); NO consecutive/escaped underscores (\`"____"\`, \`"\\_\\_"\`); NO raw newlines (use \`"\\n"\`); valid closed JSON.`;
