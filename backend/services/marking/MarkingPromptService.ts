import { normalizeLatexDelimiters, normalizeSubQuestionPart } from '../../utils/TextNormalizationUtils.js';
import type { NormalizedMarkingScheme } from '../../types/marking.js';
import type { SubjectFamily } from '../../config/subjectProfiles.js';

import { isSystemGeneratedCustomText, type UserInstructionProfile } from './MarkingScopeUtils.js';

export interface StudentInstructionOptions {
    isMultiPaperDeferred?: boolean;
    markedFileName?: string;
    profile?: UserInstructionProfile | null;
}

export interface SanitizedStudentInstruction {
    sanitizedText: string;
    extractedBudgets: string[];
    strippedScoreSheet: boolean;
}

/**
 * Detects and strips pasted pre-graded score lists (e.g. "Q1: 9/10 ... Total: 78/100")
 * so awarded scores and per-student deduction notes cannot anchor the marking LLM onto
 * the wrong student's booklet. Preserves only max-mark budgets and non-score requests.
 */
export function sanitizeStudentInstructionText(
    customText: string,
    opts?: StudentInstructionOptions
): SanitizedStudentInstruction {
    const raw = String(customText || '').trim();
    if (!raw) {
        return { sanitizedText: '', extractedBudgets: [], strippedScoreSheet: false };
    }

    const scorePairRegex = /\b(?:q|question)\s*(\d{1,2})\s*[:\-]\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/gi;
    const totalRegex = /\btotal\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/i;
    const scoreMatches = Array.from(raw.matchAll(scorePairRegex));
    const hasTotal = totalRegex.test(raw);
    const isScoreSheet = scoreMatches.length >= 3 || (scoreMatches.length >= 2 && hasTotal);

    const extractBudgets = (matches: RegExpMatchArray[]): string[] => {
        const seen = new Set<string>();
        const budgets: string[] = [];
        for (const m of matches) {
            const qNum = m[1];
            const maxMarks = m[3];
            const key = `Q${qNum}`;
            if (!seen.has(key) && Number(maxMarks) > 0) {
                seen.add(key);
                budgets.push(`Q${qNum}: max ${maxMarks}`);
            }
        }
        return budgets;
    };

    if (isScoreSheet) {
        const extractedBudgets = extractBudgets(scoreMatches);
        const lines = raw.split(/\r?\n/);
        const keptLines: string[] = [];
        for (const line of lines) {
            const trimmedLine = line.trim();
            if (!trimmedLine) continue;
            if (/^\s*(?:q|question)\s*\d{1,2}\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+/i.test(trimmedLine)) {
                // Handle single-line flattened score sheet followed by non-score instructions after "Total: X/Y"
                const afterTotalMatch = trimmedLine.match(/\btotal\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s+(.*)$/i);
                if (afterTotalMatch && afterTotalMatch[1].trim()) {
                    keptLines.push(afterTotalMatch[1].trim());
                }
                continue;
            }
            if (/^\s*total\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/i.test(trimmedLine)) {
                const afterTotal = trimmedLine.replace(/^\s*total\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*/i, '').trim();
                if (afterTotal) {
                    keptLines.push(afterTotal);
                }
                continue;
            }
            keptLines.push(trimmedLine);
        }

        const sanitizedText = keptLines
            .join(' ')
            .replace(/\b(?:q|question)\s*\d{1,2}\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?[^;\n]*/gi, '')
            .replace(/\btotal\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/gi, '')
            .replace(/\s+/g, ' ')
            .trim();

        return {
            sanitizedText,
            extractedBudgets,
            strippedScoreSheet: true
        };
    }

    if (opts?.isMultiPaperDeferred) {
        const hasScoreOrNotSolved =
            /\b(?:q|question)\s*\d{1,2}\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+/i.test(raw) ||
            /\bnot\s+solved\b/i.test(raw);
        if (hasScoreOrNotSolved) {
            const stem = String(opts.markedFileName || '')
                .replace(/\.[^.]+$/, '')
                .toLowerCase();
            const stemTokens = stem.split(/[^a-z0-9]+/).filter(t => t.length >= 4);
            const rawLower = raw.toLowerCase();
            const mentionsMarkedFile = stemTokens.length > 0 && stemTokens.some(t => rawLower.includes(t));
            if (!mentionsMarkedFile) {
                const extractedBudgets = extractBudgets(scoreMatches);
                const stripped = raw
                    .split(/\r?\n/)
                    .filter(line => {
                        const t = line.trim();
                        if (!t) return false;
                        if (/\b(?:q|question)\s*\d{1,2}\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+/i.test(t)) return false;
                        if (/\bnot\s+solved\b/i.test(t)) return false;
                        return true;
                    })
                    .join(' ')
                    .replace(/\b(?:q|question)\s*\d{1,2}\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?[^;\n]*/gi, '')
                    .replace(/\btotal\s*[:\-]\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/gi, '')
                    .replace(/\bnot\s+solved\b/gi, '')
                    .replace(/\s+/g, ' ')
                    .trim();
                return {
                    sanitizedText: stripped,
                    extractedBudgets,
                    strippedScoreSheet: true
                };
            }
        }
    }

    return {
        sanitizedText: raw.replace(/\s+/g, ' '),
        extractedBudgets: [],
        strippedScoreSheet: false
    };
}

/**
 * Service dedicated to constructing prompts for the AI marking process.
 */
