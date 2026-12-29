import type { StandardizedPage, PageOcrResult } from '../../types/markingRouter.js';
import type { QuestionResult } from '../../types/marking.js';
import type { EnrichedAnnotation } from '../../types/index.js';
import { SVGOverlayService } from './svgOverlayService.js';
import { ImageStorageService } from '../imageStorageService.js';
import { calculateOverallScore, calculateQuestionFirstPageScores, buildClassificationPageToSubQuestionMap, getQuestionSortValue } from './MarkingHelpers.js';
import { validateAndAuditPaperScoringInvariants } from '../../domain/marking/ScoringContract.js';
import type { OptionalQuestionGroup } from './ClassificationService.js';
import { createProgressData } from '../../utils/sseUtils.js';

/**
 * Resolves the 0-based output array index where the overall paper total score
 * (e.g. "60/75") should be stamped.
 *
 * Rules:
 * - Prefer an explicit `frontPage` cover if present.
 * - Otherwise always fall back to the first output page (index 0) — never stamp
 *   the total score on an interior or trailing `metadata` page (such as a blank
 *   overflow page, back cover, or diagram-only page pushed to the end).
 */
export function resolveTotalScoreStampPageIndex(
    standardizedPages: Array<{ pageIndex: number }>,
    allClassificationResults: Array<{ pageIndex: number; result?: any }>
): number {
    if (!Array.isArray(standardizedPages) || standardizedPages.length === 0) return 0;
    const frontPageIdx = standardizedPages.findIndex(p => {
        const cls = allClassificationResults.find(c => c.pageIndex === p.pageIndex)?.result;
        return cls?.category === 'frontPage';
    });
    return frontPageIdx >= 0 ? frontPageIdx : 0;
}

export class MarkingOutputService {

