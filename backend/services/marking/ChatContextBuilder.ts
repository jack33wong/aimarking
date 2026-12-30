import axios from 'axios';
import {
    MarkingContext,
    MarkingContextQuestionResult,
    QuestionPart,
    Mark,
    UploadedFileInspectionItem,
    UploadedFileInspectionRole,
    UploadedFileInspectionSummary
} from '../../types/index.js';
import {
    resolveSubjectProfile,
    SUBJECT_PROFILES,
    type SubjectProfile
} from '../../config/subjectProfiles.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { getQuestionSortValue } from './MarkingHelpers.js';

function truncateCleanly(text: string, maxChars: number): string {
    const str = String(text || '');
    if (str.length <= maxChars) return str;
    const slice = str.slice(0, maxChars);
    const lastNewline = slice.lastIndexOf('\n');
    const lastPeriod = slice.lastIndexOf('. ');
    const lastSpace = slice.lastIndexOf(' ');
    const minCut = Math.floor(maxChars * 0.7);
    const cutIdx =
        lastNewline >= minCut ? lastNewline :
        lastPeriod >= minCut ? lastPeriod + 1 :
        lastSpace >= minCut ? lastSpace :
        maxChars;
    return `${slice.slice(0, cutIdx).trimEnd()}... [truncated]`;
}

/**
 * Service to build and format marking context for follow-up chat.
 * Implements the "Store Once" pattern where context is built at marking time
 * and referenced during chat.
 */
export class ChatContextBuilder {

