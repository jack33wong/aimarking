import crypto from 'crypto';
import { ModelProvider } from '../../utils/ModelProvider.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { getFirestore } from '../../config/firebase.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { QuestionDetectionService } from './questionDetectionService.js';
import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import {
    cleanSubjectAndQualification,
    hasUnofficialPaperIndicators,
    areSubjectsCompatible,
    isWhitelistedOfficialExamBoard,
    isArchiveHostWatermarkOnly,
    sanitizeUnofficialPaperFlag
} from './MarkingHelpers.js';
import { UserFacingError } from '../../utils/UserFacingError.js';
import { resolveSubjectFamily } from '../../config/subjectProfiles.js';

export interface AutoPersistenceAuditContext {
    userId?: string;
    sessionId?: string;
    sourceFileName?: string;
    /** Completeness verification result stored in persistenceAudit for traceability */
    completeness?: CompletenessReport;
}

export interface CompletenessReport {
    isComplete: boolean;
    reasons: string[];
    warnings: string[];
    schemeTotalMarks: number;
    expectedTotalMarks: number | null;
    expectedTotalSource: 'question_paper' | 'mark_scheme' | null;
    baseQuestionCount: number;
    subQuestionCount: number;
}

export interface BlankMappedPageForCatalog {
    pageIndex: number;
    questionNumbers: string[];
    imageData: string;
}

/** Normalize question keys for matching: "01.1" -> "1.1", "1(a)(i)" -> "1ai", "13a.i" -> "13ai", "Q2b" -> "2b" */
export function normQuestionKey(k: string): string {
    return String(k || '')
        .trim()
        .toLowerCase()
        .replace(/^q(?:uestion)?\s*/, '')
        .replace(/[\s()]/g, '')
        .replace(/([a-z])\.([a-z])/g, '$1$2')
        .replace(/^0+(?=\d)/, '');
}

function toPositiveInt(v: any): number | null {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Version of the auto-persistence logic. Bump when the persisted shape/accuracy changes so
 * previously auto-persisted docs (written by buggy older logic) are rewritten on the next upload.
 *  - v1: initial auto-persistence (dropped "N.N" sub-questions, no per-question totalMarks)
 *  - v2: complete sub-question coverage from subQuestionMaxScores, per-question totalMarks/maxMarks,
 *        relative sub-question `part`, parent marks reconciled with sum of sub-question marks
 *  - v3: canonical normalized keys in markingSchemes (stripped leading zeros: "1.1" not "01.1")
 *        and clean relative sub-part in fullExamPapers ("1" not ".1")
 *  - v4: strip qualification prefix (e.g. "GCSE", "A-Level") from subject field, ensuring clean separation of qualification & subject
 *  - v5: standardize auto-persisted fullExamPapers & markingSchemes schemas to canonical Maths/English shapes (strip redundant exam, questionNumber, totalMarks, paper/date aliases, and boolean flags)
 *  - v6: roll up child sub-question texts (e.g. 7bi + 7bii -> 7b) when mark scheme groups roman-numeral parts
 */
export const AUTO_PERSIST_SCHEMA_VERSION = 6;

/** True when a Firestore doc was written by the auto-persistence pipeline (never overwrite manual docs). */
function isAutoPersistedDoc(data: any): boolean {
    if (!data) return false;
    return data.persistenceType === 'auto' || data.isAutoPersisted === true || data.autoCataloged === true;
}

/** Sums integer weights from mark codes, e.g. [M1, A1, B2] -> 4, ["1 mark", "2 marks"] -> 3, ["AO1:1"] -> 1. */
function sumMarkCodeWeights(marks: any): number {
    if (typeof marks === 'number') return marks;
    if (!Array.isArray(marks)) return 0;
    return marks.reduce((sum: number, m: any) => {
        if (typeof m === 'object' && m !== null && typeof m.weight === 'number' && m.weight > 0) {
            return sum + m.weight;
        }
        const code = String(typeof m === 'object' && m !== null ? (m.mark ?? m.code ?? '') : m).trim();
        if (!code) return sum;
        // Explicit mark count: "1 mark", "2 marks", "+1", "+2", "3m", "(2m)", "AO1:1 (1m)"
        const explicitCount = code.match(/(?:^|\s|\()(?:\+)?(\d+)\s*(?:marks?|m)(?:\)|$|\b)/i);
        if (explicitCount) return sum + Number(explicitCount[1]);
        // Bare number or "+N": "1", "+2"
        const bareNum = code.match(/^\+?(\d+)$/);
        if (bareNum) return sum + Number(bareNum[1]);
        // Standard Maths/Science mark codes: M1, A1, B2, P1, C1, SC1, FT1, K1, E1
        const codeNum = code.match(/^(?:M|A|B|P|C|K|E|SC|FT)\s*(\d+)$/i);
        if (codeNum) return sum + Number(codeNum[1]);
        // Assessment Objective tag without explicit mark count (e.g. "AO1", "AO1:1", "AO1:2", "AO2") -> 1 mark per point
        if (/^AO\d+(?::\d+)?$/i.test(code)) return sum + 1;
        return sum;
    }, 0);
}

/** Numeric-aware ordering for question keys: "1.2" < "1.10", "2a" < "2b". */
function compareQuestionKeys(a: string, b: string): number {
    const pa = String(a).split(/(\d+)/).filter(Boolean);
    const pb = String(b).split(/(\d+)/).filter(Boolean);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] ?? '';
        const y = pb[i] ?? '';
        const nx = Number(x), ny = Number(y);
        if (!isNaN(nx) && !isNaN(ny) && x !== '' && y !== '') {
            if (nx !== ny) return nx - ny;
        } else if (x !== y) {
            return x.localeCompare(y);
        }
    }
    return 0;
}

/**
 * Resolves extracted paper text for a scheme key `nk` (e.g. "7b" or "13c").
 * If `nk` has no direct match in `textMap`, rolls up any extracted child sub-question texts
 * under the same base question whose normalized key starts with `nk` (e.g. "7bi" + "7bii" -> "7b"),
 * excluding any child key that has its own standalone entry in `schemeKeys`.
 */
export function resolveSubQuestionTextWithChildRollup(
    nk: string,
    baseNum: string,
    textMap: Map<string, string>,
    schemeKeys: Set<string>
): string {
    const direct = textMap.get(nk);
    if (direct && direct.trim()) return direct.trim();

    const childEntries = Array.from(textMap.entries())
        .filter(([k, val]) => {
            if (!val || !val.trim()) return false;
            if ((getBaseQuestionNumber(k) || k) !== baseNum) return false;
            if (!k.startsWith(nk) || k.length <= nk.length) return false;
            if (schemeKeys.has(k)) return false;
            return true;
        })
        .sort(([a], [b]) => compareQuestionKeys(a, b));

    if (childEntries.length === 0) return '';
    return childEntries.map(([, val]) => val.trim()).join('\n');
}

