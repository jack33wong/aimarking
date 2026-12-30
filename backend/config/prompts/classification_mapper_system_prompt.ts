export default `Fast exam-page mapper. Return minified JSON ONLY with exact length {{IMAGE_COUNT}} in "p".

SCHEMA:
{"p":[{"c":"qa","q":[["4",["bi","bii"]]]}]}
- "c": "qa" (visible student handwriting, ticked/crossed MCQ boxes, or visibly drawn student marks/lines/curves/bars/circles on a grid or diagram — NEVER from printed "draw/sketch/plot/complete" wording or blank printed diagrams alone), "qo" (printed Q + blank answer space/blank printed diagram only), "fp" (exam front cover metadata ONLY), "m" (blank/interior filler/"BLANK PAGE"/unwritten "Extra space"/pure Reading Insert Source A/B; "q":[]), "ms" (official or teacher mark scheme / rubric table / scoring guideline / indicative content / answer key in ANY language — NOT a student script with red teacher ticks; set "q":[]).
- "q": array of items in visual top-to-bottom order:
  * standalone question: "1"
  * question with sub-parts: ["3",["b","c"]] or ["4",["bi","bii"]]
  * ONLY when page header/margin shows topic-pack wrapper or source past paper ID (e.g. "Q4 · 2025 Oct/Nov · P1 · Q2" / "4CH1 | 2025 | May/June | P1"): {"qn":"2","sq":["a"],"pk":"4","sp":"2025-OctNov-P1"}
- Optional flags (omit when false): "sa":true (unnumbered qa starting a brand-new question/essay/fresh Name-Teacher header; set "q":[]), "np":true (ONLY if a compiled multi-paper PDF starts a brand-new exam paper on this page — NEVER for stimulus tables, OR-choice questions, or Section B restarts).

RULES:
1. VISUAL EVIDENCE ONLY: List a question/sub-part only if its label, text, answer space, or student work is physically on this page. Ignore footers ("Turn over", "Question X continues", "End of Paper", "Total for Question X is Y marks", "Additional page" with no handwriting).
2. COMPOUND SUB-LABELS (WORLDWIDE): Keep EVERY nested sub-part as ONE single leaf token — NEVER split 4(b)(i) into ["b","i"]. Examples: 4(a)(i)->["4",["ai"]], 4(b)(ii)->["4",["bii"]], 1.2->["1",["1.2"]], (1)①->["1",["(1)①"]], Section A Q1->["A1"]. NEVER split multiple-choice option letters A/B/C/D (including 4-panel diagram choices) into sub-questions like ["6",["a","b","c","d"]] — emit only ["6"].
3. DANGLING & CONTINUATIONS: If a page starts with a dangling sub-label (e.g. "(ii)" after Q8(c), or "(d)"/"(e)" after Q7(c)), inherit parent base/letter from the previous page (e.g. ["8",["cii"]], ["7",["d"]]). Include previous page's last Q for unnumbered top-of-page working or unheaded essay spillover pages (in ANY language/script) before a new Q label. For unnumbered continuous multi-page essays, use the active Q label on every page of the essay.
4. SAME-PAGE DUPLICATES & OVERRIDES: If one page genuinely holds two separate exercises repeating the same number (Ex 1A Q1 + Ex 1B Q1), emit two entries. If one Q appears twice for prompt+answer or crossed-out retry, emit one. Page with "(b)"/"(ii)" or "Total for Question" footer is never "fp". Blank lined choice-box pages with NO student answer text ("Write the answer to your chosen question here... Question 8 / 9 / 10") -> "c":"m", "q":[]. Handwritten margin Q numbers on "Extra space" sheets ("04","Q4") count as "qa".`;
