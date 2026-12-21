import sharp from 'sharp';
import type { Annotation } from '../../../types/index.js';

export interface Rect2D {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InkDensityMap {
  getInkDensity(px: number, py: number, pw: number, ph: number): number;
}

export interface DeferredReasoningItem {
  annotation: Annotation;
  symbolRect: Rect2D;
  studentRect: Rect2D;
  reasoningText: string;
  subQuestion?: string;
  color?: string;
}

export interface CalloutStyleConfig {
  fontFamily: string;
  baseReasoningFontSize: number;
  baseReferenceHeight: number;
}

function escapeXml(unsafe: string): string {
  return unsafe.replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case "'":
        return '&apos;';
      case '"':
        return '&quot;';
      default:
        return c;
    }
  });
}

/**
 * Pass-2 Teacher-Style Empty-Space Callout & Ink-Density Layout Engine.
 * Extracted from `SVGOverlayService` so reasoning callout collision avoidance,
 * summed-area ink density queries, and full-width essay prose anti-overlap evolve independently.
 */
export class CalloutPlacementEngine {
  static estimateTextWidth(text: string, fontSize: number): number {
    if (!text) return 0;
    let units = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if ('iljtf1.,;:!|()[]\'" '.includes(ch)) units += 0.32;
      else if ('mwMW@%✓✗'.includes(ch)) units += 0.82;
      else if (ch >= 'A' && ch <= 'Z') units += 0.64;
      else if (ch >= '0' && ch <= '9') units += 0.56;
      else units += 0.54;
    }
    return Math.ceil(units * fontSize * 1.08);
  }

  static rectsOverlap(a: Rect2D, b: Rect2D, pad: number = 0): boolean {
    return (
      a.x < b.x + b.w + pad &&
      a.x + a.w + pad > b.x &&
      a.y < b.y + b.h + pad &&
      a.y + a.h + pad > b.y
    );
  }

  static rectIntersectionArea(a: Rect2D, b: Rect2D): number {
    const xOverlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const yOverlap = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return xOverlap * yOverlap;
  }

  static rectDistance(a: Rect2D, b: Rect2D): number {
    const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
    const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
    return Math.hypot(dx, dy);
  }

  static getClosestConnectorPoints(from: Rect2D, to: Rect2D): [number, number, number, number] {
    const fx = from.x + from.w / 2;
    const fy = from.y + from.h / 2;
    const tx = to.x + to.w / 2;
    const ty = to.y + to.h / 2;

    const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));
    const sx = clamp(tx, from.x, from.x + from.w);
    const sy = clamp(ty, from.y, from.y + from.h);
    const ex = clamp(fx, to.x, to.x + to.w);
    const ey = clamp(fy, to.y, to.y + to.h);
    return [sx, sy, ex, ey];
  }

  static breakTextToMaxWidth(
    text: string,
    fontSize: number,
    maxPixelWidth: number,
    maxCharsPerLine: number = 28
  ): string[] {
    if (!text) return [''];
    const trimmed = text.trim();
    if (!trimmed) return [''];

    const words = trimmed.split(/\s+/);
    const lines: string[] = [];
    let currentLine = '';

    for (const word of words) {
      if (!currentLine) {
        currentLine = word;
      } else {
        const candidate = `${currentLine} ${word}`;
        if (candidate.length <= maxCharsPerLine && this.estimateTextWidth(candidate, fontSize) <= maxPixelWidth) {
          currentLine = candidate;
        } else {
          lines.push(currentLine);
          currentLine = word;
        }
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
    return lines;
  }

  static async buildInkIntegralMap(
    imageBuffer: Buffer,
    actualWidth: number,
    actualHeight: number
  ): Promise<InkDensityMap> {
    const GRID_W = 180;
    const GRID_H = 240;

    const rawGray = await sharp(imageBuffer)
      .resize(GRID_W, GRID_H, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer();

    const inkGrid = new Float32Array(GRID_W * GRID_H);
    const radius = 2;

    for (let gy = 0; gy < GRID_H; gy++) {
      for (let gx = 0; gx < GRID_W; gx++) {
        const idx = gy * GRID_W + gx;
        const pixel = rawGray[idx];

        let localMax = pixel;
        const y0 = Math.max(0, gy - radius);
        const y1 = Math.min(GRID_H - 1, gy + radius);
        const x0 = Math.max(0, gx - radius);
        const x1 = Math.min(GRID_W - 1, gx + radius);

        for (let wy = y0; wy <= y1; wy++) {
          const rowOffset = wy * GRID_W;
          for (let wx = x0; wx <= x1; wx++) {
            const val = rawGray[rowOffset + wx];
            if (val > localMax) localMax = val;
          }
        }

        if (localMax < 85) {
          inkGrid[idx] = 1.0;
        } else {
          const contrast = localMax - pixel;
          inkGrid[idx] = contrast > 16 ? Math.min(1.0, (contrast - 16) / 36) : 0;
        }
      }
    }

    const stride = GRID_W + 1;
    const sat = new Float64Array(stride * (GRID_H + 1));

    for (let gy = 1; gy <= GRID_H; gy++) {
      let rowSum = 0;
      for (let gx = 1; gx <= GRID_W; gx++) {
        rowSum += inkGrid[(gy - 1) * GRID_W + (gx - 1)];
        sat[gy * stride + gx] = sat[(gy - 1) * stride + gx] + rowSum;
      }
    }

    return {
      getInkDensity(px: number, py: number, pw: number, ph: number): number {
        const gx1 = Math.max(0, Math.min(GRID_W - 1, Math.floor((px / actualWidth) * GRID_W)));
        const gy1 = Math.max(0, Math.min(GRID_H - 1, Math.floor((py / actualHeight) * GRID_H)));
        const gx2 = Math.max(gx1 + 1, Math.min(GRID_W, Math.ceil(((px + pw) / actualWidth) * GRID_W)));
        const gy2 = Math.max(gy1 + 1, Math.min(GRID_H, Math.ceil(((py + ph) / actualHeight) * GRID_H)));

        const sum =
          sat[gy2 * stride + gx2] -
          sat[gy1 * stride + gx2] -
          sat[gy2 * stride + gx1] +
          sat[gy1 * stride + gx1];
        const count = Math.max(1, (gx2 - gx1) * (gy2 - gy1));
        return sum / count;
      },
    };
  }

  static renderTeacherStyleReasoning(
    item: DeferredReasoningItem,
    actualWidth: number,
    actualHeight: number,
    occupiedRects: Rect2D[],
    studentWorkRects: Rect2D[],
    flatZones: any[],
    styleConfig: CalloutStyleConfig,
    inkMap?: InkDensityMap,
    otherSymbolRects: Rect2D[] = [],
    printedPromptRects: Rect2D[] = []
  ): string {
    const fontScaleFactor = Math.min(
      actualHeight / styleConfig.baseReferenceHeight,
      actualWidth / 1650
    );
    const rawScaledReasoning = Math.round(styleConfig.baseReasoningFontSize * fontScaleFactor);
    const minTargetSize = Math.ceil(actualHeight * 0.012);
    const maxTargetSize = Math.floor(actualHeight * 0.014);
    const reasoningSize =
      actualHeight >= 800
        ? Math.max(9, Math.max(minTargetSize, Math.min(maxTargetSize, rawScaledReasoning)))
        : Math.max(8, rawScaledReasoning);
    const lineHeight = Math.max(10, Math.round(reasoningSize * 1.24));
    const edgeMargin = Math.max(6, Math.round(30 * fontScaleFactor));
    const maxBottomY = actualHeight - Math.max(16, Math.round(80 * fontScaleFactor));
    const bgPadX = Math.max(4, Math.round(6 * fontScaleFactor));
    const bgPadY = Math.max(2, Math.round(4 * fontScaleFactor));
    const maxCommentWidthPx = Math.round(actualWidth * 0.28);
    const maxSingleLineWidthPx = Math.round(actualWidth * 0.52);
    const printableRightLimit = Math.round(actualWidth * 0.90);

    const { symbolRect, studentRect, reasoningText, subQuestion } = item;

    let zoneMinY = Math.max(edgeMargin, symbolRect.y - Math.round(30 * fontScaleFactor));
    let zoneMaxY = Math.min(maxBottomY, symbolRect.y + Math.round(220 * fontScaleFactor));
    let hasStrictSubZone = false;
    if (subQuestion && flatZones.length > 0) {
      const normSub = String(subQuestion).toLowerCase().replace(/\s+/g, '');
      const matchingZone =
        flatZones.find((z) => String(z.label || '').toLowerCase().replace(/\s+/g, '') === normSub) ||
        flatZones.find((z) => {
          const zLabel = String(z.label || '').toLowerCase().replace(/\s+/g, '');
          return zLabel.length > 0 && (zLabel.endsWith(normSub) || normSub.endsWith(zLabel));
        });
      if (matchingZone && matchingZone.endY - matchingZone.startY > 100 * fontScaleFactor) {
        zoneMinY = Math.max(edgeMargin, matchingZone.startY + 10 * fontScaleFactor);
        zoneMaxY = Math.min(maxBottomY, matchingZone.endY);
        hasStrictSubZone = true;
      }
    }

    const isEnglishPositiveAoComment = item.color === '#008000' || item.color === '#d97706';
    const isFinalAnswerZeroMark = /\b[AB]0\b/i.test(String(item.annotation?.text || ''));
    const isNearPageBottom = symbolRect.y + symbolRect.h > actualHeight * 0.80;
    const preferAboveSymbol = isFinalAnswerZeroMark && isNearPageBottom;
    const hasMultiLineContinuationBelowSymbol =
      studentRect.y + studentRect.h > symbolRect.y + symbolRect.h + Math.round(20 * fontScaleFactor);

    const searchMinY = Math.max(edgeMargin, Math.min(zoneMinY, symbolRect.y - 110 * fontScaleFactor));
    // Clamp strictly to the matched sub-question zone endY so callouts never spill across the next sub-question header
    const searchMaxY = hasStrictSubZone
      ? Math.min(maxBottomY, Math.max(zoneMaxY + Math.round(12 * fontScaleFactor), symbolRect.y + Math.round(48 * fontScaleFactor)))
      : Math.min(
          maxBottomY,
          Math.max(
            zoneMaxY,
            symbolRect.y + 240 * fontScaleFactor,
            studentRect.y + studentRect.h + Math.round(120 * fontScaleFactor)
          )
        );

    const charLimits = isEnglishPositiveAoComment ? [24, 20] : [72, 32, 22];
    let bestCandidate: {
      x: number;
      y: number;
      w: number;
      h: number;
      lines: string[];
      cost: number;
      studentOverlapRatio: number;
      inkDensity: number;
    } | null = null;

    const collisionPad = Math.max(2, Math.round(8 * fontScaleFactor));
    const normScale = Math.max(0.12, fontScaleFactor);

    const evaluateCandidates = (yStart: number, yEnd: number, limits: number[], textOverride?: string) => {
      const targetText = textOverride ?? reasoningText;
      for (const charLimit of limits) {
        const effectiveMaxWidthPx =
          !isEnglishPositiveAoComment && charLimit >= 60 ? maxSingleLineWidthPx : maxCommentWidthPx;
        const lines = this.breakTextToMaxWidth(targetText, reasoningSize, effectiveMaxWidthPx - bgPadX * 2, charLimit);
        const maxLineW = Math.max(...lines.map((l) => this.estimateTextWidth(l, reasoningSize)));
        const boxW = Math.min(effectiveMaxWidthPx, maxLineW + bgPadX * 2);
        const boxH = lines.length * lineHeight + bgPadY * 2;

        const minX = edgeMargin;
        const maxX = Math.max(minX, printableRightLimit - boxW);
        const minY = yStart;
        const maxY = Math.max(minY, yEnd - boxH);

        const rightAnchorX = Math.max(minX, Math.min(Math.round(symbolRect.x), maxX));
        const minRightRegionX = Math.max(minX, Math.round(rightAnchorX - 220 * fontScaleFactor));

        const belowStudentWorkY = studentRect.y + studentRect.h + Math.round(8 * fontScaleFactor);
        const aboveSymbolCandidate: [number, number] = [rightAnchorX, symbolRect.y - boxH - 8 * fontScaleFactor];
        const leftOfSymbolCandidate: [number, number] = [
          Math.max(minX, symbolRect.x - boxW - 12 * fontScaleFactor),
          symbolRect.y,
        ];
        const belowSymbolCandidate: [number, number] = [rightAnchorX, symbolRect.y + symbolRect.h + 6 * fontScaleFactor];
        const rightOfSymbolCandidate: [number, number] = [symbolRect.x + symbolRect.w + 12 * fontScaleFactor, symbolRect.y];
        const flushRightBelowCandidate: [number, number] = [maxX, symbolRect.y + symbolRect.h + 6 * fontScaleFactor];
        const belowStudentWorkCandidate: [number, number] = [rightAnchorX, belowStudentWorkY];

        const candidates: Array<[number, number]> = preferAboveSymbol
          ? [
              aboveSymbolCandidate,
              rightOfSymbolCandidate,
              belowSymbolCandidate,
              leftOfSymbolCandidate,
              flushRightBelowCandidate,
              belowStudentWorkCandidate,
            ]
          : hasMultiLineContinuationBelowSymbol
            ? [
                belowStudentWorkCandidate,
                flushRightBelowCandidate,
                rightOfSymbolCandidate,
                belowSymbolCandidate,
                aboveSymbolCandidate,
                leftOfSymbolCandidate,
              ]
            : [
                rightOfSymbolCandidate,
                belowSymbolCandidate,
                flushRightBelowCandidate,
                belowStudentWorkCandidate,
                aboveSymbolCandidate,
                leftOfSymbolCandidate,
              ];

        const stepX = Math.max(10, Math.round(40 * fontScaleFactor));
        const stepY = Math.max(6, Math.round(22 * fontScaleFactor));
        for (let gy = minY; gy <= maxY; gy += stepY) {
          candidates.push([rightAnchorX, gy]);
          candidates.push([maxX, gy]);
          for (let gx = minRightRegionX; gx <= maxX; gx += stepX) {
            candidates.push([gx, gy]);
          }
        }

        for (const [rawX, rawY] of candidates) {
          const cx = Math.max(minX, Math.min(Math.round(rawX), maxX));
          const cy = Math.max(minY, Math.min(Math.round(rawY), maxY));
          const candRect: Rect2D = { x: cx, y: cy, w: boxW, h: boxH };

          const overlapsPlaced = occupiedRects.some((r) => this.rectsOverlap(candRect, r, collisionPad));
          const inkDensity = inkMap ? inkMap.getInkDensity(cx, cy, boxW, boxH) : 0;

          let studentOverlapArea = 0;
          for (const sw of studentWorkRects) {
            studentOverlapArea += this.rectIntersectionArea(candRect, sw);
          }
          const studentOverlapRatio = Math.min(1, studentOverlapArea / Math.max(1, boxW * boxH));

          let promptOverlapArea = 0;
          for (const pr of printedPromptRects) {
            promptOverlapArea += this.rectIntersectionArea(candRect, pr);
          }
          const promptOverlapRatio = Math.min(1, promptOverlapArea / Math.max(1, boxW * boxH));

          const belowIdealY = hasMultiLineContinuationBelowSymbol
            ? belowStudentWorkY
            : symbolRect.y + symbolRect.h + 6 * fontScaleFactor;
          const aboveIdealY = Math.max(minY, symbolRect.y - boxH - 8 * fontScaleFactor);
          const isSameRowRight =
            !hasMultiLineContinuationBelowSymbol &&
            Math.abs(cy - symbolRect.y) <= lineHeight * 1.5 &&
            cx >= symbolRect.x + symbolRect.w;
          const idealRightX = symbolRect.x + symbolRect.w + Math.round(12 * fontScaleFactor);
          const dxNorm = isSameRowRight
            ? Math.abs(cx - idealRightX) / normScale
            : Math.abs(cx - rightAnchorX) / normScale;
          const dyNorm = isSameRowRight
            ? 0
            : preferAboveSymbol
              ? Math.min(Math.abs(cy - aboveIdealY), Math.abs(cy - belowIdealY) + 6 * normScale) / normScale
              : Math.abs(cy - belowIdealY) / normScale;

          const abovePenalty = preferAboveSymbol ? 0 : cy + boxH < symbolRect.y ? 80 : 0;

          let crossOrderPenalty = 0;
          for (const otherSym of otherSymbolRects) {
            if (Math.abs(otherSym.x - symbolRect.x) < 250 * fontScaleFactor) {
              if (otherSym.y > symbolRect.y + 4 && cy > otherSym.y) {
                crossOrderPenalty += 1500;
              } else if (otherSym.y + otherSym.h < symbolRect.y + 4 && cy < otherSym.y + otherSym.h) {
                crossOrderPenalty += 1500;
              }
            }
          }

          const wrapPenalty = !isEnglishPositiveAoComment ? (lines.length > 1 ? 18 + (lines.length - 1) * 10 : 0) : 0;
          const placedCollisionPenalty = overlapsPlaced ? 100000 : 0;
          const isEnglishAoOrSpag = item.color === '#008000' || item.color === '#d97706';

          const studentOverlapPenalty = isEnglishAoOrSpag
            ? studentOverlapRatio > 0.02
              ? 12000 + studentOverlapRatio * 4000
              : studentOverlapRatio * 2000
            : studentOverlapRatio > 0.02
              ? 4500 + studentOverlapRatio * 4000
              : studentOverlapRatio * 1500;

          const inkPenalty = isEnglishAoOrSpag
            ? inkDensity > 0.10
              ? 3500 + inkDensity * 2500
              : inkDensity * 900
            : inkDensity > 0.035
              ? 2800 + inkDensity * 2200
              : inkDensity * 900;

          const promptOverlapPenalty =
            promptOverlapRatio > 0.02
              ? 12000 + promptOverlapRatio * 4000
              : promptOverlapRatio * 2000;

          const totalCost =
            placedCollisionPenalty +
            inkPenalty +
            studentOverlapPenalty +
            promptOverlapPenalty +
            crossOrderPenalty +
            dxNorm * 1.35 +
            dyNorm * 0.95 +
            abovePenalty +
            wrapPenalty;

          if (!bestCandidate || totalCost < bestCandidate.cost) {
            bestCandidate = { x: cx, y: cy, w: boxW, h: boxH, lines, cost: totalCost, studentOverlapRatio, inkDensity };
          }
        }
      }
    };

    evaluateCandidates(searchMinY, searchMaxY, charLimits);

    const isCircleComment = item.annotation?.action === 'circle';
    const isEnglishAoOrSpagItem =
      item.color === '#008000' ||
      item.color === '#d97706' ||
      /\[?AO\d|L[1-6]|SPaG|Flaw|Gap\]?/i.test(String(item.annotation?.text || ''));

    // Only expand to full-page search for non-essay point-based marks when every local slot collided with a placed badge.
    // Never teleport English/essay AO or SPaG callouts 500–1300px away into top/bottom page headers!
    if (!isEnglishAoOrSpagItem && (!bestCandidate || bestCandidate.cost >= 100000)) {
      evaluateCandidates(edgeMargin, maxBottomY, [22, 18]);
    }

    if (!bestCandidate) return '';

    // 🛡️ [ZERO-HANDWRITING-OVERLAP GUARD FOR ESSAYS & FULL-WIDTH PROSE]:
    // On full-width lined paper (e.g. English Language / Literature / Humanities essays),
    // the yellow word circle (`action: 'circle'`) and compact right-margin badge (`AO6 Spell`, `✓ AO5 L3`)
    // already pinpoint the exact word/line cleanly. NEVER stamp a multi-line white reasoning box
    // over student handwriting (`studentOverlapRatio > 0.02` or high ink density).
    // For spelling corrections (`-> 'immeasurable'`), try a compact 1-word `*immeasurable` micro-tag
    // above the circled word ONLY if clean inter-line whitespace exists (`studentOverlapRatio <= 0.02`);
    // otherwise suppress the on-page text box (full reasoning remains in the sidebar feedback panel).
    if (isEnglishAoOrSpagItem && (bestCandidate.studentOverlapRatio > 0.02 || bestCandidate.inkDensity > 0.14)) {
      if (isCircleComment) {
        const spellingCorrectionMatch = reasoningText.match(/(?:->|→)\s*['"“”]?([a-zA-Z]+(?:[-'][a-zA-Z]+)*)['"“”]?/);
        if (spellingCorrectionMatch) {
          const microLabel = `*${spellingCorrectionMatch[1]}`;
          const microSize = Math.max(8, Math.round(reasoningSize * 0.82));
          const microW = this.estimateTextWidth(microLabel, microSize) + 8;
          const microH = Math.round(microSize * 1.15);
          const microX = Math.max(edgeMargin, Math.min(Math.round(studentRect.x), printableRightLimit - microW));
          const microY = Math.max(edgeMargin, Math.round(studentRect.y - microH - 2));
          const microRect: Rect2D = { x: microX, y: microY, w: microW, h: microH };
          const overlapsPlaced = occupiedRects.some((r) => this.rectsOverlap(microRect, r, 2));
          let microOverlapArea = 0;
          for (const sw of studentWorkRects) {
            microOverlapArea += this.rectIntersectionArea(microRect, sw);
          }
          const microOverlapRatio = microOverlapArea / Math.max(1, microW * microH);
          const microInk = inkMap ? inkMap.getInkDensity(microX, microY, microW, microH) : 0;
          if (!overlapsPlaced && microOverlapRatio <= 0.02 && microInk <= 0.10) {
            occupiedRects.push(microRect);
            const haloStrokeWidth = Math.max(1.2, Number((3.0 * fontScaleFactor).toFixed(1)));
            const haloStyle = `paint-order="stroke fill" stroke="rgba(255, 255, 255, 0.92)" stroke-width="${haloStrokeWidth}px" stroke-linecap="round" stroke-linejoin="round"`;
            return `<text x="${microX + 2}" y="${microY + Math.round(microSize * 0.88)}" text-anchor="start" fill="#d97706" ${haloStyle} font-family="${styleConfig.fontFamily}" font-size="${microSize}" font-weight="bold">${escapeXml(microLabel)}</text>`;
          }
        }
      }
      return '';
    }

    const chosenRect: Rect2D = {
      x: bestCandidate.x,
      y: bestCandidate.y,
      w: bestCandidate.w,
      h: bestCandidate.h,
    };
    occupiedRects.push(chosenRect);

    let outSvg = '';
    const textColor = item.color || '#e60000';
    const haloStrokeWidth = Math.max(1.2, Number((3.5 * fontScaleFactor).toFixed(1)));
    const haloStyle = `paint-order="stroke fill" stroke="rgba(255, 255, 255, 0.88)" stroke-width="${haloStrokeWidth}px" stroke-linecap="round" stroke-linejoin="round"`;

    const gapBetween = this.rectDistance(symbolRect, chosenRect);
    const maxLeaderDistance = 260 * fontScaleFactor;
    if (gapBetween > 60 * fontScaleFactor && gapBetween <= maxLeaderDistance) {
      const [sx, sy, tx, ty] = this.getClosestConnectorPoints(symbolRect, chosenRect);
      let crossesObstacle = false;
      const sampleCount = 9;
      for (let i = 1; i <= sampleCount; i++) {
        const t = i / (sampleCount + 1);
        const px = sx + (tx - sx) * t;
        const py = sy + (ty - sy) * t;
        const hitPrompt = printedPromptRects.some(
          pr => px >= pr.x - 2 && px <= pr.x + pr.w + 2 && py >= pr.y - 2 && py <= pr.y + pr.h + 2
        );
        if (hitPrompt) {
          crossesObstacle = true;
          break;
        }
        const hitOtherStudent = studentWorkRects.some(sw => {
          const isOwn = sw.x === studentRect.x && sw.y === studentRect.y && sw.w === studentRect.w && sw.h === studentRect.h;
          if (isOwn) return false;
          return px >= sw.x && px <= sw.x + sw.w && py >= sw.y && py <= sw.y + sw.h;
        });
        if (hitOtherStudent) {
          crossesObstacle = true;
          break;
        }
        if (inkMap) {
          const probeSize = Math.max(12, Math.round(24 * fontScaleFactor));
          if (inkMap.getInkDensity(px - probeSize / 2, py - probeSize / 2, probeSize, probeSize) > 0.06) {
            crossesObstacle = true;
            break;
          }
        }
      }
      if (!crossesObstacle) {
        const strokeW = Math.max(1.0, Number((2 * fontScaleFactor).toFixed(1)));
        const dash = `${Math.max(2, Math.round(5 * fontScaleFactor))},${Math.max(2, Math.round(4 * fontScaleFactor))}`;
        outSvg += `<line x1="${Math.round(sx)}" y1="${Math.round(sy)}" x2="${Math.round(tx)}" y2="${Math.round(ty)}" stroke="${textColor}" stroke-width="${strokeW}" stroke-dasharray="${dash}" opacity="0.70" stroke-linecap="round" />`;
      }
    }

    const pillRx = Math.max(4, Math.round(7 * fontScaleFactor));
    outSvg += `<rect x="${chosenRect.x}" y="${chosenRect.y}" width="${chosenRect.w}" height="${chosenRect.h}" rx="${pillRx}" fill="rgba(255, 255, 255, 0.75)" />`;

    const firstBaselineY = bestCandidate.y + bgPadY + reasoningSize * 0.88;
    bestCandidate.lines.forEach((line, i) => {
      const lineY = firstBaselineY + i * lineHeight;
      outSvg += `<text x="${bestCandidate!.x + bgPadX}" y="${lineY}" text-anchor="start" fill="${textColor}" ${haloStyle} font-family="${styleConfig.fontFamily}" font-size="${reasoningSize}" font-weight="bold">${escapeXml(line)}</text>`;
    });

    return outSvg;
  }
}
