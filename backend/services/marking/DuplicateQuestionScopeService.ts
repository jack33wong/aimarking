import type { PageMap } from './ClassificationMapper.js';
import {
    combineQuestionAndPart,
    extractQuestionScopePrefix,
    getBaseQuestionNumber,
    getScopedBaseQuestionNumber,
    stripQuestionScopePrefix
} from '../../utils/TextNormalizationUtils.js';
import { ModelProvider } from '../../utils/ModelProvider.js';
import { resolveModelTier } from '../../config/aiModels.js';
import type UsageTracker from '../../utils/UsageTracker.js';

export interface ScopedQuestionMeta {
    printedQuestionNumber: string;
    packQuestionNumber?: string;
    sourcePaperId?: string;
    sectionIndex?: number;
}

export interface MarkSchemeBlockMeta {
    msBaseKey: string;
    printedQuestionNumber: string;
    packQuestionNumber?: string;
    sourcePaperId?: string;
}

/**
 * Normalize a topic-pack wrapper question number (e.g. "Q4", "Question 4", "04") -> "4".
 */
export function normalizePackQuestionNumber(raw?: string | null): string {
    if (!raw) return '';
    const m = String(raw).trim().match(/^(?:q|question|pack\s*q)?\s*0*(\d+)$/i);
    return m ? m[1] : '';
}

/**
 * Normalize a past-paper source identifier (e.g. "Chemistry · 2025 · May/June · Paper 1 · QP",
 * "2025 May/Jun Paper 1", "4CH1 | 2025 | May/June | Paper 1") into a canonical token
 * like "2025-mayjun-p1" so QP and MS headers match reliably.
 */
