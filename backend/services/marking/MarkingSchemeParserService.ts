import crypto from 'crypto';
import { ModelProvider } from '../../utils/ModelProvider.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { getFirestore } from '../../config/firebase.js';
import { isEvalColdCache, namespaceMemoryKey, resolveCacheCollection } from '../../utils/EvalEnvironment.js';
import { recordPassiveFirestoreCacheHit } from '../../utils/ProductionCassetteRecorder.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { QuestionDetectionService } from './questionDetectionService.js';
import { getBaseQuestionNumber, getScopedBaseQuestionNumber, extractQuestionScopePrefix, combineQuestionAndPart } from '../../utils/TextNormalizationUtils.js';
import { normalizePackQuestionNumber, normalizeSourcePaperId } from './DuplicateQuestionScopeService.js';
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
import {
    normQuestionKey as curriculumNormQuestionKey,
    compareCanonicalQuestionKeys,
    sumSchemeMarkWeights,
    evaluateMarkSchemeProvenance,
    buildCatalogDocId,
    resolvePaperIdentity
} from '../../domain/curriculum/index.js';
import { AdminAlertService } from '../AdminAlertService.js';
import {
    CatalogCompletenessValidator,
    resolveSubQuestionTextWithChildRollup,
    type CompletenessReport,
    type BlankMappedPageForCatalog
} from './catalog/CatalogCompletenessValidator.js';
import {
    ExamCatalogRepository,
    AUTO_PERSIST_SCHEMA_VERSION,
    buildCanonicalQuestionPaperRecoveryPayload,
    type AutoPersistenceAuditContext
} from './catalog/ExamCatalogRepository.js';

export {
    AUTO_PERSIST_SCHEMA_VERSION,
    resolveSubQuestionTextWithChildRollup,
    type AutoPersistenceAuditContext,
    type CompletenessReport,
    type BlankMappedPageForCatalog
};

/** Normalize question keys for matching: "01.1" -> "1.1", "1(a)(i)" -> "1ai", "13a.i" -> "13ai", "Q2b" -> "2b" */
export function normQuestionKey(k: string): string {
    return curriculumNormQuestionKey(k);
}

function toPositiveInt(v: any): number | null {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Recursively flattens extracted blank-page questions across arbitrary nesting depths
 * (e.g. `13` -> `a` -> `i`, `ii` => `13ai`, `13aii`), preserving inherited parent stems.
 */
export function flattenBlankPageQuestionsResponse(
    rawQuestions: any[]
): Array<{ questionNumber: string; text: string; parentText?: string; marks?: number; pageIndices?: number[] }> {
    const flattened: Array<{ questionNumber: string; text: string; parentText?: string; marks?: number; pageIndices?: number[] }> = [];
    if (!Array.isArray(rawQuestions)) return flattened;

    const toMarks = (v: any): number | undefined => {
        const n = Number(v);
        return Number.isInteger(n) && n >= 1 && n <= 60 ? n : undefined;
    };

    const resolveMarksWithSpag = (
        baseMarks: number | undefined,
        explicitSpagRaw: any,
        text: string
    ): number | undefined => {
        if (baseMarks === undefined) return undefined;
        const explicitSpag = Number(explicitSpagRaw);
        const hasExplicitSpag = Number.isInteger(explicitSpag) && explicitSpag >= 1 && explicitSpag <= 10;
        const spagTextMatch = text.match(/\[\s*\+\s*(\d{1,2})\s*spag\s*marks?\s*\]/i);
        const textSpag = spagTextMatch ? parseInt(spagTextMatch[1], 10) : 0;
        const spagMarks = hasExplicitSpag ? explicitSpag : (textSpag >= 1 && textSpag <= 10 ? textSpag : 0);
        if (spagMarks <= 0) return baseMarks;

        if (hasExplicitSpag) {
            // Avoid double-counting when the printed content bracket clearly sums with spagMarks to a lower number than baseMarks
            const contentMatch = text.match(/\[\s*(\d{1,2})\s*marks?\s*\]/i);
            const contentVal = contentMatch ? parseInt(contentMatch[1], 10) : null;
            if (contentVal !== null && baseMarks === contentVal + spagMarks) {
                return baseMarks;
            }
            return baseMarks + spagMarks;
        }

        // Only inferred from text: add SPaG ONLY if the text also explicitly prints `[N marks]` equal to baseMarks
        const contentMatch = text.match(/\[\s*(\d{1,2})\s*marks?\s*\]/i);
        const contentVal = contentMatch ? parseInt(contentMatch[1], 10) : null;
        if (contentVal !== null && contentVal === baseMarks) {
            return baseMarks + spagMarks;
        }
        return baseMarks;
    };

    const toPageIndices = (v: any): number[] | undefined => {
        if (!Array.isArray(v)) return undefined;
        const nums = Array.from(
            new Set(
                v
                    .map((x) => Number(x))
                    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 200)
            )
        ).sort((a, b) => a - b);
        return nums.length > 0 ? nums : undefined;
    };

    const hasNestedDescendantMarks = (nodes: any[]): boolean => {
        if (!Array.isArray(nodes)) return false;
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            if (toMarks(node.marks ?? node.maxMarks) !== undefined) return true;
            const children = Array.isArray(node.subQuestions)
                ? node.subQuestions
                : Array.isArray(node.sub_questions)
                    ? node.sub_questions
                    : [];
            if (children.length > 0 && hasNestedDescendantMarks(children)) return true;
        }
        return false;
    };

    const visitSubQuestions = (subs: any[], prefixKey: string, inheritedParentText: string, inheritedPages?: number[]) => {
        if (!Array.isArray(subs)) return;
        for (const sq of subs) {
            if (!sq || typeof sq !== 'object') continue;
            const rawPart = String(sq.part ?? sq.question_part ?? sq.questionNumber ?? '')
                .trim()
                .replace(/[()\s]/g, '')
                .replace(/^\.+/, '')
                .replace(/([a-z])\.([a-z])/gi, '$1$2');
            const subText = String(sq.text ?? sq.question_text ?? '').trim();
            const subMarks = resolveMarksWithSpag(
                toMarks(sq.marks ?? sq.maxMarks),
                sq.spagMarks ?? sq.spag_marks,
                subText
            );
            const subPages = toPageIndices(sq.pageIndices ?? sq.pages) ?? inheritedPages;
            const nestedSubs = Array.isArray(sq.subQuestions)
                ? sq.subQuestions
                : Array.isArray(sq.sub_questions)
                    ? sq.sub_questions
                    : [];

            let combinedKey = prefixKey;
            if (rawPart) {
                const normalizedRawPart = /^\d+$/.test(rawPart) ? rawPart.replace(/^0+(?=\d)/, '') : rawPart;
                const lowerRaw = normalizedRawPart.toLowerCase();
                const lowerPrefix = prefixKey.toLowerCase();
                if (/^\d+$/.test(prefixKey) && /^\d+$/.test(normalizedRawPart)) {
                    combinedKey = `${prefixKey}.${normalizedRawPart}`;
                } else if (lowerRaw === lowerPrefix) {
                    combinedKey = prefixKey;
                } else {
                    combinedKey = combineQuestionAndPart(prefixKey, normalizedRawPart);
                }
            }

            if (nestedSubs.length > 0) {
                const nextParentText = [inheritedParentText, subText].filter(Boolean).join('\n');
                const emitMarks = !hasNestedDescendantMarks(nestedSubs) && subMarks ? { marks: subMarks } : {};
                if (subText && combinedKey !== prefixKey) {
                    flattened.push({
                        questionNumber: combinedKey,
                        text: subText,
                        ...(inheritedParentText ? { parentText: inheritedParentText } : {}),
                        ...emitMarks,
                        ...(subPages ? { pageIndices: subPages } : {})
                    });
                }
                visitSubQuestions(nestedSubs, combinedKey, nextParentText, subPages);
            } else if (rawPart && subText) {
                flattened.push({
                    questionNumber: combinedKey,
                    text: subText,
                    ...(inheritedParentText ? { parentText: inheritedParentText } : {}),
                    ...(subMarks ? { marks: subMarks } : {}),
                    ...(subPages ? { pageIndices: subPages } : {})
                });
            }
        }
    };

    for (const q of rawQuestions) {
        const baseNum = String(q?.questionNumber ?? q?.question_number ?? '').trim();
        if (!baseNum) continue;
        const parentText = String(q?.text ?? q?.question_text ?? '').trim();
        const parentMarks = resolveMarksWithSpag(
            toMarks(q?.marks ?? q?.maxMarks),
            q?.spagMarks ?? q?.spag_marks,
            parentText
        );
        const parentPages = toPageIndices(q?.pageIndices ?? q?.pages);
        if (parentText) {
            flattened.push({
                questionNumber: baseNum,
                text: parentText,
                ...(parentMarks ? { marks: parentMarks } : {}),
                ...(parentPages ? { pageIndices: parentPages } : {})
            });
        }
        const subs = Array.isArray(q?.subQuestions)
            ? q.subQuestions
            : Array.isArray(q?.sub_questions)
                ? q.sub_questions
                : [];
        visitSubQuestions(subs, baseNum, parentText, parentPages);
    }

    return flattened;
}
function sumMarkCodeWeights(marks: any): number {
    return sumSchemeMarkWeights(marks);
}

