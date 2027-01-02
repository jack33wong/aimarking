import { ModelProvider } from '../../utils/ModelProvider.js';
import { getPrompt } from '../../config/prompts.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { combineQuestionAndPart, getQuestionSortValue } from './MarkingHelpers.js';
import { compactDigitalPdfPageText } from '../../utils/TextNormalizationUtils.js';
import { resolveModelTier, getModelDisplayName, resolveExecutionPlan } from '../../config/aiModels.js';

export type MapperPageRole =
    | 'blank_qp'
    | 'qp_with_work'
    | 'student_script'
    | 'stimulus'
    | 'front_page'
    | 'meta'
    | 'mark_scheme';

export interface PageMap {
    pageIndex: number;
    questions: Array<{
        questionNumber: string;
        subQuestions?: string[];
        packQuestionNumber?: string;
        sourcePaperId?: string;
        printedQuestionNumber?: string;
    }>;
    category?: "frontPage" | "questionAnswer" | "questionOnly" | "metadata" | "markScheme";
    pageRole?: MapperPageRole;
    sourceDocumentKey?: string;
    flatQuestions?: string[]; // For backward compatibility in Pass 2
    isStandaloneNewAnswer?: boolean; // True when an unnumbered questionAnswer page starts a fresh separate essay/question
    startsNewPaper?: boolean; // True when a compiled PDF starts a brand-new exam paper on this page
    packQuestionNumber?: string;
    sourcePaperId?: string;
}

export interface DocumentSegment<T> {
    segmentKey: string;
    isMultiPagePdf: boolean;
    startPos: number;
    endPos: number;
    images: T[];
}

export function partitionImagesByDocumentBoundary<
    T extends { fileName?: string; originalFileName?: string; pageIndex: number; sourceIndex?: number; _sourceIndex?: number }
>(images: T[]): DocumentSegment<T>[] {
    if (!Array.isArray(images) || images.length === 0) return [];

    const getRawSourceKey = (img: T): string => {
        const srcIdx = img._sourceIndex ?? img.sourceIndex;
        if (srcIdx !== undefined && srcIdx !== null && String(srcIdx).trim() !== '') {
            return String(srcIdx).trim();
        }
        return String(img.originalFileName || img.fileName || '').trim();
    };

    const sourceCounts = new Map<string, number>();
    for (const img of images) {
        const key = getRawSourceKey(img);
        if (key) {
            sourceCounts.set(key, (sourceCounts.get(key) || 0) + 1);
        }
    }

    const segments: DocumentSegment<T>[] = [];
    for (let i = 0; i < images.length; i++) {
        const img = images[i];
        const fileName = String(img.originalFileName || img.fileName || '').trim();
        const rawKey = getRawSourceKey(img);
        const count = rawKey ? (sourceCounts.get(rawKey) || 0) : 0;
        const isPdfName = /\.pdf$/i.test(fileName);
        const isPdfDoc = isPdfName || count >= 2;
        const segmentKey = isPdfDoc ? `pdf:${rawKey || 'default'}` : 'loose_images';
        const isMultiPagePdf = isPdfDoc && (count >= 2 || isPdfName);

        const prev = segments[segments.length - 1];
        if (prev && prev.segmentKey === segmentKey) {
            prev.endPos = i;
            prev.images.push(img);
            if (isMultiPagePdf) prev.isMultiPagePdf = true;
        } else {
            segments.push({
                segmentKey,
                isMultiPagePdf,
                startPos: i,
                endPos: i,
                images: [img],
            });
        }
    }

    return segments;
}

export function detectReversedDocumentSegment(
    segmentPageMaps: PageMap[],
    options?: { isBornDigital?: boolean }
): {
    isReversed: boolean;
    descendingTransitions: number;
    ascendingTransitions: number;
    distinctSteps: number;
    firstWeight: number;
    lastWeight: number;
} {
    const empty = {
        isReversed: false,
        descendingTransitions: 0,
        ascendingTransitions: 0,
        distinctSteps: 0,
        firstWeight: 0,
        lastWeight: 0,
    };
    if (options?.isBornDigital === true || !Array.isArray(segmentPageMaps) || segmentPageMaps.length < 4) {
        return empty;
    }

    const rawWeights: number[] = [];
    for (const pm of segmentPageMaps) {
        if (!pm) continue;
        if (
            pm.category === 'metadata' ||
            pm.category === 'frontPage' ||
            pm.category === 'markScheme' ||
            pm.pageRole === 'stimulus' ||
            pm.pageRole === 'meta' ||
            pm.pageRole === 'front_page' ||
            pm.pageRole === 'mark_scheme'
        ) {
            continue;
        }
        const labels: string[] = [];
        if (Array.isArray(pm.flatQuestions) && pm.flatQuestions.length > 0) {
            labels.push(...pm.flatQuestions);
        } else if (Array.isArray(pm.questions) && pm.questions.length > 0) {
            for (const q of pm.questions) {
                const qNum = String(q?.questionNumber || '').trim();
                if (!qNum) continue;
                if (Array.isArray(q.subQuestions) && q.subQuestions.length > 0) {
                    for (const sq of q.subQuestions) {
                        labels.push(combineQuestionAndPart(qNum, String(sq || '').trim()));
                    }
                } else {
                    labels.push(qNum);
                }
            }
        }
        const weights = labels
            .map((l) => getQuestionSortValue(l))
            .filter((w) => Number.isFinite(w) && w < 999999);
        if (weights.length > 0) {
            rawWeights.push(Math.min(...weights));
        }
    }

    const collapsed: number[] = [];
    for (const w of rawWeights) {
        if (collapsed.length === 0 || Math.abs(w - collapsed[collapsed.length - 1]) > 0.0001) {
            collapsed.push(w);
        }
    }

    let descendingTransitions = 0;
    let ascendingTransitions = 0;
    for (let i = 1; i < collapsed.length; i++) {
        if (collapsed[i] < collapsed[i - 1] - 0.0001) {
            descendingTransitions++;
        } else if (collapsed[i] > collapsed[i - 1] + 0.0001) {
            ascendingTransitions++;
        }
    }

    const firstWeight = collapsed[0] ?? 0;
    const lastWeight = collapsed[collapsed.length - 1] ?? 0;
    const isReversed =
        collapsed.length >= 4 &&
        descendingTransitions >= 3 &&
        descendingTransitions >= 3 * Math.max(1, ascendingTransitions) &&
        firstWeight > lastWeight + 0.5;

    return {
        isReversed,
        descendingTransitions,
        ascendingTransitions,
        distinctSteps: collapsed.length,
        firstWeight,
        lastWeight,
    };
}

export interface MapperBucketConfig {
    bucketSize: number;
    overlap: number;
    sequentialCarryForward: boolean;
    interleaveImageLabels: boolean;
    respectDocumentBoundaries: boolean;
}

export function resolveMapperBucketConfig(env: NodeJS.ProcessEnv = process.env): MapperBucketConfig {
    const explicitSizeRaw = env.MAPPER_BUCKET_SIZE ? parseInt(env.MAPPER_BUCKET_SIZE, 10) : NaN;
    const explicitOverlapRaw = env.MAPPER_BUCKET_OVERLAP ? parseInt(env.MAPPER_BUCKET_OVERLAP, 10) : NaN;
    const useLegacyTestBucket =
        env.NODE_ENV === 'test' &&
        env.FORCE_MAPPER_HOLISTIC_BUCKET !== 'true' &&
        !Number.isFinite(explicitSizeRaw);

    if (useLegacyTestBucket) {
        return {
            bucketSize: 10,
            overlap: 2,
            sequentialCarryForward: false,
            interleaveImageLabels: false,
            respectDocumentBoundaries: false,
        };
    }

    const bucketSize = Number.isFinite(explicitSizeRaw)
        ? Math.max(10, Math.min(64, explicitSizeRaw))
        : 32;
    const defaultOverlap = 3;
    const overlap = Number.isFinite(explicitOverlapRaw)
        ? Math.max(1, Math.min(Math.min(6, bucketSize - 1), explicitOverlapRaw))
        : Math.min(defaultOverlap, bucketSize - 1);

    return {
        bucketSize,
        overlap,
        sequentialCarryForward: true,
        interleaveImageLabels: true,
        respectDocumentBoundaries: true,
    };
}