export function normalizeSourcePaperId(raw?: string | null): string {
    if (!raw) return '';
    let s = String(raw).toLowerCase().trim();
    if (!s) return '';

    // Normalize common exam series names
    s = s
        .replace(/may\s*[/\-&]\s*june|may\s*[/\-&]\s*jun|june|jun/g, 'mayjun')
        .replace(/october\s*[/\-&]\s*november|oct\s*[/\-&]\s*nov|november|nov/g, 'octnov')
        .replace(/january|jan/g, 'jan')
        .replace(/february\s*[/\-&]\s*march|feb\s*[/\-&]\s*mar|march|mar/g, 'febmar')
        .replace(/paper\s*(\d+[a-z]?)/g, 'p$1')
        .replace(/\b(qp|ms|question\s*paper|mark\s*scheme|grademax|pmt|savemyexams|physics\s*and\s*maths\s*tutor)\b/g, ' ');

    const yearMatch = s.match(/\b(20\d{2}|19\d{2})\b/);
    const seriesMatch = s.match(/\b(mayjun|octnov|jan|febmar)\b/);
    const paperMatch = s.match(/\b(p\d+[a-z]?)\b/);
    const codeMatch = s.match(/\b([1-9][a-z]{1,3}\d[a-z0-9/]*|\d{4}\/\d{2})\b/i);

    const parts = [
        yearMatch?.[1],
        seriesMatch?.[1],
        paperMatch?.[1],
        codeMatch?.[1]?.replace(/\//g, '-')
    ].filter(Boolean);

    if (parts.length >= 2) {
        return parts.join('-');
    }

    // Fallback: compact alphanumeric slug
    return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

const isOpeningSubPart = (part?: string): boolean => {
    const clean = String(part || '').trim().toLowerCase().replace(/[().\s]/g, '');
    return clean === 'a' || clean === 'ai' || clean === 'i' || clean === '1';
};

export interface BlankQpReconcileMeta {
    pageIndex: number;
    sourceDocumentKey?: string;
    isBornDigital?: boolean;
    hasHandwriting?: boolean;
    hasPrintedQuestions?: boolean;
}

/**
 * Reconciles 1-2 noisy false-positive `questionAnswer` pages on a multi-page blank Reference QP PDF
 * when a separate handwritten answer PDF covers the questions on those noisy pages.
 */
export function reconcileBlankReferenceQpPageMaps(
    pageMaps: PageMap[],
    pageMeta?: BlankQpReconcileMeta[]
): { reconciledCount: number; downgradedPageIndices: number[]; confirmedBlankReferenceDocKeys: string[] } {
    if (!Array.isArray(pageMaps) || pageMaps.length < 4) {
        return { reconciledCount: 0, downgradedPageIndices: [], confirmedBlankReferenceDocKeys: [] };
    }

    const metaByPage = new Map<number, BlankQpReconcileMeta>();
    for (const m of pageMeta || []) {
        if (m && typeof m.pageIndex === 'number') {
            metaByPage.set(m.pageIndex, m);
        }
    }

    interface DocGroupStat {
        docKey: string;
        pages: PageMap[];
        qaPages: PageMap[];
        qoCount: number;
        printedCount: number;
        hwCount: number;
        isBornDigital: boolean;
        qaBaseQs: Set<string>;
    }

    const groups = new Map<string, DocGroupStat>();
    for (const pm of pageMaps) {
        if (!pm) continue;
        const meta = metaByPage.get(pm.pageIndex);
        const docKey = pm.sourceDocumentKey || meta?.sourceDocumentKey;
        if (!docKey) continue;
        let stat = groups.get(docKey);
        if (!stat) {
            stat = {
                docKey,
                pages: [],
                qaPages: [],
                qoCount: 0,
                printedCount: 0,
                hwCount: 0,
                isBornDigital: false,
                qaBaseQs: new Set<string>(),
            };
            groups.set(docKey, stat);
        }
        stat.pages.push(pm);
        if (pm.category === 'questionAnswer') {
            stat.qaPages.push(pm);
            for (const q of pm.questions || []) {
                const base = getBaseQuestionNumber(q.questionNumber);
                if (base) stat.qaBaseQs.add(base);
            }
        }
        if (pm.category === 'questionOnly' || pm.pageRole === 'blank_qp') stat.qoCount++;
        if (meta?.hasPrintedQuestions === true || pm.category === 'questionOnly') stat.printedCount++;
        if (meta?.hasHandwriting === true) stat.hwCount++;
        if (meta?.isBornDigital === true) stat.isBornDigital = true;
    }

    if (groups.size < 2) {
        return { reconciledCount: 0, downgradedPageIndices: [], confirmedBlankReferenceDocKeys: [] };
    }

    const allGroups = Array.from(groups.values());
    const downgradedPageIndices: number[] = [];

    for (const docA of allGroups) {
        const total = docA.pages.length;
        if (total < 4) continue;
        if (docA.qoCount < 3 && docA.printedCount < 3) continue;
        if (docA.qaPages.length < 1 || docA.qaPages.length > 2) continue;
        if (docA.qaPages.length / total > 0.10) continue;
        if (!docA.isBornDigital && docA.hwCount / total > 0.10) continue;

        const otherQaBaseQs = new Set<string>();
        let hasSubstantialOtherAnswerDoc = false;
        for (const docB of allGroups) {
            if (docB === docA) continue;
            if (docB.qaPages.length >= 2) {
                hasSubstantialOtherAnswerDoc = true;
                docB.qaBaseQs.forEach(q => otherQaBaseQs.add(q));
            }
        }
        if (!hasSubstantialOtherAnswerDoc || otherQaBaseQs.size === 0) continue;

        for (const noisyPage of docA.qaPages) {
            const pageBases = Array.from(
                new Set((noisyPage.questions || []).map(q => getBaseQuestionNumber(q.questionNumber)).filter(Boolean))
            );
            if (pageBases.length === 0) continue;
            const covered = pageBases.filter(b => otherQaBaseQs.has(b)).length;
            if (covered >= 1 && covered / pageBases.length >= 0.5) {
                noisyPage.category = 'questionOnly';
                noisyPage.pageRole = 'blank_qp';
                downgradedPageIndices.push(noisyPage.pageIndex);
                console.log(
                    `🧹 [BLANK-QP-RECONCILE] Downgraded noisy Page ${noisyPage.pageIndex} in "${docA.docKey}" (${docA.qaPages.length}/${total} qa) to questionOnly/blank_qp (${covered}/${pageBases.length} Qs answered in separate script).`
                );
            }
        }
    }

    const confirmedBlankReferenceDocKeys: string[] = [];
    for (const doc of allGroups) {
        if (!doc.isBornDigital || doc.pages.length < 2 || doc.qoCount === 0) continue;
        const remainingQaCount = doc.pages.filter(pm => pm.category === 'questionAnswer').length;
        if (remainingQaCount > 0) continue;
        const hasOtherQaDoc = allGroups.some(
            other => other !== doc && other.pages.some(pm => pm.category === 'questionAnswer')
        );
        if (hasOtherQaDoc) {
            confirmedBlankReferenceDocKeys.push(doc.docKey);
        }
    }

    return {
        reconciledCount: downgradedPageIndices.length,
        downgradedPageIndices,
        confirmedBlankReferenceDocKeys,
    };
}

/**
 * Phase 1 + Phase 2 (QP Side):
 * Deterministically assigns unique scoped question keys (e.g. "S2-4", "P4-2") to PageMap[]
 * when duplicate question numbers appear across sections, on the same page, or in a topic pack.
 *
 * - Normal single-section papers with unique question numbers: 100% no-op.
 * - Separate Question Paper (`questionOnly`) + Answer Sheet (`questionAnswer`) pairs:
 *   preserved under the SAME key so Stem Donation / SeparateAnswerMatcher keeps working.
 * - Multi-page continuations (adjacent pages or matching `sourcePaperId`):
 *   preserved under the SAME key.
 */
export function scopeDuplicateMapperPages(
    inputPageMaps: PageMap[]
): { pageMaps: PageMap[]; didScope: boolean; scopedCount: number } {
    if (!Array.isArray(inputPageMaps) || inputPageMaps.length === 0) {
        return { pageMaps: inputPageMaps, didScope: false, scopedCount: 0 };
    }

    // Deep-clone only the question lists so we never mutate caller cache unexpectedly
    const pageMaps: PageMap[] = inputPageMaps
        .map(pm => ({
            ...pm,
            questions: Array.isArray(pm.questions) ? pm.questions.map(q => ({ ...q })) : [],
            flatQuestions: Array.isArray(pm.flatQuestions) ? [...pm.flatQuestions] : []
        }))
        .sort((a, b) => a.pageIndex - b.pageIndex);

    // Step 1: Propagate `packQuestionNumber` across pages that share the same normalized `sourcePaperId`
    // (e.g. GradeMax continuation page for 2025-OctNov-P1 part (c) inherits pack Q2 from page with a-b,
    // even when uploaded out of order).
    const packNumBySourceAndBase = new Map<string, string>();
    for (const pm of pageMaps) {
        const pageSource = normalizeSourcePaperId((pm as any).sourcePaperId);
        for (const q of pm.questions) {
            const qSource = normalizeSourcePaperId((q as any).sourcePaperId) || pageSource;
            const packNum = normalizePackQuestionNumber((q as any).packQuestionNumber || (pm as any).packQuestionNumber);
            const rawBase = getBaseQuestionNumber(q.questionNumber);
            if (qSource && rawBase && packNum) {
                packNumBySourceAndBase.set(`${qSource}::${rawBase}`, packNum);
            }
        }
    }

    // Check if there are any topic-pack metadata signals OR duplicate base question numbers
    let hasPackMetadataConflict = false;
    const sourcesPerBase = new Map<string, Set<string>>();
    const packsPerBase = new Map<string, Set<string>>();
    for (const pm of pageMaps) {
        const pageSource = normalizeSourcePaperId((pm as any).sourcePaperId);
        for (const q of pm.questions) {
            const rawBase = getBaseQuestionNumber(q.questionNumber);
            if (!rawBase) continue;
            const qSource = normalizeSourcePaperId((q as any).sourcePaperId) || pageSource;
            const inheritedPack = qSource ? packNumBySourceAndBase.get(`${qSource}::${rawBase}`) : undefined;
            const packNum = normalizePackQuestionNumber((q as any).packQuestionNumber || (pm as any).packQuestionNumber) || inheritedPack || '';

            if (packNum) (q as any).packQuestionNumber = packNum;
            if (qSource) (q as any).sourcePaperId = qSource;

            if (qSource) {
                if (!sourcesPerBase.has(rawBase)) sourcesPerBase.set(rawBase, new Set());
                sourcesPerBase.get(rawBase)!.add(qSource);
            }
            if (packNum) {
                if (!packsPerBase.has(rawBase)) packsPerBase.set(rawBase, new Set());
                packsPerBase.get(rawBase)!.add(packNum);
            }
        }
    }

    for (const [, set] of sourcesPerBase) {
        if (set.size >= 2) hasPackMetadataConflict = true;
    }
    for (const [, set] of packsPerBase) {
        if (set.size >= 2) hasPackMetadataConflict = true;
    }

    // Track per-category active question state for sequential/reset detection
    let currentSection = 1;
    let scopedCount = 0;
    let didScope = false;

    // Last seen info per (categoryGroup, rawBase) in the current section
    // Note: 'questionOnly' and 'questionAnswer' are tracked separately so a Question Paper
    // followed by Separate Handwritten Answer Sheets does NOT trigger a section bump.
    const seenInCurrentSectionByCat = new Map<string, Map<string, { pageIndex: number; subParts: string[]; orderPos: number }>>();
    let globalOrderPos = 0;
    const seenOrderLog: Array<{ orderPos: number; rawBase: string }> = [];
    let lastActiveRawBaseByCat = new Map<string, string>();
    const prevPageInfoByCat = new Map<string, { pageIndex: number; bases: Set<string>; isChoiceBoxPage: boolean }>();
    // For sourcePaperId-based scoping without packQuestionNumber: map `${sourcePaperId}::${rawBase}` -> assigned scoped key
    const keyBySourceAndBase = new Map<string, string>();
    const sourceOccurrenceCounterByBase = new Map<string, number>();

    const rebuildFlatQuestions = (pm: PageMap) => {
        const flat: string[] = [];
        for (const q of pm.questions) {
            const baseQ = String(q.questionNumber || '').trim();
            if (!baseQ) continue;
            if (Array.isArray(q.subQuestions) && q.subQuestions.length > 0) {
                for (const sq of q.subQuestions) {
                    const cleanSq = String(sq || '').trim();
                    flat.push(cleanSq ? combineQuestionAndPart(baseQ, cleanSq) : baseQ);
                }
            } else {
                flat.push(baseQ);
            }
        }
        pm.flatQuestions = flat;
    };

    for (const pm of pageMaps) {
        if (!Array.isArray(pm.questions) || pm.questions.length === 0) continue;
        const catGroup =
            pm.category === 'questionOnly' || pm.pageRole === 'blank_qp'
                ? 'questionOnly'
                : pm.pageRole === 'student_script'
                    ? 'studentScript'
                    : 'questionAnswer';
        if (!seenInCurrentSectionByCat.has(catGroup)) {
            seenInCurrentSectionByCat.set(catGroup, new Map());
        }
        const isCurrentChoiceBox = Boolean((pm as any).isChoiceBoxPage);
        const currentPageBases = new Set(
            pm.questions.map(mq => getBaseQuestionNumber(mq.questionNumber)).filter(Boolean)
        );
        const prevPageInfo = prevPageInfoByCat.get(catGroup);

        // Track raw bases & their normalized sub-parts already seen ON THIS PAGE so same-page duplicate
        // entries (e.g. Ex 1A Q1 + Ex 1B Q1) trigger a new section scope, while distinct non-opening
        // sub-parts of the SAME question listed as separate rows (e.g. AQA 01.1, 01.2, 01.3 or 1a, 1b)
        // stay in the same section.
        const rawBaseSubPartsOnThisPage = new Map<string, Set<string>>();

        for (const q of pm.questions) {
            const existingPrefix = extractQuestionScopePrefix(q.questionNumber);
            const rawBase = getBaseQuestionNumber(q.questionNumber);
            if (!rawBase) continue;

            // Preserve original printed number for downstream reference / MS matching
            if (!(q as any).printedQuestionNumber) {
                (q as any).printedQuestionNumber = stripQuestionScopePrefix(q.questionNumber) || rawBase;
            }

            // Already explicitly scoped (e.g. from an earlier pass)
            if (existingPrefix) continue;

            const packNum = normalizePackQuestionNumber((q as any).packQuestionNumber);
            const qSource = normalizeSourcePaperId((q as any).sourcePaperId);
            const inlineSubPart = stripQuestionScopePrefix(q.questionNumber)
                .replace(/^0*\d+/, '')
                .replace(/^[.\s()]+|[.\s()]+$/g, '')
                .trim();
            const subParts = Array.isArray(q.subQuestions) && q.subQuestions.length > 0
                ? q.subQuestions.map(s => String(s || '').trim()).filter(Boolean)
                : (inlineSubPart ? [inlineSubPart] : []);
            const normalizedSubParts = subParts.map(s => s.toLowerCase().replace(/[().\s]/g, '')).filter(Boolean);
            const recordRawBaseOnPage = () => {
                if (!rawBaseSubPartsOnThisPage.has(rawBase)) {
                    rawBaseSubPartsOnThisPage.set(rawBase, new Set());
                }
                const set = rawBaseSubPartsOnThisPage.get(rawBase)!;
                normalizedSubParts.forEach(sp => set.add(sp));
            };

            // Priority 1: Topic pack with explicit wrapper packQuestionNumber (e.g. GradeMax "Q4 · ... · Question 2")
            if (packNum && (hasPackMetadataConflict || packNum !== rawBase)) {
                const scopedKey = `P${packNum}-${rawBase}`;
                q.questionNumber = scopedKey;
                didScope = true;
                scopedCount++;
                seenOrderLog.push({ orderPos: globalOrderPos, rawBase });
                globalOrderPos++;
                lastActiveRawBaseByCat.set(catGroup, rawBase);
                recordRawBaseOnPage();
                continue;
            }

            // Priority 2: Topic pack with sourcePaperId (no wrapper pack Q#) where multiple papers share rawBase
            if (qSource && (sourcesPerBase.get(rawBase)?.size || 0) >= 2) {
                const composite = `${qSource}::${rawBase}`;
                let assigned = keyBySourceAndBase.get(composite);
                if (!assigned) {
                    const nextOcc = (sourceOccurrenceCounterByBase.get(rawBase) || 0) + 1;
                    sourceOccurrenceCounterByBase.set(rawBase, nextOcc);
                    assigned = nextOcc === 1 ? rawBase : `S${nextOcc}-${rawBase}`;
                    keyBySourceAndBase.set(composite, assigned);
                }
                if (assigned !== rawBase) {
                    q.questionNumber = assigned;
                    didScope = true;
                    scopedCount++;
                }
                seenOrderLog.push({ orderPos: globalOrderPos, rawBase });
                globalOrderPos++;
                lastActiveRawBaseByCat.set(catGroup, rawBase);
                recordRawBaseOnPage();
                continue;
            }

            // Priority 3: Sequential / Section-Reset / Same-Page Duplicate Detection
            const sectionSeen = seenInCurrentSectionByCat.get(catGroup)!;
            const prevSeen = sectionSeen.get(rawBase);
            const lastActiveBase = lastActiveRawBaseByCat.get(catGroup);

            let shouldStartNewSection = false;
            let isInsertedContinuationSheet = false;
            if (rawBaseSubPartsOnThisPage.has(rawBase)) {
                const prevPartsOnPage = rawBaseSubPartsOnThisPage.get(rawBase)!;
                const isSamePageDistinctSubPartContinuation =
                    prevPartsOnPage.size > 0 &&
                    normalizedSubParts.length > 0 &&
                    !normalizedSubParts.some(isOpeningSubPart) &&
                    !normalizedSubParts.some(sp => prevPartsOnPage.has(sp));
                if (!isSamePageDistinctSubPartContinuation) {
                    // Same-page duplicate entry in mapper output (e.g. Ex 1A Q1 + Ex 1B Q1)
                    shouldStartNewSection = true;
                }
            } else if (prevSeen) {
                // In a compiled topic pack (already bumped into S2+), two consecutive standalone
                // questions with the same printed number and NO sub-parts (e.g. Page 19: Q1 Frequency
                // Polygon -> Page 20: Q1 HCF, Q9ab, Q1 Calculator) are distinct questions from
                // different past papers, NOT a multi-page continuation.
                const isStandaloneDuplicateInCompiledPack =
                    currentSection > 1 &&
                    pm.pageIndex > prevSeen.pageIndex &&
                    prevSeen.subParts.length === 0 &&
                    subParts.length === 0 &&
                    (pm.questions.length > 1 || currentSection >= 3 || rawBase === '1');

                const isImmediateContinuation =
                    !isStandaloneDuplicateInCompiledPack &&
                    lastActiveBase === rawBase &&
                    pm.pageIndex <= prevSeen.pageIndex + 1;

                // Dedicated single-question continuation/graph sheet immediately following the page
                // where that question appeared (e.g. Page 5 has Q5 + Q6a-c, Page 6 is Q5's graph paper).
                // Do not falsely bump currentSection (which would rename Q5 -> S2-5 and every later Q).
                const isAdjacentContinuationSheet =
                    !isStandaloneDuplicateInCompiledPack &&
                    pm.questions.length === 1 &&
                    pm.pageIndex === prevSeen.pageIndex + 1 &&
                    subParts.length === 0 &&
                    rawBase !== '1' &&
                    (globalOrderPos - prevSeen.orderPos) <= 2;

                // Non-opening, non-overlapping sub-part continuation (e.g. Q6d on Page 7 continuing Q6a-c from Page 5
                // after an inserted graph sheet for Q5 on Page 6, or Q3bi following bare stimulus page Q3)
                // is a continuation, never a new section.
                const isNonOpeningSubPartContinuation =
                    subParts.length > 0 &&
                    !subParts.some(isOpeningSubPart) &&
                    !subParts.some(sp => prevSeen.subParts.includes(sp));

                const isSameExactMultiCandidateSet =
                    Boolean(prevPageInfo) &&
                    pm.pageIndex === prevPageInfo!.pageIndex + 1 &&
                    currentPageBases.size >= 2 &&
                    !currentPageBases.has('1') &&
                    currentPageBases.size === prevPageInfo!.bases.size &&
                    Array.from(currentPageBases).every(b => prevPageInfo!.bases.has(b));

                const isChoiceBoxOrSameCandidateContinuation =
                    !isStandaloneDuplicateInCompiledPack &&
                    prevSeen.subParts.length === 0 &&
                    subParts.length === 0 &&
                    (
                        ((isCurrentChoiceBox || Boolean(prevPageInfo?.isChoiceBoxPage)) && pm.pageIndex <= prevSeen.pageIndex + 2) ||
                        (currentSection === 1 && isSameExactMultiCandidateSet)
                    );

                if (isAdjacentContinuationSheet) {
                    isInsertedContinuationSheet = true;
                }

                if (!isImmediateContinuation && !isAdjacentContinuationSheet && !isNonOpeningSubPartContinuation && !isChoiceBoxOrSameCandidateContinuation) {
                    // Only a DIFFERENT base question number appearing between prevSeen and now counts as intervening
                    // (not another page of the same question in a different categoryGroup).
                    const interveningQuestions = seenOrderLog.some(
                        entry => entry.orderPos > prevSeen.orderPos && entry.rawBase !== rawBase
                    );
                    // Or sub-parts explicitly reset back to opening part (a)/(i)/(1) on a later page
                    const prevHadOpening = prevSeen.subParts.some(isOpeningSubPart);
                    const currHasOpening = subParts.some(isOpeningSubPart);
                    const isSubPartReset = pm.pageIndex > prevSeen.pageIndex && prevHadOpening && currHasOpening;

                    if (interveningQuestions || isSubPartReset || isStandaloneDuplicateInCompiledPack) {
                        shouldStartNewSection = true;
                    }
                }
            }

            if (shouldStartNewSection) {
                currentSection++;
                // Reset seen map for the new section in this category
                seenInCurrentSectionByCat.set(catGroup, new Map());
            }

            const activeSectionMap = seenInCurrentSectionByCat.get(catGroup)!;
            activeSectionMap.set(rawBase, {
                pageIndex: pm.pageIndex,
                subParts: [...(activeSectionMap.get(rawBase)?.subParts || []), ...subParts],
                orderPos: globalOrderPos
            });
            seenOrderLog.push({ orderPos: globalOrderPos, rawBase });
            globalOrderPos++;
            if (!isInsertedContinuationSheet) {
                lastActiveRawBaseByCat.set(catGroup, rawBase);
            }
            recordRawBaseOnPage();

            if (currentSection > 1) {
                q.questionNumber = `S${currentSection}-${rawBase}`;
                didScope = true;
                scopedCount++;
            }
        }

        if (didScope) {
            rebuildFlatQuestions(pm);
        }
        if (currentPageBases.size > 0) {
            prevPageInfoByCat.set(catGroup, {
                pageIndex: pm.pageIndex,
                bases: currentPageBases,
                isChoiceBoxPage: isCurrentChoiceBox
            });
        }
    }

    return { pageMaps, didScope, scopedCount };
}

/**
 * Deterministically binds Pass 2 (`ClassificationService`) extracted questions on a page
 * to the scoped keys assigned on `pageMap` (e.g. rewriting printed "4" / "4a" -> "S2-4" / "S2-4a",
 * or "2" / "2a" -> "P4-2" / "P4-2a"). Also handles same-page duplicates in order.
 */
export function bindScopedQuestionNumbersOnPage(
    processedQuestions: any[],
    pageMap?: PageMap
): void {
    if (!Array.isArray(processedQuestions) || processedQuestions.length === 0) return;
    if (!pageMap || !Array.isArray(pageMap.questions) || pageMap.questions.length === 0) return;

    // Build ordered list of scoped keys per printed base number on this page
    const scopedQueueByPrintedBase = new Map<string, Array<{
        scopedBase: string;
        prefix: string;
        packQuestionNumber?: string;
        sourcePaperId?: string;
        printedQuestionNumber: string;
    }>>();

    let hasAnyScopedEntry = false;
    for (const mq of pageMap.questions) {
        const scopedBase = getScopedBaseQuestionNumber(mq.questionNumber);
        const prefix = extractQuestionScopePrefix(scopedBase);
        const printedBase = getBaseQuestionNumber(mq.questionNumber);
        if (!printedBase) continue;
        if (prefix) hasAnyScopedEntry = true;

        if (!scopedQueueByPrintedBase.has(printedBase)) {
            scopedQueueByPrintedBase.set(printedBase, []);
        }
        scopedQueueByPrintedBase.get(printedBase)!.push({
            scopedBase: scopedBase || printedBase,
            prefix,
            packQuestionNumber: (mq as any).packQuestionNumber,
            sourcePaperId: (mq as any).sourcePaperId,
            printedQuestionNumber: (mq as any).printedQuestionNumber || printedBase
        });
    }

    if (!hasAnyScopedEntry) return;

    const cursorByPrintedBase = new Map<string, number>();

    const applyPrefixToNode = (node: any, prefix: string, printedBase: string) => {
        if (!node || typeof node !== 'object') return;
        if (node.questionNumber && typeof node.questionNumber === 'string') {
            const existingPrefix = extractQuestionScopePrefix(node.questionNumber);
            if (!existingPrefix && prefix) {
                const raw = stripQuestionScopePrefix(node.questionNumber).replace(/^q/i, '').trim();
                const nodeBase = getBaseQuestionNumber(raw);
                if (!nodeBase || nodeBase === printedBase) {
                    node.questionNumber = `${prefix}${raw.replace(/^0+(?=\d)/, '')}`;
                }
            }
        }
        if (Array.isArray(node.subQuestions)) {
            for (const sq of node.subQuestions) {
                if (sq && typeof sq === 'object' && sq.questionNumber && typeof sq.questionNumber === 'string') {
                    applyPrefixToNode(sq, prefix, printedBase);
                }
            }
        }
    };

    for (const q of processedQuestions) {
        if (!q || typeof q !== 'object') continue;
        const currentRaw = String(q.questionNumber || '').trim();
        const existingPrefix = extractQuestionScopePrefix(currentRaw);
        const printedBase = getBaseQuestionNumber(currentRaw);
        if (!printedBase) continue;

        const candidates = scopedQueueByPrintedBase.get(printedBase);
        if (!candidates || candidates.length === 0) continue;

        let chosen = candidates[0];
        if (existingPrefix) {
            const exact = candidates.find(c => c.prefix === existingPrefix);
            if (exact) chosen = exact;
        } else if (candidates.length > 1) {
            // Multiple occurrences of same printed number on the SAME page -> match in top-to-bottom order
            const idx = cursorByPrintedBase.get(printedBase) || 0;
            chosen = candidates[Math.min(idx, candidates.length - 1)];
            cursorByPrintedBase.set(printedBase, idx + 1);
        }

        if (chosen.prefix) {
            applyPrefixToNode(q, chosen.prefix, printedBase);
        }
        // Attach metadata for downstream Phase 2 QP<->MS resolution
        if (chosen.packQuestionNumber && !q.packQuestionNumber) {
            q.packQuestionNumber = chosen.packQuestionNumber;
        }
        if (chosen.sourcePaperId && !q.sourcePaperId) {
            q.sourcePaperId = chosen.sourcePaperId;
        }
        if (!q.printedQuestionNumber) {
            q.printedQuestionNumber = chosen.printedQuestionNumber;
        }
    }
}

// =============================================================================
// PHASE 2: 3-TIER QP <-> MARK SCHEME RESOLVER FOR DUPLICATE / TOPIC-PACK SCHEMES
// =============================================================================

interface StudentQuestionGroupSummary {
    studentBaseKey: string;
    printedBase: string;
    packQuestionNumber?: string;
    sourcePaperId?: string;
    subParts: Set<string>;
    subPartMarks: Map<string, number>;
    totalMarks: number;
    stemText: string;
    stemTokens: Set<string>;
}

interface MsBlockSummary {
    msBaseKey: string;
    printedBase: string;
    packQuestionNumber?: string;
    sourcePaperId?: string;
    subParts: Set<string>;
    subPartMarks: Map<string, number>;
    totalMarks: number;
    answerSummary: string;
    answerTokens: Set<string>;
    questionKeys: string[];
    scoreKeys: string[];
}

const STOPWORDS = new Set([
    'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
    'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will', 'one',
    'two', 'three', 'four', 'five', 'state', 'explain', 'describe', 'give',
    'name', 'calculate', 'show', 'what', 'which', 'how', 'why', 'when', 'where',
    'allow', 'ignore', 'reject', 'accept', 'mark', 'marks', 'total', 'question',
    'answer', 'correct', 'incorrect', 'only', 'any', 'each', 'some', 'used'
]);

function tokenizeForMatching(text: string): Set<string> {
    const tokens = new Set<string>();
    const matches = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    for (const m of matches) {
        if (m.length >= 2 && !STOPWORDS.has(m)) {
            tokens.add(m);
        }
    }
    return tokens;
}

function extractRelativeSubPart(fullKey: string, baseKey: string): string {
    const cleanFull = String(fullKey || '').trim().replace(/^0+(?=\d)/, '');
    const cleanBase = String(baseKey || '').trim();
    if (!cleanFull || cleanFull === cleanBase) return '';
    let rel = cleanFull.toLowerCase().startsWith(cleanBase.toLowerCase())
        ? cleanFull.slice(cleanBase.length)
        : stripQuestionScopePrefix(cleanFull).replace(/^\d+/, '');
    rel = rel.toLowerCase().replace(/[().\s]/g, '');
    return rel;
}

function computeStructuralAndLexicalScore(
    student: StudentQuestionGroupSummary,
    ms: MsBlockSummary
): number {
    // 1. Sub-part Jaccard similarity (0..1, weight 0.50)
    let subPartScore = 0;
    if (student.subParts.size > 0 && ms.subParts.size > 0) {
        let inter = 0;
        for (const sp of student.subParts) {
            if (ms.subParts.has(sp)) inter++;
        }
        // Use overlap relative to student subParts (handles partial page uploads where student missed part (d))
        const recall = inter / student.subParts.size;
        const jaccard = inter / (student.subParts.size + ms.subParts.size - inter);
        subPartScore = 0.65 * recall + 0.35 * jaccard;
    } else if (student.subParts.size === 0 && ms.subParts.size === 0) {
        subPartScore = 0.5;
    }

    // 2. Per-part mark weight agreement (0..1, weight 0.25)
    let markScore = 0;
    if (student.subPartMarks.size > 0 && ms.subPartMarks.size > 0) {
        let compared = 0;
        let matched = 0;
        for (const [sp, stM] of student.subPartMarks) {
            const msM = ms.subPartMarks.get(sp);
            if (msM !== undefined && stM > 0) {
                compared++;
                if (msM === stM) matched++;
            }
        }
        if (compared > 0) markScore = matched / compared;
    } else if (student.totalMarks > 0 && ms.totalMarks > 0) {
        markScore = student.totalMarks === ms.totalMarks ? 1.0 : Math.max(0, 1 - Math.abs(student.totalMarks - ms.totalMarks) / Math.max(student.totalMarks, ms.totalMarks));
    }

    // 3. Lexical keyword overlap between student stem/answers and MS answers (0..1, weight 0.25)
    let lexicalScore = 0;
    if (student.stemTokens.size > 0 && ms.answerTokens.size > 0) {
        let shared = 0;
        for (const t of student.stemTokens) {
            if (ms.answerTokens.has(t)) shared++;
        }
        lexicalScore = Math.min(1, shared / Math.max(3, Math.min(student.stemTokens.size, ms.answerTokens.size) * 0.4));
    }

    return 0.50 * subPartScore + 0.25 * markScore + 0.25 * lexicalScore;
}

/**
 * 3-Tier QP <-> MS Resolver:
 * Aligns student scoped question groups (e.g. P4-2, S2-4) to the corresponding
 * Mark Scheme question blocks and returns a re-keyed copy of `inputMarkingScheme`
 * so `MarkingSchemeOrchestrationService` and `MarkingExecutor` match 1-to-1.
 *
 * - Normal single-section papers (no scoped keys in either QP or MS): instant no-op.
 * - Tier 1: Exact key / packQuestionNumber / sourcePaperId match (0 LLM cost).
 * - Tier 2: Sub-part + marks + keyword fingerprint match (0 LLM cost).
 * - Tier 3: Lightweight Flash text-only tie-breaker ONLY for remaining ambiguous collisions.
 */
export async function resolveDuplicateMarkSchemeMapping(
    individualQuestions: any[],
    inputMarkingScheme: any,
    options: {
        tracker?: UsageTracker;
        model?: string;
        disableLlmTieBreaker?: boolean;
    } = {}
): Promise<{
    resolvedMarkingScheme: any;
    mapping: Record<string, string>;
    didResolve: boolean;
}> {
    if (
        !inputMarkingScheme ||
        typeof inputMarkingScheme !== 'object' ||
        !inputMarkingScheme.questions ||
        !Array.isArray(individualQuestions) ||
        individualQuestions.length === 0
    ) {
        return { resolvedMarkingScheme: inputMarkingScheme, mapping: {}, didResolve: false };
    }

    const msQuestions: Record<string, any> = inputMarkingScheme.questions || {};
    const msSubScores: Record<string, number> = inputMarkingScheme.subQuestionMaxScores || {};
    const msBlockMetaMap: Record<string, Partial<MarkSchemeBlockMeta>> = inputMarkingScheme.questionBlockMeta || {};

    // Check if either student questions or MS keys contain scoped prefixes or multi-block metadata
    const studentHasScoped = individualQuestions.some(q => Boolean(extractQuestionScopePrefix(q?.questionNumber)));
    const msHasScoped = Object.keys(msQuestions).some(k => Boolean(extractQuestionScopePrefix(k))) ||
        Object.keys(msBlockMetaMap).length > 0;

    if (!studentHasScoped && !msHasScoped) {
        return { resolvedMarkingScheme: inputMarkingScheme, mapping: {}, didResolve: false };
    }

    // 1. Build student question group summaries
    const studentGroups = new Map<string, StudentQuestionGroupSummary>();
    for (const q of individualQuestions) {
        const rawQNum = String(q?.questionNumber || '').trim();
        const studentBaseKey = getScopedBaseQuestionNumber(rawQNum);
        const printedBase = getBaseQuestionNumber(rawQNum);
        if (!studentBaseKey || !printedBase) continue;

        let group = studentGroups.get(studentBaseKey);
        if (!group) {
            group = {
                studentBaseKey,
                printedBase,
                packQuestionNumber: normalizePackQuestionNumber(q.packQuestionNumber) || undefined,
                sourcePaperId: normalizeSourcePaperId(q.sourcePaperId) || undefined,
                subParts: new Set(),
                subPartMarks: new Map(),
                totalMarks: 0,
                stemText: '',
                stemTokens: new Set()
            };
            studentGroups.set(studentBaseKey, group);
        }

        if (!group.packQuestionNumber && q.packQuestionNumber) {
            group.packQuestionNumber = normalizePackQuestionNumber(q.packQuestionNumber) || undefined;
        }
        if (!group.sourcePaperId && q.sourcePaperId) {
            group.sourcePaperId = normalizeSourcePaperId(q.sourcePaperId) || undefined;
        }

        const relPart = extractRelativeSubPart(rawQNum, studentBaseKey);
        if (relPart) {
            group.subParts.add(relPart);
            if (Number(q.marks) > 0) {
                group.subPartMarks.set(relPart, Number(q.marks));
            }
        }
        if (Array.isArray(q.subQuestions)) {
            for (const sq of q.subQuestions) {
                const sqPart = String(sq?.part || sq?.questionNumber || '').trim().toLowerCase().replace(/[().\s]/g, '');
                const cleanedSqPart = sqPart.startsWith(printedBase) ? sqPart.slice(printedBase.length) : sqPart;
                if (cleanedSqPart) {
                    group.subParts.add(cleanedSqPart);
                    if (Number(sq?.marks) > 0) {
                        group.subPartMarks.set(cleanedSqPart, Number(sq.marks));
                    }
                }
                if (sq?.text) group.stemText += ` ${sq.text}`;
                if (sq?.studentWork) group.stemText += ` ${sq.studentWork}`;
            }
        }
        if (q.text) group.stemText += ` ${q.text}`;
        if (q.studentWork) group.stemText += ` ${q.studentWork}`;
        if (Number(q.marks) > 0) group.totalMarks += Number(q.marks);
    }

    for (const group of studentGroups.values()) {
        group.stemTokens = tokenizeForMatching(group.stemText);
    }

    // 2. Build MS block summaries
    const msBlocks = new Map<string, MsBlockSummary>();
    const ensureMsBlock = (msBaseKey: string): MsBlockSummary => {
        let block = msBlocks.get(msBaseKey);
        if (!block) {
            const meta = msBlockMetaMap[msBaseKey] || {};
            const prefix = extractQuestionScopePrefix(msBaseKey);
            const inferredPack = prefix.startsWith('P') ? prefix.replace(/^P|-$/gi, '') : '';
            block = {
                msBaseKey,
                printedBase: meta.printedQuestionNumber ? getBaseQuestionNumber(meta.printedQuestionNumber) : getBaseQuestionNumber(msBaseKey),
                packQuestionNumber: normalizePackQuestionNumber(meta.packQuestionNumber || inferredPack) || undefined,
                sourcePaperId: normalizeSourcePaperId(meta.sourcePaperId) || undefined,
                subParts: new Set(),
                subPartMarks: new Map(),
                totalMarks: 0,
                answerSummary: '',
                answerTokens: new Set(),
                questionKeys: [],
                scoreKeys: []
            };
            msBlocks.set(msBaseKey, block);
        }
        return block;
    };

    for (const [k, v] of Object.entries(msQuestions)) {
        const msBaseKey = getScopedBaseQuestionNumber(k);
        if (!msBaseKey) continue;
        const block = ensureMsBlock(msBaseKey);
        block.questionKeys.push(k);

        if (v && typeof v === 'object') {
            if (!block.packQuestionNumber && v.packQuestionNumber) {
                block.packQuestionNumber = normalizePackQuestionNumber(v.packQuestionNumber) || undefined;
            }
            if (!block.sourcePaperId && v.sourcePaperId) {
                block.sourcePaperId = normalizeSourcePaperId(v.sourcePaperId) || undefined;
            }
            const rel = extractRelativeSubPart(k, msBaseKey);
            if (rel) block.subParts.add(rel);
            const textBits: string[] = [];
            if (typeof v.answer === 'string') textBits.push(v.answer);
            if (Array.isArray(v.marks)) {
                for (const m of v.marks) {
                    if (m?.answer) textBits.push(String(m.answer));
                    if (m?.comments) textBits.push(String(m.comments));
                }
            }
            block.answerSummary += ` ${textBits.join(' ')}`;
        }
    }

    for (const [k, score] of Object.entries(msSubScores)) {
        const msBaseKey = getScopedBaseQuestionNumber(k);
        if (!msBaseKey) continue;
        const block = ensureMsBlock(msBaseKey);
        block.scoreKeys.push(k);
        const rel = extractRelativeSubPart(k, msBaseKey);
        const numScore = Number(score) || 0;
        if (rel) {
            block.subParts.add(rel);
            block.subPartMarks.set(rel, numScore);
            block.totalMarks += numScore;
        } else if (block.totalMarks === 0) {
            block.totalMarks = numScore;
        }
    }

    for (const block of msBlocks.values()) {
        block.answerTokens = tokenizeForMatching(block.answerSummary);
    }

    // 3. Resolve Student Base Key -> MS Base Key
    const resolvedMap = new Map<string, string>(); // studentBaseKey -> msBaseKey
    const usedMsKeys = new Set<string>();
    const unresolvedStudents: StudentQuestionGroupSummary[] = [];

    // --- TIER 1: Exact Pack/Source Metadata Match (0 LLM cost) ---
    for (const student of studentGroups.values()) {
        const samePrintedAll = Array.from(msBlocks.values()).filter(
            b => !usedMsKeys.has(b.msBaseKey) && b.printedBase === student.printedBase
        );

        // 1a. Exact pack-scoped key match (e.g. P4-2 === P4-2, where prefix is an explicit wrapper pack Q#)
        // Note: Do NOT blindly match unscoped "2" or sequential "S2-2" when multiple MS blocks share
        // the same printedBase without pack/source metadata — let Tier 2 structural/lexical fingerprint match them!
        const isExplicitPackKey = extractQuestionScopePrefix(student.studentBaseKey).startsWith('P');
        if (isExplicitPackKey && msBlocks.has(student.studentBaseKey) && !usedMsKeys.has(student.studentBaseKey)) {
            resolvedMap.set(student.studentBaseKey, student.studentBaseKey);
            usedMsKeys.add(student.studentBaseKey);
            continue;
        }
        // 1b. Exact packQuestionNumber + printedBase
        if (student.packQuestionNumber) {
            const match = samePrintedAll.find(b => b.packQuestionNumber === student.packQuestionNumber);
            if (match) {
                resolvedMap.set(student.studentBaseKey, match.msBaseKey);
                usedMsKeys.add(match.msBaseKey);
                continue;
            }
        }
        // 1c. Exact sourcePaperId + printedBase
        if (student.sourcePaperId) {
            const match = samePrintedAll.find(b => b.sourcePaperId === student.sourcePaperId);
            if (match) {
                resolvedMap.set(student.studentBaseKey, match.msBaseKey);
                usedMsKeys.add(match.msBaseKey);
                continue;
            }
        }
        // 1d. Only 1 MS block exists for this printedBase (normal single-paper question)
        if (samePrintedAll.length === 1) {
            resolvedMap.set(student.studentBaseKey, samePrintedAll[0].msBaseKey);
            usedMsKeys.add(samePrintedAll[0].msBaseKey);
            continue;
        }
        unresolvedStudents.push(student);
    }

    // --- TIER 2: Structural Fingerprint + Keyword Match (0 LLM cost) ---
    const stillAmbiguous: Array<{ student: StudentQuestionGroupSummary; candidates: MsBlockSummary[] }> = [];
    for (const student of unresolvedStudents) {
        const candidates = Array.from(msBlocks.values()).filter(
            b => !usedMsKeys.has(b.msBaseKey) && b.printedBase === student.printedBase
        );
        if (candidates.length === 0) continue;
        if (candidates.length === 1) {
            resolvedMap.set(student.studentBaseKey, candidates[0].msBaseKey);
            usedMsKeys.add(candidates[0].msBaseKey);
            continue;
        }

        const scored = candidates
            .map(c => ({ block: c, score: computeStructuralAndLexicalScore(student, c) }))
            .sort((a, b) => b.score - a.score);

        const best = scored[0];
        const second = scored[1];
        if (best.score >= 0.30 && best.score - second.score >= 0.12) {
            resolvedMap.set(student.studentBaseKey, best.block.msBaseKey);
            usedMsKeys.add(best.block.msBaseKey);
        } else {
            stillAmbiguous.push({ student, candidates });
        }
    }

    // --- TIER 3: Lightweight Flash Semantic Tie-Breaker (ONLY if ambiguous candidates remain) ---
    if (stillAmbiguous.length > 0 && !options.disableLlmTieBreaker) {
        try {
            const tieBreakerModel = resolveModelTier(options.model || 'gemini-2.5-flash');
            const payload = {
                studentQuestions: stillAmbiguous.map(({ student }) => ({
                    studentKey: student.studentBaseKey,
                    printedQuestionNumber: student.printedBase,
                    subParts: Array.from(student.subParts),
                    stemSnippet: student.stemText.trim().slice(0, 350)
                })),
                markSchemeCandidates: Array.from(msBlocks.values())
                    .filter(b => !usedMsKeys.has(b.msBaseKey))
                    .map(b => ({
                        msKey: b.msBaseKey,
                        printedQuestionNumber: b.printedBase,
                        subParts: Array.from(b.subParts),
                        totalMarks: b.totalMarks,
                        answerSnippet: b.answerSummary.trim().slice(0, 350)
                    }))
            };

            const systemPrompt = `You match student exam questions to the correct mark scheme block when multiple questions share the same printed number.
Return ONLY valid JSON: { "mapping": { "<studentKey>": "<msKey>" } }.
Each msKey may be used at most once. Only include confident matches.`;
            const userPrompt = `Match each student question to its corresponding mark scheme candidate:\n${JSON.stringify(payload, null, 2)}`;

            const aiRes = tieBreakerModel.startsWith('openai-')
                ? await ModelProvider.callOpenAIChat(systemPrompt, userPrompt, [], tieBreakerModel.replace('openai-', ''), true, options.tracker, 'classification')
                : await ModelProvider.callGeminiChat(systemPrompt, userPrompt, [], tieBreakerModel as any, true, options.tracker, 'classification');

            const parsed = JSON.parse(String(aiRes.content || '{}').replace(/```json\n?|\n?```/g, '').trim());
            const llmMapping = parsed?.mapping && typeof parsed.mapping === 'object' ? parsed.mapping : {};
            for (const { student, candidates } of stillAmbiguous) {
                const picked = String(llmMapping[student.studentBaseKey] || '').trim();
                if (picked && !usedMsKeys.has(picked) && candidates.some(c => c.msBaseKey === picked)) {
                    resolvedMap.set(student.studentBaseKey, picked);
                    usedMsKeys.add(picked);
                }
            }
        } catch (err) {
            console.warn('⚠️ [DUP-MS-RESOLVER] Tier-3 semantic tie-breaker failed, falling back to best structural score:', err);
        }

        // Deterministic fallback for any still-unresolved entry
        for (const { student, candidates } of stillAmbiguous) {
            if (resolvedMap.has(student.studentBaseKey)) continue;
            const remaining = candidates.filter(c => !usedMsKeys.has(c.msBaseKey));
            if (remaining.length > 0) {
                remaining.sort((a, b) => computeStructuralAndLexicalScore(student, b) - computeStructuralAndLexicalScore(student, a));
                resolvedMap.set(student.studentBaseKey, remaining[0].msBaseKey);
                usedMsKeys.add(remaining[0].msBaseKey);
            }
        }
    } else if (stillAmbiguous.length > 0) {
        for (const { student, candidates } of stillAmbiguous) {
            const remaining = candidates.filter(c => !usedMsKeys.has(c.msBaseKey));
            if (remaining.length > 0) {
                remaining.sort((a, b) => computeStructuralAndLexicalScore(student, b) - computeStructuralAndLexicalScore(student, a));
                resolvedMap.set(student.studentBaseKey, remaining[0].msBaseKey);
                usedMsKeys.add(remaining[0].msBaseKey);
            }
        }
    }

    if (resolvedMap.size === 0) {
        return { resolvedMarkingScheme: inputMarkingScheme, mapping: {}, didResolve: false };
    }

    // 4. Re-key the matched MS blocks into a clean copy of `inputMarkingScheme`
    // keyed by `studentBaseKey` so MarkingSchemeOrchestrationService & MarkingExecutor match 1-to-1!
    const rekeyedQuestions: Record<string, any> = {};
    const rekeyedSubScores: Record<string, number> = {};
    const reverseResolvedMsKeys = new Set<string>(resolvedMap.values());

    const rewriteKey = (origKey: string, msBaseKey: string, studentBaseKey: string): string => {
        if (origKey.toLowerCase().startsWith(msBaseKey.toLowerCase())) {
            return `${studentBaseKey}${origKey.slice(msBaseKey.length)}`;
        }
        const rel = extractRelativeSubPart(origKey, msBaseKey);
        return rel ? `${studentBaseKey}${rel}` : studentBaseKey;
    };

    for (const [studentBaseKey, msBaseKey] of resolvedMap.entries()) {
        const block = msBlocks.get(msBaseKey);
        if (!block) continue;
        for (const qk of block.questionKeys) {
            const newKey = rewriteKey(qk, msBaseKey, studentBaseKey);
            rekeyedQuestions[newKey] = {
                ...msQuestions[qk],
                questionNumber: newKey
            };
        }
        for (const sk of block.scoreKeys) {
            const newKey = rewriteKey(sk, msBaseKey, studentBaseKey);
            rekeyedSubScores[newKey] = msSubScores[sk];
        }
    }

    // Also keep any unmatched MS blocks whose base key does not collide with rekeyed keys
    for (const [msBaseKey, block] of msBlocks.entries()) {
        if (reverseResolvedMsKeys.has(msBaseKey)) continue;
        for (const qk of block.questionKeys) {
            if (!(qk in rekeyedQuestions)) rekeyedQuestions[qk] = msQuestions[qk];
        }
        for (const sk of block.scoreKeys) {
            if (!(sk in rekeyedSubScores)) rekeyedSubScores[sk] = msSubScores[sk];
        }
    }

    const mappingRecord: Record<string, string> = {};
    resolvedMap.forEach((v, k) => {
        mappingRecord[k] = v;
    });

    console.log(
        `🔗 [DUP-MS-RESOLVER] Resolved ${resolvedMap.size} scoped question(s) to Mark Scheme blocks:`,
        JSON.stringify(mappingRecord)
    );

    return {
        resolvedMarkingScheme: {
            ...inputMarkingScheme,
            questions: rekeyedQuestions,
            subQuestionMaxScores: rekeyedSubScores
        },
        mapping: mappingRecord,
        didResolve: true
    };
}
