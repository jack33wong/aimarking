import { MarkingInputs } from '../../../types/marking.js';

/**
 * MarkingPromptAdapter
 * 
 * A common adapter service that handles the transformation between 
 * Physical IDs/Indices and task-relative Prompt IDs/Indices.
 * 
 * Design Principles:
 * 1. Physical-First Backend: All internal logic uses Absolute Physical IDs (p15_...).
 * 2. Clean Relative Prompt: AI sees only relative IDs (p0_, p1_...) within a single task.
 * 3. Bidirectional Mapping: Handled via the task's sourceImageIndices mapping.
 */
export class MarkingPromptAdapter {
    /**
     * Prepares inputs for the AI prompt by converting everything to a task-relative state.
     * 
     * @param inputs - Raw marking inputs from the orchestrator
     * @returns Mapped relative IDs and filtered constraints
     */
    static prepareRelativePrompt(inputs: MarkingInputs) {
        const { sourceImageIndices, subQuestionPageMap, questionNumber, processedImage } = inputs;
        const baseQNum = String(questionNumber);

        // Map Physical Page Index -> Task-Relative Index (0, 1, 2...)
        const physicalToRelative: Record<number, number> = {};
        sourceImageIndices?.forEach((abs, rel) => {
            physicalToRelative[abs] = rel;
        });

        // 1. Filter and Map Sub-Question Constraints
        // We only include sub-questions relevant to the current task (e.g. Q12a, Q12b)
        const filteredSubQuestionPageMap: Record<string, number | number[]> = {};
        if (subQuestionPageMap && sourceImageIndices) {
            Object.entries(subQuestionPageMap).forEach(([label, absPages]) => {
                // [FIX]: Use strict matching to prevent "1" matching "11", "19"
                // Check if label is exactly baseQNum OR a sub-question of it (e.g. "1a", "8.1")
                const normLabel = label.trim().replace(/^0+(?=\d)/, '');
                const isExactMatch = normLabel === baseQNum;
                const isSubOfCurrent = normLabel.startsWith(baseQNum) && isNaN(Number(normLabel.charAt(baseQNum.length)));

                if (isExactMatch || isSubOfCurrent) {
                    const absArray = Array.isArray(absPages) ? absPages : [absPages];
                    // [FIX]: Skip pages that aren't in the current task's scope
                    const relPages = absArray
                        .filter(abs => abs in physicalToRelative)
                        .map(abs => physicalToRelative[abs])
                        .sort((a, b) => a - b);

                    if (relPages.length > 0) {
                        filteredSubQuestionPageMap[normLabel] = relPages.length === 1 ? relPages[0] : relPages;
                    }
                }
            });
        }

        // 2. Map OCR Block IDs to Relative
        // (p15_ocr_1 -> p0_ocr_1)
        const promptBlocks = ((processedImage as any)?.rawOcrBlocks || []).map((b: any) => ({
            ...b,
            id: b.id.replace(/^p\d+_/, `p${physicalToRelative[b.pageIndex] ?? 0}_`)
        }));

        // 3. Map Student Work IDs to Relative
        // (p15_q15_line_1 -> p0_q15_line_1)
        const promptStudentWork = (processedImage as any)?.classificationStudentWork ?
            (processedImage as any).classificationStudentWork.replace(/p(\d+)_/g, (match: string, pIdxStr: string) => {
                const pIdx = parseInt(pIdxStr, 10);
                const relIdx = physicalToRelative[pIdx] ?? 0;
                return `p${relIdx}_`;
            }) : (processedImage as any)?.classificationStudentWork;

        const questionTextCorpus = (inputs as any)?.questionTextCorpus || (processedImage as any)?.questionTextCorpus || '';
        const compactedBlocks = process.env.DISABLE_OCR_QT_COMPACTION === 'true'
            ? promptBlocks
            : MarkingPromptAdapter.compactPromptBlocksForWire(promptBlocks, questionTextCorpus, promptStudentWork || '');

        return {
            filteredSubQuestionPageMap,
            promptBlocks: compactedBlocks,
            promptStudentWork
        };
    }