    /**
     * Generates the final output for the marking process.
     * Handles:
     * 1. Hybrid Resolution (Coordinate Snapping) [NEW]
     * 2. Score Calculation
     * 3. Annotation Grouping
     * 4. Page Sorting (Metadata -> Question Number -> Page Number)
     * 5. Annotation Drawing (SVG Overlay)
     * 6. Image Upload (for authenticated users)
     */
    static async generateOutput(
        standardizedPages: StandardizedPage[], // ✅ This comes in ALREADY SORTED by the Pipeline
        markingResults: QuestionResult[],
        classificationResult: any,
        allClassificationResults: any[],
        allPagesOcrData: PageOcrResult[],
        files: Express.Multer.File[],
        submissionId: string,
        options: { userId?: string; scopeLabel?: string; gradeText?: string; gradeTextPromise?: Promise<string | undefined>; authoritativePaperTotalMarks?: number | null; optionalGroups?: OptionalQuestionGroup[] },
        markingSchemesMap: Map<string, any>,
        progressCallback: (data: any) => void,
        MULTI_IMAGE_STEPS: string[]
    ) {
        const startTime = Date.now();
        const isAuthenticated = !!options.userId;

        // --- 1. Draw Annotations (Zones & Marks) ---
        // Compute authoritative paper scores & verify cross-layer invariants once before rendering any page.
        const { overallScore, totalPossibleScore, overallScoreText } = calculateOverallScore(markingResults, options.scopeLabel, options.authoritativePaperTotalMarks, options.optionalGroups);
        const questionFirstPageScores = calculateQuestionFirstPageScores(markingResults, classificationResult);
        validateAndAuditPaperScoringInvariants({
            allQuestionResults: markingResults,
            overallScore,
            totalPossibleScore,
            pageScoresMap: questionFirstPageScores
        });

        // We iterate through the standardizedPages in their CURRENT (Correct) order.
        // This order was established by the Pipeline's "Straightener" (Re-indexing) pass.
        const targetStampArrayIdx = resolveTotalScoreStampPageIndex(standardizedPages, allClassificationResults);
        const annotatedImagesBase64 = await Promise.all(standardizedPages.map(async (page, i) => {
            const pageIndex = page.pageIndex;
            // Find questions that belong to this page index
            // Note: markingResults have updated pageIndex from the Pipeline's Re-Indexing step
            const pageQuestions = markingResults.filter(r =>
                r.pageIndex === pageIndex ||
                r.annotations?.some(a => a.pageIndex === pageIndex) ||
                (r.sourceImageIndices && r.sourceImageIndices.includes(pageIndex))
            );


            // Render the image with annotations
            // Note: We need to adapt the existing logic slightly as the user provided a conceptual 'AnnotationService.overlayAnnotations'
            // but the original code used SVGOverlayService directly. I will adapt to use the original logic but IN ORDER.

            const annotationsForThisPage = pageQuestions.flatMap(q => q.annotations || []).filter(a => a.pageIndex === pageIndex);
            // Also need to handle 'annotationsByPage' grouping if we want to be robust, but filtering from results is cleaner.

            // Wait, I should stick closer to the user's provided logic structure BUT use the existing services.
            // The user's code calls `AnnotationService.overlayAnnotations`. That doesn't exist in the import list.
            // I must use `SVGOverlayService.burnSVGOverlayServerSide` which IS imported.

            // Re-implementing the drawing logic using the existing service:

            const imageDimensions = { width: page.width, height: page.height };

            const scoresToDraw = questionFirstPageScores.get(pageIndex);

            // Draw the overall total score stamp on the front page (explicit frontPage if present, else Page 0)
            const isFirstOutputPage = (i === targetStampArrayIdx);
            const totalScoreToDraw = isFirstOutputPage ? overallScoreText : undefined;

            const mapperCategory = allClassificationResults.find(c => c.pageIndex === pageIndex)?.result?.category;
            const hasMetaPage = mapperCategory === 'metadata' || mapperCategory === 'frontPage' || pageQuestions.length === 0;
            const gradeToDraw = (isFirstOutputPage && hasMetaPage)
                ? (options.gradeText ?? (options.gradeTextPromise ? await options.gradeTextPromise : undefined))
                : undefined;

            // [RESOLUTION-SYNC] Synchronize burn dimensions
            const burnW = page.width;
            const burnH = page.height;

            // Deduplicate zones
            const uniqueZonesMap = new Map<string, any>();
            markingResults.forEach(qr => {
                if (qr.semanticZones) {
                    Object.entries(qr.semanticZones).forEach(([label, zones]: [string, any]) => {
                        zones.forEach((z: any) => {
                            if (z.pageIndex === pageIndex) {
                                const key = `${label}_p${pageIndex}`;
                                if (!uniqueZonesMap.has(key)) {
                                    // [SNAP-SYNC]: Trust the coordinates exactly as calculated upstream
                                    uniqueZonesMap.set(key, { ...z, label });
                                }
                            }
                        });
                    });
                }
            });
            const hasDensityError = pageQuestions.some((q: any) => (q.isError && q.errorMessage === 'Too Dense') || q.hasDensityError);

            const pageOcrEntry = (allPagesOcrData || []).find(
                p => p.pageIndex === pageIndex || (page.originalPageIndex !== undefined && p.pageIndex === page.originalPageIndex)
            );
            const pageClassification =
                (allClassificationResults || []).find(c => c.pageIndex === pageIndex) ||
                (page.originalPageIndex !== undefined
                    ? (allClassificationResults || []).find(c => c.pageIndex === page.originalPageIndex)
                    : undefined);

            // Build per-question Y-bounds on this page so each rubric stamp anchors to its own question end
            // (immune to bottom mobile ad banners and unrelated following questions).
            const normBaseQ = (val: any) => String(val || '').trim().replace(/^Q/i, '').replace(/[a-z()[\]\s].*$/i, '');
            const MOBILE_NOISE_RE = /^(?:13:\d\d|\d{1,2}:\d\d|trooli|open\b|full fibre|\|\|\||\.\.\.)$/i;
            const questionBoundsOnPage = new Map<string, { topY: number; bottomY: number }>();
            const expandBounds = (qKey: string, topY: number, bottomY: number) => {
                if (!qKey || !Number.isFinite(topY) || !Number.isFinite(bottomY) || bottomY <= topY) return;
                const prev = questionBoundsOnPage.get(qKey);
                if (!prev) {
                    questionBoundsOnPage.set(qKey, { topY, bottomY });
                } else {
                    prev.topY = Math.min(prev.topY, topY);
                    prev.bottomY = Math.max(prev.bottomY, bottomY);
                }
            };
            const expandFromPercentPos = (qKey: string, pos: any) => {
                if (!pos || pos.y == null) return;
                const py = Number(pos.y);
                const ph = Number(pos.height ?? pos.h ?? 0);
                if (!Number.isFinite(py) || !Number.isFinite(ph) || ph <= 0) return;
                expandBounds(qKey, Math.round((py / 100) * burnH), Math.round(((py + ph) / 100) * burnH));
            };

            const clsQuestionsForBounds = pageClassification?.result?.questions;
            if (Array.isArray(clsQuestionsForBounds)) {
                for (const cq of clsQuestionsForBounds) {
                    const qKey = normBaseQ(cq?.questionNumber);
                    if (!qKey) continue;
                    expandFromPercentPos(qKey, cq?.questionPosition);
                    expandFromPercentPos(qKey, cq?.position);
                    if (Array.isArray(cq?.studentWorkLines)) {
                        cq.studentWorkLines.forEach((line: any) => expandFromPercentPos(qKey, line?.position));
                    }
                    if (Array.isArray(cq?.subQuestions)) {
                        for (const sq of cq.subQuestions) {
                            expandFromPercentPos(qKey, sq?.position);
                            if (Array.isArray(sq?.studentWorkLines)) {
                                sq.studentWorkLines.forEach((line: any) => expandFromPercentPos(qKey, line?.position));
                            }
                        }
                    }
                }
            }

            const ocrCandidatesForBounds: any[] = [
                ...(Array.isArray(pageOcrEntry?.ocrData?.mathBlocks) ? pageOcrEntry.ocrData.mathBlocks : []),
                ...(Array.isArray(pageOcrEntry?.ocrData?.blocks) ? pageOcrEntry.ocrData.blocks : []),
                ...(Array.isArray(pageOcrEntry?.ocrData?.rawResponse?.detectedBlocks) ? pageOcrEntry.ocrData.rawResponse.detectedBlocks : []),
            ];

            for (const q of pageQuestions as any[]) {
                const qKey = normBaseQ(q?.questionNumber);
                if (!qKey) continue;

                // 1) Annotations on this page
                for (const a of (q.annotations || [])) {
                    if (a?.pageIndex !== pageIndex) continue;
                    const [, ay, , ah] = a.snappedBbox || a.bbox || [0, 0, 0, 0];
                    if (ah > 0) expandBounds(qKey, ay, ay + ah);
                }

                // 2) Semantic zones on this page
                if (q.semanticZones && typeof q.semanticZones === 'object') {
                    Object.values(q.semanticZones).forEach((zones: any) => {
                        if (!Array.isArray(zones)) return;
                        zones.forEach((z: any) => {
                            if (z?.pageIndex !== pageIndex) return;
                            const zBox = MarkingOutputService.extractBlockBbox(z);
                            if (zBox && zBox.h > 0) expandBounds(qKey, zBox.y, zBox.y + zBox.h);
                        });
                    });
                }

                // 3) Tagged OCR blocks belonging to this page (ignoring mobile status/ad noise)
                const taggedBlocks: any[] = Array.isArray(q.taggedOcrBlocks) ? q.taggedOcrBlocks : [];
                const pagePrefix = `p${pageIndex}_`;
                const validBlockRects: Array<{ topY: number; bottomY: number }> = [];
                for (const blk of taggedBlocks) {
                    if (!blk) continue;
                    const gId = String(blk.globalBlockId || blk.id || '');
                    const belongsToPage = gId.startsWith(pagePrefix) || blk.pageIndex === pageIndex;
                    if (!belongsToPage) continue;
                    const txt = String(blk.text || '').trim();
                    if (MOBILE_NOISE_RE.test(txt)) continue;
                    const box = MarkingOutputService.extractBlockBbox(blk);
                    if (box && box.h > 0 && box.y < burnH * 0.94) {
                        validBlockRects.push({ topY: box.y, bottomY: box.y + box.h });
                    }
                }
                if (validBlockRects.length > 0) {
                    validBlockRects.sort((a, b) => a.topY - b.topY);
                    const gapLimit = Math.round(burnH * 0.22);
                    let prevBottom = validBlockRects[0].bottomY;
                    expandBounds(qKey, validBlockRects[0].topY, validBlockRects[0].bottomY);
                    for (let bi = 1; bi < validBlockRects.length; bi++) {
                        const br = validBlockRects[bi];
                        // Ignore isolated ad blocks separated from the question body by a huge gap in the bottom 18%
                        if (br.topY >= burnH * 0.82 && br.topY - prevBottom > gapLimit) continue;
                        expandBounds(qKey, br.topY, br.bottomY);
                        prevBottom = Math.max(prevBottom, br.bottomY);
                    }
                }

                // 4) OCR header fallback (e.g. "[QT Q1]" / "Question 1" for 0-annotation questions)
                if (!questionBoundsOnPage.has(qKey) && ocrCandidatesForBounds.length > 0) {
                    const qtRe = new RegExp(`(?:\\[QT\\s*Q?${qKey}\\b|\\bQuestion\\s+${qKey}\\b)`, 'i');
                    for (const item of ocrCandidatesForBounds) {
                        const txt = String(item?.text || '').trim();
                        if (!txt || MOBILE_NOISE_RE.test(txt) || !qtRe.test(txt)) continue;
                        const box = MarkingOutputService.extractBlockBbox(item);
                        if (box && box.h > 0) {
                            expandBounds(qKey, box.y, box.y + box.h);
                        }
                    }
                }
            }

            const sortedQuestionBounds = Array.from(questionBoundsOnPage.entries())
                .sort((a, b) => a[1].topY - b[1].topY);

            // Build End-of-Question Rubric Stamps for Level-of-Response questions whose final page is this pageIndex
            // Skip emitting a duplicate bottom-right rubric box when an inline annotation on this page already
            // displays the same holistic score fraction (e.g. "12/34 · L2 (10/30) + SPaG 2/4").
            const rubricStampsForThisPage = pageQuestions
                .filter((q: any) => {
                    const stamp = q.rubricEvaluation?.rubricStamp;
                    if (!stamp) return false;
                    const qPages: number[] = Array.isArray(q.sourceImageIndices) && q.sourceImageIndices.length > 0
                        ? q.sourceImageIndices
                        : [q.pageIndex];
                    const lastPage = Math.max(...qPages);
                    if (lastPage !== pageIndex) return false;

                    const qAnnotsOnPage = (q.annotations || []).filter((a: any) => a.pageIndex === pageIndex);
                    const stampFractionMatch = String(stamp).match(/\b(\d+\s*\/\s*\d+)\b/);
                    if (stampFractionMatch) {
                        const normalizedFrac = stampFractionMatch[1].replace(/\s+/g, '');
                        const alreadyShownInline = qAnnotsOnPage.some((a: any) =>
                            String(a?.text || '').replace(/\s+/g, '').includes(normalizedFrac)
                        );
                        if (alreadyShownInline) return false;
                    }
                    return true;
                })
                .map((q: any) => {
                    const qAnnotsOnPage = (q.annotations || []).filter((a: any) => a.pageIndex === pageIndex);
                    let maxBottomY: number | undefined;
                    qAnnotsOnPage.forEach((a: any) => {
                        const [, ay, , ah] = a.snappedBbox || a.bbox || [0, 0, 0, 0];
                        if (ay + ah > (maxBottomY || 0)) maxBottomY = ay + ah;
                    });
                    const qKey = normBaseQ(q.questionNumber);
                    const bounds = questionBoundsOnPage.get(qKey);
                    const questionBottomY = bounds?.bottomY ?? maxBottomY;
                    const nextEntry = bounds
                        ? sortedQuestionBounds.find(([otherKey, ob]) => otherKey !== qKey && ob.topY >= bounds.topY + 4)
                        : undefined;
                    return {
                        questionNumber: String(q.questionNumber || ''),
                        stampText: String(q.rubricEvaluation.rubricStamp),
                        targetY: maxBottomY,
                        questionBottomY,
                        nextQuestionTopY: nextEntry?.[1].topY,
                        hasFollowingQuestion: Boolean(nextEntry)
                    };
                });

            try {
                const zonesForThisPageArray = Array.from(uniqueZonesMap.values());
                const printedFooterRects = MarkingOutputService.extractPrintedBoilerplateRects(pageOcrEntry?.ocrData);
                const printedPromptRects = MarkingOutputService.extractPrintedPromptRects(pageOcrEntry?.ocrData, pageQuestions);

                // Collect all student work bounding boxes on this page (including unannotated lines) from classification results
                // so SVGOverlayService avoids placing margin reasoning over unannotated handwriting lines.
                const extraStudentRects: Array<{ x: number; y: number; w: number; h: number }> = [];
                const pushPercentRect = (pos: any) => {
                    if (!pos || pos.x == null || pos.y == null) return;
                    const px = Number(pos.x);
                    const py = Number(pos.y);
                    const pw = Number(pos.width ?? pos.w);
                    const ph = Number(pos.height ?? pos.h);
                    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pw) || !Number.isFinite(ph)) return;
                    if (pw <= 0 || ph <= 0) return;
                    const x = Math.round((px / 100) * burnW);
                    const y = Math.round((py / 100) * burnH);
                    const w = Math.round((pw / 100) * burnW);
                    const h = Math.round((ph / 100) * burnH);
                    if (w > 5 && h > 5) {
                        extraStudentRects.push({ x, y, w, h });
                    }
                };
                const clsQuestions = pageClassification?.result?.questions;
                if (Array.isArray(clsQuestions)) {
                    for (const q of clsQuestions) {
                        if (Array.isArray(q.studentWorkLines)) {
                            q.studentWorkLines.forEach((line: any) => pushPercentRect(line?.position));
                        }
                        if (q.studentDrawingPosition) {
                            pushPercentRect(q.studentDrawingPosition);
                        }
                        if (Array.isArray(q.subQuestions)) {
                            for (const sq of q.subQuestions) {
                                if (Array.isArray(sq.studentWorkLines)) {
                                    sq.studentWorkLines.forEach((line: any) => pushPercentRect(line?.position));
                                }
                                if (sq.studentDrawingPosition) {
                                    pushPercentRect(sq.studentDrawingPosition);
                                }
                            }
                        }
                    }
                }

                const annotatedImageData = await SVGOverlayService.burnSVGOverlayServerSide(
                    page.imageData,
                    annotationsForThisPage,
                    { width: burnW, height: burnH }, // [RE-SYNC]: Pass exact Gods Scale
                    scoresToDraw,
                    totalScoreToDraw,
                    hasMetaPage,
                    zonesForThisPageArray,
                    hasDensityError,
                    rubricStampsForThisPage,
                    printedFooterRects,
                    extraStudentRects,
                    gradeToDraw,
                    printedPromptRects
                );
                return annotatedImageData;
            } catch (drawError) {
                console.error(`❌ [ANNOTATION] Failed to draw annotations on page ${pageIndex}:`, drawError);
                return page.imageData; // Fallback
            }
        }));

        // --- 2. Upload Images (Maintain Order) ---
        let annotatedImageLinks: string[] = [];
        if (isAuthenticated) {
            // Upload in parallel, but keep the array index aligned
            annotatedImageLinks = await Promise.all(annotatedImagesBase64.map(async (imageData, i) => {
                const page = standardizedPages[i];
                // Generate a unique safe filename: "doc_p0_timestamp.png"
                // This prevents the "Overwrite Bug" where identical filenames destroyed data
                const safeName = (page.originalFileName || 'image').replace(/[^a-zA-Z0-9.-]/g, '_').replace(/\.[^/.]+$/, "");
                const uniqueName = `${safeName}_p${i}_${Date.now()}.png`;

                try {
                    return await ImageStorageService.uploadImage(
                        imageData,
                        options.userId!,
                        `multi-${submissionId}`,
                        'annotated',
                        uniqueName
                    );
                } catch (e) {
                    console.error(`❌ Upload failed for page ${i}:`, e);
                    return ''; // Fallback to empty string or handle error
                }
            }));
        } else {
            // For guests, return base64
            annotatedImageLinks = annotatedImagesBase64;
        }

        // --- 3. Construct Final Output Array ---
        // 🛑 CRITICAL FIX: DO NOT SORT HERE. 
        // The Pipeline has already done the "God Sort" (DB > AI > Scan).
        // We simply map the results 1:1 to preserve that perfect order.

        const finalAnnotatedOutput = annotatedImageLinks;

        // Map the sorted pages back to the structure expected by the frontend
        const sortedStandardizedPages = standardizedPages.map((p, i) => ({
            ...p,
            // Ensure the frontend knows this is the definitive index
            pageIndex: i,
            annotatedOutput: annotatedImageLinks[i]
        }));

        // --- 4. Re-Align Question Results (Just in case) ---
        // Ensure question results are sorted in canonical question order (handles 1.10, S2-1, P2-2 cleanly)
        const updatedQuestionResults = [...markingResults].sort((a, b) => {
            const diff = getQuestionSortValue(String(a.questionNumber ?? '')) - getQuestionSortValue(String(b.questionNumber ?? ''));
            if (diff !== 0) return diff;
            return String(a.questionNumber ?? '').localeCompare(String(b.questionNumber ?? ''), undefined, { numeric: true });
        });

        // --- 5. Totals already computed & invariant-checked before rendering ---

        // ========================= 🔍 [DEBUG: CONTENT VERIFICATION] =========================
        // Map Page Index -> Sub-Content to prove exactly what lives on each page
        const pageToContent = new Map<number, Set<string>>();

        updatedQuestionResults.forEach(r => {
            // Priority 1: Semantic Zones (Detailed Sub-questions)
            if (r.semanticZones && Object.keys(r.semanticZones).length > 0) {
                Object.entries(r.semanticZones).forEach(([subLabel, zones]: [string, any]) => {
                    zones.forEach((z: any) => {
                        if (z.pageIndex !== undefined) {
                            if (!pageToContent.has(z.pageIndex)) pageToContent.set(z.pageIndex, new Set());
                            pageToContent.get(z.pageIndex)?.add(subLabel);
                        }
                    });
                });
            }
            // Priority 2: Fallback to Main Question Number (if no zones detected)
            else {
                const pIdx = r.pageIndex;
                if (!pageToContent.has(pIdx)) pageToContent.set(pIdx, new Set());
                pageToContent.get(pIdx)?.add(String(r.questionNumber));
            }
        });

        /*
198:         console.log('\n✅ [OUTPUT SERVICE] Final Page Order (Verified Content):');
199:         console.log('---------------------------------------------------------------------------------');
200:         console.log('| Seq | Index | Original Filename      | Content (Questions)                  |');
201:         console.log('---------------------------------------------------------------------------------');
202: 
203:         sortedStandardizedPages.forEach((p, i) => {
204:             // Get questions on this page, naturally sorted
205:             const contentSet = pageToContent.get(i);
206:             let content = contentSet ? Array.from(contentSet).sort(getQuestionSortValue).join(', ') : '';
207: 
208:             if (!content || content.length === 0) {
209:                 // If no questions, check if it was metadata
210:                 const classification = allClassificationResults.find(c => c.pageIndex === i); // Look up by new index
211:                 if (classification?.result?.category === 'metadata' || classification?.result?.category === 'frontPage') {
212:                     content = "METADATA / FRONT PAGE";
213:                 } else {
214:                     content = "--- (Empty/Ghost) ---";
215:                 }
216:             }
217: 
218:             const fileName = (p.originalFileName || 'unknown').padEnd(22).slice(0, 22);
219:             const contentStr = content.padEnd(36);
220: 
221:             console.log(`| [${i}] |  ${String(p.pageIndex).padEnd(3)}  | ${fileName} | ${contentStr} |`);
222:         });
223:         console.log('---------------------------------------------------------------------------------\n');
        */

        return {
            finalAnnotatedOutput,
            overallScore,
            totalPossibleScore,
            overallScoreText,
            updatedQuestionResults,
            sortedStandardizedPages
        };
    }

    private static extractBlockBbox(item: any): { x: number; y: number; w: number; h: number } | null {
        if (!item) return null;
        if (Array.isArray(item.bbox) && item.bbox.length === 4) {
            return { x: Number(item.bbox[0]), y: Number(item.bbox[1]), w: Number(item.bbox[2]), h: Number(item.bbox[3]) };
        }
        if (item.coordinates && typeof item.coordinates.x === 'number') {
            return {
                x: Number(item.coordinates.x),
                y: Number(item.coordinates.y),
                w: Number(item.coordinates.width ?? item.coordinates.w),
                h: Number(item.coordinates.height ?? item.coordinates.h)
            };
        }
        if (item.geometry && typeof item.geometry.minX === 'number') {
            return {
                x: Number(item.geometry.minX),
                y: Number(item.geometry.minY),
                w: Number(item.geometry.width),
                h: Number(item.geometry.height)
            };
        }
        if (item.region) {
            if (typeof item.region.top_left_x === 'number') {
                return {
                    x: Number(item.region.top_left_x),
                    y: Number(item.region.top_left_y),
                    w: Number(item.region.width),
                    h: Number(item.region.height)
                };
            }
            if (typeof item.region.x === 'number') {
                return {
                    x: Number(item.region.x),
                    y: Number(item.region.y),
                    w: Number(item.region.w ?? item.region.width),
                    h: Number(item.region.h ?? item.region.height)
                };
            }
        }
        if (typeof item.x === 'number' && typeof item.y === 'number' && (typeof item.width === 'number' || typeof item.w === 'number')) {
            return {
                x: Number(item.x),
                y: Number(item.y),
                w: Number(item.width ?? item.w),
                h: Number(item.height ?? item.h)
            };
        }
        const points = item.cnt || item.contours || item.points || item.poly_2d;
        if (Array.isArray(points) && points.length > 0) {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const pt of points) {
                const px = Array.isArray(pt) ? Number(pt[0]) : Number(pt?.x);
                const py = Array.isArray(pt) ? Number(pt[1]) : Number(pt?.y);
                if (!isNaN(px) && !isNaN(py)) {
                    minX = Math.min(minX, px);
                    minY = Math.min(minY, py);
                    maxX = Math.max(maxX, px);
                    maxY = Math.max(maxY, py);
                }
            }
            if (minX !== Infinity && minY !== Infinity && maxX > minX && maxY > minY) {
                return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
            }
        }
        return null;
    }

    /**
     * Extracts bounding boxes for printed boilerplate/footers (e.g. "(Total for Question X is Y marks)",
     * "DO NOT WRITE IN THIS AREA", "Turn over", "BLANK PAGE", "Barcode", "ISBN") from OCR data on a page
     * so SVGOverlayService pre-seeds occupiedRects and avoids placing reasoning text over them.
     */
    private static extractPrintedBoilerplateRects(ocrData: any): Array<{ x: number; y: number; w: number; h: number }> {
        if (!ocrData) return [];
        const BOILERPLATE_REGEX = /DO NOT WRITE|Turn over|BLANK PAGE|Total for Question|Barcode|Isbn/i;
        const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
        const seenKeys = new Set<string>();

        const candidates: any[] = [
            ...(Array.isArray(ocrData.mathBlocks) ? ocrData.mathBlocks : []),
            ...(Array.isArray(ocrData.blocks) ? ocrData.blocks : []),
            ...(Array.isArray(ocrData.boundingBoxes) ? ocrData.boundingBoxes : []),
            ...(Array.isArray(ocrData.rawResponse?.rawLineData) ? ocrData.rawResponse.rawLineData : []),
            ...(Array.isArray(ocrData.rawResponse?.detectedBlocks) ? ocrData.rawResponse.detectedBlocks : []),
            ...(Array.isArray(ocrData.rawResponse?.preClusterBlocks) ? ocrData.rawResponse.preClusterBlocks : [])
        ];

        for (const item of candidates) {
            if (!item) continue;
            const rawText = String(
                item.text || item.latex_styled || item.mathpixLatex || item.googleVisionText || ''
            ).trim();
            if (!rawText || !BOILERPLATE_REGEX.test(rawText)) continue;

            const box = MarkingOutputService.extractBlockBbox(item);
            if (box && box.w > 0 && box.h > 0 && !isNaN(box.x) && !isNaN(box.y)) {
                const key = `${Math.round(box.x)}_${Math.round(box.y)}_${Math.round(box.w)}_${Math.round(box.h)}`;
                if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    rects.push(box);
                }
            }
        }

        return rects;
    }

    /**
     * Extracts bounding boxes for printed question headers/stems on a page so Pass-2 reasoning
     * callouts and dashed leader lines avoid covering printed prompts (e.g. "04.5 Explain the trend...").
     * Excludes any block referenced by an annotation's linked_ocr_id so ticked MCQ options remain safe.
     */
    private static extractPrintedPromptRects(
        ocrData: any,
        pageQuestions: QuestionResult[] = []
    ): Array<{ x: number; y: number; w: number; h: number }> {
        if (!ocrData) return [];
        const PRINTED_STEM_REGEX = /(?:\[\s*\d{1,2}\s*marks?\s*\]|\(\s*\d{1,2}\s*\)|Use\s+Figure\s+\d+|Tick\s*\(?[✓✔]?\)?\s*one\s*box|Question\s+\d+\s+continues|Extra\s+space|\b0\d\s*\.\s*\d\b)/i;

        const linkedOcrIds = new Set<string>();
        for (const q of pageQuestions || []) {
            for (const a of (q.annotations || []) as any[]) {
                const oid = a?.linked_ocr_id || a?.linkedOcrId;
                if (oid) linkedOcrIds.add(String(oid));
            }
        }

        const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
        const seenKeys = new Set<string>();
        const candidates: any[] = [
            ...(Array.isArray(ocrData.mathBlocks) ? ocrData.mathBlocks : []),
            ...(Array.isArray(ocrData.blocks) ? ocrData.blocks : []),
            ...(Array.isArray(ocrData.rawResponse?.detectedBlocks) ? ocrData.rawResponse.detectedBlocks : []),
        ];

        for (const item of candidates) {
            if (!item || item.isHandwritten === true) continue;
            const id = item.globalBlockId || item.id;
            if (id && linkedOcrIds.has(String(id))) continue;

            const rawText = String(
                item.text || item.latex_styled || item.mathpixLatex || item.googleVisionText || ''
            ).trim();
            if (!rawText) continue;

            const isTaggedInstruction =
                item._isInstruction === true ||
                rawText.includes('[PRINTED_INSTRUCTION') ||
                rawText.includes('[QT');
            const isPrintedStem =
                item.isPrinted === true &&
                item.isHandwritten === false &&
                (PRINTED_STEM_REGEX.test(rawText) || (rawText.length >= 18 && /[?.:]$/.test(rawText)));

            if (!isTaggedInstruction && !isPrintedStem) continue;

            const box = MarkingOutputService.extractBlockBbox(item);
            if (box && box.w > 5 && box.h > 5 && !isNaN(box.x) && !isNaN(box.y)) {
                const key = `${Math.round(box.x)}_${Math.round(box.y)}_${Math.round(box.w)}_${Math.round(box.h)}`;
                if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    rects.push(box);
                }
            }
        }

        return rects;
    }
}