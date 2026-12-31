import type { NormalizedMarkingScheme } from '../../types/marking.js';
import JSON5 from 'json5';
import { computeBucketEffectiveMarkValues } from '../../domain/curriculum/index.js';
import {
    resolveQuestionScoringMode,
    synthesizeHolisticRubricEvaluation
} from '../../domain/marking/ScoringContract.js';

/**
 * Service dedicated to parsing and sanitizing the output from the AI marking model.
 */
export class MarkingResultParser {
    /**
     * Extracts a JSON block from a markdown-formatted AI response.
     */
    public static extractJsonFromResponse(aiResponseString: string): string {
        const jsonStartMarker = '```json';
        const jsonEndMarker = '```';
        let startIndex = aiResponseString.indexOf(jsonStartMarker);
        
        let contentStart = -1;
        if (startIndex !== -1) {
            contentStart = startIndex + jsonStartMarker.length;
        } else {
            const simpleStartMarker = '```';
            startIndex = aiResponseString.indexOf(simpleStartMarker);
            if (startIndex !== -1) {
                contentStart = startIndex + simpleStartMarker.length;
            }
        }

        if (contentStart !== -1) {
            const lastEndIndex = aiResponseString.lastIndexOf(jsonEndMarker);
            if (lastEndIndex > contentStart) {
                return aiResponseString.substring(contentStart, lastEndIndex).trim();
            } else {
                // No closing marker found, just strip the starting marker
                return aiResponseString.substring(contentStart).trim();
            }
        }

        // If no markdown code block is found, try to locate the first { or [
        const startObjIdx = aiResponseString.indexOf('{');
        const startArrIdx = aiResponseString.indexOf('[');
        let firstValidChar = -1;
        
        if (startObjIdx !== -1 && startArrIdx !== -1) {
            firstValidChar = Math.min(startObjIdx, startArrIdx);
        } else if (startObjIdx !== -1) {
            firstValidChar = startObjIdx;
        } else if (startArrIdx !== -1) {
            firstValidChar = startArrIdx;
        }

        if (firstValidChar > -1) {
            const str = aiResponseString.substring(firstValidChar).trim();
            // Optional: trim off trailing backticks if they are orphaned
            return str.replace(/```\s*$/, '').trim();
        }

        return aiResponseString.trim();
    }

    /**
     * Attempts to repair common JSON issues returned by LLMs.
     */
    public static repairJson(jsonString: string, isTruncated: boolean = false): any {
        let parsed: any = null;
        
        let stringToParse = jsonString;
        if (isTruncated) {
            stringToParse = this.salvageTruncatedJson(stringToParse);
        }

        try {
            parsed = JSON.parse(stringToParse);
        } catch (e) {
            let fixedJson = stringToParse;

            // Fix 1: Missing closing brace before comma
            fixedJson = fixedJson.replace(/"([^"]+)":\s*"((?:[^"\\]|\\.)*)"\s*\n\s*,\s*\n\s*\{/g, (match, field, value) => {
                const indentMatch = match.match(/\n(\s*),\s*\n/);
                const indent = indentMatch ? indentMatch[1] : '    ';
                return `"${field}": "${value}"\n${indent}},\n${indent}{`;
            });

            // Fix 2: Unescaped backslashes
            fixedJson = fixedJson.replace(/\\(?![\\"/nrtbfu])/g, '\\\\');

            try {
                // Try JSON5 parsing which allows unquoted keys, trailing commas, etc.
                parsed = JSON5.parse(fixedJson);
            } catch (e2) {
                // Fix 3: Aggressive escaping
                fixedJson = stringToParse.replace(/\\/g, '\\\\')
                    .replace(/\\\\n/g, '\\n')
                    .replace(/\\\\"/g, '\\"')
                    .replace(/\\\\r/g, '\\r')
                    .replace(/\\\\t/g, '\\t')
                    .replace(/\\\\b/g, '\\b')
                    .replace(/\\\\f/g, '\\f');

                // Fix 4: Missing closing brace before comma (retry)
                fixedJson = fixedJson.replace(/"([^"]+)":\s*"((?:[^"\\]|\\.)*)"\s*\n\s*,\s*\n\s*\{/g, (match, field, value) => {
                    const indentMatch = match.match(/\n(\s*),\s*\n/);
                    const indent = indentMatch ? indentMatch[1] : '    ';
                    return `"${field}": "${value}"\n${indent}},\n${indent}{`;
                });

                try {
                    parsed = JSON5.parse(fixedJson);
                } catch (e3) {
                    // Last resort: try salvaging as truncated JSON even if not explicitly flagged
                    try {
                        const salvaged = this.salvageTruncatedJson(jsonString);
                        parsed = JSON5.parse(salvaged);
                        console.warn('⚠️ [JSON REPAIR] Salvaged silently truncated JSON (not flagged by SDK).');
                    } catch (e4) {
                        console.error('❌ JSON parsing failed after all fix attempts (including truncation salvage).');
                        throw e3;
                    }
                }
            }
        }
        return this.normalizeWireResponse(parsed);
    }

    /**
     * Lossless, idempotent Compact Wire Schema Normalizer.
     * Expands compact LLM wire keys (`qn`, `s`, `an`, `fb`, `rubric`, `subRubrics`, `qMax`,
     * and per-annotation `a`, `t`, `l`, `o`, `q`, `r`, `p`, `vp`) into the full canonical
     * internal TypeScript shape while preserving 100% backward compatibility with legacy verbose JSON.
     */
    public static normalizeWireResponse(parsed: any): any {
        if (!parsed || typeof parsed !== 'object') return parsed;

        // Batch MCQ wrapper (`{"results":[...]}`)
        if (Array.isArray(parsed.results)) {
            parsed.results = parsed.results.map((item: any) => this.normalizeWireResponse(item));
            return parsed;
        }

        if (parsed.questionNumber === undefined && parsed.qn !== undefined) {
            parsed.questionNumber = String(parsed.qn);
        }

        if (!parsed.studentScore && Array.isArray(parsed.s) && parsed.s.length >= 2) {
            const awarded = Number(parsed.s[0] ?? 0);
            const total = Number(parsed.s[1] ?? 0);
            parsed.studentScore = {
                awardedMarks: awarded,
                totalMarks: total,
                scoreText: `${awarded}/${total}`,
            };
        }

        if (parsed.overallFeedback === undefined && typeof parsed.fb === 'string') {
            parsed.overallFeedback = parsed.fb;
        }

        if (!parsed.meta && typeof parsed.qMax === 'number') {
            parsed.meta = { question_total_marks: parsed.qMax };
        }

        const normalizeRubricObject = (rubric: any) => {
            if (!rubric || typeof rubric !== 'object' || Array.isArray(rubric)) return;
            if (!rubric.scoringType && typeof rubric.type === 'string' && rubric.type.trim()) {
                rubric.scoringType = rubric.type.trim();
            }
            if (Array.isArray(rubric.aoBreakdown)) {
                rubric.aoBreakdown.forEach((item: any) => {
                    if (!item || typeof item !== 'object') return;
                    if (!item.ao && typeof item.code === 'string' && item.code.trim()) {
                        item.ao = item.code.trim();
                    }
                    if (item.awardedMarks === undefined) {
                        const rawAward = item.awarded ?? item.marks ?? item.score;
                        if (rawAward !== undefined && rawAward !== null && rawAward !== '' && Number.isFinite(Number(rawAward))) {
                            item.awardedMarks = Number(rawAward);
                        }
                    }
                    if (item.maxMarks === undefined && item.max !== undefined && item.max !== null && item.max !== '' && Number.isFinite(Number(item.max))) {
                        item.maxMarks = Number(item.max);
                    }
                    if (item.level === undefined && item.awardedLevel !== undefined) {
                        item.level = item.awardedLevel;
                    }
                });
            }
        };

        if (parsed.rubricEvaluation === undefined && parsed.rubric !== undefined) {
            parsed.rubricEvaluation = parsed.rubric;
        }
        normalizeRubricObject(parsed.rubricEvaluation);

        if (parsed.subQuestionRubrics === undefined && parsed.subRubrics !== undefined) {
            parsed.subQuestionRubrics = parsed.subRubrics;
        }
        if (parsed.subQuestionRubrics && typeof parsed.subQuestionRubrics === 'object' && !Array.isArray(parsed.subQuestionRubrics)) {
            Object.values(parsed.subQuestionRubrics).forEach((subRubric: any) => normalizeRubricObject(subRubric));
        }

        if (parsed.schemeMismatchOverride === undefined && parsed.smo !== undefined) {
            parsed.schemeMismatchOverride = Boolean(parsed.smo);
        }

        if (parsed.scoringMode === undefined && parsed.mode !== undefined) {
            const rawMode = String(parsed.mode).trim().toUpperCase();
            if (rawMode === 'HOLISTIC' || rawMode === 'LEVEL_OF_RESPONSE' || rawMode === 'LOR') {
                parsed.scoringMode = 'HOLISTIC';
            } else if (rawMode === 'ADDITIVE' || rawMode === 'POINT_BASED') {
                parsed.scoringMode = 'ADDITIVE';
            }
        }

        const rawAnnos = Array.isArray(parsed.annotations)
            ? parsed.annotations
            : Array.isArray(parsed.an)
                ? parsed.an
                : Array.isArray(parsed.annos)
                    ? parsed.annos
                    : null;

        if (rawAnnos) {
            const actionAlias: Record<string, string> = {
                t: 'tick',
                x: 'cross',
                p: 'partial',
                c: 'circle',
                na: 'not_attempted',
            };

            parsed.annotations = rawAnnos.map((a: any) => {
                if (!a || typeof a !== 'object') return a;
                const rawAction = String(a.action ?? a.a ?? 'tick').trim();
                const action = actionAlias[rawAction] || rawAction;
                const text = a.text !== undefined ? a.text : (a.t !== undefined ? a.t : '');
                const line_id = a.line_id !== undefined ? a.line_id : (a.l !== undefined ? a.l : null);
                const linked_ocr_id = a.linked_ocr_id !== undefined ? a.linked_ocr_id : (a.o !== undefined ? a.o : null);
                const subQuestion = a.subQuestion !== undefined ? a.subQuestion : (a.q !== undefined ? a.q : '');
                const reasoning = a.reasoning !== undefined ? a.reasoning : (a.r !== undefined ? a.r : '');

                let visual_position = a.visual_position !== undefined ? a.visual_position : a.vp;
                if (visual_position && typeof visual_position === 'object' && !Array.isArray(visual_position)) {
                    if (visual_position.width === undefined && visual_position.w !== undefined) {
                        visual_position = {
                            x: visual_position.x,
                            y: visual_position.y,
                            width: visual_position.w,
                            height: visual_position.h,
                        };
                    }
                } else if (visual_position === undefined) {
                    visual_position = line_id || linked_ocr_id ? 'end' : null;
                }

                let pageIndex = typeof a.pageIndex === 'number' ? a.pageIndex : (typeof a.p === 'number' ? a.p : undefined);
                if (pageIndex === undefined) {
                    const idProbe = String(line_id || linked_ocr_id || '');
                    const pm = idProbe.match(/^p(\d+)_/i);
                    pageIndex = pm ? parseInt(pm[1], 10) : 0;
                }

                const ocr_match_status =
                    a.ocr_match_status ||
                    (linked_ocr_id
                        ? 'MATCHED'
                        : String(line_id || '').includes('visual_drawing') ||
                            (visual_position && typeof visual_position === 'object')
                          ? 'VISUAL'
                          : 'UNMATCHED');

                return {
                    ...a,
                    action,
                    text,
                    line_id,
                    step_id: a.step_id || line_id || undefined,
                    linked_ocr_id,
                    subQuestion,
                    reasoning,
                    pageIndex,
                    visual_position,
                    ocr_match_status,
                    student_text: a.student_text ?? a.st ?? '',
                };
            });
        }

        return parsed;
    }

    /**
     * Post-processes the AI response: mark limits, page correction, score recalculation, and UI Polish.
     */
    public static postProcessMarkingResponse(
        parsedResponse: any,
        normalizedScheme: NormalizedMarkingScheme | null | undefined,
        subQuestionPageMap: Record<string, number[]>,
        inputQuestionNumber: string
    ): any {
        if (!parsedResponse) return null;

        // =====================================================================
        // 🔧 FIX 1: GHOST MARK PROTECTION
        // Ensure UNMATCHED marks have unique IDs so they survive deduplication.
        // 1. Mapper Truth Consistency (Page Assignments)
        if (subQuestionPageMap && Object.keys(subQuestionPageMap).length > 0 && parsedResponse.annotations) {
            parsedResponse.annotations.forEach((anno: any) => {
                let subQ = anno.subQuestion;
                if (!subQ && anno.line_id) {
                    const match = anno.line_id.match(/line_\d+([a-z]+)/i);
                    if (match) subQ = match[1];
                }
                if (!subQ && anno.reasoning) {
                    const reasonMatch = anno.reasoning.match(/\[(\d*[a-z]+)\]/i);
                    if (reasonMatch) subQ = reasonMatch[1];
                }

                if (subQ) {
                    const cleanSubQ = String(subQ).trim().toLowerCase();
                    const normalizedSubQ = cleanSubQ.replace(/^\d+[\s()]*|[\s()]+/g, '');
                    const dotStripped = normalizedSubQ.startsWith('.') ? normalizedSubQ.substring(1) : normalizedSubQ;
                    const allowedPages = subQuestionPageMap[cleanSubQ] ?? subQuestionPageMap[normalizedSubQ] ?? subQuestionPageMap[dotStripped];
                    if (allowedPages !== undefined && Array.isArray(allowedPages)) {
                        if (!allowedPages.includes(anno.pageIndex)) {
                            anno.pageIndex = allowedPages[0];
                        }
                    }
                }
            });
        }

        // 2. Data Sanitization & Deduplication
        if (parsedResponse.annotations) {
            parsedResponse.annotations = parsedResponse.annotations.map((anno: any) => {
                const aiId = anno.line_id || anno.step_id || anno.lineId;
                if (aiId) {
                    anno.line_id = aiId;
                    anno.step_id = aiId;
                }
                if (anno.student_text) {
                    anno.student_text = anno.student_text.replace(/&/g, ' ').replace(/\\/g, '').replace(/\s+/g, ' ').trim();
                }
                if (anno.action === 'null') anno.action = '';
                if (anno.text === 'null') anno.text = '';

                // Mark code deduplication
                if (anno.text && typeof anno.text === 'string') {
                    const codes = anno.text.trim().split(/\s+/);
                    const processedCodes: string[] = [];
                    const seenZeroCodes = new Set<string>();
                    codes.forEach(code => {
                        if (code.endsWith('0')) {
                            if (!seenZeroCodes.has(code)) {
                                seenZeroCodes.add(code);
                                processedCodes.push(code);
                            }
                        } else {
                            processedCodes.push(code);
                        }
                    });
                    anno.text = processedCodes.join(' ');
                }
                return anno;
            });

            // 3. Merging Disabled (Option A)
            // We now allow multiple annotations to share the same line_id and action
            // to support cascading marks (e.g. M1 and A1 on the same line).
            // No changes needed here, just removing the previous merging logic.
        }

        // 4. Strict Mark Limit Enforcement (DISABLED - Using Pipeline Guillotine)
        if (normalizedScheme && parsedResponse.annotations) {
            // console.log(`🛡️ [PIPELINE-SAFETY] Skipping early limit enforcement for Q${inputQuestionNumber}. Trusting downstream Guillotine.`);
            // this.enforceMarkLimits(parsedResponse, normalizedScheme, inputQuestionNumber);
        }

        // =====================================================================
        // 🔧 FIX 2: ATOMIC MATH SCORING & LEVEL-OF-RESPONSE GUARD
        // PREVENTS "968/4" BUG by treating Math as atomic "1 mark",
        // while preserving Level-of-Response (LoR) rubric scores for English.
        // =====================================================================
        const scoringDecision = resolveQuestionScoringMode({
            wireMode: parsedResponse.scoringMode,
            rubricEvaluation: parsedResponse.rubricEvaluation,
            annotations: parsedResponse.annotations,
            scheme: normalizedScheme,
            studentScore: parsedResponse.studentScore
        });
        const isLoR = scoringDecision.mode === 'HOLISTIC';
        if (isLoR && !parsedResponse.rubricEvaluation) {
            parsedResponse.rubricEvaluation = synthesizeHolisticRubricEvaluation({
                studentScore: parsedResponse.studentScore,
                annotations: parsedResponse.annotations,
                overallFeedback: parsedResponse.overallFeedback || parsedResponse.overallPerformanceSummary,
                scheme: normalizedScheme
            });
        }

        if (isLoR) {
            const evalMax = Number(parsedResponse.rubricEvaluation?.maxMarks || 0);
            const spagObj = parsedResponse.rubricEvaluation?.spag && typeof parsedResponse.rubricEvaluation.spag === 'object'
                ? parsedResponse.rubricEvaluation.spag
                : null;
            const spagMax = spagObj ? Math.max(0, Number(spagObj.maxMarks || 0)) : 0;
            const spagAwarded = spagObj
                ? Math.max(0, Math.min(Number(spagObj.awardedMarks || 0), spagMax > 0 ? spagMax : 99))
                : 0;
            const schemeTotal = Number(normalizedScheme?.totalMarks || 0);
            const schemeContentMax = Number((normalizedScheme as any)?.contentMaxMarks || 0);
            const systemMax = schemeTotal || evalMax || 0;
            let authoritativeTotal = this.resolveBudget(parsedResponse.meta, systemMax, inputQuestionNumber) || systemMax;
            let rubricAwarded = Number(parsedResponse.rubricEvaluation.awardedMarks ?? parsedResponse.studentScore?.awardedMarks ?? 0);

            const aoArr: any[] = Array.isArray(parsedResponse.rubricEvaluation.aoBreakdown)
                ? parsedResponse.rubricEvaluation.aoBreakdown
                : [];
            const hasNumericAo = aoArr.some(
                (b: any) => b && typeof b === 'object' && (Number(b.maxMarks) > 0 || Number(b.awardedMarks) > 0)
            );
            if (hasNumericAo) {
                const sumAo = aoArr.reduce(
                    (s: number, b: any) => s + (Number(b.awardedMarks) || 0),
                    0
                );
                if (aoArr.length > 1 || sumAo > 0) {
                    rubricAwarded = sumAo;
                }
            }

            const aoIncludesSpag =
                hasNumericAo &&
                aoArr.some((b: any) => /spag|ao4|ao6/i.test(String(b?.ao || b?.label || '')) && Number(b?.maxMarks || 0) > 0);
            const rawStudentAwarded = Number(parsedResponse.studentScore?.awardedMarks ?? NaN);
            const rawStudentTotal = Number(parsedResponse.studentScore?.totalMarks ?? NaN);
            if (Number.isFinite(rawStudentTotal) && rawStudentTotal > 0) {
                (parsedResponse as any)._rawAiStatedTotalMarks = Math.round(rawStudentTotal);
            }

            if (spagMax > 0 && !aoIncludesSpag && evalMax > 0) {
                const evalTotalWithSpag = evalMax + spagMax;
                const alreadyIncludedInEval =
                    (schemeContentMax > 0 && evalMax >= schemeContentMax + spagMax) ||
                    (rawStudentTotal === evalMax && rawStudentAwarded === rubricAwarded && evalMax !== schemeContentMax);
                if (!alreadyIncludedInEval) {
                    if (evalTotalWithSpag > authoritativeTotal) {
                        authoritativeTotal = evalTotalWithSpag;
                    }
                    if (
                        rawStudentAwarded === rubricAwarded + spagAwarded ||
                        authoritativeTotal === evalTotalWithSpag
                    ) {
                        rubricAwarded += spagAwarded;
                    }
                }
            }

            if (authoritativeTotal > 0) {
                rubricAwarded = Math.max(0, Math.min(rubricAwarded, authoritativeTotal));
            }
            parsedResponse.rubricEvaluation.awardedMarks = rubricAwarded;
            if (authoritativeTotal > 0) {
                parsedResponse.rubricEvaluation.maxMarks = authoritativeTotal;
            }
            parsedResponse.studentScore = {
                awardedMarks: rubricAwarded,
                totalMarks: authoritativeTotal,
                scoreText: `${rubricAwarded}/${authoritativeTotal}`
            };
        } else if (parsedResponse.studentScore) {
            const rawStatedAwarded = Number(parsedResponse.studentScore?.awardedMarks);
            if (Number.isFinite(rawStatedAwarded)) {
                (parsedResponse as any)._rawAiStatedAwardedMarks = rawStatedAwarded;
            }

            const normSubKey = (k: string) => String(k || '').trim().toLowerCase().replace(/^q/i, '').replace(/[()\s]/g, '').replace(/^0+(?=\d)/, '');
            const subRubricMap = new Map<string, any>();
            if (parsedResponse.subQuestionRubrics && typeof parsedResponse.subQuestionRubrics === 'object') {
                for (const [rk, rv] of Object.entries(parsedResponse.subQuestionRubrics)) {
                    if (rv && typeof rv === 'object') {
                        subRubricMap.set(normSubKey(rk), rv);
                    }
                }
            }

            let awarded = 0;
            // Add authoritative scores from any composite LoR subQuestionRubrics first
            for (const [, rubric] of subRubricMap.entries()) {
                const contentAwarded = Math.max(0, Number(rubric.awardedMarks || 0));
                const spagAwarded = rubric.spag ? Math.max(0, Number(rubric.spag.awardedMarks || 0)) : 0;
                awarded += contentAwarded + spagAwarded;
            }

            const subMaxMap: Record<string, number> = (normalizedScheme as any)?.subQuestionMaxScores || {};
            const lookupSubBudget = (subQ: string): number => {
                if (!subQ || subQ === '__main__') return 99;
                const cleanSubQ = String(subQ).trim().replace(/^0+(?=\d)/, '');
                const suffix = cleanSubQ.replace(/^\d+/, '');
                const dotStripped = suffix.replace(/^\./, '');
                const explicit =
                    subMaxMap[subQ] ??
                    subMaxMap[cleanSubQ] ??
                    subMaxMap[suffix] ??
                    subMaxMap[dotStripped];
                if (typeof explicit === 'number' && explicit > 0) return explicit;
                // Fallback normalized lookup
                const targetNorm = normSubKey(subQ);
                for (const [k, v] of Object.entries(subMaxMap)) {
                    if (normSubKey(k) === targetNorm && Number(v) > 0) return Number(v);
                }
                return 99;
            };

            const subBuckets = new Map<string, any[]>();
            parsedResponse.annotations.forEach((anno: any) => {
                // Skip annotations belonging to a sub-question scored via subQuestionRubrics
                if (anno.subQuestion && subRubricMap.has(normSubKey(anno.subQuestion))) {
                    return;
                }
                const bucketKey = anno.subQuestion ? String(anno.subQuestion).trim() : '__main__';
                if (!subBuckets.has(bucketKey)) subBuckets.set(bucketKey, []);
                subBuckets.get(bucketKey)!.push(anno);
            });

            // Identify mixed-mode composite LoR sub-questions (e.g. Q7e = 14m Level-of-Response inside additive Q7)
            // where the LLM emitted qualitative band tags ("L3 Argument", "L2 Eval") without a `subRubrics` entry.
            const QUALITATIVE_LOR_TAG_REGEX = /^(?:L\s*[1-5]|Level\s*[1-5])\b/i;
            const syntheticLorBuckets: Array<{ bucketKey: string; subBudget: number; bucketAnns: any[] }> = [];

            for (const [bucketKey, bucketAnns] of subBuckets.entries()) {
                const subBudget = lookupSubBudget(bucketKey);
                const hasExplicitSubBudget = subBudget > 0 && subBudget < 99;
                const isQualitativeLorSubBucket =
                    bucketKey !== '__main__' &&
                    hasExplicitSubBudget &&
                    subBudget >= 6 &&
                    !subRubricMap.has(normSubKey(bucketKey)) &&
                    bucketAnns.some((a: any) => QUALITATIVE_LOR_TAG_REGEX.test(String(a?.text || '').trim())) &&
                    bucketAnns.every((a: any) => {
                        const t = String(a?.text || '').trim();
                        return !/^[+]?\d+$/.test(t) && !/^[BMAPC]\d+$/i.test(t);
                    });

                if (isQualitativeLorSubBucket) {
                    syntheticLorBuckets.push({ bucketKey, subBudget, bucketAnns });
                    continue;
                }

                const effectiveMap = computeBucketEffectiveMarkValues(bucketAnns, subBudget, {
                    bypassSubGuillotineForGeneric: !hasExplicitSubBudget
                });
                let bucketAwarded = 0;

                for (const anno of bucketAnns) {
                    const text = (anno.text || '').trim();
                    const action = (anno.action || '').toLowerCase();
                    const isUnattempted = action === 'not_attempted' || anno.isUnattempted === true;
                    const isPositive = !isUnattempted && action !== 'circle' && text && (action === 'tick' || action === 'mark' || !action.includes('cross'));

                    if (isPositive) {
                        if (effectiveMap.has(anno)) {
                            bucketAwarded += effectiveMap.get(anno)!;
                        } else if (/[\\{}=\^_\(\)]/.test(text) || text.includes('sqrt') || text.includes('frac')) {
                            bucketAwarded += 1;
                        } else {
                            bucketAwarded += 1;
                        }
                    }
                }

                awarded += hasExplicitSubBudget ? Math.min(bucketAwarded, subBudget) : bucketAwarded;
            }

            // Reconcile any qualitative-only composite LoR sub-question(s) from the AI's stated holistic score delta
            if (syntheticLorBuckets.length > 0 && Number.isFinite(rawStatedAwarded) && rawStatedAwarded > awarded) {
                const remainingDelta = rawStatedAwarded - awarded;
                const totalSyntheticMax = syntheticLorBuckets.reduce((s, b) => s + b.subBudget, 0);
                if (!parsedResponse.subQuestionRubrics || typeof parsedResponse.subQuestionRubrics !== 'object') {
                    parsedResponse.subQuestionRubrics = {};
                }
                let allocatedSoFar = 0;
                syntheticLorBuckets.forEach((b, idx) => {
                    const share =
                        idx === syntheticLorBuckets.length - 1
                            ? remainingDelta - allocatedSoFar
                            : Math.round((remainingDelta * b.subBudget) / Math.max(1, totalSyntheticMax));
                    const clamped = Math.max(0, Math.min(b.subBudget, share));
                    allocatedSoFar += clamped;
                    awarded += clamped;
                    parsedResponse.subQuestionRubrics[b.bucketKey] = {
                        scoringType: 'SINGLE_AO_LOR',
                        awardedMarks: clamped,
                        maxMarks: b.subBudget,
                        rubricStamp: `[${clamped}/${b.subBudget} marks]`,
                        aoBreakdown: [],
                    };
                });
            }

            const pointRubric =
                parsedResponse.rubricEvaluation?.scoringType === 'POINT_BASED'
                    ? parsedResponse.rubricEvaluation
                    : null;
            if (parsedResponse.annotations.length === 0 && subRubricMap.size === 0 && pointRubric) {
                let rubricAwarded = Number(pointRubric.awardedMarks);
                if (!Number.isFinite(rubricAwarded) && Array.isArray(pointRubric.aoBreakdown)) {
                    const finiteVals = pointRubric.aoBreakdown
                        .map((b: any) => Number(b?.awardedMarks))
                        .filter((v: number) => Number.isFinite(v));
                    if (finiteVals.length > 0) {
                        rubricAwarded = finiteVals.reduce((s: number, v: number) => s + v, 0);
                    }
                }
                if (
                    Number.isFinite(rubricAwarded) &&
                    rubricAwarded > 0 &&
                    Number.isFinite(rawStatedAwarded) &&
                    rawStatedAwarded > 0
                ) {
                    awarded = Math.min(rubricAwarded, rawStatedAwarded);
                }
            }

            const systemMax = normalizedScheme?.totalMarks || 0;
            const aiScoreTotal = Number(parsedResponse.studentScore?.totalMarks || 0);
            if (Number.isFinite(aiScoreTotal) && aiScoreTotal > 0) {
                (parsedResponse as any)._rawAiStatedTotalMarks = Math.round(aiScoreTotal);
            }
            const authoritativeTotal = this.resolveBudget(parsedResponse.meta, systemMax, inputQuestionNumber, aiScoreTotal);
            const rubricMax = pointRubric ? Number(pointRubric.maxMarks || 0) : 0;
            const finalTotal = authoritativeTotal || systemMax || rubricMax;

            awarded = Math.min(awarded, finalTotal > 0 ? finalTotal : 99);

            parsedResponse.studentScore.awardedMarks = awarded;
            parsedResponse.studentScore.totalMarks = finalTotal;
            parsedResponse.studentScore.scoreText = `${awarded}/${finalTotal}`;

            if (pointRubric) {
                pointRubric.awardedMarks = awarded;
                if (finalTotal > 0) {
                    pointRubric.maxMarks = finalTotal;
                }
                if (typeof pointRubric.rubricStamp === 'string') {
                    const fracMatch = pointRubric.rubricStamp.match(/\b(\d+)\s*\/\s*(\d+)\b/);
                    if (!fracMatch || `${fracMatch[1]}/${fracMatch[2]}` !== `${awarded}/${finalTotal}`) {
                        pointRubric.rubricStamp = `[${awarded}/${finalTotal} marks]`;
                    }
                }
                if (Array.isArray(pointRubric.aoBreakdown) && pointRubric.aoBreakdown.length === 1 && pointRubric.aoBreakdown[0]) {
                    pointRubric.aoBreakdown[0].awardedMarks = awarded;
                    if (finalTotal > 0) {
                        pointRubric.aoBreakdown[0].maxMarks = finalTotal;
                    }
                }
            }
        }

        // 6. Drawing Box Resize Logic
        this.fixOversizedDrawings(parsedResponse);

        return parsedResponse;
    }

    private static enforceMarkLimits(parsedResponse: any, normalizedScheme: any, qNum: string): void {
        const marksList: any[] = [...(normalizedScheme.marks || [])];
        if (normalizedScheme.subQuestionMarks) {
            Object.values(normalizedScheme.subQuestionMarks).forEach((sm: any) => {
                if (Array.isArray(sm)) marksList.push(...sm);
                else if (sm?.marks) marksList.push(...sm.marks);
            });
        }

        const limitMap = new Map<string, number>();
        let floatingPool = 0;
        marksList.forEach(m => {
            const code = (m.mark || '').trim();
            if (code) {
                limitMap.set(code, (limitMap.get(code) || 0) + 1);
                if (normalizedScheme.isGeneric) limitMap.set(code, 99);
                if (/^\d+$/.test(code)) floatingPool += parseInt(code, 10);
            }
        });

        // 🔧 FIX 3: Loose Check for Generic Mode
        const isLooseMode = marksList.length === 0 || normalizedScheme.isGeneric;

        const validAnnos: any[] = [];
        const usage = new Map<string, number>();
        parsedResponse.annotations.forEach((anno: any) => {
            const tokens = (anno.text || '').trim().split(/[\s,|+]+/).filter(t => t.length > 0);
            const valid: string[] = [];

            const isMathText = tokens.some(t => /[\\=\d]/.test(t) && !/^[BMAPC]\d+$/.test(t));

            if (isLooseMode || isMathText) {
                valid.push(...tokens);
            } else {
                tokens.forEach(t => {
                    const code = t.split(/[^a-zA-Z0-9]/)[0];
                    const count = usage.get(code) || 0;
                    const limit = limitMap.get(code) || (code.endsWith('0') ? 99 : 0);

                    if (count < limit) {
                        valid.push(t);
                        usage.set(code, count + 1);
                    } else if (/^[BMAPC][1-9]$/i.test(code) && floatingPool > 0) {
                        const val = parseInt(code.match(/(\d+)$/)?.[1] || '1', 10);
                        if (floatingPool >= val) {
                            valid.push(t);
                            floatingPool -= val;
                        }
                    }
                });
            }

            if (valid.length > 0) {
                anno.text = valid.join(' ');
                validAnnos.push(anno);
            }
        });
        parsedResponse.annotations = validAnnos;
    }

    private static resolveBudget(meta: any, systemMax: number, qNum: string, fallbackAiTotal: number = 0): number {
        const isAiEstimated = meta?.isTotalEstimated === true || String(meta?.isTotalEstimated) === 'true';
        const metaTotal = Number(meta?.question_total_marks || 0);
        const aiTotal = (Number.isFinite(metaTotal) && metaTotal > 0)
            ? Math.round(metaTotal)
            : ((Number.isFinite(fallbackAiTotal) && fallbackAiTotal > 0) ? Math.round(fallbackAiTotal) : 0);
        const isDefault = [0, 20, 40, 100].includes(systemMax);

        if (aiTotal > 0 && (!isAiEstimated || isDefault)) return aiTotal;
        if (systemMax > 0 && !isDefault) return systemMax;
        return aiTotal || 0;
    }

    private static fixOversizedDrawings(parsedResponse: any): void {
        if (!parsedResponse.annotations) return;
        const uniqueSubQs = new Set(parsedResponse.annotations.map((a: any) => a.subQuestion).filter(s => s));
        const subQCount = uniqueSubQs.size || 1;
        const sortedSubQs = Array.from(uniqueSubQs).sort();

        parsedResponse.annotations.forEach((anno: any) => {
            if (anno.ocr_match_status === 'VISUAL' && anno.visual_position) {
                const w = parseFloat(anno.visual_position.width) || 0;
                const h = parseFloat(anno.visual_position.height) || 0;
                if (w >= 65 || h >= 65) {
                    const newSize = subQCount === 1 ? 45 : 70 / subQCount;
                    anno.visual_position.width = newSize;
                    anno.visual_position.height = newSize;

                    if (subQCount > 1 && anno.subQuestion) {
                        const idx = sortedSubQs.indexOf(anno.subQuestion);
                        if (idx !== -1) {
                            anno.visual_position.y = 15 + (idx * (70 / subQCount));
                        }
                    }
                }
            }
        });
    }

    private static salvageTruncatedJson(str: string): string {
        let stack: string[] = [];
        let inString = false;
        let escapeNext = false;
        
        // Quick sanitization: if it doesn't start with {, find the first {
        let startIdx = str.indexOf('{');
        if (startIdx === -1) startIdx = str.indexOf('[');
        if (startIdx !== -1) str = str.substring(startIdx);
        
        for (let i = 0; i < str.length; i++) {
            let char = str[i];
            if (escapeNext) {
                escapeNext = false;
                continue;
            }
            if (char === '\\') {
                escapeNext = true;
                continue;
            }
            if (char === '"') {
                inString = !inString;
                continue;
            }
            if (!inString) {
                if (char === '{' || char === '[') {
                    stack.push(char === '{' ? '}' : ']');
                } else if (char === '}' || char === ']') {
                    stack.pop();
                }
            }
        }
        
        let repaired = str;
        if (inString) repaired += '"';
        
        // Strip trailing incomplete key-value pairs like `"key": ` or `, "key"`
        repaired = repaired.replace(/,\s*(?:"[^"]*"?\s*:?\s*)?$/, '');
        repaired = repaired.replace(/([{\[])\s*"[^"]*"?\s*:\s*$/, '$1');
        
        while (stack.length > 0) {
            repaired += stack.pop();
        }
        
        return repaired;
    }
}