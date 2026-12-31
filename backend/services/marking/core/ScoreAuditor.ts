
import {
    parseAwardedMarkValue,
    parseAttemptedMarkWeight,
    computeBucketEffectiveMarkValues,
    normQuestionKey
} from '../../../domain/curriculum/index.js';

export class ScoreAuditor {

    /**
     * Faithfully migrates the original "parseScore" logic.
     */
    static parseScore(scoreInput: any): { awardedMarks: number; totalMarks: number; scoreText?: string } {
        if (!scoreInput) return { awardedMarks: 0, totalMarks: 0 };

        if (typeof scoreInput === 'object') {
            const awarded = parseFloat(scoreInput.awardedMarks);
            const total = parseFloat(scoreInput.totalMarks);
            if (!isNaN(awarded) && !isNaN(total) && total > 0) {
                return { awardedMarks: awarded, totalMarks: total };
            }
        }

        const scoreStr = String(typeof scoreInput === 'object' ? (scoreInput.scoreText || scoreInput.awardedMarks || '0') : scoreInput);
        if (scoreStr.includes('/')) {
            const parts = scoreStr.split('/');
            return {
                awardedMarks: parseFloat(parts[0]) || 0,
                totalMarks: parseFloat(parts[1]) || 0
            };
        }

        const numericValue = parseFloat(scoreStr);
        return {
            awardedMarks: isNaN(numericValue) ? 0 : numericValue,
            totalMarks: 0
        };
    }