    /**
     * Builds the complete MarkingContext object to be stored in the AI message.
     * This is called ONCE when marking completes.
     */
    static async buildMarkingContext(data: {
        allQuestionResults: any[],
        questionDetection: any,
        markingSchemesMap: Map<string, any>,
        detectionResults: any[],
        overallScore: { awardedMarks: number; totalMarks: number; percentage: number; scoreText: string; },
        gradeBoundaryResult?: any,
        standardizedPages?: import('../../types/markingRouter.js').StandardizedPage[],
        initialUserInstruction?: string,
        userInstructionProfile?: any,
        markingSource?: {
            type: 'official' | 'user_uploaded' | 'modified' | 'general';
            label?: string;
            fileName?: string;
            uncoveredQuestions?: string[];
        }
    }): Promise<MarkingContext> {

        // 1. Build Question Results with clean nested structure
        const questionResults: MarkingContextQuestionResult[] = data.allQuestionResults.map(qr => {
            // Find matching detection result (for text) and scheme
            const detection = data.detectionResults.find(d =>
                String(d.questionNumber) === String(qr.questionNumber)
            );
            const questionText = detection?.questionText || qr.questionText || '';

            // Look up scheme
            let scheme = undefined;
            for (const s of data.markingSchemesMap.values()) {
                if (String(s.questionNumber) === String(qr.questionNumber)) {
                    scheme = s;
                    break;
                }
            }
            const schemeSummary = this.extractSchemeSummary(scheme);

            // Build parts directly from annotations - NO PARSING!
            // Each annotation has:
            // - unified_line_id: "8ai", "line_8ai_M1", etc. (contains correct full identifier!)
            // - studentText or classificationText: clean student work the AI chose
            // - text: mark code, action: icon, reasoning: feedback

            const questionNumber = String(qr.questionNumber);
            const partMap: Record<string, { part: string; marks: Mark[] }> = {};


            // Smart mapping: use BOTH annotation.subQuestion AND mark codes
            const subQuestionMarks = qr.markingScheme?.questionMarks?.subQuestionMarks;

            // Pre-index clean transcribed lines from qr.studentWork so MATCHED annotations
            // (whose classificationText is cleared for UI canvas status) still resolve clean text
            // instead of falling back to garbled raw Vision OCR fragments.
            const cleanLineById = new Map<string, string>();
            const cleanLineBySuffix = new Map<string, string>();
            if (typeof qr.studentWork === 'string' && qr.studentWork.trim()) {
                const lineMatches = qr.studentWork.matchAll(/\[ID:\s*([^\]]+)\]\s*([^\n]+)/g);
                for (const lm of lineMatches) {
                    const id = String(lm[1] || '').trim();
                    const text = String(lm[2] || '').trim();
                    if (!id || !text || /^\[DRAWING\]$/i.test(text)) continue;
                    cleanLineById.set(id, text);
                    const suffix = id.replace(/^p\d+_/, '');
                    if (suffix && !cleanLineBySuffix.has(suffix)) {
                        cleanLineBySuffix.set(suffix, text);
                    }
                }
            }

            (qr.annotations || []).forEach((a: any) => {
                // Use annotation.subQuestion directly as the part
                const part = a.subQuestion || '';

                // Prefer clean transcribed classificationText or matching qr.studentWork line
                // over raw Mathpix/Vision OCR anchor fragment
                const cleanClassText = String(a.classificationText || '').trim();
                const rawStudentText = String(a.studentText || '').trim();
                const rawLineId = String(a.line_id || a.step_id || '').trim();
                const cleanMappedLine = rawLineId
                    ? (cleanLineById.get(rawLineId) || cleanLineBySuffix.get(rawLineId.replace(/^p\d+_/, '')) || '')
                    : '';
                let studentWork =
                    cleanClassText && cleanClassText !== '[DRAWING]'
                        ? cleanClassText
                        : cleanMappedLine
                            ? cleanMappedLine
                            : rawStudentText;

                // Rescue tiny trailing fragments (e.g. "this") ONLY when cleanMappedLine did not match a distinct line
                // so separate short lines inside a sub-question (e.g. Q1.6 line 1 "Warm temperature of seas",
                // line 2 "Strong winds") are never concatenated together.
                const wordCount = studentWork ? studentWork.split(/\s+/).filter(Boolean).length : 0;
                if (!cleanMappedLine && studentWork.length < 15 && wordCount <= 2 && part && typeof qr.studentWork === 'string') {
                    const normalizedPart = part.toLowerCase().startsWith(questionNumber.toLowerCase())
                        ? part
                        : `${questionNumber}${part}`;
                    const escapedNorm = normalizedPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const escapedRaw = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const sectionRe = new RegExp(
                        `\\[SUB-QUESTION\\s+(?:${escapedNorm}|${escapedRaw})\\]([\\s\\S]*?)(?=\\[SUB-QUESTION\\s+|$)`,
                        'i'
                    );
                    const sectionMatch = qr.studentWork.match(sectionRe);
                    if (sectionMatch && sectionMatch[1]) {
                        const cleanLines = sectionMatch[1]
                            .split('\n')
                            .map((line: string) => line.replace(/\[ID:[^\]]+\]\s*/g, '').trim())
                            .filter(Boolean);
                        if (cleanLines.length === 1 || (wordCount <= 1 && studentWork.length <= 8)) {
                            const cleanJoined = cleanLines.join(' ').replace(/\s+/g, ' ').trim();
                            if (cleanJoined.length > studentWork.length) {
                                studentWork = cleanJoined.length > 120
                                    ? `${cleanJoined.slice(0, 117).trimEnd()}…`
                                    : cleanJoined;
                            }
                        }
                    }
                }

                // [VISUAL] Override text for drawings with AI observation if available
                if ((a.isDrawing || a.ocr_match_status === 'VISUAL') && (a as any).visualObservation) {
                    studentWork = `[DRAWING] ${(a as any).visualObservation}`;
                }

                if (!partMap[part]) {
                    partMap[part] = {
                        part: part,
                        marks: []
                    };
                }

                // FIX: Group marks if they refer to same work block (e.g. M1, A1 on same line)
                // Check if we already have a mark entry for this EXACT student work in this part
                const existingGroup = partMap[part].marks.find(m => m.work === studentWork && studentWork !== '');

                if (existingGroup) {
                    // Append this mark to existing entry
                    existingGroup.code = `${existingGroup.code} ${a.text || ''}`.trim();
                    // Merge icons if likely tick/cross
                    if (a.action && a.action !== 'tick' && existingGroup.icon === 'tick') existingGroup.icon = a.action;

                    // Merge reasoning with pipe separator
                    if (a.reasoning) {
                        existingGroup.reasoning = existingGroup.reasoning
                            ? `${existingGroup.reasoning} | ${a.reasoning}`
                            : a.reasoning;
                    }

                    // Keep stepId of first (primary) mark, or update if this one is more specific?
                    // Let's keep first one as anchor.
                } else {
                    // Create new entry
                    partMap[part].marks.push({
                        code: a.text || '',
                        icon: a.action || 'tick',
                        reasoning: a.reasoning || '',
                        lineId: a.line_id || '',
                        work: studentWork, // Associate work directly with this mark
                        unifiedLineId: a.unified_line_id
                    });
                }
            });

            // Convert map to array
            const parts: QuestionPart[] = Object.values(partMap)
                .map(p => ({
                    part: p.part,
                    marks: p.marks
                }))
                .sort((a, b) => {
                    // Sort: main question first (empty part), then by sub-question
                    if (a.part === '') return -1;
                    if (b.part === '') return 1;

                    // Numeric/decimal sub-questions (e.g. "1.1", "1.2", "1.10") use canonical numeric ordering
                    if (/\d/.test(a.part) || /\d/.test(b.part)) {
                        const diff = getQuestionSortValue(a.part) - getQuestionSortValue(b.part);
                        if (diff !== 0) return diff;
                        return a.part.localeCompare(b.part, undefined, { numeric: true, sensitivity: 'base' });
                    }

                    // Smart sort for sub-questions: ai, aii, b, etc.
                    // Extract letter (a, b, c) and roman numeral (i, ii, iii)
                    const parseSubQ = (subQ: string) => {
                        const match = subQ.match(/^([a-z]+)(i*)$/);
                        if (match) {
                            return {
                                letter: match[1],
                                roman: match[2].length // i=1, ii=2, iii=3
                            };
                        }
                        return { letter: subQ, roman: 0 };
                    };

                    const parsedA = parseSubQ(a.part);
                    const parsedB = parseSubQ(b.part);

                    // Sort by letter first (a before b)
                    if (parsedA.letter !== parsedB.letter) {
                        return parsedA.letter.localeCompare(parsedB.letter);
                    }

                    // Then by roman numeral (i before ii)
                    return parsedA.roman - parsedB.roman;
                });

            const excludedSubQuestions = Array.isArray((qr as any).excludedSubQuestions) && (qr as any).excludedSubQuestions.length > 0
                ? (qr as any).excludedSubQuestions
                : undefined;

            return {
                number: String(qr.questionNumber),
                text: truncateCleanly(qr.databaseQuestionText || questionText, 4000),
                scheme: qr.promptMarkingScheme || schemeSummary || '',
                totalMarks: qr.score?.totalMarks || 0,
                earnedMarks: qr.score?.awardedMarks || 0,
                hasScheme: !!scheme,
                pageIndex: qr.pageIndex,
                parts: parts,
                studentWork: typeof qr.studentWork === 'string' ? qr.studentWork : undefined,
                rubricEvaluation: (qr as any).rubricEvaluation || undefined,
                ...(excludedSubQuestions ? { excludedSubQuestions } : {})
            };
        });


        // 2. Build Exam Info
        let examInfo = undefined;
        let detectedSubject: string | undefined = (data.questionDetection as any)?.detectedSubject;
        if (data.questionDetection?.match) {
            const m = data.questionDetection.match;
            // Estimate total marks from all questions
            const estimatedTotal = questionResults.reduce((sum, q) => sum + q.totalMarks, 0);
            const rawTextHint = questionResults
                .map(q => [q.text, q.scheme].filter(Boolean).join(' '))
                .join('\n');
            const cleanMatchSubject = m.subject && !/^(unknown|n\/a|general)$/i.test(String(m.subject).trim())
                ? m.subject
                : undefined;
            const resolvedProfile = resolveSubjectProfile({
                detectedSubject: (data.questionDetection as any)?.detectedSubject || m.detectedSubject,
                subject: cleanMatchSubject,
                paperCode: m.paperCode,
                paperTitle: m.paperTitle,
                rawTextHint
            });
            detectedSubject = resolvedProfile.key;

            examInfo = {
                examBoard: m.board || 'Unknown',
                subject: cleanMatchSubject || resolvedProfile.displayName,
                examCode: m.paperCode || 'Unknown',
                examSeries: m.year || 'Unknown',
                tier: m.tier || 'Unknown',
                totalMarks: estimatedTotal
            };
        }

        let grade = undefined;
        if (data.gradeBoundaryResult && data.gradeBoundaryResult.boundaries) {
            grade = {
                achieved: data.gradeBoundaryResult.grade,
                predicted: data.gradeBoundaryResult.predictedGrade,
                boundaryType: data.gradeBoundaryResult.boundaryType,
                boundaries: data.gradeBoundaryResult.boundaries
            };
        }

        const rawInitInstr = String(data.initialUserInstruction || '').trim();
        const isPlaceholderInstr =
            !rawInitInstr ||
            /^(?:Uploaded\s+(?:document|file|image|pdf)|I have uploaded\s+\d+\s+file)/i.test(rawInitInstr);
        const cleanInitialUserInstruction = !isPlaceholderInstr ? rawInitInstr.slice(0, 1500) : undefined;

        return {
            sessionType: 'Marking',
            ...(detectedSubject ? { detectedSubject } : {}),
            totalQuestionsMarked: questionResults.length,
            overallScore: {
                awarded: data.overallScore.awardedMarks,
                total: data.overallScore.totalMarks,
                percentage: data.overallScore.percentage,
                scoreText: data.overallScore.scoreText
            },
            examInfo,
            grade,
            questionResults,
            followUpHistory: [],
            ...(cleanInitialUserInstruction ? { initialUserInstruction: cleanInitialUserInstruction } : {}),
            ...(data.userInstructionProfile ? {
                userInstructionProfile: {
                    ...data.userInstructionProfile,
                    scope: data.userInstructionProfile.scope
                        ? { type: data.userInstructionProfile.scope.type, label: data.userInstructionProfile.scope.label }
                        : null
                }
            } : {}),
            ...(data.markingSource ? { markingSource: data.markingSource } : {})
        };
    }

    /**
     * Builds MarkingContext for Question/Model Answer/Marking Scheme Mode.
     * Extracts context from the aggregated detectedQuestion structure.
     */
    static async buildQuestionModeContext(data: {
        detectedQuestion: any,
        sessionType?: 'Question' | 'Marking' | 'Mixed',
        subjectProfile?: SubjectProfile,
        examPaperHint?: string | null
    }): Promise<MarkingContext> {
        // 1. Extract Paper & Questions (merge examPapers with any unmatched detectedQuestion.questions, and fall back when examPapers is empty)
        const paper = data.detectedQuestion?.examPapers?.[0];
        const examPaperQuestions = (data.detectedQuestion?.examPapers || []).flatMap((ep: any) => ep.questions || []);
        const rootQuestions = Array.isArray(data.detectedQuestion?.questions) ? data.detectedQuestion.questions : [];

        const normalizeQNum = (q: any) => String(q?.questionNumber || q?.number || '').trim().toLowerCase();
        const rootByNum = new Map<string, any>();
        for (const rq of rootQuestions) {
            const num = normalizeQNum(rq);
            if (num && !rootByNum.has(num)) rootByNum.set(num, rq);
        }

        const questions = examPaperQuestions.length > 0
            ? [
                ...examPaperQuestions.map((epq: any) => {
                    if (epq.sourceImageIndex === undefined && epq.pageIndex === undefined) {
                        const matchedRoot = rootByNum.get(normalizeQNum(epq));
                        if (matchedRoot?.sourceImageIndex !== undefined) {
                            return { ...epq, sourceImageIndex: matchedRoot.sourceImageIndex };
                        }
                    }
                    return epq;
                }),
                ...rootQuestions.filter((rq: any) => {
                    const num = normalizeQNum(rq);
                    const inExamPapers = examPaperQuestions.some((epq: any) =>
                        (num && normalizeQNum(epq) === num) ||
                        (rq.extractedQuestionText && epq.extractedQuestionText && rq.extractedQuestionText === epq.extractedQuestionText)
                    );
                    return !inExamPapers && (rq.detection?.found === false || !rq.databaseQuestionText);
                })
            ]
            : rootQuestions;

        const questionResults: MarkingContextQuestionResult[] = questions.map((q: any) => {
            const rawText = (q.questionText || q.text || '').substring(0, 2000);
            const databaseQuestionText = q.databaseQuestionText
                ? String(q.databaseQuestionText).substring(0, 2000)
                : undefined;
            const extractedQuestionText = (
                q.extractedQuestionText ||
                (!databaseQuestionText ? rawText : '') ||
                ''
            ).substring(0, 2000);

            return {
                number: String(q.questionNumber || q.number || ''),
                text: rawText,
                ...(extractedQuestionText ? { extractedQuestionText } : {}),
                ...(databaseQuestionText ? { databaseQuestionText } : {}),
                scheme: typeof q.markingScheme === 'string'
                    ? q.markingScheme
                    : (q.markingScheme ? JSON.stringify(q.markingScheme) : ''),
                totalMarks: q.marks || 0,
                earnedMarks: 0,
                hasScheme: !!q.markingScheme,
                pageIndex: q.sourceImageIndex ?? q.pageIndex ?? 0,
                parts: []
            };
        });

        // 2. Build Exam Info
        let examInfo = undefined;
        const m = data.detectedQuestion?.match || paper; // Fallback to paper metadata if no match object
        let detectedSubject: string | undefined =
            data.detectedQuestion?.detectedSubject ||
            m?.detectedSubject ||
            (data.subjectProfile && data.subjectProfile.key !== 'MATHS' ? data.subjectProfile.key : undefined);

        const rawTextHint = questionResults
            .map(q => [q.text, q.extractedQuestionText, q.databaseQuestionText, q.scheme].filter(Boolean).join(' '))
            .join('\n');

        if (m) {
            const examCode = m.examCode || m.paperCode || 'Unknown';
            const cleanMatchSubject = m.subject && !/^(unknown|n\/a|general)$/i.test(String(m.subject).trim())
                ? m.subject
                : undefined;
            const cleanDetectedSubject = data.detectedQuestion?.subject && !/^(unknown|n\/a|general)$/i.test(String(data.detectedQuestion.subject).trim())
                ? data.detectedQuestion.subject
                : undefined;
            const resolvedProfile = resolveSubjectProfile({
                detectedSubject,
                subject: cleanMatchSubject || cleanDetectedSubject || (data.subjectProfile?.key === 'UNIVERSAL_BYOMS' ? data.subjectProfile.displayName : undefined),
                paperCode: (examCode !== 'Unknown' && examCode !== 'Generic Question')
                    ? examCode
                    : (data.examPaperHint || undefined),
                paperTitle: m.paperTitle,
                rawTextHint
            });
            detectedSubject = resolvedProfile.key;

            examInfo = {
                examBoard: m.examBoard || m.board || 'Unknown',
                subject: cleanMatchSubject || resolvedProfile.displayName,
                examCode,
                examSeries: m.examSeries || m.year || 'Unknown',
                tier: m.tier || 'Unknown',
                totalMarks: questions.reduce((sum: number, q: any) => sum + (q.marks || 0), 0)
            };
        } else if (!detectedSubject && (data.examPaperHint || rawTextHint.trim())) {
            const resolvedFromHints = resolveSubjectProfile({
                paperCode: data.examPaperHint || undefined,
                rawTextHint
            });
            if (resolvedFromHints.key !== 'MATHS') {
                detectedSubject = resolvedFromHints.key;
            }
        }

        return {
            sessionType: data.sessionType || 'Question',
            ...(detectedSubject ? { detectedSubject } : {}),
            totalQuestionsMarked: questions.length,
            overallScore: {
                awarded: 0,
                total: examInfo?.totalMarks || 0,
                percentage: 0,
                scoreText: 'N/A'
            },
            examInfo,
            questionResults,
            followUpHistory: []
        };
    }

    /**
     * Extracts all base question numbers explicitly referenced in a user's follow-up message
     * (e.g. "Why did I lose marks on Question 1c and Question 3a?" -> ["1", "3"],
     *       "explain me question 4 and 5" -> ["4", "5"],
     *       "check Q11-13" -> ["11", "12", "13"]).
     */
    static extractReferencedQuestionNumbers(
        messageText?: string | null,
        questionResults?: Array<{ number?: string | number; totalMarks?: number; text?: string }>
    ): string[] {
        if (!messageText || typeof messageText !== 'string') return [];

        const ordered: string[] = [];
        const seen = new Set<string>();
        const pushNum = (rawNum: number) => {
            if (!Number.isInteger(rawNum) || rawNum <= 0 || rawNum > 60) return;
            const qNum = String(rawNum);
            if (!seen.has(qNum)) {
                seen.add(qNum);
                ordered.push(qNum);
            }
        };

        const subSuffix = '(?:[a-z]|\\([a-z0-9]+\\)|\\.\\d+)*';
        const qToken = `(?:(?:questions?|q)\\s*)?(\\d+)${subSuffix}(?!\\s*(?:%|\\/\\d))`;
        const sep = `(?:\\s*(?:,\\s*(?:and|or)\\b|,|&|\\band\\b|\\bor\\b|-|–|\\bto\\b|\\/(?=\\s*(?:questions?|q)\\b))\\s*)`;
        const clauseRegex = new RegExp(
            `\\b(?:questions?|q)\\s*(\\d+)${subSuffix}(?!\\s*(?:%|\\/\\d))(?:${sep}${qToken})*`,
            'gi'
        );
        const tokenOrSepRegex = new RegExp(
            `(-|–|\\bto\\b)|(?:(?:questions?|q)\\s*)?(\\d+)${subSuffix}(?!\\s*(?:%|\\/\\d))`,
            'gi'
        );

        for (const clauseMatch of messageText.matchAll(clauseRegex)) {
            const clause = clauseMatch[0];
            let prevNum: number | null = null;
            let pendingRange = false;

            for (const tm of clause.matchAll(tokenOrSepRegex)) {
                if (tm[1]) {
                    pendingRange = true;
                    continue;
                }
                const num = parseInt(String(tm[2] || '').replace(/^0+(?=\d)/, ''), 10);
                if (!Number.isInteger(num) || num <= 0 || num > 60) {
                    pendingRange = false;
                    prevNum = null;
                    continue;
                }
                if (pendingRange && prevNum !== null && num > prevNum && num - prevNum <= 10) {
                    for (let n = prevNum + 1; n <= num; n++) {
                        pushNum(n);
                    }
                } else {
                    pushNum(num);
                }
                prevNum = num;
                pendingRange = false;
            }
        }

        if (ordered.length === 0 && Array.isArray(questionResults) && questionResults.length > 0) {
            // 1) Mark-tariff reference (e.g. "the 40 marker", "15-mark question") — only when uniquely matched
            const tariffRegex = /\b(\d{1,3})\s*[-]?\s*(?:marker|mark(?:s)?\s+(?:question|essay|task|one|writing|answer))\b/gi;
            for (const tm of messageText.matchAll(tariffRegex)) {
                const targetMarks = parseInt(tm[1], 10);
                if (!Number.isFinite(targetMarks) || targetMarks <= 0) continue;
                const matching = questionResults.filter(q => Number(q?.totalMarks) === targetMarks);
                if (matching.length === 1 && matching[0]?.number !== undefined) {
                    const qKey = String(matching[0].number).trim();
                    if (qKey && !seen.has(qKey)) {
                        seen.add(qKey);
                        ordered.push(qKey);
                    }
                }
            }

            // 2) Section / writing / essay reference (e.g. "Section B", "creative writing", "my story")
            if (
                ordered.length === 0 &&
                /\b(?:section\s*b|imaginative\s+writing|creative\s+writing|transactional\s+writing|descriptive\s+writing|narrative\s+writing|the\s+essay|my\s+essay|my\s+story|the\s+story)\b/i.test(messageText)
            ) {
                const textMatches = questionResults.filter(q =>
                    /section\s*b|imaginative\s+writing|creative\s+writing|transactional\s+writing|write\s+about|write\s+a\s+(?:story|description)/i.test(String(q?.text || ''))
                );
                const candidates = textMatches.length > 0
                    ? textMatches
                    : questionResults.filter(q => Number(q?.totalMarks) >= 24);
                if (candidates.length === 1 && candidates[0]?.number !== undefined) {
                    const qKey = String(candidates[0].number).trim();
                    if (qKey && !seen.has(qKey)) {
                        seen.add(qKey);
                        ordered.push(qKey);
                    }
                }
            }
        }

        return ordered;
    }

    /**
     * Resolves the SubjectProfile from a stored MarkingContext (and optional focused question ID).
     * Works for both matched papers (using examInfo) and unmatched Question Mode uploads (using question text/scheme).
     */
    static resolveSubjectProfile(
        markingContext?: MarkingContext,
        contextQuestionId?: string | string[] | null
    ): SubjectProfile {
        if (!markingContext) {
            return SUBJECT_PROFILES.MATHS;
        }
        const questions = Array.isArray(markingContext.questionResults) ? markingContext.questionResults : [];
        const targetIds = Array.isArray(contextQuestionId)
            ? contextQuestionId.map(id => String(id).trim()).filter(Boolean)
            : (contextQuestionId ? [String(contextQuestionId).trim()] : []);
        const focusedQuestions = targetIds.length > 0
            ? questions.filter(q => targetIds.includes(String(q.number)))
            : [];
        const sourceQuestions = focusedQuestions.length > 0 ? focusedQuestions : questions;
        const normalizeAoBreakdown = (raw: any): Array<{
            ao: string;
            skill?: string;
            level?: number;
            levelLabel?: string;
            awardedMarks?: number;
            maxMarks?: number;
        }> => {
            if (Array.isArray(raw)) {
                return raw.filter((item) => item && typeof item === 'object');
            }
            if (raw && typeof raw === 'object') {
                return Object.entries(raw)
                    .filter(([, val]) => val && typeof val === 'object')
                    .map(([key, val]: [string, any]) => ({
                        ao: String(val?.ao || key),
                        skill: val?.skill,
                        level: val?.level,
                        levelLabel: val?.levelLabel,
                        awardedMarks: val?.awardedMarks ?? val?.awarded ?? 0,
                        maxMarks: val?.maxMarks ?? val?.max ?? 0,
                    }));
            }
            return [];
        };

        const rawTextHint = sourceQuestions
            .map(q => {
                const rubricHint = q.rubricEvaluation
                    ? [
                        q.rubricEvaluation.rubricStamp,
                        ...normalizeAoBreakdown(q.rubricEvaluation.aoBreakdown).map((a: any) => `${a.ao} ${a.levelLabel || ''}`)
                    ].filter(Boolean).join(' ')
                    : '';
                return [q.text, q.extractedQuestionText, q.databaseQuestionText, q.scheme, rubricHint].filter(Boolean).join(' ');
            })
            .join('\n');

        return resolveSubjectProfile({
            detectedSubject: markingContext.detectedSubject,
            subject: markingContext.examInfo?.subject,
            paperCode: markingContext.examInfo?.examCode && markingContext.examInfo.examCode !== 'Unknown'
                ? markingContext.examInfo.examCode
                : undefined,
            rawTextHint
        });
    }

    /**
     * Formats the stored MarkingContext into a prompt string for the AI.
     * This is called for every text-based follow-up message.
     * Now uses clean nested parts[] structure - no parsing needed!
     */
    static formatContextAsPrompt(
        markingContext: MarkingContext,
        contextQuestionId?: string | string[] | null
    ): string {
        let prompt = '';

        if (markingContext.sessionType === 'Question') {
            prompt += `Here is the Question Mode session context for the student's uploaded question(s):\n\n`;
            prompt += `** Session Type **: Question Mode (No initial student work was marked from the image; the student may ask for explanations, type an answer to be marked, or clarify/dispute a matched question.)\n`;
            if (markingContext.examInfo) {
                const e = markingContext.examInfo;
                const isGenericPlaceholderExam =
                    e.examCode === 'Generic Question' ||
                    (
                        /^(unknown|n\/a)$/i.test(String(e.examSeries || '').trim()) &&
                        /^(unknown|n\/a|generic question)$/i.test(String(e.examCode || '').trim()) &&
                        /^(unknown|n\/a)$/i.test(String(e.examBoard || '').trim())
                    );
                if (!isGenericPlaceholderExam) {
                    prompt += `** Exam **: ${e.examSeries} ${e.examCode} ${e.examBoard} \n`;
                }
                if (e.subject) {
                    prompt += `** Subject **: ${e.subject} \n`;
                }
            }
            prompt += `\n`;
        } else {
            prompt += `Here is the global state of the student's exam:\n\n`;

            // Global Performance
            prompt += `\n** OVERALL PERFORMANCE **\n`;
            prompt += `** Total Score **: ${markingContext.overallScore.scoreText} (${markingContext.overallScore.percentage}%)\n`;
            if (markingContext.grade) {
                const isHistRef = Boolean((markingContext.grade as any).isHistoricalReference);
                const refLabel = (markingContext.grade as any).referenceLabel || markingContext.grade.boundaryType || 'Historical Series';
                if (isHistRef) {
                    prompt += `** Reference Grade Boundaries (Indicative Historical Reference — exact series not matched) **: ${refLabel}\n`;
                    prompt += `** Indicative Predicted Grade (for current recorded score) **: ${markingContext.grade.predicted || 'N/A'}\n`;
                    if (markingContext.grade.boundaries && Object.keys(markingContext.grade.boundaries).length > 0) {
                        const sortedBoundaries = Object.entries(markingContext.grade.boundaries)
                            .sort((a, b) => Number(b[1]) - Number(a[1]));
                        for (const [g, mark] of sortedBoundaries) {
                            prompt += `- Grade ${g}: ${mark} marks\n`;
                        }
                    }
                } else {
                    const boundarySourceLabel = markingContext.grade.boundaryType || 'Official';
                    prompt += `** Grade Achieved (${boundarySourceLabel}) **: ${markingContext.grade.achieved || 'N/A'} \n`;
                    if (markingContext.grade.predicted && markingContext.grade.predicted !== markingContext.grade.achieved) {
                        prompt += `** Predicted Grade **: ${markingContext.grade.predicted} \n`;
                    }
                    if (markingContext.grade.boundaries && Object.keys(markingContext.grade.boundaries).length > 0) {
                        prompt += `** Grade Boundaries (${boundarySourceLabel}) **: \n`;
                        const sortedBoundaries = Object.entries(markingContext.grade.boundaries)
                            .sort((a, b) => Number(b[1]) - Number(a[1]));
                        for (const [g, mark] of sortedBoundaries) {
                            prompt += `- Grade ${g}: ${mark} marks\n`;
                        }
                    }
                }
            }

            if (markingContext.examInfo) {
                const e = markingContext.examInfo;
                const isGenericPlaceholderExam =
                    e.examCode === 'Generic Question' ||
                    (
                        /^(unknown|n\/a)$/i.test(String(e.examSeries || '').trim()) &&
                        /^(unknown|n\/a|generic question)$/i.test(String(e.examCode || '').trim()) &&
                        /^(unknown|n\/a)$/i.test(String(e.examBoard || '').trim())
                    );
                if (!isGenericPlaceholderExam) {
                    // Unify with Sidebar format: Series Code Board
                    prompt += `** Exam **: ${e.examSeries} ${e.examCode} ${e.examBoard} \n`;
                } else if (e.subject) {
                    prompt += `** Subject **: ${e.subject} \n`;
                }
            }

            if (markingContext.markingSource?.type) {
                const ms = markingContext.markingSource;
                const msDesc = ms.type === 'user_uploaded'
                    ? `User-Uploaded Mark Scheme${ms.fileName ? ` (${ms.fileName})` : ''}`
                    : ms.type === 'official'
                        ? `Official Exam Board Mark Scheme${ms.label ? ` (${ms.label})` : ''}`
                        : ms.type === 'modified'
                            ? `Modified Paper / Official Reference${ms.label ? ` (${ms.label})` : ''}`
                            : 'General AI Marking Scheme (no official marking scheme attached)';
                const uncoveredNote = Array.isArray(ms.uncoveredQuestions) && ms.uncoveredQuestions.length > 0
                    ? ` [Note: ${ms.uncoveredQuestions.map(q => `Q${q}`).join(', ')} not in uploaded scheme — graded with General AI Marking Scheme]`
                    : '';
                prompt += `** Marking Basis **: ${msDesc}${uncoveredNote}\n`;
            }

            if (markingContext.initialUserInstruction) {
                prompt += `** Standing User Instructions (from submission — follow unless overridden by latest chat message) **: "${markingContext.initialUserInstruction}"\n`;
            }

            // Add Universal Score Breakdown Map
            prompt += `\n## Score Breakdown Map\n`;
            for (const q of markingContext.questionResults) {
                prompt += `- Question ${q.number}: ${q.earnedMarks}/${q.totalMarks} marks\n`;
            }
            prompt += `\n`;
        }

        // 2. Question Details - iterate parts[] directly
        let questionsToInclude = markingContext.questionResults;

        const targetQuestionIds = Array.isArray(contextQuestionId)
            ? Array.from(new Set(contextQuestionId.map(id => String(id).trim()).filter(Boolean)))
            : (contextQuestionId ? [String(contextQuestionId).trim()] : []);

        // Filter to specific question(s) if context is active (soft focus — remaining questions are appended below!)
        let focusedQuestionIdsSet = new Set<string>();
        let hasActiveFocus = false;
        if (targetQuestionIds.length > 0) {
            questionsToInclude = markingContext.questionResults.filter(q =>
                targetQuestionIds.includes(String(q.number))
            );
            if (questionsToInclude.length === 1) {
                hasActiveFocus = true;
                focusedQuestionIdsSet = new Set(questionsToInclude.map(q => String(q.number)));
                const singleId = questionsToInclude[0].number;
                prompt += `## Deep Focus: Question ${singleId}\n`;
                prompt += `The user is currently viewing Question ${singleId}. Here are the deep details for this specific question:\n\n`;
            } else if (questionsToInclude.length > 1) {
                hasActiveFocus = true;
                focusedQuestionIdsSet = new Set(questionsToInclude.map(q => String(q.number)));
                const labelList = questionsToInclude.map(q => `Question ${q.number}`).join(', ');
                prompt += `## Deep Focus: ${labelList}\n`;
                prompt += `The user asked about ${labelList}. Here are the deep details for each of these questions:\n\n`;
            } else {
                // Fallback to all if not found
                questionsToInclude = markingContext.questionResults;
                prompt += `## Detailed Question Results\n\n`;
            }
        } else {
            prompt += `## Detailed Question Results\n\n`;
        }

        const formatPartLabel = (qNum: string, pNum: string) => pNum.toLowerCase().startsWith(qNum.toLowerCase()) ? pNum : `${qNum}${pNum}`;

        // Strip marking-time [GENERIC_GCSE_LOGIC] boilerplate in follow-up chat (it is for grading, not tutoring)
        let sharedGenericRubricBlock: string | null = null;
        if (markingContext.sessionType !== 'Question') {
            const firstGeneric = markingContext.questionResults.find(q => q.scheme && q.scheme.includes('[GENERIC_GCSE_LOGIC]'));
            if (firstGeneric?.scheme) {
                const startIdx = firstGeneric.scheme.indexOf('[GENERIC_GCSE_LOGIC]');
                const budgetIdx = firstGeneric.scheme.indexOf('[SUB-QUESTION BUDGETS]', startIdx);
                sharedGenericRubricBlock = (budgetIdx !== -1
                    ? firstGeneric.scheme.slice(startIdx, budgetIdx)
                    : firstGeneric.scheme.slice(startIdx)
                ).trim();
                if (sharedGenericRubricBlock) {
                    prompt += `*(Marked with General AI Marking Scheme — no official marking scheme attached.)*\n\n`;
                }
            }
        }

        // Deduplicate identical long page-level transcripts shared across multiple questions
        // (short answers like "42" or "True" are never deduplicated).
        const seenLongTranscripts = new Map<string, string>();
        const MIN_DEDUP_TRANSCRIPT_CHARS = 200;
        const MIN_DEDUP_TRANSCRIPT_LINES = 6;

        const renderQuestionBlock = (q: any): string => {
            let out = '';
            out += `### Question ${q.number}: ${q.text} \n`;
            if (q.extractedQuestionText && q.extractedQuestionText.trim() !== q.text.trim()) {
                out += `** Uploaded Question Text (Extracted from Student Image) **:\n${q.extractedQuestionText}\n`;
            }

            if (markingContext.sessionType === 'Question') {
                // QUESTION MODE: Show Scheme/Solution only
                if (q.totalMarks > 0) {
                    out += `** Maximum Marks **: ${q.totalMarks}\n`;
                }
                if (q.scheme) {
                    out += `** Reference Solution / Marking Scheme **: \n${q.scheme} \n`;
                } else {
                    out += `(No specific marking scheme available)\n`;
                }
            } else {
                // MARKING MODE: Show Student Work + Marks + Scheme
                out += `** Your Answer **:\n`;
                const rawFullTranscript = (q as any).studentWork
                    ? String((q as any).studentWork)
                        .split('\n')
                        .map((l: string) => l.replace(/\[ID:[^\]]+\]\s*/g, '').trim())
                        .filter((l: string) => l && !/^student'?s?\s*work:?$/i.test(l))
                        .join('\n')
                    : '';
                const hasAnchoredMarkWork = Array.isArray(q.parts) && q.parts.some(
                    part => Array.isArray(part.marks) && part.marks.some(m => Boolean(m.work && String(m.work).trim()))
                );
                const isRawPageOcrDump = /^\[p\d+_ocr_\d+\]:/m.test(rawFullTranscript);
                const useCompactAnchoredWork = isRawPageOcrDump && hasAnchoredMarkWork;

                const countWords = (text: string): number => {
                    const cleaned = String(text || '').trim();
                    if (!cleaned) return 0;
                    return cleaned.split(/\s+/).filter(Boolean).length;
                };

                const sliceRawOcrForQuestion = (dump: string, qNumber: string): string => {
                    const normQ = String(qNumber || '').trim().replace(/^Q/i, '');
                    if (!normQ) return '';
                    const lines = dump.split('\n');
                    const parseOcrText = (line: string): string => {
                        const m = line.match(/^\[p\d+_ocr_\d+\]:\s*"(.*)"\s*$/);
                        return (m ? m[1] : line).trim();
                    };
                    const isNoise = (txt: string): boolean =>
                        /^(?:\d{1,2}:\d\d|trooli|full fibre deals|open[‣›>]*|\|\|\||\.\.\.|[a-z0-9\s]{1,2}|[←→]+|\$\s*\d+|m⚫|\]\s*\[\s*q)$/i.test(txt.trim());
                    const targetHeaderRe = new RegExp(`^(?:question\\s+${normQ}\\b|\\[qt\\s*q?${normQ}\\b)`, 'i');
                    const anyOtherHeaderRe = /^(?:question\s+(\d+[a-z]?)\b|\[qt\s*q?(\d+[a-z]?)\b)/i;

                    let collecting = false;
                    const kept: string[] = [];
                    for (const rawLine of lines) {
                        const txt = parseOcrText(rawLine);
                        if (!txt || isNoise(txt)) continue;
                        if (targetHeaderRe.test(txt)) {
                            collecting = true;
                            continue;
                        }
                        if (collecting) {
                            const otherMatch = txt.match(anyOtherHeaderRe);
                            const otherNum = (otherMatch?.[1] || otherMatch?.[2] || '').toLowerCase();
                            if (otherNum && otherNum !== normQ.toLowerCase()) {
                                break;
                            }
                            kept.push(txt);
                        }
                    }
                    return kept.join('\n').trim();
                };

                if (rawFullTranscript && !useCompactAnchoredWork && isRawPageOcrDump) {
                    const localSlice = sliceRawOcrForQuestion(rawFullTranscript, String(q.number));
                    if (localSlice) {
                        out += `${localSlice}\n`;
                    } else {
                        out += `(No separate written answer lines transcribed for Question ${q.number})\n`;
                    }
                } else if (rawFullTranscript && !useCompactAnchoredWork) {
                    const transcriptLineCount = rawFullTranscript.split('\n').length;
                    const isLongSharedCandidate =
                        rawFullTranscript.length >= MIN_DEDUP_TRANSCRIPT_CHARS &&
                        transcriptLineCount >= MIN_DEDUP_TRANSCRIPT_LINES;
                    const firstSeenQNum = isLongSharedCandidate
                        ? seenLongTranscripts.get(rawFullTranscript)
                        : undefined;

                    if (firstSeenQNum) {
                        out += `(Same full-page transcript as Question ${firstSeenQNum} above)\n`;
                    } else {
                        if (isLongSharedCandidate) {
                            seenLongTranscripts.set(rawFullTranscript, String(q.number));
                        }
                        out += `${rawFullTranscript}\n`;
                        const totalWords = countWords(rawFullTranscript);
                        if (totalWords >= 25) {
                            const candidateHeaderMatch = rawFullTranscript.match(/^(?:candidate\s+answer[^\n]*)\n([\s\S]+)$/im);
                            if (candidateHeaderMatch && candidateHeaderMatch[1]) {
                                const bodyWords = countWords(candidateHeaderMatch[1]);
                                out += `*(Exact word count: ${bodyWords} words, excluding plan/headers; ${totalWords} words total)*\n`;
                            } else {
                                out += `*(Exact word count: ${totalWords} words)*\n`;
                            }
                        }
                    }
                } else {
                    q.parts.forEach((part: any) => {
                        // Display each mark's work
                        part.marks.forEach((mark: any) => {
                            if (mark.work) {
                                if (part.part) {
                                    out += `[${formatPartLabel(q.number, part.part)}] ${mark.work}\n`;
                                } else {
                                    out += `${mark.work}\n`;
                                }
                            }
                        });
                    });
                }

                out += `** Your Marks ** (Total: ${q.earnedMarks}/${q.totalMarks}):\n`;

                // Show marks grouped by part
                q.parts.forEach((part: any) => {
                    if (part.part) {
                        // Sub-question marks
                        out += `[${formatPartLabel(q.number, part.part)}]\n`;
                    }
                    part.marks.forEach((m: any) => {
                        const cleanReasoning = m.reasoning ? m.reasoning.replace(/\|/g, '. ').replace(/\.\s*\./g, '.').trim() : '';
                        const anchoredWork = m.work ? String(m.work).replace(/\s+/g, ' ').trim() : '';
                        const workLabel = anchoredWork ? ` on "${anchoredWork}"` : '';
                        out += `  - [${m.icon}] ${m.code}${workLabel} ${cleanReasoning ? `(${cleanReasoning})` : ''}\n`;
                    });
                });

                // Explicitly report excluded/unattempted sub-questions omitted from the denominator so chat never claims they scored 0/1
                if (Array.isArray(q.excludedSubQuestions) && q.excludedSubQuestions.length > 0) {
                    const summary = q.excludedSubQuestions
                        .map((e: any) => `${e.subQuestion}${e.reason ? ` — ${e.reason}` : ''}`)
                        .join('; ');
                    out += `*(Excluded from score denominator — not penalized: ${summary})*\n`;
                }

                // Flag skipped lettered sub-questions (e.g. 10a,10b,10c,10e,10f -> missing 10d) when below full marks
                if (q.earnedMarks < q.totalMarks && Array.isArray(q.parts) && q.parts.length >= 2) {
                    const qNumLower = String(q.number).toLowerCase();
                    const seenLetters = new Set<number>();
                    for (const p of q.parts) {
                        const rawP = String(p.part || '').trim().toLowerCase();
                        const stripped = rawP.startsWith(qNumLower) ? rawP.slice(qNumLower.length) : rawP;
                        if (/^[a-z]$/.test(stripped)) {
                            seenLetters.add(stripped.charCodeAt(0));
                        }
                    }
                    if (seenLetters.size >= 2) {
                        const sortedCodes = Array.from(seenLetters).sort((x, y) => x - y);
                        const minCode = sortedCodes[0];
                        const maxCode = sortedCodes[sortedCodes.length - 1];
                        const missingParts: string[] = [];
                        for (let code = minCode + 1; code < maxCode; code++) {
                            if (!seenLetters.has(code)) {
                                missingParts.push(`${q.number}${String.fromCharCode(code)}`);
                            }
                        }
                        if (missingParts.length > 0) {
                            out += `*(Note: sub-question ${missingParts.join(', ')} has no attempted work detected in the script.)*\n`;
                        }
                    }
                }

                // Show Level-of-Response Rubric Evaluation & 3-Part Coaching Block if present
                if (q.rubricEvaluation) {
                    const r = q.rubricEvaluation;
                    const aoItems = Array.isArray(r.aoBreakdown)
                        ? r.aoBreakdown.filter((item: any) => item && typeof item === 'object')
                        : (r.aoBreakdown && typeof r.aoBreakdown === 'object'
                            ? Object.entries(r.aoBreakdown)
                                .filter(([, val]) => val && typeof val === 'object')
                                .map(([key, val]: [string, any]) => ({
                                    ao: String(val?.ao || key),
                                    skill: val?.skill,
                                    level: val?.level,
                                    levelLabel: val?.levelLabel,
                                    awardedMarks: val?.awardedMarks ?? val?.awarded ?? 0,
                                    maxMarks: val?.maxMarks ?? val?.max ?? 0,
                                }))
                            : []);
                    out += `\n** Level-of-Response Marking Scheme Evaluation **:\n`;
                    if (r.rubricStamp) out += `- Level Stamp: ${r.rubricStamp}\n`;
                    if (aoItems.length > 0) {
                        for (const ao of aoItems) {
                            const skillPart = ao.skill ? ` (${ao.skill})` : '';
                            const rawLabel = String(ao.levelLabel || '').trim();
                            const levelPart = rawLabel && /^level\s+\d/i.test(rawLabel)
                                ? rawLabel
                                : (rawLabel ? `Level ${ao.level ?? ''} (${rawLabel})`.replace(/\s+\(/, ' (') : `Level ${ao.level ?? ''}`);
                            out += `- ${ao.ao}${skillPart}: ${levelPart} — ${ao.awardedMarks}/${ao.maxMarks} marks\n`;
                        }
                    }
                    if (r.coaching) {
                        if (r.coaching.rationale) out += `- Why This Level Was Awarded: ${r.coaching.rationale}\n`;
                        if (r.coaching.nextLevelGap) out += `- How to Reach the Next Level: ${r.coaching.nextLevelGap}\n`;
                        if (r.coaching.upgradeRewrite?.originalQuote && r.coaching.upgradeRewrite?.upgradedVersion) {
                            out += `- Concrete Upgrade Rewrite:\n  * Student Original: "${r.coaching.upgradeRewrite.originalQuote}"\n  * Upgraded Version: "${r.coaching.upgradeRewrite.upgradedVersion}"\n`;
                        }
                    }
                }

                // Show marking scheme (strip Chief Examiner marking-time preamble and duplicated generic boilerplate)
                if (q.scheme) {
                    let effectiveScheme = sharedGenericRubricBlock && q.scheme.includes(sharedGenericRubricBlock)
                        ? q.scheme.replace(sharedGenericRubricBlock, '').trim()
                        : q.scheme;
                    if (effectiveScheme.includes('[OFFICIAL SCHEME]')) {
                        const officialIdx = effectiveScheme.indexOf('[OFFICIAL SCHEME]');
                        effectiveScheme = effectiveScheme.slice(officialIdx).trim();
                    }
                    const substantiveCriteria = effectiveScheme.replace(/\[\s*\d+[a-z]?\s*\]/gi, '').trim();
                    if (substantiveCriteria.length >= 8) {
                        out += `** Marking criteria **: \n${effectiveScheme} \n`;
                        out += `> [!IMPORTANT]\n> STRICTLY follow the provided marking criteria above. Do not deviate. \n`;
                    }
                }
            }

            out += `\n`;
            return out;
        };

        for (const q of questionsToInclude) {
            prompt += renderQuestionBlock(q);
        }

        // Soft focus: when viewing a specific question in Marking Mode, also expose the rest of the paper
        // so stale ContextQ or natural references ("the 40 marker", "my essay") never blindfold follow-up chat.
        if (hasActiveFocus && markingContext.sessionType !== 'Question') {
            const otherQuestions = markingContext.questionResults.filter(
                q => !focusedQuestionIdsSet.has(String(q.number))
            );
            if (otherQuestions.length > 0) {
                const otherBlocks = otherQuestions.map(q => renderQuestionBlock(q));
                const totalOtherChars = otherBlocks.reduce((sum, b) => sum + b.length, 0);
                if (totalOtherChars <= 16000) {
                    prompt += `## Other Questions on This Paper (Full Context — Answer About Any Question Asked)\n\n`;
                    prompt += otherBlocks.join('');
                } else {
                    prompt += `## Other Questions on This Paper (Summary Index)\n`;
                    for (const q of otherQuestions) {
                        const rawWork = String((q as any).studentWork || '').trim();
                        const wordCount = rawWork && !/^\[p\d+_ocr_\d+\]:/m.test(rawWork)
                            ? rawWork.split(/\s+/).filter(Boolean).length
                            : 0;
                        const snippet = String(q.text || '').replace(/\s+/g, ' ').trim().slice(0, 90);
                        prompt += `- Question ${q.number} (${q.earnedMarks}/${q.totalMarks} marks${wordCount >= 25 ? `, ${wordCount} words` : ''}): ${snippet}\n`;
                    }
                    prompt += `\n`;
                }
            }
        }

        // 3. Follow-Up History
        if (markingContext.followUpHistory && markingContext.followUpHistory.length > 0) {
            prompt += `## Recent Conversation History\n\n`;
            // Show last 10 exchanges

            const recentHistory = markingContext.followUpHistory.slice(-10);
            for (const entry of recentHistory) {
                prompt += `User: ${entry.userMessage} \n`;
                prompt += `AI: ${entry.aiResponse} \n\n`;
            }
        }

        // Start your response naturally.

        // The following block seems to be intended for a different context where 'messages' and 'chatContext' are available.
        // As they are not defined in this function, this block will be commented out to avoid errors,
        // or if the user intends to add these variables, they should be defined.
        /*
        if (messages.length > 0 && messages[messages.length - 1].role === 'user') {
            const lastUserMessage = messages[messages.length - 1].content;
            // console.log(`\n🔍 [DEBUG CONTEXT CHAT PROMPT]`);
            // console.log(`   - Message: "${lastUserMessage}"`);
            // console.log(`   - Context Length: ${chatContext.length} chars`);
        }
        */
        return prompt;
    }

    /**
     * Builds a comprehensive Session Upload & Status Inventory across all messages in the session.
     * Ensures the follow-up chat AI ALWAYS knows:
     * 1. Which files (PDFs/images) the student uploaded in each turn
     * 2. Whether a file is already marked, awaiting a mark scheme (with handwriting visibility confirmation), or hit an upload validation error
     * 3. The overall marking summary (if marked)
     */
    static formatSessionUploadInventory(messages: any[], currentUserMessage?: string): {
        inventoryPrompt: string;
        detectedSubjectHint?: string;
        paperCodeHint?: string;
        pendingPreMarkingState?: {
            requiresMarkingScheme: boolean;
            canStartMarkingFromPreCheck: boolean;
            detectedSubjectName?: string;
            paperCodeHint?: string;
            uploadedPageCount?: number;
            handwrittenPageCount?: number;
            hasCustomUserInstructions?: boolean;
            customUserInstructions?: string;
        };
    } {
        if (!Array.isArray(messages) || messages.length === 0) {
            return { inventoryPrompt: '' };
        }

        const uploadTurns: string[] = [];
        let detectedSubjectHint: string | undefined;
        let paperCodeHint: string | undefined;
        let latestPendingState: {
            requiresMarkingScheme: boolean;
            canStartMarkingFromPreCheck: boolean;
            detectedSubjectName?: string;
            paperCodeHint?: string;
            uploadedPageCount?: number;
            handwrittenPageCount?: number;
            hasCustomUserInstructions?: boolean;
            customUserInstructions?: string;
        } | undefined;
        let hasCompletedMarking = false;
        const userInstructionFragments: string[] = [];

        const isSubstantiveMarkingInstruction = (raw?: string): boolean => {
            const text = String(raw || '').trim();
            if (text.length < 10) return false;
            if (/^(?:uploaded document for analysis|file check|mark full paper|only mark attempted questions|retrying upload\.?|hi+|hello+|hey+|ok(?:ay)?|thanks?(?: you)?|yes|no|sure|ready|please|go ahead)[.!?]*$/i.test(text)) {
                return false;
            }
            // Must look like an actual grading preference, constraint, or focus instruction (not just a pure question like "did you get my file?")
            if (/^(?:did you|can you see|is my|was my|have you received)\b/i.test(text) && !/\b(?:mark|check|grade|skip|focus|handwrit|only|question|mistake|blue|strict|explain|break down)\b/i.test(text)) {
                return false;
            }
            return /\b(?:mark|check|grade|skip|skipped|focus|handwrit|only|question|q\d+|mistake|error|blue|red|strict|lenient|explain|break down|ignore|part|chapter|attempt|work|answer|scheme|detail|thorough)\b/i.test(text);
        };

        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            if (!msg || msg.role !== 'user') continue;
            if (isSubstantiveMarkingInstruction(msg.content)) {
                userInstructionFragments.push(String(msg.content).trim());
            }

            const fileNames: string[] = [];
            if (Array.isArray(msg.pdfContexts) && msg.pdfContexts.length > 0) {
                for (const pdf of msg.pdfContexts) {
                    if (pdf?.originalFileName) {
                        fileNames.push(pdf.originalFileName);
                    }
                }
            }
            if (fileNames.length === 0 && msg.originalFileName) {
                fileNames.push(msg.originalFileName);
            }
            if (fileNames.length === 0 && msg.fileName) {
                fileNames.push(msg.fileName);
            }
            if (fileNames.length === 0 && Array.isArray(msg.originalFiles) && msg.originalFiles.length > 0) {
                for (const f of msg.originalFiles) {
                    if (f?.name) fileNames.push(f.name);
                }
            }
            if (fileNames.length === 0 && Array.isArray(msg.imageDataArray) && msg.imageDataArray.length > 0) {
                const named = msg.imageDataArray
                    .map((item: any, idx: number) => (typeof item === 'object' && item?.originalFileName) || `image-${idx + 1}`)
                    .filter(Boolean);
                fileNames.push(...named);
            }

            if (fileNames.length === 0) continue;

            // Find the paired assistant response immediately following this user upload
            let pairedAi: any = null;
            for (let j = i + 1; j < messages.length; j++) {
                if (messages[j]?.role === 'assistant') {
                    pairedAi = messages[j];
                    break;
                }
                if (messages[j]?.role === 'user') break;
            }

            const filesLabel = fileNames.map(n => `"${n}"`).join(', ');
            let statusDesc = 'Uploaded and received by the system.';
            let inspectionBullets = '';

            if (pairedAi) {
                const aiContent = String(pairedAi.content || '').trim();
                const inspection = pairedAi.uploadedFileInspection as UploadedFileInspectionSummary | undefined;
                if (pairedAi.detectedSubjectName && !detectedSubjectHint) {
                    detectedSubjectHint = pairedAi.detectedSubjectName;
                } else if (inspection?.subject && !detectedSubjectHint) {
                    detectedSubjectHint = inspection.subject;
                }
                if (pairedAi.paperCodeHint && !paperCodeHint) {
                    paperCodeHint = pairedAi.paperCodeHint;
                } else if (inspection?.paperCode && !paperCodeHint) {
                    paperCodeHint = inspection.paperCode;
                }

                if (pairedAi.markingContext) {
                    hasCompletedMarking = true;
                    latestPendingState = undefined;
                    const mc = pairedAi.markingContext;
                    if (mc.detectedSubject && !detectedSubjectHint) detectedSubjectHint = mc.detectedSubject;
                    if (mc.examInfo?.examCode && !paperCodeHint) paperCodeHint = mc.examInfo.examCode;
                    if (mc.sessionType === 'Question') {
                        statusDesc = `Processed in Question Mode (${mc.totalQuestionsMarked || 0} question(s) detected).`;
                    } else {
                        const scoreStr = mc.overallScore?.scoreText || `${mc.overallScore?.awarded ?? 0}/${mc.overallScore?.total ?? 0}`;
                        statusDesc = `MARKED — Total Score: ${scoreStr} across ${mc.totalQuestionsMarked || 0} question(s).`;
                    }
                } else if (pairedAi.isPreCheckPause || pairedAi.canStartMarkingFromPreCheck) {
                    const subj = pairedAi.detectedSubjectName;
                    if (subj && !detectedSubjectHint) detectedSubjectHint = subj;
                    if (pairedAi.paperCodeHint && !paperCodeHint) paperCodeHint = pairedAi.paperCodeHint;
                    const pageInfo = pairedAi.uploadedPageCount ? ` (${pairedAi.uploadedPageCount} pages)` : '';
                    const hwCount = pairedAi.handwrittenPageCount !== undefined ? ` (${pairedAi.handwrittenPageCount} pages with handwriting)` : '';
                    const needsMs = Boolean(pairedAi.requiresMarkingScheme);
                    latestPendingState = {
                        requiresMarkingScheme: needsMs,
                        canStartMarkingFromPreCheck: !needsMs,
                        detectedSubjectName: subj,
                        paperCodeHint: pairedAi.paperCodeHint,
                        uploadedPageCount: pairedAi.uploadedPageCount,
                        handwrittenPageCount: pairedAi.handwrittenPageCount
                    };
                    statusDesc = `PRE-CHECK COMPLETED & MARKING PAUSED${pageInfo}${subj ? ` [Subject: ${subj}]` : ''}. Handwriting visibility confirmed${hwCount}. ${needsMs ? 'Awaiting official mark scheme (or student can click "Mark with AI (General Mark Scheme)").' : 'Ready for student to click button below to start marking.'}`;
                } else if (pairedAi.requiresMarkingScheme || /Marking Scheme Required|Attach Marking Scheme/i.test(aiContent)) {
                    const subjMatch = aiContent.match(/Marking Scheme Required \(([^)]+)\)/i);
                    const subj = pairedAi.detectedSubjectName || (subjMatch ? subjMatch[1] : undefined);
                    if (subj && !detectedSubjectHint) detectedSubjectHint = subj;
                    if (pairedAi.paperCodeHint && !paperCodeHint) paperCodeHint = pairedAi.paperCodeHint;
                    const pageInfo = pairedAi.uploadedPageCount ? ` (${pairedAi.uploadedPageCount} pages)` : '';
                    const hwInfo = pairedAi.hasDetectedHandwriting !== false
                        ? ' Handwriting and printed questions ARE received and visible on the uploaded file.'
                        : '';
                    latestPendingState = {
                        requiresMarkingScheme: true,
                        canStartMarkingFromPreCheck: false,
                        detectedSubjectName: subj,
                        paperCodeHint: pairedAi.paperCodeHint,
                        uploadedPageCount: pairedAi.uploadedPageCount,
                        handwrittenPageCount: pairedAi.handwrittenPageCount
                    };
                    statusDesc = `RECEIVED & AWAITING MARK SCHEME${pageInfo}${subj ? ` [Subject: ${subj}]` : ''}.${hwInfo} Grading paused until the student attaches the mark scheme (or clicks "Mark with AI (General Mark Scheme)").`;
                } else if (
                    pairedAi.errorCode ||
                    pairedAi.canMarkAnyway ||
                    pairedAi.canRetryUpload ||
                    pairedAi.canUploadCorrectedFile ||
                    pairedAi.requiresStudentPaper ||
                    /duplicate question numbers|temporary technical issue|temporary error|couldn't complete marking|exceeds the maximum limit|limited to grading|no academic questions or student work were detected|no student work was detected|uploaded a marking scheme without|uploaded an exam cover page|could not be processed because it is blurry/i.test(aiContent)
                ) {
                    const cleanErr = aiContent.replace(/\s+/g, ' ').slice(0, 320);
                    statusDesc = `UPLOAD RECEIVED, BUT MARKING STOPPED WITH SYSTEM/VALIDATION MESSAGE: "${cleanErr}"`;
                }

                if (inspection && !pairedAi.markingContext) {
                    const headerParts: string[] = [];
                    if (inspection.examBoard) headerParts.push(`Exam Board: ${inspection.examBoard}`);
                    if (inspection.subject) headerParts.push(`Subject: ${inspection.subject}`);
                    if (inspection.paperCode) headerParts.push(`Paper: ${inspection.paperCode}`);
                    if (inspection.examSeries) headerParts.push(`Series: ${inspection.examSeries}`);
                    headerParts.push(`Contains Marking Scheme: ${inspection.hasMarkScheme ? 'Yes' : 'No'}`);
                    const metaLines: string[] = [`  * Extracted File Metadata: ${headerParts.join(' | ')}`];

                    if (Array.isArray(inspection.items)) {
                        for (const item of inspection.items.slice(0, 6)) {
                            const detailParts: string[] = [];
                            if (item.evidenceText) detailParts.push(`Evidence: "${item.evidenceText}"`);
                            if (item.visualObservations) detailParts.push(`Visual: "${item.visualObservations}"`);
                            if (detailParts.length === 0) continue;
                            const pageLabel = item.pageNumber ? `Page ${item.pageNumber}` : 'Page';
                            const fileLabel = item.fileName ? ` "${item.fileName}",` : '';
                            metaLines.push(`  * ${pageLabel} (${fileLabel.trim()} ${item.role}): ${detailParts.join(' | ')}`);
                        }
                    }
                    inspectionBullets = `\n${metaLines.join('\n')}`;
                }
            }

            uploadTurns.push(`- Uploaded File(s): ${filesLabel} -> Status: ${statusDesc}${inspectionBullets}`);
        }

        if (uploadTurns.length === 0) {
            return { inventoryPrompt: '' };
        }

        if (isSubstantiveMarkingInstruction(currentUserMessage)) {
            const trimmedCurrent = String(currentUserMessage).trim();
            if (!userInstructionFragments.includes(trimmedCurrent)) {
                userInstructionFragments.push(trimmedCurrent);
            }
        }

        // Do not nag the student with pre-marking footers / "Mark with AI" buttons on every follow-up chat
        // when the uploaded file has 0 handwritten pages (e.g. a printed question sheet).
        const hasZeroHandwritingOnPendingUpload = latestPendingState?.handwrittenPageCount === 0;
        const pendingPreMarkingState = !hasCompletedMarking && latestPendingState && !hasZeroHandwritingOnPendingUpload
            ? {
                ...latestPendingState,
                hasCustomUserInstructions: userInstructionFragments.length > 0,
                customUserInstructions: userInstructionFragments.length > 0
                    ? userInstructionFragments.join(' | ').slice(0, 450)
                    : undefined
            }
            : undefined;
        let preMarkingDirective = '';
        if (pendingPreMarkingState) {
            const nextStepCtaGuidance = pendingPreMarkingState.requiresMarkingScheme
                ? 'use **Attach Marking Scheme** below to upload the mark scheme PDF/images, or click **Mark with AI (General Mark Scheme)** to start now'
                : pendingPreMarkingState.hasCustomUserInstructions
                    ? 'click **Start Marking with My Instructions** below whenever you are ready to start grading'
                    : 'click **Mark Full Paper** or **Mark Attempted Questions Only** below whenever you are ready to start grading';

            preMarkingDirective =
                `\n## PRE-MARKING STATUS RESPONSE FORMAT (MANDATORY)\n` +
                `Marking has NOT started yet for the uploaded paper above. Action buttons will be rendered directly below your message.\n` +
                `After briefly and warmly answering the student's message, ALWAYS end your reply with a clean, scannable status summary using these exact 3 bullet points:\n` +
                `- **Paper Received:** State the uploaded subject/paper code & page/handwriting count already on file.\n` +
                `- **Noted Instructions:** Concisely recap any grading preferences or constraints the student mentioned so far (e.g. skipped questions, specific focus areas, or "None yet").\n` +
                `- **Next Step:** State clearly what you are waiting for (${nextStepCtaGuidance}).\n\n`;
        }

        const inventoryPrompt =
            `## Session Uploaded Files & Grading Status\n` +
            `IMPORTANT: The following file(s) WERE successfully uploaded and received in this session (NEVER tell the student their file failed to attach or didn't come through):\n` +
            `${uploadTurns.join('\n')}\n` +
            `${preMarkingDirective}`;

        return {
            inventoryPrompt,
            detectedSubjectHint,
            paperCodeHint,
            pendingPreMarkingState
        };
    }

    /**
     * Helper to extract key criteria from marking scheme structure
     * detailed text summary.
     */
    private static extractSchemeSummary(scheme: any): string | undefined {
        if (!scheme) return undefined;

        let summary = '';

        // 1. General Guidance (if available)
        if (scheme.generalMarkingGuidance) {
            const guidance = scheme.generalMarkingGuidance;
            // Extract strict rules if present
            if (guidance.precedence) summary += `[PRECEDENCE: ${guidance.precedence}]\n`;
            // Add general principles if short, or just summary
        }

        // 2. Extracted Rules
        // Check for answer map (it might be nested in questionMarks)
        const subQuestionAnswersMap = scheme.questionMarks?.subQuestionAnswersMap || scheme.subQuestionAnswersMap;

        // The scheme object might be complex (schemeWithTotalMarks)
        if (scheme.questionMarks) {
            const qm = scheme.questionMarks;

            // Simple Marks Array (questionMarks.marks)
            if (qm.marks && Array.isArray(qm.marks)) {
                summary += qm.marks.map((m: any) => {
                    let answer = m.answer;
                    // Replace 'cao' with actual answer if available (using subQuestionAnswersMap or fallback logic)
                    if (answer && answer.toLowerCase() === 'cao' && subQuestionAnswersMap) {
                        // Try to find matching answer key. 
                        // Note: marks array usually doesn't have sub-question key unless it's a flat list for a single sub-Q.
                        // For a flat list, we might assume there's only one answer in the map if the map size is 1.
                        // Or if the questionNumber itself (e.g. "1a") matches a key.
                        // However, scheme.subQuestionAnswersMap keys are usually "a", "b" etc.
                        // If we are in the flat list, we might not know which "part" this mark belongs to easily 
                        // unless we check scheme.questionNumber.
                        const qNumMatch = String(scheme.questionNumber).match(/([a-z]+|[ivx]+)$/i);
                        const subLabel = qNumMatch ? qNumMatch[1].toLowerCase() : String(scheme.questionNumber).toLowerCase();

                        if (subQuestionAnswersMap[subLabel]) {
                            answer = subQuestionAnswersMap[subLabel];
                        } else if (Object.keys(subQuestionAnswersMap).length === 1) {
                            // Fallback: if only one answer in map, assume it applies
                            answer = Object.values(subQuestionAnswersMap)[0];
                        }
                    }
                    return `- ${m.mark}: ${answer} ${m.comments ? `(${m.comments})` : ''}`;
                }).join('\n');
            }

            // Sub-question Marks (questionMarks.subQuestionMarks)
            if (qm.subQuestionMarks && typeof qm.subQuestionMarks === 'object') {
                for (const [subQ, marks] of Object.entries(qm.subQuestionMarks)) {
                    if (Array.isArray(marks)) {
                        // Extract sub-label (e.g. "11a" -> "a")
                        const match = subQ.match(/([a-z]+|[ivx]+)$/i);
                        const subLabel = match ? match[1].toLowerCase() : subQ.toLowerCase();

                        summary += `\n[${subQ}]\n` + marks.map((m: any) => {
                            let answer = m.answer;
                            // Replace 'cao' with actual answer
                            if (answer && answer.toLowerCase() === 'cao' && subQuestionAnswersMap && subQuestionAnswersMap[subLabel]) {
                                answer = subQuestionAnswersMap[subLabel];
                            }
                            return `  - ${m.mark}: ${answer}`;
                        }).join('\n');
                    }
                }
            }
            // Direct Marks Array (legacy/simple)
            else if (Array.isArray(qm)) {
                summary += qm.map((m: any) => `- ${m.mark}: ${m.answer}`).join('\n');
            }
        }
        // Direct Array (very simple case)
        else if (Array.isArray(scheme)) {
            summary += scheme.map(s => `${s.mark}: ${s.answer} `).join('; ');
        }
        // Fallback: Check if scheme itself has marks property
        else if (scheme.marks && Array.isArray(scheme.marks)) {
            summary += scheme.marks.map((m: any) => `- ${m.mark}: ${m.answer}`).join('\n');
        }

        if (!summary) return undefined;
        return summary.trim();
    }

    /**
     * Builds a compact, Firestore-safe summary of Pre-Inspect / Geometry metadata
     * for early-exit or aborted marking runs so follow-up chat retains context about
     * uploaded rubric screenshots, exam boards, subjects, and extracted evidence text.
     */
    static buildUploadedFileInspectionSummary(params: {
        geometryResults?: any[];
        standardizedPages?: Array<{ originalFileName?: string; pageIndex?: number }>;
        interceptedSchemeMeta?: Array<{
            originalFileName?: string;
            rawPageIndex?: number;
            paperCodeHint?: string;
            evidenceText?: string;
            detectedSubject?: string;
        }>;
        files?: Array<{ originalname?: string }>;
    }): UploadedFileInspectionSummary | undefined {
        const normalizeSubject = (rawSubject?: string, unsupportedName?: string): string | undefined => {
            const upper = String(rawSubject || '').trim().toUpperCase();
            if (upper === 'ENGLISH_LITERATURE') return 'English Literature';
            if (upper === 'ENGLISH_LANGUAGE') return 'English Language';
            if (upper === 'MATHS' || upper === 'MATHEMATICS') return 'Mathematics';
            if (upper === 'UNSUPPORTED_SUBJECT') {
                const cleaned = String(unsupportedName || '').trim();
                return cleaned || undefined;
            }
            if (upper === 'NON_ACADEMIC') return undefined;
            const trimmed = String(rawSubject || '').trim();
            return trimmed || undefined;
        };

        const resolveRole = (geo: any): UploadedFileInspectionRole => {
            if (geo?.is_marking_scheme) return 'mark_scheme';
            if (geo?.is_acceptable_quality === false) return 'unreadable';
            if (geo?.detected_subject === 'NON_ACADEMIC') return 'non_academic';
            if (geo?.is_cover_page) return 'cover_page';
            if (geo?.is_reference_insert) return 'reference_insert';
            if (geo?.has_handwriting === true) return 'student_work';
            return 'question_paper';
        };

        const cleanStr = (val: any, maxLen: number): string | undefined => {
            if (typeof val !== 'string') return undefined;
            const cleaned = val.replace(/\s+/g, ' ').trim();
            if (!cleaned) return undefined;
            return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned;
        };

        const items: UploadedFileInspectionItem[] = [];
        const seenKeys = new Set<string>();
        const geos = Array.isArray(params.geometryResults) ? params.geometryResults : [];
        const stdPages = Array.isArray(params.standardizedPages) ? params.standardizedPages : [];
        const files = Array.isArray(params.files) ? params.files : [];

        for (let i = 0; i < geos.length && items.length < 8; i++) {
            const geo = geos[i];
            if (!geo || typeof geo !== 'object') continue;
            const stdPage = stdPages[i];
            const fileName = cleanStr(
                stdPage?.originalFileName ||
                (geos.length === files.length ? files[i]?.originalname : undefined) ||
                files[i]?.originalname,
                160
            );
            const rawPageIdx = typeof stdPage?.pageIndex === 'number' ? stdPage.pageIndex : i;
            const pageNumber = rawPageIdx + 1;
            const role = resolveRole(geo);
            const examBoard = cleanStr(geo.exam_board, 80);
            const subject = normalizeSubject(geo.detected_subject, geo.unsupported_subject_name);
            const paperCode = cleanStr(geo.paper_code_hint, 60);
            const examSeries = cleanStr(geo.exam_series, 60);
            const evidenceText = cleanStr(geo.evidence_text_snippet, 300);
            const visualObservations = cleanStr(geo.visual_observations, 240);

            const item: UploadedFileInspectionItem = {
                role,
                pageNumber,
                ...(fileName ? { fileName } : {}),
                ...(examBoard ? { examBoard } : {}),
                ...(subject ? { subject } : {}),
                ...(paperCode ? { paperCode } : {}),
                ...(examSeries ? { examSeries } : {}),
                ...(typeof geo.has_handwriting === 'boolean' ? { hasHandwriting: geo.has_handwriting } : {}),
                ...(typeof geo.has_printed_questions === 'boolean' ? { hasPrintedQuestions: geo.has_printed_questions } : {}),
                ...(evidenceText ? { evidenceText } : {}),
                ...(visualObservations ? { visualObservations } : {})
            };

            items.push(item);
            seenKeys.add(`${fileName || ''}|${pageNumber}|mark_scheme`);
            seenKeys.add(`${fileName || ''}|${pageNumber}|${role}`);
            if (evidenceText) seenKeys.add(`ev|${evidenceText.toLowerCase()}`);
        }

        const schemeMeta = Array.isArray(params.interceptedSchemeMeta) ? params.interceptedSchemeMeta : [];
        for (let i = 0; i < schemeMeta.length && items.length < 8; i++) {
            const meta = schemeMeta[i];
            if (!meta || typeof meta !== 'object') continue;
            const fileName = cleanStr(meta.originalFileName, 160);
            const pageNumber = typeof meta.rawPageIndex === 'number' ? meta.rawPageIndex + 1 : i + 1;
            const evidenceText = cleanStr(meta.evidenceText, 300);
            const subject = normalizeSubject(meta.detectedSubject);
            const paperCode = cleanStr(meta.paperCodeHint, 60);

            const isDuplicate =
                seenKeys.has(`${fileName || ''}|${pageNumber}|mark_scheme`) ||
                Boolean(evidenceText && seenKeys.has(`ev|${evidenceText.toLowerCase()}`));
            if (isDuplicate) continue;

            items.push({
                role: 'mark_scheme',
                pageNumber,
                ...(fileName ? { fileName } : {}),
                ...(subject ? { subject } : {}),
                ...(paperCode ? { paperCode } : {}),
                ...(evidenceText ? { evidenceText } : {})
            });
            seenKeys.add(`${fileName || ''}|${pageNumber}|mark_scheme`);
            if (evidenceText) seenKeys.add(`ev|${evidenceText.toLowerCase()}`);
        }

        if (items.length === 0) return undefined;

        const firstExamBoard = items.find(it => it.examBoard)?.examBoard;
        const firstSubject = items.find(it => it.subject)?.subject;
        const firstPaperCode = items.find(it => it.paperCode)?.paperCode;
        const firstExamSeries = items.find(it => it.examSeries)?.examSeries;
        const hasMarkScheme = items.some(it => it.role === 'mark_scheme');

        return {
            hasMarkScheme,
            ...(firstExamBoard ? { examBoard: firstExamBoard } : {}),
            ...(firstSubject ? { subject: firstSubject } : {}),
            ...(firstPaperCode ? { paperCode: firstPaperCode } : {}),
            ...(firstExamSeries ? { examSeries: firstExamSeries } : {}),
            items
        };
    }

    /**
     * Collects uploaded image sources from session messages (most recent upload turn backwards)
     * for unmarked/aborted sessions so follow-up chat can visually inspect uploaded screenshots.
     */
    static collectUnmarkedSessionImageSources(
        messages: any[],
        maxImages: number = 4
    ): Array<{ src: string; fileName?: string }> {
        if (!Array.isArray(messages) || messages.length === 0 || maxImages <= 0) return [];
        const collected: Array<{ src: string; fileName?: string }> = [];
        const seen = new Set<string>();
        const isValidImageSrc = (src?: string): src is string =>
            typeof src === 'string' &&
            (src.startsWith('https://') || src.startsWith('http://') || src.startsWith('data:image/'));
        const isPdfFileName = (name?: string): boolean =>
            typeof name === 'string' && /\.pdf$/i.test(name.trim());

        const pushCandidate = (src?: string, fileName?: string) => {
            if (collected.length >= maxImages) return;
            if (!isValidImageSrc(src) || isPdfFileName(fileName) || seen.has(src)) return;
            seen.add(src);
            collected.push({ src, ...(fileName ? { fileName } : {}) });
        };

        for (let i = messages.length - 1; i >= 0 && collected.length < maxImages; i--) {
            const msg = messages[i];
            if (!msg || msg.role !== 'user') continue;

            if (Array.isArray(msg.imageDataArray) && msg.imageDataArray.length > 0) {
                for (const item of msg.imageDataArray) {
                    if (collected.length >= maxImages) break;
                    const src = typeof item === 'string' ? item : item?.url;
                    const fileName = typeof item === 'object' ? item?.originalFileName : undefined;
                    pushCandidate(src, fileName);
                }
            } else if (msg.imageLink && msg.originalFileType !== 'pdf') {
                const fileName = msg.originalFileName || msg.fileName;
                pushCandidate(msg.imageLink, fileName);
            } else if (typeof msg.imageData === 'string' && msg.imageData.startsWith('data:image/')) {
                const fileName = msg.originalFileName || msg.fileName;
                pushCandidate(msg.imageData, fileName);
            }
        }

        return collected;
    }

    /**
     * Loads uploaded session images as base64 data URLs for follow-up chat on unmarked/aborted sessions.
     * Enforces a trusted Firebase/GCS hostname allowlist (SSRF protection) and fails open per image.
     */
    static async loadUnmarkedSessionReferenceImages(
        messages: any[],
        maxImages: number = 4
    ): Promise<{ images: string[]; fileNames: string[] }> {
        const sources = this.collectUnmarkedSessionImageSources(messages, maxImages);
        if (sources.length === 0) {
            return { images: [], fileNames: [] };
        }

        const isTrustedStorageHost = (rawUrl: string): boolean => {
            try {
                const parsed = new URL(rawUrl);
                if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
                const host = parsed.hostname.toLowerCase();
                return (
                    host === 'storage.googleapis.com' ||
                    host === 'firebasestorage.googleapis.com' ||
                    host === 'storage.cloud.google.com' ||
                    host.endsWith('.firebasestorage.app') ||
                    host.endsWith('.appspot.com')
                );
            } catch {
                return false;
            }
        };

        const inferImageMimeFromName = (fileName?: string): string => {
            const lower = String(fileName || '').toLowerCase();
            if (lower.endsWith('.png')) return 'image/png';
            if (lower.endsWith('.webp')) return 'image/webp';
            if (lower.endsWith('.gif')) return 'image/gif';
            return 'image/jpeg';
        };

        const loaded = await Promise.all(
            sources.map(async (source, idx) => {
                if (source.src.startsWith('data:image/')) {
                    return {
                        image: source.src,
                        fileName: source.fileName || `image-${idx + 1}`
                    };
                }
                if (!isTrustedStorageHost(source.src)) {
                    console.warn(`⚠️ [CHAT-IMAGE-LOAD] Skipping untrusted image URL host for "${source.fileName || `image-${idx + 1}`}"`);
                    return null;
                }
                try {
                    const resp = await axios.get<ArrayBuffer>(source.src, {
                        responseType: 'arraybuffer',
                        timeout: 6000,
                        maxContentLength: 10 * 1024 * 1024
                    });
                    const rawContentType = String(resp.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
                    let mimeType = '';
                    if (rawContentType.startsWith('image/')) {
                        mimeType = rawContentType;
                    } else if (rawContentType === 'application/octet-stream' || !rawContentType) {
                        mimeType = inferImageMimeFromName(source.fileName);
                    } else {
                        console.warn(`⚠️ [CHAT-IMAGE-LOAD] Skipping non-image content-type "${rawContentType}" for "${source.fileName || `image-${idx + 1}`}"`);
                        return null;
                    }

                    const buf = Buffer.from(resp.data);
                    if (!buf || buf.length === 0) return null;
                    let dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;

                    try {
                        const resized = await ImageUtils.createLightweightCopy(dataUrl, 1400);
                        if (typeof resized === 'string' && resized.startsWith('data:image/')) {
                            dataUrl = resized;
                        }
                    } catch {
                        // Keep original data URL if sharp cannot process tiny/test buffers
                    }

                    return {
                        image: dataUrl,
                        fileName: source.fileName || `image-${idx + 1}`
                    };
                } catch (err) {
                    console.warn(
                        `⚠️ [CHAT-IMAGE-LOAD] Failed to fetch session image "${source.fileName || `image-${idx + 1}`}":`,
                        err instanceof Error ? err.message : String(err)
                    );
                    return null;
                }
            })
        );

        const valid = loaded.filter((entry): entry is { image: string; fileName: string } => entry !== null);
        return {
            images: valid.map(v => v.image),
            fileNames: valid.map(v => v.fileName)
        };
    }
}