export class MarkingPromptService {
    /**
     * Formats an optional student submission note (`customText`) into a concise,
     * safe prompt section so grading requests (e.g. "mark strictly", "focus on units")
     * are actually respected during per-question marking while preventing prompt-anchoring
     * on pasted pre-graded score lists.
     * Returns empty string for empty text or system-generated upload placeholders.
     */
    public static formatStudentInstruction(customText?: string, opts?: StudentInstructionOptions): string {
        const trimmed = (customText || '').trim();
        if (!trimmed || isSystemGeneratedCustomText(trimmed)) return '';

        const { sanitizedText, extractedBudgets, strippedScoreSheet } = sanitizeStudentInstructionText(trimmed, opts);
        if (strippedScoreSheet) {
            console.log(
                `🛡️ [PROMPT-ANCHOR-GUARD] Stripped pasted pre-graded score sheet from STUDENT INSTRUCTION (kept ${extractedBudgets.length} max-mark budget(s)).`
            );
        }
        const profile = opts?.profile;
        if (!sanitizedText && extractedBudgets.length === 0 && !profile?.customRubricText && !profile?.strictness && !profile?.responseLanguage && !profile?.detailLevel && !profile?.ignoreTeacherMarkings && !(profile?.focusAreas && profile.focusAreas.length > 0)) {
            return '';
        }

        const hasPastedExtract = Boolean(profile?.pastedReferenceMaterial) || /\b(?:extract|source|passage)\s+[A-Z0-9]\b/i.test(sanitizedText);
        const textCap = hasPastedExtract ? 6000 : 1500;
        const lines: string[] = [`\n\n## MANDATORY USER INSTRUCTIONS (FOLLOW STRICTLY)`];
        if (profile?.pastedReferenceMaterial) {
            const instrOnly = (profile.gradingInstructions || '').trim();
            if (instrOnly) {
                lines.push(`The user explicitly requested the following instructions for this submission:`);
                lines.push(`"${instrOnly.slice(0, 2000)}"`);
            }
            lines.push(`\n## STUDENT-PROVIDED REFERENCE EXTRACTS / SOURCE MATERIAL`);
            lines.push(profile.pastedReferenceMaterial.slice(0, 6000));
        } else if (sanitizedText) {
            const safeText = sanitizedText.length > textCap ? `${sanitizedText.slice(0, textCap).trimEnd()}…` : sanitizedText;
            lines.push(`The user explicitly requested the following instructions for this submission:`);
            lines.push(`"${safeText}"`);
        }
        if (profile?.strictness === 'strict') {
            lines.push(`- **Strictness: STRICT** — Do NOT give benefit of the doubt on incomplete steps, missing units, non-standard forms, or imprecise reasoning; apply exact exam-board rigour.`);
        } else if (profile?.strictness === 'lenient') {
            lines.push(`- **Strictness: ENCOURAGING / LENIENT** — Credit valid mathematical/conceptual intent fairly where allowed by the marking scheme, with supportive feedback.`);
        }
        if (profile?.ignoreTeacherMarkings) {
            lines.push(`- **Ignore Existing Teacher Markings** — Completely disregard any handwritten teacher ticks, crosses, red/green ink, scores, or margin notes on the page; grade only the student's own work.`);
        }
        if (profile?.focusAreas && profile.focusAreas.length > 0) {
            lines.push(`- **Required Focus Areas**: ${profile.focusAreas.join(', ')}.`);
        }
        if (profile?.responseLanguage) {
            lines.push(`- **Response Language: ${profile.responseLanguage}** — Write ALL feedback, reasoning, and summaries in ${profile.responseLanguage} (override default English-only wording, keeping mathematical notation and mark codes like M1/A1 intact).`);
        }
        if (profile?.detailLevel === 'detailed' || profile?.detailLevel === 'step_by_step') {
            lines.push(`- **Detail Level: ${profile.detailLevel === 'step_by_step' ? 'STEP-BY-STEP' : 'DETAILED'}** — Override default short-reasoning word caps and provide thorough, clear explanations for each mark awarded or lost.`);
        } else if (profile?.detailLevel === 'concise') {
            lines.push(`- **Detail Level: CONCISE** — Keep feedback crisp and direct.`);
        } else if (profile?.detailLevel === 'hints_only') {
            lines.push(`- **Detail Level: HINTS ONLY** — Guide with targeted hints rather than revealing full worked solutions.`);
        }
        if (profile?.customRubricText) {
            lines.push(`- **User-Provided Marking Scheme Criteria (treat as primary grading criteria)**:\n  ${profile.customRubricText.slice(0, 1500)}`);
        }
        if (extractedBudgets.length > 0) {
            lines.push(
                `- Reported maximum marks per question (budgets ONLY — NOT awarded scores): ${extractedBudgets.join(', ')}.`
            );
        }
        lines.push(
            `- Follow EVERY requirement above (strictness, focus areas, language, detail level, ignoring teacher ink, handwriting clarifications, and custom marking scheme criteria) while obeying the \`[MAX SCORE]\` budget and JSON output schema.`
        );
        lines.push(
            `- NEVER copy awarded scores, error lists, or "not solved" verdicts from pasted score sheets — grade every question strictly and independently from the attached image and OCR evidence.`
        );
        lines.push(
            `- NEVER award marks to factually wrong definitions, incorrect concepts, or invalid diagrams just to match a score mentioned by the user.`
        );
        lines.push(
            `- NEVER mark a visibly attempted answer or drawn diagram as "not solved", and NEVER mark a student's answer wrong if it matches the correct answer.`
        );
        return lines.join('\n');
    }

    /**
     * Formats general marking guidance into a markdown block.
     */
    public static formatGeneralMarkingGuidance(guidance: any): string {
        if (!guidance) return '';
        if (typeof guidance === 'string') return guidance;

        let formatted = '## GENERAL MARKING GUIDANCE\n';
        if (Array.isArray(guidance)) {
            guidance.forEach(item => {
                if (typeof item === 'string') {
                    formatted += `- ${item}\n`;
                } else if (item.scenario) {
                    formatted += `- ${item.scenario}${item.outcome ? `: ${item.outcome}` : ''}\n`;
                }
            });
        } else if (typeof guidance === 'object') {
            Object.entries(guidance).forEach(([key, value]) => {
                formatted += `- **${key}**: ${value}\n`;
            });
        }

        formatted += '\n';
        return formatted;
    }

    /**
     * Formats official chief examiner reports into clean, human-readable plain text/markdown.
     * Replaces raw JSON.stringify with structured sections and bullet points.
     */
    public static formatExaminerReport(report: any): string {
        if (!report) return '';
        if (typeof report === 'string') return report.trim();
        if (typeof report !== 'object') return String(report);

        const lines: string[] = [];

        // Question header if present
        const qNum = report.questionNumber;
        const maxM = report.maxMarks;
        const aos = Array.isArray(report.assessmentObjectives) ? report.assessmentObjectives.join(', ') : report.assessmentObjectives;
        if (qNum || maxM || aos) {
            const metaParts: string[] = [];
            if (maxM) metaParts.push(`Max Marks: ${maxM}`);
            if (aos) metaParts.push(`AOs: ${aos}`);
            const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
            if (qNum) {
                lines.push(`### Question ${qNum} Insights${metaStr}`);
            }
        }

        // What Worked Well
        if (report.whatWorkedWell) {
            lines.push(`- **What Worked Well**:`);
            if (Array.isArray(report.whatWorkedWell)) {
                report.whatWorkedWell.forEach((item: any) => lines.push(`  * ${String(item).trim()}`));
            } else {
                lines.push(`  ${String(report.whatWorkedWell).trim()}`);
            }
        }

        // Common Pitfalls
        if (report.commonPitfalls) {
            lines.push(`- **Common Pitfalls**:`);
            if (Array.isArray(report.commonPitfalls)) {
                report.commonPitfalls.forEach((item: any) => lines.push(`  * ${String(item).trim()}`));
            } else {
                lines.push(`  ${String(report.commonPitfalls).trim()}`);
            }
        }

        // Level Separators
        const separators = report.level3To4Separators || report.levelSeparators || report.whatSeparatesLevels;
        if (separators) {
            const title = report.level3To4Separators ? 'Level 3 to Level 4 Separators' : 'Level Separators / Key Distinctions';
            lines.push(`- **${title}**:`);
            if (Array.isArray(separators)) {
                separators.forEach((item: any) => lines.push(`  * ${String(item).trim()}`));
            } else {
                lines.push(`  ${String(separators).trim()}`);
            }
        }

        // Generic fallback for other fields
        const knownKeys = new Set([
            'questionNumber', 'maxMarks', 'assessmentObjectives',
            'whatWorkedWell', 'commonPitfalls',
            'level3To4Separators', 'levelSeparators', 'whatSeparatesLevels'
        ]);
        for (const [key, value] of Object.entries(report)) {
            if (!knownKeys.has(key) && value) {
                const formattedKey = key
                    .replace(/([A-Z])/g, ' $1')
                    .replace(/^./, str => str.toUpperCase())
                    .trim();
                if (Array.isArray(value)) {
                    lines.push(`- **${formattedKey}**:`);
                    value.forEach((item: any) => lines.push(`  * ${String(item).trim()}`));
                } else if (typeof value === 'string' || typeof value === 'number') {
                    lines.push(`- **${formattedKey}**: ${String(value).trim()}`);
                }
            }
        }

        return lines.join('\n').trim();
    }

