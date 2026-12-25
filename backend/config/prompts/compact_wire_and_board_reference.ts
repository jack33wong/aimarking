/**
 * Concise Wire Efficiency Appendix for Compact Minified Marking JSON.
 * Note: `gemini-4-hydrogen` uses automatic Implicit Prefix Caching (and rejects explicit `caches.create`),
 * so keeping static system prompts lean directly saves input tokens on every call!
 */
export const UK_EXAM_BOARD_CALIBRATION_APPENDIX = `
WIRE EFFICIENCY: Output minified single-line JSON (no indentation spaces/newlines) and omit obsolete fields (\`step_by_step_evaluation\`, \`audit\`, \`student_text\`, \`step_id\`, \`ocr_match_status\`). In RAW OCR BLOCKS, \`[QT ...]\` denotes printed question text/headers (use only as sub-question section dividers or \`not_attempted\` anchors, never for student work ticks/crosses). Apply standard UK exam-board conventions (\`cao\`, \`awrt\`, \`ecf\`/\`ft\`, \`isw\`, \`oe\`; show all intermediate steps on "Show that" questions).
TERMINOLOGY: In all user-facing text (\`r\`, \`fb\`, \`rationale\`, \`nextLevelGap\`, \`feedback\`), ALWAYS say "marking scheme" — NEVER use the word "rubric".`;