    /**
     * Faithfully migrates "The Guillotine" (Strict Budget Enforcement)
     * with safe fallback for Generic Mode when sub-question marks are not printed on the image.
     */
    static enforceStrictBudget(
        annotations: any[],
        scheme: any,
        subQuestionRubrics?: Record<string, any> | null
    ): { annotations: any[], awardedMarks: number, inferredTotalMarks?: number } {
        const normSubKey = (k: string) => normQuestionKey(k);

        const rubricMap = new Map<string, any>();
        if (subQuestionRubrics && typeof subQuestionRubrics === 'object') {
            for (const [rk, rv] of Object.entries(subQuestionRubrics)) {
                if (rv && typeof rv === 'object') {
                    rubricMap.set(normSubKey(rk), rv);
                }
            }
        }

        const sanitizeValue = (text: string, action?: string) => parseAwardedMarkValue(text, action);

        const countAttemptedWeight = (text: string, action?: string) => parseAttemptedMarkWeight(text, action);

        const buckets: Record<string, any[]> = {};
        annotations.forEach(a => {
            const key = a.subQuestion || 'main';
            if (!buckets[key]) buckets[key] = [];
            buckets[key].push(a);
        });

        let grandTotal = 0;
        let inferredTotalMarks = 0;
        const survivorList: any[] = [];
        const isGeneric = Boolean(scheme?.isGeneric);
        const hasIncompleteBudgets = Boolean(scheme?.hasIncompleteSubQuestionBudgets);
        const schemeTotalMarks = Number(scheme?.totalMarks || scheme?.parentQuestionMarks || 0);
        const rawTotalAwardedMarks = annotations.reduce((sum, a) => {
            if (!a || a.action === 'cross' || a.action === 'circle' || a.action === 'not_attempted' || a.isUnattempted) return sum;
            return sum + sanitizeValue(a.text || '0', a.action);
        }, 0);
        const bypassSubGuillotineForGeneric = Boolean(
            isGeneric && (
                hasIncompleteBudgets ||
                schemeTotalMarks <= 0 ||
                rawTotalAwardedMarks <= schemeTotalMarks
            )
        );

        Object.keys(buckets).forEach(subQ => {
            const anns = buckets[subQ];
            let budget = 99;
            let hasExplicitSubBudget = false;

            if (scheme) {
                const cleanSubQ = String(subQ).trim().replace(/^0+(?=\d)/, '');
                const suffix = cleanSubQ.replace(/^\d+/, '');
                const dotStripped = suffix.replace(/^\./, '');

                const subMaxMap = scheme.subQuestionMaxScores || {};
                const explicitSubMax =
                    subMaxMap[subQ] ??
                    subMaxMap[cleanSubQ] ??
                    subMaxMap[suffix] ??
                    subMaxMap[dotStripped];

                if (typeof explicitSubMax === 'number' && explicitSubMax > 0) {
                    budget = explicitSubMax;
                    hasExplicitSubBudget = true;
                } else if (scheme.markBreakdown && scheme.markBreakdown[subQ]?.maxScore > 0) {
                    budget = scheme.markBreakdown[subQ].maxScore;
                    hasExplicitSubBudget = true;
                } else if (Array.isArray(scheme.subQuestions)) {
                    const match = (scheme.subQuestions as any[]).find((sq: any) => sq.label === subQ || sq.questionNumber === subQ);
                    if (match && Number(match.maxScore) > 0) {
                        budget = Number(match.maxScore);
                        hasExplicitSubBudget = true;
                    }
                } else if (Object.keys(buckets).length === 1 && Number(scheme.totalMarks) > 0) {
                    budget = Number(scheme.totalMarks);
                    hasExplicitSubBudget = true;
                }
            }

            // Never enforce a 0 budget! If budget is 0 or undefined, treat as unbounded (99)
            if (!budget || budget <= 0) {
                budget = 99;
            }

            const effectiveSubBudget = bypassSubGuillotineForGeneric ? 99 : budget;
            const normalizedBucketKey = normSubKey(subQ);
            const matchedRubric = rubricMap.get(normalizedBucketKey);

            if (matchedRubric) {
                // LoR sub-question governed by subQuestionRubrics: preserve all qualitative/flaw/SPaG
                // paragraph annotations and take score authoritatively from the rubric object.
                anns.forEach(a => survivorList.push(a));
                const contentAwarded = Math.max(0, Number(matchedRubric.awardedMarks || 0));
                const spagAwarded = matchedRubric.spag ? Math.max(0, Number(matchedRubric.spag.awardedMarks || 0)) : 0;
                const spagMax = matchedRubric.spag ? Math.max(0, Number(matchedRubric.spag.maxMarks || 0)) : 0;
                const contentMaxFromRubric = Math.max(0, Number(matchedRubric.maxMarks || 0));
                const rubricMax = contentMaxFromRubric + spagMax;
                const effectiveBudgetWithSpag = (
                    hasExplicitSubBudget && spagMax > 0 && contentMaxFromRubric > 0 && budget === contentMaxFromRubric
                )
                    ? budget + spagMax
                    : (hasExplicitSubBudget ? budget : (rubricMax > 0 ? rubricMax : effectiveSubBudget));
                const clampedContent = contentMaxFromRubric > 0 ? Math.min(contentAwarded, contentMaxFromRubric) : contentAwarded;
                const clampedSpag = spagMax > 0 ? Math.min(spagAwarded, spagMax) : spagAwarded;
                const subAwarded = effectiveBudgetWithSpag < 99
                    ? Math.min(clampedContent + clampedSpag, effectiveBudgetWithSpag)
                    : (clampedContent + clampedSpag);
                grandTotal += subAwarded;
                rubricMap.delete(normalizedBucketKey);

                if (hasExplicitSubBudget && !bypassSubGuillotineForGeneric) {
                    inferredTotalMarks += effectiveBudgetWithSpag;
                } else if (rubricMax > 0) {
                    inferredTotalMarks += rubricMax;
                }
                return;
            }

            // 🛡️ [ORDINAL MARK-POINT DETECTION]:
            // In CIE / Science mark schemes, sequential codes like M1, M2, M3 (or B1, B2) denote
            // ordinal 1-mark points ("Method point 1", "Method point 2") rather than a 2-mark weight.
            // Detect when a bucket uses ordinal indexing (without affecting genuine Maths multi-mark
            // codes like standalone B2 = 2 marks or M1 + A2 = 3 marks):
            //  1) Same mark letter appears with sequential indices starting at 1 (e.g. both M1 and M2), OR
            //  2) Explicit sub-question budget exists, total annotations <= budget, and raw attempted
            //     weight sum exceeds budget solely because an ordinal code (e.g. M2 alongside M0) was parsed as >1.
            const bucketEffectiveMap = computeBucketEffectiveMarkValues(anns, effectiveSubBudget, {
                bypassSubGuillotineForGeneric: !hasExplicitSubBudget || bypassSubGuillotineForGeneric
            });

            const resolveBucketMarkValue = (ann: any): number =>
                bucketEffectiveMap.has(ann) ? bucketEffectiveMap.get(ann)! : sanitizeValue(ann.text || '0', ann.action);

            const getMarkPriority = (ann: any): number => {
                const ch = String(ann?.text || '').trim().charAt(0).toUpperCase();
                if (ch === 'A') return 3;
                if (ch === 'B') return 2;
                return 1;
            };

            let currentVal = 0;
            let subInferredMax = 0;
            const indexed = anns.map((ann, origIdx) => {
                const isNonMark = ann.action === 'not_attempted' || ann.isUnattempted || ann.action === 'circle';
                const val = isNonMark ? 0 : resolveBucketMarkValue(ann);
                if (!isNonMark) {
                    const attemptedW = (ann.action === 'cross')
                        ? countAttemptedWeight(ann.text || '0', ann.action)
                        : Math.max(val, countAttemptedWeight(ann.text || '0', ann.action) > 1 && val === 1 ? 1 : countAttemptedWeight(ann.text || '0', ann.action));
                    subInferredMax += attemptedW;
                }
                return { ann, origIdx, isNonMark, val, priority: getMarkPriority(ann) };
            });

            const keptIdxSet = new Set<number>();
            // Always retain non-mark and 0-mark annotations
            for (const entry of indexed) {
                if (entry.isNonMark || entry.val <= 0) {
                    keptIdxSet.add(entry.origIdx);
                }
            }
            // Select positive mark annotations by A > B > M priority (preserving original order on ties)
            const positiveEntries = indexed
                .filter(e => !e.isNonMark && e.val > 0)
                .sort((a, b) => (b.priority - a.priority) || (a.origIdx - b.origIdx));
            for (const entry of positiveEntries) {
                if (currentVal + entry.val <= effectiveSubBudget) {
                    keptIdxSet.add(entry.origIdx);
                    currentVal += entry.val;
                }
            }
            // Restore kept annotations in original reading order
            const survivors = indexed.filter(e => keptIdxSet.has(e.origIdx)).map(e => e.ann);
            survivors.forEach(s => survivorList.push(s));
            grandTotal += currentVal;

            if (hasExplicitSubBudget && !bypassSubGuillotineForGeneric) {
                inferredTotalMarks += budget;
            } else if (isGeneric) {
                inferredTotalMarks += Math.max(currentVal, subInferredMax, 1);
            }
        });

        // Include any subQuestionRubrics entry that had no annotations emitted on the page
        for (const [, rubric] of rubricMap.entries()) {
            const contentAwarded = Math.max(0, Number(rubric.awardedMarks || 0));
            const spagAwarded = rubric.spag ? Math.max(0, Number(rubric.spag.awardedMarks || 0)) : 0;
            const rubricMax = Math.max(0, Number(rubric.maxMarks || 0)) + (rubric.spag ? Math.max(0, Number(rubric.spag.maxMarks || 0)) : 0);
            grandTotal += rubricMax > 0 ? Math.min(contentAwarded + spagAwarded, rubricMax) : (contentAwarded + spagAwarded);
            if (rubricMax > 0) inferredTotalMarks += rubricMax;
        }

        // If scheme had subQuestionMaxScores for unattempted sub-questions not in buckets, include them in inferredTotalMarks
        if (scheme?.subQuestionMaxScores && typeof scheme.subQuestionMaxScores === 'object') {
            const baseQ = String(scheme.questionNumber || '').trim();
            const allCanonicalSubKeys = Object.keys(scheme.subQuestionMaxScores).filter(
                k => baseQ && k !== baseQ && k.startsWith(baseQ) && Number(scheme.subQuestionMaxScores[k]) > 0
            );
            if (allCanonicalSubKeys.length > 0) {
                const fullSubSum = allCanonicalSubKeys.reduce((acc, k) => acc + Number(scheme.subQuestionMaxScores[k]), 0);
                if (fullSubSum > inferredTotalMarks) {
                    inferredTotalMarks = fullSubSum;
                }
            }
        }

        return {
            annotations: survivorList,
            awardedMarks: grandTotal,
            inferredTotalMarks: inferredTotalMarks > 0 ? inferredTotalMarks : undefined
        };
    }