export function buildCarryForwardContext(prevBucketResults: PageMap[], tailSize: number = 5): string {
    if (!Array.isArray(prevBucketResults) || prevBucketResults.length === 0) {
        return '';
    }
    let activeParent = '';
    for (let i = prevBucketResults.length - 1; i >= 0; i--) {
        const qs = prevBucketResults[i]?.questions;
        if (Array.isArray(qs) && qs.length > 0) {
            const lastQ = String(qs[qs.length - 1]?.questionNumber || '').trim();
            if (lastQ) {
                activeParent = lastQ;
                break;
            }
        }
    }
    if (!activeParent) {
        return '';
    }
    const tail = prevBucketResults.slice(-Math.max(1, tailSize));
    const lines = tail.map((p) => {
        const qDesc = (p.flatQuestions && p.flatQuestions.length > 0)
            ? p.flatQuestions.join(', ')
            : `Empty/Meta (${p.category || 'metadata'})`;
        return `- Page ${p.pageIndex}: ${qDesc} [${p.category || 'metadata'}]`;
    });
    return (
        `[PREVIOUS CHUNK CONTEXT — DO NOT GUESS A DIFFERENT PARENT QUESTION FOR OVERLAPPING/CONTINUATION PAGES]:\n` +
        `${lines.join('\n')}\n` +
        `Active parent question entering this chunk: Q${activeParent}.`
    );
}

export function detectChoiceBoxCandidateQuestions(pageText: string): string[] {
    if (!pageText) return [];
    const promptRegex =
        /indicate\s+which\s+question\s+you\s+are\s+answering|chosen\s+question\s+number|circle\s+the\s+number\s+of\s+the\s+question|write\s+the\s+question\s+number\s+in\s+the\s+box|answer\s+(?:only\s+)?one\s+question\s+from\s+this\s+section/i;
    if (!promptRegex.test(pageText)) return [];
    const found: string[] = [];
    const qRegex = /\b(?:question|q\.?)\s*(\d{1,2})\b/gi;
    let m: RegExpExecArray | null;
    while ((m = qRegex.exec(pageText)) !== null) {
        const num = m[1].replace(/^0+(?=\d)/, '');
        if (num && !found.includes(num)) found.push(num);
    }
    return found;
}

export class ClassificationMapper {
    /**
     * Map Pass: Identify which questions are on which pages using a cheap model (Flash).
     * @param images Array of images to map
     * @param tracker Optional UsageTracker for recording API usage
     * @returns Array of page maps
     */
    static async mapQuestionsToPages(
        images: Array<{ imageData: string; fileName?: string; originalFileName?: string; pageIndex: number; sourceIndex?: number; _sourceIndex?: number }>,
        tracker?: UsageTracker,  // UsageTracker (optional)
        model?: string,  // User-selected model (defaults to gemini-2.5-flash for backward compatibility)
        debug: boolean = false,
        markingScopeLabel?: string  // Optional explicit user scope (e.g. "Questions 12e and 14") for handwriting disambiguation
    ): Promise<PageMap[]> {
        // Resolve actual execution plan for phase='mapper' (defaults to 'fast' / gemini-helium for reliable upstream numbering; explicit 'lite' stays on Lite)
        const mapperPlan = resolveExecutionPlan(model || 'fast', 'mapper');
        const MAPPING_MODEL = mapperPlan.modelId as any;
        const displayModelName = getModelDisplayName(MAPPING_MODEL);

        console.log(`[MAPPER] Using model: ${displayModelName}`);
        console.log(`[MAPPER] Starting Map Pass for ${images.length} pages...`);
        const startTime = Date.now(); // Track performance

        const bucketConfig = resolveMapperBucketConfig();

        // SINGLE BATCH HELPER: Process a subset of pages
        const processAllPages = async (
            imagesToProcess: typeof images,
            debugLog: boolean = false,
            carryForwardContext?: string
        ): Promise<PageMap[]> => {
            const systemPrompt = getPrompt('classification.mapper.system', imagesToProcess.length);
            const baseUserPrompt = getPrompt('classification.mapper.user', imagesToProcess.length);
            const trimmedScope = typeof markingScopeLabel === 'string' ? markingScopeLabel.trim() : '';
            let userPrompt = trimmedScope
                ? `${baseUserPrompt}\n\n[STUDENT SCOPE HINT]: The student indicated they want to mark: ${trimmedScope}. Use this ONLY to disambiguate unclear/messy handwritten question numbers on loose answer pages (for example, handwritten "12e)" misread as "2e", or handwritten "14)" misread as "1e"). Do NOT invent questions that are not actually written on a page; if an unnumbered handwritten page continues the previous answer, keep the same question label.`
                : baseUserPrompt;
            if (bucketConfig.interleaveImageLabels && imagesToProcess.length > 1) {
                userPrompt += `\n\nEach image below is preceded by its exact 0-based index label [IMAGE 0] through [IMAGE ${imagesToProcess.length - 1}]; entry i of "p" MUST correspond to [IMAGE i].`;
            }
            if (carryForwardContext && carryForwardContext.trim().length > 0) {
                userPrompt += `\n\n${carryForwardContext.trim()}`;
            }

            const isOpenAI = String(MAPPING_MODEL).startsWith('openai-');
            let content: string;

            if (isOpenAI) {
                const openaiModel = String(MAPPING_MODEL).replace('openai-', '');
                const aiResponse = await ModelProvider.callOpenAIChat(
                    systemPrompt,
                    userPrompt,
                    imagesToProcess.map(img => img.imageData),
                    openaiModel,
                    true, // forceJsonResponse
                    tracker,
                    'mapper'
                );
                content = aiResponse.content;
            } else {
                const chatCallOptions =
                    (process.env.NODE_ENV !== 'test' || bucketConfig.interleaveImageLabels)
                        ? {
                            ...(process.env.NODE_ENV !== 'test' ? { defaultMediaResolution: 'MEDIUM' as const } : {}),
                            ...(bucketConfig.interleaveImageLabels ? { interleaveImageLabels: true } : {}),
                        }
                        : undefined;
                const aiResponse = await ModelProvider.callGeminiChat(
                    systemPrompt,
                    userPrompt,
                    imagesToProcess.map(img => img.imageData),
                    MAPPING_MODEL,
                    true, // forceJsonResponse
                    tracker,
                    'mapper',
                    'MINIMAL',
                    chatCallOptions
                );
                content = aiResponse.content;
            }

            let parsed: any;
            const cleanContent = content.replace(/```(?:json)?\s*|\s*```/gi, '').trim();
            try {
                parsed = JSON.parse(cleanContent);
            } catch (e) {
                try {
                    const objMatch = cleanContent.match(/\{[\s\S]*\}/);
                    const repaired = (objMatch ? objMatch[0] : cleanContent).replace(/,\s*([}\]])/g, '$1');
                    parsed = JSON.parse(repaired);
                } catch {
                    parsed = { p: [] };
                }
            }

            const expandMapperCategoryAndRole = (rawCat: any): { category: PageMap['category']; pageRole?: MapperPageRole } => {
                if (rawCat === 'qw' || rawCat === 'qp_with_work') {
                    return { category: 'questionAnswer', pageRole: 'qp_with_work' };
                }
                if (rawCat === 'ss' || rawCat === 'student_script') {
                    return { category: 'questionAnswer', pageRole: 'student_script' };
                }
                if (rawCat === 'qa' || rawCat === 'questionAnswer') {
                    return { category: 'questionAnswer', pageRole: undefined };
                }
                if (rawCat === 'qo' || rawCat === 'blank_qp' || rawCat === 'questionOnly') {
                    return { category: 'questionOnly', pageRole: 'blank_qp' };
                }
                if (rawCat === 'st' || rawCat === 'stimulus') {
                    return { category: 'metadata', pageRole: 'stimulus' };
                }
                if (rawCat === 'fp' || rawCat === 'front_page' || rawCat === 'frontPage') {
                    return { category: 'frontPage', pageRole: 'front_page' };
                }
                if (rawCat === 'ms' || rawCat === 'markScheme' || rawCat === 'mark_scheme') {
                    return { category: 'markScheme', pageRole: 'mark_scheme' };
                }
                if (rawCat === 'm' || rawCat === 'meta' || rawCat === 'metadata') {
                    return { category: 'metadata', pageRole: 'meta' };
                }
                return { category: undefined, pageRole: undefined };
            };

            const pages = Array.isArray(parsed?.p)
                ? parsed.p
                : Array.isArray(parsed?.pages)
                    ? parsed.pages
                    : [];
            const results: PageMap[] = [];

            // ========================= 🛡️ THE CRITICAL FIX & AUDIT 🛡️ =========================
            // 1. Iterate the BATCH (imagesToProcess), not global images.
            // 2. Use img.pageIndex to set the result ID.

            console.log(`\n🔍 [MAPPER AUDIT] Batch of ${imagesToProcess.length} images:`);
            if (pages.length !== imagesToProcess.length) {
                console.warn(
                    `⚠️ [MAPPER PAGE-COUNT MISMATCH] Expected ${imagesToProcess.length} page entries but AI returned ${pages.length} (possible unsplit spread or merged page drift).`
                );
            }

