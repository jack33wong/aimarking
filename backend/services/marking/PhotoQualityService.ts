/**
 * Photo / Scan Quality Service (v1 — Zero-False-Positive Capture Feedback)
 *
 * Design principles:
 * 1. Zero extra LLM cost: combines Pre-Flight Vision `photo_quality_issues` (`iq`)
 *    with deterministic `sharp.stats()` luminance/contrast & resolution checks.
 * 2. Digital PDFs are always suppressed (`isDigitalPdf: true`, `rating: 'good'`, `issues: []`)
 *    so born-digital uploads never receive spurious camera-angle warnings.
 * 3. Constructive, non-defensive coaching: explains how tilted angles, dim lighting,
 *    or blur can make small arrows, symbols, or decimals harder to read accurately.
 */

export type PhotoQualityRating = 'good' | 'fair' | 'poor';

export type PhotoQualityIssueType =
  | 'angled'
  | 'blurry'
  | 'dim_lighting'
  | 'shadow_or_glare'
  | 'curved_page'
  | 'low_res';

export interface PhotoQualityPageIssue {
  pageIndex: number;   // 0-based
  pageNumber: number;  // 1-based for display
  questions: string[]; // e.g. ['10']
  reasons: PhotoQualityIssueType[];
}

export interface PhotoQualitySummaryPayload {
  rating: PhotoQualityRating;
  label: 'Good' | 'Fair' | 'Poor';
  tip: string;
  isDigitalPdf: boolean;
  affectedPageCount: number;
  totalPageCount: number;
  topReasons: PhotoQualityIssueType[];
  issues: PhotoQualityPageIssue[]; // capped to top 6 affected pages
}

export interface PhotoQualityCaptureMetrics {
  width: number;
  height: number;
  meanLuminance: number;
  contrastStdDev: number;
}

export interface AnalyzePhotoQualityParams {
  geometryResults?: any[];
  standardizedPages?: Array<{
    pageIndex?: number;
    width?: number;
    height?: number;
    captureMetrics?: PhotoQualityCaptureMetrics;
  }>;
  allQuestionResults?: Array<{
    questionNumber?: string | number;
    pageIndex?: number;
    sourceImageIndices?: number[];
  }>;
  isDigitalPdf: boolean;
}

const VALID_ISSUE_TYPES = new Set<PhotoQualityIssueType>([
  'angled',
  'blurry',
  'dim_lighting',
  'shadow_or_glare',
  'curved_page',
  'low_res',
]);

const REASON_PHRASES: Record<PhotoQualityIssueType, string> = {
  angled: 'at an angle',
  blurry: 'slightly blurry',
  dim_lighting: 'in dim light',
  shadow_or_glare: 'with shadows or glare',
  curved_page: 'on a curved page',
  low_res: 'at low resolution',
};

function buildTip(topReasons: PhotoQualityIssueType[]): string {
  if (topReasons.length === 0) return '';
  const phrases = topReasons.slice(0, 2).map((r) => REASON_PHRASES[r]).filter(Boolean);
  const joined = phrases.length === 2 ? `${phrases[0]} and ${phrases[1]}` : (phrases[0] || 'in less-than-ideal conditions');
  return `Some pages were photographed ${joined} — shooting flat from directly above in bright, even light helps read small diagrams and symbols more accurately.`;
}

function buildQuestionsByPageMap(
  allQuestionResults?: AnalyzePhotoQualityParams['allQuestionResults']
): Map<number, string[]> {
  const map = new Map<number, string[]>();
  if (!Array.isArray(allQuestionResults)) return map;

  for (const qr of allQuestionResults) {
    const qNum = String(qr?.questionNumber ?? '').replace(/^Q/i, '').trim();
    if (!qNum) continue;
    const pages = new Set<number>();
    if (typeof qr?.pageIndex === 'number' && qr.pageIndex >= 0) {
      pages.add(qr.pageIndex);
    }
    if (Array.isArray(qr?.sourceImageIndices)) {
      for (const p of qr.sourceImageIndices) {
        if (typeof p === 'number' && p >= 0) pages.add(p);
      }
    }
    for (const p of pages) {
      if (!map.has(p)) map.set(p, []);
      const list = map.get(p)!;
      if (!list.includes(qNum)) list.push(qNum);
    }
  }
  return map;
}