    /**
     * Reconciles point-based question scores after strict budget enforcement.
     * In Generic Rubric Mode (or when no official scheme totalMarks exists),
     * preserves the AI's printed/stated total (`meta.question_total_marks`, falling back
     * to `studentScore.totalMarks`) whenever it is a valid positive integer,
     * never replacing a valid denominator with the annotation count.
     */
    static reconcilePointBasedScore(params: {
        enrichedAnnotations: any[];
        scheme: any;
        studentScore: any;
        meta?: any;
        subQuestionRubrics?: Record<string, any> | null;
        rubricEvaluation?: any;
    }): {
        annotations: any[];
        awardedMarks: number;
        totalMarks: number;
        scoreText: string;
        _authoritativeGenericScore?: boolean;
    } {
        const { enrichedAnnotations, scheme, studentScore, meta, subQuestionRubrics, rubricEvaluation } = params;
        const parsedScore = this.parseScore(studentScore);
        const strictResult = this.enforceStrictBudget(enrichedAnnotations, scheme, subQuestionRubrics);

        const isGeneric = Boolean(scheme?.isGeneric);
        const schemeTotal = Number(scheme?.totalMarks || 0);
        const metaTotalRaw = Number(meta?.question_total_marks || 0);
        const scoreTotalRaw = Number(parsedScore.totalMarks || 0);

        const aiAuthoritativeTotal =
            (Number.isFinite(metaTotalRaw) && metaTotalRaw > 0)
                ? Math.round(metaTotalRaw)
                : ((Number.isFinite(scoreTotalRaw) && scoreTotalRaw > 0) ? Math.round(scoreTotalRaw) : 0);

        let totalMarks = 0;
        let isAuthoritativeGeneric = false;

        if (isGeneric || schemeTotal <= 0) {
            if (aiAuthoritativeTotal > 0) {
                totalMarks = aiAuthoritativeTotal;
                isAuthoritativeGeneric = isGeneric;
            } else if (schemeTotal > 0) {
                totalMarks = (isGeneric && strictResult.inferredTotalMarks && strictResult.inferredTotalMarks > schemeTotal)
                    ? strictResult.inferredTotalMarks
                    : schemeTotal;
            } else {
                totalMarks = Math.max(
                    strictResult.awardedMarks,
                    strictResult.inferredTotalMarks || 0,
                    enrichedAnnotations.length
                );
            }
        } else {
            totalMarks = schemeTotal;
        }

        const isPointBasedRubric = rubricEvaluation?.scoringType === 'POINT_BASED';
        let baseAwarded = strictResult.awardedMarks;
        if (
            enrichedAnnotations.length === 0 &&
            (!subQuestionRubrics || Object.keys(subQuestionRubrics).length === 0) &&
            isPointBasedRubric
        ) {
            const rubricAwarded = Number(rubricEvaluation.awardedMarks);
            const parsedAwarded = Number(parsedScore.awardedMarks);
            if (
                Number.isFinite(rubricAwarded) &&
                rubricAwarded > 0 &&
                Number.isFinite(parsedAwarded) &&
                parsedAwarded > 0
            ) {
                baseAwarded = Math.min(rubricAwarded, parsedAwarded);
            }
        }

        const awardedMarks = totalMarks > 0
            ? Math.min(baseAwarded, totalMarks)
            : baseAwarded;

        if (isPointBasedRubric) {
            rubricEvaluation.awardedMarks = awardedMarks;
            if (totalMarks > 0) {
                rubricEvaluation.maxMarks = totalMarks;
            }
            if (typeof rubricEvaluation.rubricStamp === 'string') {
                const fracMatch = rubricEvaluation.rubricStamp.match(/\b(\d+)\s*\/\s*(\d+)\b/);
                if (!fracMatch || `${fracMatch[1]}/${fracMatch[2]}` !== `${awardedMarks}/${totalMarks}`) {
                    rubricEvaluation.rubricStamp = `[${awardedMarks}/${totalMarks} marks]`;
                }
            }
            if (Array.isArray(rubricEvaluation.aoBreakdown) && rubricEvaluation.aoBreakdown.length === 1 && rubricEvaluation.aoBreakdown[0]) {
                rubricEvaluation.aoBreakdown[0].awardedMarks = awardedMarks;
                if (totalMarks > 0) {
                    rubricEvaluation.aoBreakdown[0].maxMarks = totalMarks;
                }
            }
        }

        const result: {
            annotations: any[];
            awardedMarks: number;
            totalMarks: number;
            scoreText: string;
            _authoritativeGenericScore?: boolean;
        } = {
            annotations: strictResult.annotations,
            awardedMarks,
            totalMarks,
            scoreText: `${awardedMarks}/${totalMarks}`
        };

        if (isAuthoritativeGeneric) {
            result._authoritativeGenericScore = true;
        }

        return result;
    }