    /**
     * Formats the marking scheme into a concise text-based format for the AI prompt.
     * Expects the scheme to be already normalized and expanded (e.g. by MarkingInstructionService).
     */
    public static formatMarkingSchemeForPrompt(
        normalizedScheme: NormalizedMarkingScheme,
        options?: {
            subjectFamily?: SubjectFamily;
            paperTitle?: string;
            subjectName?: string;
            examBoard?: string;
            qualification?: string;
            paradigm?: string;
            isMcq?: boolean;
            omitGenericInstructions?: boolean;
            omitOfficialInstructions?: boolean;
        }
    ): string {
        const hasGenericSignature = normalizedScheme.marks.some((m: any) =>
            String(m.answer).includes("undefined") || (m.mark && m.mark.startsWith('M') && !m.answer)
        );

        const subjectFamily = options?.subjectFamily;
        const isHumanitiesOrEnglish = subjectFamily === 'HUMANITIES_ESSAY' || subjectFamily === 'ENGLISH_WRITING';
        const isScienceOrGeneral = subjectFamily === 'SCIENCE_DATA' || subjectFamily === 'GENERAL';

        if (normalizedScheme.isGeneric || hasGenericSignature) {
            let genericHeader = `\n[GENERIC_GCSE_LOGIC]`;
            if (normalizedScheme.totalMarks && !(normalizedScheme as any).hasIncompleteSubQuestionBudgets) {
                genericHeader += ` [MAX SCORE: ${normalizedScheme.totalMarks}]`;
            }

            let subQBreakdown = '';
            const cleanSubKey = (k: string) => String(k || '').trim().replace(/^0+(?=\d)/, '');
            const subList = Array.isArray(normalizedScheme.subQuestionNumbers) && normalizedScheme.subQuestionNumbers.length > 0
                ? normalizedScheme.subQuestionNumbers
                    .map(cleanSubKey)
                    .filter(k => k && k !== String(normalizedScheme.questionNumber))
                : Object.keys(normalizedScheme.subQuestionMarks || {})
                    .map(cleanSubKey)
                    .filter(k => k && k !== String(normalizedScheme.questionNumber));

            const uniqueSubs = Array.from(new Set(subList)).sort((a, b) =>
                a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
            );

            if (uniqueSubs.length > 0) {
                subQBreakdown = '\n[SUB-QUESTION BUDGETS]\n' + uniqueSubs.map(sq => {
                    const suffix = sq.replace(/^\d+/, '');
                    const dotStripped = suffix.replace(/^\./, '');
                    const maxS = normalizedScheme.subQuestionMaxScores?.[sq] ??
                        normalizedScheme.subQuestionMaxScores?.[suffix] ??
                        normalizedScheme.subQuestionMaxScores?.[dotStripped];
                    return maxS && maxS > 0
                        ? `[${sq}] [MAX SCORE: ${maxS}]`
                        : `[${sq}] — Read "[ X marks ]" from RAW OCR BLOCKS / image.`;
                }).join('\n') + '\n';
            }

            const formatDocumentContextLine = (): string => {
                const contextHints = [
                    options?.examBoard,
                    options?.qualification,
                    options?.subjectName,
                    options?.paperTitle
                ]
                    .map(v => String(v || '').trim())
                    .filter(v => v && !/^(custom|n\/a|unknown|uploaded|general subject)$/i.test(v));
                return contextHints.length > 0
                    ? `\n> [DOCUMENT CONTEXT]: ${contextHints.join(' | ')}`
                    : '';
            };

            const isExplicitPointBasedOrMcq =
                options?.isMcq === true ||
                options?.paradigm === 'POINT_BASED' ||
                (normalizedScheme.totalMarks === 1 && uniqueSubs.length === 0);

            if (isHumanitiesOrEnglish && isExplicitPointBasedOrMcq) {
                const docContextLine = formatDocumentContextLine();
                if (options?.omitGenericInstructions) {
                    return `\n${genericHeader} [PARADIGM: POINT_BASED]${docContextLine}\n${subQBreakdown}`;
                }
                return `
${genericHeader} [PARADIGM: POINT_BASED]${docContextLine}
> [INSTRUCTION]: CHIEF EXAMINER — Generic Point-Based / MCQ Rubric Mode (no official scheme attached).
> 1. **SOLVE INDEPENDENTLY FIRST (NO CONFIRMATION BIAS)**: Carefully read the full question stem, any shared table/diagram context, and ALL options (A–D) directly before checking the student's choice. Pay strict attention to exact qualifiers and syllabus traps (e.g. "all units of resources" vs "same quantity of resources", implicit/opportunity costs, short-run vs long-run, nominal vs real).
> 2. **NATIVE POINT-BASED SCORING (NO ESSAY BANDS OR MATHS CODES)**: Use native \`"+1"\` ticks and \`"0"\` crosses (do NOT emit Maths \`B1\`/\`M1\`/\`A1\` codes or Level-of-Response essay bands). For MCQs, award \`"+1"\` only if the single correct option is clearly selected; award \`"0"\` if wrong, blank/uncircled, or multiple options are selected.
> 3. **CONCISE ANCHORED FEEDBACK**: Anchor a single tick or cross on the student's selected option or final line and keep \`reasoning\` concise (≤ 12 words, stating the correct answer when wrong).
> 4. **IGNORE TEACHER MARGIN COMMENTS**: Ignore any handwritten teacher marks/comments on the page; grade only the student's own work.
${subQBreakdown}`;
            }

            if (isHumanitiesOrEnglish) {
                const docContextLine = formatDocumentContextLine();
                if (options?.omitGenericInstructions) {
                    return `\n${genericHeader} [PARADIGM: LEVEL_OF_RESPONSE]${docContextLine}\n${subQBreakdown}`;
                }

                const subjectTitleHaystack = `${options?.subjectName || ''} ${options?.paperTitle || ''}`;
                const isHistorySubject = /\bhistory\b|0470/i.test(subjectTitleHaystack);
                const isEnglishOrLitSubject =
                    subjectFamily === 'ENGLISH_WRITING' || /\benglish|literature\b/i.test(subjectTitleHaystack);

                const tariffExampleLine = isHistorySubject
                    ? `For example: Cambridge IGCSE History (0470) Coursework = **40 marks** across 5 levels assessing **AO1 (knowledge) + AO2 (argument/significance) ONLY** (do NOT reward AO3 source-reliability evaluation as a separate coursework AO); GCSE History essays = 12–16 marks (+ SPaG if applicable). `
                    : isEnglishOrLitSubject
                        ? `For example: IGCSE/GCSE Literature essays = 20–30 marks (+ AO4 SPaG where applicable). `
                        : '';
                const flawExamples = isHistorySubject
                    ? `factual/historiographical slips (e.g. accepting contested/forged sources at face value), uncritiqued provenance, off-AO filler, missing comparative weighing, or over-generalized causal leaps`
                    : `factual/conceptual slips, off-AO filler, missing comparative weighing/evaluation, unsupported assertions, or over-generalized causal leaps`;
                const evidenceRule = isEnglishOrLitSubject
                    ? `> 4. **EVIDENCE-GROUNDED FEEDBACK (NO HALLUCINATED DEVICES)**: Only credit literary devices, terminology, or concepts that the student actually wrote in their response—never claim they identified a technique (e.g. personification) they did not mention.`
                    : `> 4. **EVIDENCE-GROUNDED FEEDBACK (NO HALLUCINATED POINTS)**: Only credit terminology, concepts, data references, or arguments that the student actually wrote in their response—never claim they included evidence or analysis they did not mention.`;

                return `
${genericHeader} [PARADIGM: LEVEL_OF_RESPONSE]${docContextLine}
> [INSTRUCTION]: CHIEF EXAMINER — Generic Essay / Level-of-Response Rubric Mode (no official scheme attached).
> 1. **USE EXAM-BOARD LEVEL DESCRIPTORS & AUTHENTIC TARIFF**: Apply the authentic Level-of-Response band descriptors, Assessment Objectives, and mark total for the detected subject and qualification/task (check \`[DOCUMENT CONTEXT]\`, question header, footnotes, and student request). ${tariffExampleLine}If \`[MAX SCORE]\` is not printed, determine the authentic tariff for that exact qualification/task—never default blindly to 20.
> 2. **STRICT ANTI-INFLATION & CEILING DISCIPLINE**: Do NOT award 100% (full marks) or leave \`flaws: []\` merely because an essay is fluent and neatly structured. Full top-band marks require sustained analytical evaluation, explicit comparative weighing against rival factors/interpretations, and accurate subject evidence. Actively flag any ${flawExamples} with \`[Flaw]\` / \`Gap\` markers and place the response realistically in the matching band.
> 3. **NATIVE QUALITATIVE ANNOTATIONS (NO MATHS CODES)**: Do NOT emit \`B1\`/\`M1\`/\`A1\` codes. Use Gate 4 \`rubricEvaluation\` (\`SINGLE_AO_LOR\` or \`DUAL_AO_LOR\`), plain-English band tags (\`"L1 Reference"\`, \`"L3 Analysis"\`, \`"L4 Evaluation"\`), orange \`"[Flaw]"\` / \`"[SPaG]"\` circles on specific weaknesses, and a single final holistic stamp (e.g. \`"10/14 · L3"\`).
${evidenceRule}
> 5. **RESPECT BUDGETS & SHORT PARTS**: Honour \`[MAX SCORE]\` (or the mark total specified in the prompt/student request). If any sub-question is a short point-based question, use native \`"+1"\` / \`"0"\` notation per Gate 5.
> 6. **IGNORE TEACHER MARGIN COMMENTS**: If the script already has handwritten teacher feedback (e.g. margin notes like "waffley!", "for what purpose?", "Good", or "WWW / EBI" summaries), do NOT treat those notes as student prose or anchor \`[Flaw]\` circles on them—anchor all annotations strictly on the student's own lines.
${subQBreakdown}`;
            }

            if (isScienceOrGeneral) {
                const docContextLine = formatDocumentContextLine();
                if (options?.omitGenericInstructions) {
                    return `\n${genericHeader} [PARADIGM: DYNAMIC_MIXED]${docContextLine}\n${subQBreakdown}`;
                }
                const isScienceData = subjectFamily === 'SCIENCE_DATA';
                const calculationRule = isScienceData
                    ? `   - **Calculations / Numerical / Unit-Conversion Parts**: Use Gate 3 \`CALCULATION_STEP\` (\`M1\`/\`A1\`/\`B1\`). Never silently auto-correct written units or final expressions; on "Show that" questions verify an unrounded intermediate value to at least 1 extra significant figure before rounding, and flag unit slips explicitly in \`reasoning\` (e.g. \`m s⁻¹\` instead of \`m s⁻²\`).`
                    : `   - **Numerical / Formula Parts (if any)**: Award step-by-step \`"+1"\` / \`"0"\` marks for valid method and final accuracy; do NOT invent Maths \`B1\`/\`M1\`/\`A1\` codes unless explicitly printed on the paper.`;

                return `
${genericHeader} [PARADIGM: DYNAMIC_MIXED]${docContextLine}
> [INSTRUCTION]: CHIEF EXAMINER — Generic Subject Rubric Mode (no official scheme attached).
> 1. **DYNAMIC PER-QUESTION PARADIGM ROUTING (GATE 1)**: Choose the authentic exam-board paradigm for EACH question/sub-question:
>    - **Extended / 6+ Mark Responses** (e.g. 6-mark Science "Evaluate", "Compare", "Explain", "Plan an investigation" or extended essays): Use Gate 4 **\`LEVEL_OF_RESPONSE\`** (\`rubricEvaluation\` for standalone questions, \`subQuestionRubrics\` for composite sub-questions). Apply realistic band descriptors, plain-English band tags (\`"L2 Explanation"\`, \`"L3 Evaluation"\`), orange \`"[Flaw]"\` circles for scientific/factual errors or missing links, and a single final holistic stamp (e.g. \`"4/6 · L2"\`). Do NOT emit Maths \`B1\`/\`M1\`/\`A1\` codes on Level-of-Response parts.
>    - **Short-Answer / Keyword / Definition / MCQ / Diagram Parts**: Use Gate 2 \`KEYWORD_POINT\` with native \`"+1"\` ticks and \`"0"\` crosses (do NOT emit Maths \`B1\`/\`M1\`/\`A1\` codes on non-calculation prose). Reject scientifically/factually invalid phrasing (e.g. "enzyme dies", "heat rises").
> ${calculationRule}
> 2. **RESPECT BUDGETS & SINGLE FINAL-LINE CROSS**: Honour \`[MAX SCORE]\` (or printed \`[ X marks ]\` / student request). Never exceed a sub-question's mark budget. For any 0-mark point-based part, anchor a single \`"0"\` (or \`A0\`/\`B0\` on calculations) cross on the final line and keep \`reasoning\` ≤ 8 words (≤ 55 chars).
> 3. **SOLVE INDEPENDENTLY FIRST (NO CONFIRMATION BIAS)**: For visual-diagram MCQs, explicitly verify the stem diagram's exact directions/values FIRST, then inspect EVERY option A–D individually (e.g. exact arrowhead orientation—tip-to-tail vs closed loop for vectors, resultant pointing from start tail to end tip, axis intercepts/gradients, circuit polarity) before checking the student's letter. For matching-line or labelled diagrams, trace each handwritten line/bracket/arrow pixel-by-pixel from start to end before judging it wrong.
> 4. **IGNORE TEACHER MARGIN COMMENTS**: If the script already has handwritten teacher feedback, do NOT treat those notes as student prose or anchor \`[Flaw]\` circles on them—anchor all annotations strictly on the student's own lines.
${subQBreakdown}`;
            }

            if (options?.omitGenericInstructions) {
                return `\n${genericHeader}\n${subQBreakdown}`;
            }

            return `
${genericHeader}
> [INSTRUCTION]: CHIEF EXAMINER — Generic Rubric Mode (no official scheme attached).
> 1. **MARK EVERY SUB-QUESTION**: Output \`B1\`/\`M1\`/\`A1\` or \`B0\`/\`M0\`/\`A0\` for EVERY attempted sub-question below. Never skip a part.
> 2. **RESPECT BUDGETS & MATCH TICK COUNT**: Do not exceed \`[MAX SCORE]\` (or printed \`[ X marks ]\`). If a part is worth N marks and earns full marks, emit N one-mark ticks (e.g. M1, M1, A1) across working lines.
> 3. **FINAL-LINE CROSS & CONCISE REASONING**: Anchor a single \`B0\`/\`A0\` cross on the final line of that part (do NOT emit multiple crosses like \`M0\` + \`A0\` on the same sub-question). Keep \`reasoning\` ≤ 8 words (≤ 55 chars), without leading \`[subQ]\` prefixes or duplicating \`; ans: <value>\` if already stated.
> 4. **SOLVE INDEPENDENTLY FIRST (NO CONFIRMATION BIAS)**: For visual-diagram MCQs, explicitly verify the stem diagram's exact directions/values FIRST, then inspect EVERY option A–D individually (e.g. exact arrowhead orientation—tip-to-tail vs closed loop for vectors, resultant pointing from start tail to end tip, axis intercepts/gradients, circuit polarity, top-vs-bottom symmetry) against every physical/factual constraint in the question stem before checking the student's letter. For matching-line or labelled diagrams, trace each handwritten line/bracket/arrow pixel-by-pixel from its exact starting box/point to its exact ending box/point (and verify which diagram depicts which phenomenon) before judging it wrong.
> 5. **VERIFY FINAL UNITS & SHOW-THAT RIGOUR**: Never silently auto-correct the student's written units or final expression. On "Show that" questions, verify that the student shows the unrounded intermediate value to at least 1 extra significant figure before rounding to the given target (note if omitted); if the student writes an incorrect unit (e.g. \`m s⁻¹\` instead of \`m s⁻²\`), note the unit slip explicitly in \`reasoning\` (and withhold \`A1\` only if the marking scheme penalizes wrong units).
${subQBreakdown}`;
        }

        let output = '';
        const anyScheme = normalizedScheme as any;
        const subMetaMap = anyScheme.subQuestionMetadata || {};
        const subGuidanceMap = anyScheme.subQuestionGuidanceMap || {};
        const hasSubQuestions = normalizedScheme.subQuestionMarks && Object.keys(normalizedScheme.subQuestionMarks).length > 0;

        const formatMarkLine = (m: any): string => {
            const notes = [m.comments, m.guidance]
                .filter((c: any) => typeof c === 'string' && c.trim() !== '' && c.trim() !== 'Auto-balanced')
                .join(' | ');
            let markLabel = String(m.mark || '').trim();
            // Never leak synthetic Maths "B1"/"B2" codes on Humanities/English schemes when AO or plain marks apply
            if (isHumanitiesOrEnglish && /^B(\d+)$/i.test(markLabel)) {
                const weight = parseInt(markLabel.slice(1), 10) || 1;
                const aoMatch = notes.match(/\bTarget:\s*(AO\d+(?::\d+)?)/i) || notes.match(/\b(AO\d+(?::\d+)?)\b/i);
                if (aoMatch) {
                    markLabel = weight > 1 ? `${aoMatch[1]} (${weight} marks)` : aoMatch[1];
                } else {
                    markLabel = weight === 1 ? '1 mark' : `${weight} marks`;
                }
            }
            const prefix = markLabel ? `- ${markLabel}: ` : '- ';
            return notes
                ? `${prefix}${m.answer} [Examiner Notes: ${notes}]\n`
                : `${prefix}${m.answer}\n`;
        };

        const formatGuidanceBlock = (guidanceList?: any[]): string => {
            if (!Array.isArray(guidanceList) || guidanceList.length === 0) return '';
            const lines = guidanceList
                .map((g: any) => {
                    if (typeof g === 'string') return g.trim();
                    if (g && typeof g === 'object' && g.scenario) {
                        const scenario = String(g.scenario).trim();
                        const outcome = g.outcome ? String(g.outcome).trim() : '';
                        return outcome ? `${scenario} -> ${outcome}` : scenario;
                    }
                    return '';
                })
                .filter((line: string) => line !== '');
            if (lines.length === 0) return '';
            return `  [Additional Examiner Guidance]:\n` + lines.map(l => `  * ${l}`).join('\n') + '\n';
        };

        const formatLevelsAndIndicative = (
            levels?: any[],
            indicativeContent?: any[],
            extra?: { indicativeStandard?: string; aoContentBullets?: any; dualAoBreakdown?: any }
        ): string => {
            let block = '';
            if (Array.isArray(levels) && levels.length > 0) {
                block += `  [LEVEL DESCRIPTORS]\n`;
                levels.forEach((lvl: any) => {
                    const label = lvl.level !== undefined ? `Level ${lvl.level}` : (lvl.label || 'Band');
                    const range = lvl.minMarks !== undefined && lvl.maxMarks !== undefined
                        ? (lvl.minMarks === lvl.maxMarks ? `${lvl.minMarks}` : `${lvl.minMarks}–${lvl.maxMarks}`)
                        : (Array.isArray(lvl.markRange) ? `${lvl.markRange[0]}–${lvl.markRange[1]}` : (lvl.markRange || lvl.marks || ''));
                    const descList = Array.isArray(lvl.descriptors)
                        ? lvl.descriptors
                        : (Array.isArray(lvl.skillsDescriptors) ? lvl.skillsDescriptors : []);
                    const desc = descList.length > 0
                        ? descList.join('; ')
                        : (lvl.descriptor || lvl.description || (lvl.label && lvl.label !== label ? lvl.label : ''));
                    block += `  * ${label}${range ? ` (${range} marks)` : ''}: ${desc}\n`;
                });
            }
            if (Array.isArray(indicativeContent) && indicativeContent.length > 0) {
                block += `  [INDICATIVE CONTENT]\n`;
                indicativeContent.forEach((pt: any) => {
                    block += `  * ${typeof pt === 'string' ? pt : JSON.stringify(pt)}\n`;
                });
            }
            if (extra?.indicativeStandard && String(extra.indicativeStandard).trim()) {
                block += `  [INDICATIVE STANDARD]\n  * ${String(extra.indicativeStandard).trim()}\n`;
            }
            if (Array.isArray(extra?.aoContentBullets) && extra.aoContentBullets.length > 0) {
                block += `  [AO CONTENT BULLETS]\n`;
                extra.aoContentBullets.forEach((pt: any) => {
                    block += `  * ${typeof pt === 'string' ? pt : JSON.stringify(pt)}\n`;
                });
            }
            if (extra?.dualAoBreakdown && typeof extra.dualAoBreakdown === 'object') {
                const entries = Object.entries(extra.dualAoBreakdown).filter(([, v]) => v !== undefined && v !== null);
                if (entries.length > 0) {
                    block += `  [AO BREAKDOWN]\n`;
                    entries.forEach(([k, v]) => {
                        block += `  * ${k}: ${typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v)}\n`;
                    });
                }
            }
            return block;
        };

        const formatSpagRubric = (spagMax: number): string => {
            let block = `  [SPaG RUBRIC (Separate ${spagMax} marks)]\n`;
            if (spagMax === 3) {
                block += `  * High performance (2-3 marks): Spell and punctuate with consistent accuracy; use rules of grammar with effective control of meaning; use a wide range of specialist terms as appropriate.\n`;
                block += `  * Intermediate performance (1-2 marks): Spell and punctuate with considerable accuracy; use rules of grammar with general control of meaning; use a good range of specialist terms.\n`;
                block += `  * Threshold performance (1 mark): Spell and punctuate with reasonable accuracy; use rules of grammar with some control of meaning; use a limited range of specialist terms.\n`;
                block += `  * 0 marks: Nothing worthy of credit or does not reach threshold standard.\n`;
            } else if (spagMax === 4) {
                block += `  * High performance (4 marks): Spell and punctuate with consistent accuracy; use rules of grammar with effective control of meaning; use a wide range of specialist terms as appropriate.\n`;
                block += `  * Intermediate performance (2-3 marks): Spell and punctuate with considerable accuracy; use rules of grammar with general control of meaning; use a good range of specialist terms.\n`;
                block += `  * Threshold performance (1 mark): Spell and punctuate with reasonable accuracy; use rules of grammar with some control of meaning; use a limited range of specialist terms.\n`;
                block += `  * 0 marks: Nothing worthy of credit or does not reach threshold standard.\n`;
            } else {
                block += `  * Award 0-${spagMax} marks separately for spelling, punctuation, grammar, and accurate use of specialist terminology.\n`;
            }
            return block;
        };

        if (hasSubQuestions) {
            const cleanSubKey = (k: string) => String(k || '').trim().replace(/^0+(?=\d)/, '');
            const subQuestions = Object.keys(normalizedScheme.subQuestionMarks!).sort((a, b) =>
                cleanSubKey(a).localeCompare(cleanSubKey(b), undefined, { numeric: true, sensitivity: 'base' })
            );
            for (const subQ of subQuestions) {
                const displaySubQ = cleanSubKey(subQ);
                const rawSubEntry = normalizedScheme.subQuestionMarks![subQ] as any;
                let marks = rawSubEntry;
                if (!Array.isArray(marks) && marks?.marks) marks = marks.marks;

                const subLabel = displaySubQ.replace(/^\d+/, '');
                const normalizedSubLabel = normalizeSubQuestionPart(subLabel);

                const maxScore = (normalizedScheme.subQuestionMaxScores ?
                    (normalizedScheme.subQuestionMaxScores[subQ] ??
                        normalizedScheme.subQuestionMaxScores[displaySubQ] ??
                        normalizedScheme.subQuestionMaxScores[subLabel] ??
                        normalizedScheme.subQuestionMaxScores[normalizedSubLabel]) : undefined)
                    || normalizedScheme.totalMarks || normalizedScheme.parentQuestionMarks;

                const subMeta = subMetaMap[subQ] || subMetaMap[displaySubQ] || subMetaMap[subLabel] || {};
                const subGuidance =
                    subGuidanceMap[subQ] ||
                    subGuidanceMap[displaySubQ] ||
                    subGuidanceMap[subLabel] ||
                    (!Array.isArray(rawSubEntry) && rawSubEntry?.guidance ? rawSubEntry.guidance : undefined) ||
                    subMeta.guidance;

                const isSingleSelfKey =
                    subQuestions.length === 1 &&
                    cleanSubKey(subQuestions[0]) === cleanSubKey(String(normalizedScheme.questionNumber || ''));
                const topLevels = anyScheme.levels || anyScheme.levelDescriptors || anyScheme.bands;
                const effectiveSubLevels = (Array.isArray(subMeta.levels) && subMeta.levels.length > 0)
                    ? subMeta.levels
                    : (isSingleSelfKey ? topLevels : undefined);
                const effectiveSubIndicative = subMeta.indicativeContent || (isSingleSelfKey ? anyScheme.indicativeContent : undefined);
                const effectiveSubParadigm = subMeta.paradigm || (isSingleSelfKey ? anyScheme.paradigm : undefined);
                const effectiveSubGuidance = subGuidance || (isSingleSelfKey ? anyScheme.guidance : undefined);
                const effectiveSubExtra = {
                    indicativeStandard: subMeta.indicativeStandard || (isSingleSelfKey ? anyScheme.indicativeStandard : undefined),
                    aoContentBullets: subMeta.aoContentBullets || (isSingleSelfKey ? anyScheme.aoContentBullets : undefined),
                    dualAoBreakdown: subMeta.dualAoBreakdown || (isSingleSelfKey ? anyScheme.dualAoBreakdown : undefined),
                };

                output += `[${displaySubQ}]`;
                const spagMax = Number(subMeta.spagMaxMarks || (!Array.isArray(rawSubEntry) ? rawSubEntry?.spagMaxMarks : 0) || 0);
                const contentMax = Number(subMeta.contentMaxMarks || (!Array.isArray(rawSubEntry) ? rawSubEntry?.contentMaxMarks : 0) || 0);
                if (maxScore && spagMax > 0 && contentMax > 0) {
                    output += ` [MAX SCORE: ${maxScore} (Content: ${contentMax} + SPaG: ${spagMax})]`;
                } else if (maxScore) {
                    output += ` [MAX SCORE: ${maxScore}]`;
                }
                if (effectiveSubParadigm) output += ` [PARADIGM: ${effectiveSubParadigm}]`;
                output += '\n';

                const hasLevels = Array.isArray(effectiveSubLevels) && effectiveSubLevels.length > 0;
                if (
                    hasLevels ||
                    effectiveSubIndicative ||
                    effectiveSubExtra.indicativeStandard ||
                    (Array.isArray(effectiveSubExtra.aoContentBullets) && effectiveSubExtra.aoContentBullets.length > 0) ||
                    effectiveSubExtra.dualAoBreakdown
                ) {
                    output += formatLevelsAndIndicative(effectiveSubLevels, effectiveSubIndicative, effectiveSubExtra);
                }

                if (spagMax > 0) {
                    output += formatSpagRubric(spagMax);
                }

                if (Array.isArray(marks)) {
                    const substantiveMarks = hasLevels
                        ? marks.filter((m: any) => {
                            const mk = String(m?.mark || '').trim();
                            const ans = String(m?.answer || '').trim();
                            return !(
                                /^level\s+of\s+response$/i.test(mk) ||
                                /^holistic\s+rubric\s+band\s+assessment$/i.test(ans)
                            );
                        })
                        : marks;
                    if (substantiveMarks.length > 0) {
                        if (hasLevels) output += `  [MARK POINTS / AO BREAKDOWN]\n`;
                        substantiveMarks.forEach((m: any) => {
                            output += formatMarkLine(m);
                        });
                    }
                }

                if (effectiveSubGuidance) {
                    output += formatGuidanceBlock(effectiveSubGuidance);
                }

                output += '\n';
            }
        } else {
            const standaloneSpagMax = Number(anyScheme.spagMaxMarks || 0);
            const standaloneContentMax = Number(anyScheme.contentMaxMarks || 0);
            output += `[${normalizedScheme.questionNumber}]`;
            if (normalizedScheme.totalMarks && standaloneSpagMax > 0 && standaloneContentMax > 0) {
                output += ` [MAX SCORE: ${normalizedScheme.totalMarks} (Content: ${standaloneContentMax} + SPaG: ${standaloneSpagMax})]`;
            } else if (normalizedScheme.totalMarks) {
                output += ` [MAX SCORE: ${normalizedScheme.totalMarks}]`;
            }
            if (anyScheme.paradigm) output += ` [PARADIGM: ${anyScheme.paradigm}]`;
            output += '\n';

            const standaloneLevels = anyScheme.levels || anyScheme.levelDescriptors || anyScheme.bands;
            const hasStandaloneLevels = Array.isArray(standaloneLevels) && standaloneLevels.length > 0;
            const standaloneExtra = {
                indicativeStandard: anyScheme.indicativeStandard,
                aoContentBullets: anyScheme.aoContentBullets,
                dualAoBreakdown: anyScheme.dualAoBreakdown,
            };
            if (
                hasStandaloneLevels ||
                anyScheme.indicativeContent ||
                standaloneExtra.indicativeStandard ||
                (Array.isArray(standaloneExtra.aoContentBullets) && standaloneExtra.aoContentBullets.length > 0) ||
                standaloneExtra.dualAoBreakdown
            ) {
                output += formatLevelsAndIndicative(standaloneLevels, anyScheme.indicativeContent, standaloneExtra);
            }

            if (standaloneSpagMax > 0) {
                output += formatSpagRubric(standaloneSpagMax);
            }

            if (Array.isArray(normalizedScheme.marks)) {
                const substantiveMarks = hasStandaloneLevels
                    ? normalizedScheme.marks.filter((m: any) => {
                        const mk = String(m?.mark || '').trim();
                        const ans = String(m?.answer || '').trim();
                        return !(
                            /^level\s+of\s+response$/i.test(mk) ||
                            /^holistic\s+rubric\s+band\s+assessment$/i.test(ans)
                        );
                    })
                    : normalizedScheme.marks;
                if (substantiveMarks.length > 0) {
                    if (hasStandaloneLevels) output += `  [MARK POINTS / AO BREAKDOWN]\n`;
                    substantiveMarks.forEach((m: any) => {
                        output += formatMarkLine(m);
                    });
                }
            }

            if (anyScheme.guidance) {
                output += formatGuidanceBlock(anyScheme.guidance);
            }
        }

        if (normalizedScheme.questionLevelAnswer) {
            output += `\nFINAL ANSWER: ${normalizedScheme.questionLevelAnswer}\n`;
        }

        // Check if this scheme contains Method (M) or Process (P) marks
        const hasProcessOrMethodMarks =
            normalizedScheme.marks.some((m: any) => /^[MP]\d+/i.test(String(m.mark || ''))) ||
            (normalizedScheme.subQuestionMarks &&
                Object.values(normalizedScheme.subQuestionMarks).some((sub: any) => {
                    const arr = Array.isArray(sub) ? sub : sub?.marks;
                    return Array.isArray(arr) && arr.some((m: any) => /^[MP]\d+/i.test(String(m.mark || '')));
                }));

        const mathProcessRules = hasProcessOrMethodMarks
            ? `
> 3. **INDEPENDENT PROCESS/METHOD MARKS & UNROUNDED ESTIMATION FALLBACK**:
>    - Process (\`P\`) and Method (\`M\`) marks are **INDEPENDENT** unless explicitly marked \`dep\`.
>    - In estimation questions, if a student fails to round (earning \`P0\`/\`M0\` on the rounding mark), still award subsequent \`P1\`/\`M1\` process marks if they write a valid full calculation method using the **exact/unrounded values from the question**, even if \`[Examiner Notes]\` only lists rounded examples and even if their final arithmetic has a slip. Only \`A1\` is forfeited (\`A0\`).
> 4. **EQUIVALENT FORMS (\`oe\`) & PRE-COMPUTED INTERMEDIATE STEPS**:
>    - \`eg\` indicates illustrative examples (not exhaustive) and \`oe\` means "or equivalent". Always accept mathematically equivalent expressions where an intermediate step has already been evaluated mentally or in rough work.`
            : '';

        const tieBreakerRuleNum = hasProcessOrMethodMarks ? 5 : 3;

        const hasLoRInOutput =
            output.includes('LEVEL_OF_RESPONSE') ||
            output.includes('[LEVEL DESCRIPTORS]') ||
            Boolean((normalizedScheme as any)?.levels);
        const totalSchemeMarks = Number(normalizedScheme.totalMarks || 0);
        const hasFormattedCriteria =
            output.includes('[LEVEL DESCRIPTORS]') ||
            output.includes('[INDICATIVE CONTENT]') ||
            output.includes('[INDICATIVE STANDARD]') ||
            output.includes('[AO CONTENT BULLETS]') ||
            output.includes('[AO BREAKDOWN]') ||
            output.includes('[MARK POINTS') ||
            output.includes('[Additional Examiner Guidance]') ||
            output.includes('[SPaG RUBRIC') ||
            output.includes('FINAL ANSWER:') ||
            /^\s*-\s+\S/m.test(output);
        if (!normalizedScheme.isGeneric && totalSchemeMarks > 0 && !hasFormattedCriteria) {
            console.warn(
                `⚠️ [MS-FORMAT-EMPTY] Q${normalizedScheme.questionNumber} (max=${totalSchemeMarks}) rendered 0 criteria lines in [OFFICIAL SCHEME]. Keys: ${Object.keys(anyScheme || {}).join(', ')}`
            );
        }

        if (options?.omitOfficialInstructions) {
            return `[OFFICIAL SCHEME]\n${output.trim()}`.trim();
        }

        const isQuantitativeMaths = subjectFamily === 'QUANTITATIVE';
        const tieBreakerRules = isHumanitiesOrEnglish
            ? (hasLoRInOutput || totalSchemeMarks > 4
                ? `> ${tieBreakerRuleNum}. **HUMANITIES & ESSAY EXAMINER TIE-BREAKER RULES**:
>    - **PROMPT ALIGNMENT & CONTRADICTIONS**: Check whether the student's opening/thesis actually matches the question prompt (flag any self-contradiction such as saying "disagree" while arguing in favour).
>    - **LEVEL-OF-RESPONSE ANTI-INFLATION**: Do NOT award Upper Top-Band marks (e.g. 11–12/12) merely because both sides, a quotation, and a conclusion are present. Top-band marks require sustained evaluation, accurate subject terminology, and a **comparative, justified judgement** (not a generic "all views are important" conclusion).
>    - **SEPARATE SPaG / AUXILIARY MARKS**: When \`[SPaG RUBRIC]\` is present, assess spelling, punctuation, grammar, and specialist terminology strictly out of its separate mark budget and report it in \`subQuestionRubrics[subQ].spag\`.`
                : '')
            : isQuantitativeMaths
                ? `> ${tieBreakerRuleNum}. **CIE COMPENSATORY CODES**: If a scheme has \`C1\` alongside cumulative \`A2/A3/A4\` and you already ticked \`C1\`, emit \`A1\` on the final answer so marks sum to \`[MAX SCORE]\`.`
                : `> ${tieBreakerRuleNum}. **DETERMINISTIC EXAMINER TIE-BREAKER RULES**:
>    - **CIE COMPENSATORY CODES (\`C1\` + \`A2\`/\`A3\`/\`A4\`)**: When a mark scheme lists compensatory \`C1\` marks alongside a cumulative final-answer code such as \`A2\`, \`A3\`, or \`A4\` (where \`A2\` includes the \`C1\` mark), if you already ticked \`C1\` on the working steps, emit \`A1\` (NOT \`A2\`/\`A3\`/\`A4\`) on the final answer so your ticked mark codes sum exactly to \`[MAX SCORE]\`. Only emit \`A2\`/\`A3\`/\`A4\` standalone when awarding full marks directly on a correct final answer without separate \`C1\` ticks.
>    - **REQUIRED UNITS ON FINAL ANSWERS**: In Physics/Science calculation questions, if the mark scheme specifies a unit on the final answer (e.g. \`0.90 m/s\`, \`1700 N\`, \`60 Ω\`) and NO unit is pre-printed on the exam paper's answer line, verify that the student actually wrote the correct unit. If the unit is omitted or wrong, withhold the final accuracy mark (\`A0\`) unless \`[Examiner Notes]\` explicitly says "ignore units".
>    - **COMPARATIVE STATEMENTS VS. RAW DATA**: When a mark definition requires a comparison (e.g. "more X", "less Y", "higher/lower Z"), quoting bare values from a table/graph (e.g. "A = 12 and B = 10", or stating "the lowest is X") WITHOUT an explicit comparative direction between the two items ("A has more/higher X than B" or "B has less/lower X than A") earns \`B0\` unless \`[Examiner Notes]\` explicitly states "allow raw data".
>    - **GRAPH PLOTTING & EXTRAPOLATION (\`[DRAWING]\`)**: Only award a graph plotting/extrapolation mark (e.g. "line extrapolated to X") if you can clearly see a student-drawn line/curve actually extending to the target value on the attached page image — do not infer extrapolation solely from a written number.
>    - **PHONETIC SPELLING VS. CONFUSABLE TERMS**: Credit phonetic misspellings of scientific terms (e.g. "nucleas" -> nucleus, "defiency" -> deficiency, "hybreadoma" -> hybridoma) UNLESS the word is a confusable biological/chemical twin (e.g. chloroplast vs. chlorophyll, Mitosis vs. Meiosis, Glucagon vs. Glycogen, Alkane vs. Alkene) or \`[Examiner Notes]\` explicitly says "ignore / do not accept" that term.`;

        return `
> [INSTRUCTION]: You are the CHIEF EXAMINER.
> 1. **MATCH**: Match the student's work strictly to the mark definitions below.
> 2. **STRICT SILO RULE (CRITICAL)**:
>    - You MUST respect the [MAX SCORE] for each sub-question.
>    - **OVERFLOW CHECK:** If you find 4 valid marks, but [6a] only allows 2, you MUST check if the other 2 marks belong to [6b].
>    - **DO NOT** lump all marks into the first bucket. Distribute them based on which sub-question they answer.${mathProcessRules}
${tieBreakerRules}

[OFFICIAL SCHEME]
${output.trim()}
`.trim();
    }