/** Numeric-aware ordering for question keys: "1.2" < "1.10", "2a" < "2b". */
function compareQuestionKeys(a: string, b: string): number {
    return compareCanonicalQuestionKeys(a, b);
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
    const coverChunkTotal = toPositiveInt(validChunks[0]?.examDetails?.paperTotalMarks);
    if (coverChunkTotal !== null) {
        paperTotalMarks = coverChunkTotal;
    } else {
        const chunkTotals = validChunks
            .map((chunk) => toPositiveInt(chunk?.examDetails?.paperTotalMarks))
            .filter((t): t is number => t !== null);
        if (chunkTotals.length > 0) {
            paperTotalMarks = Math.max(...chunkTotals);
        }
    }

    const isUnofficialOrPractice = validChunks.some((c, idx) => {
        const d = c?.examDetails;
        if (!d) return false;
        if (d.isOfficial === false || d.isPractice === true || d.isMock === true) return true;
        if (d.isUnofficialOrPractice === true) {
            const disclaimer = String(d.sourceDisclaimer || d.disclaimer || '').trim();
            if (disclaimer && isArchiveHostWatermarkOnly(disclaimer)) return false;
            // Only let cover/header chunk (idx === 0) or chunks with explicit non-archive disclaimer
            // taint a whitelisted official paper; ignore stray empty-disclaimer flags on interior chunks.
            if (idx > 0 && !disclaimer) return false;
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
    const questionBlockMeta: Record<string, { printedQuestionNumber: string; packQuestionNumber?: string; sourcePaperId?: string }> = {};
    const lastChunkIdxByBase = new Map<string, number>();
    const occurrenceCountByRawBase = new Map<string, number>();

    const extractEntryTokens = (entry: any): Set<string> => {
        const parts: string[] = [];
        if (typeof entry?.answer === 'string') parts.push(entry.answer);
        if (Array.isArray(entry?.marks)) {
            for (const m of entry.marks) {
                if (m?.answer) parts.push(String(m.answer));
            }
        }
        const tokens = new Set<string>();
        for (const m of parts.join(' ').toLowerCase().match(/[a-z0-9]+/g) || []) {
            if (m.length >= 2) tokens.add(m);
        }
        return tokens;
    };

    const isLevelOfResponseEntry = (entry: any): boolean => {
        if (!entry || typeof entry !== 'object') return false;
        if (String(entry.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE') return true;
        if (Array.isArray(entry.levels) && entry.levels.length > 0) return true;
        if (Array.isArray(entry.indicativeContent) && entry.indicativeContent.length > 0) return true;
        return false;
    };

    const isLorRubricContinuationText = (entry: any): boolean => {
        const parts: string[] = [];
        if (typeof entry?.answer === 'string') parts.push(entry.answer);
        if (Array.isArray(entry?.marks)) {
            for (const m of entry.marks) {
                if (m?.mark) parts.push(String(m.mark));
                if (m?.answer) parts.push(String(m.answer));
                if (m?.comments) parts.push(String(m.comments));
            }
        }
        return /\b(level\s*\d|evaluation|ao[1-4]|kaa|spag|indicative|knowledge,?\s+application|level\s+of\s+response)\b/i.test(parts.join(' '));
    };

    const hasConflictingPackOrSourceIdentity = (existing: any, incoming: any): boolean => {
        const packA = normalizePackQuestionNumber(existing?.packQuestionNumber);
        const packB = normalizePackQuestionNumber(incoming?.packQuestionNumber);
        if (packA && packB && packA !== packB) return true;
        const srcA = normalizeSourcePaperId(existing?.sourcePaperId);
        const srcB = normalizeSourcePaperId(incoming?.sourcePaperId);
        if (srcA && srcB && srcA !== srcB) return true;
        return false;
    };

    const isAdjacentLorContinuation = (existing: any, incoming: any, isAdjacentChunk: boolean): boolean => {
        if (!isAdjacentChunk) return false;
        if (hasConflictingPackOrSourceIdentity(existing, incoming)) return false;
        const aIsLor = isLevelOfResponseEntry(existing);
        const bIsLor = isLevelOfResponseEntry(incoming);
        if (aIsLor && bIsLor) return true;
        if (aIsLor && isLorRubricContinuationText(incoming)) return true;
        if (bIsLor && isLorRubricContinuationText(existing)) return true;
        return false;
    };

    const extractEntryLevelsMax = (entry: any): number => {
        if (!Array.isArray(entry?.levels)) return 0;
        let maxM = 0;
        for (const lvl of entry.levels) {
            const nums = String(lvl?.markRange || '').match(/\d+/g);
            if (nums) {
                for (const n of nums) {
                    const v = parseInt(n, 10);
                    if (v > maxM) maxM = v;
                }
            }
        }
        return maxM;
    };

    const mergeLevelOfResponseEntries = (existing: any, incoming: any): { merged: any; hasDisjointLevelGrids: boolean } => {
        const normText = (s: any) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const levelKey = (lvl: any) =>
            `${String(lvl?.level ?? '').trim()}|${normText(lvl?.markRange)}|${normText(lvl?.descriptor).slice(0, 80)}`;

        const existingLevels = Array.isArray(existing?.levels) ? existing.levels : [];
        const incomingLevels = Array.isArray(incoming?.levels) ? incoming.levels : [];
        const seenLevelKeys = new Set<string>(existingLevels.map(levelKey));
        const mergedLevels = [...existingLevels];
        let overlappingLevels = 0;
        for (const lvl of incomingLevels) {
            const k = levelKey(lvl);
            if (seenLevelKeys.has(k)) {
                overlappingLevels++;
            } else {
                seenLevelKeys.add(k);
                mergedLevels.push(lvl);
            }
        }
        const hasDisjointLevelGrids = existingLevels.length > 0 && incomingLevels.length > 0 && overlappingLevels === 0;

        const existingIC = Array.isArray(existing?.indicativeContent) ? existing.indicativeContent : [];
        const incomingIC = Array.isArray(incoming?.indicativeContent) ? incoming.indicativeContent : [];
        const seenIC = new Set<string>(existingIC.map(normText).filter(Boolean));
        const mergedIC = [...existingIC];
        for (const ic of incomingIC) {
            const k = normText(ic);
            if (k && !seenIC.has(k)) {
                seenIC.add(k);
                mergedIC.push(ic);
            }
        }

        const markKey = (m: any) => `${normText(m?.mark)}|${normText(m?.answer).slice(0, 80)}`;
        const existingMarks = Array.isArray(existing?.marks) ? existing.marks : [];
        const incomingMarks = Array.isArray(incoming?.marks) ? incoming.marks : [];
        const seenMarks = new Set<string>(existingMarks.map(markKey));
        const mergedMarks = [...existingMarks];
        for (const m of incomingMarks) {
            const k = markKey(m);
            if (!seenMarks.has(k)) {
                seenMarks.add(k);
                mergedMarks.push(m);
            }
        }

        const merged = {
            ...existing,
            paradigm: 'LEVEL_OF_RESPONSE',
            ...(mergedLevels.length > 0 ? { levels: mergedLevels } : {}),
            ...(mergedIC.length > 0 ? { indicativeContent: mergedIC } : {}),
            ...(mergedMarks.length > 0 ? { marks: mergedMarks } : {})
        };

        return { merged, hasDisjointLevelGrids };
    };

    const hasDistinctAnswerConflict = (existing: any, incoming: any): boolean => {
        const normAns = (s: any) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const ansA = normAns(existing?.answer);
        const ansB = normAns(incoming?.answer);
        if (ansA.length >= 2 && ansB.length >= 2 && (ansA === ansB || ansA.includes(ansB) || ansB.includes(ansA))) {
            return false;
        }
        const tA = extractEntryTokens(existing);
        const tB = extractEntryTokens(incoming);
        if (tA.size < 2 || tB.size < 2) return false;
        let inter = 0;
        tA.forEach(t => { if (tB.has(t)) inter++; });
        const overlap = inter / Math.min(tA.size, tB.size);
        return overlap < 0.25;
    };

    const hasOfficialSinglePaperIdentity = (() => {
        if (isUnofficialOrPractice) return false;
        const board = String(examDetails.board || '').trim();
        const paperCode = String(examDetails.paperCode || '').trim();
        if (!isWhitelistedOfficialExamBoard(board)) return false;
        if (!paperCode || paperCode.length < 3 || !/[0-9]/.test(paperCode)) return false;
        if (/^(uploaded|custom|unknown|n\/a|none)$/i.test(paperCode)) return false;
        return true;
    })();

    validChunks.forEach((chunk, chunkIdx) => {
        // 📐 [UNNUMBERED CONTINUATION RUBRIC RESCUE]:
        // On multi-page official single-paper mark schemes (e.g. Edexcel WEC11/01), a trailing
        // Evaluation/AO4 Level grid on a continuation page may lack a printed question number,
        // causing the parser to mis-file it under key "1" (standalone rubric rule) in Chunk >= 1.
        // Detect that pattern (official single paper, chunkIdx >= 1, Chunk 0 already has non-LOR Q1,
        // and this chunk's "1" is a LEVEL_OF_RESPONSE rubric alongside high question numbers) and
        // merge it into the highest-numbered LOR question instead of creating a spurious "S2-1"!
        if (
            chunkIdx >= 1 &&
            hasOfficialSinglePaperIdentity &&
            chunk.questions &&
            typeof chunk.questions === 'object'
        ) {
            const rawOneKey = Object.keys(chunk.questions).find(k => normQuestionKey(k) === '1');
            if (rawOneKey && mergedQuestions['1'] && lastChunkIdxByBase.get('1') === 0) {
                const incomingOne = chunk.questions[rawOneKey];
                const existingOne = mergedQuestions['1'];
                const existingMaxBase = Math.max(
                    0,
                    ...Object.keys(mergedQuestions)
                        .map(k => parseInt(getBaseQuestionNumber(k) || '0', 10))
                        .filter(n => Number.isFinite(n))
                );
                const chunkOtherBases = Object.keys(chunk.questions)
                    .filter(k => k !== rawOneKey)
                    .map(k => parseInt(getBaseQuestionNumber(normQuestionKey(k)) || '0', 10))
                    .filter(n => Number.isFinite(n) && n > 1);
                const chunkMaxBase = chunkOtherBases.length > 0 ? Math.max(...chunkOtherBases) : 0;

                if (
                    isLevelOfResponseEntry(incomingOne) &&
                    !isLevelOfResponseEntry(existingOne) &&
                    (existingMaxBase >= 4 || chunkMaxBase >= 4) &&
                    !hasConflictingPackOrSourceIdentity(existingOne, incomingOne)
                ) {
                    const chunkLorKeys = Object.keys(chunk.questions)
                        .filter(k => k !== rawOneKey && isLevelOfResponseEntry(chunk.questions[k]))
                        .sort((a, b) => Number(getBaseQuestionNumber(normQuestionKey(b)) || 0) - Number(getBaseQuestionNumber(normQuestionKey(a)) || 0));
                    const mergedLorKeys = Object.keys(mergedQuestions)
                        .filter(k => !extractQuestionScopePrefix(k) && isLevelOfResponseEntry(mergedQuestions[k]))
                        .sort((a, b) => Number(getBaseQuestionNumber(b) || 0) - Number(getBaseQuestionNumber(a) || 0));

                    if (chunkLorKeys.length > 0) {
                        const targetRawKey = chunkLorKeys[0];
                        const { merged } = mergeLevelOfResponseEntries(chunk.questions[targetRawKey], incomingOne);
                        chunk.questions[targetRawKey] = merged;
                        console.log(`🔧 [MarkingSchemeParser] Merged unnumbered continuation rubric (key "1" in chunk ${chunkIdx}) into Q${normQuestionKey(targetRawKey)}.`);
                    } else if (mergedLorKeys.length > 0) {
                        const targetKey = mergedLorKeys[0];
                        const { merged } = mergeLevelOfResponseEntries(mergedQuestions[targetKey], incomingOne);
                        mergedQuestions[targetKey] = merged;
                        console.log(`🔧 [MarkingSchemeParser] Merged unnumbered continuation rubric (key "1" in chunk ${chunkIdx}) into Q${targetKey}.`);
                    }
                    delete chunk.questions[rawOneKey];
                    if (chunk.subQuestionMaxScores && typeof chunk.subQuestionMaxScores === 'object') {
                        for (const sk of Object.keys(chunk.subQuestionMaxScores)) {
                            if (normQuestionKey(sk) === '1') delete chunk.subQuestionMaxScores[sk];
                        }
                    }
                }
            }
        }

        // Detect if any unscoped base question in this chunk is actually a NEW distinct question
        // colliding with an earlier chunk (e.g. GradeMax topic pack where Chunk 0 and Chunk 2 both have "Question 2").
        const remapPrefixByRawBase = new Map<string, string>();
        if (chunk.questions && typeof chunk.questions === 'object') {
            const entriesByRawBase = new Map<string, Array<{ nk: string; qEntry: any }>>();
            for (const [rawKey, qEntry] of Object.entries(chunk.questions)) {
                const nk = normQuestionKey(rawKey);
                if (!nk || !qEntry || typeof qEntry !== 'object') continue;
                if (extractQuestionScopePrefix(nk)) continue;
                const rawBase = getBaseQuestionNumber(nk);
                if (!rawBase) continue;
                if (!entriesByRawBase.has(rawBase)) entriesByRawBase.set(rawBase, []);
                entriesByRawBase.get(rawBase)!.push({ nk, qEntry });
            }

            // On an official single-paper mark scheme, only allow non-adjacent S-scoping if >= 2
            // distinct base questions reset non-adjacently (proving two separate papers were
            // concatenated into one PDF) OR explicit pack/source-paper metadata conflicts.
            // A single stray non-adjacent key (e.g. an unnumbered rubric/table mis-filed as "1"
            // or a stray header number) must be dropped rather than poisoning the entire official
            // paper with `S2-*` + `isUnofficialOrPractice = true`!
            const nonAdjacentBasesInChunk: string[] = [];
            for (const [rawBase] of entriesByRawBase.entries()) {
                const prevChunkIdx = lastChunkIdxByBase.get(rawBase);
                if (prevChunkIdx !== undefined && chunkIdx - prevChunkIdx >= 2) {
                    nonAdjacentBasesInChunk.push(rawBase);
                }
            }
            const hasMultiQuestionReset = nonAdjacentBasesInChunk.length >= 2;
            const strayBasesToDrop = new Set<string>();

            for (const [rawBase, items] of entriesByRawBase.entries()) {
                const prevChunkIdx = lastChunkIdxByBase.get(rawBase);
                if (prevChunkIdx === undefined) continue;
                const isAdjacent = chunkIdx - prevChunkIdx === 1;
                const isNonAdjacent = chunkIdx - prevChunkIdx >= 2;
                const hasExplicitPackConflict = items.some(({ nk, qEntry }) =>
                    mergedQuestions[nk] && hasConflictingPackOrSourceIdentity(mergedQuestions[nk], qEntry)
                );

                if (isNonAdjacent && hasOfficialSinglePaperIdentity && !hasMultiQuestionReset && !hasExplicitPackConflict) {
                    console.log(`🧹 [MarkingSchemeParser] Dropped stray non-adjacent duplicate Q${rawBase} in chunk ${chunkIdx} on official single-paper scheme "${examDetails.paperCode}" (preventing false S2-${rawBase} split).`);
                    strayBasesToDrop.add(rawBase);
                    continue;
                }

                // On a genuine single-paper official mark scheme (whitelisted board + official paperCode),
                // the same question number appearing across ADJACENT chunks (1-page overlap) without
                // conflicting pack/source metadata is a multi-page continuation, NOT a topic-pack duplicate.
                const hasOverlapConflict = items.some(({ nk, qEntry }) => {
                    if (!mergedQuestions[nk]) return false;
                    if (isAdjacent && hasOfficialSinglePaperIdentity && !hasConflictingPackOrSourceIdentity(mergedQuestions[nk], qEntry)) {
                        return false;
                    }
                    if (isAdjacentLorContinuation(mergedQuestions[nk], qEntry, isAdjacent)) {
                        return false;
                    }
                    return hasDistinctAnswerConflict(mergedQuestions[nk], qEntry);
                });
                if (isNonAdjacent || hasOverlapConflict) {
                    const nextOcc = (occurrenceCountByRawBase.get(rawBase) || 1) + 1;
                    occurrenceCountByRawBase.set(rawBase, nextOcc);
                    remapPrefixByRawBase.set(rawBase, `S${nextOcc}-`);
                }
            }

            if (strayBasesToDrop.size > 0) {
                for (const rawKey of Object.keys(chunk.questions)) {
                    const nk = normQuestionKey(rawKey);
                    const rb = nk ? getBaseQuestionNumber(nk) : '';
                    if (rb && strayBasesToDrop.has(rb)) {
                        delete chunk.questions[rawKey];
                    }
                }
                if (chunk.subQuestionMaxScores && typeof chunk.subQuestionMaxScores === 'object') {
                    for (const rawKey of Object.keys(chunk.subQuestionMaxScores)) {
                        const nk = normQuestionKey(rawKey);
                        const rb = nk ? getBaseQuestionNumber(nk) : '';
                        if (rb && strayBasesToDrop.has(rb)) {
                            delete chunk.subQuestionMaxScores[rawKey];
                        }
                    }
                }
            }
        }

        const resolveChunkKey = (rawKey: string): string => {
            const nk = normQuestionKey(rawKey);
            if (!nk) return '';
            if (extractQuestionScopePrefix(nk)) return nk;
            const rawBase = getBaseQuestionNumber(nk);
            const remapPrefix = rawBase ? remapPrefixByRawBase.get(rawBase) : undefined;
            return remapPrefix ? `${remapPrefix}${nk}` : nk;
        };

        const prevMaxScoresBeforeChunk: Record<string, number> = { ...mergedSubQuestionMaxScores };
        const chunkScores: Record<string, number> = {};
        if (chunk.subQuestionMaxScores && typeof chunk.subQuestionMaxScores === 'object') {
            for (const [rawKey, rawScore] of Object.entries(chunk.subQuestionMaxScores)) {
                const nk = resolveChunkKey(rawKey);
                if (!nk) continue;
                chunkScores[nk] = Number(rawScore) || 0;
                if (chunkScores[nk] > 0) {
                    mergedSubQuestionMaxScores[nk] = Math.max(mergedSubQuestionMaxScores[nk] || 0, chunkScores[nk]);
                } else if (mergedSubQuestionMaxScores[nk] === undefined) {
                    mergedSubQuestionMaxScores[nk] = 0;
                }
            }
        }

        const prevChunkIdxSnapshot = new Map(lastChunkIdxByBase);
        if (chunk.questions && typeof chunk.questions === 'object') {
            for (const [rawKey, qEntry] of Object.entries(chunk.questions)) {
                const nk = resolveChunkKey(rawKey);
                if (!nk || !qEntry || typeof qEntry !== 'object') continue;

                const scopedBase = getScopedBaseQuestionNumber(nk);
                const rawBase = getBaseQuestionNumber(nk);
                const prevChunkIdxForBase = rawBase ? prevChunkIdxSnapshot.get(rawBase) : undefined;
                const isAdjacentToPrev = prevChunkIdxForBase !== undefined && (chunkIdx - prevChunkIdxForBase) === 1;
                if (rawBase && !extractQuestionScopePrefix(nk)) {
                    lastChunkIdxByBase.set(rawBase, chunkIdx);
                    if (!occurrenceCountByRawBase.has(rawBase)) occurrenceCountByRawBase.set(rawBase, 1);
                }

                const packNum = normalizePackQuestionNumber((qEntry as any).packQuestionNumber);
                const srcPaper = normalizeSourcePaperId((qEntry as any).sourcePaperId);
                if (scopedBase && (packNum || srcPaper || extractQuestionScopePrefix(nk))) {
                    const existingMeta = questionBlockMeta[scopedBase] || { printedQuestionNumber: rawBase || scopedBase };
                    if (packNum && !existingMeta.packQuestionNumber) existingMeta.packQuestionNumber = packNum;
                    if (srcPaper && !existingMeta.sourcePaperId) existingMeta.sourcePaperId = srcPaper;
                    questionBlockMeta[scopedBase] = existingMeta;
                }

                const existing = mergedQuestions[nk];
                if (!existing) {
                    mergedQuestions[nk] = qEntry;
                } else if (isAdjacentLorContinuation(existing, qEntry, isAdjacentToPrev)) {
                    const existingLevelsMax = extractEntryLevelsMax(existing);
                    const incomingLevelsMax = extractEntryLevelsMax(qEntry);
                    const { merged: mergedLor, hasDisjointLevelGrids } = mergeLevelOfResponseEntries(existing, qEntry);
                    mergedQuestions[nk] = mergedLor;

                    // If two disjoint AO grids (e.g. KAA 12m + Evaluation 8m) each reported only their own
                    // AO max score in subQuestionMaxScores, sum them to recover the full question max (20m).
                    const prevScore = prevMaxScoresBeforeChunk[nk] || 0;
                    const incScore = chunkScores[nk] || 0;
                    if (
                        hasDisjointLevelGrids &&
                        existingLevelsMax > 0 &&
                        incomingLevelsMax > 0 &&
                        prevScore === existingLevelsMax &&
                        incScore === incomingLevelsMax &&
                        mergedSubQuestionMaxScores[nk] === Math.max(prevScore, incScore)
                    ) {
                        mergedSubQuestionMaxScores[nk] = prevScore + incScore;
                    }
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
    });

    const hasScopedMultiBlocks = Object.keys(mergedQuestions).some(k => Boolean(extractQuestionScopePrefix(k)));
    if (hasScopedMultiBlocks) {
        // Compiled topic packs / multi-section schemes must never be auto-cataloged into the single-paper official DB
        examDetails.isUnofficialOrPractice = true;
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

    // Reject partial-chunk paperTotalMarks when non-optional merged base questions already sum higher
    if (examDetails.paperTotalMarks !== null && !hasOptionalQuestions) {
        let mergedQuestionsTotal = 0;
        const subEntries = Object.entries(mergedSubQuestionMaxScores).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0);
        if (subEntries.length > 0) {
            const hasChildrenForBase = new Set<string>();
            for (const [k] of subEntries) {
                const base = getBaseQuestionNumber(k);
                if (base && k !== base) hasChildrenForBase.add(base);
            }
            for (const [k, v] of subEntries) {
                const base = getBaseQuestionNumber(k);
                if (base && k === base && hasChildrenForBase.has(base)) continue;
                mergedQuestionsTotal += Number(v);
            }
        }
        if (mergedQuestionsTotal <= 0) {
            const baseTotals = new Map<string, number>();
            for (const [k, qVal] of Object.entries(mergedQuestions)) {
                const base = getBaseQuestionNumber(k);
                if (!base) continue;
                const marks = toPositiveInt((qVal as any)?.totalMarks ?? (qVal as any)?.maxMarks) ?? 0;
                if (marks <= 0) continue;
                if (k === base) {
                    baseTotals.set(base, marks);
                } else if (!baseTotals.has(base)) {
                    baseTotals.set(base, (baseTotals.get(base) || 0) + marks);
                }
            }
            for (const [k, qVal] of Object.entries(mergedQuestions)) {
                const base = getBaseQuestionNumber(k);
                if (!base) continue;
                if (k === base && baseTotals.has(base)) continue;
                const marks = toPositiveInt((qVal as any)?.totalMarks ?? (qVal as any)?.maxMarks) ?? 0;
                if (marks > 0) mergedQuestionsTotal += marks;
            }
            for (const marks of baseTotals.values()) {
                mergedQuestionsTotal += marks;
            }
        }
        if (mergedQuestionsTotal > 0 && Number(examDetails.paperTotalMarks) < mergedQuestionsTotal) {
            examDetails.paperTotalMarks = null;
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
        ...(Object.keys(questionBlockMeta).length > 0 ? { questionBlockMeta } : {}),
        ...(duplicateQuestionNumbers.length > 0 && !hasScopedMultiBlocks ? { duplicateQuestionNumbers } : {})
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
        if (!clean || /^(?:[PS]\d+-)?\d+$/i.test(clean)) continue;
        const base = getScopedBaseQuestionNumber(clean);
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
    if (isAdjacentChunk) {
        const isLor = (e: any) =>
            Boolean(e && typeof e === 'object') &&
            (String(e.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                (Array.isArray(e.levels) && e.levels.length > 0) ||
                (Array.isArray(e.indicativeContent) && e.indicativeContent.length > 0));
        const packA = normalizePackQuestionNumber(entryA?.packQuestionNumber);
        const packB = normalizePackQuestionNumber(entryB?.packQuestionNumber);
        const srcA = normalizeSourcePaperId(entryA?.sourcePaperId);
        const srcB = normalizeSourcePaperId(entryB?.sourcePaperId);
        const sameIdentity = !(packA && packB && packA !== packB) && !(srcA && srcB && srcA !== srcB);
        if (sameIdentity && isLor(entryA) && isLor(entryB)) {
            return false;
        }
    }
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
    // If duplicate blocks have already been cleanly separated into scoped keys (e.g. P4-2a, S2-4a),
    // allow them through to the 3-tier QP<->MS resolver instead of rejecting.
    const scopedKeys = parsedObj.questions && typeof parsedObj.questions === 'object'
        ? Object.keys(parsedObj.questions).filter(k => Boolean(extractQuestionScopePrefix(k)))
        : [];
    if (scopedKeys.length > 0) {
        console.log(`🏷️  [MarkingSchemeParser] Scoped multi-block mark scheme detected (keys: ${scopedKeys.slice(0, 8).join(', ')}${scopedKeys.length > 8 ? ` +${scopedKeys.length - 8} more` : ''}) — allowing through for 3-tier QP<->MS resolution.`);
        return;
    }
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
   - Every key in "questions" MUST have its exact integer maximum score recorded in "subQuestionMaxScores", matching the printed Marks column total for that sub-question.
   - **STRICT ROW-BOUNDARY ALIGNMENT (CRITICAL)**: Match every mark row STRICTLY to its own Question column cell — NEVER let a formula/method row from one sub-question (e.g. \`5(c)\`'s \`C1: n = 1 / sin c\`) bleed into the next sub-question (e.g. \`5(d)(i)\`). Double-check that the sum of sub-question max scores within each parent question equals the printed question total (e.g. \`Total: 8\`).
   - **CIE COMPENSATORY CODES (\`C1\` + \`A2\`/\`A3\`/\`A4\`)**: In CIE Science/Physics schemes, \`A2\`/\`A3\`/\`A4\` is a cumulative final-answer mark that INCLUDES the preceding \`C1\` compensatory mark(s) (e.g. \`C1\` + \`A2\` = 2 marks total, \`C1\` + \`C1\` + \`A3\` = 3 marks total). Always set \`subQuestionMaxScores[key]\` to the printed sub-question total (e.g. \`2\`, NOT \`1 + 2 = 3\`).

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
   - STANDALONE HOLISTIC RUBRIC TABLES (NO QUESTION NUMBERS):
     * ONLY if the ENTIRE batch/document is a standalone essay / assessment rubric table with NO numbered exam questions (e.g. IB Paper 1C, AP FRQ, or teacher mark-band grid with mark bands like "1-3", "4-6", ..., "13-15" and criteria columns such as Focus, Knowledge, Concepts, Critical Analysis, Organisation), store it under question key "1" in "questions" (with "paradigm": "LEVEL_OF_RESPONSE", every mark band in "levels" combining all criteria column descriptors for that band, and a non-empty "marks" summary entry) and set "subQuestionMaxScores": { "1": <highest band max mark> } (e.g. 15).
     * **NEVER** use key "1" for an unnumbered continuation page (such as an Evaluation / AO4 Level grid) inside a numbered exam mark scheme (e.g. Q12e, Q13, Q14) — attach that Evaluation Level grid and indicative content directly to its parent numbered question (e.g. "14") instead!

Output JSON Schema:
{
  "examDetails": {
    "board": "AQA | Pearson Edexcel | OCR | WJEC | WJEC Eduqas | CIE | SQA | IB | College Board | Custom",
    "subject": "Exact academic subject name ONLY, WITHOUT any qualification prefix or suffix (e.g. 'Combined Science: Trilogy', 'Biology', 'Chemistry', 'Physics', 'Geography', 'History', 'Computer Science', 'Calculus AB'). NEVER include 'GCSE', 'A-Level', 'IGCSE', 'IAL', 'O Level', 'IB', 'AP', 'National 5', or '(9-1)' in subject.",
    "qualification": "GCSE | IGCSE | A-Level | IAL | AS-Level | O Level | National 5 | Level 3 | IB | AP",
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
  "duplicateQuestionNumbers": ["ONLY if this document is a topic pack, compiled worksheet, or combined multi-paper mark scheme where you could NOT separate duplicate base question numbers using scoped prefixes. Otherwise return []."]
}

**TOPIC PACKS / MULTI-SECTION MARK SCHEMES (DUPLICATE PRINTED QUESTION NUMBERS):**
- If the mark scheme is a normal single exam paper with unique question numbers, use standard keys like "1a", "2b", "2ci" with NO prefix.
- If the SAME printed question number appears more than once for DIFFERENT questions (e.g. a GradeMax / PMT / SaveMyExams topic pack with multiple "Question 2"s, or a 2-section quiz resetting at Q1):
  1. If a topic-pack wrapper header gives a pack question number (e.g. "Q4 · 2025 May/Jun · Paper 1 · Question 2"), prefix all keys for that question with \`P<packNum>-\` (e.g. \`"P4-2a"\`, \`"P4-2b"\`, \`"P4-2ci"\`) and include optional \`"packQuestionNumber": "4"\` and \`"sourcePaperId": "2025-MayJun-P1"\` on those question entries.
  2. If there is NO wrapper pack number, keep the first occurrence standard (\`"2a"\`) and prefix subsequent distinct occurrences with \`S2-\`, \`S3-\`, etc. (\`"S2-2a"\`, \`"S3-2a"\`), including \`"sourcePaperId"\` if printed in the page header/footer.
  3. Apply the EXACT SAME prefixed keys in both \`"questions"\` and \`"subQuestionMaxScores"\`.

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
        // Drop non-numeric LLM rubric/grid artifacts (e.g. "evaluation_grid", "assessment_grid", "spag_grid")
        // which are generic tables rather than numbered exam questions and would inflate scheme totals / block auto-cataloging.
        const isNumberedQuestionKey = (ck: string) => Boolean(ck && /\d/.test(ck));
        const rawScoresSnapshot: Record<string, any> =
            parsedObj.subQuestionMaxScores && typeof parsedObj.subQuestionMaxScores === 'object'
                ? { ...parsedObj.subQuestionMaxScores }
                : {};
        const rawQuestionsSnapshot: Record<string, any> =
            parsedObj.questions && typeof parsedObj.questions === 'object'
                ? { ...parsedObj.questions }
                : {};

        if (parsedObj.subQuestionMaxScores && typeof parsedObj.subQuestionMaxScores === 'object') {
            const normalizedScores: Record<string, number> = {};
            for (const [k, v] of Object.entries(parsedObj.subQuestionMaxScores)) {
                const ck = cleanKey(k);
                if (isNumberedQuestionKey(ck)) normalizedScores[ck] = Number(v) || 0;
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
                if (!isNumberedQuestionKey(ck)) continue;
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

            // Standalone / multi-criterion non-numeric rubric recovery: if the uploaded mark scheme had NO
            // numbered questions (e.g. an IB Paper 1C rubric or criteria keyed as "Criterion A", "Criterion B", "Essay"),
            // preserve ALL substantive criteria instead of silently dropping them.
            if (Object.keys(parsedObj.questions).length === 0) {
                const METADATA_RUBRIC_KEY_RE = /^(general|guidance|notes?|instructions?|overview|summary|header|footer|metadata|rubric_info|exam_details|grade_descriptors?)$/i;
                const substantiveEntries = Object.entries(rawQuestionsSnapshot).filter(
                    ([rawKey, v]: [string, any]) => {
                        if (!v || typeof v !== 'object') return false;
                        if (METADATA_RUBRIC_KEY_RE.test(String(rawKey || '').trim())) return false;
                        return (
                            String(v?.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                            (Array.isArray(v?.levels) && v.levels.length > 0) ||
                            (Array.isArray(v?.marks) && v.marks.length > 0) ||
                            String(v?.answer || '').trim().length > 0
                        );
                    }
                );

                if (substantiveEntries.length === 1) {
                    const [rawKey, rawVal] = substantiveEntries[0];
                    const levelsMax = Array.isArray(rawVal.levels) ? extractLevelsMax(rawVal.levels) : 0;
                    const scoreFromRaw =
                        Number(rawScoresSnapshot[rawKey] || 0) ||
                        Number(rawVal.totalMarks || rawVal.maxMarks || 0) ||
                        levelsMax ||
                        Number(parsedObj.examDetails?.paperTotalMarks || 0);
                    parsedObj.questions['1'] = {
                        ...rawVal,
                        questionNumber: '1',
                        originalRubricKey: rawKey,
                        paradigm: rawVal.paradigm || (levelsMax > 0 ? 'LEVEL_OF_RESPONSE' : undefined)
                    };
                    if (!parsedObj.subQuestionMaxScores || typeof parsedObj.subQuestionMaxScores !== 'object') {
                        parsedObj.subQuestionMaxScores = {};
                    }
                    if (scoreFromRaw > 0) {
                        parsedObj.subQuestionMaxScores['1'] = scoreFromRaw;
                    }
                    parsedObj.isHolisticRubric = true;
                } else if (substantiveEntries.length >= 2) {
                    if (!parsedObj.subQuestionMaxScores || typeof parsedObj.subQuestionMaxScores !== 'object') {
                        parsedObj.subQuestionMaxScores = {};
                    }
                    substantiveEntries.forEach(([rawKey, rawVal], idx) => {
                        const qKey = String(idx + 1);
                        const levelsMax = Array.isArray(rawVal.levels) ? extractLevelsMax(rawVal.levels) : 0;
                        const scoreFromRaw =
                            Number(rawScoresSnapshot[rawKey] || 0) ||
                            Number(rawVal.totalMarks || rawVal.maxMarks || 0) ||
                            levelsMax;
                        parsedObj.questions[qKey] = {
                            ...rawVal,
                            questionNumber: qKey,
                            originalRubricKey: rawKey,
                            paradigm: rawVal.paradigm || (levelsMax > 0 ? 'LEVEL_OF_RESPONSE' : undefined)
                        };
                        if (scoreFromRaw > 0) {
                            parsedObj.subQuestionMaxScores[qKey] = scoreFromRaw;
                        }
                    });
                } else if (Array.isArray(parsedObj.sharedLevelGrids) && parsedObj.sharedLevelGrids.length > 0) {
                    const grid = parsedObj.sharedLevelGrids.find(
                        (g: any) => g && Array.isArray(g.levels) && g.levels.length > 0
                    );
                    if (grid) {
                        const gridMax = Number(grid.maxMarks || 0) || extractLevelsMax(grid.levels);
                        parsedObj.questions['1'] = {
                            questionNumber: '1',
                            paradigm: 'LEVEL_OF_RESPONSE',
                            answer: `Level-of-Response Holistic Rubric${gridMax > 0 ? ` (Max ${gridMax} marks)` : ''}`,
                            levels: grid.levels,
                            marks: [{
                                mark: 'Level of Response',
                                answer: 'Holistic rubric band assessment',
                                comments: gridMax > 0 ? `Level of Response (Max ${gridMax} marks)` : 'Level of Response'
                            }]
                        };
                        if (!parsedObj.subQuestionMaxScores || typeof parsedObj.subQuestionMaxScores !== 'object') {
                            parsedObj.subQuestionMaxScores = {};
                        }
                        if (gridMax > 0) {
                            parsedObj.subQuestionMaxScores['1'] = gridMax;
                        }
                        parsedObj.isHolisticRubric = true;
                    }
                }
            }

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
        hash.update(`pdf_v3:${pdfBuffers.length}:`);
        for (const buf of pdfBuffers) {
            hash.update(`${buf.length}:`);
            hash.update(buf);
            hash.update('|');
        }
        return hash.digest('hex');
    }

    /**
     * Computes a canonical SHA-256 cache key from extracted digital Mark Scheme page text,
     * stripping known archive watermarks & footer boilerplate so re-saved/watermarked copies
     * of the exact same official PDF hit cache at $0.00 while ANY 1-character mark/answer edit
     * produces a completely different hash.
     */
    static computeCanonicalDigitalTextCacheKey(pageTexts: string[]): string {
        const normalized = (pageTexts || [])
            .map(p => String(p || ''))
            .join('\n')
            .replace(/https?:\/\/\S+/gi, ' ')
            .replace(/\b(?:physics\s*&\s*maths\s*tutor|physicsandmathstutor(?:\.com)?|save\s*my\s*exams|savemyexams(?:\.co\.uk|\.com)?)\b/gi, ' ')
            .replace(/\bpage\s+\d+\s+of\s+\d+\b/gi, ' ')
            .replace(/©\s*(?:19|20)\d{2}[^\n]*/gi, ' ')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .trim();
        const digest = crypto.createHash('sha256').update(`text_v1:${normalized}`).digest('hex');
        return `text_v1:${digest}`;
    }

    /**
     * Selects a minimal question-scoped slice of Mark Scheme PDF page indices for partial uploads
     * (e.g. 2 homework questions + 30-page MS -> cover/guidance + target question pages + 1 continuation page).
     * Returns `null` if the PDF is short (< 8 pages), target questions are empty, no match is found,
     * or the slice would save less than 35% of pages.
     */
    static selectScopedMarkSchemePageIndices(
        pageTexts: string[],
        targetQuestionNumbers: string[]
    ): number[] | null {
        if (!Array.isArray(pageTexts) || pageTexts.length < 8) return null;
        const targetBases = Array.from(
            new Set(
                (targetQuestionNumbers || [])
                    .map(q => getBaseQuestionNumber(String(q || '')) || String(q || '').replace(/\D/g, ''))
                    .filter(b => b && /^\d{1,2}$/.test(b))
            )
        );
        if (targetBases.length === 0) return null;
        const targetSet = new Set(targetBases);

        const kept = new Set<number>([0]);
        if (pageTexts.length > 1) kept.add(1);
        let matchedContentPages = 0;

        for (let idx = 2; idx < pageTexts.length; idx++) {
            const text = String(pageTexts[idx] || '');
            if (!text.trim()) continue;
            const pageBaseQs = new Set<string>();
            const lineStartMatches = text.matchAll(/(?:^|\n)\s*(?:Q(?:uestion)?\s*)?(\d{1,2})(?=\s*(?:[a-z]|\([a-z0-9]+\)|[.)\s:–—-]|$))/gim);
            for (const m of lineStartMatches) {
                const n = m[1].replace(/^0+(?=\d)/, '');
                if (n && Number(n) >= 1 && Number(n) <= 60) {
                    // Skip bare mark-header rows like "1 mark" / "2 marks" / year lines
                    const afterIdx = (m.index ?? 0) + m[0].length;
                    const tail = text.slice(afterIdx, afterIdx + 12);
                    if (/^\s*marks?\b/i.test(tail)) continue;
                    pageBaseQs.add(n);
                }
            }
            const explicitQMatches = text.matchAll(/\bQuestion\s+(\d{1,2})\b/gi);
            for (const m of explicitQMatches) {
                const n = m[1].replace(/^0+(?=\d)/, '');
                if (n && Number(n) >= 1 && Number(n) <= 60) pageBaseQs.add(n);
            }

            let matchesTarget = false;
            for (const b of pageBaseQs) {
                if (targetSet.has(b)) {
                    matchesTarget = true;
                    break;
                }
            }
            if (matchesTarget) {
                matchedContentPages++;
                kept.add(idx);
                if (idx + 1 < pageTexts.length) {
                    kept.add(idx + 1);
                }
            }
        }

        if (matchedContentPages === 0) return null;
        const sorted = Array.from(kept).sort((a, b) => a - b);
        if (sorted.length >= Math.ceil(pageTexts.length * 0.65)) {
            return null;
        }
        return sorted;
    }

    /**
     * Looks up a previously parsed marking scheme using the canonical SHA-256 hash of extracted
     * digital PDF text (Tier 1 cache). Guarantees exact text equivalence at $0.00 cost even when
     * PDF bytes differ due to browser re-save or archive watermarks.
     */
    static async getCachedSchemeByDigitalText(
        pageTexts: string[],
        sourceFileName?: string
    ): Promise<{ cacheKey: string; parsedScheme: any | null }> {
        if (!Array.isArray(pageTexts) || pageTexts.length === 0) {
            return { cacheKey: '', parsedScheme: null };
        }
        const totalChars = pageTexts.reduce((s, p) => s + String(p || '').replace(/\s+/g, '').length, 0);
        if (totalChars < 200) {
            return { cacheKey: '', parsedScheme: null };
        }

        const cacheKey = this.computeCanonicalDigitalTextCacheKey(pageTexts);
        if (isEvalColdCache()) {
            return { cacheKey, parsedScheme: null };
        }
        const memKey = namespaceMemoryKey(cacheKey);
        const schemeCacheCol = resolveCacheCollection('parsedMarkingSchemesCache');

        const isCassetteReplayCache = process.env.GOLDEN_CASSETTE_REPLAY_CACHE === 'true';
        if (!isCassetteReplayCache) {
            const memCached = this.memoryCache.get(memKey);
            if (memCached && memCached.questions && Object.keys(memCached.questions).length > 0) {
                if (this.isStaleScopedLorCacheEntry(memCached)) {
                    this.memoryCache.delete(memKey);
                } else {
                    console.log(`⚡ [MarkingSchemeParser] Tier-1 in-memory digital-text cache HIT (${cacheKey.slice(0, 18)}) for ${pageTexts.length}-page PDF.`);
                    const canonicalMem = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(memCached)));
                    assertNoDuplicateQuestionsInMarkScheme(canonicalMem, sourceFileName);
                    recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalMem });
                    return { cacheKey, parsedScheme: canonicalMem };
                }
            }
        }

        try {
            const db = getFirestore();
            if (db) {
                const docSnap = await db.collection(schemeCacheCol).doc(cacheKey).get();
                if (docSnap.exists) {
                    const data = docSnap.data();
                    if (data?.parsedScheme && data.parsedScheme.questions && Object.keys(data.parsedScheme.questions).length > 0) {
                        if (!this.isStaleScopedLorCacheEntry(data.parsedScheme)) {
                            console.log(`⚡ [MarkingSchemeParser] Tier-1 Firestore digital-text cache HIT (${cacheKey.slice(0, 18)}) for ${pageTexts.length}-page PDF.`);
                            const canonicalCached = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(data.parsedScheme)));
                            assertNoDuplicateQuestionsInMarkScheme(canonicalCached, sourceFileName);
                            recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalCached });
                            if (this.memoryCache.size > 100) {
                                const firstKey = this.memoryCache.keys().next().value;
                                if (firstKey) this.memoryCache.delete(firstKey);
                            }
                            this.memoryCache.set(memKey, canonicalCached);
                            return { cacheKey, parsedScheme: JSON.parse(JSON.stringify(canonicalCached)) };
                        }
                    }
                }
            }
        } catch (cacheReadErr) {
            if (cacheReadErr instanceof UserFacingError) throw cacheReadErr;
        }

        return { cacheKey, parsedScheme: null };
    }

    /**
     * Detects stale cached schemes from before the LOR chunk-merge fix:
     * an official board + paperCode scheme where an adjacent-chunk Level-of-Response
     * question (e.g. KAA + Evaluation) was falsely split into an `S2-` scoped key
     * without conflicting pack/source-paper metadata.
     */
    static isStaleScopedLorCacheEntry(parsedObj: any): boolean {
        if (!parsedObj || typeof parsedObj !== 'object') return false;
        const details = parsedObj.examDetails;
        const questions = parsedObj.questions;
        if (!details || !questions || typeof questions !== 'object') return false;

        const board = String(details.board || '').trim();
        const paperCode = String(details.paperCode || '').trim();
        if (!isWhitelistedOfficialExamBoard(board)) return false;
        if (!paperCode || paperCode.length < 3 || !/[0-9]/.test(paperCode) || /^(uploaded|custom|unknown|n\/a|none)$/i.test(paperCode)) {
            return false;
        }

        const isLor = (e: any) =>
            Boolean(e && typeof e === 'object') &&
            (String(e.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                (Array.isArray(e.levels) && e.levels.length > 0) ||
                (Array.isArray(e.indicativeContent) && e.indicativeContent.length > 0));

        for (const [k, scopedEntry] of Object.entries(questions)) {
            const prefix = extractQuestionScopePrefix(k);
            if (!prefix || !/^S\d+-$/i.test(prefix)) continue;
            const unscopedKey = k.slice(prefix.length);
            const baseEntry = questions[unscopedKey];
            if (!baseEntry || typeof baseEntry !== 'object') continue;

            const packA = normalizePackQuestionNumber((baseEntry as any).packQuestionNumber);
            const packB = normalizePackQuestionNumber((scopedEntry as any)?.packQuestionNumber);
            if (packA && packB && packA !== packB) continue;
            const srcA = normalizeSourcePaperId((baseEntry as any).sourcePaperId);
            const srcB = normalizeSourcePaperId((scopedEntry as any)?.sourcePaperId);
            if (srcA && srcB && srcA !== srcB) continue;

            // Any S-scoped split on a verified official single-paper board + paperCode without
            // conflicting pack/source-paper metadata is a stale pre-fix adjacent-chunk split.
            if (isLor(baseEntry) || isLor(scopedEntry) || Object.keys(questions).length >= 5) {
                return true;
            }
        }
        return false;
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
        if (isEvalColdCache()) {
            return { cacheKey, parsedScheme: null };
        }
        const memKey = namespaceMemoryKey(cacheKey);
        const schemeCacheCol = resolveCacheCollection('parsedMarkingSchemesCache');

        // 1. Check fast in-memory cache
        const isCassetteReplayCache = process.env.GOLDEN_CASSETTE_REPLAY_CACHE === 'true';
        if (!isCassetteReplayCache) {
            const memCached = this.memoryCache.get(memKey);
            if (memCached && memCached.questions && Object.keys(memCached.questions).length > 0) {
                if (this.isStaleScopedLorCacheEntry(memCached)) {
                    console.log(`♻️ [MarkingSchemeParser] Bypassing stale in-memory PDF cache (${cacheKey.slice(0, 12)}) with S-scoped LOR split on official paper "${memCached.examDetails?.paperCode}" — re-parsing cleanly.`);
                    this.memoryCache.delete(memKey);
                } else {
                    console.log(`⚡ [MarkingSchemeParser] Pre-rasterization in-memory PDF cache HIT (${cacheKey.slice(0, 12)}) for ${pdfBuffers.length} PDF(s).`);
                    const canonicalMem = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(memCached)));
                    assertNoDuplicateQuestionsInMarkScheme(canonicalMem, sourceFileName);
                    recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalMem });
                    return { cacheKey, parsedScheme: canonicalMem };
                }
            }
        }

        // 2. Check Firestore persistent cache (`parsedMarkingSchemesCache`)
        try {
            const db = getFirestore();
            if (db) {
                const docSnap = await db.collection(schemeCacheCol).doc(cacheKey).get();
                if (docSnap.exists) {
                    const data = docSnap.data();
                    if (data?.parsedScheme && data.parsedScheme.questions && Object.keys(data.parsedScheme.questions).length > 0) {
                        if (this.isStaleScopedLorCacheEntry(data.parsedScheme)) {
                            console.log(`♻️ [MarkingSchemeParser] Bypassing stale Firestore PDF cache (${cacheKey.slice(0, 12)}) with S-scoped LOR split on official paper "${data.parsedScheme.examDetails?.paperCode}" — re-parsing cleanly.`);
                        } else {
                            console.log(`⚡ [MarkingSchemeParser] Pre-rasterization Firestore PDF cache HIT (${cacheKey.slice(0, 12)}) for ${pdfBuffers.length} PDF(s).`);
                            const canonicalCached = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(data.parsedScheme)));
                            assertNoDuplicateQuestionsInMarkScheme(canonicalCached, sourceFileName);
                            recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalCached });
                            if (this.memoryCache.size > 100) {
                                const firstKey = this.memoryCache.keys().next().value;
                                if (firstKey) this.memoryCache.delete(firstKey);
                            }
                            this.memoryCache.set(memKey, canonicalCached);
                            return { cacheKey, parsedScheme: JSON.parse(JSON.stringify(canonicalCached)) };
                        }
                    }
                }

                // 3. Exact binary SHA-256 lookup on `markingSchemes` (NEVER cover-metadata guessing)
                if (pdfBuffers.length === 1 && pdfBuffers[0]?.length) {
                    const rawPdfSha256 = crypto.createHash('sha256').update(pdfBuffers[0]).digest('hex');
                    const msSnap = await db.collection('markingSchemes')
                        .where('persistenceAudit.sourcePdfSha256', '==', rawPdfSha256)
                        .limit(1)
                        .get();
                    if (!msSnap.empty) {
                        const msDoc = msSnap.docs[0].data();
                        if (msDoc?.questions && Object.keys(msDoc.questions).length > 0 && !this.isStaleScopedLorCacheEntry(msDoc)) {
                            console.log(`⚡ [MarkingSchemeParser] Tier-0 Firestore markingSchemes exact SHA-256 HIT (${rawPdfSha256.slice(0, 12)}).`);
                            recordPassiveFirestoreCacheHit('markingSchemes', msSnap.docs[0].id, msDoc);
                            const canonicalMs = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(msDoc)));
                            assertNoDuplicateQuestionsInMarkScheme(canonicalMs, sourceFileName);
                            if (this.memoryCache.size > 100) {
                                const firstKey = this.memoryCache.keys().next().value;
                                if (firstKey) this.memoryCache.delete(firstKey);
                            }
                            this.memoryCache.set(memKey, canonicalMs);
                            return { cacheKey, parsedScheme: JSON.parse(JSON.stringify(canonicalMs)) };
                        }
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
     * Stores a parsed marking scheme under its raw-PDF SHA-256 key (Tier 0) and optionally
     * its canonical digital-text SHA-256 key (Tier 1) in both in-memory cache and Firestore
     * `parsedMarkingSchemesCache` so future uploads skip rasterization & LLM parsing ($0.00).
     */
    static async cacheSchemeByPdfBuffers(
        cacheKey: string,
        parsedObj: any,
        pageCount?: number,
        normalizedTextCacheKey?: string
    ): Promise<void> {
        if (!cacheKey || !parsedObj || !parsedObj.questions || Object.keys(parsedObj.questions).length === 0) {
            return;
        }
        if (parsedObj.documentCompleteness?.isComplete === false || parsedObj._isScopedPartialParse === true) {
            return;
        }

        if (this.memoryCache.size > 100) {
            const firstKey = this.memoryCache.keys().next().value;
            if (firstKey) this.memoryCache.delete(firstKey);
        }
        this.memoryCache.set(namespaceMemoryKey(cacheKey), parsedObj);
        if (normalizedTextCacheKey) {
            this.memoryCache.set(namespaceMemoryKey(normalizedTextCacheKey), parsedObj);
        }

        try {
            const db = getFirestore();
            if (db) {
                const col = db.collection(resolveCacheCollection('parsedMarkingSchemesCache'));
                const createdAt = new Date().toISOString();
                void col.doc(cacheKey).set({
                    parsedScheme: parsedObj,
                    pageCount: pageCount ?? null,
                    examDetails: parsedObj.examDetails || null,
                    cacheType: 'raw_pdf_sha256',
                    createdAt
                }).catch(() => {});
                if (normalizedTextCacheKey) {
                    void col.doc(normalizedTextCacheKey).set({
                        parsedScheme: parsedObj,
                        pageCount: pageCount ?? null,
                        examDetails: parsedObj.examDetails || null,
                        cacheType: 'canonical_text_sha256',
                        createdAt
                    }).catch(() => {});
                }
            }
        } catch {}
    }

    /**
     * Hybrid Digital-Text (+ Selective Diagram-Page Image) Fast-Path for born-digital Mark Scheme PDFs.
     * - Extracts lossless digital UTF-8 text per page via Ghostscript (`txtwrite`) in ~60-100ms.
     * - Inspects each page for visual diagram cues (graphs, curves, sketches, circuits, structural formulas).
     *   * 0 diagram pages -> 100% text-only parse (`callGeminiText`), 0 PDF rasterization!
     *   * 1..10 diagram pages (and <= 50% of PDF) -> rasterizes ONLY those diagram pages at 120 DPI (1200px WebP)
     *     and sends full 25+ page text + selective diagram images together so NO rubric table is cut across batches
     *     and NO visual diagram criterion is lost.
     * - Returns `null` on scanned PDFs, font/CID garbling, >50% diagram pages, or parse errors so the caller
     *   falls back seamlessly to full 130-DPI Vision parsing.
     */
    static async tryParseDigitalPdfScheme(params: {
        pdfBuffer: Buffer;
        rawPdfCacheKey?: string;
        normalizedTextCacheKey?: string;
        preExtractedPageTexts?: { pages: string[]; totalChars: number; hasCorruptedGlyphs: boolean };
        targetQuestionNumbers?: string[];
        tracker?: UsageTracker;
        auditContext?: AutoPersistenceAuditContext;
    }): Promise<any | null> {
        if (process.env.ENABLE_DIGITAL_MS_TEXT_PARSER === 'false') {
            return null;
        }
        const { pdfBuffer, rawPdfCacheKey, normalizedTextCacheKey, preExtractedPageTexts, targetQuestionNumbers, tracker, auditContext } = params;
        if (!pdfBuffer || pdfBuffer.length < 32) return null;

        try {
            const { PdfProcessingService } = await import('../pdf/PdfProcessingService.js');
            const extracted = preExtractedPageTexts || await PdfProcessingService.extractPdfPagesText(pdfBuffer);
            if (!extracted || extracted.hasCorruptedGlyphs) {
                return null;
            }

            const { pages: allPages, totalChars } = extracted;
            if (allPages.length === 0 || totalChars < 350) {
                return null;
            }

            // Question-scoped slicing for partial homework uploads on long mark schemes (>= 8 pages).
            // Never caches partial parses globally under Tier 0/1 so future full-paper uploads are unaffected.
            const scopedIndices = (Array.isArray(targetQuestionNumbers) && targetQuestionNumbers.length > 0)
                ? this.selectScopedMarkSchemePageIndices(allPages, targetQuestionNumbers)
                : null;
            const isScopedPartialParse = Boolean(scopedIndices && scopedIndices.length > 0);
            const pages = isScopedPartialParse ? scopedIndices!.map(i => allPages[i]) : allPages;
            if (isScopedPartialParse) {
                console.log(
                    `✂️ [MarkingSchemeParser] Scoped digital MS slice: parsing ${pages.length}/${allPages.length} page(s) [${scopedIndices!.map(i => i + 1).join(', ')}] for target Qs [${targetQuestionNumbers!.join(', ')}] (skipping global cache write).`
                );
            }

            // Verify interior pages have clean digital text (reject scanned PDFs that only have a 1-page digital cover/watermark)
            const interiorPages = pages.length > 3 ? pages.slice(1, pages.length - 1) : pages;
            const nonBlankInteriorCount = interiorPages.filter(p => p.replace(/\s+/g, '').length >= 45).length;
            if (interiorPages.length > 0 && (nonBlankInteriorCount / interiorPages.length) < 0.7) {
                return null;
            }

            // Detect pages that reference visual diagrams/graphs/sketches/formulas so we attach their visual page images.
            // Strip repeated student-prompt instructions ("Illustrate your answer with a diagram" / "Include at least one appropriate diagram")
            // so pure-text essay rubric pages that merely quote the question stem do not trigger unnecessary page rasterization.
            const PROMPT_DIAGRAM_BOILERPLATE_REGEX =
                /\b(?:illustrate\s+your\s+answer\s+with\s+a[n]?\s+(?:[\w-]+\s+){0,4}diagram|include\s+at\s+least\s+one\s+appropriate\s+diagram|reward\s+correctly\s+drawn\s+diagram|may\s+(?:also\s+)?include\s+a\s+diagram)\b/gi;
            const DIAGRAM_MS_PAGE_REGEX =
                /\b(?:diagram|sketch|graph|axes|curve\s+shift|shift\s+(?:of\s+)?(?:supply|demand)|shaded\s+area|structural\s+formula|displayed\s+formula|skeletal\s+formula|circuit|ray\s+diagram|vector\s+diagram|tree\s+diagram|venn\s+diagram|number\s+line|plot\s+(?:the\s+)?points?|free[- ]body)\b/i;

            const diagramPageIndices: number[] = [];
            pages.forEach((pageText, idx) => {
                // Skip cover page (idx === 0) unless single-page scheme
                if (idx === 0 && pages.length > 2 && /\bgeneral\s+marking\s+guidance\b/i.test(pageText)) {
                    return;
                }
                const strippedText = pageText.replace(PROMPT_DIAGRAM_BOILERPLATE_REGEX, ' ');
                if (DIAGRAM_MS_PAGE_REGEX.test(strippedText)) {
                    diagramPageIndices.push(idx);
                }
            });

            // If >55% of pages or >14 pages require visual diagram inspection (e.g. geometry/organic-chemistry heavy scheme),
            // let the full Vision parser handle all pages uniformly.
            if (diagramPageIndices.length > 14 || (pages.length >= 4 && diagramPageIndices.length > Math.ceil(pages.length * 0.55))) {
                console.log(
                    `🖼️  [MarkingSchemeParser] Digital MS has ${diagramPageIndices.length}/${pages.length} diagram-heavy page(s) — routing to full Vision MS parser for maximum visual fidelity.`
                );
                return null;
            }

            const diagramImageByPageIdx = new Map<number, number>(); // pageIdx -> 1-based attached image number
            const attachedDiagramImages: string[] = [];

            if (diagramPageIndices.length > 0) {
                // Map sliced page indices back to original PDF page indices when running a scoped partial parse
                const originalDiagramPageIndices = isScopedPartialParse
                    ? diagramPageIndices.map(i => scopedIndices![i])
                    : diagramPageIndices;
                const rasterizedDiagPages = await PdfProcessingService.convertPdfToImages(pdfBuffer, {
                    density: 120,
                    selectedPageIndices: originalDiagramPageIndices
                });
                const lightDiagImages = await Promise.all(
                    rasterizedDiagPages.map(p => ImageUtils.createLightweightCopy(p.imageData, 1200).catch(() => p.imageData))
                );
                rasterizedDiagPages.forEach((p, i) => {
                    const pIdx = diagramPageIndices[i] ?? p.pageIndex;
                    attachedDiagramImages.push(lightDiagImages[i]);
                    diagramImageByPageIdx.set(pIdx, attachedDiagramImages.length);
                });
            }

            const { resolveExecutionPlan } = await import('../../config/aiModels.js');
            const HYDROGEN_PARSER_MODEL = resolveExecutionPlan('fast', 'markingScheme').modelId as any;
            const LITE_PARSER_MODEL = resolveExecutionPlan('lite', 'markingScheme').modelId as any;
            // Default to Hydrogen for maximum JSON reliability on 25+ page schemes (runs once before DB auto-catalog);
            // optional `ENABLE_LITE_DIGITAL_MS_PARSER=true` enables Lite-first with automatic Hydrogen retry.
            const preferLiteDigitalParser = process.env.ENABLE_LITE_DIGITAL_MS_PARSER === 'true' && process.env.NODE_ENV !== 'test';
            const PRIMARY_DIGITAL_MODEL = preferLiteDigitalParser ? ('lite' as any) : HYDROGEN_PARSER_MODEL;
            const systemPrompt = this.getSystemPrompt();
            const conciseWireSuffix =
                '\n\nCONCISENESS RULE: For 1-mark objective multiple-choice questions, record only the correct answer letter (e.g. "The only correct answer is C") and omit lengthy distractor explanations for why the wrong options are incorrect.';

            const buildPagesTextBlock = (startIdx: number, endIdxExclusive: number, localImages?: { images: string[]; noteFn: (pIdx: number) => string }) => {
                const blocks: string[] = [];
                for (let idx = startIdx; idx < endIdxExclusive; idx++) {
                    const txt = pages[idx] || '';
                    if (!txt) continue;
                    const diagNote = localImages ? localImages.noteFn(idx) : '';
                    blocks.push(`=== MARK SCHEME PAGE ${idx + 1} OF ${pages.length}${diagNote} ===\n${txt}`);
                }
                return blocks.join('\n\n');
            };

            let rawParsedObj: any = null;
            const fullTextChars = pages.reduce((s, p) => s + p.length, 0);

            // Single-shot unified parse whenever <= 30 pages & <= 55k chars (~13k tokens) — eliminates chunk-boundary splits!
            if (pages.length <= 30 && fullTextChars <= 55000) {
                const textPayload = buildPagesTextBlock(0, pages.length, {
                    images: attachedDiagramImages,
                    noteFn: (pIdx) => {
                        const imgNum = diagramImageByPageIdx.get(pIdx);
                        return imgNum ? ` [Attached Image ${imgNum} shows visual diagram(s) on this page]` : '';
                    }
                });
                const userPrompt = `Extract the complete marking scheme data from this official ${pages.length}-page digital Mark Scheme PDF into the requested JSON format.${
                    attachedDiagramImages.length > 0
                        ? ` Use the ${attachedDiagramImages.length} attached page image(s) alongside the verbatim digital text to capture any diagram/graph labels accurately.`
                        : ''
                }${conciseWireSuffix}\n\n${textPayload}`;

                console.log(
                    `⚡ [MarkingSchemeParser] Digital-Text Fast-Path: Parsing ${pages.length}-page MS in 1 unified call (${fullTextChars.toLocaleString()} chars, ${attachedDiagramImages.length} selective diagram image(s), model=${preferLiteDigitalParser ? LITE_PARSER_MODEL : HYDROGEN_PARSER_MODEL})...`
                );

                const runSingleUnifiedCall = async (targetModel: any) => {
                    const useMinimalMsThinking = String(targetModel || '').toLowerCase().includes('gemini-helium');
                    const resp = attachedDiagramImages.length > 0
                        ? await ModelProvider.callGeminiChat(
                            systemPrompt,
                            userPrompt,
                            attachedDiagramImages,
                            targetModel,
                            true,
                            tracker,
                            'markingScheme',
                            useMinimalMsThinking ? 'MINIMAL' : undefined,
                            {
                                maxOutputTokensOverride: 32768,
                                defaultMediaResolution: 'MEDIUM',
                                ...(useMinimalMsThinking ? { forceThinkingLevel: true } : {})
                            }
                        )
                        : await ModelProvider.callGeminiText(
                            systemPrompt,
                            userPrompt,
                            targetModel,
                            true,
                            tracker,
                            'markingScheme',
                            useMinimalMsThinking ? 'MINIMAL' : undefined,
                            {
                                maxOutputTokensOverride: 32768,
                                ...(useMinimalMsThinking ? { forceThinkingLevel: true } : {})
                            }
                        );
                    const { MarkingResultParser } = await import('./MarkingResultParser.js');
                    const extractedJson = MarkingResultParser.extractJsonFromResponse(resp.content);
                    return MarkingResultParser.repairJson(extractedJson, resp.finishReason === 'MAX_TOKENS');
                };

                try {
                    rawParsedObj = await runSingleUnifiedCall(PRIMARY_DIGITAL_MODEL);
                    const liteQCount = rawParsedObj?.questions ? Object.keys(rawParsedObj.questions).length : 0;
                    if (preferLiteDigitalParser && (liteQCount === 0 || (pages.length >= 6 && liteQCount < 3))) {
                        console.warn(
                            `⚠️ [MarkingSchemeParser] Lite digital parse extracted only ${liteQCount} question(s) — retrying on ${HYDROGEN_PARSER_MODEL}...`
                        );
                        rawParsedObj = await runSingleUnifiedCall(HYDROGEN_PARSER_MODEL);
                    }
                } catch (liteErr) {
                    if (!preferLiteDigitalParser) throw liteErr;
                    console.warn(
                        `⚠️ [MarkingSchemeParser] Lite digital parse failed (${liteErr instanceof Error ? liteErr.message : String(liteErr)}) — retrying on ${HYDROGEN_PARSER_MODEL}...`
                    );
                    rawParsedObj = await runSingleUnifiedCall(HYDROGEN_PARSER_MODEL);
                }
            } else {
                // Very long digital MS (>30 pages or >55k chars): split cleanly into 20-page text chunks (1-page overlap)
                const TEXT_CHUNK_PAGES = 20;
                const OVERLAP = 1;
                const chunkRanges: Array<{ start: number; end: number }> = [];
                for (let s = 0; s < pages.length; s += (TEXT_CHUNK_PAGES - OVERLAP)) {
                    const e = Math.min(pages.length, s + TEXT_CHUNK_PAGES);
                    chunkRanges.push({ start: s, end: e });
                    if (e >= pages.length) break;
                }
                console.log(
                    `⚡ [MarkingSchemeParser] Digital-Text Fast-Path: Splitting ${pages.length}-page large digital MS into ${chunkRanges.length} parallel text batches...`
                );
                const chunkObjs = await Promise.all(
                    chunkRanges.map(async ({ start, end }, cIdx) => {
                        const chunkImgs: string[] = [];
                        const textPayload = buildPagesTextBlock(start, end, {
                            images: chunkImgs,
                            noteFn: (pIdx) => {
                                const globalImgNum = diagramImageByPageIdx.get(pIdx);
                                if (!globalImgNum) return '';
                                chunkImgs.push(attachedDiagramImages[globalImgNum - 1]);
                                return ` [Attached Image ${chunkImgs.length} shows visual diagram(s) on this page]`;
                            }
                        });
                        const userPrompt = `Extract the marking scheme data from pages ${start + 1}–${end} (batch ${cIdx + 1} of ${chunkRanges.length}) into the requested JSON format.${conciseWireSuffix}\n\n${textPayload}`;
                        const useMinimalMsThinking = String(PRIMARY_DIGITAL_MODEL || '').toLowerCase().includes('gemini-helium');
                        const res = chunkImgs.length > 0
                            ? await ModelProvider.callGeminiChat(
                                systemPrompt,
                                userPrompt,
                                chunkImgs,
                                PRIMARY_DIGITAL_MODEL,
                                true,
                                tracker,
                                'markingScheme',
                                useMinimalMsThinking ? 'MINIMAL' : undefined,
                                {
                                    maxOutputTokensOverride: 32768,
                                    defaultMediaResolution: 'MEDIUM',
                                    ...(useMinimalMsThinking ? { forceThinkingLevel: true } : {})
                                }
                            )
                            : await ModelProvider.callGeminiText(
                                systemPrompt,
                                userPrompt,
                                PRIMARY_DIGITAL_MODEL,
                                true,
                                tracker,
                                'markingScheme',
                                useMinimalMsThinking ? 'MINIMAL' : undefined,
                                {
                                    maxOutputTokensOverride: 32768,
                                    ...(useMinimalMsThinking ? { forceThinkingLevel: true } : {})
                                }
                            );
                        const { MarkingResultParser } = await import('./MarkingResultParser.js');
                        const extractedJson = MarkingResultParser.extractJsonFromResponse(res.content);
                        return MarkingResultParser.repairJson(extractedJson, res.finishReason === 'MAX_TOKENS');
                    })
                );
                rawParsedObj = mergeParsedSchemeChunks(chunkObjs);
            }

            if (!rawParsedObj || typeof rawParsedObj !== 'object') {
                return null;
            }

            const parsedObj = this.canonicalizeParsedScheme(rawParsedObj);
            assertNoDuplicateQuestionsInMarkScheme(parsedObj, auditContext?.sourceFileName);

            // Deterministic paperTotalMarks fallback: scan cover + last 3 pages for explicit total-mark statements
            if (parsedObj?.examDetails && (!parsedObj.examDetails.paperTotalMarks || Number(parsedObj.examDetails.paperTotalMarks) <= 0)) {
                const candidatePages = [
                    ...pages.slice(0, 2),
                    ...pages.slice(Math.max(2, pages.length - 3))
                ].join('\n');
                const totalMatch = candidatePages.match(
                    /\b(?:total\s+(?:marks?\s+)?for\s+(?:this\s+)?paper|maximum\s+mark(?:s)?|total\s+for\s+paper|paper\s+total|total\s+marks?)\s*[:=\-]?\s*(\d{2,3})\b|\b(?:total\s*[:=\-]?\s*(\d{2,3})\s*marks?|(\d{2,3})\s+marks?\s+total)\b/i
                );
                if (totalMatch) {
                    const extractedTotal = parseInt(totalMatch[1] || totalMatch[2] || totalMatch[3] || '0', 10);
                    if (Number.isInteger(extractedTotal) && extractedTotal >= 15 && extractedTotal <= 300) {
                        parsedObj.examDetails.paperTotalMarks = extractedTotal;
                    }
                }
            }

            const qCount = parsedObj?.questions ? Object.keys(parsedObj.questions).length : 0;
            if (qCount === 0 || (pages.length >= 6 && qCount < 2)) {
                console.warn(
                    `⚠️ [MarkingSchemeParser] Digital-Text Fast-Path extracted only ${qCount} question(s) from ${pages.length} pages — falling back to 130-DPI Vision parser.`
                );
                return null;
            }

            if (isScopedPartialParse) {
                parsedObj._isScopedPartialParse = true;
            } else if (rawPdfCacheKey) {
                const resolvedTextKey = normalizedTextCacheKey || this.computeCanonicalDigitalTextCacheKey(allPages);
                void this.cacheSchemeByPdfBuffers(rawPdfCacheKey, parsedObj, allPages.length, resolvedTextKey);
            }
            console.log(
                `✅ [MarkingSchemeParser] Digital-Text Fast-Path extracted ${qCount} question(s) cleanly from ${pages.length}${isScopedPartialParse ? `/${allPages.length}` : ''}-page PDF (${attachedDiagramImages.length} diagram image(s) rasterized, ${pages.length - attachedDiagramImages.length} text-only page(s) skipped rasterization).`
            );
            return parsedObj;
        } catch (err) {
            if (err instanceof UserFacingError) {
                throw err;
            }
            console.warn(
                `⚠️ [MarkingSchemeParser] Digital-Text Fast-Path non-fatal fallback to 130-DPI Vision:`,
                err instanceof Error ? err.message : String(err)
            );
            return null;
        }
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
        const { resolveExecutionPlan } = await import('../../config/aiModels.js');
        const PARSER_MODEL = resolveExecutionPlan('fast', 'markingScheme').modelId as any;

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
        const memKey = namespaceMemoryKey(cacheKey);
        const schemeCacheCol = resolveCacheCollection('parsedMarkingSchemesCache');

        if (!isEvalColdCache()) {
            const isCassetteReplayCache = process.env.GOLDEN_CASSETTE_REPLAY_CACHE === 'true';
            // 1. Check fast in-memory cache
            if (!isCassetteReplayCache) {
                const memCached = this.memoryCache.get(memKey);
                if (memCached && memCached.questions && Object.keys(memCached.questions).length > 0) {
                    if (this.isStaleScopedLorCacheEntry(memCached)) {
                        console.log(`♻️ [MarkingSchemeParser] Bypassing stale in-memory cache (${cacheKey.slice(0, 12)}) with S-scoped LOR split on official paper "${memCached.examDetails?.paperCode}" — re-parsing cleanly.`);
                        this.memoryCache.delete(memKey);
                    } else {
                        console.log(`⚡ [MarkingSchemeParser] In-memory cache HIT (${cacheKey.slice(0, 12)}) for ${base64Images.length} scheme page(s).`);
                        const canonicalMem = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(memCached)));
                        assertNoDuplicateQuestionsInMarkScheme(canonicalMem, auditContext?.sourceFileName);
                        recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalMem });
                        return canonicalMem;
                    }
                }
            }

            // 2. Check Firestore persistent cache
            try {
                const db = getFirestore();
                if (db) {
                    const docSnap = await db.collection(schemeCacheCol).doc(cacheKey).get();
                    if (docSnap.exists) {
                        const data = docSnap.data();
                        if (data?.parsedScheme && data.parsedScheme.questions && Object.keys(data.parsedScheme.questions).length > 0) {
                            if (this.isStaleScopedLorCacheEntry(data.parsedScheme)) {
                                console.log(`♻️ [MarkingSchemeParser] Bypassing stale Firestore cache (${cacheKey.slice(0, 12)}) with S-scoped LOR split on official paper "${data.parsedScheme.examDetails?.paperCode}" — re-parsing cleanly.`);
                            } else {
                                console.log(`⚡ [MarkingSchemeParser] Firestore cache HIT (${cacheKey.slice(0, 12)}, col=${schemeCacheCol}) for ${base64Images.length} scheme page(s).`);
                                const canonicalCached = this.canonicalizeParsedScheme(JSON.parse(JSON.stringify(data.parsedScheme)));
                                assertNoDuplicateQuestionsInMarkScheme(canonicalCached, auditContext?.sourceFileName);
                                recordPassiveFirestoreCacheHit(schemeCacheCol, cacheKey, { parsedScheme: canonicalCached });
                                this.memoryCache.set(memKey, canonicalCached);
                                return JSON.parse(JSON.stringify(canonicalCached));
                            }
                        }
                    }
                }
            } catch (cacheReadErr) {
                if (cacheReadErr instanceof UserFacingError) throw cacheReadErr;
                // Non-fatal: proceed to LLM extraction
            }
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
                const { MarkingResultParser } = await import('./MarkingResultParser.js');
                const parseVisionBatch = async (imgs: string[], label: string): Promise<any | null> => {
                    const response = await ModelProvider.callGeminiChat(
                        prompt,
                        `Extract the marking scheme data from these images${label ? ` (${label})` : ''} into the requested JSON format.`,
                        imgs,
                        PARSER_MODEL,
                        true, // forceJsonResponse
                        tracker,
                        'markingScheme',
                        undefined,
                        { maxOutputTokensOverride: 32768 }
                    );
                    const extracted = MarkingResultParser.extractJsonFromResponse(response.content);
                    return MarkingResultParser.repairJson(extracted, response.finishReason === 'MAX_TOKENS');
                };
                try {
                    rawParsedObj = await parseVisionBatch(lightweightSchemeImages, '');
                } catch (singleErr) {
                    if (lightweightSchemeImages.length >= 4) {
                        console.warn(`⚠️ [MarkingSchemeParser] Single Vision call failed (${singleErr instanceof Error ? singleErr.message : String(singleErr)}) — retrying as 2 split halves...`);
                        rawParsedObj = null;
                    } else {
                        throw singleErr;
                    }
                }
                const singleQCount = rawParsedObj?.questions && typeof rawParsedObj.questions === 'object'
                    ? Object.keys(rawParsedObj.questions).length
                    : 0;
                if (singleQCount === 0 && lightweightSchemeImages.length >= 4) {
                    const mid = Math.ceil(lightweightSchemeImages.length / 2);
                    const [left, right] = await Promise.all([
                        parseVisionBatch(lightweightSchemeImages.slice(0, mid), `pages 1-${mid}`),
                        parseVisionBatch(lightweightSchemeImages.slice(mid), `pages ${mid + 1}-${lightweightSchemeImages.length}`)
                    ]);
                    const validHalves = [left, right].filter((h) => h && typeof h === 'object');
                    if (validHalves.length > 0) {
                        rawParsedObj = mergeParsedSchemeChunks(validHalves);
                    }
                }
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

                const callChunkOnce = async (
                    images: string[],
                    label: string,
                    conciseParaphrase: boolean = false
                ): Promise<any | null> => {
                    const paraphraseNote = conciseParaphrase
                        ? ' IMPORTANT: Summarize and paraphrase all marking criteria, indicative content, and examiner notes concisely in your own words (do NOT copy long verbatim paragraphs) while preserving every question number, sub-question, exact mark allocation, and key grading point.'
                        : '';
                    const res = await ModelProvider.callGeminiChat(
                        prompt,
                        `Extract the marking scheme data from these images (${label}) into the requested JSON format.${paraphraseNote}`,
                        images,
                        PARSER_MODEL,
                        true, // forceJsonResponse
                        tracker,
                        'markingScheme'
                    );
                    const parsed = JSON.parse(stripJsonCodeFences(res.content));
                    return parsed && typeof parsed === 'object' ? parsed : null;
                };

                let hasIncompleteSplit = false;

                const parseSliceResilient = async (
                    slice: string[],
                    label: string,
                    depth: number
                ): Promise<any | null> => {
                    // Attempt 1: standard extraction (or concise paraphrase if already split deep)
                    try {
                        const parsed = await callChunkOnce(slice, label, depth >= 2);
                        if (parsed) return parsed;
                    } catch (err) {
                        console.warn(`⚠️ [MarkingSchemeParser] ${label} attempt 1 failed:`, err);
                    }

                    // Attempt 2 on smaller slices (<= 6 pages): retry with concise/paraphrased instruction
                    // to bypass Gemini RECITATION blocks on published exam board mark scheme tables.
                    if (slice.length <= 6) {
                        try {
                            const parsed = await callChunkOnce(slice, label, true);
                            if (parsed) {
                                console.log(`✅ [MarkingSchemeParser] ${label} recovered via concise/paraphrased retry.`);
                                return parsed;
                            }
                        } catch (err) {
                            console.warn(`⚠️ [MarkingSchemeParser] ${label} attempt 2 (paraphrased) failed:`, err);
                        }
                    }

                    // Adaptive 2-way split (up to depth 2: e.g. 12 -> 6+7 -> 3+4 pages)
                    if (slice.length >= 4 && depth < 2) {
                        const mid = Math.ceil(slice.length / 2);
                        const leftSlice = slice.slice(0, mid);
                        const rightSlice = slice.slice(Math.max(0, mid - 1));
                        console.log(`🔀 [MarkingSchemeParser] Splitting failed ${label} (${slice.length} pages) into 2 sub-batches (${leftSlice.length} + ${rightSlice.length} pages)...`);

                        const [leftObj, rightObj] = await Promise.all([
                            parseSliceResilient(leftSlice, `${label}, part A`, depth + 1),
                            parseSliceResilient(rightSlice, `${label}, part B`, depth + 1),
                        ]);

                        if (leftObj && rightObj) {
                            console.log(`✅ [MarkingSchemeParser] ${label} recovered via 2-way split.`);
                            return mergeParsedSchemeChunks([leftObj, rightObj]);
                        }
                        hasIncompleteSplit = true;
                        console.warn(`⚠️ [MarkingSchemeParser] ${label} split recovery incomplete (partA=${Boolean(leftObj)}, partB=${Boolean(rightObj)}).`);
                        // Preserve whichever half succeeded for marking, while `hasIncompleteSplit` keeps completeness=false
                        return leftObj || rightObj || null;
                    }

                    return null;
                };

                const parseChunkWithRetry = async (chunkImages: string[], idx: number): Promise<any | null> => {
                    return parseSliceResilient(chunkImages, `batch ${idx + 1} of ${chunks.length}`, 0);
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

                // A batch succeeds when it returns valid parsed JSON without error and no split half failed.
                // Edge batches (first batch = cover/intro/shared grids; last batch = copyright/blank page)
                // may legitimately contain 0 questions on long Literature/Humanities mark schemes.
                allChunksSucceeded =
                    !hasIncompleteSplit &&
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
                console.warn(`⚠️ [MarkingSchemeParser] Partially parsed custom scheme (one or more parallel batches failed).`);
            } else {
                console.log(`✅ [MarkingSchemeParser] Successfully parsed custom scheme.`);
            }

            if (allChunksSucceeded && parsedObj && parsedObj.questions && Object.keys(parsedObj.questions).length > 0) {
                if (this.memoryCache.size > 100) {
                    const firstKey = this.memoryCache.keys().next().value;
                    if (firstKey) this.memoryCache.delete(firstKey);
                }
                this.memoryCache.set(memKey, parsedObj);

                // Fire-and-forget write to Firestore parse cache.
                // NOTE: Official past-paper auto-persistence is NOT done here — it is gated by a completeness
                // check in `persistOfficialPastPaperIfComplete` (needs the question paper to cross-verify).
                try {
                    const db = getFirestore();
                    if (db) {
                        void db.collection(schemeCacheCol).doc(cacheKey).set({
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

    static isMathematicsOrEnglishLanguage(subject?: string, paperCode?: string): boolean {
        return ExamCatalogRepository.isMathematicsOrEnglishLanguage(subject, paperCode);
    }

    static async getCatalogedSchemeFromDatabase(board?: string, paperCode?: string, examSeries?: string): Promise<any | null> {
        return ExamCatalogRepository.getCatalogedSchemeFromDatabase(board, paperCode, examSeries);
    }

    static async schemeExistsInDatabase(board?: string, paperCode?: string, examSeries?: string): Promise<boolean> {
        return ExamCatalogRepository.schemeExistsInDatabase(board, paperCode, examSeries);
    }

    static async examPaperExistsInDatabase(
        board?: string,
        paperCode?: string,
        examSeries?: string,
        opts?: { ignoreIncompleteAutoPersisted?: boolean }
    ): Promise<boolean> {
        return ExamCatalogRepository.examPaperExistsInDatabase(board, paperCode, examSeries, opts);
    }

    static async paperExistsInDatabase(board?: string, paperCode?: string, examSeries?: string): Promise<boolean> {
        return ExamCatalogRepository.paperExistsInDatabase(board, paperCode, examSeries);
    }

    private static collectSchemeScores(parsedScheme: any): Map<string, number> {
        return CatalogCompletenessValidator.collectSchemeScores(parsedScheme);
    }

    static isMultiOptionPaperSubject(subject?: string, paperCode?: string): boolean {
        return CatalogCompletenessValidator.isMultiOptionPaperSubject(subject, paperCode);
    }

    static assessSchemeCompleteness(parsedScheme: any, paperStatedTotal?: number | null): CompletenessReport {
        return CatalogCompletenessValidator.assessSchemeCompleteness(parsedScheme, paperStatedTotal);
    }

    static assessQuestionPaperCompleteness(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>
    ): { isComplete: boolean; reasons: string[]; warnings: string[] } {
        return CatalogCompletenessValidator.assessQuestionPaperCompleteness(parsedScheme, extractedQuestions);
    }

    static selectBlankPagesCoveringMissingQuestions(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string }>,
        blankMappedPages?: BlankMappedPageForCatalog[]
    ): {
        canComplete: boolean;
        pagesToExtract: BlankMappedPageForCatalog[];
        missingBases: string[];
    } {
        return CatalogCompletenessValidator.selectBlankPagesCoveringMissingQuestions(
            parsedScheme,
            extractedQuestions,
            blankMappedPages
        );
    }

    static mergeExtractedBlankPageQuestions(
        existingQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
        blankPageQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>
    ): Array<{ questionNumber?: string | null; text?: string; parentText?: string }> {
        return CatalogCompletenessValidator.mergeExtractedBlankPageQuestions(existingQuestions, blankPageQuestions);
    }

    /**
     * Lightweight background vision pass that extracts printed question stems/sub-questions from
     * unattempted exam pages skipped by Stage-2 classification so `fullExamPapers` can still be
     * cataloged cleanly.
     */
    static async extractQuestionsFromDigitalPdfText(params: {
        pageTexts: string[];
        label: string;
        tracker?: UsageTracker;
    }): Promise<Array<{ questionNumber: string; text: string; parentText?: string; marks?: number; pageIndices?: number[] }>> {
        const { pageTexts, label, tracker } = params;
        if (!Array.isArray(pageTexts) || pageTexts.length === 0) return [];
        const { DigitalPaperStructureService } = await import('./DigitalPaperStructureService.js');
        return DigitalPaperStructureService.extractStructuredDigitalPaper({
            pageTexts: pageTexts.map((text, pageIndex) => ({ pageIndex, text })),
            label,
            model: 'lite',
            tracker,
        });
    }

    static async extractQuestionsFromBlankPages(
        pagesToExtract: BlankMappedPageForCatalog[],
        tracker?: UsageTracker
    ): Promise<Array<{ questionNumber: string; text: string; parentText?: string; marks?: number }>> {
        if (!Array.isArray(pagesToExtract) || pagesToExtract.length === 0) return [];

        const systemPrompt = `Role: You are an advanced Exam Data Extraction AI. Your task is to accurately transcribe printed exam questions from unattempted exam paper pages into a valid JSON object.

Return ONLY valid JSON matching this exact schema:
{
  "questions": [
    {
      "questionNumber": "13",
      "text": "Verbatim introductory stem ONLY + [Diagram: ...] if present (or empty string \\"\\" if none)",
      "marks": null,
      "subQuestions": [
        { "part": "ai", "text": "Verbatim text for part (a)(i) + [Diagram: ...] if present", "marks": 1 },
        { "part": "aii", "text": "Verbatim text for part (a)(ii)", "marks": 2 },
        { "part": "b", "text": "Verbatim text for part (b)", "marks": 4 }
      ]
    }
  ]
}

Strict Extraction Guidelines:
1. Question Hierarchy & Marks:
   - Single-Part Questions: If a question has NO sub-labels, set "subQuestions": [] and put the verbatim question text and integer "marks" at the root.
   - Multi-Part Questions: Put ONLY the introductory stem/context in root "text", and put each part inside "subQuestions" with its integer "marks" (e.g. "(4)" or "[4]" -> 4). Leave root "marks" as null or the exact sum of its sub-questions.
   - Combine nested labels into a single string for "part" WITHOUT the main question number (e.g. Question 7, (a), (i) -> "part": "ai").
2. Absolute Data Integrity (Prohibition of Synthesis):
   - No Summary Text: Strictly forbidden from generating summary headings, titles, or descriptions that do not exist in the source text.
   - Zero-Filler Rule: If a parent question goes straight to part (a) with no introductory text, set root "text" to "".
   - Literal Transcription: 100% verbatim match of the printed exam question text (ignore page headers, footers, copyright notices, and blank dotted answer lines). No placeholders like "[cite ...]".
3. Non-Textual Elements (Self-Contained Descriptions for Regeneration):
   - If a question contains a diagram, graph, plot, geometry figure, probability tree, chart, or table, embed a 100% self-contained technical description directly inside the "text" field using the format: [Diagram: detailed_description] (or [Table: detailed_description]).
   - CRITICAL: The description must contain EVERYTHING a secondary AI or plotting program needs to recreate the image from scratch without reading the rest of the question text.
   - Graphs/Plots: Explicitly include exact equations/functions (e.g. y = 2x^2 + 3x - 9), axis limits, intercepts, axis labels, and key coordinates inside the brackets, even if already stated in the question text.
   - Geometry/Shapes: Include all side lengths, angles, parallel/right-angle markers, vertices (A, B, C), and spatial relationships directly in the description.
   - BAD: [Diagram: A parabola opening upwards on a grid from x=-3 to x=3.]
   - GOOD: [Diagram: A Cartesian coordinate grid showing the graph of the quadratic equation y = 2x^2 + 3x - 9. The x-axis ranges from -3 to 3, and the y-axis ranges from -10 to 11. The parabola opens upwards, crossing the y-axis at (0, -9).]`;

        const extractBatch = async (
            batchPages: BlankMappedPageForCatalog[]
        ): Promise<Array<{ questionNumber: string; text: string; parentText?: string; marks?: number }>> => {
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
                'lite',
                true,
                tracker,
                'blankPageCatalog'
            );

            const parsed = JSON.parse(stripJsonCodeFences(response.content));
            const rawQuestions = Array.isArray(parsed?.questions) ? parsed.questions : [];
            return flattenBlankPageQuestionsResponse(rawQuestions);
        };

        // Chunk large unattempted sections (e.g. 16+ pages) into 6-page batches with bounded concurrency (3)
        // so output stays within token limits and transcription accuracy remains high.
        const BLANK_EXTRACT_BATCH_SIZE = 6;
        const MAX_CONCURRENT_BATCHES = 3;
        const batches: BlankMappedPageForCatalog[][] = [];
        for (let i = 0; i < pagesToExtract.length; i += BLANK_EXTRACT_BATCH_SIZE) {
            batches.push(pagesToExtract.slice(i, i + BLANK_EXTRACT_BATCH_SIZE));
        }

        const flattened: Array<{ questionNumber: string; text: string; parentText?: string; marks?: number }> = [];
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
     * Targeted, cost-capped background enrichment for brand-new Maths papers in `fullExamPapers`:
     * Only inspects attempted pages whose extracted question text references a printed visual
     * (diagram, graph, grid, triangle, circle, histogram, tree diagram, etc.) AND lacks an inline
     * `[Diagram: ...]` tag. Produces self-contained technical descriptions so DiagramBridgeService
     * can redraw the diagram in model answers.
     */
    static async enrichMathDiagramDescriptionsForCatalog<
        T extends { questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }
    >(params: {
        subject?: string;
        paperCode?: string;
        extractedQuestions: T[];
        attemptedQuestionPages?: BlankMappedPageForCatalog[];
        label?: string;
        tracker?: UsageTracker;
    }): Promise<T[]> {
        const { subject, paperCode, extractedQuestions, attemptedQuestionPages = [], label = 'Maths paper', tracker } = params;
        if (!Array.isArray(extractedQuestions) || extractedQuestions.length === 0 || attemptedQuestionPages.length === 0) {
            return extractedQuestions;
        }

        const isMathPaper =
            /\bmath/i.test(String(subject || '')) ||
            /^(?:1MA1|8300|J560|9MA0|8MA0|7357|7356|H240|H230|0580|0606|4MA1|9709|WMA|WME|WST|WFM)/i.test(String(paperCode || '').trim());
        if (!isMathPaper) {
            return extractedQuestions;
        }

        const DIAGRAM_CUE_REGEX =
            /\b(?:diagram|graph|grid|figure|triangle|circle|polygon|quadrilateral|parallelogram|trapezium|pentagon|hexagon|prism|cylinder|cone|sphere|pyramid|sector|chord|tangent|parallel|angle|bearing|histogram|bar\s+chart|pie\s+chart|box\s+plot|scatter\s+graph|cumulative\s+frequency|frequency\s+polygon|tree\s+diagram|venn\s+diagram|number\s+line|coordinate|axes|sketch|plot|table\s+shows|shown\s+(?:below|above|opposite))\b/i;
        const HAS_DIAGRAM_TAG_REGEX = /\[(?:Type:\s*)?(?:Diagram|Graph|Table|Figure)\s*:/i;

        const normQ = (s?: string | null) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        const getBase = (s: string) => s.match(/^(\d+)/)?.[1] || s;

        // Identify base questions that reference a visual and do NOT already have a [Diagram: ...] tag
        const basesWithTag = new Set<string>();
        const basesNeedingDiagram = new Set<string>();
        for (const q of extractedQuestions) {
            const nk = normQ(q.questionNumber);
            if (!nk) continue;
            const base = getBase(nk);
            const combined = `${q.parentText || ''} ${q.text || ''}`;
            if (HAS_DIAGRAM_TAG_REGEX.test(combined)) {
                basesWithTag.add(base);
            } else if (DIAGRAM_CUE_REGEX.test(combined)) {
                basesNeedingDiagram.add(base);
            }
        }
        basesWithTag.forEach(b => basesNeedingDiagram.delete(b));

        if (basesNeedingDiagram.size === 0) {
            return extractedQuestions;
        }

        const pagesToInspect = attemptedQuestionPages.filter(p => {
            if (!p?.imageData || !Array.isArray(p.questionNumbers) || p.questionNumbers.length === 0) return false;
            return p.questionNumbers.some(qn => basesNeedingDiagram.has(getBase(normQ(qn))));
        });

        if (pagesToInspect.length === 0) {
            return extractedQuestions;
        }

        const systemPrompt = `Role: You are an advanced Maths Exam Diagram Extraction AI.
For each requested question on the provided exam pages, inspect ONLY the printed mathematical diagram, graph, grid, geometric figure, probability tree, chart, or table (IGNORE all student handwriting/markings).

Return ONLY valid JSON:
{
  "diagrams": [
    {
      "questionNumber": "7",
      "description": "[Diagram: A Cartesian coordinate grid showing the graph of y = 2x^2 + 3x - 9. The x-axis ranges from -3 to 3, and the y-axis ranges from -10 to 11. The parabola opens upwards, crossing the y-axis at (0, -9).]"
    }
  ]
}

Strict Rules:
- Only output entries for questions that ACTUALLY have a printed diagram, graph, grid, chart, tree, or table. Omit questions with no printed visual.
- Every "description" MUST start with "[Diagram: " (or "[Table: ") and end with "]".
- CRITICAL (100% Self-Contained): The description must contain EVERYTHING a secondary AI or plotting program needs to recreate the image from scratch without reading the rest of the question text.
  * Graphs/Plots: Explicitly include exact functions/equations, axis limits, intercepts, axis labels, and key coordinates inside the brackets.
  * Geometry/Shapes: Include all side lengths, angles, parallel/right-angle markers, vertices (A, B, C), and spatial relationships directly in the description.
  * BAD: [Diagram: A parabola opening upwards on a grid from x=-3 to x=3.]
  * GOOD: [Diagram: A Cartesian coordinate grid showing the graph of y = 2x^2 + 3x - 9. The x-axis ranges from -3 to 3, and the y-axis ranges from -10 to 11. The parabola opens upwards, crossing the y-axis at (0, -9).]
- No placeholders like "[cite ...]".`;

        try {
            console.log(`📐 [AUTO-CATALOG] Extracting self-contained [Diagram: ...] descriptions from ${pagesToInspect.length} Maths page(s) for Q${Array.from(basesNeedingDiagram).join(', ')} (${label})...`);
            const diagramByKey = new Map<string, string>();
            const BATCH_SIZE = 6;
            for (let i = 0; i < pagesToInspect.length; i += BATCH_SIZE) {
                const batch = pagesToInspect.slice(i, i + BATCH_SIZE);
                const lightweightImages = await Promise.all(
                    batch.map(p => ImageUtils.createLightweightCopy(p.imageData, 1200).catch(() => p.imageData))
                );
                const targetHints = batch
                    .map((p, idx) => `Image ${idx + 1} (Page ${p.pageIndex + 1}): Q${p.questionNumbers.filter(qn => basesNeedingDiagram.has(getBase(normQ(qn)))).join(', ')}`)
                    .join('\n');
                const response = await ModelProvider.callGeminiChat(
                    systemPrompt,
                    `Extract self-contained [Diagram: ...] descriptions for the printed visuals on these Maths exam page(s):\n${targetHints}`,
                    lightweightImages,
                    'fast',
                    true,
                    tracker,
                    'blankPageCatalog'
                );
                const parsed = JSON.parse(stripJsonCodeFences(response.content));
                const list = Array.isArray(parsed?.diagrams) ? parsed.diagrams : [];
                for (const item of list) {
                    const qk = normQ(item?.questionNumber);
                    let desc = String(item?.description || '').trim();
                    if (!qk || !desc) continue;
                    if (!HAS_DIAGRAM_TAG_REGEX.test(desc)) {
                        desc = `[Diagram: ${desc.replace(/^\[|\]$/g, '').trim()}]`;
                    }
                    if (!diagramByKey.has(qk)) {
                        diagramByKey.set(qk, desc);
                    }
                }
            }

            if (diagramByKey.size === 0) return extractedQuestions;

            // Attach each extracted [Diagram: ...] tag once to the matching question (exact key first, else first entry of that base question)
            const attachedBases = new Set<string>();
            return extractedQuestions.map(q => {
                const nk = normQ(q.questionNumber);
                if (!nk) return q;
                const base = getBase(nk);
                const exactDesc = diagramByKey.get(nk);
                const baseDesc = !attachedBases.has(base) ? diagramByKey.get(base) : undefined;
                const chosenDesc = exactDesc || baseDesc;
                if (!chosenDesc) return q;
                const existingText = String(q.text || '').trim();
                if (HAS_DIAGRAM_TAG_REGEX.test(existingText)) return q;
                attachedBases.add(base);
                return {
                    ...q,
                    text: existingText ? `${existingText} ${chosenDesc}` : chosenDesc
                };
            });
        } catch (err) {
            console.warn(`⚠️ [AUTO-CATALOG] Maths diagram description enrichment failed for ${label}:`, err);
            return extractedQuestions;
        }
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
        attemptedQuestionPages?: BlankMappedPageForCatalog[];
        hasSeparateOfficialSchemeUpload?: boolean;
        sourceIsDigitalPdf?: boolean;
        msAlreadyInDb?: boolean;
        qpAlreadyInDb?: boolean;
        qpSourceIsDigitalPdf?: boolean;
        digitalQpPageTexts?: string[];
        preExtractedDigitalQuestions?: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
        tracker?: UsageTracker;
    }): Promise<{ persisted: boolean; schemePersisted?: boolean; paperPersisted?: boolean; report?: CompletenessReport }> {
        const {
            parsedScheme,
            extractedQuestions,
            paperStatedTotal,
            auditContext,
            isUnofficialOrPracticePaper,
            documentEvidenceText,
            blankMappedPages,
            attemptedQuestionPages,
            hasSeparateOfficialSchemeUpload = false,
            sourceIsDigitalPdf,
            msAlreadyInDb = false,
            qpAlreadyInDb = false,
            qpSourceIsDigitalPdf,
            digitalQpPageTexts,
            preExtractedDigitalQuestions,
            tracker
        } = params;
        try {
            const schemeProvenance = evaluateMarkSchemeProvenance({ parsedScheme });
            if (!schemeProvenance.isOfficialScheme || !this.isOfficialPastPaperScheme(parsedScheme)) {
                const details = parsedScheme?.examDetails || {};
                const diagLabel = `${details.board || 'Unknown'} ${details.paperCode || auditContext?.sourceFileName || 'unknown'} ${details.exam_series || ''}`.trim();
                const diagReasons: string[] = [];
                if (!schemeProvenance.isOfficialScheme) diagReasons.push(`provenance=${schemeProvenance.rejectionReason || 'unofficial'}`);
                if (details.isUnofficialOrPractice === true) diagReasons.push('examDetails.isUnofficialOrPractice=true');
                if (details.isOfficial === false || details.isPractice === true || details.isMock === true) diagReasons.push('flagged practice/mock');
                if (!isWhitelistedOfficialExamBoard(String(details.board || '').trim())) diagReasons.push(`board "${details.board || ''}" not whitelisted`);
                const pc = String(details.paperCode || '').trim();
                if (!pc || pc.length < 3 || !/[0-9]/.test(pc) || /^(uploaded|custom|unknown|n\/a|none)$/i.test(pc)) diagReasons.push(`invalid paperCode "${pc}"`);
                if (!String(details.subject || '').trim()) diagReasons.push('missing subject');
                const qCount = parsedScheme?.questions && typeof parsedScheme.questions === 'object' ? Object.keys(parsedScheme.questions).length : 0;
                if (qCount < 3) diagReasons.push(`only ${qCount} question(s)`);
                const scopedKs = parsedScheme?.questions && typeof parsedScheme.questions === 'object'
                    ? Object.keys(parsedScheme.questions).filter(k => Boolean(extractQuestionScopePrefix(k)))
                    : [];
                if (scopedKs.length > 0) diagReasons.push(`scoped keys present (${scopedKs.slice(0, 4).join(', ')})`);
                console.log(`🚫 [AUTO-CATALOG] Skipped "${diagLabel}" — failed official scheme eligibility (${diagReasons.join('; ') || 'unofficial text indicator matched'}).`);
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            // Printed question stems explicitly saying "Practice Paper / Rewritten Questions / Modelled on..."
            // prove the entire assessment is a synthetic practice paper -> reject persisting both collections.
            const printedQuestionStemsText = (extractedQuestions || [])
                .flatMap(q => [q?.text || '', q?.parentText || ''])
                .filter(Boolean)
                .join(' ');
            if (hasUnofficialPaperIndicators(printedQuestionStemsText)) {
                console.log(`🛡️ [AUTO-CATALOG] Skipped persisting unofficial/practice paper "${auditContext?.sourceFileName || parsedScheme.examDetails?.paperCode || 'unknown'}".`);
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            const isQuestionPaperUnofficial =
                isUnofficialOrPracticePaper === true || hasUnofficialPaperIndicators(documentEvidenceText || '');

            // When NO separate mark scheme file was attached, student-paper unofficial flags block everything;
            // when a separate official Mark Scheme PDF/image WAS attached (e.g. 9MA0-02 June 2026 MS PDF + student lined paper),
            // catalog `markingSchemes` while skipping `fullExamPapers`!
            if (isQuestionPaperUnofficial && !hasSeparateOfficialSchemeUpload) {
                console.log(`🛡️ [AUTO-CATALOG] Skipped persisting unofficial/practice paper "${parsedScheme?.examDetails?.paperCode || auditContext?.sourceFileName || 'unknown'}" (flagged by document geometry or evidence).`);
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

            const board = parsedScheme.examDetails?.board;
            const paperCode = parsedScheme.examDetails?.paperCode;
            const examSeries = parsedScheme.examDetails?.exam_series || parsedScheme.examDetails?.date;
            const label = `${board || ''} ${paperCode || ''} ${examSeries || ''}`.trim();
            const msDocId = board && paperCode && examSeries
                ? buildCatalogDocId(board, paperCode, examSeries, 'official')
                : 'official_unknown';
            const qpDocId = board && paperCode && examSeries
                ? buildCatalogDocId(board, paperCode, examSeries, 'official_paper')
                : 'official_paper_unknown';

            // Digital-only Auto-Catalog gate for Mark Schemes (skip only if MS is NOT already in DB;
            // half-cataloged DB MS backfills are still allowed to catalog a born-digital QP!).
            if (sourceIsDigitalPdf === false && !msAlreadyInDb) {
                console.log(
                    `📊 [CATALOG-AUDIT] docId=${msDocId} | qp=SKIPPED(non_digital_ms) | ms=SKIPPED(non_digital_ms) | digital=(qp:${Boolean(qpSourceIsDigitalPdf)},ms:false)`
                );
                return { persisted: false, schemePersisted: false, paperPersisted: false };
            }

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
                if (msAlreadyInDb) {
                    console.warn(
                        `⚠️ [AUTO-CATALOG] ${label}: existing DB mark scheme reported completeness warning(s) (${schemeReport.reasons.join('; ')}) — scheme is already in DB, proceeding to QP backfill.`
                    );
                } else {
                    console.log(`🚫 [AUTO-CATALOG] Skipped persisting ${label} — mark scheme is incomplete:`);
                    schemeReport.reasons.forEach(r => console.log(`     • [scheme] ${r}`));
                    AdminAlertService.recordAutoCatalogRecovery({
                        sessionId: auditContext?.sessionId,
                        artifactType: 'marking_scheme',
                        label,
                        docId: msDocId,
                        reasons: schemeReport.reasons,
                        payload: parsedScheme,
                        sourceFileName: auditContext?.sourceFileName,
                    });
                    console.log(
                        `📊 [CATALOG-AUDIT] docId=${msDocId} | qp=SKIPPED(ms_incomplete) | ms=RECOVERY_EMITTED | digital=(qp:${Boolean(qpSourceIsDigitalPdf)},ms:${sourceIsDigitalPdf ?? 'unknown'})`
                    );
                    return { persisted: false, schemePersisted: false, paperPersisted: false, report };
                }
            }

            // 1. Persist complete official Mark Scheme to `markingSchemes` (decoupled from Question Paper completeness)
            let schemePersisted = false;
            if (!msAlreadyInDb) {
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
            }

            // 2. If Question Paper is official, digital, and incomplete, extract cleanly from the digital PDF text layer first
            //    (falls back to legacy Vision blank-page extraction ONLY when qpSourceIsDigitalPdf is undefined in legacy tests).
            const allowQpCatalog = qpSourceIsDigitalPdf !== false && qpAlreadyInDb !== true;
            if (qpAlreadyInDb === true) {
                console.log(`⚡ [AUTO-CATALOG] Skipped redundant digital QP extraction & save (already loaded from DB fullExamPapers) for ${label}.`);
            }
            const hasPreExtractedDigital = Array.isArray(preExtractedDigitalQuestions) && preExtractedDigitalQuestions.length > 0;
            const hasDigitalQpTexts = Array.isArray(digitalQpPageTexts) && digitalQpPageTexts.length > 0;
            const legacyBlankSelection =
                !hasPreExtractedDigital && !hasDigitalQpTexts && qpSourceIsDigitalPdf === undefined && Array.isArray(blankMappedPages) && blankMappedPages.length > 0
                    ? this.selectBlankPagesCoveringMissingQuestions(parsedScheme, effectiveExtractedQuestions, blankMappedPages)
                    : null;
            if (allowQpCatalog && !isQuestionPaperUnofficial && !paperReport.isComplete && (hasPreExtractedDigital || hasDigitalQpTexts || legacyBlankSelection?.canComplete)) {
                const alreadyInFullExamPapers = await this.examPaperExistsInDatabase(board, paperCode, examSeries, { ignoreIncompleteAutoPersisted: true });
                if (!alreadyInFullExamPapers) {
                    if (hasPreExtractedDigital) {
                        console.log(`⚡ [AUTO-CATALOG] Reusing unified DigitalPaperStructure (${preExtractedDigitalQuestions!.length} extracted entries, 0 extra LLM calls) for ${label}.`);
                        effectiveExtractedQuestions = preExtractedDigitalQuestions!.map((q) => ({
                            questionNumber: q.questionNumber ?? null,
                            text: q.text || '',
                            ...(q.parentText ? { parentText: q.parentText } : {}),
                        }));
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
                    } else if (hasDigitalQpTexts) {
                        try {
                            console.log(`📚 [AUTO-CATALOG] Extracting digital QP text (${digitalQpPageTexts!.length}p, 0 Vision tokens) for ${label}...`);
                            const digitalExtracted = await this.extractQuestionsFromDigitalPdfText({
                                pageTexts: digitalQpPageTexts!,
                                label,
                                tracker,
                            });
                            if (digitalExtracted.length > 0) {
                                effectiveExtractedQuestions = digitalExtracted;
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
                        } catch (digErr) {
                            console.warn(`⚠️ [AUTO-CATALOG] Digital QP text extraction failed for ${label}:`, digErr);
                        }
                    } else if (legacyBlankSelection && legacyBlankSelection.canComplete) {
                        try {
                            console.log(`📚 [AUTO-CATALOG] Extracting printed question text from ${legacyBlankSelection.pagesToExtract.length} unattempted page(s) for missing Q${legacyBlankSelection.missingBases.join(', ')} (${label})...`);
                            const blankExtracted = await this.extractQuestionsFromBlankPages(legacyBlankSelection.pagesToExtract, tracker);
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

            // 3. Persist Question Paper to `fullExamPapers` independently ONLY when digital, official & complete
            let paperPersisted = false;
            const schemeActionLabel = schemePersisted ? 'Cataloged official mark scheme for' : 'Preserved existing official mark scheme for';
            if (qpAlreadyInDb === true) {
                paperPersisted = false;
            } else if (qpSourceIsDigitalPdf === false) {
                console.log(`📚 [AUTO-CATALOG] ${schemeActionLabel} ${label}; skipped fullExamPapers (non-digital QP).`);
            } else if (isQuestionPaperUnofficial) {
                console.log(`📚 [AUTO-CATALOG] ${schemeActionLabel} ${label}; skipped fullExamPapers (student script / question paper flagged as unofficial or lined-paper).`);
            } else if (paperReport.isComplete) {
                const paperBlockedByCurated = isMathOrEnglish
                    ? await this.examPaperExistsInDatabase(board, paperCode, examSeries, { ignoreIncompleteAutoPersisted: true })
                    : false;

                if (paperBlockedByCurated) {
                    console.log(`🛡️ [AUTO-CATALOG] Skipped Maths/English exam paper "${label}" — already exists in fullExamPapers. Curated data preserved.`);
                } else {
                    effectiveExtractedQuestions = await this.enrichMathDiagramDescriptionsForCatalog({
                        subject: parsedScheme.examDetails?.subject,
                        paperCode,
                        extractedQuestions: effectiveExtractedQuestions,
                        attemptedQuestionPages,
                        label,
                        tracker,
                    });
                    const paperCtx: AutoPersistenceAuditContext = { ...(auditContext || {}), completeness: report };
                    await this.saveOfficialExamPaperQuestionsToDatabase(parsedScheme, effectiveExtractedQuestions, paperCtx);
                    paperPersisted = true;
                }
            } else {
                const schemeScores = CatalogCompletenessValidator.collectSchemeScores(parsedScheme);
                const schemeBaseSet = new Set(Array.from(schemeScores.keys()).map(k => getBaseQuestionNumber(k) || k));
                const matchedNonEmptyBases = new Set<string>();
                for (const q of effectiveExtractedQuestions || []) {
                    const nk = normQuestionKey(String(q?.questionNumber || ''));
                    if (!nk) continue;
                    const base = getBaseQuestionNumber(nk) || nk;
                    if (!schemeBaseSet.has(base)) continue;
                    if (String(q?.text || '').trim().length >= 12) {
                        matchedNonEmptyBases.add(base);
                    }
                }

                const paperBlockedByCurated = isMathOrEnglish
                    ? await this.examPaperExistsInDatabase(board, paperCode, examSeries, { ignoreIncompleteAutoPersisted: true })
                    : false;

                if (matchedNonEmptyBases.size >= 3 && !paperBlockedByCurated) {
                    effectiveExtractedQuestions = await this.enrichMathDiagramDescriptionsForCatalog({
                        subject: parsedScheme.examDetails?.subject,
                        paperCode,
                        extractedQuestions: effectiveExtractedQuestions,
                        attemptedQuestionPages,
                        label,
                        tracker,
                    });
                    const paperCtx: AutoPersistenceAuditContext = { ...(auditContext || {}), completeness: report };
                    await this.saveOfficialExamPaperQuestionsToDatabase(
                        parsedScheme,
                        effectiveExtractedQuestions,
                        paperCtx,
                        { allowPartialMerge: true }
                    );
                    paperPersisted = true;
                    console.log(`✅ [AUTO-CATALOG RESULT] ${label}: MS=${schemePersisted ? 'saved' : 'kept'}, QP=partial-merged (${matchedNonEmptyBases.size}/${schemeReport.baseQuestionCount} Qs).`);
                } else {
                    const reasonSummary = paperReport.reasons.length > 0 ? paperReport.reasons.join('; ') : 'question paper incomplete';
                    console.log(`📚 [AUTO-CATALOG RESULT] ${label}: MS=${schemePersisted ? 'saved' : 'kept'}, QP=skipped (${paperBlockedByCurated ? 'curated Maths/English preserved' : reasonSummary}).`);
                    if (!paperBlockedByCurated && allowQpCatalog && effectiveExtractedQuestions.length > 0) {
                        const canonicalQpPayload = buildCanonicalQuestionPaperRecoveryPayload({
                            docId: qpDocId,
                            board,
                            paperCode,
                            examSeries,
                            subject: parsedScheme.examDetails?.subject,
                            qualification: parsedScheme.examDetails?.qualification,
                            tier: parsedScheme.examDetails?.tier,
                            extractedQuestions: effectiveExtractedQuestions,
                            parsedScheme,
                            totalMarks: report.expectedTotalMarks || report.schemeTotalMarks,
                        });
                        AdminAlertService.recordAutoCatalogRecovery({
                            sessionId: auditContext?.sessionId,
                            artifactType: 'question_paper',
                            label,
                            docId: qpDocId,
                            reasons: paperReport.reasons.length > 0 ? paperReport.reasons : ['question paper incomplete'],
                            payload: canonicalQpPayload,
                            sourceFileName: auditContext?.sourceFileName,
                        });
                    }
                }
            }

            const qpAuditState =
                qpSourceIsDigitalPdf === false
                    ? 'SKIPPED(non_digital_qp)'
                    : isQuestionPaperUnofficial
                        ? 'SKIPPED(unofficial)'
                        : paperPersisted
                            ? 'SAVED'
                            : 'SKIPPED(incomplete)';
            console.log(
                `📊 [CATALOG-AUDIT] docId=${msDocId} | qp=${qpAuditState} | ms=${schemePersisted ? 'SAVED' : 'KEPT'} | digital=(qp:${Boolean(qpSourceIsDigitalPdf)},ms:${sourceIsDigitalPdf ?? 'unknown'})`
            );

            if (schemePersisted && paperPersisted && paperReport.isComplete) {
                console.log(`✅ [AUTO-CATALOG RESULT] ${label}: MS=saved, QP=saved (${report.baseQuestionCount} questions / ${report.subQuestionCount} sub-questions / ${report.schemeTotalMarks} marks, matches ${report.expectedTotalSource?.replace('_', ' ')} total).`);
            }

            return {
                persisted: schemePersisted || paperPersisted,
                schemePersisted,
                paperPersisted,
                report
            };
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.warn('⚠️ [AUTO-CATALOG] Completeness-gated persistence failed:', err);
            const ed = parsedScheme?.examDetails || {};
            const fallbackLabel = `${ed.board || 'Unknown'} ${ed.paperCode || auditContext?.sourceFileName || 'unknown'} ${ed.exam_series || ''}`.trim();
            const fallbackDocId =
                ed.board && ed.paperCode && (ed.exam_series || ed.date)
                    ? buildCatalogDocId(ed.board, ed.paperCode, ed.exam_series || ed.date, 'official')
                    : 'official_unknown';
            AdminAlertService.recordAutoCatalogRecovery({
                sessionId: auditContext?.sessionId,
                artifactType: 'marking_scheme',
                label: fallbackLabel,
                docId: fallbackDocId,
                reasons: [`Runtime exception: ${errMsg}`],
                payload: parsedScheme || { extractedQuestions },
                sourceFileName: auditContext?.sourceFileName,
            });
            return { persisted: false, schemePersisted: false, paperPersisted: false };
        }
    }

    /**
     * Auto-Catalog V2 (QP-only): Persists a verified complete official Question Paper to `fullExamPapers`
     * even when NO marking scheme exists in the DB or upload yet.
     *
     * Cost-aware early gating (zero LLM calls unless ALL pre-conditions pass):
     * 1. Verified official provenance (board + paperCode + 4-digit year series from cover/headers, not mock/lined).
     * 2. Not already present in `fullExamPapers`.
     * 3. Front-page total marks (or front-page question count) is known AND mapped base questions are contiguous Q1..Qn.
     * 4. Only then runs background blank-page extraction for unattempted pages (reusing the same single-pass prompt with marks).
     * 5. Persists ONLY if extracted marks match front-page total (exact match for compulsory papers, or full contiguous
     *    coverage with extractedTotal > frontPageTotal for multi-option papers). Tagged `hasMarkingScheme: false`.
     */
    static async persistStandaloneQuestionPaperIfComplete(params: {
        board?: string;
        paperCode?: string;
        examSeries?: string;
        subject?: string;
        qualification?: string;
        tier?: string;
        hasCoverVerifiedMetadata?: boolean;
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
        paperStatedTotal?: number | null;
        paperStatedQuestionCount?: number | null;
        isUnofficialOrPracticePaper?: boolean;
        documentEvidenceText?: string;
        blankMappedPages?: BlankMappedPageForCatalog[];
        attemptedQuestionPages?: BlankMappedPageForCatalog[];
        qpSourceIsDigitalPdf?: boolean;
        digitalQpPageTexts?: string[];
        preExtractedDigitalQuestions?: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
        optionalGroups?: Array<{ questions: string[]; choose: number }>;
        auditContext?: AutoPersistenceAuditContext;
        tracker?: UsageTracker;
    }): Promise<{ persisted: boolean; reasons?: string[]; warnings?: string[] }> {
        const {
            board,
            paperCode,
            examSeries,
            subject,
            qualification,
            tier,
            hasCoverVerifiedMetadata = false,
            extractedQuestions,
            paperStatedTotal,
            paperStatedQuestionCount,
            isUnofficialOrPracticePaper = false,
            documentEvidenceText = '',
            blankMappedPages = [],
            attemptedQuestionPages = [],
            qpSourceIsDigitalPdf,
            digitalQpPageTexts,
            preExtractedDigitalQuestions,
            optionalGroups,
            auditContext,
            tracker
        } = params;

        try {
            if (!hasCoverVerifiedMetadata || !board || !paperCode || !examSeries) {
                return { persisted: false, reasons: ['Missing cover-verified board, paperCode, or examSeries'] };
            }

            if (isUnofficialOrPracticePaper || hasUnofficialPaperIndicators(documentEvidenceText)) {
                return { persisted: false, reasons: ['Flagged as unofficial/practice/lined paper'] };
            }

            const printedStems = (extractedQuestions || [])
                .flatMap(q => [q?.text || '', q?.parentText || ''])
                .filter(Boolean)
                .join(' ');
            if (hasUnofficialPaperIndicators(printedStems)) {
                return { persisted: false, reasons: ['Printed stems indicate unofficial/practice paper'] };
            }

            if (!paperStatedTotal && !paperStatedQuestionCount) {
                return { persisted: false, reasons: ['No front-page total marks or question count detected'] };
            }

            const cleanRawSubject = (subject && !/^(UNSUPPORTED_SUBJECT|UNIVERSAL_BYOMS|GENERAL|UNKNOWN|N\/A)$/i.test(subject.trim()))
                ? subject.trim()
                : undefined;
            const cleanRawQual = (qualification && !/^(UNKNOWN|N\/A)$/i.test(qualification.trim()))
                ? qualification.trim()
                : undefined;
            const cleanRawTier = (tier && !/^(UNKNOWN|N\/A)$/i.test(tier.trim()))
                ? tier.trim()
                : undefined;
            const resolvedIdentity = resolvePaperIdentity({
                board,
                paperCodeHints: [paperCode],
                examSeries,
                subject: cleanRawSubject,
                qualification: cleanRawQual,
                tier: cleanRawTier,
            });
            const canonicalBoard = resolvedIdentity.board || board;
            const canonicalPaperCode = resolvedIdentity.fullPaperCode || paperCode;
            const label = `${canonicalBoard} ${canonicalPaperCode} ${examSeries}`.trim();
            const qpDocId = buildCatalogDocId(canonicalBoard, canonicalPaperCode, examSeries, 'official_paper');
            const resolvedSubject = resolvedIdentity.subject || 'General';
            const resolvedQualification = resolvedIdentity.qualification || qualification || 'GCSE';
            const resolvedTier = resolvedIdentity.tier || tier || 'N/A';

            // Digital-only Auto-Catalog gate: never spend Vision tokens cataloging scanned/photographed QPs
            if (qpSourceIsDigitalPdf === false) {
                console.log(
                    `📊 [CATALOG-AUDIT] docId=${qpDocId} | qp=SKIPPED(non_digital_qp) | ms=N/A | digital=(qp:false,ms:false)`
                );
                return {
                    persisted: false,
                    reasons: ['Non-digital QP upload (auto-catalog restricted to born-digital PDFs)'],
                };
            }

            // Zero-LLM-cost DB check FIRST: never re-extract or overwrite existing papers
            const alreadyExists = await this.examPaperExistsInDatabase(canonicalBoard, canonicalPaperCode, examSeries);
            if (alreadyExists) {
                console.log(
                    `📊 [CATALOG-AUDIT] docId=${qpDocId} | qp=SKIPPED(already_exists) | ms=N/A | digital=(qp:${Boolean(qpSourceIsDigitalPdf)},ms:false)`
                );
                return { persisted: false, reasons: ['Already exists in fullExamPapers'] };
            }

            let effectiveQuestions = extractedQuestions;
            const usePreExtractedDigital =
                Array.isArray(preExtractedDigitalQuestions) && preExtractedDigitalQuestions.length > 0;
            const useDigitalTextExtraction =
                usePreExtractedDigital || (Array.isArray(digitalQpPageTexts) && digitalQpPageTexts.length > 0);

            if (usePreExtractedDigital) {
                console.log(`⚡ [AUTO-CATALOG QP-ONLY] Reusing unified DigitalPaperStructure (${preExtractedDigitalQuestions!.length} extracted entries, 0 extra LLM calls) for ${label}.`);
                effectiveQuestions = preExtractedDigitalQuestions!;
            } else if (useDigitalTextExtraction) {
                try {
                    console.log(`📚 [AUTO-CATALOG QP-ONLY] Extracting digital QP text (${digitalQpPageTexts!.length}p, 0 Vision tokens) for ${label}...`);
                    const digitalExtracted = await this.extractQuestionsFromDigitalPdfText({
                        pageTexts: digitalQpPageTexts!,
                        label,
                        tracker,
                    });
                    if (digitalExtracted.length > 0) {
                        effectiveQuestions = digitalExtracted;
                    }
                } catch (digErr) {
                    console.warn(`⚠️ [AUTO-CATALOG QP-ONLY] Digital QP text extraction failed for ${label}:`, digErr);
                    return { persisted: false, reasons: ['Digital QP text extraction failed'] };
                }
            } else {
                // Zero-LLM-cost contiguity gate BEFORE extracting blank/unattempted pages (legacy non-digital test seam)
                const blankSelection = CatalogCompletenessValidator.selectBlankPagesForStandaloneQuestionPaper(
                    extractedQuestions,
                    blankMappedPages
                );
                if (!blankSelection.canComplete) {
                    return { persisted: false, reasons: ['Uploaded pages do not cover a contiguous Q1..Qn paper'] };
                }

                if (blankSelection.pagesToExtract.length > 0) {
                    try {
                        console.log(`📚 [AUTO-CATALOG QP-ONLY] Extracting printed text & marks from ${blankSelection.pagesToExtract.length} unattempted page(s) for missing Q${blankSelection.missingBases.join(', ')} (${label})...`);
                        const blankExtracted = await this.extractQuestionsFromBlankPages(blankSelection.pagesToExtract, tracker);
                        if (blankExtracted.length > 0) {
                            effectiveQuestions = CatalogCompletenessValidator.mergeExtractedBlankPageQuestions(
                                effectiveQuestions,
                                blankExtracted
                            );
                        }
                    } catch (blankErr) {
                        console.warn(`⚠️ [AUTO-CATALOG QP-ONLY] Background blank-page extraction failed for ${label}:`, blankErr);
                        return { persisted: false, reasons: ['Blank-page extraction failed'] };
                    }
                }
            }

            const report = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
                extractedQuestions: effectiveQuestions,
                paperStatedTotal,
                paperStatedQuestionCount,
                subject: resolvedSubject,
                paperCode,
                coverEvidenceText: documentEvidenceText,
                optionalGroups,
            });

            if (!report.isComplete) {
                console.log(`🚫 [AUTO-CATALOG QP-ONLY] Skipped persisting ${label} — incomplete: ${report.reasons.join('; ')}`);
                if (effectiveQuestions.length > 0) {
                    const canonicalQpPayload = buildCanonicalQuestionPaperRecoveryPayload({
                        docId: qpDocId,
                        board: canonicalBoard,
                        paperCode: canonicalPaperCode,
                        examSeries,
                        subject: resolvedSubject,
                        qualification: resolvedQualification,
                        tier: resolvedTier,
                        extractedQuestions: effectiveQuestions,
                        questionMarksMap: report.questionMarksMap,
                        totalMarks: report.expectedTotalMarks || report.extractedTotalMarks,
                    });
                    AdminAlertService.recordAutoCatalogRecovery({
                        sessionId: auditContext?.sessionId,
                        artifactType: 'question_paper',
                        label,
                        docId: qpDocId,
                        reasons: report.reasons,
                        payload: canonicalQpPayload,
                        sourceFileName: auditContext?.sourceFileName,
                    });
                }
                console.log(
                    `📊 [CATALOG-AUDIT] docId=${qpDocId} | qp=RECOVERY_EMITTED(${report.extractedTotalMarks}/${report.expectedTotalMarks ?? '?'}) | ms=N/A | digital=(qp:${useDigitalTextExtraction},ms:false)`
                );
                return { persisted: false, reasons: report.reasons, warnings: report.warnings };
            }

            report.warnings.forEach(w => console.warn(`⚠️ [AUTO-CATALOG QP-ONLY] ${label}: ${w}`));

            effectiveQuestions = await this.enrichMathDiagramDescriptionsForCatalog({
                subject: resolvedSubject,
                paperCode,
                extractedQuestions: effectiveQuestions,
                attemptedQuestionPages,
                label,
                tracker,
            });

            const saved = await ExamCatalogRepository.saveStandaloneQuestionPaperToDatabase({
                board: canonicalBoard,
                paperCode: canonicalPaperCode,
                examSeries,
                subject: resolvedSubject,
                qualification: resolvedQualification,
                tier: resolvedTier,
                extractedQuestions: effectiveQuestions,
                questionMarksMap: report.questionMarksMap,
                totalMarks: report.expectedTotalMarks || report.extractedTotalMarks,
                extractedMarksSum: report.extractedTotalMarks,
                auditContext,
            });

            console.log(
                `📊 [CATALOG-AUDIT] docId=${qpDocId} | qp=${saved ? 'SAVED' : 'SKIPPED'}(${report.extractedTotalMarks}/${report.expectedTotalMarks ?? report.extractedTotalMarks}) | ms=N/A | digital=(qp:${useDigitalTextExtraction},ms:false)`
            );
            return { persisted: saved, warnings: report.warnings };
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.warn('⚠️ [AUTO-CATALOG QP-ONLY] Unexpected error during standalone QP persistence:', err);
            const fallbackLabel = `${board || 'Unknown'} ${paperCode || auditContext?.sourceFileName || 'unknown'} ${examSeries || ''}`.trim();
            const fallbackDocId =
                board && paperCode && examSeries
                    ? buildCatalogDocId(board, paperCode, examSeries, 'official_paper')
                    : 'official_paper_unknown';
            AdminAlertService.recordAutoCatalogRecovery({
                sessionId: auditContext?.sessionId,
                artifactType: 'question_paper',
                label: fallbackLabel,
                docId: fallbackDocId,
                reasons: [`Runtime exception: ${errMsg}`],
                payload: buildCanonicalQuestionPaperRecoveryPayload({
                    docId: fallbackDocId,
                    board,
                    paperCode,
                    examSeries,
                    subject,
                    qualification,
                    tier,
                    extractedQuestions: extractedQuestions || [],
                    totalMarks: paperStatedTotal,
                }),
                sourceFileName: auditContext?.sourceFileName,
            });
            return { persisted: false };
        }
    }

    static async saveOfficialSchemeToDatabase(
        parsedObj: any,
        auditContext?: AutoPersistenceAuditContext
    ): Promise<string | null> {
        return ExamCatalogRepository.saveOfficialSchemeToDatabase(
            parsedObj,
            (s) => this.isOfficialPastPaperScheme(s),
            auditContext
        );
    }

    static async saveOfficialExamPaperQuestionsToDatabase(
        parsedScheme: any,
        extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
        auditContext?: AutoPersistenceAuditContext,
        opts?: { allowPartialMerge?: boolean }
    ): Promise<void> {
        return ExamCatalogRepository.saveOfficialExamPaperQuestionsToDatabase(
            parsedScheme,
            extractedQuestions,
            (s) => this.isOfficialPastPaperScheme(s),
            auditContext,
            opts
        );
    }

    static async findCatalogedSchemeByPaperHint(
        paperCodeHint?: string,
        subjectHint?: string,
        examSeriesHint?: string,
        options?: { requireExplicitSeriesIfAmbiguous?: boolean }
    ): Promise<any | null> {
        return ExamCatalogRepository.findCatalogedSchemeByPaperHint(
            paperCodeHint,
            subjectHint,
            examSeriesHint,
            options
        );
    }
}
