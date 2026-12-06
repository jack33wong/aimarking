import { useMemo } from 'react';
import type { DetectedQuestion, MarkingContext } from '../types';

export interface GroupedQuestion {
    questionNumber: string; // The main number, e.g., "1", "2"
    totalMarks: number;     // Sum of sub-questions
    awardedMarks: number | null; // Sum of awarded, or null if any missing
    sourceImageIndex: number; // Index of the first sub-question
    allImageIndices: number[]; // All pages this question touches
    subQuestions: string[]; // List of sub-question numbers
    hasResults: boolean;
}

export const useQuestionGrouping = (
    detectedQuestion: DetectedQuestion | null,
    markingContext?: MarkingContext
) => {
    // Flatten all questions first (supports detectedQuestion.examPapers, merges unmatched detectedQuestion.questions, and falls back to markingContext.questionResults)
    const allQuestions = useMemo(() => {
        const rootQuestions = (detectedQuestion as any)?.questions;
        if (detectedQuestion?.examPapers && detectedQuestion.examPapers.length > 0) {
            const epQuestions = detectedQuestion.examPapers.flatMap(paper =>
                (paper.questions || []).map(q => ({
                    ...q,
                    examPaper: paper
                }))
            );
            if (epQuestions.length > 0) {
                if (Array.isArray(rootQuestions) && rootQuestions.length > 0) {
                    const unmatchedRoot = rootQuestions
                        .filter((rq: any) => {
                            const rqNum = String(rq.questionNumber || rq.number || '').trim().toLowerCase();
                            const inEp = epQuestions.some((epq: any) =>
                                (rqNum && String(epq.questionNumber || '').trim().toLowerCase() === rqNum) ||
                                (rq.extractedQuestionText && (epq as any).extractedQuestionText && rq.extractedQuestionText === (epq as any).extractedQuestionText)
                            );
                            return !inEp && (rq.detection?.found === false || !rq.databaseQuestionText);
                        })
                        .map((q: any) => ({
                            ...q,
                            questionNumber: String(q.questionNumber || q.number || ''),
                            marks: q.marks || 0,
                            sourceImageIndex: q.sourceImageIndex ?? 0
                        }));
                    if (unmatchedRoot.length > 0) {
                        return [...epQuestions, ...unmatchedRoot];
                    }
                }
                return epQuestions;
            }
        }
        if (Array.isArray(rootQuestions) && rootQuestions.length > 0) {
            return rootQuestions.map((q: any) => ({
                ...q,
                questionNumber: String(q.questionNumber || q.number || ''),
                marks: q.marks || 0,
                sourceImageIndex: q.sourceImageIndex ?? 0
            }));
        }
        // Fallback: build question list directly from markingContext.questionResults
        if (markingContext?.questionResults && markingContext.questionResults.length > 0) {
            return markingContext.questionResults.map(r => ({
                questionNumber: r.number,
                marks: r.totalMarks || 0,
                sourceImageIndex: r.pageIndex ?? 0
            }));
        }
        return [];
    }, [detectedQuestion, markingContext]);

    // Group questions by main number
    const groupedQuestions = useMemo(() => {
        if (allQuestions.length === 0) return [];

        const groups: Record<string, GroupedQuestion> = {};
        const order: string[] = []; // Maintain order

        // 1. First pass: Structure the groups based on DetectedQuestion (Schema)
        allQuestions.forEach(q => {
            // Regex to extract main number (supports single-paper "15a" -> "15" and scoped multi-paper/section "P1·15a" -> "P1·15", "S2-4a" -> "S2-4")
            const match = q.questionNumber.match(/^((?:[PS]\d+[·-]\s*)?\d+)/i);
            const mainNum = match ? match[1] : q.questionNumber;

            if (!groups[mainNum]) {
                groups[mainNum] = {
                    questionNumber: mainNum,
                    totalMarks: 0,
                    awardedMarks: 0,
                    sourceImageIndex: q.sourceImageIndex || 0,
                    allImageIndices: q.sourceImageIndex !== undefined ? [q.sourceImageIndex] : [0],
                    subQuestions: [],
                    hasResults: false
                };
                order.push(mainNum);
            } else if (q.sourceImageIndex !== undefined && !groups[mainNum].allImageIndices.includes(q.sourceImageIndex)) {
                groups[mainNum].allImageIndices.push(q.sourceImageIndex);
            }

            groups[mainNum].totalMarks += (q.marks || 0);
            groups[mainNum].subQuestions.push(q.questionNumber);
        });

        // 2. Second pass: Aggregate actual RESULTS from MarkingContext
        if (markingContext && markingContext.questionResults) {
            Object.values(groups).forEach(group => {
                let groupAwarded = 0;

                // Filter results that match this main number prefix
                const relevantResults = markingContext.questionResults.filter(r => {
                    const rMatch = r.number.match(/^((?:[PS]\d+[·-]\s*)?\d+)/i);
                    const rMain = rMatch ? rMatch[1] : r.number;
                    return rMain === group.questionNumber;
                });

                if (relevantResults.length > 0) {
                    group.hasResults = true;
                    groupAwarded = relevantResults.reduce((sum, r) => sum + r.earnedMarks, 0);

                    // Update total marks from results if available
                    const resultsTotal = relevantResults.reduce((sum, r) => sum + r.totalMarks, 0);
                    if (resultsTotal > 0) {
                        group.totalMarks = resultsTotal;
                    }

                    // CRITICAL: Update sourceImageIndex if marking results have it (Backfill from AI analysis)
                    const validPageResult = relevantResults.find(r =>
                        (r.pageIndex !== undefined && r.pageIndex >= 0) ||
                        (r.parts && r.parts.some((p: any) => p.marks && p.marks.some((m: any) => m.pageIndex !== undefined && m.pageIndex >= 0)))
                    );

                    if (validPageResult) {
                        const pageIndices = new Set<number>(group.allImageIndices);

                        relevantResults.forEach(r => {
                            if (r.pageIndex !== undefined && r.pageIndex >= 0) {
                                pageIndices.add(r.pageIndex);
                            }
                            if (r.parts) {
                                r.parts.forEach((p: any) => {
                                    if (p.marks) {
                                        p.marks.forEach((m: any) => {
                                            if (m.pageIndex !== undefined && m.pageIndex >= 0) {
                                                pageIndices.add(m.pageIndex);
                                            }
                                        });
                                    }
                                });
                            }
                        });

                        group.allImageIndices = Array.from(pageIndices).sort((a, b) => a - b);

                        // Set the primary sourceImageIndex to the lowest index
                        if (group.allImageIndices.length > 0) {
                            group.sourceImageIndex = group.allImageIndices[0];
                        }
                    }
                }

                group.awardedMarks = group.hasResults ? groupAwarded : null;
            });
        }

        return order.map(k => groups[k]);
    }, [allQuestions, markingContext]);

    // Helper to determine color for a group
    const getGroupColor = (q: GroupedQuestion) => {
        if (!q.hasResults || q.awardedMarks === null) return 'neutral';
        if (q.totalMarks > 0) {
            const ratio = q.awardedMarks / q.totalMarks;
            if (q.awardedMarks === q.totalMarks) return 'green';
            if (ratio < 0.4) return 'red';
            return 'yellow';
        }
        return 'neutral';
    };

    return { groupedQuestions, getGroupColor };
};