    /**
     * Formats the OCR text for the user prompt.
     */
    public static formatOcrTextForPrompt(ocrText: string): string {
        if (!ocrText) return '';
        let formattedOcrText = ocrText;
        try {
            const parsed = JSON.parse(ocrText);
            if (Array.isArray(parsed)) {
                formattedOcrText = parsed.map((block: any) => {
                    const text = block.text || '';
                    const page = block.pageIndex !== undefined ? `[Page ${block.pageIndex}] ` : '';
                    return `${page}${text}`;
                }).join('\n');
            } else if (parsed.blocks) {
                formattedOcrText = parsed.blocks.map((block: any) => {
                    const text = block.text || '';
                    const page = block.pageIndex !== undefined ? `[Page ${block.pageIndex}] ` : '';
                    return `${page}${text}`;
                }).join('\n');
            } else if (parsed.question && parsed.steps) {
                formattedOcrText = `Question: ${parsed.question}\n\nStudent's Work:\n${parsed.steps.map((step: any, index: number) => {
                    const normalizedText = normalizeLatexDelimiters(step.cleanedText || step.text || '');
                    const simplifiedStepId = `line_${index + 1}`;
                    return `${index + 1}. [${simplifiedStepId}] ${normalizedText}`;
                }).join('\n')}`;
            }
        } catch (error) {
            formattedOcrText = normalizeLatexDelimiters(ocrText);
        }
        return formattedOcrText;
    }

