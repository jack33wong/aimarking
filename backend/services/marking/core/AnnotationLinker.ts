
import { ZoneUtils } from '../../../utils/ZoneUtils.js';
import { getScopedBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import { CoordinateAuditLogger } from '../../../utils/LoggerUtils.js';
import { sanitizeAiLineId } from '../MarkingHelpers.js';

const DEBUG_VETO_REJECT = false;

export class AnnotationLinker {

    /**
     * Resolves a step in `stepsDataForMapping` by exact `line_id` / `globalBlockId`,
     * with a deterministic suffix fallback when the LLM hallucinates the page prefix
     * (e.g. outputs `p0_q1_line_15` with `pageIndex: 1` when the actual step is `p2_q1_line_15`).
     */
    static findStepByLineId(
        stepsDataForMapping: any[],
        lineId: string | undefined | null,
        preferredPageIndex?: number
    ): any | undefined {
        if (!lineId || !Array.isArray(stepsDataForMapping) || stepsDataForMapping.length === 0) {
            return undefined;
        }
        const exact = stepsDataForMapping.find(s => s.line_id === lineId || s.globalBlockId === lineId);
        if (exact) return exact;

        const pagePrefixMatch = String(lineId).match(/^p\d+_(.+)$/);
        if (!pagePrefixMatch) return undefined;

        const suffix = pagePrefixMatch[1];
        const suffixMatches = stepsDataForMapping.filter(s => {
            const sLine = typeof s.line_id === 'string' ? s.line_id.replace(/^p\d+_/, '') : '';
            const sGlobal = typeof s.globalBlockId === 'string' ? s.globalBlockId.replace(/^p\d+_/, '') : '';
            return sLine === suffix || sGlobal === suffix;
        });

        if (suffixMatches.length === 1) return suffixMatches[0];
        if (suffixMatches.length > 1 && preferredPageIndex !== undefined) {
            return suffixMatches.find(s => s.pageIndex === preferredPageIndex) || suffixMatches[0];
        }
        return undefined;
    }

    /**
     * Faithfully migrates the "Splitting" and "Initial Sanitization" logic.
     * Prevents logic drift by ensuring compound marks (e.g. "M1, A1") are exploded early.
     */
    static preProcess(annotations: any[]): any[] {
        const exploded: any[] = [];
        (annotations || []).forEach((anno: any) => {
            const cleaned = (anno.text || '').replace(/,/g, ' ').trim();
            const parts = cleaned.split(/\s+/);

            if (parts.length > 1 && parts.every(p => /^[A-Z]+\d+$/.test(p))) {
                console.warn(` ⚠️ [CLUMP-SPLIT] Splitting "${anno.text}" into ${parts.length} atoms early.`);
                parts.forEach(part => {
                    exploded.push({
                        ...anno,
                        text: part,
                        ocr_match_status: anno.ocr_match_status,
                        line_id: anno.line_id?.startsWith('visual_redirect_')
                            ? `${anno.line_id}_${Math.random().toString(36).substr(2, 5)}`
                            : (anno.line_id || anno.lineId)
                    });
                });
            } else {
                exploded.push(anno);
            }
        });
        return exploded;
    }

    /**
     * Faithfully migrates "resolveLinksWithZones" (The Normalizer).
     */
    static resolveLinksWithZones(
        annotations: any[],
        semanticZones: Record<string, any[]>,
        allOcrBlocks: any[],
        vetoList: string[],
        questionNumber: string,
        stepsDataForMapping: any[],
        pageDimensionsMap?: Map<number, { width: number; height: number }>,
        allLabels: string[] = []
    ): any[] {
        // [DEBUG-VETO-CHECK-FINAL]: What exactly does p0_ocr_0 look like here?
        const debugBlock = allOcrBlocks.find(b => b.id === 'p0_ocr_0');
        if (debugBlock) {
            console.log(` 🕵️ [LINKER-INPUT-DEBUG-FINAL] p0_ocr_0 Content: "${debugBlock.text}"`);
            console.log(` 🕵️ [LINKER-INPUT-DEBUG-FINAL] p0_ocr_0 Has Tag? ${(debugBlock.text || '').includes('PRINTED_INSTRUCTION')}`);
        }

        return annotations.map(anno => {
            if (!(anno as any).ai_raw_status) (anno as any).ai_raw_status = anno.ocr_match_status;

            const hasId = anno.linked_ocr_id || anno.linkedOcrId;
            if (anno.ocr_match_status === "MATCHED" && !hasId) {
                anno.ocr_match_status = "UNMATCHED";
            }

            const primaryPage = (anno as any).pageIndex ?? 0;
            // [FIX] Try exact match first ("a" or "1.1"), then composite match ("5a" or "1.1")
            let zoneData = this.getEffectiveZone(anno.subQuestion, semanticZones, primaryPage);
            if (!zoneData && anno.subQuestion) {
                const subStr = String(anno.subQuestion).trim();
                const compositeKey = /^\d+$/.test(subStr)
                    ? `${questionNumber}.${subStr}`
                    : `${questionNumber}${subStr}`;
                zoneData = this.getEffectiveZone(compositeKey, semanticZones, primaryPage)
                    || this.getEffectiveZone(`${questionNumber}${subStr}`, semanticZones, primaryPage);
            }

            let physicalId = anno.linked_ocr_id || anno.linkedOcrId;
            const lineId = anno.line_id || anno.lineId;

            const sourceStep = this.findStepByLineId(stepsDataForMapping, lineId, primaryPage);
            const rawStudentText = anno.student_text || anno.studentText || "";
            const realStudentContent = sourceStep ? sourceStep.text : (rawStudentText || anno.text || "");

            // 🛡️ [HEADER-DETACH]: If AI matched a printed instruction/header, SEVER the link.
            // This allows Path 3 (Rescue) to find the actual handwriting.
            // EXCEPTIONS:
            //  - For `action === 'not_attempted'`, the printed sub-question header IS the intended anchor.
            //  - On loose handwritten scripts, blocks like `(12) Laminar flow` or `(3) A` ARE the student's answer.
            const isNotAttempted = String(anno.action || '').toLowerCase() === 'not_attempted';
            if (physicalId && !isNotAttempted) {
                const block = allOcrBlocks.find(b => b.id === physicalId);
                const isHeader =
                    block &&
                    (block.id === (zoneData as any)?.headerBlockId || (block as any)._isInstruction) &&
                    !this.isHandwrittenStudentAnswerBlock(block, realStudentContent);
                if (isHeader) {
                    console.log(` 🛡️ [HEADER-DETACH] Q${anno.subQuestion}: Detaching from printed header "${block.text}" (ID ${physicalId})`);
                    physicalId = null;
                    anno.linked_ocr_id = null;
                    anno.ocr_match_status = "UNMATCHED";
                }
            }
            const isMcqSelection =
                /(?:\[\s*(?:tick(?:ed)?|shad(?:ed)|check(?:ed)?|circl(?:ed)|✓|✔)|\b(?:ticked|shaded)\s+box\b|^[✓✔]|\\checkmark)/i.test(realStudentContent) ||
                /(?:\[\s*(?:tick(?:ed)?|shad(?:ed)|check(?:ed)?|circl(?:ed)|✓|✔)|\b(?:ticked|shaded)\s+box\b|^[✓✔]|\\checkmark)/i.test(rawStudentText);
            const cleanMcqContent = this.stripMcqPrefix(rawStudentText || realStudentContent);

            // 🛡️ [MULTI-MARK LINK PROMOTION]: When the LLM emits a second mark on the same line
            // (e.g. visual_position: "above"/"below") with a valid in-zone linked_ocr_id but marks
            // ocr_match_status as "UNMATCHED", promote it to "MATCHED" so it stays anchored to the
            // exact OCR block/column instead of falling into Path 3 right-edge recovery.
            if (anno.ocr_match_status === "UNMATCHED" && physicalId && zoneData) {
                const directBlock = allOcrBlocks.find(b => b.id === physicalId);
                const directY = directBlock?.coordinates?.y ?? directBlock?.bbox?.[1];
                const isDirectHeader = directBlock && (
                    (
                        directBlock.id === (zoneData as any).headerBlockId ||
                        (directBlock as any)._isInstruction
                    ) && !this.isHandwrittenStudentAnswerBlock(directBlock, realStudentContent) ||
                    (directBlock.text || '').includes('[PRINTED_INSTRUCTION')
                );
                if (directBlock && !isDirectHeader && directY !== undefined && ZoneUtils.isPointInZone(directY, zoneData, 0)) {
                    anno.ocr_match_status = "MATCHED";
                    if (directBlock.pageIndex !== undefined) {
                        anno.pageIndex = directBlock.pageIndex;
                    }
                }
            }

            if (anno.ocr_match_status === "UNMATCHED" && zoneData && (anno.line_id || anno.lineId)) {
                const rescueSource = isMcqSelection && cleanMcqContent.length >= 2 ? cleanMcqContent : realStudentContent;
                const targetText = this.normalizeForRescue(rescueSource);
                const isTooShort = targetText.length < 2;
                const isRiskOfFalsePositive = !isMcqSelection && targetText.length < 4 && /^[a-z]?[0-9]+$/.test(targetText);
                const linePageMatch = typeof lineId === 'string' ? lineId.match(/^p(\d+)_/) : null;
                const expectedPageIndex = linePageMatch
                    ? parseInt(linePageMatch[1], 10)
                    : (sourceStep?.pageIndex !== undefined ? Number(sourceStep.pageIndex) : primaryPage);

                if (!isTooShort && !isRiskOfFalsePositive) {
                    const candidates = allOcrBlocks.filter(b => {
                        const bPageMatch = typeof b.id === 'string' ? b.id.match(/^p(\d+)_/) : null;
                        const bPage = b.pageIndex !== undefined
                            ? Number(b.pageIndex)
                            : (bPageMatch ? parseInt(bPageMatch[1], 10) : 0);
                        if (bPage !== expectedPageIndex) return false;

                        const bY = b.coordinates?.y ?? b.bbox?.[1];
                        if (bY === undefined || !ZoneUtils.isPointInZone(bY, zoneData, 0)) return false;
                        if ((b.text || '').includes('[PRINTED_INSTRUCTION')) return false;

                        const bTextNorm = this.normalizeForMatching(b.text || "");
                        if (!isMcqSelection) {
                            for (const vetoItem of vetoList) {
                                if (vetoItem.length < 2) continue;
                                if (vetoItem.includes(bTextNorm) || bTextNorm.includes(vetoItem)) {
                                    if (DEBUG_VETO_REJECT) {
                                        console.log(` 🚫 [VETO-REJECT] Candidate "${b.text}" matches Veto "${vetoItem}"`);
                                    }
                                    return false;
                                }
                            }
                        }

                        return this.isValidLinkerRescueMatch(rescueSource, b.text || "", isMcqSelection);
                    });

                    if (candidates.length > 0) {
                        let bestBlock = candidates[0];
                        if (candidates.length > 1) {
                            const aiY = sourceStep?.bbox?.[1] || sourceStep?.position?.y || 0;
                            bestBlock = candidates.sort((a, b) => {
                                const yA = a.coordinates?.y || 0;
                                const yB = b.coordinates?.y || 0;
                                return Math.abs(yA - aiY) - Math.abs(yB - aiY);
                            })[0];
                        }
                        const isHeader =
                            ((bestBlock.id === (zoneData as any).headerBlockId) || (bestBlock as any)._isInstruction) &&
                            !this.isHandwrittenStudentAnswerBlock(bestBlock, realStudentContent);

                        if (!isHeader) {
                            console.log(` 🧲 [LINKER-RESCUE] ${anno.subQuestion}: Snapped UNMATCHED "${realStudentContent}" to Block ${bestBlock.id}`);
                            physicalId = bestBlock.id;
                            anno.linked_ocr_id = bestBlock.id;
                            anno.ocr_match_status = "MATCHED";
                            anno.pageIndex = bestBlock.pageIndex;
                        }
                    }
                }
            }

            if (physicalId && zoneData) {
                const block = allOcrBlocks.find(b => b.id === physicalId);
                if (block) {
                    const markY = block.coordinates?.y ?? block.bbox?.[1];
                    const isHeader =
                        (physicalId === (zoneData as any).headerBlockId) &&
                        !this.isHandwrittenStudentAnswerBlock(block, realStudentContent);

                    const blockTextNorm = this.normalizeForMatching(block.text);
                    let isClassificationText = false;

                    let isInstructionTag = (block.text || '').includes('[PRINTED_INSTRUCTION');
                    let isQuestionLabel = false;
                    if (block.isHandwritten !== true) {
                        const cleanBlockText = (block.text || '').replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
                        const trapLabels = allLabels.map(l => l.replace(/[^0-9a-zA-Z]/g, '').toLowerCase());
                        if (trapLabels.some(l => cleanBlockText === l || cleanBlockText === `q${l}`)) {
                            isQuestionLabel = true;
                        }
                        if (block.text && block.text.includes('[PRINTED_INSTRUCTION')) {
                            isInstructionTag = true;
                        }
                    }

                    let isVetoed = false;
                    // 🛡️ [VETO-PROTECTION]: Only check printed blocks against vetoList. Never veto student handwriting or MCQ option selections!
                    if (block.isHandwritten !== true && !isInstructionTag && !isMcqSelection) {
                        for (const vetoItem of vetoList) {
                            if (vetoItem.length < 3) continue;
                            // Only veto if the match is significant (phrase > 5 chars) or an exact match
                            if (blockTextNorm === vetoItem || (blockTextNorm.length > 5 && (vetoItem.includes(blockTextNorm) || blockTextNorm.includes(vetoItem)))) {
                                isVetoed = true;
                                break;
                            }
                        }
                    }

                    if (isHeader || isClassificationText || isQuestionLabel || isInstructionTag || isVetoed) {
                        console.log(` 🚫 [SEMANTIC-VETO] Q${anno.subQuestion}: Detaching from "${block.text}" (ID ${physicalId})`);
                        physicalId = null;
                        anno.linked_ocr_id = null;
                        anno.ocr_match_status = (anno.ocr_match_status === "VISUAL" || (lineId && String(lineId).includes('visual_drawing')))
                            ? "VISUAL"
                            : "UNMATCHED";
                    } else if (markY !== null) {
                        // --- IRON DOME VETOES ---
                        const inZone = ZoneUtils.isPointInZone(markY, zoneData, 0);

                        // 1. [NUMERICAL FIDELITY VETO]: 
                        // If student work contains numbers (e.g. "16.1"), verify the block contains AT LEAST one of them.
                        // Helps prevent "16.1" being linked to Page Number "2".
                        let fidelityVeto = false;
                        if (block.isHandwritten !== true && !isInstructionTag && !isMcqSelection) {
                            const studentNums = (realStudentContent || '').match(/\d+(\.\d+)?/g) || [];
                            const blockNums = (block.text || '').match(/\d+(\.\d+)?/g) || [];

                            if (studentNums.length > 0 && blockNums.length > 0) {
                                const hasOverlap = studentNums.some(sn => blockNums.some(bn => bn === sn || bn.includes(sn) || sn.includes(bn)));
                                if (!hasOverlap) {
                                    console.log(` 🛡️ [FIDELITY-VETO] ${anno.subQuestion}: Student has "${studentNums.join(',')}", but Block has "${blockNums.join(',')}". Rejecting Hallucination.`);
                                    fidelityVeto = true;
                                }
                            }
                        }

                        // 2. [EXTREME MARGIN VETO]:
                        // Reject short numeric printed blocks in the top/bottom 5% (likely page numbers).
                        let marginVeto = false;
                        if (pageDimensionsMap && block.isHandwritten !== true && !isInstructionTag) {
                            const dims = pageDimensionsMap.get(block.pageIndex ?? primaryPage);
                            if (dims && dims.height > 0) {
                                const relY = markY / dims.height;
                                const isShortNumeric = /^\d+$/.test((block.text || '').trim()) && block.text.length < 3;
                                if (isShortNumeric && (relY < 0.05 || relY > 0.95)) {
                                    console.log(` 🛡️ [MARGIN-VETO] ${anno.subQuestion}: Naked digit "${block.text}" at RelY=${relY.toFixed(3)} is likely a page number. Rejecting.`);
                                    marginVeto = true;
                                }
                            }
                        }

                        const isVisualPlaceholder = (block.text || '').includes('VISUAL') || physicalId.includes('visual');
                        const isNextPage = (block.pageIndex === (zoneData.pageIndex + 1));

                        if (fidelityVeto || marginVeto || (!inZone && !(isVisualPlaceholder && isNextPage))) {
                            const snippet = (block.text || '').substring(0, 20).replace(/\n/g, ' ');
                            const reason = fidelityVeto ? "Fidelity" : (marginVeto ? "Margin" : "Zone");
                            console.log(` ⚖️ [IRON-DOME-VETO] ${anno.subQuestion}: Block "${snippet}" (ID ${physicalId}) rejected [${reason}].`);
                            anno.ocr_match_status = "UNMATCHED";
                            anno.linked_ocr_id = null;
                        }
                    }
                } else if (
                    !isNotAttempted &&
                    !String(physicalId).includes('visual') &&
                    allOcrBlocks.some(b => (b.pageIndex ?? primaryPage) === primaryPage)
                ) {
                    console.log(` ⚖️ [IRON-DOME-VETO] ${anno.subQuestion}: Out-of-scope OCR ID "${physicalId}" not in question's allowed blocks on page ${primaryPage} — rejecting.`);
                    anno.ocr_match_status = "UNMATCHED";
                    anno.linked_ocr_id = null;
                }
            }

            return anno;
        });
    }

    /**
     * Faithfully migrates the Path 3 recovery, Staggering, Iron Dome Snap, and Fuzzy Recovery.
     */
    static postProcess(
        annotations: any[],
        stepsDataForMapping: any[],
        task: any,
        semanticZones: any,
        pageDimensionsMap?: Map<number, { width: number; height: number }>
    ): any[] {
        const unmatchedLineUsage: Record<string, number> = {};
        const placedPath3: Array<{ pageIndex: number; x: number; y: number }> = [];

        const normalizeBoxToPct = (box: any, stepPageIdx: number, unit?: string) => {
            let x = box.x !== undefined ? box.x : box[0];
            let y = box.y !== undefined ? box.y : box[1];
            let w = box.width !== undefined ? box.width : box[2];
            let h = box.height !== undefined ? box.height : box[3];

            const isNormalized = x <= 1 && y <= 1 && w <= 1 && h <= 1 && (x > 0 || y > 0);
            const isPixels = unit === 'pixels' || x > 100 || y > 100 || w > 100 || h > 100;
            const pageDims = pageDimensionsMap?.get(stepPageIdx);

            if (isNormalized) {
                x *= 100; y *= 100; w *= 100; h *= 100;
            } else if (isPixels && pageDims && pageDims.width > 0 && pageDims.height > 0) {
                x = (x / pageDims.width) * 100;
                y = (y / pageDims.height) * 100;
                w = (w / pageDims.width) * 100;
                h = (h / pageDims.height) * 100;
            }
            return { x, y, w, h };
        };

        // Pre-compute vertical zone bounds per page from this task's steps so PATH 3 labels never bleed across questions.
        const pageZoneBounds = new Map<number, { minY: number; maxY: number }>();
        let taskHasDrawingStep = false;
        for (const s of (stepsDataForMapping || [])) {
            const sText = String(s?.text || s?.content || '');
            const sId = String(s?.line_id || s?.lineId || s?.id || '');
            if (sText.includes('[DRAWING]') || /visual_drawing_/i.test(sId)) {
                taskHasDrawingStep = true;
            }
            const rawBox = s?.bbox || (s as any)?.position;
            if (!rawBox) continue;
            const sPage = Number(s?.pageIndex ?? task?.sourcePages?.[0] ?? 0);
            const { y, h } = normalizeBoxToPct(rawBox, sPage, (s as any)?.unit);
            if (!Number.isFinite(y) || !Number.isFinite(h) || (y === 0 && h === 0)) continue;
            const prev = pageZoneBounds.get(sPage);
            if (!prev) {
                pageZoneBounds.set(sPage, { minY: y, maxY: y + Math.max(0, h) });
            } else {
                prev.minY = Math.min(prev.minY, y);
                prev.maxY = Math.max(prev.maxY, y + Math.max(0, h));
            }
        }

        return annotations.map(anno => {
            let currentId = sanitizeAiLineId(anno.line_id || anno.lineId || "");
            anno.line_id = currentId;

            const sourceStep = this.findStepByLineId(stepsDataForMapping, currentId, anno.pageIndex);
            if (sourceStep && sourceStep.line_id && sourceStep.line_id !== currentId) {
                console.log(` 🔧 [LINE-ID-RESCUE] Repaired mis-prefixed line_id "${currentId}" -> "${sourceStep.line_id}" (page ${sourceStep.pageIndex})`);
                currentId = sourceStep.line_id;
                anno.line_id = currentId;
            }

            const isDrawingLine = sourceStep?.text === '[DRAWING]' || (sourceStep as any)?.content === '[DRAWING]' || (sourceStep as any)?.source === 'system-injection';

            if (sourceStep && sourceStep.pageIndex !== undefined && !isDrawingLine) {
                if (anno.pageIndex !== sourceStep.pageIndex) anno.pageIndex = sourceStep.pageIndex;
            } else if (task.sourcePages?.length === 1 && !isDrawingLine) {
                anno.pageIndex = task.sourcePages[0];
            }

            // Path 3: UNMATCHED Position Recovery & Staggering
            if (anno.ocr_match_status === 'UNMATCHED') {
                if (sourceStep && (sourceStep.bbox || (sourceStep as any).position)) {
                    const box: any = sourceStep.bbox || (sourceStep as any).position;
                    const targetPage = Number(anno.pageIndex ?? sourceStep.pageIndex ?? 0);
                    const { x, y, w, h } = normalizeBoxToPct(box, targetPage, (sourceStep as any).unit);

                    const usageKey = currentId;
                    const usageCount = unmatchedLineUsage[usageKey] || 0;
                    unmatchedLineUsage[usageKey] = usageCount + 1;
                    // Anchor to right edge of student work box (box.x + box.width + padding), NEVER box center/interior.
                    // For narrow table cells (w < 30%) or explicit vertical hints ("above"/"below"), stack vertically
                    // instead of shifting horizontally across table column dividers.
                    const rightPadding = 1.5; // 1.5% of page width (~25px on 1650px page)
                    const posHint = typeof anno.visual_position === 'string' ? anno.visual_position.toLowerCase() : '';
                    const stackVertically = posHint === 'above' || posHint === 'below' || (usageCount > 0 && w < 30);
                    const staggerAmount = stackVertically ? 0 : 6; // 6% horizontal offset on wide prose lines
                    const staggerX = usageCount * staggerAmount;
                    const verticalOffset = posHint === 'above'
                        ? -Math.max(2.2, h * 0.9)
                        : posHint === 'below'
                            ? Math.max(2.2, h * 0.9)
                            : (stackVertically ? usageCount * Math.max(2.2, h * 0.9) : 0);
                    let recoveredX = Math.min(88, x + w + rightPadding + staggerX);
                    let recoveredY = Math.max(2, Math.min(96, y + (h / 2) + verticalOffset));

                    // Bias verbose 0-mark cross labels on [DRAWING] tasks toward the right margin so they don't overwrite diagram text.
                    const isVerboseCross =
                        (anno.action === 'cross' || String(anno.text ?? '').trim() === '0') &&
                        String(anno.reasoning || '').trim().length > 20;
                    if (taskHasDrawingStep && isVerboseCross) {
                        recoveredX = Math.min(86, Math.max(recoveredX, 74));
                    }

                    // Strict vertical zone clamping so PATH 3 labels stay inside this question's own Y band.
                    const bounds = pageZoneBounds.get(targetPage);
                    const clampMinY = bounds ? Math.max(2, bounds.minY + 1) : 2;
                    const clampMaxY = bounds ? Math.min(96, bounds.maxY - 1) : 96;
                    if (bounds) {
                        if (bounds.maxY - bounds.minY < 2) {
                            recoveredY = Math.max(2, Math.min(96, (bounds.minY + bounds.maxY) / 2));
                        } else {
                            recoveredY = Math.max(clampMinY, Math.min(clampMaxY, recoveredY));
                        }
                    }

                    // Avoid stacking multiple PATH 3 annotations on the same coordinates within the clamped zone.
                    const collides = (px: number, py: number) =>
                        placedPath3.some(p => p.pageIndex === targetPage && Math.abs(p.y - py) < 2.6 && Math.abs(p.x - px) < 12);
                    if (collides(recoveredX, recoveredY)) {
                        let resolved = false;
                        for (let step = 1; step <= 8; step++) {
                            const downY = recoveredY + step * 2.8;
                            if (downY <= clampMaxY && !collides(recoveredX, downY)) {
                                recoveredY = downY;
                                resolved = true;
                                break;
                            }
                            const upY = recoveredY - step * 2.8;
                            if (upY >= clampMinY && !collides(recoveredX, upY)) {
                                recoveredY = upY;
                                resolved = true;
                                break;
                            }
                        }
                        if (!resolved && bounds && bounds.maxY - bounds.minY >= 2) {
                            recoveredY = Math.max(clampMinY, Math.min(clampMaxY, recoveredY));
                        }
                    }
                    placedPath3.push({ pageIndex: targetPage, x: recoveredX, y: recoveredY });

                    console.log(` 📍 [PATH 3] Q${anno.subQuestion}: Line "${currentId}" is UNMATCHED. Recovering position at right edge (x=${recoveredX.toFixed(1)}%).`);
                    anno.visual_position = {
                        x: recoveredX,
                        y: recoveredY,
                        width: 2,
                        height: Math.max(2, h)
                    };
                    (anno as any)._path3Recovered = true;
                }
            }

            // Iron Dome Page Snap (Never snap neutral not_attempted pills off their blank sub-question page!)
            const isNotAttempted = anno.action === 'not_attempted' || anno.isUnattempted === true;
            const subQ = anno.subQuestion;
            let validZones = (semanticZones && semanticZones[subQ]) || [];

            // 🛡️ [ZONE-RECOVERY]: If AI returns "i" or "1" but zone is "12i" or "1.1", broaden the search
            const qNum = String(task.questionNumber || "");
            if (validZones.length === 0 && subQ && qNum) {
                const subStr = String(subQ).trim();
                const compositeKey = subStr.startsWith(qNum)
                    ? subStr
                    : (/^\d+$/.test(subStr) ? `${qNum}.${subStr}` : `${qNum}${subStr}`);
                validZones = (semanticZones && (semanticZones[compositeKey] || semanticZones[`${qNum}${subStr}`])) || [];
            }
            const validPageIndices = validZones.map((z: any) => z.pageIndex);

            if (!isNotAttempted && validPageIndices.length > 0 && !validPageIndices.includes(anno.pageIndex ?? 1000)) {
                // 🚨 [PARENT-AWARE FIX]: Extract scoped base parent question (handles "12a" -> "12", "1.2" -> "1", "S2-4a" -> "S2-4", "P4-2b" -> "P4-2")
                const getParentQuestion = (label: string) => {
                    const scoped = getScopedBaseQuestionNumber(String(label || '').trim());
                    if (scoped) return scoped;
                    return String(label || '').replace(/[a-z()]/gi, '').trim();
                };
                const currentParent = getParentQuestion(subQ || qNum);

                // Check if any of the valid zones belong to a different parent question
                const differentParentZones = validZones.filter((z: any) => {
                    // Find the zone key in semanticZones to determine its parent
                    const zoneKey = Object.keys(semanticZones || {}).find(key =>
                        (semanticZones[key] || []).some((item: any) => item === z)
                    );
                    const zoneParent = zoneKey ? getParentQuestion(zoneKey) : currentParent;
                    return zoneParent !== currentParent;
                });

                // Filter to only same-parent zones
                const sameParentZones = validZones.filter((z: any) => !differentParentZones.includes(z));

                if (sameParentZones.length > 0) {
                    const targetZone = sameParentZones.sort((a: any, b: any) => a.pageIndex - b.pageIndex)[0];
                    if (targetZone) {
                        const isVisual = (anno.ocr_match_status === 'VISUAL') ||
                            (anno.line_id === null) ||
                            (anno.text && ['M1', 'A1', 'B1', 'B2', 'B3'].includes(anno.text));

                        if (isVisual) {
                            CoordinateAuditLogger.audit(4, `Iron Dome Q${anno.subQuestion}`, `Snapping P${anno.pageIndex} -> P${targetZone.pageIndex} (Target Zone for ${subQ})`);
                            anno.pageIndex = targetZone.pageIndex;
                        }
                    }
                } else if (differentParentZones.length > 0) {
                    CoordinateAuditLogger.audit(4, `Iron Dome Q${anno.subQuestion}`, `Snap BLOCKED (Parent mismatch). Staying on P${anno.pageIndex}`);
                    console.log(` 🚫 [IRON-DOME-BLOCKED] Q${anno.subQuestion} stays on P${anno.pageIndex} (All zones belong to different parent: ${differentParentZones.map((z: any) => z.pageIndex).join(', ')})`);
                }
            }

            // Fuzzy Printed Recovery (Skip for Drawings and MCQ selections anchored to printed options)
            const isPrinted = !sourceStep || sourceStep.isHandwritten === false;
            if (isPrinted) {
                const rawAnnoStudentText = anno.student_text || anno.studentText || sourceStep?.text || "";
                const isMcqAnno = /(?:\[\s*(?:tick(?:ed)?|shad(?:ed)|check(?:ed)?|circl(?:ed)|✓|✔)|\b(?:ticked|shaded)\s+box\b|^[✓✔]|\\checkmark)/i.test(rawAnnoStudentText);
                const isDrawing = isMcqAnno || (anno as any).ocr_match_status === 'VISUAL' || (anno.text || '').includes('[DRAWING]') || (anno.reasoning && (anno.reasoning.includes('[DRAWING]') || anno.reasoning.includes('plan')));
                if (!isDrawing) {
                    const targetText = this.normalizeForRescue(anno.studentText || anno.text || "");
                    if (targetText.length > 0) {
                        let betterMatch = stepsDataForMapping.find(s =>
                            s.line_id.startsWith('block_') && s.isHandwritten !== false && this.normalizeForRescue(s.text) === targetText
                        ) || stepsDataForMapping.find(s =>
                            s.line_id.startsWith('block_') && s.isHandwritten !== false && this.normalizeForRescue(s.text).includes(targetText)
                        );
                        if (!betterMatch) {
                            const numbers = targetText.match(/\d+/g);
                            if (numbers && numbers.length > 0) {
                                betterMatch = stepsDataForMapping.find(s =>
                                    s.line_id.startsWith('block_') && s.isHandwritten !== false && numbers.every(n => this.normalizeForRescue(s.text).includes(n))
                                );
                            }
                        }
                        if (betterMatch) {
                            (anno as any).aiMatchedId = currentId;
                            anno.line_id = betterMatch.line_id;
                            anno.pageIndex = betterMatch.pageIndex;
                        }
                    }
                }
            }

            return anno;
        });
    }

    /**
     * Identifies OCR blocks on loose handwritten scripts that combine a question label and the
     * student's answer on the same line (e.g. `(12) Laminar flow`, `(3) A`, `(a) The ratio of stress and strain`).
     * Never misclassifies explicit `[PRINTED_INSTRUCTION` blocks or printed exam question prompts.
     */
    private static isHandwrittenStudentAnswerBlock(block: any, studentContent: string): boolean {
        if (!block) return false;
        const rawBlockText = String(block.text || '').trim();
        if (rawBlockText.includes('[PRINTED_INSTRUCTION')) return false;
        if (block.isHandwritten === true) return true;

        const cleanedBlock = rawBlockText
            .replace(/\[QT[^\]]*\]/gi, '')
            .replace(/^\s*(?:Q\s*)?(?:\(\s*\d+[a-z]*\s*\)|\d+[.)]|\(\s*[a-zivx]+\s*\)|[a-zivx]+[.)])\s*/i, '')
            .trim();
        if (!cleanedBlock) return false;

        if (
            /^(?:calculate|explain|state|determine|show\s+that|prove|find|solve|sketch|draw|which\s+of\s+the\s+following|describe|suggest|deduce|assess|evaluate|define)\b/i.test(cleanedBlock) ||
            /^\(?\s*Total\s+for\s+Question\b/i.test(cleanedBlock)
        ) {
            return false;
        }

        const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const nb = norm(cleanedBlock);
        const ns = norm(studentContent);
        if (!nb || !ns) return false;
        if (nb === ns) return true;
        if (ns.length >= 4 && nb.includes(ns)) return true;

        const sTokens = ns.split(/\s+/).filter(Boolean);
        const bTokens = new Set(nb.split(/\s+/).filter(Boolean));
        if (sTokens.length === 0) return false;
        const overlap = sTokens.filter(t => bTokens.has(t)).length;
        return overlap / sTokens.length >= 0.5;
    }

    public static stripMcqPrefix(text: string): string {
        if (!text) return "";
        return text
            .replace(/\\checkmark/gi, '')
            .replace(/\\text\s*\{([^}]*)\}/g, '$1')
            .replace(/\[\s*(?:tick(?:ed)?(?:\s+on)?|shad(?:ed)(?:\/ticked)?(?:\s+box\s*\d*)?|check(?:ed)?|circl(?:ed)|✓|✔)\s*:?\s*\]/gi, '')
            .replace(/^[✓✔\s\-:]+/, '')
            .replace(/^\[\|\]$/g, '')
            .trim();
    }

    public static normalizeForMatching(text: string): string {
        if (!text) return "";
        return text.toLowerCase().replace(/\\[a-zA-Z]+/g, ' ').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
    }

    public static normalizeForRescue(text: string): string {
        if (!text) return "";
        return text.toLowerCase().replace(/\s+/g, '').replace(/\\times/g, 'x').replace(/×/g, 'x').replace(/\*/g, 'x').replace(/[^a-z0-9.]/g, '');
    }

    /**
     * Guards LINKER-RESCUE against false single-word substring snaps (e.g. a 9-word sentence
     * "Price discrimination occurs when consumers pay different prices" snapping to "prices").
     */
    public static isValidLinkerRescueMatch(studentText: string, ocrText: string, isMcqSelection: boolean): boolean {
        const targetText = this.normalizeForRescue(studentText);
        const bText = this.normalizeForRescue(ocrText);
        if (!targetText || !bText) return false;

        if (bText.includes(targetText)) return true;
        if (!(targetText.includes(bText) && bText.length > 3)) return false;

        if (!isMcqSelection) {
            const studentWords = String(studentText || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
            if (studentWords.length >= 4) {
                const stopwords = new Set([
                    'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'will', 'into',
                    'than', 'then', 'they', 'them', 'their', 'there', 'when', 'what', 'which',
                    'where', 'while', 'also', 'such', 'only', 'more', 'most', 'some', 'many',
                    'very', 'could', 'would', 'should', 'because', 'since', 'these', 'those',
                    'about', 'other', 'being', 'been', 'were', 'does', 'can', 'may', 'are',
                    'was', 'has', 'had', 'not', 'but', 'all', 'any', 'one', 'two', 'its', 'our',
                    'who', 'how',
                ]);
                const extractSubstantive = (txt: string) =>
                    new Set(
                        (String(txt || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(
                            w => !stopwords.has(w)
                        )
                    );
                const studentSubstantive = extractSubstantive(studentText);
                const ocrSubstantive = extractSubstantive(ocrText);
                let sharedCount = 0;
                for (const tok of ocrSubstantive) {
                    if (studentSubstantive.has(tok)) sharedCount++;
                }
                const overlapRatio = sharedCount / Math.max(1, studentSubstantive.size);
                const charRatio = bText.length / Math.max(1, targetText.length);
                return sharedCount >= 2 || overlapRatio >= 0.35 || charRatio >= 0.35;
            }
        }
        return true;
    }

    public static getEffectiveZone(subQuestion: string, zonesMap: any, pageIndex: number) {
        const list = zonesMap[subQuestion];
        if (!list || list.length === 0) return null;
        const pageZones = list.filter((z: any) => z.pageIndex === pageIndex);
        if (pageZones.length === 0) return list[0];
        if (pageZones.length === 1) return pageZones[0];
        const startY = Math.min(...pageZones.map((z: any) => z.startY));
        const endY = Math.max(...pageZones.map((z: any) => z.endY));
        return { ...pageZones[0], startY, endY };
    }
}