    /**
     * Level-of-Response (LoR) Score Integrity Guard (GCSE English Language & Literature).
     * Never sums integers from margin annotations (which are qualitative evidence badges like [AO2 L4]).
     * Instead, validates and reconciles the single-AO or dual-AO rubricEvaluation and emits
     * the 📊 [RUBRIC-AUDIT] structured log.
     */
    static reconcileLevelOfResponseScore(
        rubricEvaluation: any,
        studentScore: any,
        scheme: any,
        annotations: any[],
        questionId: string | number = '?'
    ): {
        awardedMarks: number;
        totalMarks: number;
        scoreText: string;
        rubricEvaluation: any;
    } {
        const parsedFallback = this.parseScore(studentScore);
        const schemeMax = Number(scheme?.totalMarks || scheme?.marks || 0);
        const schemeContentMax = Number(scheme?.contentMaxMarks || 0);
        const schemeSpagMax = Number(scheme?.spagMaxMarks || 0);
        const evalMax = Number(rubricEvaluation?.maxMarks || 0);
        let totalMarks = schemeMax > 0 ? schemeMax : (evalMax > 0 ? evalMax : parsedFallback.totalMarks);

        const getAoAwarded = (item: any) => item?.awardedMarks ?? item?.awarded ?? item?.marks ?? item?.score;
        const getAoMax = (item: any) => item?.maxMarks ?? item?.max ?? 0;
        const aoBreakdown: any[] = Array.isArray(rubricEvaluation?.aoBreakdown)
            ? rubricEvaluation.aoBreakdown
            : [];
        const hasNumericAoBreakdown = aoBreakdown.some(
            item => item && typeof item === 'object' && (Number(getAoMax(item)) > 0 || Number(getAoAwarded(item)) > 0)
        );

        let awardedMarks = Number(rubricEvaluation?.awardedMarks ?? parsedFallback.awardedMarks ?? 0);
        const scoringType = rubricEvaluation?.scoringType || rubricEvaluation?.type || (hasNumericAoBreakdown && aoBreakdown.length > 1 ? 'DUAL_AO_LOR' : 'SINGLE_AO_LOR');

        if (hasNumericAoBreakdown) {
            let sumAwarded = 0;
            let sumMax = 0;
            let anyExplicitAoAward = false;
            aoBreakdown.forEach(item => {
                if (item && typeof item === 'object' && !item.ao && typeof item.code === 'string' && item.code.trim()) {
                    item.ao = item.code.trim();
                }
                const rawAward = getAoAwarded(item);
                if (rawAward !== undefined && rawAward !== null && rawAward !== '' && !Number.isNaN(Number(rawAward))) {
                    anyExplicitAoAward = true;
                }
                const itemMax = Math.max(0, Number(getAoMax(item) || 0));
                const itemAwarded = Math.max(0, Math.min(Number(rawAward || 0), itemMax > 0 ? itemMax : 99));
                item.awardedMarks = itemAwarded;
                item.maxMarks = itemMax;
                sumAwarded += itemAwarded;
                sumMax += itemMax;
            });
            if (sumMax > 0 && totalMarks === 0) {
                totalMarks = sumMax;
            }
            if (anyExplicitAoAward && (aoBreakdown.length > 1 || sumAwarded > 0)) {
                if (sumAwarded > 0 || awardedMarks === 0) {
                    awardedMarks = sumAwarded;
                }
            }
        }

        // Reconcile standalone SPaG marks (e.g. AQA English Literature 30 + 4 SPaG = 34, History 16 + 4 = 20)
        // when the LLM reports content marks in rubricEvaluation.awardedMarks/maxMarks and SPaG separately in rubricEvaluation.spag.
        const spagObj = rubricEvaluation?.spag && typeof rubricEvaluation.spag === 'object' ? rubricEvaluation.spag : null;
        const spagMax = spagObj ? Math.max(0, Number(spagObj.maxMarks || 0)) : 0;
        const spagAwarded = spagObj
            ? Math.max(0, Math.min(Number(spagObj.awardedMarks || 0), spagMax > 0 ? spagMax : 99))
            : 0;
        const aoAlreadyIncludesSpag =
            hasNumericAoBreakdown &&
            aoBreakdown.some(
                item => /spag|ao4|ao6/i.test(String(item?.ao || item?.label || '')) && Number(item?.maxMarks || 0) > 0
            );

        let spagAddedSeparately = false;
        let contentAwardedForLog = awardedMarks;
        let contentMaxForLog = evalMax > 0 ? evalMax : totalMarks;

        if (spagMax > 0 && !aoAlreadyIncludesSpag && evalMax > 0) {
            const evalTotalWithSpag = evalMax + spagMax;
            const alreadyIncludedInEval =
                (schemeContentMax > 0 && evalMax >= schemeContentMax + spagMax) ||
                (parsedFallback.totalMarks === evalMax &&
                    parsedFallback.awardedMarks === awardedMarks &&
                    evalMax !== schemeContentMax);

            if (!alreadyIncludedInEval) {
                const expectedCombinedMax =
                    schemeMax > 0 && schemeMax >= evalTotalWithSpag
                        ? schemeMax
                        : (parsedFallback.totalMarks === evalTotalWithSpag ||
                           schemeSpagMax === spagMax ||
                           evalTotalWithSpag > totalMarks
                            ? evalTotalWithSpag
                            : totalMarks);
                if (expectedCombinedMax > totalMarks) {
                    totalMarks = expectedCombinedMax;
                }
                if (
                    parsedFallback.awardedMarks === awardedMarks + spagAwarded ||
                    expectedCombinedMax === evalTotalWithSpag ||
                    (schemeMax > 0 && schemeMax === evalTotalWithSpag)
                ) {
                    contentAwardedForLog = awardedMarks;
                    contentMaxForLog = evalMax;
                    awardedMarks = awardedMarks + spagAwarded;
                    spagAddedSeparately = true;
                }
            }
        }

        if (totalMarks > 0) {
            awardedMarks = Math.max(0, Math.min(awardedMarks, totalMarks));
        } else {
            awardedMarks = Math.max(0, awardedMarks);
        }

        const updatedEval: any = {
            ...(rubricEvaluation || {}),
            scoringType,
            awardedMarks,
            maxMarks: totalMarks,
            aoBreakdown,
            ...(spagObj ? { spag: { ...spagObj, awardedMarks: spagAwarded, maxMarks: spagMax } } : {})
        };

        const fmtLevel = (lvl: any) => {
            const s = String(lvl ?? '').trim();
            if (!s) return '';
            return /^L\d/i.test(s) ? ` (${s.toUpperCase()})` : ` (L${s})`;
        };

        // Ensure a clean, deterministic rubricStamp exists
        if (!updatedEval.rubricStamp || typeof updatedEval.rubricStamp !== 'string') {
            if (hasNumericAoBreakdown && aoBreakdown.length > 1) {
                const parts = aoBreakdown.map(b => {
                    return `${b.ao || b.code || 'AO'}: ${b.awardedMarks}/${b.maxMarks}${fmtLevel(b.level)}`;
                });
                updatedEval.rubricStamp = `[${parts.join(' + ')} = ${awardedMarks}/${totalMarks}]`;
            } else if (spagAddedSeparately) {
                const lvlTag = updatedEval.awardedLevel ? `L${updatedEval.awardedLevel}` : (updatedEval.levelLabel || 'Rubric');
                updatedEval.rubricStamp = `[${awardedMarks}/${totalMarks} · ${lvlTag} (${contentAwardedForLog}/${contentMaxForLog}) + SPaG ${spagAwarded}/${spagMax}]`;
            } else {
                const lvlLabel = updatedEval.levelLabel || (updatedEval.awardedLevel ? `Level ${updatedEval.awardedLevel}` : 'Rubric');
                updatedEval.rubricStamp = `[${lvlLabel} | ${awardedMarks}/${totalMarks} marks]`;
            }
        }

        const breakdownLog = hasNumericAoBreakdown
            ? aoBreakdown.map(b => `${b.ao || b.code || 'AO'}=${b.awardedMarks}/${b.maxMarks}${fmtLevel(b.level)}`).join(' + ')
            : (spagAddedSeparately
                ? `${updatedEval.levelLabel || 'LoR'}=${contentAwardedForLog}/${contentMaxForLog} + SPaG=${spagAwarded}/${spagMax}`
                : `${updatedEval.levelLabel || 'LoR'}=${awardedMarks}/${totalMarks}`);

        console.log(
            `📊 [RUBRIC-AUDIT] Q${questionId} (${scoringType}): ${breakdownLog} => Total=${awardedMarks}/${totalMarks} | Annotations=${annotations?.length || 0} (non-additive)`
        );

        return {
            awardedMarks,
            totalMarks,
            scoreText: `${awardedMarks}/${totalMarks}`,
            rubricEvaluation: updatedEval
        };
    }
}