            imagesToProcess.forEach((img, localIdx) => {
                // Fetch AI result by LOCAL index (0, 1, 2...)
                const p = pages[localIdx] || { q: [], c: undefined };

                // Parsing Logic (supports both compact wire JSON `q`/`c`/`sa`/`np`/`pk`/`sp` and legacy verbose JSON)
                const rawQuestions = Array.isArray(p.q)
                    ? p.q
                    : Array.isArray(p.questions)
                        ? p.questions
                        : [];
                const { category: rawCategory, pageRole: rawPageRole } = expandMapperCategoryAndRole(p.c ?? p.category);
                const structuredQuestions: PageMap['questions'] = [];
                const flatQuestions: string[] = [];
                const pagePackQ = typeof (p.pk ?? p.packQuestionNumber) === 'string'
                    ? String(p.pk ?? p.packQuestionNumber).trim() || undefined
                    : undefined;
                const pageSourcePaperId = typeof (p.sp ?? p.sourcePaperId) === 'string'
                    ? String(p.sp ?? p.sourcePaperId).trim() || undefined
                    : undefined;
                const isStandaloneFlag = p.sa === true || p.isStandaloneNewAnswer === true;
                const startsNewPaperFlag = p.np === true || p.startsNewPaper === true;

                const cleanQStr = (s: string) => String(s || '').trim().replace(/^0+(?=\d)/, '');
                const isSentinelQ = (s: string) => {
                    const lower = s.trim().toLowerCase();
                    return !lower || lower === 'none' || lower === 'null' || lower === 'undefined' || lower === 'n/a' || lower === 'unknown' || lower === 'unnumbered';
                };
                let sawSentinelUnnumbered = false;

                rawQuestions.forEach((q: any) => {
                    if (typeof q === 'string') {
                        const cleaned = cleanQStr(q);
                        if (isSentinelQ(cleaned)) {
                            sawSentinelUnnumbered = true;
                            return;
                        }
                        const match = cleaned.match(/^(\d+)([a-z]*.*)/i);
                        if (match) {
                            const base = cleanQStr(match[1]);
                            const part = match[2];
                            const existing = structuredQuestions.find(sq => sq.questionNumber === base);
                            if (existing) {
                                if (part && !existing.subQuestions?.includes(part)) {
                                    existing.subQuestions = [...(existing.subQuestions || []), part];
                                }
                            } else {
                                structuredQuestions.push({
                                    questionNumber: base,
                                    subQuestions: part ? [part] : undefined,
                                    ...(pagePackQ ? { packQuestionNumber: pagePackQ } : {}),
                                    ...(pageSourcePaperId ? { sourcePaperId: pageSourcePaperId } : {})
                                });
                            }
                        } else if (cleaned) {
                            structuredQuestions.push({
                                questionNumber: cleaned,
                                ...(pagePackQ ? { packQuestionNumber: pagePackQ } : {}),
                                ...(pageSourcePaperId ? { sourcePaperId: pageSourcePaperId } : {})
                            });
                        }
                        if (cleaned) flatQuestions.push(cleaned);
                    } else if (Array.isArray(q) && q.length >= 1) {
                        // Compact tuple format: ["4", ["bi", "bii"]] or ["3", "b"]
                        const baseQ = cleanQStr(String(q[0]));
                        if (isSentinelQ(baseQ)) {
                            sawSentinelUnnumbered = true;
                            return;
                        }
                        const rawSubs = q.length >= 2
                            ? (Array.isArray(q[1]) ? q[1] : [q[1]])
                            : [];
                        const subs = rawSubs
                            .map((s: any) => cleanQStr(String(s)))
                            .filter((s: string) => s && !isSentinelQ(s));
                        structuredQuestions.push({
                            questionNumber: baseQ,
                            ...(subs.length > 0 ? { subQuestions: subs } : {}),
                            ...(pagePackQ ? { packQuestionNumber: pagePackQ } : {}),
                            ...(pageSourcePaperId ? { sourcePaperId: pageSourcePaperId } : {})
                        });
                        if (subs.length > 0) {
                            subs.forEach((sqString: string) => {
                                flatQuestions.push(combineQuestionAndPart(baseQ, sqString));
                            });
                        } else {
                            flatQuestions.push(baseQ);
                        }
                    } else if (typeof q === 'object' && q !== null && (q.qn || q.questionNumber)) {
                        const baseQ = cleanQStr(String(q.qn ?? q.questionNumber));
                        if (isSentinelQ(baseQ)) {
                            sawSentinelUnnumbered = true;
                            return;
                        }
                        const rawSubList = Array.isArray(q.sq)
                            ? q.sq
                            : Array.isArray(q.subQuestions)
                                ? q.subQuestions
                                : undefined;
                        const qPack = typeof (q.pk ?? q.packQuestionNumber) === 'string' && String(q.pk ?? q.packQuestionNumber).trim()
                            ? String(q.pk ?? q.packQuestionNumber).trim()
                            : pagePackQ;
                        const qSource = typeof (q.sp ?? q.sourcePaperId) === 'string' && String(q.sp ?? q.sourcePaperId).trim()
                            ? String(q.sp ?? q.sourcePaperId).trim()
                            : pageSourcePaperId;
                        const normalizedSubs: string[] = [];
                        if (rawSubList && rawSubList.length > 0) {
                            rawSubList.forEach((sq: any) => {
                                let sqString = "";
                                if (typeof sq === 'string') {
                                    sqString = cleanQStr(sq);
                                } else if (typeof sq === 'object' && sq !== null) {
                                    // Handle cases where the AI bleeds schema from the Heavy pass
                                    sqString = cleanQStr(String(sq.pt || sq.part || sq.subQuestion || sq.q || sq.id || ""));
                                }
                                if (sqString) {
                                    normalizedSubs.push(sqString);
                                    flatQuestions.push(combineQuestionAndPart(baseQ, sqString));
                                } else {
                                    flatQuestions.push(baseQ); // Fallback to just the main question
                                }
                            });
                        } else {
                            flatQuestions.push(baseQ);
                        }
                        const normalizedQObj: PageMap['questions'][number] = {
                            ...(q.questionNumber !== undefined ? q : {}),
                            questionNumber: baseQ,
                            ...(normalizedSubs.length > 0 ? { subQuestions: normalizedSubs } : {}),
                            ...(qPack ? { packQuestionNumber: qPack } : {}),
                            ...(qSource ? { sourcePaperId: qSource } : {})
                        };
                        structuredQuestions.push(normalizedQObj);
                    }
                });

                // If Mapper detected a mark scheme or pure stimulus page, drop any leaked question entries so it never routes to student work extraction.
                if (rawCategory === 'markScheme' || rawPageRole === 'stimulus') {
                    structuredQuestions.length = 0;
                    flatQuestions.length = 0;
                }

                // If Mapper found 0 questions and classified the page as 'questionOnly' (no student work),
                // normalize it to 'metadata' (blank/additional lined page or continuation filler)
                // so empty booklet pages are not scheduled as question tasks, forced into OCR,
                // or mistaken for an exam front cover and sorted before Q1.
                const normalizedCategory = rawCategory === 'markScheme'
                    ? 'markScheme'
                    : rawPageRole === 'stimulus'
                        ? 'metadata'
                        : (flatQuestions.length === 0 && rawCategory === 'questionOnly')
                            ? 'metadata'
                            : rawCategory;
                const normalizedPageRole: MapperPageRole | undefined = rawCategory === 'markScheme'
                    ? 'mark_scheme'
                    : rawPageRole === 'stimulus'
                        ? 'stimulus'
                        : (flatQuestions.length === 0 && rawCategory === 'questionOnly')
                            ? 'meta'
                            : rawPageRole;

                const result: PageMap = {
                    pageIndex: img.pageIndex, // ✅ CORRECT: Global Index (e.g., 10)
                    questions: structuredQuestions,
                    category: normalizedCategory,
                    ...(normalizedPageRole ? { pageRole: normalizedPageRole } : {}),
                    flatQuestions: flatQuestions,
                    ...((isStandaloneFlag || (sawSentinelUnnumbered && flatQuestions.length === 0)) ? { isStandaloneNewAnswer: true } : {}),
                    ...(startsNewPaperFlag ? { startsNewPaper: true } : {}),
                    ...(pagePackQ ? { packQuestionNumber: pagePackQ } : {}),
                    ...(pageSourcePaperId ? { sourcePaperId: pageSourcePaperId } : {})
                };
                results.push(result);

                // 🔍 [VERIFICATION LOG] This proves indices are correct
                const qLog = flatQuestions.length > 0 ? flatQuestions.join(', ') : `Empty/Meta (${normalizedCategory || 'unclassified'})`;
                console.log(`   ✅ Mapped Local[${localIdx}] -> Global[${img.pageIndex}] | Content: ${qLog}`);
            });