    /**
     * Logs the full prompt to the terminal in a formatted way.
     */
    public static logFullPrompt(questionNumber: string, systemPrompt: string, userPrompt: string): void {
        const BLUE = '\x1b[34m';
        const BOLD = '\x1b[1m';
        const RESET = '\x1b[0m';
        const CYAN = '\x1b[36m';

        console.log(`\n${BOLD}${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}`);
        console.log(`${BOLD}${BLUE}[AI MARKING] Q${questionNumber}${RESET}`);
        console.log(`${BOLD}${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}`);
        console.log(`${BOLD}${BLUE}------------------------------------------------------------${RESET}`);

        const userPromptSections = userPrompt.split(/\n(?=# )/);
        userPromptSections.forEach(section => {
            if (section.trim().startsWith('# MARKING TASK')) {
                console.log(`${BOLD}${CYAN}${section.trim()}${RESET}`);
            } else if (section.trim().startsWith('## MARKING SCHEME')) {
                const lines = section.trim().split('\n');
                console.log(`${BOLD}${CYAN}${lines[0]}${RESET}`);
                console.log(lines.slice(1).join('\n'));
            } else if (section.trim().startsWith('## STUDENT WORK')) {
                console.log(`${BOLD}${CYAN}${section.trim()}${RESET}`);
            } else if (section.trim().startsWith('## RAW OCR BLOCKS')) {
                const lines = section.trim().split('\n');
                console.log(`${BOLD}${CYAN}${lines[0]}${RESET}`);
                console.log(lines.slice(1).join('\n'));
            } else {
                console.log(section.trim());
            }
        });

        console.log(`${BOLD}${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n`);
    }
}
