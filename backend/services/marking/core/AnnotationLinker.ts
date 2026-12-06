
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

            // 🛡️ [HEADER-DETACH]: If AI matched a printed instruction/header, SEVER the link.
            // This allows Path 3 (Rescue) to find the actual handwriting.
            // EXCEPTION: For `action === 'not_attempted'`, there IS NO student handwriting — the printed
            // sub-question header (e.g. "(ii) Using the information...") is the exact intended anchor!
            const isNotAttempted = String(anno.action || '').toLowerCase() === 'not_attempted';
            if (physicalId && !isNotAttempted) {
                const block = allOcrBlocks.find(b => b.id === physicalId);
                const isHeader = block && (block.id === (zoneData as any)?.headerBlockId || (block as any)._isInstruction);
                if (isHeader) {
                    console.log(` 🛡️ [HEADER-DETACH] Q${anno.subQuestion}: Detaching from printed header "${block.text}" (ID ${physicalId})`);
                    physicalId = null;
                    anno.linked_ocr_id = null;
                    anno.ocr_match_status = "UNMATCHED";
                }
            }

            const sourceStep = this.findStepByLineId(stepsDataForMapping, lineId, primaryPage);
            const rawStudentText = anno.student_text || anno.studentText || "";
            const realStudentContent = sourceStep ? sourceStep.text : (rawStudentText || anno.text || "");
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
                    directBlock.id === (zoneData as any).headerBlockId ||
                    (directBlock as any)._isInstruction ||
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

                if (!isTooShort && !isRiskOfFalsePositive) {
                    const candidates = allOcrBlocks.filter(b => {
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

                        const bText = this.normalizeForRescue(b.text || "");
                        const ocrContainsStudent = bText.includes(targetText);
                        const studentContainsOcr = targetText.includes(bText) && bText.length > 3;
                        return ocrContainsStudent || studentContainsOcr;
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
                        const isHeader = (bestBlock.id === (zoneData as any).headerBlockId) || (bestBlock as any)._isInstruction;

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
                    const isHeader = (physicalId === (zoneData as any).headerBlockId);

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
                    let x = box.x !== undefined ? box.x : box[0];
                    let y = box.y !== undefined ? box.y : box[1];
                    let w = box.width !== undefined ? box.width : box[2];
                    let h = box.height !== undefined ? box.height : box[3];

                    const isNormalized = x <= 1 && y <= 1 && w <= 1 && h <= 1 && (x > 0 || y > 0);
                    const isPixels = (sourceStep as any).unit === 'pixels' || x > 100 || y > 100 || w > 100 || h > 100;
                    const pageDims = pageDimensionsMap?.get(anno.pageIndex ?? sourceStep.pageIndex ?? 0);

                    if (isNormalized) {
                        x *= 100; y *= 100; w *= 100; h *= 100;
                    } else if (isPixels && pageDims && pageDims.width > 0 && pageDims.height > 0) {
                        x = (x / pageDims.width) * 100;
                        y = (y / pageDims.height) * 100;
                        w = (w / pageDims.width) * 100;
                        h = (h / pageDims.height) * 100;
                    }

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
                    const recoveredX = Math.min(88, x + w + rightPadding + staggerX);
                    const recoveredY = Math.max(2, Math.min(96, y + (h / 2) + verticalOffset));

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