export class PhotoQualityService {
  static analyze(params: AnalyzePhotoQualityParams): PhotoQualitySummaryPayload {
    const pages = Array.isArray(params.standardizedPages) ? params.standardizedPages : [];
    const geos = Array.isArray(params.geometryResults) ? params.geometryResults : [];
    const totalPageCount = Math.max(pages.length, geos.length);

    if (params.isDigitalPdf) {
      return {
        rating: 'good',
        label: 'Good',
        tip: '',
        isDigitalPdf: true,
        affectedPageCount: 0,
        totalPageCount,
        topReasons: [],
        issues: [],
      };
    }

    const qByPage = buildQuestionsByPageMap(params.allQuestionResults);
    const affected: PhotoQualityPageIssue[] = [];
    const reasonCounts = new Map<PhotoQualityIssueType, number>();
    let contentPageCount = 0;
    let blurryOrLowResPages = 0;
    let multiIssuePages = 0;

    for (let i = 0; i < totalPageCount; i++) {
      const geo = geos[i];
      const page = pages[i];
      if (geo?.is_marking_scheme || geo?.is_cover_page || geo?.is_reference_insert) {
        continue;
      }
      contentPageCount++;

      const reasons = new Set<PhotoQualityIssueType>();
      const rawVisionIssues = Array.isArray(geo?.photo_quality_issues) ? geo.photo_quality_issues : [];
      for (const tag of rawVisionIssues) {
        const cleaned = String(tag || '').trim().toLowerCase() as PhotoQualityIssueType;
        if (VALID_ISSUE_TYPES.has(cleaned)) {
          reasons.add(cleaned);
        }
      }

      const w = Number(page?.captureMetrics?.width ?? page?.width ?? 0);
      const h = Number(page?.captureMetrics?.height ?? page?.height ?? 0);
      if (w > 0 && h > 0 && Math.min(w, h) < 850) {
        reasons.add('low_res');
      }

      const lum = page?.captureMetrics?.meanLuminance;
      const std = page?.captureMetrics?.contrastStdDev;
      if (
        typeof lum === 'number' &&
        typeof std === 'number' &&
        lum < 145 &&
        std < 42
      ) {
        reasons.add('dim_lighting');
      }

      if (reasons.size === 0) continue;

      const reasonArr = Array.from(reasons);
      if (reasons.has('blurry') || reasons.has('low_res')) blurryOrLowResPages++;
      if (reasons.size >= 2) multiIssuePages++;
      for (const r of reasonArr) {
        reasonCounts.set(r, (reasonCounts.get(r) || 0) + 1);
      }

      const pageIndex = typeof page?.pageIndex === 'number' && page.pageIndex >= 0 ? page.pageIndex : i;
      affected.push({
        pageIndex,
        pageNumber: pageIndex + 1,
        questions: qByPage.get(pageIndex) || [],
        reasons: reasonArr,
      });
    }

    if (affected.length === 0) {
      return {
        rating: 'good',
        label: 'Good',
        tip: '',
        isDigitalPdf: false,
        affectedPageCount: 0,
        totalPageCount: contentPageCount || totalPageCount,
        topReasons: [],
        issues: [],
      };
    }

    const effectiveTotal = Math.max(contentPageCount, affected.length, 1);
    const isPoor = blurryOrLowResPages >= 2 || (multiIssuePages >= 2 && multiIssuePages / effectiveTotal >= 0.5);
    const rating: PhotoQualityRating = isPoor ? 'poor' : 'fair';
    const label = rating === 'poor' ? 'Poor' : 'Fair';

    const topReasons = Array.from(reasonCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([reason]) => reason);

    // Prioritize pages with more simultaneous issues first, then reading order
    const sortedIssues = [...affected]
      .sort((a, b) => b.reasons.length - a.reasons.length || a.pageIndex - b.pageIndex)
      .slice(0, 6);

    return {
      rating,
      label,
      tip: buildTip(topReasons),
      isDigitalPdf: false,
      affectedPageCount: affected.length,
      totalPageCount: contentPageCount || totalPageCount,
      topReasons,
      issues: sortedIssues,
    };
  }
}