function stripJsonCodeFences(raw: string): string {
    let content = String(raw || '').trim();
    if (content.startsWith('```json')) {
        content = content.replace(/```json/g, '').replace(/```/g, '').trim();
    } else if (content.startsWith('```')) {
        content = content.replace(/```/g, '').trim();
    }
    return content;
}

/**
 * Deterministically merges parsed marking scheme chunks (e.g. 10-page batches with 1-page overlap)
 * into a single complete marking scheme object.
 */
export function mergeParsedSchemeChunks(chunkObjects: any[]): any {
    const validChunks = (chunkObjects || []).filter(c => c && typeof c === 'object');
    if (validChunks.length === 0) return null;

    const isPlaceholderMeta = (val: string): boolean => /^(uploaded|custom|unknown|n\/a|none|null|undefined)$/i.test(val.trim());
    const pickMetaField = (field: string, defaultVal: any = undefined): any => {
        let fallback: string | undefined;
        for (const chunk of validChunks) {
            const raw = chunk?.examDetails?.[field];
            if (typeof raw !== 'string') continue;
            const trimmed = raw.trim();
            if (!trimmed) continue;
            if (!isPlaceholderMeta(trimmed)) return trimmed;
            if (fallback === undefined) fallback = trimmed;
        }
        return fallback !== undefined ? fallback : defaultVal;
    };

    let paperTotalMarks: number | null = null;
    for (const chunk of validChunks) {
        const total = toPositiveInt(chunk?.examDetails?.paperTotalMarks);
        if (total !== null) {
            paperTotalMarks = total;
            break;
        }
    }

    const isUnofficialOrPractice = validChunks.some(c => {
        const d = c?.examDetails;
        if (!d) return false;
        if (d.isOfficial === false || d.isPractice === true || d.isMock === true) return true;
        if (d.isUnofficialOrPractice === true) {
            const disclaimer = String(d.sourceDisclaimer || d.disclaimer || '').trim();
            if (disclaimer && isArchiveHostWatermarkOnly(disclaimer)) return false;
            return true;
        }
        return false;
    });
    const sourceDisclaimers = Array.from(
        new Set(
            validChunks
                .map(c => String(c?.examDetails?.sourceDisclaimer || c?.examDetails?.disclaimer || '').trim())
                .filter(d => Boolean(d) && !isArchiveHostWatermarkOnly(d))
        )
    );
    const sourceDisclaimer = sourceDisclaimers.join(' | ');

    const hasOptionalQuestions = validChunks.some(c => c?.examDetails?.hasOptionalQuestions === true);

    const normalizeCanonicalBoard = (raw: string): string => {
        const trimmed = String(raw || '').trim();
        if (/^(?:wjec\s*\/?\s*)?eduqas$/i.test(trimmed)) return 'WJEC Eduqas';
        return trimmed;
    };

    const examDetails: Record<string, any> = {
        board: normalizeCanonicalBoard(pickMetaField('board', 'Custom')),
        subject: pickMetaField('subject', ''),
        qualification: pickMetaField('qualification', ''),
        paperCode: pickMetaField('paperCode', 'Uploaded'),
        tier: pickMetaField('tier', 'N/A'),
        exam_series: pickMetaField('exam_series', 'N/A'),
        paperTotalMarks,
        ...(hasOptionalQuestions ? { hasOptionalQuestions: true } : {}),
        ...(isUnofficialOrPractice ? { isUnofficialOrPractice: true } : {}),
        ...(sourceDisclaimer ? { sourceDisclaimer } : {})
    };

    const mergedQuestions: Record<string, any> = {};
    const mergedSubQuestionMaxScores: Record<string, number> = {};

    for (const chunk of validChunks) {
        const chunkScores: Record<string, number> = {};
        if (chunk.subQuestionMaxScores && typeof chunk.subQuestionMaxScores === 'object') {
            for (const [rawKey, rawScore] of Object.entries(chunk.subQuestionMaxScores)) {
                const nk = normQuestionKey(rawKey);
                if (!nk) continue;
                chunkScores[nk] = Number(rawScore) || 0;
                if (chunkScores[nk] > 0) {
                    mergedSubQuestionMaxScores[nk] = Math.max(mergedSubQuestionMaxScores[nk] || 0, chunkScores[nk]);
                } else if (mergedSubQuestionMaxScores[nk] === undefined) {
                    mergedSubQuestionMaxScores[nk] = 0;
                }
            }
        }

        if (chunk.questions && typeof chunk.questions === 'object') {
            for (const [rawKey, qEntry] of Object.entries(chunk.questions)) {
                const nk = normQuestionKey(rawKey);
                if (!nk || !qEntry || typeof qEntry !== 'object') continue;

                const existing = mergedQuestions[nk];
                if (!existing) {
                    mergedQuestions[nk] = qEntry;
                } else {
                    const targetScore = toPositiveInt(mergedSubQuestionMaxScores[nk]) ?? toPositiveInt(chunkScores[nk]) ?? 0;
                    const existingWeight = sumMarkCodeWeights(existing?.marks);
                    const incomingWeight = sumMarkCodeWeights((qEntry as any)?.marks);
                    const existingCount = Array.isArray(existing?.marks) ? existing.marks.length : 0;
                    const incomingCount = Array.isArray((qEntry as any)?.marks) ? (qEntry as any).marks.length : 0;

                    let shouldReplace = false;
                    if (targetScore > 0) {
                        const existingDiff = Math.abs(targetScore - existingWeight);
                        const incomingDiff = Math.abs(targetScore - incomingWeight);
                        if (incomingDiff < existingDiff) {
                            shouldReplace = true;
                        } else if (incomingDiff === existingDiff && incomingCount > existingCount) {
                            shouldReplace = true;
                        }
                    } else if (incomingWeight > existingWeight || (incomingWeight === existingWeight && incomingCount > existingCount)) {
                        shouldReplace = true;
                    }

                    if (shouldReplace) {
                        mergedQuestions[nk] = qEntry;
                    }
                }
            }
        }
    }

    // Prune redundant bare parent keys (e.g. "6") when child sub-questions (e.g. "6a", "6b", "6c")
    // already exist from another batch/overlap, preventing parent+child double-counting.
    pruneRedundantParentQuestionKeys(mergedQuestions, mergedSubQuestionMaxScores);

    let generalMarkingGuidance = '';
    for (const chunk of validChunks) {
        const guidance = typeof chunk?.generalMarkingGuidance === 'string' ? chunk.generalMarkingGuidance.trim() : '';
        if (guidance.length > generalMarkingGuidance.length) {
            generalMarkingGuidance = guidance;
        }
    }

    const baseNumbers = Object.keys(mergedQuestions)
        .map(k => parseInt(getBaseQuestionNumber(k) || k, 10))
        .filter(n => Number.isInteger(n) && n > 0);
    const baseSet = new Set(baseNumbers);

    let firstQuestion = '';
    let lastQuestion = '';
    let isComplete = false;
    let reason = 'No questions extracted';

    if (baseNumbers.length > 0) {
        const minBase = Math.min(...baseNumbers);
        const maxBase = Math.max(...baseNumbers);
        firstQuestion = String(minBase);
        lastQuestion = String(maxBase);

        let allPresent = minBase === 1;
        if (allPresent) {
            for (let q = 1; q <= maxBase; q++) {
                if (!baseSet.has(q)) {
                    allPresent = false;
                    break;
                }
            }
        }
        isComplete = allPresent;
        reason = isComplete ? '' : `Missing base question(s) in range 1..${maxBase}`;
    }

    const duplicateQuestionNumbers = detectDuplicateQuestionsInParsedSchemeChunks(validChunks);

    const mergedSharedLevelGrids: Array<{ maxMarks: number; section?: string; levels: any[] }> = [];
    for (const chunk of validChunks) {
        if (Array.isArray(chunk.sharedLevelGrids)) {
            for (const g of chunk.sharedLevelGrids) {
                if (g && Array.isArray(g.levels) && g.levels.length > 0) {
                    mergedSharedLevelGrids.push(g);
                }
            }
        }
    }

    return {
        examDetails,
        documentCompleteness: {
            isComplete,
            firstQuestion,
            lastQuestion,
            reason
        },
        subQuestionMaxScores: mergedSubQuestionMaxScores,
        questions: mergedQuestions,
        generalMarkingGuidance,
        ...(mergedSharedLevelGrids.length > 0 ? { sharedLevelGrids: mergedSharedLevelGrids } : {}),
        ...(duplicateQuestionNumbers.length > 0 ? { duplicateQuestionNumbers } : {})
    };
}

/**
 * Removes bare numeric parent keys (e.g. "6") from `questions` and `subQuestionMaxScores`
 * whenever child sub-question keys for that same base number (e.g. "6a", "6b", "6c" or "6.1", "6.2")
 * already exist. This prevents chunk-overlap rollups from double-counting a question's marks.
 */
export function pruneRedundantParentQuestionKeys(
    questions?: Record<string, any>,
    subQuestionMaxScores?: Record<string, number>
): string[] {
    const allKeys = new Set<string>([
        ...Object.keys(questions || {}),
        ...Object.keys(subQuestionMaxScores || {})
    ]);
    if (allKeys.size === 0) return [];

    const childrenByBase = new Map<string, string[]>();
    for (const key of allKeys) {
        const clean = String(key || '').trim().replace(/^0+(?=\d)/, '');
        if (!clean || /^\d+$/.test(clean)) continue;
        const base = getBaseQuestionNumber(clean);
        if (!base || base === clean) continue;
        if (!childrenByBase.has(base)) childrenByBase.set(base, []);
        childrenByBase.get(base)!.push(key);
    }

    const pruned: string[] = [];
    for (const [base, childKeys] of childrenByBase.entries()) {
        if (childKeys.length === 0) continue;
        const hasParentQuestion = Boolean(questions && Object.prototype.hasOwnProperty.call(questions, base));
        const hasParentScore = Boolean(subQuestionMaxScores && Object.prototype.hasOwnProperty.call(subQuestionMaxScores, base));
        if (!hasParentQuestion && !hasParentScore) continue;

        const childScoreSum = childKeys.reduce((sum, ck) => {
            const fromScores = Number(subQuestionMaxScores?.[ck] || 0);
            if (fromScores > 0) return sum + fromScores;
            return sum + sumMarkCodeWeights(questions?.[ck]?.marks);
        }, 0);
        if (childScoreSum <= 0) continue;

        const parentScore = Number(subQuestionMaxScores?.[base] || 0) || sumMarkCodeWeights(questions?.[base]?.marks);
        if (hasParentQuestion && questions) delete questions[base];
        if (hasParentScore && subQuestionMaxScores) delete subQuestionMaxScores[base];
        pruned.push(base);
        console.log(
            `🧹 [SCHEME-PRUNE] Dropped redundant parent key "${base}" (${parentScore}m) because child sub-questions [${childKeys.join(', ')}] (${childScoreSum}m) already exist.`
        );
    }

    return pruned;
}

function extractSchemeEntrySignature(entry: any): { norm: string; tokens: Set<string> } {
    const parts: string[] = [];
    if (typeof entry?.answer === 'string' && entry.answer.trim()) {
        parts.push(entry.answer.trim());
    }
    if (Array.isArray(entry?.marks)) {
        for (const m of entry.marks) {
            if (typeof m?.answer === 'string' && m.answer.trim()) {
                parts.push(m.answer.trim());
            }
        }
    }
    if (Array.isArray(entry?.indicativeContent)) {
        for (const ic of entry.indicativeContent) {
            if (typeof ic === 'string' && ic.trim()) {
                parts.push(ic.trim());
            }
        }
    }
    const raw = parts.join(' ').trim();
    const norm = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
    const tokens = new Set<string>();
    const matches = raw.toLowerCase().match(/[a-z0-9]+/g) || [];
    for (const t of matches) {
        if (/^\d+$/.test(t) || t.length >= 3) {
            tokens.add(t);
        }
    }
    return { norm, tokens };
}

function areSchemeEntriesConflicting(entryA: any, entryB: any, isAdjacentChunk: boolean): boolean {
    const sigA = extractSchemeEntrySignature(entryA);
    const sigB = extractSchemeEntrySignature(entryB);
    if (!sigA.norm || !sigB.norm) return false;
    if (sigA.norm === sigB.norm) return false;
    if (sigA.norm.includes(sigB.norm) || sigB.norm.includes(sigA.norm)) return false;

    const minTokens = Math.min(sigA.tokens.size, sigB.tokens.size);
    if (minTokens === 0) return false;

    let intersection = 0;
    sigA.tokens.forEach(t => {
        if (sigB.tokens.has(t)) intersection++;
    });
    const overlap = intersection / minTokens;

    if (isAdjacentChunk) {
        // Adjacent chunks share a 1-page overlap; only flag when both entries are substantial and completely unrelated.
        return minTokens >= 4 && overlap < 0.25;
    }
    // Non-adjacent chunks have zero overlapping pages: any distinct answer/mark criteria is a strong duplicate signal.
    return minTokens >= 3 ? overlap < 0.30 : sigA.norm !== sigB.norm;
}

export function detectDuplicateQuestionsInParsedSchemeChunks(chunks: any[]): string[] {
    const validChunks = (chunks || []).filter(c => c && typeof c === 'object');
    const explicitDuplicates = new Set<string>();

    for (const chunk of validChunks) {
        if (Array.isArray(chunk.duplicateQuestionNumbers)) {
            for (const rawQ of chunk.duplicateQuestionNumbers) {
                const base = getBaseQuestionNumber(String(rawQ || '').trim()) || String(rawQ || '').trim().match(/^(\d+)/)?.[1];
                if (base) explicitDuplicates.add(base.replace(/^0+(?=\d)/, ''));
            }
        }
    }

    const crossChunkConflicts = new Set<string>();
    let conflictingKeyCount = 0;
    let hasNonAdjacentConflict = false;
    if (validChunks.length > 1) {
        const entriesByKey = new Map<string, Array<{ chunkIndex: number; entry: any }>>();
        validChunks.forEach((chunk, chunkIndex) => {
            if (!chunk.questions || typeof chunk.questions !== 'object') return;
            for (const [rawKey, qEntry] of Object.entries(chunk.questions)) {
                const nk = normQuestionKey(rawKey);
                if (!nk || !qEntry || typeof qEntry !== 'object') continue;
                const list = entriesByKey.get(nk) || [];
                list.push({ chunkIndex, entry: qEntry });
                entriesByKey.set(nk, list);
            }
        });

        entriesByKey.forEach((occurrences, nk) => {
            if (occurrences.length < 2) return;
            const baseQ = (getBaseQuestionNumber(nk) || nk.match(/^(\d+)/)?.[1] || nk).replace(/^0+(?=\d)/, '');
            let keyConflicted = false;
            for (let i = 0; i < occurrences.length; i++) {
                for (let j = i + 1; j < occurrences.length; j++) {
                    const isAdjacent = Math.abs(occurrences[j].chunkIndex - occurrences[i].chunkIndex) === 1;
                    if (areSchemeEntriesConflicting(occurrences[i].entry, occurrences[j].entry, isAdjacent)) {
                        crossChunkConflicts.add(baseQ);
                        keyConflicted = true;
                        if (!isAdjacent) {
                            hasNonAdjacentConflict = true;
                        }
                    }
                }
            }
            if (keyConflicted) {
                conflictingKeyCount++;
            }
        });
    }

    const combined = new Set<string>(explicitDuplicates);
    if (crossChunkConflicts.size >= 2 || conflictingKeyCount >= 2 || hasNonAdjacentConflict) {
        crossChunkConflicts.forEach(q => combined.add(q));
    }

    return Array.from(combined).sort((a, b) => Number(a) - Number(b));
}

export function assertNoDuplicateQuestionsInMarkScheme(parsedObj: any, sourceFileName?: string): void {
    if (!parsedObj || typeof parsedObj !== 'object') return;
    const rawList = Array.isArray(parsedObj.duplicateQuestionNumbers) ? parsedObj.duplicateQuestionNumbers : [];
    const normalized = Array.from(
        new Set<string>(
            rawList
                .map((q: any) => (getBaseQuestionNumber(String(q || '').trim()) || String(q || '').trim().match(/^(\d+)/)?.[1] || '').replace(/^0+(?=\d)/, ''))
                .filter(Boolean)
        )
    ).sort((a, b) => Number(a) - Number(b));

    if (normalized.length === 0) return;

    const sampleQs = normalized.slice(0, 5).map(q => `Q${q}`).join(', ');
    const sourceLabel = sourceFileName ? ` ("${sourceFileName}")` : '';
    throw new UserFacingError({
        code: 'DUPLICATE_MARK_SCHEME_QUESTIONS_NOT_SUPPORTED',
        category: 'user_fixable',
        shouldAlertAdmin: false,
        userMessage:
            `This marking scheme${sourceLabel} contains **duplicate question numbers** (${sampleQs}) with different questions — such as a topic pack, compiled worksheet, or combined multi-paper mark scheme.\n\n` +
            `**Duplicate question numbers are not currently supported.** Please upload a **single unique marking scheme** for one exam paper.`,
        technicalMessage: `Uploaded marking scheme rejected: duplicate question numbers detected (Q${normalized.join(', Q')}).`
    });
}

export class MarkingSchemeParserService {
    private static memoryCache = new Map<string, any>();

    private static getSystemPrompt(): string {
        return `Role: Senior Examination Data Extraction Specialist & Quality Assurance Verifier
Task: Extract the complete marking scheme data from the attached image(s) into a strict, valid JSON format across ANY academic subject (Mathematics, Biology, Chemistry, Physics, Geography, History, Computer Science, Business, Economics, Religious Studies, English Literature, etc.).

You will receive one or more images of an official or teacher-provided marking scheme.
You must output a single JSON object matching the schema below exactly.

CRITICAL EXTRACTION RULES FOR 100% MARKING ACCURACY:
1. QUESTION KEYS & BUDGETS ("subQuestionMaxScores" & "questions"):
   - Normalize question keys by removing spaces and parentheses: e.g., "1(a)(i)" -> "1ai", "Question 2 (b)" -> "2b", "03.4" -> "3.4" or "3d" (keep alphanumeric labels consistent with the paper, e.g. "1a", "1b", "2").
   - Every key in "questions" MUST have its exact integer maximum score recorded in "subQuestionMaxScores".

2. THREE GRADING PARADIGMS (Classify each question/sub-question via "paradigm") & NATIVE MARK CODES:
   - **NEVER INVENT OR HARDCODE MATHS MARK CODES (\`B1\`/\`B2\`) FOR NON-MATHS SUBJECTS!** Preserve the EXACT mark notation printed in the uploaded mark scheme:
     * If the mark scheme uses Assessment Objectives (e.g. \`AO1:1\`, \`AO1:2\`, \`AO2\`, \`AO3\`, \`AO4\`), use that exact AO tag as \`"mark"\` (e.g. \`"AO1:1"\`, \`"AO1:2"\`, \`"AO2"\`).
     * If the mark scheme uses bare numbers (e.g. \`1\`, \`2\`) with no letter code, use \`"1 mark"\` / \`"2 marks"\` (NOT \`"B1"\`).
     * ONLY use \`"M1"\`, \`"A1"\`, \`"B1"\`, \`"P1"\`, \`"C1"\` when the uploaded mark scheme actually prints those codes (e.g., Maths, Physics, Chemistry, Biology).
   - "CALCULATION_STEP": Mathematical, Physics, Chemistry, Biology, Geography, or Economics calculations using step/method marks (M1, A1, B1, P1, C1, or bare mark counts).
     * CRITICAL: The sum of the integer weights of all "mark" entries in "marks" (e.g. M1 + M1 + M1 + A1 = 4, or M1 + A3 = 4) MUST equal "subQuestionMaxScores[key]". Extract every intermediate method step (unit conversion, substitution, rearrangement) as a separate entry and the final numerical answer as the final entry.
   - "KEYWORD_POINT": Short-answer knowledge, definition, explanation, multiple-choice, table-completion, or "Any K from N" bullet-point schemes (Sciences, Humanities, CS, Business).
     * Preserve the exact mark code/AO printed in the scheme (e.g. \`"AO1:1"\`, \`"1 mark"\`, or \`"B1"\` ONLY if literally printed as \`B1\`).
     * If a single bullet is worth 2 marks, split into atomic 1-mark entries if separate criteria are given, or use \`"2 marks"\` / the printed 2-mark code if indivisible.
     * Preserve MANDATORY underlined or bold keywords from the scheme by wrapping them in **double asterisks** inside "answer".
     * Preserve ALL examiner boundary rules from the "Additional Guidance" / "Notes" / "Comments" column inside "comments": explicitly include "Accept: ...", "Allow: ...", "Reject: ...", "Do not accept: ...", "Ignore: ...", "ecf", "cao", or pool rules like "Any 2 from 4".
   - "LEVEL_OF_RESPONSE": Extended response / essay questions (e.g., 6-mark Science Extended Response, 8/9/12/16/20-mark Geography, History, RS, Business, or Literature questions) graded via Level bands (Level 1, Level 2, Level 3, Level 4).
     * Populate "levels": array of { "level": 1, "markRange": "1-2", "descriptor": "Verbatim band descriptor including any level cap rules" }.
     * Populate "indicativeContent": array of verbatim valid content points listed in the scheme.
     * Also populate "marks" with one summary entry using the scheme's actual AO or Level label (e.g. \`"AO2"\` or \`"Level of Response"\`, NEVER \`"B1"\`) so downstream consumers always have a non-empty "marks" array.
   - AUXILIARY MARKS (SPaG / AO4 / QWC / Communication):
     * If a question states an additional separate mark allocation such as "[12 marks] [SPaG 3 marks]", "[+3 SPaG]", "[SPaG 4 marks]", or "[30 marks] AO4 [4 marks]", set "contentMaxMarks" to the content mark (e.g. 12 or 30), set "spagMaxMarks" to the SPaG/AO4 mark (e.g. 3 or 4), AND set "subQuestionMaxScores[key]" to the COMBINED total (e.g. 15 or 34) so paper totals match the official exam!
   - SECTION-WIDE MARK ALLOCATIONS & SHARED LEVEL GRIDS:
     * If a section header specifies the mark allocation or Level grid for a range of questions (e.g. "Sections A and B: Questions 1–13 (30 marks)" or "Section B Poetry: Questions 25–26 (30 marks)") and individual question pages only print Indicative Content without repeating "[30 marks]" or the Level table, STILL set each question's "subQuestionMaxScores[key]" to that section's mark allocation (e.g. 30) and attach any shared Level grid visible in this batch to "sharedLevelGrids": [{ "maxMarks": 30, "levels": [...] }].

Output JSON Schema:
{
  "examDetails": {
    "board": "AQA | Pearson Edexcel | OCR | WJEC | WJEC Eduqas | CIE | SQA | IB | College Board | Custom",
    "subject": "Exact academic subject name ONLY, WITHOUT any qualification prefix or suffix (e.g. 'Combined Science: Trilogy', 'Biology', 'Chemistry', 'Physics', 'Geography', 'History', 'Computer Science', 'Calculus AB'). NEVER include 'GCSE', 'A-Level', 'IGCSE', 'IAL', 'O Level', 'IB', 'AP', 'National 5', or '(9-1)' in subject.",
    "qualification": "GCSE | IGCSE | A-Level | IAL | AS-Level | International AS | O Level | National 5 | Level 3 | IB | AP",
    "paperCode": "Paper code if visible, else 'Uploaded'",
    "tier": "Higher | Foundation | Extended | Core | HL | SL | FRQ | N/A",
    "exam_series": "Exam series if visible, else 'N/A'",
    "paperTotalMarks": "Integer total/maximum mark for the WHOLE paper ONLY if explicitly printed in the document (e.g. 'Total for paper: 100', 'Maximum mark: 80'), else null",
    "hasOptionalQuestions": "boolean — true ONLY if candidates choose between optional questions/set texts/topics (e.g. English Literature set texts & poetry clusters, History depth studies, Religious Studies themes, Geography optional sections) so the sum of all questions in the mark scheme exceeds the candidate's paper total; false if all questions are compulsory",
    "isUnofficialOrPractice": "boolean — true ONLY if the document itself is a synthetic/practice, mock, predicted, or rewritten mark scheme (e.g. MarkMe, SaveMyExams, 'Practice Paper', 'Predicted Paper', 'Not produced or endorsed by AQA/Edexcel', 'June 2024 Format'); false for genuine official exam board mark schemes even if they carry third-party archive watermarks/footers like 'PapaCambridge', 'GCE Guide', 'Dynamic Papers', or 'PMT'",
    "sourceDisclaimer": "Short verbatim third-party practice/mock branding or non-endorsement disclaimer printed on the document (e.g. 'MarkMe', 'Not produced or endorsed by AQA'). Return '' for official past paper archive watermarks like 'PapaCambridge' or 'GCE Guide'."
  },
  "documentCompleteness": {
    "isComplete": "true ONLY if the images contain the marking scheme for EVERY question of the paper from Question 1 to the final question with no missing pages; false if any pages/questions appear to be missing, cut off, or only selected questions are included",
    "firstQuestion": "First question number present (e.g. '1')",
    "lastQuestion": "Last question number present (e.g. '8')",
    "reason": "Short reason if isComplete is false, else ''"
  },
  "subQuestionMaxScores": {
    "1a": 2,
    "1b": 3,
    "1c": 6
  },
  "questions": {
    "1a": {
      "paradigm": "KEYWORD_POINT",
      "answer": "Summary of expected answer",
      "marks": [
        {
          "mark": "Exact printed mark code/AO (e.g. '1 mark', 'AO1:1', or 'B1' only if printed)",
          "answer": "Verbatim marking point with **mandatory underlined** terms preserved",
          "comments": "Accept: ... | Reject: ... | Ignore: ... | Any 2 from 4"
        }
      ]
    },
    "1b": {
      "paradigm": "CALCULATION_STEP",
      "answer": "Final numerical answer + unit",
      "marks": [
        {
          "mark": "M1",
          "answer": "Method / substitution / conversion step",
          "comments": "Allow ecf from 1a"
        },
        {
          "mark": "A1",
          "answer": "Correct final value",
          "comments": "cao"
        }
      ]
    },
    "1c": {
      "paradigm": "LEVEL_OF_RESPONSE",
      "answer": "Level-of-Response Extended Answer (Max 6 marks)",
      "levels": [
        {
          "level": 3,
          "markRange": "5-6",
          "descriptor": "Detailed and coherent explanation linking X and Y with a justified conclusion."
        },
        {
          "level": 2,
          "markRange": "3-4",
          "descriptor": "Clear description of X or Y with some relevant application."
        },
        {
          "level": 1,
          "markRange": "1-2",
          "descriptor": "Isolated basic points."
        }
      ],
      "indicativeContent": [
        "Indicative point 1",
        "Indicative point 2"
      ],
      "marks": [
        {
          "mark": "AO2 (or exact printed AO / Level label — never invent 'B1')",
          "answer": "Level of Response summary",
          "comments": "Level of Response (Max 6 marks): L3 (5-6m), L2 (3-4m), L1 (1-2m)"
        }
      ]
    }
  },
  "generalMarkingGuidance": "Any paper-wide marking rules (e.g. list rule, significant figures, rounding, equations).",
  "duplicateQuestionNumbers": ["ONLY if this document is a topic pack, compiled worksheet, or combined multi-paper mark scheme where the SAME base question number appears more than once for DIFFERENT questions (e.g. two separate Q1s from different papers), list those duplicated base question numbers here (e.g. '1', '2'). Otherwise return []. Do NOT include sub-parts like 1(a), 1(b) or '(continued)' pages of the same question."]
}

Do not include markdown blocks, just the raw JSON object. Ensure all max scores in "subQuestionMaxScores" are integers.`;
    }

    /**
     * Canonicalizes all question and subQuestionMaxScores keys in-place
     * (e.g. "01.1" -> "1.1") so Turn 1 (BYOMS / cache) and Turn 2 (Auto-Catalog DB)
     * produce identical prompt headers.
     */
    private static canonicalizeParsedScheme(parsedObj: any): any {
        if (!parsedObj || typeof parsedObj !== 'object') return parsedObj;

        // Clean qualification prefix/suffix from subject (e.g. "GCSE COMBINED SCIENCE: TRILOGY" -> "COMBINED SCIENCE: TRILOGY")
        // and sanitize archive-host watermarks (e.g. "PapaCambridge") out of isUnofficialOrPractice / sourceDisclaimer.
        if (parsedObj.examDetails && typeof parsedObj.examDetails === 'object') {
            const { subject, qualification } = cleanSubjectAndQualification(
                parsedObj.examDetails.subject,
                parsedObj.examDetails.qualification
            );
            parsedObj.examDetails.subject = subject;
            if (qualification) parsedObj.examDetails.qualification = qualification;

            const rawDisclaimer = String(parsedObj.examDetails.sourceDisclaimer || parsedObj.examDetails.disclaimer || '').trim();
            if (parsedObj.examDetails.isUnofficialOrPractice === true) {
                const sanitized = sanitizeUnofficialPaperFlag(true, rawDisclaimer);
                parsedObj.examDetails.isUnofficialOrPractice = sanitized.isUnofficial;
                if (!sanitized.isUnofficial) {
                    delete parsedObj.examDetails.isUnofficialOrPractice;
                    if (parsedObj.examDetails.sourceDisclaimer && isArchiveHostWatermarkOnly(parsedObj.examDetails.sourceDisclaimer)) {
                        parsedObj.examDetails.sourceDisclaimer = '';
                    }
                }
            } else if (rawDisclaimer && isArchiveHostWatermarkOnly(rawDisclaimer)) {
                parsedObj.examDetails.sourceDisclaimer = '';
            }
        }

        const cleanKey = (k: string) => String(k || '').trim().replace(/^0+(?=\d)/, '');

        if (parsedObj.subQuestionMaxScores && typeof parsedObj.subQuestionMaxScores === 'object') {
            const normalizedScores: Record<string, number> = {};
            for (const [k, v] of Object.entries(parsedObj.subQuestionMaxScores)) {
                const ck = cleanKey(k);
                if (ck) normalizedScores[ck] = Number(v) || 0;
            }
            parsedObj.subQuestionMaxScores = normalizedScores;
        }

        const parsedFamily = resolveSubjectFamily(
            parsedObj.examDetails?.subject,
            parsedObj.examDetails?.paperCode
        );
        const isEnglishLit =
            /english\s+literature|literature\s+in\s+english/i.test(String(parsedObj.examDetails?.subject || '')) ||
            /(?:^|[^a-z0-9])(8702|1et0|j352|c720|9et0|7712|7717|0475|9695)(?:[^a-z0-9]|$)/i.test(String(parsedObj.examDetails?.paperCode || ''));

        if (parsedObj.questions && typeof parsedObj.questions === 'object') {
            const normalizedQuestions: Record<string, any> = {};
            for (const [k, v] of Object.entries(parsedObj.questions)) {
                const ck = cleanKey(k);
                if (!ck) continue;
                if (v && typeof v === 'object') {
                    const qObj: any = { ...(v as any), questionNumber: ck };

                    // Deterministic SPaG / AO4 promotion: if the question mentions "[SPaG N marks]", "+N SPaG",
                    // or AQA English Literature "AO4 [4 marks]" in its metadata/notes/answer/guidance but
                    // subQuestionMaxScores[ck] only recorded the content marks, promote spagMaxMarks + contentMaxMarks
                    // and include SPaG in subQuestionMaxScores[ck].
                    let spagMax = Number(qObj.spagMaxMarks || 0);
                    if (!spagMax) {
                        const probeText = [
                            qObj.answer,
                            qObj.comments,
                            qObj.guidance,
                            ...(Array.isArray(qObj.marks) ? qObj.marks.map((m: any) => `${m?.mark || ''} ${m?.answer || ''} ${m?.comments || ''} ${m?.guidance || ''}`) : [])
                        ].filter(Boolean).join(' ');
                        const spagMatch =
                            probeText.match(/\[?\s*(?:SPaG|\+\s*SPaG)\s*[:\-]?\s*(\d+)\s*(?:marks?|m)?\s*\]?|\[\s*\+\s*(\d+)\s*SPaG\s*\]/i) ||
                            (isEnglishLit ? probeText.match(/\bAO4\s*[:\-]?\s*[\[(]\s*(\d+)\s*(?:marks?|m)\s*[\])]/i) : null);
                        if (spagMatch) {
                            const parsedSpag = parseInt(spagMatch[1] || spagMatch[2] || '0', 10);
                            if (parsedSpag > 0 && parsedSpag <= 16) {
                                spagMax = parsedSpag;
                            }
                        }
                    }

                    if (spagMax > 0) {
                        qObj.spagMaxMarks = spagMax;
                        const currentSubMax = Number(parsedObj.subQuestionMaxScores?.[ck] || 0);
                        // Determine max content mark from levels if available (e.g. Level 4: "10-12" -> 12)
                        let levelMax = 0;
                        if (Array.isArray(qObj.levels)) {
                            for (const lvl of qObj.levels) {
                                const rangeStr = String(lvl?.markRange ?? lvl?.maxMarks ?? '');
                                const nums = rangeStr.match(/\d+/g)?.map(Number) || [];
                                if (nums.length > 0) {
                                    levelMax = Math.max(levelMax, ...nums);
                                }
                            }
                        }
                        const contentMax = Number(qObj.contentMaxMarks || levelMax || currentSubMax || 0);
                        if (contentMax > 0) {
                            qObj.contentMaxMarks = contentMax;
                            if (parsedObj.subQuestionMaxScores && currentSubMax === contentMax) {
                                parsedObj.subQuestionMaxScores[ck] = contentMax + spagMax;
                            }
                        }
                    }

                    // Sanitize legacy hardcoded Maths "B1"/"B2" mark codes on Humanities/English schemes
                    // so uploaded schemes show their native AO / Level / mark labels (never synthetic B1).
                    if (
                        (parsedFamily === 'HUMANITIES_ESSAY' || parsedFamily === 'ENGLISH_WRITING') &&
                        Array.isArray(qObj.marks)
                    ) {
                        const isLoR =
                            String(qObj.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                            (Array.isArray(qObj.levels) && qObj.levels.length > 0);
                        qObj.marks = qObj.marks.map((m: any) => {
                            if (!m || typeof m !== 'object') return m;
                            const rawCode = String(m.mark || '').trim();
                            if (!/^B\d+$/i.test(rawCode)) return m;
                            const weight = parseInt(rawCode.slice(1), 10) || 1;
                            const noteText = `${m.comments || ''} ${m.guidance || ''} ${m.answer || ''}`;
                            const aoMatch = noteText.match(/\bTarget:\s*(AO\d+(?::\d+)?)/i) || noteText.match(/\b(AO\d+(?::\d+)?)\b/i);
                            let nativeMark: string;
                            if (isLoR) {
                                nativeMark = aoMatch ? aoMatch[1] : 'Level of Response';
                            } else if (aoMatch) {
                                nativeMark = weight > 1 ? `${aoMatch[1]} (${weight} marks)` : aoMatch[1];
                            } else {
                                nativeMark = weight === 1 ? '1 mark' : `${weight} marks`;
                            }
                            return { ...m, mark: nativeMark };
                        });
                    }

                    normalizedQuestions[ck] = qObj;
                } else {
                    normalizedQuestions[ck] = v;
                }
            }
            parsedObj.questions = normalizedQuestions;

            // Backfill shared Level-of-Response grids across parallel chunks:
            // In official booklets like AQA 8702/1 (grid on p8–10, Q1–Q13 on p11–23) and 8702/2
            // (Section A grid on p9–11, Q1–Q24 on p12–35), later parallel chunks only see Indicative Content pages.
            // Propagate the most recent matching-budget Level grid forward to LoR questions missing `levels`.
            const extractLevelsMax = (levels: any[]): number => {
                let mx = 0;
                for (const lvl of levels || []) {
                    const nums = String(lvl?.markRange ?? lvl?.maxMarks ?? '').match(/\d+/g)?.map(Number) || [];
                    if (nums.length > 0) mx = Math.max(mx, ...nums);
                }
                return mx;
            };

            const latestLevelsByMaxMark = new Map<number, any[]>();
            if (Array.isArray(parsedObj.sharedLevelGrids)) {
                for (const grid of parsedObj.sharedLevelGrids) {
                    if (!grid || !Array.isArray(grid.levels) || grid.levels.length === 0) continue;
                    const gMax = Number(grid.maxMarks || 0) || extractLevelsMax(grid.levels);
                    if (gMax > 0) {
                        latestLevelsByMaxMark.set(gMax, grid.levels);
                    }
                }
            }

            const sortedQKeys = Object.keys(parsedObj.questions).sort(compareQuestionKeys);
            for (const qk of sortedQKeys) {
                const qObj = parsedObj.questions[qk];
                if (!qObj || typeof qObj !== 'object') continue;
                const hasLevels = Array.isArray(qObj.levels) && qObj.levels.length > 0;
                const spagM = Number(qObj.spagMaxMarks || 0);
                const subMax = Number(parsedObj.subQuestionMaxScores?.[qk] || 0);
                const effectiveContentMax =
                    Number(qObj.contentMaxMarks || 0) ||
                    (spagM > 0 && subMax > spagM ? subMax - spagM : subMax);

                if (hasLevels) {
                    const lvlMax = extractLevelsMax(qObj.levels) || effectiveContentMax;
                    if (lvlMax > 0) {
                        latestLevelsByMaxMark.set(lvlMax, qObj.levels);
                    }
                } else {
                    const isLoRCandidate =
                        String(qObj.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                        ((isEnglishLit || parsedFamily === 'HUMANITIES_ESSAY' || parsedFamily === 'ENGLISH_WRITING') &&
                            effectiveContentMax >= 8 &&
                            Array.isArray(qObj.indicativeContent) &&
                            qObj.indicativeContent.length > 0);
                    if (isLoRCandidate && effectiveContentMax > 0 && latestLevelsByMaxMark.has(effectiveContentMax)) {
                        qObj.paradigm = 'LEVEL_OF_RESPONSE';
                        qObj.levels = JSON.parse(JSON.stringify(latestLevelsByMaxMark.get(effectiveContentMax)));
                    }
                }
            }
        }

        pruneRedundantParentQuestionKeys(parsedObj.questions, parsedObj.subQuestionMaxScores);

        return parsedObj;
    }

    /**
     * Computes a deterministic SHA-256 cache key directly from raw Mark Scheme PDF buffer(s),
     * allowing cache hits BEFORE expensive PDF-to-image rasterization.
     */
    static computePdfBufferCacheKey(pdfBuffers: Buffer[]): string {
        const hash = crypto.createHash('sha256');
        hash.update(`pdf_v2:${pdfBuffers.length}:`);
        for (const buf of pdfBuffers) {
            hash.update(`${buf.length}:`);
            hash.update(buf);
            hash.update('|');
        }
        return hash.digest('hex');
    }

    /**
     * Looks up a previously parsed marking scheme in memory + Firestore `parsedMarkingSchemesCache`
     * using the SHA-256 digest of the raw PDF buffer(s), avoiding PDF rasterization on cache hits.
     */
    static async getCachedSchemeByPdfBuffers(
        pdfBuffers: Buffer[],
        sourceFileName?: string
    ): Promise<{ cacheKey: string; parsedScheme: any | null }> {
        if (!pdfBuffers || pdfBuffers.length === 0) {
            return { cacheKey: '', parsedScheme: null };
        }

        const cacheKey = this.computePdfBufferCacheKey(pdfBuffers);

        // 1. Check fast in-memory cache
        const memCached = this.memoryCache.get(cacheKey);
        if (memCached && memCached.questions && Object.keys(memCached.questions).length > 0) {
            console.log(`⚡ [MarkingSchemeParser] Pre-rasterization in-memory PDF cache HIT (${cacheKey.slice(0, 12)}) for ${pdfBuffers.length} PDF(s).`);
            const canonicalMem = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(memCached)));
            assertNoDuplicateQuestionsInMarkScheme(canonicalMem, sourceFileName);
            return { cacheKey, parsedScheme: canonicalMem };
        }

        // 2. Check Firestore persistent cache (`parsedMarkingSchemesCache`)
        try {
            const db = getFirestore();
            if (db) {
                const docSnap = await db.collection('parsedMarkingSchemesCache').doc(cacheKey).get();
                if (docSnap.exists) {
                    const data = docSnap.data();
                    if (data?.parsedScheme && data.parsedScheme.questions && Object.keys(data.parsedScheme.questions).length > 0) {
                        console.log(`⚡ [MarkingSchemeParser] Pre-rasterization Firestore PDF cache HIT (${cacheKey.slice(0, 12)}) for ${pdfBuffers.length} PDF(s).`);
                        const canonicalCached = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(data.parsedScheme)));
                        assertNoDuplicateQuestionsInMarkScheme(canonicalCached, sourceFileName);
                        if (this.memoryCache.size > 100) {
                            const firstKey = this.memoryCache.keys().next().value;
                            if (firstKey) this.memoryCache.delete(firstKey);
                        }
                        this.memoryCache.set(cacheKey, canonicalCached);
                        return { cacheKey, parsedScheme: JSON.parse(JSON.stringify(canonicalCached)) };
                    }
                }
            }
        } catch (cacheReadErr) {
            if (cacheReadErr instanceof UserFacingError) throw cacheReadErr;
            // Non-fatal: proceed to PDF rasterization + LLM extraction
        }

        return { cacheKey, parsedScheme: null };
    }

    /**
     * Stores a parsed marking scheme under its raw-PDF SHA-256 key in both in-memory cache
     * and Firestore `parsedMarkingSchemesCache` so future uploads skip rasterization entirely.
     */
    static async cacheSchemeByPdfBuffers(
        cacheKey: string,
        parsedObj: any,
        pageCount?: number
    ): Promise<void> {
        if (!cacheKey || !parsedObj || !parsedObj.questions || Object.keys(parsedObj.questions).length === 0) {
            return;
        }
        if (parsedObj.documentCompleteness?.isComplete === false) {
            return;
        }

        if (this.memoryCache.size > 100) {
            const firstKey = this.memoryCache.keys().next().value;
            if (firstKey) this.memoryCache.delete(firstKey);
        }
        this.memoryCache.set(cacheKey, parsedObj);

        try {
            const db = getFirestore();
            if (db) {
                void db.collection('parsedMarkingSchemesCache').doc(cacheKey).set({
                    parsedScheme: parsedObj,
                    pageCount: pageCount ?? null,
                    examDetails: parsedObj.examDetails || null,
                    cacheType: 'raw_pdf_sha256',
                    createdAt: new Date().toISOString()
                }).catch(() => {});
            }
        } catch {}
    }

    /**
     * Parses an array of raw base64 images of a marking scheme into a custom scheme object.
     * Uses SHA-256 fingerprint caching (in-memory + Firestore) and 1200px lightweight copies for speed.
     */
    static async parseImagesToObject(
        base64Images: string[],
        tracker?: UsageTracker,
        auditContext?: AutoPersistenceAuditContext
    ): Promise<any> {
        const PARSER_MODEL = 'gemini-3.7-flash';

        if (!base64Images || base64Images.length === 0) {
            return null;
        }

        // Compute deterministic SHA-256 cache key across all scheme page images
        const hash = crypto.createHash('sha256');
        hash.update(`v4:${base64Images.length}:`);
        for (const img of base64Images) {
            // Sample prefix, middle, and suffix + length of each base64 page for fast (<1ms) collision-free hashing
            const len = img.length;
            const mid = Math.floor(len / 2);
            hash.update(`${len}:${img.slice(0, 512)}:${img.slice(Math.max(0, mid - 256), mid + 256)}:${img.slice(-512)}|`);
        }
        const cacheKey = hash.digest('hex');

        // 1. Check fast in-memory cache
        const memCached = this.memoryCache.get(cacheKey);
        if (memCached && memCached.questions && Object.keys(memCached.questions).length > 0) {
            console.log(`⚡ [MarkingSchemeParser] In-memory cache HIT (${cacheKey.slice(0, 12)}) for ${base64Images.length} scheme page(s).`);
            const canonicalMem = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(memCached)));
            assertNoDuplicateQuestionsInMarkScheme(canonicalMem, auditContext?.sourceFileName);
            return canonicalMem;
        }

        // 2. Check Firestore persistent cache
        try {
            const db = getFirestore();
            if (db) {
                const docSnap = await db.collection('parsedMarkingSchemesCache').doc(cacheKey).get();
                if (docSnap.exists) {
                    const data = docSnap.data();
                    if (data?.parsedScheme && data.parsedScheme.questions && Object.keys(data.parsedScheme.questions).length > 0) {
                        console.log(`⚡ [MarkingSchemeParser] Firestore cache HIT (${cacheKey.slice(0, 12)}) for ${base64Images.length} scheme page(s).`);
                        const canonicalCached = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(data.parsedScheme)));
                        assertNoDuplicateQuestionsInMarkScheme(canonicalCached, auditContext?.sourceFileName);
                        this.memoryCache.set(cacheKey, canonicalCached);
                        return JSON.parse(JSON.stringify(canonicalCached));
                    }
                }
            }
        } catch (cacheReadErr) {
            if (cacheReadErr instanceof UserFacingError) throw cacheReadErr;
            // Non-fatal: proceed to LLM extraction
        }

        console.log(`🧠 [MarkingSchemeParser] Processing ${base64Images.length} marking scheme images...`);
        console.log(`🤖 [MarkingSchemeParser] Using Hardcoded Model: ${PARSER_MODEL}`);

        try {
            const prompt = this.getSystemPrompt();

            // Downscale full-res 220 DPI images to 1200px WebP copies so 28-page schemes transfer & encode 5x faster
            const lightweightSchemeImages = await Promise.all(
                base64Images.map(img => ImageUtils.createLightweightCopy(img, 1200).catch(() => img))
            );

            let rawParsedObj: any;
            let allChunksSucceeded = true;
            if (lightweightSchemeImages.length <= 12) {
                const response = await ModelProvider.callGeminiChat(
                    prompt,
                    "Extract the marking scheme data from these images into the requested JSON format.",
                    lightweightSchemeImages,
                    PARSER_MODEL,
                    true, // forceJsonResponse
                    tracker,
                    'markingScheme'
                );
                rawParsedObj = JSON.parse(stripJsonCodeFences(response.content));
            } else {
                const CHUNK_SIZE = 12;
                const OVERLAP = 1;
                const MAX_CONCURRENT_CHUNKS = 6;
                const chunks: string[][] = [];
                for (let start = 0; start < lightweightSchemeImages.length; start += (CHUNK_SIZE - OVERLAP)) {
                    const slice = lightweightSchemeImages.slice(start, start + CHUNK_SIZE);
                    if (slice.length > 0) chunks.push(slice);
                    if (start + CHUNK_SIZE >= lightweightSchemeImages.length) break;
                }
                console.log(`⚡ [MarkingSchemeParser] Splitting ${lightweightSchemeImages.length} pages into ${chunks.length} parallel batches (max ${MAX_CONCURRENT_CHUNKS} concurrent)...`);

                const parseChunkWithRetry = async (chunkImages: string[], idx: number): Promise<any | null> => {
                    for (let attempt = 1; attempt <= 2; attempt++) {
                        try {
                            const res = await ModelProvider.callGeminiChat(
                                prompt,
                                `Extract the marking scheme data from these images (batch ${idx + 1} of ${chunks.length}) into the requested JSON format.`,
                                chunkImages,
                                PARSER_MODEL,
                                true, // forceJsonResponse
                                tracker,
                                'markingScheme'
                            );
                            const parsed = JSON.parse(stripJsonCodeFences(res.content));
                            if (parsed && typeof parsed === 'object') {
                                return parsed;
                            }
                        } catch (err) {
                            console.warn(`⚠️ [MarkingSchemeParser] Batch ${idx + 1}/${chunks.length} attempt ${attempt} failed:`, err);
                        }
                    }
                    return null;
                };

                const chunkObjects: Array<any | null> = new Array(chunks.length).fill(null);
                let nextChunkIdx = 0;
                const runWorker = async () => {
                    while (nextChunkIdx < chunks.length) {
                        const currentIdx = nextChunkIdx++;
                        chunkObjects[currentIdx] = await parseChunkWithRetry(chunks[currentIdx], currentIdx);
                    }
                };
                const workerCount = Math.min(MAX_CONCURRENT_CHUNKS, chunks.length);
                await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

                // A batch succeeds when it returns valid parsed JSON without error.
                // Edge batches (first batch = cover/intro/shared grids; last batch = copyright/blank page)
                // may legitimately contain 0 questions on long Literature/Humanities mark schemes.
                allChunksSucceeded =
                    chunkObjects.length === chunks.length &&
                    chunkObjects.every((c, idx) => {
                        if (!c || typeof c !== 'object') return false;
                        const hasQs = Boolean(c.questions && Object.keys(c.questions).length > 0);
                        const isEdgeChunk = idx === 0 || idx === chunks.length - 1;
                        return hasQs || isEdgeChunk;
                    }) &&
                    chunkObjects.some(c => Boolean(c?.questions && Object.keys(c.questions).length > 0));

                rawParsedObj = mergeParsedSchemeChunks(chunkObjects);
                if (!rawParsedObj) {
                    throw new Error('All parallel marking scheme batches failed to produce valid JSON.');
                }
            }

            const parsedObj = this.canonicalizeParsedScheme(rawParsedObj);
            assertNoDuplicateQuestionsInMarkScheme(parsedObj, auditContext?.sourceFileName);

            if (!allChunksSucceeded && parsedObj) {
                parsedObj.documentCompleteness = {
                    ...(parsedObj.documentCompleteness || {}),
                    isComplete: false,
                    reason: 'One or more parallel mark scheme chunks failed to parse'
                };
            }
            console.log(`✅ [MarkingSchemeParser] Successfully parsed custom scheme.`);

            if (allChunksSucceeded && parsedObj && parsedObj.questions && Object.keys(parsedObj.questions).length > 0) {
                if (this.memoryCache.size > 100) {
                    const firstKey = this.memoryCache.keys().next().value;
                    if (firstKey) this.memoryCache.delete(firstKey);
                }
                this.memoryCache.set(cacheKey, parsedObj);

                // Fire-and-forget write to Firestore parse cache.
                // NOTE: Official past-paper auto-persistence is NOT done here — it is gated by a completeness
                // check in `persistOfficialPastPaperIfComplete` (needs the question paper to cross-verify).
                try {
                    const db = getFirestore();
                    if (db) {
                        void db.collection('parsedMarkingSchemesCache').doc(cacheKey).set({
                            parsedScheme: parsedObj,
                            pageCount: base64Images.length,
                            examDetails: parsedObj.examDetails || null,
                            createdAt: new Date().toISOString()
                        }).catch(() => {});
                    }
                } catch {}
            }

            return parsedObj;

        } catch (error) {
            if (error instanceof UserFacingError) {
                throw error;
            }
            console.error('❌ [MarkingSchemeParser] Failed to parse custom marking scheme:', error);
            // On failure, return null so the pipeline safely falls back to standard behavior
            return null;
        }
    }

    /**
     * Checks whether a parsed scheme is an official past paper from a recognized exam board
     * (e.g. AQA, Edexcel, OCR, WJEC, Eduqas, CIE, Cambridge, CCEA) with a valid paper code and >= 3 questions.
     */
    static isOfficialPastPaperScheme(parsedObj: any): boolean {
        if (!parsedObj || typeof parsedObj !== 'object') return false;
        const details = parsedObj.examDetails;
        if (!details || typeof details !== 'object') return false;

        if (
            details.isOfficial === false ||
            details.isPractice === true ||
            details.isMock === true
        ) {
            return false;
        }
        if (details.isUnofficialOrPractice === true) {
            const rawDisclaimer = String(details.sourceDisclaimer || details.disclaimer || '').trim();
            if (!rawDisclaimer || !isArchiveHostWatermarkOnly(rawDisclaimer)) {
                return false;
            }
        }

        const board = String(details.board || '').trim();
        const paperCode = String(details.paperCode || '').trim();
        const subject = String(details.subject || '').trim();
        const questions = parsedObj.questions;

        if (!isWhitelistedOfficialExamBoard(board)) return false;

        if (!paperCode || /^(uploaded|custom|unknown|n\/a|none)$/i.test(paperCode)) return false;
        if (paperCode.length < 3 || !/[0-9]/.test(paperCode)) return false;

        if (!subject) return false;

        if (!questions || typeof questions !== 'object' || Object.keys(questions).length < 3) return false;

        // Reject unofficial/practice/mock/rewritten papers (e.g. MarkMe, SaveMyExams, PMT)
        const metadataTexts: string[] = [
            board,
            paperCode,
            subject,
            details.title,
            details.paperTitle,
            details.name,
            details.source,
            details.publisher,
            details.author,
            details.exam_series,
            details.date,
            details.notes,
            details.disclaimer,
            details.sourceDisclaimer,
            parsedObj.title,
            parsedObj.source,
            parsedObj.generalMarkingGuidance,
            parsedObj.documentCompleteness?.reason
        ].filter(Boolean).map(v => String(v));

        if (hasUnofficialPaperIndicators(metadataTexts.join(' '))) {
            return false;
        }

        const questionTexts: string[] = [];
        for (const qVal of Object.values(questions)) {
            if (!qVal || typeof qVal !== 'object') continue;
            const q = qVal as any;
            if (q.text) questionTexts.push(String(q.text));
            if (q.questionText) questionTexts.push(String(q.questionText));
            if (q.answer) questionTexts.push(String(q.answer));
            if (q.guidance) questionTexts.push(String(q.guidance));
            if (q.notes) questionTexts.push(String(q.notes));
            if (Array.isArray(q.marks)) {
                for (const m of q.marks) {
                    if (m?.answer) questionTexts.push(String(m.answer));
                    if (m?.comments) questionTexts.push(String(m.comments));
                }
            }
        }
        if (questionTexts.length > 0 && hasUnofficialPaperIndicators(questionTexts.join(' '))) {
            return false;
        }

        return true;
    }

    /**
     * Identifies whether a subject or paper code represents Mathematics or English Language.
     */
    static isMathematicsOrEnglishLanguage(subject?: string, paperCode?: string): boolean {
        const subj = String(subject || '').trim();
        const code = String(paperCode || '').trim();
        if (/\b(math|maths|mathematics)\b/i.test(subj)) return true;
        if (/\benglish\s+language\b/i.test(subj)) return true;
        if (/^(8300|1ma1|4ma1|4mb1|j560|c300|0580|0606)/i.test(code)) return true;
        if (/^(8700|1en0|4ea1|4eb1|j351|c700|0500|0522|0990)/i.test(code)) return true;
        return false;
    }

    /**
     * Checks whether an official marking scheme for the given code and series
     * already exists in Firestore (`markingSchemes`).
     * Checks both canonical doc IDs and the cached QuestionDetection catalog
     * to safely detect existing manual entries (including those with custom/UUID docIds).
     */
    static async schemeExistsInDatabase(
        board?: string,
        paperCode?: string,
        examSeries?: string
    ): Promise<boolean> {
        try {
            const rawCode = String(paperCode || '').trim();
            if (!rawCode) return false;

            const db = getFirestore();
            const norm = (s: string) => String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
            const slug = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            const targetNormCode = norm(rawCode);
            const targetSeriesYear = (examSeries || '').match(/\b(20\d{2})\b/)?.[1] || '';

            // 1. Direct canonical doc ID check in Firestore `markingSchemes`
            if (db && board && examSeries) {
                const msDocId = `official_${slug(board)}_${slug(rawCode)}_${slug(examSeries)}`;
                const msDoc = await db.collection('markingSchemes').doc(msDocId).get();
                if (msDoc.exists) return true;
            }

            // 2. Search cached in-memory marking schemes list (catches UUID/custom docIds)
            const schemes = await QuestionDetectionService.getInstance().getMarkingSchemesList();
            const matchedScheme = (schemes || []).some((s: any) => {
                const sCode = norm(s?.examDetails?.paperCode || s?.examDetails?.paper || s?.metadata?.exam_code || '');
                if (!sCode || (sCode !== targetNormCode && !sCode.includes(targetNormCode) && !targetNormCode.includes(sCode))) {
                    return false;
                }
                if (!targetSeriesYear) return true;
                const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || s?.metadata?.exam_series || '');
                return sSeries.includes(targetSeriesYear);
            });
            if (matchedScheme) return true;

            return false;
        } catch {
            return false;
        }
    }

    /**
     * Checks whether an official exam paper for the given code and series
     * already exists in Firestore (`fullExamPapers`).
     * Separated from `schemeExistsInDatabase` so a later Question Paper upload can still
     * enrich `fullExamPapers` even if the official mark scheme was already cataloged earlier.
     */
    static async examPaperExistsInDatabase(
        board?: string,
        paperCode?: string,
        examSeries?: string
    ): Promise<boolean> {
        try {
            const rawCode = String(paperCode || '').trim();
            if (!rawCode) return false;

            const db = getFirestore();
            const norm = (s: string) => String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
            const slug = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            const targetNormCode = norm(rawCode);
            const targetSeriesYear = (examSeries || '').match(/\b(20\d{2})\b/)?.[1] || '';

            // 1. Direct canonical doc ID checks in Firestore `fullExamPapers`
            if (db && board && examSeries) {
                const autoQpDocId = `official_paper_${slug(board)}_${slug(rawCode)}_${slug(examSeries)}`;
                const autoQpDoc = await db.collection('fullExamPapers').doc(autoQpDocId).get();
                if (autoQpDoc.exists) return true;

                const legacyQpDocId = `${slug(board)}_${slug(rawCode)}_${slug(examSeries)}`;
                const legacyQpDoc = await db.collection('fullExamPapers').doc(legacyQpDocId).get();
                if (legacyQpDoc.exists) return true;
            }

            // 2. Search cached in-memory full exam papers list
            const papers = await QuestionDetectionService.getInstance().getExamPapersList();
            const matchedPaper = (papers || []).some((p: any) => {
                const pCode = norm(p?.metadata?.exam_code || p?.examDetails?.paperCode || p?.metadata?.paperCode || '');
                if (!pCode || (pCode !== targetNormCode && !pCode.includes(targetNormCode) && !targetNormCode.includes(pCode))) {
                    return false;
                }
                if (!targetSeriesYear) return true;
                const pSeries = String(p?.metadata?.exam_series || p?.examDetails?.exam_series || p?.metadata?.date || '');
                return pSeries.includes(targetSeriesYear);
            });
            if (matchedPaper) return true;

            return false;
        } catch {
            return false;
        }
    }

    /**
     * Checks whether an official paper OR scheme for the given code and series
     * already exists in Firestore (`markingSchemes` or `fullExamPapers`).
     */
    static async paperExistsInDatabase(
        board?: string,
        paperCode?: string,
        examSeries?: string
    ): Promise<boolean> {
        const [hasScheme, hasPaper] = await Promise.all([
            this.schemeExistsInDatabase(board, paperCode, examSeries),
            this.examPaperExistsInDatabase(board, paperCode, examSeries)
        ]);
        return hasScheme || hasPaper;
    }

    /**
     * Collects the normalized (sub-)question keys and their max marks from a parsed scheme.
     * `subQuestionMaxScores` is primary; `questions` keys without a score are included with score 0
     * (they are flagged as incomplete by `assessSchemeCompleteness`).
     */
    private static collectSchemeScores(parsedScheme: any): Map<string, number> {
        const scores = new Map<string, number>();
        for (const [k, v] of Object.entries(parsedScheme?.subQuestionMaxScores || {})) {
            const nk = normQuestionKey(k);
            if (nk) scores.set(nk, Number(v) || 0);
        }
        for (const [k, v] of Object.entries(parsedScheme?.questions || {})) {
            const nk = normQuestionKey(k);
            if (!nk || scores.has(nk)) continue;
            scores.set(nk, sumMarkCodeWeights((v as any)?.marks) || 0);
        }
        return scores;
    }

    /**
     * Identifies official exam papers that contain optional-choice sections (e.g. GCSE/A-Level
     * English Literature set texts & poetry clusters, History options, Religious Studies themes,
     * Geography optional sections) where students answer only a subset of the printed questions,
     * so summing every question in the mark scheme exceeds the candidate's paper total.
     */
    static isMultiOptionPaperSubject(subject?: string, paperCode?: string): boolean {
        const s = String(subject || '').toLowerCase();
        const c = String(paperCode || '').toLowerCase();
        if (/\b(math|mathematics|further\s+maths|biology|chemistry|physics|combined\s+science|trilogy|synergy|english\s+language|computer\s+science)\b/i.test(s)) {
            return false;
        }
        if (/(?:^|[^a-z0-9])(8702|1et0|j352|c720|9et0|7712|7717|0475|9695|8145|1hi0|j410|j411|7041|7042|9hi0|0470|9489|8062|8063|1ra0|1rb0|j625|7062|9rs0|8035|1ga0|1gb0|j383|j384|7037|9ge0|0460|9696|8192|7192|7152|9pl0|wec11|wec12|wec13|wec14|9ec0|8ec0|7135|7136|9708)(?:[^a-z0-9]|$)/i.test(c)) {
            return true;
        }
        return /\b(english\s+literature|literature\s+in\s+english|history|religious\s+studies|geography|sociology|classical\s+civilisation|philosophy|politics|drama|theatre|film\s+studies|media\s+studies|law|economics|business|business\s+studies|psychology)\b/i.test(s);
    }

    /**
     * STRICT completeness check for an auto-persisted official marking scheme.
     * Rejects partial uploads (missing pages, selected questions only, single-question schemes).
     *
     * Checks:
     *  1. LLM self-report `documentCompleteness.isComplete` is not false
     *  2. Every question key has a positive max score
     *  3. Base question numbers are contiguous from 1..N (no gaps / missing trailing questions)
     *  4. Sub-question parts are contiguous within each base (1.1, 1.2, 1.3 ... / a, b, c ...)
     *  5. Sum of marks equals the paper's stated total (from question paper cover or mark scheme),
     *     OR for verified multi-option official schemes (e.g. English Literature 8702, History, RS)
     *     that pass Checks 1–4 with strong structural completeness (dc.isComplete === true, Q1..N >= 4,
     *     schemeTotalMarks >= 60, and schemeTotalMarks >= expectedTotalMarks when stated).
     */
    static assessSchemeCompleteness(parsedScheme: any, paperStatedTotal?: number | null): CompletenessReport {
        const reasons: string[] = [];
        const warnings: string[] = [];
        const scores = this.collectSchemeScores(parsedScheme);
        const schemeTotalMarks = Array.from(scores.values()).reduce((s, m) => s + m, 0);

        // 1. LLM self-reported completeness
        const dc = parsedScheme?.documentCompleteness;
        if (dc && (dc.isComplete === false || String(dc.isComplete).toLowerCase() === 'false')) {
            reasons.push(`Mark scheme reported as incomplete${dc.reason ? `: ${dc.reason}` : ''}`);
        }

        // 2. Every key must have a positive score
        const zeroScoreKeys = Array.from(scores.entries()).filter(([, m]) => !(m > 0)).map(([k]) => k);
        if (zeroScoreKeys.length > 0) {
            reasons.push(`Missing max score for: ${zeroScoreKeys.join(', ')}`);
        }

        // 3. Base question numbering contiguous 1..N
        const baseNums = Array.from(new Set(
            Array.from(scores.keys()).map(k => Number(getBaseQuestionNumber(k))).filter(n => Number.isInteger(n) && n > 0)
        )).sort((a, b) => a - b);
        const maxBase = baseNums.length > 0 ? baseNums[baseNums.length - 1] : 0;
        if (baseNums.length === 0) {
            reasons.push('No numbered questions found');
        } else {
            const missingBases: number[] = [];
            for (let i = 1; i <= maxBase; i++) if (!baseNums.includes(i)) missingBases.push(i);
            if (missingBases.length > 0) reasons.push(`Missing question(s): ${missingBases.join(', ')}`);
        }
        const reportedLast = toPositiveInt(getBaseQuestionNumber(String(dc?.lastQuestion || '')));
        if (reportedLast && reportedLast > maxBase) {
            reasons.push(`Mark scheme reports last question ${reportedLast} but only Q1–Q${maxBase} were extracted`);
        }

        // 4. Sub-question contiguity within each base
        let subQuestionCount = 0;
        for (const base of baseNums) {
            const b = String(base);
            const subParts = Array.from(scores.keys())
                .filter(k => getBaseQuestionNumber(k) === b && k !== b)
                .map(k => k.slice(b.length));
            subQuestionCount += subParts.length;
            if (subParts.length === 0) continue;

            const decimalIdx = subParts.map(p => p.match(/^\.(\d+)/)?.[1]).filter(Boolean).map(Number);
            const ROMANS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];
            const isRomanOnly = subParts.every(p => ROMANS.includes(p));
            const letterIdx = isRomanOnly ? [] : subParts.map(p => p.match(/^([a-z])/)?.[1]).filter(Boolean) as string[];

            if (isRomanOnly) {
                const maxIdx = Math.max(...subParts.map(p => ROMANS.indexOf(p)));
                const missing = ROMANS.slice(0, maxIdx + 1).filter(r => !subParts.includes(r)).map(r => `${b}${r}`);
                if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
            }

            if (decimalIdx.length > 0) {
                const uniq = Array.from(new Set(decimalIdx)).sort((x, y) => x - y);
                const max = uniq[uniq.length - 1];
                const missing: string[] = [];
                for (let i = 1; i <= max; i++) if (!uniq.includes(i)) missing.push(`${b}.${i}`);
                if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
            }
            if (letterIdx.length > 0) {
                const uniq = Array.from(new Set(letterIdx)).sort();
                const maxCode = uniq[uniq.length - 1].charCodeAt(0);
                const missing: string[] = [];
                for (let c = 97; c <= maxCode; c++) {
                    const ch = String.fromCharCode(c);
                    if (!uniq.includes(ch)) missing.push(`${b}${ch}`);
                }
                if (missing.length > 0) reasons.push(`Missing sub-question(s): ${missing.join(', ')}`);
            }
        }

        // 5. Total marks must match the paper's stated total (with calibrated support for multi-option official schemes)
        const schemeStatedTotal = toPositiveInt(parsedScheme?.examDetails?.paperTotalMarks);
        const paperTotal = toPositiveInt(paperStatedTotal);
        let expectedTotalMarks: number | null = null;
        let expectedTotalSource: CompletenessReport['expectedTotalSource'] = null;
        if (paperTotal) {
            expectedTotalMarks = paperTotal;
            expectedTotalSource = 'question_paper';
            if (schemeStatedTotal && schemeStatedTotal !== paperTotal) {
                warnings.push(`Mark scheme states ${schemeStatedTotal} marks but question paper states ${paperTotal}`);
            }
        } else if (schemeStatedTotal) {
            expectedTotalMarks = schemeStatedTotal;
            expectedTotalSource = 'mark_scheme';
        }

        const isMultiOptionScheme =
            parsedScheme?.examDetails?.hasOptionalQuestions === true ||
            this.isMultiOptionPaperSubject(
                parsedScheme?.examDetails?.subject,
                parsedScheme?.examDetails?.paperCode
            );
        const hasStrongStructuralCompleteness =
            reasons.length === 0 &&
            dc?.isComplete === true &&
            baseNums.length >= 4 &&
            schemeTotalMarks >= 60;

        if (!expectedTotalMarks) {
            if (isMultiOptionScheme && hasStrongStructuralCompleteness) {
                warnings.push(
                    `Multi-option official scheme verified structurally (Q1–Q${maxBase}, ${schemeTotalMarks} total option marks; single paper total not stated on cover)`
                );
            } else {
                reasons.push('Cannot verify completeness: paper total marks not stated on question paper cover or mark scheme');
            }
        } else if (schemeTotalMarks !== expectedTotalMarks) {
            if (isMultiOptionScheme && hasStrongStructuralCompleteness && schemeTotalMarks > expectedTotalMarks) {
                warnings.push(
                    `Multi-option official scheme: sum of all optional questions (${schemeTotalMarks} marks) exceeds candidate paper total (${expectedTotalMarks} marks)`
                );
            } else {
                reasons.push(`Mark scheme total (${schemeTotalMarks}) does not match paper total (${expectedTotalMarks}, from ${expectedTotalSource?.replace('_', ' ')})`);
            }
        }

        return {
            isComplete: reasons.length === 0,
            reasons,
            warnings,
            schemeTotalMarks,
            expectedTotalMarks,
            expectedTotalSource,
            baseQuestionCount: baseNums.length,
            subQuestionCount
        };
    }

    /**
     * STRICT completeness check that the uploaded QUESTION PAPER covers every question in the
     * (already verified complete) mark scheme. Rejects individual-question / partial-page uploads.
     */
    static assessQuestionPaperCompleteness(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>
    ): { isComplete: boolean; reasons: string[]; warnings: string[] } {
        const reasons: string[] = [];
        const warnings: string[] = [];
        const scores = this.collectSchemeScores(parsedScheme);

        const extractedTexts = new Map<string, string>(); // normKey -> text
        for (const q of extractedQuestions || []) {
            const nk = normQuestionKey(String(q.questionNumber || ''));
            const text = String(q.text || '').trim();
            if (nk && text && !extractedTexts.has(nk)) extractedTexts.set(nk, text);
        }
        const extractedBases = new Set(Array.from(extractedTexts.keys()).map(k => getBaseQuestionNumber(k) || k));
        const schemeBases = new Set(Array.from(scores.keys()).map(k => getBaseQuestionNumber(k) || k));

        const missingBases = Array.from(schemeBases).filter(b => !extractedBases.has(b)).sort(compareQuestionKeys);
        if (missingBases.length > 0) {
            reasons.push(`Question paper is missing question(s): ${missingBases.join(', ')}`);
        }

        const schemeKeySet = new Set<string>(scores.keys());

        // Every scheme leaf (sub-question, or base question with no sub-questions) must have extracted text
        const missingText: string[] = [];
        for (const nk of scores.keys()) {
            const base = getBaseQuestionNumber(nk) || nk;
            if (missingBases.includes(base)) continue; // already reported
            const hasSubs = Array.from(scores.keys()).some(k => k !== base && (getBaseQuestionNumber(k) || k) === base);
            if (nk === base && hasSubs) continue; // parent container of sub-questions
            const resolvedText = resolveSubQuestionTextWithChildRollup(nk, base, extractedTexts, schemeKeySet);
            if (!resolvedText) missingText.push(nk);
        }
        if (missingText.length > 0) {
            reasons.push(`No question text extracted for: ${missingText.sort(compareQuestionKeys).join(', ')}`);
        }

        const extraBases = Array.from(extractedBases).filter(b => !schemeBases.has(b));
        if (extraBases.length > 0) {
            warnings.push(`Ignoring question number(s) not in mark scheme: ${extraBases.join(', ')}`);
        }

        return { isComplete: reasons.length === 0, reasons, warnings };
    }

    /**
     * Checks whether all questions missing text in `extractedQuestions` are covered by
     * unattempted/blank mapped pages (`_isBlankMappedPage`) from the same upload.
     * Returns `canComplete: true` ONLY when every missing base question is mapped to at least
     * one blank page with image data, avoiding wasted LLM calls on partial or lined-paper uploads.
     */
    static selectBlankPagesCoveringMissingQuestions(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>,
        blankMappedPages?: BlankMappedPageForCatalog[]
    ): {
        canComplete: boolean;
        pagesToExtract: BlankMappedPageForCatalog[];
        missingBases: string[];
    } {
        if (!Array.isArray(blankMappedPages) || blankMappedPages.length === 0) {
            return { canComplete: false, pagesToExtract: [], missingBases: [] };
        }

        const scores = this.collectSchemeScores(parsedScheme);
        const extractedTexts = new Map<string, string>();
        for (const q of extractedQuestions || []) {
            const nk = normQuestionKey(String(q.questionNumber || ''));
            const text = String(q.text || '').trim();
            if (nk && text && !extractedTexts.has(nk)) extractedTexts.set(nk, text);
        }

        const schemeKeySet = new Set<string>(scores.keys());
        const missingBaseSet = new Set<string>();
        for (const nk of scores.keys()) {
            const base = getBaseQuestionNumber(nk) || nk;
            const hasSubs = Array.from(scores.keys()).some(k => k !== base && (getBaseQuestionNumber(k) || k) === base);
            if (nk === base && hasSubs) continue;
            const resolvedText = resolveSubQuestionTextWithChildRollup(nk, base, extractedTexts, schemeKeySet);
            if (!resolvedText) missingBaseSet.add(base);
        }

        const missingBases = Array.from(missingBaseSet).sort(compareQuestionKeys);
        if (missingBases.length === 0) {
            return { canComplete: false, pagesToExtract: [], missingBases: [] };
        }

        const coveredBases = new Set<string>();
        const pagesToExtract: BlankMappedPageForCatalog[] = [];
        for (const page of blankMappedPages) {
            if (!page?.imageData || !Array.isArray(page.questionNumbers) || page.questionNumbers.length === 0) {
                continue;
            }
            const pageBases = new Set(
                page.questionNumbers
                    .map(q => {
                        const nk = normQuestionKey(String(q || ''));
                        return nk ? (getBaseQuestionNumber(nk) || nk) : '';
                    })
                    .filter(Boolean)
            );
            const overlapsMissing = missingBases.some(b => pageBases.has(b));
            if (overlapsMissing) {
                pagesToExtract.push(page);
                missingBases.forEach(b => {
                    if (pageBases.has(b)) coveredBases.add(b);
                });
            }
        }

        const allMissingCovered = missingBases.every(b => coveredBases.has(b));
        if (!allMissingCovered || pagesToExtract.length === 0) {
            return { canComplete: false, pagesToExtract: [], missingBases };
        }

        return { canComplete: true, pagesToExtract, missingBases };
    }

    /**
     * Merges newly extracted blank-page question stems into the existing `extractedQuestions` list,
     * filling in empty-text stubs and appending any missing sub-question entries without mutating inputs.
     */
    static mergeExtractedBlankPageQuestions(
        existingQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
        blankPageQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>
    ): Array<{ questionNumber?: string | null; text?: string; parentText?: string }> {
        const merged = (existingQuestions || []).map(q => ({ ...q }));
        const indexByNormKey = new Map<string, number>();
        merged.forEach((q, idx) => {
            const nk = normQuestionKey(String(q.questionNumber || ''));
            if (nk && !indexByNormKey.has(nk)) indexByNormKey.set(nk, idx);
        });

        for (const bq of blankPageQuestions || []) {
            const nk = normQuestionKey(String(bq.questionNumber || ''));
            const text = String(bq.text || '').trim();
            if (!nk || !text) continue;
            const existingIdx = indexByNormKey.get(nk);
            if (existingIdx !== undefined) {
                if (!String(merged[existingIdx].text || '').trim()) {
                    merged[existingIdx] = {
                        ...merged[existingIdx],
                        text,
                        ...(bq.parentText && !merged[existingIdx].parentText ? { parentText: bq.parentText } : {})
                    };
                }
            } else {
                indexByNormKey.set(nk, merged.length);
                merged.push({
                    questionNumber: bq.questionNumber,
                    text,
                    ...(bq.parentText ? { parentText: bq.parentText } : {})
                });
            }
        }

        return merged;
    }

    /**
     * Lightweight background vision pass that extracts printed question stems/sub-questions from
     * unattempted exam pages skipped by Stage-2 classification so `fullExamPapers` can still be
     * cataloged cleanly.
     */
    static async extractQuestionsFromBlankPages(
        pagesToExtract: BlankMappedPageForCatalog[]
    ): Promise<Array<{ questionNumber: string; text: string; parentText?: string }>> {
        if (!Array.isArray(pagesToExtract) || pagesToExtract.length === 0) return [];

        const systemPrompt = `You extract printed exam question text from unattempted exam paper pages.
Return ONLY valid JSON matching this exact schema:
{
  "questions": [
    {
      "questionNumber": "13",
      "text": "Printed parent/introductory stem for question 13 (or empty string if none)",
      "subQuestions": [
        { "part": "ai", "text": "Printed text for part (a)(i)" },
        { "part": "aii", "text": "Printed text for part (a)(ii)" },
        { "part": "b", "text": "Printed text for part (b)" }
      ]
    }
  ]
}
Rules:
- Transcribe ONLY the printed exam question text (ignore page headers, footers, copyright notices, and blank dotted answer lines).
- Preserve all sub-question parts (e.g. a, b, a.i, a.ii, 1, 2) accurately.
- If a question has no sub-questions, set "subQuestions": [] and put the full printed question in "text".`;

        const extractBatch = async (
            batchPages: BlankMappedPageForCatalog[]
        ): Promise<Array<{ questionNumber: string; text: string; parentText?: string }>> => {
            const lightweightImages = await Promise.all(
                batchPages.map(p => ImageUtils.createLightweightCopy(p.imageData, 1200).catch(() => p.imageData))
            );

            const targetHints = batchPages
                .map((p, i) => `Image ${i + 1} (Page ${p.pageIndex + 1}): ${p.questionNumbers.join(', ')}`)
                .join('\n');

            const userPrompt = `Extract the printed exam question text from these unattempted exam page(s):\n${targetHints}`;

            const response = await ModelProvider.callGeminiChat(
                systemPrompt,
                userPrompt,
                lightweightImages,
                'gemini-3.7-flash',
                true,
                undefined,
                'markingScheme'
            );

            const parsed = JSON.parse(stripJsonCodeFences(response.content));
            const rawQuestions = Array.isArray(parsed?.questions) ? parsed.questions : [];
            const batchFlattened: Array<{ questionNumber: string; text: string; parentText?: string }> = [];

            for (const q of rawQuestions) {
                const baseNum = String(q?.questionNumber || '').trim();
                if (!baseNum) continue;
                const parentText = String(q?.text || '').trim();
                if (parentText) {
                    batchFlattened.push({ questionNumber: baseNum, text: parentText });
                }
                const subs = Array.isArray(q?.subQuestions) ? q.subQuestions : [];
                for (const sq of subs) {
                    const part = String(sq?.part || '')
                        .trim()
                        .replace(/^\.+/, '')
                        .replace(/([a-z])\.([a-z])/gi, '$1$2');
                    const subText = String(sq?.text || '').trim();
                    if (!part || !subText) continue;
                    const sep = /^\d/.test(part) ? '.' : '';
                    const combinedKey = `${baseNum}${sep}${part}`;
                    batchFlattened.push({
                        questionNumber: combinedKey,
                        text: subText,
                        ...(parentText ? { parentText } : {})
                    });
                }
            }
            return batchFlattened;
        };

        // Chunk large unattempted sections (e.g. 16+ pages) into 6-page batches with bounded concurrency (3)
        // so output stays within token limits and transcription accuracy remains high.
        const BLANK_EXTRACT_BATCH_SIZE = 6;
        const MAX_CONCURRENT_BATCHES = 3;
        const batches: BlankMappedPageForCatalog[][] = [];
        for (let i = 0; i < pagesToExtract.length; i += BLANK_EXTRACT_BATCH_SIZE) {
            batches.push(pagesToExtract.slice(i, i + BLANK_EXTRACT_BATCH_SIZE));
        }

        const flattened: Array<{ questionNumber: string; text: string; parentText?: string }> = [];
        for (let i = 0; i < batches.length; i += MAX_CONCURRENT_BATCHES) {
            const wave = batches.slice(i, i + MAX_CONCURRENT_BATCHES);
            const waveResults = await Promise.all(wave.map(b => extractBatch(b)));
            for (const res of waveResults) {
                flattened.push(...res);
            }
        }

        return flattened;
    }

    /**
     * Decoupled gated entry point for auto-persisting an official past paper:
     * - `markingSchemes`: persisted whenever the official mark scheme itself is verified complete
     *   (even on lined-paper / notebook student uploads where no printed question paper is present).
     * - `fullExamPapers`: persisted independently whenever the extracted question paper is ALSO
     *   verified complete (so a later Question Paper upload can enrich `fullExamPapers` even if
     *   the mark scheme was already cataloged earlier).
     * For Mathematics & English Language, each collection is checked separately to preserve curated data.
     */
    static async persistOfficialPastPaperIfComplete(params: {
        parsedScheme: any;
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
        paperStatedTotal?: number | null;
        auditContext?: AutoPersistenceAuditContext;
        isUnofficialOrPracticePaper?: boolean;
        documentEvidenceText?: string;
        blankMappedPages?: BlankMappedPageForCatalog[];
    }): Promise<{ persisted: boolean; schemePersisted?: boolean; paperPersisted?: boolean; report?: CompletenessReport }> {
        const {
            parsedScheme,
            extractedQuestions,
            paperStatedTotal,
            auditContext,
            isUnofficialOrPracticePaper,
            documentEvidenceText,
            blankMappedPages
        } = params;
        try {
            if (isUnofficialOrPracticePaper === true) {
                console.log(`🛡️ [AUTO-CATALOG] Skipped persisting unofficial/practice paper "${parsedScheme?.examDetails?.paperCode || auditContext?.sourceFileName || 'unknown'}" (flagged by document geometry).`);
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            // Not an official past paper -> silently ignore (custom / teacher / practice schemes are never cataloged)
            if (!this.isOfficialPastPaperScheme(parsedScheme)) {
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            const evidenceText = [
                documentEvidenceText || '',
                ...(extractedQuestions || []).flatMap(q => [q?.text || '', q?.parentText || ''])
            ].filter(Boolean).join(' ');
            if (hasUnofficialPaperIndicators(evidenceText)) {
                console.log(`🛡️ [AUTO-CATALOG] Skipped persisting unofficial/practice paper "${auditContext?.sourceFileName || parsedScheme.examDetails?.paperCode || 'unknown'}".`);
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            const board = parsedScheme.examDetails?.board;
            const paperCode = parsedScheme.examDetails?.paperCode;
            const examSeries = parsedScheme.examDetails?.exam_series || parsedScheme.examDetails?.date;
            const label = `${board || ''} ${paperCode || ''} ${examSeries || ''}`.trim();

            const isMathOrEnglish = this.isMathematicsOrEnglishLanguage(
                parsedScheme.examDetails?.subject,
                paperCode
            );

            const schemeReport = this.assessSchemeCompleteness(parsedScheme, paperStatedTotal);
            let effectiveExtractedQuestions = extractedQuestions;
            let paperReport = this.assessQuestionPaperCompleteness(parsedScheme, effectiveExtractedQuestions);

            let report: CompletenessReport = {
                ...schemeReport,
                isComplete: schemeReport.isComplete && paperReport.isComplete,
                reasons: [
                    ...schemeReport.reasons.map(r => `[scheme] ${r}`),
                    ...paperReport.reasons.map(r => `[paper] ${r}`)
                ],
                warnings: [...schemeReport.warnings, ...paperReport.warnings]
            };

            report.warnings.forEach(w => console.warn(`⚠️ [AUTO-CATALOG] ${label}: ${w}`));

            if (!schemeReport.isComplete) {
                console.log(`🚫 [AUTO-CATALOG] Skipped persisting ${label} — mark scheme is incomplete:`);
                schemeReport.reasons.forEach(r => console.log(`     • [scheme] ${r}`));
                return { persisted: false, schemePersisted: false, paperPersisted: false, report };
            }

            // 1. Persist complete official Mark Scheme to `markingSchemes` (decoupled from Question Paper completeness)
            let schemePersisted = false;
            const schemeBlockedByCurated = isMathOrEnglish
                ? await this.schemeExistsInDatabase(board, paperCode, examSeries)
                : false;

            if (schemeBlockedByCurated) {
                console.log(`🛡️ [AUTO-CATALOG] Skipped Maths/English marking scheme "${label}" — already exists in markingSchemes. Curated data preserved.`);
            } else {
                const schemeCtx: AutoPersistenceAuditContext = { ...(auditContext || {}), completeness: schemeReport };
                await this.saveOfficialSchemeToDatabase(parsedScheme, schemeCtx);
                schemePersisted = true;
            }

            // 2. If Question Paper is only missing questions from unattempted/blank mapped pages (skipped by Stage-2
            // classification in Marking Mode), extract their printed text in the background when `fullExamPapers`
            // does not yet have this paper.
            if (!paperReport.isComplete && Array.isArray(blankMappedPages) && blankMappedPages.length > 0) {
                const blankSelection = this.selectBlankPagesCoveringMissingQuestions(
                    parsedScheme,
                    effectiveExtractedQuestions,
                    blankMappedPages
                );
                if (blankSelection.canComplete) {
                    const alreadyInFullExamPapers = await this.examPaperExistsInDatabase(board, paperCode, examSeries);
                    if (!alreadyInFullExamPapers) {
                        try {
                            console.log(`📚 [AUTO-CATALOG] Extracting printed question text from ${blankSelection.pagesToExtract.length} unattempted page(s) for missing Q${blankSelection.missingBases.join(', ')} (${label})...`);
                            const blankExtracted = await this.extractQuestionsFromBlankPages(blankSelection.pagesToExtract);
                            if (blankExtracted.length > 0) {
                                effectiveExtractedQuestions = this.mergeExtractedBlankPageQuestions(
                                    effectiveExtractedQuestions,
                                    blankExtracted
                                );
                                paperReport = this.assessQuestionPaperCompleteness(parsedScheme, effectiveExtractedQuestions);
                                report = {
                                    ...schemeReport,
                                    isComplete: schemeReport.isComplete && paperReport.isComplete,
                                    reasons: [
                                        ...schemeReport.reasons.map(r => `[scheme] ${r}`),
                                        ...paperReport.reasons.map(r => `[paper] ${r}`)
                                    ],
                                    warnings: [...schemeReport.warnings, ...paperReport.warnings]
                                };
                            }
                        } catch (blankErr) {
                            console.warn(`⚠️ [AUTO-CATALOG] Background blank-page question extraction failed for ${label}:`, blankErr);
                        }
                    }
                }
            }

            // 3. Persist Question Paper to `fullExamPapers` independently when paper text is also complete
            let paperPersisted = false;
            if (paperReport.isComplete) {
                const paperBlockedByCurated = isMathOrEnglish
                    ? await this.examPaperExistsInDatabase(board, paperCode, examSeries)
                    : false;

                if (paperBlockedByCurated) {
                    console.log(`🛡️ [AUTO-CATALOG] Skipped Maths/English exam paper "${label}" — already exists in fullExamPapers. Curated data preserved.`);
                } else {
                    const paperCtx: AutoPersistenceAuditContext = { ...(auditContext || {}), completeness: report };
                    await this.saveOfficialExamPaperQuestionsToDatabase(parsedScheme, effectiveExtractedQuestions, paperCtx);
                    paperPersisted = true;
                }
            } else {
                const reasonSummary = paperReport.reasons.length > 0 ? paperReport.reasons.join('; ') : 'question paper incomplete';
                console.log(`📚 [AUTO-CATALOG] Cataloged official mark scheme for ${label} (${schemeReport.baseQuestionCount} questions / ${schemeReport.schemeTotalMarks} marks); skipped fullExamPapers (${reasonSummary}).`);
            }

            if (schemePersisted && paperPersisted) {
                console.log(`✅ [AUTO-CATALOG] Completeness verified for ${label}: ${report.baseQuestionCount} questions / ${report.subQuestionCount} sub-questions / ${report.schemeTotalMarks} marks (matches ${report.expectedTotalSource?.replace('_', ' ')} total).`);
            }

            return {
                persisted: schemePersisted || paperPersisted,
                schemePersisted,
                paperPersisted,
                report
            };
        } catch (err) {
            console.warn('⚠️ [AUTO-CATALOG] Completeness-gated persistence failed:', err);
            return { persisted: false, schemePersisted: false, paperPersisted: false };
        }
    }

    /**
     * Persists an official non-Maths/non-English-Language past paper marking scheme
     * into the Firestore `markingSchemes` collection so future uploads of the same paper
     * are automatically graded without requiring the user to re-upload the mark scheme.
     *
     * ⚠️ Call via `persistOfficialPastPaperIfComplete` — this method does NOT verify completeness.
     */
    static async saveOfficialSchemeToDatabase(
        parsedObj: any,
        auditContext?: AutoPersistenceAuditContext
    ): Promise<string | null> {
        try {
            if (!this.isOfficialPastPaperScheme(parsedObj)) {
                return null;
            }
            const db = getFirestore();
            if (!db) return null;

            const details = parsedObj.examDetails || {};
            const rawBoard = String(details.board || '').trim();
            const board = /^(?:wjec\s*\/?\s*)?eduqas$/i.test(rawBoard) ? 'WJEC Eduqas' : rawBoard;
            const paperCode = String(details.paperCode || '').trim().toUpperCase();
            const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
                details.subject,
                details.qualification,
                { board, paperCode }
            );
            const examSeries = String(details.exam_series || details.date || 'Unknown').trim();
            const subject = cleanSubj;
            const qualification = (cleanQual || 'GCSE').replace(/\s*\(9-1\)\s*/gi, '').trim() || 'GCSE';
            const tier = String(details.tier || 'N/A').trim();

            const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            const docId = `official_${slug(board)}_${slug(paperCode)}_${slug(examSeries)}`;

            const existingDoc = await db.collection('markingSchemes').doc(docId).get();
            if (existingDoc.exists) {
                const existingData = existingDoc.data();
                // Never overwrite a manually curated scheme that happens to share this doc ID
                if (!isAutoPersistedDoc(existingData)) {
                    return docId;
                }
                // For Maths & English Language, never overwrite an existing document
                if (this.isMathematicsOrEnglishLanguage(subject, paperCode)) {
                    return docId;
                }
                const existingQCount = Object.keys(existingData?.questions || {}).length;
                const newQCount = Object.keys(parsedObj.questions || {}).length;
                const existingVersion = Number(existingData?.autoPersistVersion || 0);
                if (
                    existingVersion >= AUTO_PERSIST_SCHEMA_VERSION &&
                    existingQCount >= newQCount &&
                    existingData?.subQuestionMaxScores
                ) {
                    return docId;
                }
            }

            const rawSubScores = parsedObj.subQuestionMaxScores || {};
            const subQuestionMaxScores: Record<string, number> = {};
            for (const [k, v] of Object.entries(rawSubScores)) {
                const cleanKey = String(k).trim().replace(/^0+(?=\d)/, '');
                if (cleanKey) {
                    subQuestionMaxScores[cleanKey] = Number(v) || 0;
                }
            }

            // Canonicalize question keys (e.g. "01.1" -> "1.1") and strip redundant internal fields
            // (questionNumber, totalMarks, maxMarks) while keeping subQuestionMaxScores as the single budget source.
            const questionsToSave: Record<string, any> = {};
            for (const [qKey, qVal] of Object.entries(parsedObj.questions || {})) {
                const cleanKey = String(qKey).trim().replace(/^0+(?=\d)/, '');
                if (!qVal || typeof qVal !== 'object') {
                    questionsToSave[cleanKey] = qVal;
                    continue;
                }
                const qObj = qVal as any;
                const fromScores = Number(subQuestionMaxScores[cleanKey]) || Number(rawSubScores[qKey]) || 0;
                const qMarks = fromScores || sumMarkCodeWeights(qObj.marks);
                if (qMarks > 0 && !subQuestionMaxScores[cleanKey]) {
                    subQuestionMaxScores[cleanKey] = qMarks;
                }

                const cleanQuestionEntry: Record<string, any> = {
                    answer: qObj.answer ?? '',
                    marks: Array.isArray(qObj.marks) ? qObj.marks : []
                };
                if (qObj.paradigm) cleanQuestionEntry.paradigm = qObj.paradigm;
                if (typeof qObj.contentMaxMarks === 'number' && qObj.contentMaxMarks > 0) {
                    cleanQuestionEntry.contentMaxMarks = qObj.contentMaxMarks;
                }
                if (typeof qObj.spagMaxMarks === 'number' && qObj.spagMaxMarks > 0) {
                    cleanQuestionEntry.spagMaxMarks = qObj.spagMaxMarks;
                }
                if (Array.isArray(qObj.levels) && qObj.levels.length > 0) cleanQuestionEntry.levels = qObj.levels;
                if (Array.isArray(qObj.indicativeContent) && qObj.indicativeContent.length > 0) {
                    cleanQuestionEntry.indicativeContent = qObj.indicativeContent;
                }
                if (qObj.guidance) cleanQuestionEntry.guidance = qObj.guidance;

                questionsToSave[cleanKey] = cleanQuestionEntry;
            }

            const summedMarks = Object.values(subQuestionMaxScores).reduce((sum: number, v: any) => sum + (Number(v) || 0), 0);
            const statedPaperTotal = toPositiveInt(parsedObj?.examDetails?.paperTotalMarks);
            const isMultiOption =
                parsedObj?.examDetails?.hasOptionalQuestions === true ||
                this.isMultiOptionPaperSubject(subject, paperCode);
            const totalMarks = (isMultiOption && statedPaperTotal && summedMarks > statedPaperTotal)
                ? statedPaperTotal
                : summedMarks;
            const uniqueBaseQuestions = new Set(
                Object.keys(questionsToSave).map(k => getBaseQuestionNumber(k) || k)
            );

            const normalizedExamDetails = {
                board,
                subject,
                qualification,
                paperCode,
                tier,
                exam_series: examSeries
            };

            const nowIso = new Date().toISOString();
            const existingCreatedAt = existingDoc.exists ? existingDoc.data()?.createdAt : null;
            const existingUploadedAt = existingDoc.exists ? existingDoc.data()?.uploadedAt : null;

            await db.collection('markingSchemes').doc(docId).set({
                examDetails: normalizedExamDetails,
                questions: questionsToSave,
                subQuestionMaxScores,
                generalMarkingGuidance: parsedObj.generalMarkingGuidance || '',
                totalQuestions: uniqueBaseQuestions.size,
                totalSubQuestions: Object.keys(questionsToSave).length,
                totalMarks: totalMarks || 100,
                autoPersistVersion: AUTO_PERSIST_SCHEMA_VERSION,
                persistenceType: 'auto',
                persistenceAudit: {
                    persistenceType: 'auto',
                    source: 'marking_pipeline',
                    persistedAt: nowIso,
                    triggeredByUserId: auditContext?.userId || null,
                    triggeredBySessionId: auditContext?.sessionId || null,
                    sourceFileName: auditContext?.sourceFileName || null,
                    extractionModel: 'gemini-3.7-flash',
                    completenessVerified: auditContext?.completeness?.isComplete === true,
                    completeness: auditContext?.completeness
                        ? {
                            schemeTotalMarks: auditContext.completeness.schemeTotalMarks,
                            expectedTotalMarks: auditContext.completeness.expectedTotalMarks,
                            expectedTotalSource: auditContext.completeness.expectedTotalSource,
                            baseQuestionCount: auditContext.completeness.baseQuestionCount,
                            subQuestionCount: auditContext.completeness.subQuestionCount,
                            warnings: auditContext.completeness.warnings
                        }
                        : null
                },
                uploadedAt: existingUploadedAt || nowIso,
                createdAt: existingCreatedAt || nowIso
            });

            QuestionDetectionService.invalidateSchemesCache();
            console.log(`📚 [AUTO-CATALOG] Saved official ${board} ${subject} (${paperCode} - ${examSeries}, ${totalMarks} marks) marking scheme to Firestore markingSchemes/${docId}!`);
            return docId;
        } catch (err) {
            console.warn('⚠️ [AUTO-CATALOG] Failed to save official marking scheme to database:', err);
            return null;
        }
    }

    /**
     * Saves extracted question stems from a full past paper upload into `fullExamPapers`
     * so future question-level text detection (`QuestionDetectionService.detectQuestion`)
     * can match individual questions from this paper.
     */
    static async saveOfficialExamPaperQuestionsToDatabase(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
        auditContext?: AutoPersistenceAuditContext
    ): Promise<void> {
        try {
            if (!this.isOfficialPastPaperScheme(parsedScheme)) return;
            if (!Array.isArray(extractedQuestions) || extractedQuestions.length < 3) return;

            const db = getFirestore();
            if (!db) return;

            const details = parsedScheme.examDetails || {};
            const rawBoard = String(details.board || '').trim();
            const board = /^(?:wjec\s*\/?\s*)?eduqas$/i.test(rawBoard) ? 'WJEC Eduqas' : rawBoard;
            const paperCode = String(details.paperCode || '').trim().toUpperCase();
            const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
                details.subject,
                details.qualification,
                { board, paperCode }
            );
            const examSeries = String(details.exam_series || details.date || 'Unknown').trim();
            const subject = cleanSubj;
            const qualification = (cleanQual || 'GCSE').replace(/\s*\(9-1\)\s*/gi, '').trim() || 'GCSE';
            const tier = String(details.tier || 'N/A').trim();

            const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            const docId = `official_paper_${slug(board)}_${slug(paperCode)}_${slug(examSeries)}`;

            const normKey = normQuestionKey;

            // --- 1. Official mark scheme is the source of truth for WHICH (sub-)questions exist and their marks ---
            const rawScores: Record<string, any> = parsedScheme.subQuestionMaxScores || {};
            const schemeScores = new Map<string, number>(); // normKey -> marks
            const schemeDisplayKey = new Map<string, string>(); // normKey -> original display key
            for (const [k, v] of Object.entries(rawScores)) {
                const nk = normKey(k);
                if (!nk) continue;
                schemeScores.set(nk, Number(v) || 0);
                schemeDisplayKey.set(nk, String(k).trim().replace(/^0+(?=\d)/, ''));
            }
            for (const [k, v] of Object.entries(parsedScheme.questions || {})) {
                const nk = normKey(k);
                if (!nk || schemeScores.has(nk)) continue;
                schemeScores.set(nk, sumMarkCodeWeights((v as any)?.marks) || 0);
                schemeDisplayKey.set(nk, String(k).trim().replace(/^0+(?=\d)/, ''));
            }
            const totalPaperMarks = Array.from(schemeScores.values()).reduce((s, m) => s + m, 0) || 100;

            // --- 2. Collect texts extracted from the student paper ---
            const parentStems = new Map<string, string[]>(); // base -> unique intro stems (in order)
            const fallbackParentText = new Map<string, string>(); // base -> parentText seen on sub-questions
            const subTexts = new Map<string, string>(); // normKey -> sub-question text
            for (const q of extractedQuestions) {
                const nk = normKey(String(q.questionNumber || ''));
                const qText = String(q.text || '').trim();
                if (!nk) continue;
                const baseNum = getBaseQuestionNumber(nk) || nk;
                if (nk === baseNum) {
                    if (!qText) continue;
                    const stems = parentStems.get(baseNum) || [];
                    if (!stems.some(s => s === qText || s.includes(qText))) stems.push(qText);
                    parentStems.set(baseNum, stems);
                } else {
                    if (qText && !subTexts.has(nk)) subTexts.set(nk, qText);
                    const pText = String(q.parentText || '').trim();
                    if (pText && !fallbackParentText.has(baseNum)) fallbackParentText.set(baseNum, pText);
                }
            }

            // --- 3. Determine the set of base questions & sub-question keys ---
            const schemeHasKeys = schemeScores.size > 0;
            const allSubKeys = new Set<string>();
            schemeScores.forEach((_, nk) => allSubKeys.add(nk));
            if (!schemeHasKeys) subTexts.forEach((_, nk) => allSubKeys.add(nk));

            const baseNums = new Set<string>();
            allSubKeys.forEach(nk => baseNums.add(getBaseQuestionNumber(nk) || nk));
            if (!schemeHasKeys) parentStems.forEach((_, b) => baseNums.add(b));

            const subTextValues = new Set(Array.from(subTexts.values()));
            const missingTextKeys: string[] = [];
            const questionsMap: Record<string, any> = {};

            for (const baseNum of baseNums) {
                const subKeys = Array.from(allSubKeys)
                    .filter(nk => nk !== baseNum && (getBaseQuestionNumber(nk) || nk) === baseNum)
                    .sort(compareQuestionKeys);

                const sub_questions = subKeys.map(nk => {
                    const displayKey = schemeDisplayKey.get(nk) || nk;
                    // Relative part: "1.2" -> "2", "1a" -> "a", "1ai" -> "ai"
                    let relativePart = displayKey.startsWith(baseNum) ? displayKey.slice(baseNum.length) : displayKey;
                    if (relativePart.startsWith('.')) relativePart = relativePart.substring(1);
                    const text = resolveSubQuestionTextWithChildRollup(nk, baseNum, subTexts, allSubKeys);
                    if (!text) missingTextKeys.push(displayKey);
                    const marks = schemeScores.get(nk);
                    return {
                        question_part: relativePart,
                        question_text: text,
                        marks: marks || undefined,
                        ...(text ? {} : { text_missing: true })
                    };
                });

                // Parent stem: shared intro text only (exclude anything that is actually a sub-question's text)
                const stems = (parentStems.get(baseNum) || []).filter(s => !subTextValues.has(s));
                const stemText = stems.join('\n') || fallbackParentText.get(baseNum) || '';

                if (!stemText && sub_questions.length === 0) continue;

                // Parent marks are ALWAYS reconciled with the sum of sub-question marks
                const subSum = sub_questions.reduce((s, sq) => s + (Number(sq.marks) || 0), 0);
                const parentMarks = sub_questions.length > 0 ? subSum : (schemeScores.get(baseNum) || 0);

                questionsMap[baseNum] = {
                    question_number: baseNum,
                    question_text: stemText,
                    marks: parentMarks || undefined,
                    sub_questions
                };
            }

            const questionsArray = Object.values(questionsMap).sort((a: any, b: any) =>
                compareQuestionKeys(String(a.question_number), String(b.question_number))
            );
            const totalSubQuestions = questionsArray.reduce((s: number, q: any) => s + (q.sub_questions?.length || 0), 0);
            const reconciledTotal = questionsArray.reduce((s: number, q: any) => s + (Number(q.marks) || 0), 0);

            // --- 4. Skip redundant writes / never overwrite manual docs ---
            const existingSnap = await db.collection('fullExamPapers').doc(docId).get();
            if (existingSnap.exists) {
                const existingData = existingSnap.data();
                if (!isAutoPersistedDoc(existingData)) return;
                // For Maths & English Language, never overwrite an existing document
                if (this.isMathematicsOrEnglishLanguage(subject, paperCode)) {
                    return;
                }
                const existingQuestions: any[] = Array.isArray(existingData?.questions)
                    ? existingData!.questions
                    : Object.values(existingData?.questions || {});
                const existingSubCount = existingQuestions.reduce((s: number, q: any) => s + (q?.sub_questions?.length || 0), 0);
                const existingVersion = Number(existingData?.autoPersistVersion || 0);
                if (
                    existingVersion >= AUTO_PERSIST_SCHEMA_VERSION &&
                    existingQuestions.length >= questionsArray.length &&
                    existingSubCount >= totalSubQuestions
                ) {
                    return;
                }
            }

            if (missingTextKeys.length > 0) {
                console.warn(`⚠️ [AUTO-CATALOG] ${missingTextKeys.length} sub-question(s) present in mark scheme but no stem text was extracted: ${missingTextKeys.join(', ')} (saved with text_missing=true)`);
            }
            if (schemeHasKeys && reconciledTotal !== totalPaperMarks) {
                console.warn(`⚠️ [AUTO-CATALOG] Reconciled question marks (${reconciledTotal}) != mark scheme total (${totalPaperMarks}) for ${docId}`);
            }

            if (questionsArray.length < 2) return;

            const nowIso = new Date().toISOString();
            const existingCreatedAt = existingSnap.exists ? existingSnap.data()?.createdAt : null;

            const paperPartMatch = paperCode.match(/\/(\d+)/);
            const paperNumStr = paperPartMatch ? `Paper ${paperPartMatch[1]}` : paperCode;
            const paperTitle = `${board} ${qualification} ${subject} ${paperNumStr}${tier && tier !== 'N/A' ? ` (${tier})` : ''}`.replace(/\s+/g, ' ').trim();

            const metadataBlock = {
                exam_board: board,
                subject,
                paper_title: paperTitle,
                tier,
                exam_code: paperCode,
                qualification,
                exam_series: examSeries,
                total_questions: questionsArray.length,
                total_marks: totalPaperMarks
            };

            await db.collection('fullExamPapers').doc(docId).set({
                metadata: metadataBlock,
                questions: questionsArray,
                totalQuestions: questionsArray.length,
                totalSubQuestions,
                totalMarks: totalPaperMarks,
                autoPersistVersion: AUTO_PERSIST_SCHEMA_VERSION,
                persistenceType: 'auto',
                persistenceAudit: {
                    persistenceType: 'auto',
                    source: 'marking_pipeline',
                    persistedAt: nowIso,
                    triggeredByUserId: auditContext?.userId || null,
                    triggeredBySessionId: auditContext?.sessionId || null,
                    sourceFileName: auditContext?.sourceFileName || null,
                    extractionModel: 'gemini-3.7-flash',
                    completenessVerified: auditContext?.completeness?.isComplete === true,
                    completeness: auditContext?.completeness
                        ? {
                            schemeTotalMarks: auditContext.completeness.schemeTotalMarks,
                            expectedTotalMarks: auditContext.completeness.expectedTotalMarks,
                            expectedTotalSource: auditContext.completeness.expectedTotalSource,
                            baseQuestionCount: auditContext.completeness.baseQuestionCount,
                            subQuestionCount: auditContext.completeness.subQuestionCount,
                            warnings: auditContext.completeness.warnings
                        }
                        : null
                },
                createdAt: existingCreatedAt || nowIso
            });

            QuestionDetectionService.invalidatePapersCache();
            console.log(`📄 [AUTO-CATALOG] Saved ${questionsArray.length} questions / ${totalSubQuestions} sub-questions (${reconciledTotal} marks) to Firestore fullExamPapers/${docId}!`);
        } catch (err) {
            console.warn('⚠️ [AUTO-CATALOG] Failed to save official exam paper questions to database:', err);
        }
    }

    /**
     * Looks up a previously cataloged official marking scheme in `markingSchemes` by paperCode / series / subject hint.
     * Used during Stage 1/2 geometry checks so future uploads of a cataloged non-Maths/English paper
     * (e.g. "AQA 8461/1H") can be graded automatically without requiring the user to attach the mark scheme.
     */
    static async findCatalogedSchemeByPaperHint(
        paperCodeHint?: string,
        subjectHint?: string,
        examSeriesHint?: string,
        options?: { requireExplicitSeriesIfAmbiguous?: boolean }
    ): Promise<any | null> {
        try {
            const rawHint = String(paperCodeHint || '').trim();
            if (!rawHint) return null;

            const normCode = (c: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');

            // Extract ALL canonical paper code candidates (2-segment e.g. "8461/1H", "1MA1/1H", "J247/01"
            // AND 3-segment e.g. "8464/B/1F", "8464/C/2H").
            // Support slash/hyphen/underscore separators (including inside filenames like "AQA_8464_B_1F_June_2023.pdf")
            // as well as space-separated codes like "8464 B 1F" where segments contain digits or single-letter tiers/components.
            // Prefer more-specific (3-segment) candidates first.
            const delimCodeRegex = /(?<![0-9A-Z])([A-Z0-9]\d{3}[A-Z]\d{2}[\/\-_]\d|[0-9A-Z]{4,6}(?:[\/\-_][0-9A-Z]{1,3}){1,2})(?![0-9A-Z])/gi;
            const spaceCodeRegex = /(?<![0-9A-Z])([0-9A-Z]{4,6}(?:\s+(?:[0-9]{1,3}[A-Z]?|[A-Z][0-9]{1,2}|[A-Z])){1,2})(?![0-9A-Z])/gi;
            const rawMatches = [
                ...Array.from(rawHint.matchAll(delimCodeRegex), m => normCode(m[1])),
                ...Array.from(rawHint.matchAll(spaceCodeRegex), m => normCode(m[1]))
            ];
            const candidates = Array.from(new Set(
                (rawMatches.length > 0 ? rawMatches : [normCode(rawHint)])
                    .filter(c => c.length >= 4 && /[0-9]/.test(c))
            )).sort((a, b) => {
                const segDiff = b.split('/').length - a.split('/').length;
                return segDiff !== 0 ? segDiff : b.length - a.length;
            });
            if (candidates.length === 0) return null;

            const schemes = await QuestionDetectionService.getInstance().getMarkingSchemesList();
            if (!schemes || schemes.length === 0) return null;

            // Match candidates in order of specificity using exact normalized code equality
            // (never substring `.includes()`, which would dangerously match "8464/B" to "8464/B/1H").
            let matchingCodeSchemes: any[] = [];
            for (const candidate of candidates) {
                const exact = schemes.filter((s: any) => {
                    const sCode = normCode(s?.examDetails?.paperCode || s?.examDetails?.paper || '');
                    return sCode === candidate;
                });
                if (exact.length > 0) {
                    matchingCodeSchemes = exact;
                    break;
                }
            }

            if (matchingCodeSchemes.length === 0) return null;

            // Never return an unofficial/practice scheme if any exist in the catalog
            matchingCodeSchemes = matchingCodeSchemes.filter((s: any) => {
                const d = s?.examDetails || {};
                if (
                    d.isOfficial === false ||
                    d.isUnofficialOrPractice === true ||
                    d.isPractice === true ||
                    d.isMock === true
                ) {
                    return false;
                }
                const meta = [
                    d.title,
                    d.paperTitle,
                    d.name,
                    d.source,
                    d.publisher,
                    d.author,
                    d.exam_series,
                    d.date,
                    d.notes,
                    d.disclaimer,
                    d.sourceDisclaimer,
                    s?.title,
                    s?.source,
                    s?.generalMarkingGuidance,
                    s?.documentCompleteness?.reason
                ].filter(Boolean).join(' ');
                return !hasUnofficialPaperIndicators(meta);
            });
            if (matchingCodeSchemes.length === 0) return null;

            // Enforce examSeriesHint (year & season) even when matchingCodeSchemes.length === 1
            let filtered = matchingCodeSchemes;
            if (examSeriesHint && String(examSeriesHint).trim()) {
                const hintStr = String(examSeriesHint).trim();
                const yearMatch = hintStr.match(/\b(20\d{2})\b/)?.[1];
                if (yearMatch) {
                    filtered = filtered.filter((s: any) => {
                        const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || '').trim();
                        return sSeries.includes(yearMatch);
                    });
                    if (filtered.length === 0) return null;
                }

                const seasonGroup = (str: string) => {
                    const lower = str.toLowerCase();
                    if (/\b(june|may|summer)\b/.test(lower)) return 'summer';
                    if (/\b(november|nov|autumn)\b/.test(lower)) return 'autumn';
                    if (/\b(january|jan|winter)\b/.test(lower)) return 'winter';
                    return '';
                };
                const hintSeason = seasonGroup(hintStr);
                if (hintSeason) {
                    const seasonCompatible = filtered.filter((s: any) => {
                        const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || '');
                        const sSeason = seasonGroup(sSeries);
                        return !sSeason || sSeason === hintSeason;
                    });
                    if (seasonCompatible.length === 0) return null;
                    const exactSeason = seasonCompatible.filter((s: any) => {
                        const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || '');
                        return seasonGroup(sSeries) === hintSeason;
                    });
                    filtered = exactSeason.length > 0 ? exactSeason : seasonCompatible;
                }
            }

            // Filter and tie-break by subjectHint when provided
            if (subjectHint && String(subjectHint).trim()) {
                const compatible = filtered.filter((s: any) =>
                    areSubjectsCompatible(subjectHint, s?.examDetails?.subject)
                );
                if (compatible.length === 0) return null;
                const normSubj = (x?: string) => cleanSubjectAndQualification(x).subject.toLowerCase().trim();
                const targetSubj = normSubj(subjectHint);
                const exactSubj = compatible.filter((s: any) => normSubj(s?.examDetails?.subject) === targetSubj);
                filtered = exactSubj.length > 0 ? exactSubj : compatible;
            }

            const validCandidates = filtered.filter((s: any) => s?.questions && Object.keys(s.questions).length > 0);
            if (validCandidates.length === 0) return null;

            // 🛡️ [MULTI-YEAR AMBIGUITY GUARD]:
            // When multiple distinct exam series/years exist for the same paper code (e.g. 1MA1/1H 2019–2024)
            // and the caller has NO explicit 4-digit year hint, NEVER guess an arbitrary year (filtered[0]).
            // Returning null forces the caller to disambiguate via question-text snippet containment.
            const requireExplicitSeries = options?.requireExplicitSeriesIfAmbiguous !== false;
            const hasExplicitYear = Boolean(examSeriesHint && /\b20\d{2}\b/.test(String(examSeriesHint)));
            if (requireExplicitSeries && !hasExplicitYear && validCandidates.length > 1) {
                const distinctSeries = new Set(
                    validCandidates
                        .map((s: any) => String(s?.examDetails?.exam_series || s?.examDetails?.date || '').trim().toLowerCase())
                        .filter(Boolean)
                );
                if (distinctSeries.size > 1) {
                    return null;
                }
            }

            const chosen = validCandidates[0];

            return {
                id: chosen.id,
                examDetails: chosen.examDetails,
                questions: chosen.questions,
                subQuestionMaxScores: chosen.subQuestionMaxScores || {},
                generalMarkingGuidance: chosen.generalMarkingGuidance || ''
            };
        } catch (err) {
            return null;
        }
    }
}