    /**
     * Replaces verbose printed question headers/stems in wire `RAW OCR BLOCKS` with compact `[QT ...]` dividers
     * while keeping `sanitizedBlocks` untouched in memory for `AnnotationLinker` coordinate resolution.
     * - Preserves `[pX_ocr_Y]: "[QT Q1ai (2)]"` on printed header blocks so sub-question spatial fences
     *   and `not_attempted` anchors remain 100% intact in ~3 tokens instead of 25-40 tokens.
     * - Preserves all handwritten blocks, table cells (`\hline`/`&`), MCQ option rows (`A ...`..`H ...`),
     *   and standalone mark allocations (`(2)`, `[3 marks]`).
     * - Drops pure printed stem continuation lines that duplicate `## QUESTION TEXT`.
     */
    static compactPromptBlocksForWire(
        blocks: any[],
        questionTextCorpus: string = '',
        studentWorkText: string = ''
    ): any[] {
        if (!Array.isArray(blocks) || blocks.length === 0) return blocks;

        const normAlphaNum = (s: string) =>
            String(s || '')
                .replace(/\[PRINTED_INSTRUCTION(?:\s*\[[^\]]+\])?\]/gi, '')
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, ' ')
                .trim();

        const normCorpus = normAlphaNum(questionTextCorpus);
        const normStudent = normAlphaNum(studentWorkText);

        const isMcqOptionRow = (raw: string): boolean =>
            /^(?:\\square\s*|☐\s*|\[\s*\]\s*)?\(?\s*[A-H]\s*\)?(?:[.):\s])\s*\S/.test(raw.trim());

        const isTableOrGridBlock = (raw: string): boolean =>
            /\\begin\{tabular|\\hline|&/.test(raw);

        const isStandaloneMarkTag = (raw: string): boolean =>
            /^\(?\s*\d{1,2}\s*(?:marks?)?\s*\)?$|^\[?\s*\d{1,2}\s*marks?\s*\]?$/i.test(raw.trim());

        const extractTrailingMarkBadge = (raw: string): string => {
            const cleaned = raw.replace(/\[PRINTED_INSTRUCTION(?:\s*\[[^\]]+\])?\]/gi, '').trim();
            const m = cleaned.match(/(\(\d{1,2}\)|\[\d{1,2}\s*marks?\])\s*$/i);
            return m ? ` ${m[1]}` : '';
        };

        const out: any[] = [];
        for (const b of blocks) {
            const rawText = String(b?.text || '').trim();
            if (!rawText) continue;

            // 1. Printed Instruction / Sub-question Landmark Block -> Compact `[QT Q...]` divider
            //    ONLY when `questionTextCorpus` already covers this printed sentence! If Classification
            //    used slim non-DB question summaries, keep the full printed OCR block so Marking never loses wording.
            const instrMatch = rawText.match(/\[PRINTED_INSTRUCTION(?:\s*\[(Q[^\]]+)\])?\]/i);
            if (instrMatch) {
                const qTag = instrMatch[1] ? ` ${instrMatch[1]}` : '';
                const stripped = rawText.replace(/\[PRINTED_INSTRUCTION(?:\s*\[[^\]]+\])?\]/gi, '').trim();
                const normStripped = normAlphaNum(stripped);
                const strippedWords = normStripped ? normStripped.split(/\s+/).filter(w => w.length >= 2) : [];
                const coveredByCorpus =
                    strippedWords.length === 0 ||
                    (normCorpus.length >= 15 &&
                        (normCorpus.includes(normStripped) ||
                            strippedWords.filter(w => normCorpus.includes(w)).length / strippedWords.length >= 0.6));

                const hasDerivationOperator = /=|\\(?:frac|dfrac|int|sqrt|sum|lim|sin|cos|tan|ln|log|cdot|times)\b/.test(stripped);
                const stripLatexCmdsForMatch = (s: string) =>
                    normAlphaNum(
                        String(s || '').replace(/\\(?:frac|dfrac|tfrac|left|right|cdot|times)\b/g, ' ')
                    );
                const normStrippedMath = stripLatexCmdsForMatch(stripped);
                const normStudentMath = stripLatexCmdsForMatch(studentWorkText);
                const exactStudentSubstring =
                    (normStudent.length > 0 && normStripped.length >= 3 && normStudent.includes(normStripped)) ||
                    (normStudentMath.length > 0 && normStrippedMath.length >= 3 && normStudentMath.includes(normStrippedMath));
                const isPurePrintedPrompt =
                    /^(?:show\s+that|prove\s+that|find|calculate|solve|hence|write\s+down|state|explain|describe|give\s+a\s+reason|evaluate|determine|express|simplify|sketch|draw|factorise|expand|differentiate|integrate)\b/i.test(stripped) ||
                    /^\(Total\s+for\s+Question|\(\d+\s*marks?\)\s*$|\[\d+\s*marks?\]\s*$/i.test(stripped);

                // Keep ultra-short tokens (e.g. "(1)") OR student-matching derivation lines verbatim alongside
                // the QT tag; compress long printed sentences ONLY when already present in ## QUESTION TEXT.
                if (stripped.length > 0 && stripped.length <= 12) {
                    out.push({ ...b, text: `${stripped} [QT${qTag}]` });
                } else if (hasDerivationOperator && exactStudentSubstring && !isPurePrintedPrompt) {
                    out.push({ ...b, text: `${stripped} [QT${qTag}]` });
                } else if (coveredByCorpus) {
                    const markBadge = extractTrailingMarkBadge(rawText);
                    out.push({ ...b, text: `[QT${qTag}${markBadge}]` });
                } else {
                    out.push({ ...b, text: `${stripped} [QT${qTag}]` });
                }
                continue;
            }

            // Never drop tables, MCQ option anchors, or standalone mark badges
            if (isTableOrGridBlock(rawText) || isMcqOptionRow(rawText) || isStandaloneMarkTag(rawText)) {
                out.push(b);
                continue;
            }

            // 2. Pure printed body line duplicating QUESTION TEXT (and not matching student work)
            const normBlock = normAlphaNum(rawText);
            const blockWords = normBlock ? normBlock.split(/\s+/).filter(w => w.length >= 2) : [];
            const studentWords = normStudent ? normStudent.split(/\s+/).filter(w => w.length >= 2) : [];
            const studentWordSet = new Set(studentWords);

            // Fuzzy token-overlap check so stylus handwriting with minor Mathpix OCR typos
            // (e.g. "is a ban as ousitive", "electrons embedaed in it.") is NEVER dropped.
            const isFuzzyWordMatch = (w: string): boolean => {
                if (studentWordSet.has(w)) return true;
                if (w.length < 4) return false;
                const prefix = w.slice(0, 3);
                const suffix = w.slice(-2);
                for (const sw of studentWordSet) {
                    if (sw.length < 4 || Math.abs(sw.length - w.length) > 2) continue;
                    if (sw.startsWith(prefix) || (sw.slice(0, 2) === w.slice(0, 2) && sw.endsWith(suffix))) {
                        return true;
                    }
                    // Trigram similarity for single-letter OCR substitutions (e.g. "ban"~"ball", "embedaed"~"embedded")
                    let shared = 0;
                    for (let i = 0; i <= w.length - 3; i++) {
                        if (sw.includes(w.slice(i, i + 3))) shared++;
                    }
                    const minTrigrams = Math.max(1, Math.min(w.length, sw.length) - 2);
                    if (shared / minTrigrams >= 0.5) return true;
                }
                return false;
            };

            const fuzzyOverlapRatio =
                blockWords.length >= 2 && studentWords.length > 0
                    ? blockWords.filter(isFuzzyWordMatch).length / blockWords.length
                    : 0;

            const isCorpusSubstring =
                normCorpus.length >= 20 &&
                normBlock.length >= 18 &&
                blockWords.length >= 4 &&
                normCorpus.includes(normBlock);
            const wordOverlapRatio =
                normCorpus.length >= 20 && blockWords.length >= 5
                    ? blockWords.filter(w => normCorpus.includes(w)).length / blockWords.length
                    : 0;
            const explicitlyPrinted = b?.isHandwritten === false && b?.isPrinted === true;

            // Exact match against student work always wins; fuzzy match protects OCR typos
            // (e.g. "is a ban as ousitive", "electrons embedaed in it.") as long as the line
            // is NOT already an exact printed question sentence duplicating ## QUESTION TEXT.
            const exactMatchesStudentWork =
                normStudent.length > 0 && normBlock.length >= 3 && normStudent.includes(normBlock);
            const matchesStudentWork =
                exactMatchesStudentWork ||
                (!isCorpusSubstring && normStudent.length > 0 && fuzzyOverlapRatio >= 0.4);

            if (!matchesStudentWork) {
                // Drop pure exam-booklet margin boilerplate, blank cross-out boxes (uppercase X only), and barcode footers
                if (
                    /^(?:DO\s+NOT\s+WRITE\s+IN\s+THIS\s+(?:AREA|MARGIN)|DO|NOT|WRITE|IN|THIS|AREA|MARGIN|LEAVE\s+BLANK|TURN\s+OVER)(?:\s+X+)?$/i.test(rawText) ||
                    /^X+(?:\s+X+)*$/.test(rawText) ||
                    /^P\s*\d[\d\s]{3,7}[A-Z]{1,3}[\d\s]{3,8}$/i.test(rawText)
                ) {
                    continue;
                }
                // Never drop a block solely because Mathpix set isPrinted=true;
                // only omit printed lines that actually duplicate ## QUESTION TEXT.
                if (isCorpusSubstring || (explicitlyPrinted && wordOverlapRatio >= 0.80) || wordOverlapRatio >= 0.88) {
                    // Omit redundant printed question body line (already in ## QUESTION TEXT; section header already emitted `[QT ...]`)
                    continue;
                }
            }

            out.push(b);
        }

        // Safety fallback: if every single block was printed and got omitted, keep `[QT]` header blocks or original blocks
        return out.length > 0 ? out : blocks.slice(0, 3);
    }

    /**
     * Maps task-relative response IDs and pageIndices back to physical absolute values.
     * 
     * @param annotations - Raw annotations from AI response
     * @param sourceImageIndices - Mapping array from relative to physical indices
     */
    static restorePhysicalTruth(annotations: any[], sourceImageIndices: number[]) {
        if (!annotations || !sourceImageIndices) return;

        annotations.forEach((anno: any) => {
            // Priority 1: Extract relative index from the ID itself (e.g. p0_...)
            const probeIds = [anno.line_id, (anno as any).id, (anno as any).linked_ocr_id, (anno as any).linkedOcrId, (anno as any).step_id];
            let relIdx = -1;

            for (const id of probeIds) {
                if (typeof id === 'string' && id.match(/^p(\d+)_/)) {
                    const match = id.match(/^p(\d+)_/);
                    if (match) {
                        relIdx = parseInt(match[1], 10);
                        break;
                    }
                }
            }

            // Fallback: Use the pageIndex field itself if present
            if (relIdx === -1 && anno.pageIndex !== undefined) {
                relIdx = anno.pageIndex;
            }

            // If we found a relative index, map it back to physical truth
            if (relIdx !== -1) {
                const physicalIdx = sourceImageIndices[relIdx] ?? sourceImageIndices[0];

                // Rewrite ALL ID-like fields to reflect physical truth
                const idFields = ['line_id', 'id', 'step_id', 'linked_ocr_id', 'linkedOcrId', 'lineId'];
                idFields.forEach(field => {
                    if (anno[field] && typeof anno[field] === 'string') {
                        const oldId = anno[field];
                        anno[field] = anno[field].replace(/^p\d+_/, `p${physicalIdx}_`);
                        if (oldId !== anno[field]) {
                            // console.log(` ✅ [ADAPTER-RESTORE] Mapped ID ${oldId} -> ${anno[field]} (Rel: ${relIdx}, Phys: ${physicalIdx})`);
                        }
                    }
                });

                // Update the pageIndex to the absolute physical index
                anno.pageIndex = physicalIdx;
                // Explicitly flag as physical to prevent redundant mapping downstream
                anno.isPhysicalPage = true;
            }
        });
    }
}