            return results;
        };

        // OVERLAPPING BUCKETS: Holistic single-call up to BUCKET_SIZE (32 in prod),
        // with sequential carry-forward only for mega-uploads exceeding BUCKET_SIZE.
        const BUCKET_SIZE = bucketConfig.bucketSize;
        const OVERLAP = bucketConfig.overlap;
        const results: PageMap[] = [];
        const processedPageIndices = new Set<number>();

        try {
            let allBucketResults: PageMap[][];
            if (bucketConfig.respectDocumentBoundaries) {
                const segments = partitionImagesByDocumentBoundary(images);
                allBucketResults = [];
                for (let sIdx = 0; sIdx < segments.length; sIdx++) {
                    const seg = segments[sIdx];
                    const segBuckets: Array<{ start: number; end: number; images: typeof images }> = [];
                    for (let start = 0; start < seg.images.length; start += (BUCKET_SIZE - OVERLAP)) {
                        const end = Math.min(start + BUCKET_SIZE, seg.images.length);
                        const bucket = seg.images.slice(start, end);
                        if (bucket.length === 0) break;
                        segBuckets.push({ start, end, images: bucket });
                        if (end === seg.images.length) break;
                    }

                    const segBucketResults: PageMap[][] = [];
                    if (bucketConfig.sequentialCarryForward && segBuckets.length > 1) {
                        for (let bIdx = 0; bIdx < segBuckets.length; bIdx++) {
                            const b = segBuckets[bIdx];
                            const carryForward = bIdx > 0
                                ? buildCarryForwardContext(segBucketResults[bIdx - 1], OVERLAP + 2)
                                : undefined;
                            console.log(`   📦 [MAPPER-BUCKET] [${seg.segmentKey}] Processing pages ${b.images[0].pageIndex} to ${b.images[b.images.length - 1].pageIndex} (${bIdx + 1}/${segBuckets.length}${carryForward ? ', with carry-forward' : ''})...`);
                            const mapped = await processAllPages(b.images, !!debug, carryForward);
                            mapped.forEach(m => { m.sourceDocumentKey = seg.segmentKey; });
                            segBucketResults.push(mapped);
                        }
                    } else {
                        const mappedList = await Promise.all(
                            segBuckets.map(async (b) => {
                                console.log(`   📦 [MAPPER-BUCKET] [${seg.segmentKey}] Queueing pages ${b.images[0].pageIndex} to ${b.images[b.images.length - 1].pageIndex}...`);
                                const mapped = await processAllPages(b.images, !!debug);
                                mapped.forEach(m => { m.sourceDocumentKey = seg.segmentKey; });
                                return mapped;
                            })
                        );
                        segBucketResults.push(...mappedList);
                    }

                    // Reconcile overlaps strictly within this document segment (never across separate PDFs).
                    ClassificationMapper.reconcileBucketOverlaps(segBucketResults, markingScopeLabel);
                    allBucketResults.push(...segBucketResults);
                }
            } else {
                const buckets: Array<{ start: number; end: number; images: typeof images }> = [];

                for (let start = 0; start < images.length; start += (BUCKET_SIZE - OVERLAP)) {
                    const end = Math.min(start + BUCKET_SIZE, images.length);
                    const bucket = images.slice(start, end);

                    if (bucket.length === 0) break;

                    buckets.push({ start, end, images: bucket });

                    if (end === images.length) break; // Finished all images
                }

                if (bucketConfig.sequentialCarryForward && buckets.length > 1) {
                    allBucketResults = [];
                    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
                        const b = buckets[bIdx];
                        const carryForward = bIdx > 0
                            ? buildCarryForwardContext(allBucketResults[bIdx - 1], OVERLAP + 2)
                            : undefined;
                        console.log(`   📦 [MAPPER-BUCKET] Processing pages ${b.start} to ${b.end - 1} (${bIdx + 1}/${buckets.length}${carryForward ? ', with carry-forward' : ''})...`);
                        allBucketResults.push(await processAllPages(b.images, !!debug, carryForward));
                    }
                } else {
                    allBucketResults = await Promise.all(
                        buckets.map(b => {
                            console.log(`   📦 [MAPPER-BUCKET] Queueing pages ${b.start} to ${b.end - 1}...`);
                            return processAllPages(b.images, !!debug);
                        })
                    );
                }

                // Reconcile single-label handwriting misreads across bucket overlaps (e.g. Batch 4 read "12e"
                // on Global[32..33] while Batch 5 read "2e" on Global[32..34]) before union-merging.
                ClassificationMapper.reconcileBucketOverlaps(allBucketResults, markingScopeLabel);
            }

            // Deterministic category priority for overlapping pages:
            // questionAnswer > questionOnly > metadata > frontPage
            // Note: For interior blank/continuation booklet pages (pageIndex > 0) with 0 questions,
            // 'metadata' is always preferred over 'frontPage' so Global[33] never flips between runs.
            const resolveOverlapCategory = (
                pageIndex: number,
                catA: PageMap['category'],
                catB: PageMap['category'],
                hasQuestions: boolean
            ): PageMap['category'] => {
                if (!hasQuestions && pageIndex > 0) {
                    if (catA === 'metadata' || catB === 'metadata') return 'metadata' as any;
                }
                const rank = (c?: string): number => {
                    if (c === 'questionAnswer') return 4;
                    if (c === 'questionOnly') return 3;
                    if (c === 'metadata') return 2;
                    if (c === 'frontPage') return 1;
                    return 0;
                };
                return rank(catB) > rank(catA) ? catB : catA;
            };

            // Merge sequentially with full sub-question union and deterministic category resolution
            allBucketResults.forEach(bucketResults => {
                bucketResults.forEach(res => {
                    const existingIdx = results.findIndex(r => r.pageIndex === res.pageIndex);
                    if (existingIdx === -1) {
                        results.push(res);
                        processedPageIndices.add(res.pageIndex);
                    } else {
                        const existing = results[existingIdx];

                        // Union flatQuestions deterministically
                        const mergedFlat = Array.from(
                            new Set([...(existing.flatQuestions || []), ...(res.flatQuestions || [])])
                        ).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

                        // Union structured questions and their subQuestions (preserving same-page duplicates & topic-pack metadata)
                        const hasSamePageDup = (list?: PageMap['questions']) => {
                            if (!Array.isArray(list) || list.length < 2) return false;
                            const seen = new Set<string>();
                            for (const item of list) {
                                const k = String(item.questionNumber || '').trim();
                                if (k && seen.has(k)) return true;
                                if (k) seen.add(k);
                            }
                            return false;
                        };

                        let mergedQuestions: PageMap['questions'];
                        if (hasSamePageDup(existing.questions) || hasSamePageDup(res.questions)) {
                            // Preserve distinct top-to-bottom duplicate entries on the same page
                            const richer = (res.questions?.length || 0) >= (existing.questions?.length || 0)
                                ? res.questions
                                : existing.questions;
                            mergedQuestions = (richer || []).map(q => ({ ...q }));
                        } else {
                            const qMap = new Map<string, { subSet: Set<string>; packQuestionNumber?: string; sourcePaperId?: string }>();
                            const ingestQuestions = (qList: PageMap['questions']) => {
                                (qList || []).forEach(q => {
                                    const qNum = String(q.questionNumber || '').trim();
                                    if (!qNum) return;
                                    if (!qMap.has(qNum)) {
                                        qMap.set(qNum, {
                                            subSet: new Set(),
                                            packQuestionNumber: q.packQuestionNumber,
                                            sourcePaperId: q.sourcePaperId
                                        });
                                    }
                                    const entry = qMap.get(qNum)!;
                                    if (!entry.packQuestionNumber && q.packQuestionNumber) entry.packQuestionNumber = q.packQuestionNumber;
                                    if (!entry.sourcePaperId && q.sourcePaperId) entry.sourcePaperId = q.sourcePaperId;
                                    (q.subQuestions || []).forEach(sq => entry.subSet.add(sq));
                                });
                            };
                            ingestQuestions(existing.questions);
                            ingestQuestions(res.questions);

                            mergedQuestions = Array.from(qMap.entries())
                                .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' }))
                                .map(([questionNumber, info]) => {
                                    const subs = Array.from(info.subSet).sort((a, b) =>
                                        a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
                                    );
                                    return {
                                        questionNumber,
                                        ...(subs.length > 0 ? { subQuestions: subs } : {}),
                                        ...(info.packQuestionNumber ? { packQuestionNumber: info.packQuestionNumber } : {}),
                                        ...(info.sourcePaperId ? { sourcePaperId: info.sourcePaperId } : {})
                                    };
                                });
                        }

                        const mergedPackQ = existing.packQuestionNumber || res.packQuestionNumber;
                        const mergedSourcePaperId = existing.sourcePaperId || res.sourcePaperId;
                        const mergedSourceDocumentKey = existing.sourceDocumentKey || res.sourceDocumentKey;
                        const resolveOverlapRole = (
                            roleA?: MapperPageRole,
                            roleB?: MapperPageRole
                        ): MapperPageRole | undefined => {
                            const rank = (r?: MapperPageRole): number => {
                                if (r === 'qp_with_work' || r === 'student_script') return 5;
                                if (r === 'blank_qp') return 4;
                                if (r === 'stimulus') return 3;
                                if (r === 'meta') return 2;
                                if (r === 'front_page') return 1;
                                if (r === 'mark_scheme') return 6;
                                return 0;
                            };
                            return rank(roleB) > rank(roleA) ? roleB : roleA;
                        };
                        const mergedPageRole = resolveOverlapRole(existing.pageRole, res.pageRole);

                        results[existingIdx] = {
                            pageIndex: existing.pageIndex,
                            questions: mergedQuestions,
                            flatQuestions: mergedFlat,
                            category: resolveOverlapCategory(
                                existing.pageIndex,
                                existing.category,
                                res.category,
                                mergedFlat.length > 0
                            ),
                            ...(mergedPageRole ? { pageRole: mergedPageRole } : {}),
                            ...(mergedSourceDocumentKey ? { sourceDocumentKey: mergedSourceDocumentKey } : {}),
                            ...((existing.isStandaloneNewAnswer || res.isStandaloneNewAnswer) && mergedFlat.length === 0
                                ? { isStandaloneNewAnswer: true }
                                : {}),
                            ...((existing.startsNewPaper || res.startsNewPaper) ? { startsNewPaper: true } : {}),
                            ...(mergedPackQ ? { packQuestionNumber: mergedPackQ } : {}),
                            ...(mergedSourcePaperId ? { sourcePaperId: mergedSourcePaperId } : {})
                        };
                    }
                });
            });

            const sortedResults = ClassificationMapper.applyContinuationInheritance(
                ClassificationMapper.resolveBareSubQuestionInheritance(
                    results.sort((a, b) => a.pageIndex - b.pageIndex)
                )
            );

            const duration = (Date.now() - startTime) / 1000;
            console.log(`✅ [MAPPER] Map Pass complete in ${duration.toFixed(2)}s. Mapped ${sortedResults.length} pages.`);

            return sortedResults;
        } catch (error) {
            console.error('❌ [MAPPER] Map Pass failed:', error);
            return [];
        }
    }

    /**
     * 🛡️ BIDIRECTIONAL BARE SUB-QUESTION INHERITANCE:
     * When partial uploads or multi-page essays emit bare sub-part labels without a parent number
     * (e.g. ["e", "e", "7e"] or ["7d", "e", "e"]), resolve them deterministically against the
     * adjacent numbered question instead of dropping them into unmapped fallback "Q1".
     */
    static resolveBareSubQuestionInheritance(sortedResults: PageMap[]): PageMap[] {
        if (!Array.isArray(sortedResults) || sortedResults.length < 2) return sortedResults;

        const extractBareSubPart = (raw: string): string | null => {
            const trimmed = String(raw || '').trim();
            const m = trimmed.match(/^\(?([a-z]|[a-z][ivx]{1,3}|[ivx]{1,3})\)?$/i);
            return m ? m[1].toLowerCase() : null;
        };

        const isPageBareSubPartOnly = (page: PageMap): string | null => {
            if (!page || page.category === 'metadata' || page.category === 'frontPage' || page.category === 'markScheme') {
                return null;
            }
            if (!Array.isArray(page.questions) || page.questions.length !== 1) return null;
            const q = page.questions[0];
            if (!q || (Array.isArray(q.subQuestions) && q.subQuestions.length > 0)) return null;
            return extractBareSubPart(q.questionNumber);
        };

        const findMatchingNumberedBase = (page: PageMap, targetPart: string): string | null => {
            if (!page || page.category === 'metadata' || page.category === 'frontPage' || page.category === 'markScheme') {
                return null;
            }
            const targetLower = targetPart.toLowerCase();
            for (const q of page.questions || []) {
                const base = String(q.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
                if (!/^\d+$/.test(base)) continue;
                const subs = Array.isArray(q.subQuestions) ? q.subQuestions : [];
                if (subs.some(s => String(s || '').trim().replace(/[()\s]/g, '').toLowerCase() === targetLower)) {
                    return base;
                }
                const expectedFlat = combineQuestionAndPart(base, targetLower).toLowerCase();
                if ((page.flatQuestions || []).some(f => String(f || '').trim().toLowerCase() === expectedFlat)) {
                    return base;
                }
            }
            return null;
        };

        const findLastNumberedBase = (page: PageMap): string | null => {
            if (!page || page.category === 'metadata' || page.category === 'frontPage' || page.category === 'markScheme') {
                return null;
            }
            for (let k = (page.questions || []).length - 1; k >= 0; k--) {
                const base = String(page.questions[k]?.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
                if (/^\d+$/.test(base)) return base;
            }
            return null;
        };

        // Pass 1 (Forward lookahead): e.g. [e, e, 7e] -> [7e, 7e, 7e]
        let i = 0;
        while (i < sortedResults.length) {
            const targetPart = isPageBareSubPartOnly(sortedResults[i]);
            if (!targetPart || sortedResults[i].isStandaloneNewAnswer) {
                i++;
                continue;
            }
            const segKey = sortedResults[i].sourceDocumentKey;
            let end = i;
            while (
                end + 1 < sortedResults.length &&
                !sortedResults[end + 1].isStandaloneNewAnswer &&
                !(segKey && sortedResults[end + 1].sourceDocumentKey && sortedResults[end + 1].sourceDocumentKey !== segKey) &&
                isPageBareSubPartOnly(sortedResults[end + 1]) === targetPart
            ) {
                end++;
            }
            const sameDocNext =
                end + 1 < sortedResults.length &&
                !(segKey && sortedResults[end + 1].sourceDocumentKey && sortedResults[end + 1].sourceDocumentKey !== segKey);
            if (sameDocNext) {
                const matchedBase = findMatchingNumberedBase(sortedResults[end + 1], targetPart);
                if (matchedBase) {
                    for (let j = i; j <= end; j++) {
                        sortedResults[j].questions = [{ questionNumber: matchedBase, subQuestions: [targetPart] }];
                        sortedResults[j].flatQuestions = [combineQuestionAndPart(matchedBase, targetPart)];
                        console.log(
                            `   🔗 [MAPPER BARE-SUB-BACKFILL] Global[${sortedResults[j].pageIndex}] ("${targetPart}") -> "${combineQuestionAndPart(matchedBase, targetPart)}" from Global[${sortedResults[end + 1].pageIndex}]`
                        );
                    }
                }
            }
            i = end + 1;
        }

        // Pass 2 (Backward lookbehind): e.g. [7d, e, e] -> [7d, 7e, 7e]
        for (let idx = 1; idx < sortedResults.length; idx++) {
            const curr = sortedResults[idx];
            if (curr.isStandaloneNewAnswer) continue;
            if (
                curr.sourceDocumentKey &&
                sortedResults[idx - 1].sourceDocumentKey &&
                curr.sourceDocumentKey !== sortedResults[idx - 1].sourceDocumentKey
            ) {
                continue;
            }
            const targetPart = isPageBareSubPartOnly(curr);
            if (!targetPart) continue;
            const prevBase = findLastNumberedBase(sortedResults[idx - 1]);
            if (prevBase) {
                curr.questions = [{ questionNumber: prevBase, subQuestions: [targetPart] }];
                curr.flatQuestions = [combineQuestionAndPart(prevBase, targetPart)];
                console.log(
                    `   🔗 [MAPPER BARE-SUB-BACKFILL] Global[${curr.pageIndex}] ("${targetPart}") -> "${combineQuestionAndPart(prevBase, targetPart)}" from Global[${sortedResults[idx - 1].pageIndex}]`
                );
            }
        }

        return sortedResults;
    }

    /**
     * 🛡️ CONTINUATION PAGE INHERITANCE (Multi-Page Booklet Answers):
     * In GCSE/A-Level answer booklets (especially English Language/Literature), a question starts on Page N
     * with a printed question number (e.g. "3" or "4"), followed by 1–3 lined continuation pages (Page N+1, N+2)
     * that contain student handwriting (category === 'questionAnswer') but NO printed question number header.
     * However, if the Mapper flags `isStandaloneNewAnswer: true` (e.g. loose-leaf page with a fresh name/teacher
     * header and a brand-new essay on an unseen poem), do NOT merge it into the previous question.
     */
    static applyContinuationInheritance(sortedResults: PageMap[]): PageMap[] {
        for (let i = 1; i < sortedResults.length; i++) {
            const current = sortedResults[i];
            const prev = sortedResults[i - 1];
            const crossesDocumentBoundary = Boolean(
                current.sourceDocumentKey &&
                prev.sourceDocumentKey &&
                current.sourceDocumentKey !== prev.sourceDocumentKey
            );
            const crossesBlankQpToAnswer =
                current.category === 'questionAnswer' &&
                (prev.category === 'questionOnly' || prev.pageRole === 'blank_qp');
            if (crossesDocumentBoundary || crossesBlankQpToAnswer) continue;
            if (
                current.category === 'questionAnswer' &&
                !current.isStandaloneNewAnswer &&
                (!current.questions || current.questions.length === 0) &&
                prev.questions &&
                prev.questions.length > 0
            ) {
                const lastPrevQ = prev.questions[prev.questions.length - 1];
                const inheritedBaseQ = String(lastPrevQ.questionNumber || '').replace(/[^0-9]/g, '') || lastPrevQ.questionNumber;
                if (inheritedBaseQ) {
                    current.questions = [{ questionNumber: inheritedBaseQ }];
                    current.flatQuestions = [inheritedBaseQ];
                    console.log(
                        `   🔗 [MAPPER CONTINUATION] Global[${current.pageIndex}] (unnumbered questionAnswer page) inherited Q${inheritedBaseQ} from Global[${prev.pageIndex}]`
                    );
                }
            }
        }
        return sortedResults;
    }

    /**
     * 🛡️ BUCKET-OVERLAP CONTINUATION RECONCILIATION:
     * When adjacent 10-page Mapper buckets overlap on handwritten loose-answer pages and disagree on a
     * single question label (e.g. Batch 4 reads "12e" on Global[32..33] while Batch 5 misreads the
     * margin digit as "2e" on Global[32..34]), propagate the canonical label ("12e") to the losing
     * bucket's overlap pages and its contiguous continuation pages so page 3 of an essay is never
     * orphaned under a phantom label ("2e").
     */
    static reconcileBucketOverlaps(
        allBucketResults: PageMap[][],
        markingScopeLabel?: string
    ): void {
        if (!Array.isArray(allBucketResults) || allBucketResults.length < 2) return;

        const scopeTokens = new Set<string>(
            String(markingScopeLabel || '')
                .toLowerCase()
                .match(/\b\d+[a-z]*(?:\([a-z0-9]+\))?\b/gi) || []
        );

        const matchesScope = (label: string): boolean => {
            if (scopeTokens.size === 0) return false;
            const norm = label.trim().toLowerCase();
            if (scopeTokens.has(norm)) return true;
            const base = norm.replace(/[^0-9].*$/, '');
            return Boolean(base && scopeTokens.has(base));
        };

        const toStructuredQuestion = (label: string): { questionNumber: string; subQuestions?: string[] } => {
            const cleaned = label.trim().replace(/^0+(?=\d)/, '');
            const m = cleaned.match(/^(\d+)([a-z]+.*)?$/i);
            if (!m) return { questionNumber: cleaned };
            return m[2] ? { questionNumber: m[1], subQuestions: [m[2]] } : { questionNumber: m[1] };
        };

        const parseBaseAndPart = (label: string): { base: string; part: string } | null => {
            const cleaned = String(label || '').trim().replace(/^0+(?=\d)/, '');
            const m = cleaned.match(/^(\d+)([a-z][a-z0-9]*|\.\d+[a-z0-9]*)?$/i);
            if (!m) return null;
            return { base: m[1], part: (m[2] || '').toLowerCase() };
        };

        const bucketHasEarlierOpeningForBase = (
            bucket: PageMap[],
            base: string,
            beforePageIndex: number
        ): boolean => {
            for (const p of bucket) {
                if (p.pageIndex >= beforePageIndex) continue;
                if (p.category === 'metadata' || p.category === 'frontPage' || p.category === 'markScheme') continue;
                const matchesQ = (p.questions || []).some(q => {
                    const qb = String(q?.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
                    return qb === base;
                });
                if (matchesQ) return true;
            }
            return false;
        };

        const getSingleBaseOnPage = (page: PageMap): string | null => {
            if (!page || !Array.isArray(page.questions) || page.questions.length === 0) return null;
            const bases = new Set<string>();
            for (const q of page.questions) {
                const qb = String(q?.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
                if (!/^\d+$/.test(qb)) return null;
                bases.add(qb);
            }
            return bases.size === 1 ? Array.from(bases)[0] : null;
        };

        const pageStartsOpeningSubPart = (page: PageMap): boolean => {
            const firstQ = page.questions?.[0];
            const firstSub = String(firstQ?.subQuestions?.[0] || '').trim().replace(/[().\s]/g, '').toLowerCase();
            return firstSub === 'a' || firstSub === 'ai';
        };

        const remapPageBase = (page: PageMap, oldBase: string, newBase: string): boolean => {
            if (!page || !Array.isArray(page.questions)) return false;
            let didChange = false;
            const nextQuestions = page.questions.map(q => {
                const qb = String(q?.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
                if (qb === oldBase) {
                    didChange = true;
                    return { ...q, questionNumber: newBase };
                }
                return q;
            });
            if (!didChange) return false;
            page.questions = nextQuestions;
            const nextFlat: string[] = [];
            for (const q of nextQuestions) {
                const base = String(q.questionNumber || '').trim();
                const subs = Array.isArray(q.subQuestions) ? q.subQuestions : [];
                if (subs.length > 0) {
                    for (const sq of subs) {
                        nextFlat.push(combineQuestionAndPart(base, String(sq)));
                    }
                } else if (base) {
                    nextFlat.push(base);
                }
            }
            page.flatQuestions = nextFlat;
            return true;
        };

        const remapPage = (page: PageMap, canonicalLabel: string) => {
            page.flatQuestions = [canonicalLabel];
            page.questions = [toStructuredQuestion(canonicalLabel)];
        };

        for (let b = 1; b < allBucketResults.length; b++) {
            const prevBucket = allBucketResults[b - 1];
            const currBucket = allBucketResults[b];
            const prevByPage = new Map<number, PageMap>();
            prevBucket.forEach(p => prevByPage.set(p.pageIndex, p));

            for (let idx = 0; idx < currBucket.length; idx++) {
                const currPage = currBucket[idx];
                const prevPage = prevByPage.get(currPage.pageIndex);
                if (!prevPage) continue;

                const prevFlat = prevPage.flatQuestions || [];
                const currFlat = currPage.flatQuestions || [];
                if (prevFlat.length !== 1 || currFlat.length !== 1) continue;

                const prevLabel = prevFlat[0];
                const currLabel = currFlat[0];
                if (!prevLabel || !currLabel || prevLabel.toLowerCase() === currLabel.toLowerCase()) continue;

                // Only reconcile when at least one side is student work (questionAnswer)
                if (prevPage.category !== 'questionAnswer' && currPage.category !== 'questionAnswer') continue;

                const prevLower = prevLabel.toLowerCase();
                const currLower = currLabel.toLowerCase();
                const isDigitDropVariant =
                    (prevLower.endsWith(currLower) && prevLower.length > currLower.length) ||
                    (currLower.endsWith(prevLower) && currLower.length > prevLower.length);
                const prevInScope = matchesScope(prevLabel);
                const currInScope = matchesScope(currLabel);
                const hasScopeDisambiguation = prevInScope !== currInScope;

                if (isDigitDropVariant || hasScopeDisambiguation) {
                    let canonicalLabel: string;
                    let loserBucket: PageMap[];
                    let loserStartIdx: number;
                    let loserLabel: string;
                    let stepDir: 1 | -1;

                    if (hasScopeDisambiguation ? prevInScope : prevLabel.length >= currLabel.length) {
                        canonicalLabel = prevLabel;
                        loserBucket = currBucket;
                        loserStartIdx = idx;
                        loserLabel = currLabel;
                        stepDir = 1;
                    } else {
                        canonicalLabel = currLabel;
                        loserBucket = prevBucket;
                        loserStartIdx = prevBucket.findIndex(p => p.pageIndex === prevPage.pageIndex);
                        loserLabel = prevLabel;
                        stepDir = -1;
                    }

                    // Remap the overlap page + contiguous continuation pages carrying the exact same misread label
                    let remappedCount = 0;
                    for (
                        let k = loserStartIdx;
                        k >= 0 && k < loserBucket.length;
                        k += stepDir
                    ) {
                        const p = loserBucket[k];
                        const pf = p.flatQuestions || [];
                        if (pf.length === 1 && pf[0].toLowerCase() === loserLabel.toLowerCase()) {
                            remapPage(p, canonicalLabel);
                            remappedCount++;
                        } else {
                            break;
                        }
                    }

                    if (remappedCount > 0) {
                        console.log(
                            `   🔗 [MAPPER OVERLAP-RECONCILE] Remapped "${loserLabel}" -> "${canonicalLabel}" across ${remappedCount} contiguous page(s) starting at Global[${currPage.pageIndex}]`
                        );
                    }
                    continue;
                }

                // Sliding-window parent authority conflict (e.g. Bucket 1 saw Q7a,7b -> 7c,7d while
                // Bucket 2 started blind at (c) and guessed 6c,6d,6e,6e before Q8).
                const prevParsed = parseBaseAndPart(prevLabel);
                const currParsed = parseBaseAndPart(currLabel);
                const isSameSubPartBaseConflict = Boolean(
                    prevParsed &&
                    currParsed &&
                    prevParsed.part &&
                    currParsed.part &&
                    prevParsed.part === currParsed.part &&
                    prevParsed.base !== currParsed.base
                );
                if (!isSameSubPartBaseConflict || !prevParsed || !currParsed) continue;

                const prevHasOpening = bucketHasEarlierOpeningForBase(prevBucket, prevParsed.base, currPage.pageIndex);
                const currHasOpening = bucketHasEarlierOpeningForBase(currBucket, currParsed.base, currPage.pageIndex);

                let canonicalBase: string;
                let loserBase: string;
                let loserBucket: PageMap[];
                let loserStartIdx: number;
                let stepDir: 1 | -1;

                if (currHasOpening && !prevHasOpening) {
                    canonicalBase = currParsed.base;
                    loserBase = prevParsed.base;
                    loserBucket = prevBucket;
                    loserStartIdx = prevBucket.findIndex(p => p.pageIndex === prevPage.pageIndex);
                    stepDir = -1;
                } else {
                    canonicalBase = prevParsed.base;
                    loserBase = currParsed.base;
                    loserBucket = currBucket;
                    loserStartIdx = idx;
                    stepDir = 1;
                }

                let remappedCount = 0;
                for (let k = loserStartIdx; k >= 0 && k < loserBucket.length; k += stepDir) {
                    const p = loserBucket[k];
                    if (p.category !== 'questionAnswer' && p.category !== 'questionOnly') break;
                    if (getSingleBaseOnPage(p) !== loserBase) break;
                    if (stepDir === 1 && k > loserStartIdx && currParsed.part !== 'a' && pageStartsOpeningSubPart(p)) {
                        break;
                    }
                    if (remapPageBase(p, loserBase, canonicalBase)) {
                        remappedCount++;
                    }
                }

                if (remappedCount > 0) {
                    console.log(
                        `   🔗 [MAPPER OVERLAP-BASE-RECONCILE] Remapped base "${loserBase}*" -> "${canonicalBase}*" across ${remappedCount} contiguous page(s) starting at Global[${currPage.pageIndex}]`
                    );
                }
            }
        }
    }

    /**
     * Builds canonical `PageMap[]` from text-only digital PDF mapper output combined with
     * Pre-Flight `geometryResults`, including base-question handwriting continuity promotion:
     * if ANY page of base question Q has `has_handwriting === true`, ALL pages of Q are promoted
     * to `'questionAnswer'` so trailing tick/diagram pages (e.g. Q2 Page 10) are never skipped.
     */
    static buildDigitalPageMapsFromTextResult(params: {
        pagesQuestionLists: string[][];
        pageIndices: number[];
        geometryResults: Array<{
            is_cover_page?: boolean;
            is_reference_insert?: boolean;
            has_handwriting?: boolean;
            has_printed_questions?: boolean;
        } | null | undefined>;
        pageTexts?: Array<{ pageIndex: number; text: string }>;
    }): PageMap[] {
        const { pagesQuestionLists, pageIndices, geometryResults, pageTexts } = params;
        const cleanQStr = (s: string) => String(s || '').trim().replace(/^0+(?=\d)/, '');
        const isSentinelQ = (s: string) => {
            const lower = s.trim().toLowerCase();
            return !lower || lower === 'none' || lower === 'null' || lower === 'undefined' || lower === 'n/a' || lower === 'unknown' || lower === 'unnumbered';
        };

        const maps: PageMap[] = pageIndices.map((pageIndex, i) => {
            const rawList = Array.isArray(pagesQuestionLists[i]) ? pagesQuestionLists[i] : [];
            const structuredQuestions: PageMap['questions'] = [];
            const flatQuestions: string[] = [];

            for (const rawQ of rawList) {
                const cleaned = cleanQStr(String(rawQ || ''));
                if (isSentinelQ(cleaned)) continue;
                const match = cleaned.match(/^(\d+)([a-z]*.*)/i);
                if (match) {
                    const base = cleanQStr(match[1]);
                    const part = match[2];
                    const existing = structuredQuestions.find((sq) => sq.questionNumber === base);
                    if (existing) {
                        if (part && !existing.subQuestions?.includes(part)) {
                            existing.subQuestions = [...(existing.subQuestions || []), part];
                        }
                    } else {
                        structuredQuestions.push({
                            questionNumber: base,
                            ...(part ? { subQuestions: [part] } : {}),
                        });
                    }
                } else {
                    structuredQuestions.push({ questionNumber: cleaned });
                }
                if (!flatQuestions.includes(cleaned)) flatQuestions.push(cleaned);
            }

            const geo = geometryResults[i];
            let category: PageMap['category'];
            if (geo?.is_cover_page === true && flatQuestions.length === 0) {
                category = 'frontPage';
            } else if (geo?.is_reference_insert === true) {
                category = 'metadata';
            } else if (flatQuestions.length === 0 && !geo?.has_handwriting) {
                category = 'metadata';
            } else if (geo?.has_handwriting === true) {
                category = 'questionAnswer';
            } else {
                category = 'questionOnly';
            }

            return {
                pageIndex,
                questions: structuredQuestions,
                category,
                flatQuestions,
            };
        });

        // Sandwiched same-question page inheritance:
        // If a non-blank-filler page mapped to [] sits between two pages sharing the same base question
        // (e.g. Q6 p26 -> Q6.6 raster-diagram p27 -> Q6 p28), inherit that base question instead of dropping it as metadata.
        const BLANK_FILLER_REGEX = /there\s+are\s+no\s+questions\s+printed|blank\s+page|do\s+not\s+write\s+on\s+this\s+page/i;
        const getBaseNums = (m: PageMap): Set<string> => {
            const set = new Set<string>();
            for (const q of m.questions) {
                const base = cleanQStr(q.questionNumber).match(/^(\d+)/)?.[1];
                if (base) set.add(base);
            }
            return set;
        };

        for (let i = 1; i < maps.length - 1; i++) {
            const curr = maps[i];
            const geo = geometryResults[i];
            if (curr.flatQuestions.length > 0) continue;
            if (geo?.is_cover_page || geo?.is_reference_insert) continue;

            const rawPageText = String(pageTexts?.[i]?.text || '').trim();
            if (rawPageText && BLANK_FILLER_REGEX.test(rawPageText) && rawPageText.replace(/\s+/g, '').length < 180) {
                continue;
            }

            let prevIdx = -1;
            for (let p = i - 1; p >= 0; p--) {
                if (geometryResults[p]?.is_cover_page || geometryResults[p]?.is_reference_insert) break;
                if (maps[p].flatQuestions.length > 0) {
                    prevIdx = p;
                    break;
                }
            }
            let nextIdx = -1;
            for (let n = i + 1; n < maps.length; n++) {
                if (geometryResults[n]?.is_cover_page || geometryResults[n]?.is_reference_insert) break;
                if (maps[n].flatQuestions.length > 0) {
                    nextIdx = n;
                    break;
                }
            }
            if (prevIdx < 0 || nextIdx < 0) continue;

            const prevBases = getBaseNums(maps[prevIdx]);
            const nextBases = getBaseNums(maps[nextIdx]);
            let sharedBase: string | undefined;
            for (const b of prevBases) {
                if (nextBases.has(b)) {
                    sharedBase = b;
                    break;
                }
            }
            if (sharedBase) {
                curr.questions = [{ questionNumber: sharedBase }];
                curr.flatQuestions = [sharedBase];
                curr.category = geo?.has_handwriting === true ? 'questionAnswer' : 'questionOnly';
            }
        }

        // Choice-box answer pages (e.g. "Indicate which question you are answering... Question 13 / Question 14")
        // and contiguous lined essay continuation sheets (including sandwiched blank-looking pages like p25).
        const CHOICE_BOX_RE =
            /indicate\s+which\s+question\s+you\s+are\s+answering|chosen\s+question\s+number|circle\s+the\s+number\s+of\s+the\s+question|write\s+the\s+question\s+number\s+in\s+the\s+box|answer\s+(?:only\s+)?one\s+question\s+from\s+this\s+section/i;
        for (let i = 0; i < maps.length; i++) {
            const curr = maps[i];
            const geo = geometryResults[i];
            if (geo?.is_cover_page || geo?.is_reference_insert) continue;
            const rawPageText = String(pageTexts?.[i]?.text || '').trim();
            if (!rawPageText || !CHOICE_BOX_RE.test(rawPageText)) continue;
            const candidates = detectChoiceBoxCandidateQuestions(rawPageText);
            if (curr.flatQuestions.length === 0) {
                let targetBases = candidates;
                if (targetBases.length === 0) {
                    for (let p = i - 1; p >= 0; p--) {
                        if (geometryResults[p]?.is_cover_page || geometryResults[p]?.is_reference_insert) break;
                        const prevBases = Array.from(getBaseNums(maps[p]));
                        if (prevBases.length > 0) {
                            targetBases = prevBases;
                            break;
                        }
                    }
                }
                if (targetBases.length > 0) {
                    curr.questions = targetBases.map((b) => ({ questionNumber: b }));
                    curr.flatQuestions = [...targetBases];
                }
            }
            if (curr.flatQuestions.length > 0) {
                (curr as any).isChoiceBoxPage = true;
                if (geo?.has_handwriting === true) {
                    curr.category = 'questionAnswer';
                }
            }
        }

        for (let i = 1; i < maps.length; i++) {
            const curr = maps[i];
            const prev = maps[i - 1];
            const geo = geometryResults[i];
            if (curr.flatQuestions.length > 0) continue;
            if (geo?.is_cover_page || geo?.is_reference_insert) continue;
            const rawPageText = String(pageTexts?.[i]?.text || '').trim();
            if (rawPageText && BLANK_FILLER_REGEX.test(rawPageText) && rawPageText.replace(/\s+/g, '').length < 180) {
                continue;
            }
            const prevIsEssayOrChoice =
                prev.category === 'questionAnswer' &&
                (Boolean((prev as any).isChoiceBoxPage) || getBaseNums(prev).size === 1 || getBaseNums(prev).size === 2);
            if (!prevIsEssayOrChoice) continue;

            const hasSandwichedLaterHandwriting = (() => {
                for (let j = i + 1; j < Math.min(maps.length, i + 3); j++) {
                    if (geometryResults[j]?.is_cover_page || geometryResults[j]?.is_reference_insert) break;
                    if (maps[j].flatQuestions.length > 0 && !Boolean((maps[j] as any).isChoiceBoxPage)) break;
                    if (geometryResults[j]?.has_handwriting === true) return true;
                }
                return false;
            })();

            if (geo?.has_handwriting === true || hasSandwichedLaterHandwriting) {
                curr.questions = prev.questions.map((q) => ({ questionNumber: q.questionNumber }));
                curr.flatQuestions = [...prev.flatQuestions];
                curr.category = 'questionAnswer';
                if ((prev as any).isChoiceBoxPage) {
                    (curr as any).isChoiceBoxPage = true;
                }
            }
        }

        // Resolve any bare sub-question labels (e.g. [e, e, 7e] or [7d, e, e]) before handwriting continuity promotion.
        ClassificationMapper.resolveBareSubQuestionInheritance(maps);

        // Base-question handwriting continuity promotion:
        // If ANY page belonging to base question Q has handwriting, promote ALL pages of Q to `questionAnswer`.
        const attemptedBases = new Set<string>();
        for (const m of maps) {
            if (m.category !== 'questionAnswer') continue;
            for (const q of m.questions) {
                const base = cleanQStr(q.questionNumber).match(/^(\d+)/)?.[1];
                if (base) attemptedBases.add(base);
            }
        }
        if (attemptedBases.size > 0) {
            for (const m of maps) {
                if (m.category !== 'questionOnly') continue;
                const sharesAttemptedBase = m.questions.some((q) => {
                    const base = cleanQStr(q.questionNumber).match(/^(\d+)/)?.[1];
                    return Boolean(base && attemptedBases.has(base));
                });
                if (sharesAttemptedBase) {
                    m.category = 'questionAnswer';
                }
            }
        }

        return maps;
    }

    /**
     * Text-only Fast Mapper for born-digital PDFs (`IntakePdfArtifact.isDigitalTextRich === true`).
     * Replaces multi-batch Vision mapping (~$0.0192 on 32p) with a single `images: []` Lite call (~$0.0010).
     * Returns `null` on any error or page-count mismatch so Stage 2 transparently falls back to Vision.
     */
    static async mapDigitalPdfPages(params: {
        pageTexts: Array<{ pageIndex: number; text: string }>;
        geometryResults: Array<{
            is_cover_page?: boolean;
            is_reference_insert?: boolean;
            has_handwriting?: boolean;
            has_printed_questions?: boolean;
        } | null | undefined>;
        tracker?: UsageTracker;
        markingScopeLabel?: string;
    }): Promise<PageMap[] | null> {
        const { pageTexts, geometryResults, tracker, markingScopeLabel } = params;
        if (!Array.isArray(pageTexts) || pageTexts.length === 0) return null;
        if (!Array.isArray(geometryResults) || geometryResults.length !== pageTexts.length) return null;

        const startTime = Date.now();
        const MAX_CHARS_PER_PAGE = 2400;
        const pageBlock = pageTexts
            .map((p, idx) => {
                const compact = compactDigitalPdfPageText(String(p.text || ''))
                    .slice(0, MAX_CHARS_PER_PAGE);
                return `[P${idx}] ${compact || '(empty)'}`;
            })
            .join('\n\n');

        const scopeLine = markingScopeLabel?.trim()
            ? `\nStudent scope hint (disambiguation only): ${markingScopeLabel.trim()}`
            : '';

        const systemPrompt = `You map printed exam paper pages to their question/sub-question labels.
Return ONLY valid JSON: {"p":[[],["1.1","1.2"],...]}
Rules:
- "p" MUST have EXACTLY ${pageTexts.length} arrays (one per page [P0]..[P${pageTexts.length - 1}] in exact order).
- List every printed question/sub-question label starting or continued on that page.
- Normalize leading zeros: "01.1" -> "1.1", "03.2" -> "3.2", "Question 4 (a)" -> "4a", "Question 4 (a)(i)" -> "4ai".
- Cover pages, instructions, blank pages, formula sheets, and end pages -> [].
- MCQ option letters A, B, C, D (including 4-panel diagram MCQs) are NEVER sub-questions ("6a"–"6d"); output only ["6"].
- Blank lined optional-choice answer pages (e.g. "Indicate which question you are answering... Question 8 / Question 9 / Question 10") with NO student answer text -> output [].
- Blank lined continuation pages -> [].
- Unheaded continuation pages immediately following an essay/answer (in ANY language or script, even without a repeated question number or starting mid-sentence) inherit the active question number from the preceding page.
- Continuation pages showing only sub-parts like "(b)" or "(c)" or "(d)" or "(e)" inherit the preceding page's base question number.
- Never invent labels that are not supported by the page text.${scopeLine}`;

        try {
            const response = await ModelProvider.callGeminiChat(
                systemPrompt,
                `Map these ${pageTexts.length} exam PDF pages:\n\n${pageBlock}`,
                [],
                'lite',
                true,
                tracker,
                'mapper'
            );

            const cleaned = String(response.content || '')
                .replace(/```json\s*/gi, '')
                .replace(/```\s*/g, '')
                .trim();

            let parsed: any;
            try {
                parsed = JSON.parse(cleaned);
            } catch {
                const s = cleaned.indexOf('{');
                const e = cleaned.lastIndexOf('}');
                if (s >= 0 && e > s) {
                    parsed = JSON.parse(cleaned.slice(s, e + 1).replace(/,\s*([}\]])/g, '$1'));
                } else {
                    return null;
                }
            }

            const pArr: any = parsed?.p;
            if (!Array.isArray(pArr) || pArr.length !== pageTexts.length) {
                console.warn(
                    `⚠️ [FAST-DIGITAL-MAPPER] Page-count mismatch (got ${Array.isArray(pArr) ? pArr.length : 'non-array'}, expected ${pageTexts.length}) — falling back to Vision mapper.`
                );
                return null;
            }

            const pagesQuestionLists: string[][] = pArr.map((entry: any) =>
                Array.isArray(entry) ? entry.map((x: any) => String(x ?? '').trim()).filter(Boolean) : []
            );

            const maps = this.buildDigitalPageMapsFromTextResult({
                pagesQuestionLists,
                pageIndices: pageTexts.map((p) => p.pageIndex),
                geometryResults,
                pageTexts,
            });

            const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
            console.log(
                `⚡ [FAST-DIGITAL-MAPPER] Mapped ${pageTexts.length} born-digital PDF page(s) via text-only Lite (0 Vision tokens) in ${durationSec}s.`
            );
            return maps;
        } catch (err) {
            console.warn(
                '⚠️ [FAST-DIGITAL-MAPPER] Text-only mapping failed; falling back to Vision mapper:',
                err instanceof Error ? err.message : String(err)
            );
            return null;
        }
    }
}
