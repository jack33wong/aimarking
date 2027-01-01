import {
  isRecognizedAcademicSubject,
  sanitizePageLayout,
  type GeometryAnalysisResult,
  type PageLayoutType
} from './ImageGeometryService.js';
import {
  areSubjectsCompatible,
  collapseCompatibleSubjectAliases,
  hasUnofficialPaperIndicators,
  hasVerifiedUnofficialGeometryFlag
} from './MarkingHelpers.js';
import { hasSeriesConflict } from './questionDetectionService.js';
import { normalizeFullPaperCode as canonicalNormalizeFullPaperCode } from '../../domain/curriculum/index.js';

export type SupportedUserPlan = 'free' | 'pro' | 'ultra' | 'admin_test';

export interface ResolvedPageLimits {
  userPlan: SupportedUserPlan;
  isFreeUser: boolean;
  isProOrUltra: boolean;
  maxPagesLimit: number;
  maxFreePages: number;
  maxRawCombinedPages: number;
  effectiveMaxPages: number;
}

export interface PageLimitCheckResult {
  exceeded: boolean;
  code?: 'PDF_PAGE_LIMIT_EXCEEDED' | 'FREE_PAGE_LIMIT_EXCEEDED';
  limit?: number;
  shortTitle?: string;
}

/**
 * Single source of truth for upload & grading page limits across Pre-Inspect and MarkingPipelineService.
 */
export function resolvePageLimits(userId?: string | null, userPlanRaw?: string | null): ResolvedPageLimits {
  const rawPlan = (userPlanRaw || 'free').trim();
  const userPlan: SupportedUserPlan =
    rawPlan === 'pro' || rawPlan === 'ultra' || rawPlan === 'admin_test' ? rawPlan : 'free';
  const normalizedUserId = userId && userId !== 'anonymous' && !String(userId).startsWith('guest:') ? userId : undefined;
  const isFreeUser = !normalizedUserId || userPlan === 'free';
  const isProOrUltra = Boolean(
    normalizedUserId && (userPlan === 'pro' || userPlan === 'ultra' || userPlan === 'admin_test')
  );

  const maxPagesLimit = isProOrUltra
    ? Number.MAX_SAFE_INTEGER
    : parseInt(process.env.MAX_UPLOAD_PAGES || '50', 10);
  const maxFreePages = parseInt(process.env.MAX_FREE_PAGES || '50', 10);
  const maxRawCombinedPages = isProOrUltra
    ? Number.MAX_SAFE_INTEGER
    : parseInt(process.env.MAX_RAW_UPLOAD_PAGES || '100', 10);
  const effectiveMaxPages = isProOrUltra
    ? Number.MAX_SAFE_INTEGER
    : (isFreeUser ? Math.min(maxFreePages, maxPagesLimit) : maxPagesLimit);

  return {
    userPlan,
    isFreeUser,
    isProOrUltra,
    maxPagesLimit,
    maxFreePages,
    maxRawCombinedPages,
    effectiveMaxPages,
  };
}

/**
 * Determines whether the pipeline should run the per-user credit gate (`checkCredits`).
 * Returns false for anonymous/guest users and admin recovery re-marks so admin recovery
 * never deducts credits, blocks on 0 balance, or reconciles/mutates the user's `planId`.
 */
export function shouldRunUserCreditGate(req: any, userId?: string | null): boolean {
  if (!userId || userId === 'anonymous' || String(userId).startsWith('guest:')) {
    return false;
  }
  if (req?.user?.role === 'admin_recovery' || req?.skipCreditCheck === true) {
    return false;
  }
  return true;
}

/**
 * Deterministic check for raw combined page limit (default 100 pages for non-Pro/Ultra).
 */
export function checkRawCombinedPageLimit(totalRawPages: number, limits: ResolvedPageLimits): PageLimitCheckResult {
  if (!limits.isProOrUltra && totalRawPages > limits.maxRawCombinedPages) {
    return {
      exceeded: true,
      code: 'PDF_PAGE_LIMIT_EXCEEDED',
      limit: limits.maxRawCombinedPages,
      shortTitle: `${totalRawPages} pages uploaded — max ${limits.maxRawCombinedPages} raw pages per upload`,
    };
  }
  return { exceeded: false };
}

/**
 * Deterministic check for student page grading limit (default 50 student pages for Free/non-Pro; Mark Scheme pages exempt).
 */
export function checkStudentPageLimit(studentPageCount: number, limits: ResolvedPageLimits): PageLimitCheckResult {
  if (limits.isFreeUser && studentPageCount > limits.maxFreePages) {
    return {
      exceeded: true,
      code: 'FREE_PAGE_LIMIT_EXCEEDED',
      limit: limits.maxFreePages,
      shortTitle: `${studentPageCount} student pages — Free limit is ${limits.maxFreePages} pages (split or upgrade to Pro)`,
    };
  }
  if (!limits.isProOrUltra && studentPageCount > limits.maxPagesLimit) {
    return {
      exceeded: true,
      code: 'PDF_PAGE_LIMIT_EXCEEDED',
      limit: limits.maxPagesLimit,
      shortTitle: `${studentPageCount} student pages — max ${limits.maxPagesLimit} pages per submission`,
    };
  }
  return { exceeded: false };
}

/**
 * Single source of truth for identifying academic non-Maths/English pages that require a mark scheme
 * (or AI General Rubric / cataloged official DB scheme). Excludes NON_ACADEMIC, unreadable, and mark scheme pages.
 */
export function filterAcademicUnsupportedPages(geometryResults: Array<GeometryAnalysisResult | undefined>): GeometryAnalysisResult[] {
  return geometryResults.filter(
    (g): g is GeometryAnalysisResult =>
      Boolean(g) &&
      g!.is_acceptable_quality !== false &&
      g!.is_supported_doc === false &&
      !g!.is_marking_scheme &&
      g!.detected_subject !== 'NON_ACADEMIC' &&
      !/not educational|please upload an academic exam|non-academic/i.test(g!.rejection_reason || '') &&
      (g!.detected_subject === 'ENGLISH_LITERATURE' ||
        (g!.detected_subject === 'UNSUPPORTED_SUBJECT' && isRecognizedAcademicSubject(g!.unsupported_subject_name)))
  );
}

/**
 * In a multi-page upload where the majority of non-scheme academic pages belong to a built-in supported
 * subject (MATHS or ENGLISH_LANGUAGE) and the unsupported page count is below the multi-page consensus
 * rejection threshold (< 2 pages AND < 40% of non-scheme pages), rescue the minority academic page(s)
 * in-place so a single Mechanics/word-problem page in the middle of a Maths paper is never silently dropped.
 */
export function rescueMinorityUnsupportedPagesInSupportedBatch(
  geometryResults: Array<GeometryAnalysisResult | undefined>
): { rescuedCount: number; dominantSupportedSubject?: 'MATHS' | 'ENGLISH_LANGUAGE' } {
  const nonSchemeGeos = geometryResults.filter(
    (g): g is GeometryAnalysisResult => Boolean(g) && !g!.is_marking_scheme && g!.is_acceptable_quality !== false
  );
  if (nonSchemeGeos.length < 2) {
    return { rescuedCount: 0 };
  }

  const unsupportedPages = filterAcademicUnsupportedPages(geometryResults);
  const continuationNonAcademicPages = nonSchemeGeos.filter((g) => {
    if (g.detected_subject !== 'NON_ACADEMIC') return false;
    const text = `${g.visual_observations || ''} ${g.evidence_text_snippet || ''}`.toLowerCase();
    const hasExplicitNonAcademic =
      /parking|car park|arrival time|doors open|venue direction|desk card|receipt|invoice|banknote|selfie|restaurant menu/i.test(text);
    return (
      !hasExplicitNonAcademic &&
      /\b(?:question\s+\d+(?:\s+continued)?|leave\s+blank|do\s+not\s+write\s+in\s+this\s+area|lined\s+answer|continuation\s+sheet|turn\s+over)\b/i.test(text)
    );
  });

  const rescueCandidates = [...unsupportedPages, ...continuationNonAcademicPages];
  if (rescueCandidates.length === 0) {
    return { rescuedCount: 0 };
  }

  const unsupportedRatio = unsupportedPages.length / Math.max(1, nonSchemeGeos.length);
  const canRescueUnsupported = unsupportedPages.length < 2 && unsupportedRatio < 0.4;
  const pagesToRescue = canRescueUnsupported ? rescueCandidates : continuationNonAcademicPages;
  if (pagesToRescue.length === 0) {
    return { rescuedCount: 0 };
  }

  const mathsCount = nonSchemeGeos.filter(
    (g) => g.is_supported_doc !== false && (g.detected_subject === 'MATHS' || !g.detected_subject)
  ).length;
  const engLangCount = nonSchemeGeos.filter(
    (g) => g.is_supported_doc !== false && g.detected_subject === 'ENGLISH_LANGUAGE'
  ).length;

  if (mathsCount === 0 && engLangCount === 0) {
    return { rescuedCount: 0 };
  }

  const dominantSupportedSubject: 'MATHS' | 'ENGLISH_LANGUAGE' =
    engLangCount > mathsCount ? 'ENGLISH_LANGUAGE' : 'MATHS';

  let rescuedCount = 0;
  for (const g of pagesToRescue) {
    g.is_supported_doc = true;
    g.detected_subject = dominantSupportedSubject;
    g.unsupported_subject_name = undefined;
    g.rejection_reason = undefined;
    rescuedCount++;
  }

  return { rescuedCount, dominantSupportedSubject };
}

/**
 * Collapse compatible subject aliases from unsupported academic geometry results.
 */
export function extractDistinctUnsupportedSubjects(unsupportedPages: GeometryAnalysisResult[]): string[] {
  const isBoardOrGenericPaperLabel = (label: string): boolean =>
    /^(?:wjec|eduqas|wjec\s+eduqas|aqa|ocr|edexcel|pearson(?:\s+edexcel)?|cie|cambridge|sqa|ccea|ib)(?:\s+(?:exam\s+)?paper)?$|^(?:exam|past|question)\s+paper$/i.test(
      label.trim()
    );

  const rawLabels = unsupportedPages
    .map((g) =>
      g?.detected_subject === 'ENGLISH_LITERATURE'
        ? 'English Literature'
        : (g?.unsupported_subject_name || '').trim()
    )
    .filter(Boolean);

  const meaningfulLabels = rawLabels.filter((l) => !isBoardOrGenericPaperLabel(l));
  const effectiveLabels = meaningfulLabels.length > 0 ? meaningfulLabels : rawLabels;

  // Count votes per label so dominant majority subject always sorts first
  const counts = new Map<string, number>();
  for (const label of effectiveLabels) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const ordered = [...effectiveLabels].sort(
    (a, b) => (counts.get(b.toLowerCase()) || 0) - (counts.get(a.toLowerCase()) || 0)
  );
  return collapseCompatibleSubjectAliases(ordered);
}

/**
 * Extract normalized full official paper codes (e.g. "8464/B/1F", "1MA1/2H", "8700/1", "J560/01", "C112U10-1").
 * Delegates to the single canonical PaperIdentity parser.
 */
export function normalizeFullPaperCode(code?: string): string | undefined {
  return canonicalNormalizeFullPaperCode(code);
}

export function findDistinctFullPaperCodes(codes: Array<string | undefined>): string[] {
  const unique = new Set<string>();
  for (const raw of codes) {
    const normalized = normalizeFullPaperCode(raw);
    if (normalized) unique.add(normalized);
  }
  return Array.from(unique);
}

/**
 * Shared auto-cataloged official Mark Scheme DB lookup used by both Pre-Inspect and MarkingPipelineService.
 * Skips lookup for unofficial/practice papers.
 * When `allowAllSubjects` is true (Pre-Inspect v2), runs the 3-tier zero-LLM cascade across ALL subjects in DB
 * (Maths, English Language, Sciences, Humanities, etc.).
 */
export async function lookupCatalogedOfficialSchemeIfEligible(params: {
  geometryResults: Array<GeometryAnalysisResult | undefined>;
  unsupportedPages: GeometryAnalysisResult[];
  distinctUnsupportedSubjects: string[];
  customText?: string;
  fileNames?: string[];
  allowAllSubjects?: boolean;
}): Promise<{
  catalogedScheme: any | null;
  skippedUnofficial: boolean;
  matchedVia?: 'code_series' | 'snippet_containment' | 'strict_question_detect';
}> {
  const { geometryResults, unsupportedPages, distinctUnsupportedSubjects, customText, fileNames, allowAllSubjects = false } = params;
  const candidatePaperCodes = findDistinctFullPaperCodes(
    geometryResults.filter((g): g is GeometryAnalysisResult => Boolean(g && !g.is_marking_scheme)).map((g) => g.paper_code_hint)
  );
  const hasSingleOfficialPaperCode = candidatePaperCodes.length === 1;
  if (!allowAllSubjects && (unsupportedPages.length === 0 || (distinctUnsupportedSubjects.length > 1 && !hasSingleOfficialPaperCode))) {
    return { catalogedScheme: null, skippedUnofficial: false };
  }
  if (allowAllSubjects && distinctUnsupportedSubjects.length > 1 && !hasSingleOfficialPaperCode) {
    return { catalogedScheme: null, skippedUnofficial: false };
  }

  const candidatePages: GeometryAnalysisResult[] = allowAllSubjects
    ? geometryResults.filter(
        (g): g is GeometryAnalysisResult =>
          Boolean(g) &&
          !g!.is_marking_scheme &&
          g!.is_acceptable_quality !== false &&
          g!.detected_subject !== 'NON_ACADEMIC'
      )
    : unsupportedPages;

  if (candidatePages.length === 0) {
    return { catalogedScheme: null, skippedUnofficial: false };
  }

  const hasGeometryUnofficialFlag = hasVerifiedUnofficialGeometryFlag(geometryResults);
  const combinedGeoHints = [
    ...geometryResults.map((g) => g?.paper_code_hint || ''),
    ...geometryResults.map((g) => g?.evidence_text_snippet || ''),
    ...geometryResults.map((g) => g?.unofficial_reason || ''),
    customText || '',
  ]
    .filter(Boolean)
    .join(' ');

  if (hasGeometryUnofficialFlag || hasUnofficialPaperIndicators(combinedGeoHints)) {
    return { catalogedScheme: null, skippedUnofficial: true };
  }

  try {
    let primarySubjName = distinctUnsupportedSubjects[0] || unsupportedPages[0]?.unsupported_subject_name || undefined;
    if (!primarySubjName && allowAllSubjects) {
      const detectedSubj = candidatePages.find((g) => g.detected_subject)?.detected_subject;
      if (detectedSubj === 'MATHS') primarySubjName = 'Mathematics';
      else if (detectedSubj === 'ENGLISH_LANGUAGE') primarySubjName = 'English Language';
      else if (detectedSubj === 'ENGLISH_LITERATURE') primarySubjName = 'English Literature';
      else if (detectedSubj === 'UNSUPPORTED_SUBJECT') {
        primarySubjName = candidatePages.find((g) => g.unsupported_subject_name)?.unsupported_subject_name;
      }
    }

    const explicitGeoSeries = geometryResults
      .filter((g): g is GeometryAnalysisResult => Boolean(g && !g.is_marking_scheme && g.exam_series && g.exam_series.trim()))
      .map((g) => g.exam_series!.trim())
      .find(Boolean);
    const seriesPattern = /\b((?:May\/June|Oct\/Nov|May\/Jun|Oct\/November|June|May|Summer|November|Nov|Autumn|January|Jan|Winter)\s+20\d{2})\b/i;
    const fileNamesText = (fileNames || []).filter(Boolean).join(' ');
    const explicitNonSnippetHints = [explicitGeoSeries || '', fileNamesText, customText || ''].filter(Boolean).join(' ');
    const fullSeriesMatch =
      explicitNonSnippetHints.match(seriesPattern) ||
      combinedGeoHints.match(seriesPattern);
    const yearOnlyMatch =
      explicitNonSnippetHints.match(/\b(20\d{2})\b/) ||
      combinedGeoHints.match(/\b(20\d{2})\b/);
    const examSeriesHint = explicitGeoSeries || fullSeriesMatch?.[1] || yearOnlyMatch?.[1];
    const detectedPaperCodes = findDistinctFullPaperCodes(candidatePages.map((g) => g.paper_code_hint));

    const { MarkingSchemeParserService } = await import('./MarkingSchemeParserService.js');
    // Tier 1: Exact paper code + unambiguous series (never guesses an arbitrary year if multiple series exist)
    let catalogedScheme = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
      combinedGeoHints,
      primarySubjName,
      examSeriesHint,
      { requireExplicitSeriesIfAmbiguous: true }
    );
    let matchedVia: 'code_series' | 'snippet_containment' | 'strict_question_detect' | undefined = catalogedScheme
      ? 'code_series'
      : undefined;

    // Tier 2: 📚 [QUESTION-TEXT DB FALLBACK]
    // Match verbatim evidence_text_snippet question stems via asymmetric containment against the in-memory
    // fullExamPapers catalog (also disambiguates multi-year paper codes like 1MA1/1H when no year is printed).
    // Zero extra LLM calls.
    if (!catalogedScheme) {
      const normalizeForContainment = (s: string): string =>
        String(s || '')
          .replace(/\\text\{([^}]*)\}/g, '$1')
          .replace(/\\[a-zA-Z]+/g, ' ')
          .replace(/[$^{}\\_]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

      const seenSnippets = new Set<string>();
      const snippetCandidates = candidatePages
        .map((g) => {
          const raw = String(g?.evidence_text_snippet || '').trim();
          const norm = normalizeForContainment(raw);
          const words = norm ? norm.split(' ') : [];
          return { raw, norm, words };
        })
        .filter((item) => {
          if (item.norm.length < 25 || item.words.length < 5) return false;
          if (seenSnippets.has(item.norm)) return false;
          seenSnippets.add(item.norm);
          return true;
        })
        .sort((a, b) => b.norm.length - a.norm.length)
        .slice(0, 6);

      if (snippetCandidates.length > 0) {
        const { QuestionDetectionService } = await import('./questionDetectionService.js');
        const qds = QuestionDetectionService.getInstance();
        const allPapers = (await qds.getExamPapersList()).filter((p: any) => p?.hasMarkingScheme !== false);
        const hintYear = examSeriesHint?.match(/\b(20\d{2})\b/)?.[1];

        const collectPaperText = (paper: any): string => {
          const parts: string[] = [];
          const walk = (node: any) => {
            if (!node || typeof node !== 'object') return;
            for (const key of ['question_text', 'text', 'question', 'questionText', 'sub_question', 'context']) {
              if (typeof node[key] === 'string' && node[key].trim()) {
                parts.push(node[key]);
              }
            }
            const subs = node.sub_questions || node.subQuestions;
            if (Array.isArray(subs)) {
              subs.forEach(walk);
            }
          };
          const qs = paper?.questions;
          if (Array.isArray(qs)) {
            qs.forEach(walk);
          } else if (qs && typeof qs === 'object') {
            Object.values(qs).forEach(walk);
          }
          return normalizeForContainment(parts.join(' '));
        };

        const matchesSnippet = (
          paperNorm: string,
          paperWords: Set<string>,
          paperBigrams: Set<string>,
          snip: { norm: string; words: string[] }
        ): boolean => {
          if (paperNorm.includes(snip.norm)) return true;
          if (snip.words.length < 6 || snip.norm.length < 30) return false;
          let matchedWords = 0;
          for (const w of snip.words) {
            if (paperWords.has(w)) matchedWords++;
          }
          if (matchedWords / snip.words.length < 0.85) return false;
          const totalBigrams = snip.words.length - 1;
          let matchedBigrams = 0;
          for (let i = 0; i < totalBigrams; i++) {
            if (paperBigrams.has(`${snip.words[i]} ${snip.words[i + 1]}`)) matchedBigrams++;
          }
          return matchedBigrams / totalBigrams >= 0.75;
        };

        const normPaperCode = (c: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
        const codeFilterSet = new Set(detectedPaperCodes.map(normPaperCode));

        const scanPool = (pool: any[]) => {
          let bestMatch: { paper: any; matchedCount: number; matchedChars: number; sampleSnippet: string } | null = null;

          for (const paper of pool) {
            const meta = paper?.metadata || {};
            const code = String(meta.exam_code || meta.code || '').trim();
            if (!code) continue;
            const paperSubj = String(meta.subject || '').trim();
            if (primarySubjName && paperSubj && !areSubjectsCompatible(primarySubjName, paperSubj)) {
              continue;
            }
            const paperSeries = String(meta.exam_series || meta.series || '').trim();
            const paperBoard = String(meta.exam_board || meta.board || '').trim();
            if (examSeriesHint && paperSeries && hasSeriesConflict(examSeriesHint, paperSeries, paperBoard)) {
              continue;
            }
            if (hintYear && paperSeries && !paperSeries.includes(hintYear)) {
              continue;
            }

            const paperNorm = collectPaperText(paper);
            if (paperNorm.length < 30) continue;
            const pWordsArr = paperNorm.split(' ');
            const pWordSet = new Set(pWordsArr);
            const pBigramSet = new Set<string>();
            for (let i = 0; i < pWordsArr.length - 1; i++) {
              pBigramSet.add(`${pWordsArr[i]} ${pWordsArr[i + 1]}`);
            }

            let matchedCount = 0;
            let matchedChars = 0;
            let sampleSnippet = '';
            for (const snip of snippetCandidates) {
              if (matchesSnippet(paperNorm, pWordSet, pBigramSet, snip)) {
                matchedCount++;
                matchedChars += snip.norm.length;
                if (!sampleSnippet) sampleSnippet = snip.raw;
              }
            }

            if (
              matchedCount > 0 &&
              (!bestMatch ||
                matchedCount > bestMatch.matchedCount ||
                (matchedCount === bestMatch.matchedCount && matchedChars > bestMatch.matchedChars))
            ) {
              bestMatch = { paper, matchedCount, matchedChars, sampleSnippet };
            }
          }
          return bestMatch;
        };

        // Scope to detected paper-code candidates first (instant multi-year disambiguation);
        // fall back to full subject pool only if no paper code was detected.
        const scopedPapers =
          codeFilterSet.size > 0
            ? (allPapers || []).filter((p: any) =>
                codeFilterSet.has(normPaperCode(p?.metadata?.exam_code || p?.metadata?.code || ''))
              )
            : [];
        const bestMatch =
          scopedPapers.length > 0 ? scanPool(scopedPapers) : scanPool(allPapers || []);

        if (bestMatch) {
          const meta = bestMatch.paper.metadata || {};
          const matchedCode = String(meta.exam_code || meta.code || '').trim();
          const matchedSeries = String(meta.exam_series || meta.series || '').trim();
          const matchedBoard = String(meta.exam_board || meta.board || '').trim();
          const matchedSubj = String(meta.subject || '').trim();

          const resolved = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
            matchedCode,
            primarySubjName || matchedSubj,
            matchedSeries || examSeriesHint,
            { requireExplicitSeriesIfAmbiguous: true }
          );
          if (resolved) {
            catalogedScheme = resolved;
            matchedVia = 'snippet_containment';
            console.log(
              `📚 [AUTO-CATALOG TEXT-FALLBACK] Matched ${bestMatch.matchedCount}/${snippetCandidates.length} snippet(s) (e.g. "${bestMatch.sampleSnippet.slice(0, 60)}") -> ${matchedBoard} ${matchedCode} (${matchedSeries || 'N/A'})`
            );
          }
        }
      }
    }

    // Tier 3 (Short Maths Fallback): For compact pure-Maths snippets (e.g. "Solve 3x^2 - 5x - 2 = 0")
    // that are too short for 5-word Tier 2 containment, run strict high-threshold detectQuestion().
    if (!catalogedScheme && allowAllSubjects && primarySubjName === 'Mathematics') {
      const shortMathsPage = candidatePages.find(
        (g) =>
          g.detected_subject === 'MATHS' &&
          typeof g.evidence_text_snippet === 'string' &&
          g.evidence_text_snippet.trim().length >= 12 &&
          !g.is_cover_page
      );
      if (shortMathsPage && shortMathsPage.evidence_text_snippet) {
        const { QuestionDetectionService } = await import('./questionDetectionService.js');
        const qds = QuestionDetectionService.getInstance();
        const hintForDetect = [detectedPaperCodes[0], examSeriesHint].filter(Boolean).join(' ') || undefined;
        const detectRes = await qds.detectQuestion(
          shortMathsPage.evidence_text_snippet.trim(),
          shortMathsPage.first_question_number ? String(shortMathsPage.first_question_number) : undefined,
          hintForDetect,
          { subjectGateKey: 'MATHS', allowCroppedQ1Exemption: false }
        );
        const topAudit = detectRes?.hintMetadata?.auditTrail?.[0];
        const topTextScoreMatch = topAudit?.scoreBreakdown?.match(/Txt:([0-9.]+)/);
        const topTextScore = detectRes.match?.textSimilarity ?? (topTextScoreMatch ? parseFloat(topTextScoreMatch[1]) : 0);
        const matchConfidence = detectRes.match?.confidence || 0;
        const hintYearTier3 = examSeriesHint?.match(/\b(20\d{2})\b/)?.[1];
        const tier3SeriesConflict = Boolean(
          (examSeriesHint &&
            detectRes?.match?.examSeries &&
            hasSeriesConflict(examSeriesHint, String(detectRes.match.examSeries), detectRes?.match?.board)) ||
          (hintYearTier3 &&
            detectRes?.match?.examSeries &&
            !String(detectRes.match.examSeries).includes(hintYearTier3))
        );
        if (
          detectRes?.found &&
          !tier3SeriesConflict &&
          detectRes.match?.paperCode &&
          detectRes.match?.markingScheme &&
          matchConfidence >= 0.85 &&
          (topTextScore === 0 || topTextScore >= 0.65)
        ) {
          const resolved = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
            detectRes.match.paperCode,
            'Mathematics',
            detectRes.match.examSeries || examSeriesHint,
            { requireExplicitSeriesIfAmbiguous: true }
          );
          if (resolved) {
            catalogedScheme = resolved;
            matchedVia = 'strict_question_detect';
            console.log(
              `📚 [PRE-INSPECT STRICT-MATHS] Matched short Maths snippet -> ${detectRes.match.board || ''} ${detectRes.match.paperCode} (${detectRes.match.examSeries || 'N/A'}) (conf=${matchConfidence.toFixed(2)})`
            );
          }
        }
      }
    }

    return { catalogedScheme: catalogedScheme || null, skippedUnofficial: false, matchedVia };
  } catch {
    return { catalogedScheme: null, skippedUnofficial: false };
  }
}

export interface UserConfirmedPaperPayload {
  board?: string;
  qualification?: string;
  paperCode?: string;
  examSeries?: string;
  subject?: string;
  displayLabel?: string;
}

/**
 * Fast (~1ms, 0 LLM calls) post-OCR verification gate that checks 1–3 extracted questions
 * (beginning, middle, end) against a single candidate DB paper in `fullExamPapers`.
 * Prevents a false-positive Pre-Inspect match (or misclicked user selection) from ever
 * marking a student's work against the wrong mark scheme.
 */
export async function verifyCandidatePaperAgainstExtractedQuestions(params: {
  candidatePaper: UserConfirmedPaperPayload;
  individualQuestions: Array<{ text?: string; questionNumber?: string | null; parentText?: string }>;
  hasPrintedQuestions?: boolean;
  isUserConfirmed?: boolean;
}): Promise<{
  verified: boolean;
  matchedCount: number;
  probedCount: number;
  reason: string;
}> {
  const { candidatePaper, individualQuestions, hasPrintedQuestions = true, isUserConfirmed = false } = params;

  if (!hasPrintedQuestions && isUserConfirmed) {
    return { verified: true, matchedCount: 0, probedCount: 0, reason: 'answers_only_user_confirmed' };
  }

  const targetCode = String(candidatePaper?.paperCode || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
  if (!targetCode) {
    return { verified: true, matchedCount: 0, probedCount: 0, reason: 'no_paper_code_to_verify' };
  }

  try {
    const { QuestionDetectionService } = await import('./questionDetectionService.js');
    const qds = QuestionDetectionService.getInstance();
    const allPapers = await qds.getExamPapersList();

    const normCode = (c: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
    const targetSeries = String(candidatePaper?.examSeries || '').trim().toLowerCase();
    const targetYear = targetSeries.match(/\b(20\d{2})\b/)?.[1];

    const candidateDbPaper = (allPapers || []).find((paper: any) => {
      const meta = paper?.metadata || {};
      const code = normCode(meta.exam_code || meta.code || '');
      if (code !== targetCode) return false;
      const pSeries = String(meta.exam_series || meta.series || '').trim();
      const pBoard = String(meta.exam_board || meta.board || candidatePaper?.board || '').trim();
      if (targetSeries && pSeries && hasSeriesConflict(targetSeries, pSeries, pBoard)) return false;
      if (targetYear && pSeries && !pSeries.includes(targetYear)) return false;
      return true;
    });

    // If `fullExamPapers` doesn't have a doc for this scheme-only paper, don't falsely reject it
    if (!candidateDbPaper) {
      return { verified: true, matchedCount: 0, probedCount: 0, reason: 'no_full_exam_paper_doc_to_verify' };
    }

    const normalize = (s: string): string =>
      String(s || '')
        .replace(/\\text\{([^}]*)\}/g, '$1')
        .replace(/\\[a-zA-Z]+/g, ' ')
        .replace(/[$^{}\\_]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // Collect full paper text once
    const paperParts: string[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      for (const key of ['question_text', 'text', 'question', 'questionText', 'sub_question', 'context']) {
        if (typeof node[key] === 'string' && node[key].trim()) {
          paperParts.push(node[key]);
        }
      }
      const subs = node.sub_questions || node.subQuestions;
      if (Array.isArray(subs)) subs.forEach(walk);
    };
    const qs = candidateDbPaper?.questions;
    if (Array.isArray(qs)) qs.forEach(walk);
    else if (qs && typeof qs === 'object') Object.values(qs).forEach(walk);

    const paperNorm = normalize(paperParts.join(' '));
    if (paperNorm.length < 30) {
      return { verified: true, matchedCount: 0, probedCount: 0, reason: 'empty_db_paper_text' };
    }
    const pWords = paperNorm.split(' ');
    const pWordSet = new Set(pWords);
    const pBigramSet = new Set<string>();
    for (let i = 0; i < pWords.length - 1; i++) {
      pBigramSet.add(`${pWords[i]} ${pWords[i + 1]}`);
    }

    // Pick up to 3 substantive extracted questions (start, middle, end) to catch both wrong papers and mixed-paper batches
    const substantive = (individualQuestions || [])
      .map((q) => {
        const combined = [q?.parentText || '', q?.text || ''].filter(Boolean).join(' ').trim();
        const norm = normalize(combined);
        const words = norm ? norm.split(' ') : [];
        return { norm, words };
      })
      .filter((item) => item.norm.length >= 20 && item.words.length >= 4);

    if (substantive.length === 0) {
      return { verified: true, matchedCount: 0, probedCount: 0, reason: 'no_substantive_question_text' };
    }

    const probeIndices = Array.from(
      new Set(
        substantive.length <= 3
          ? substantive.map((_, idx) => idx)
          : [0, Math.floor(substantive.length / 2), substantive.length - 1]
      )
    );
    const probes = probeIndices.map((idx) => substantive[idx]);

    let matchedCount = 0;
    for (const probe of probes) {
      if (paperNorm.includes(probe.norm)) {
        matchedCount++;
        continue;
      }
      // Sliding-window / asymmetric overlap tolerant of minor OCR typos
      let wordHits = 0;
      for (const w of probe.words) {
        if (pWordSet.has(w)) wordHits++;
      }
      const wordRatio = wordHits / probe.words.length;
      const totalBigrams = Math.max(1, probe.words.length - 1);
      let bigramHits = 0;
      for (let i = 0; i < probe.words.length - 1; i++) {
        if (pBigramSet.has(`${probe.words[i]} ${probe.words[i + 1]}`)) bigramHits++;
      }
      const bigramRatio = bigramHits / totalBigrams;
      if (wordRatio >= 0.72 && bigramRatio >= 0.45) {
        matchedCount++;
      }
    }

    if (matchedCount >= 1) {
      return {
        verified: true,
        matchedCount,
        probedCount: probes.length,
        reason: 'verified_against_db_paper',
      };
    }

    return {
      verified: false,
      matchedCount: 0,
      probedCount: probes.length,
      reason: 'zero_question_matches_in_candidate_paper',
    };
  } catch {
    return { verified: true, matchedCount: 0, probedCount: 0, reason: 'verification_error_fail_open' };
  }
}

const ONENOTE_PRINTOUT_SIGNATURE_REGEX = /\b(?:onenote|new\s+section\s+\d+\s+page\s+\d+|printout\s+\d{1,2}\s+[a-z]+\s+\d{4})\b/i;

export function hasOneNotePrintoutSignature(text?: string): boolean {
  if (!text) return false;
  return ONENOTE_PRINTOUT_SIGNATURE_REGEX.test(text);
}

export interface DocumentLayoutPolicyResult {
  /** True ONLY when multi-signal corroboration confirms an unsupported OneNote / asymmetric / drifting-gutter canvas layout. */
  shouldRejectUnsupportedLayout: boolean;
  /** True when explicit OneNote Printout indicators contributed to the rejection. */
  isOneNoteDetected: boolean;
  /** Human-readable technical reason for logging. */
  rejectionReason?: string;
  /** Resolved per-page split layout (1:1 aligned with input pages) after batch-consistency & zero-false-alarm guards. */
  effectivePageLayouts: PageLayoutType[];
  /** True when the batch is a majority 1x2 landscape spread batch. */
  isMajoritySpreadBatch: boolean;
}

/**
 * Single source of truth for document-level layout policy across Pre-Inspect and MarkingPipelineService:
 * 1. Rejects unsupported OneNote / asymmetric-whitespace / drifting-gutter canvas exports ONLY when corroborated
 *    (multi-page consensus >= 40% & >= 2 pages, OR explicit OneNote printout signature + stacked/asymmetric evidence,
 *    OR 1-2 page upload where ALL non-scheme pages are flagged AND pixel-level asymmetric whitespace confirms it).
 * 2. Prevents isolated false-positive 2x1 / 2x2 splits on normal 1x1 multi-page papers by requiring >= 2 pages
 *    (or >= 35% of non-scheme pages) before enabling 2x1/2x2 splitting on batches of >= 3 pages.
 * 3. Preserves existing 1x2 landscape spread batch sweep behavior 100%.
 */
export function resolveDocumentLayoutPolicy(params: {
  pages: Array<{ width?: number; height?: number }>;
  geometryResults: Array<GeometryAnalysisResult | undefined>;
  asymmetricCanvasFlags?: boolean[];
  hasExplicitOneNoteCoverOrFooter?: boolean;
}): DocumentLayoutPolicyResult {
  const { pages, geometryResults, asymmetricCanvasFlags = [], hasExplicitOneNoteCoverOrFooter = false } = params;
  const isPageLandscape = (p?: { width?: number; height?: number }) =>
    Boolean(p?.width && p?.height && p.width > p.height * 1.1);

  const nonSchemeIndices = pages
    .map((_, idx) => idx)
    .filter(idx => {
      const g = geometryResults[idx];
      if (!g) return false;
      if (g.is_acceptable_quality === false) return false;
      if (g.is_marking_scheme) return false;
      if (g.detected_subject === 'NON_ACADEMIC') return false;
      return true;
    });

  const getRawLayout = (idx: number): PageLayoutType => {
    const g = geometryResults[idx];
    if (!g) return '1x1';
    const isLand = isPageLandscape(pages[idx]);
    const sanitized = sanitizePageLayout({
      rawPageLayout: g.page_layout,
      rawIsTwoPageSpread: g.is_two_page_spread,
      isPhysicallyLandscape: isLand
    }).pageLayout;
    // Deterministic upgrade: a '2x1' vertical stack squeezed into only one half of the sheet
    // (opposite 45% is blank white canvas) is an asymmetric OneNote-style canvas, not a full-width 2x1.
    if (sanitized === '2x1' && asymmetricCanvasFlags[idx]) {
      return 'unsupported_canvas';
    }
    return sanitized;
  };

  // 1. Check for OneNote / Asymmetric Whitespace / Drifting-Gutter unsupported canvas
  const unsupportedCanvasIndices = nonSchemeIndices.filter(idx => getRawLayout(idx) === 'unsupported_canvas');
  const asymmetricPixelIndices = nonSchemeIndices.filter(idx => Boolean(asymmetricCanvasFlags[idx]));
  const anyOneNoteTextSignature =
    hasExplicitOneNoteCoverOrFooter ||
    geometryResults.some(g =>
      hasOneNotePrintoutSignature(`${g?.evidence_text_snippet || ''} ${g?.unsupported_layout_reason || ''} ${g?.rejection_reason || ''}`)
    );

  const nonSchemeCount = nonSchemeIndices.length;
  const unsupportedRatio = nonSchemeCount > 0 ? unsupportedCanvasIndices.length / nonSchemeCount : 0;
  const asymmetricPixelRatio = nonSchemeCount > 0 ? asymmetricPixelIndices.length / nonSchemeCount : 0;

  let shouldRejectUnsupportedLayout = false;
  let rejectionReason: string | undefined;

  if (nonSchemeCount >= 3) {
    if (unsupportedCanvasIndices.length >= 2 && unsupportedRatio >= 0.4) {
      shouldRejectUnsupportedLayout = true;
      rejectionReason = `Unsupported multi-page canvas layout detected on ${unsupportedCanvasIndices.length}/${nonSchemeCount} pages (asymmetric whitespace / drifting page breaks).`;
    } else if (anyOneNoteTextSignature && (unsupportedCanvasIndices.length >= 1 || asymmetricPixelRatio >= 0.4)) {
      shouldRejectUnsupportedLayout = true;
      rejectionReason = `OneNote Printout layout detected with asymmetric whitespace / stacked pages (${asymmetricPixelIndices.length}/${nonSchemeCount} asymmetric pages).`;
    }
  } else if (nonSchemeCount >= 1) {
    const allFlaggedUnsupported = unsupportedCanvasIndices.length === nonSchemeCount;
    const hasPixelOrOneNoteCorroboration =
      asymmetricPixelIndices.length === nonSchemeCount || anyOneNoteTextSignature;
    // Also catch sampled pre-inspect batches (e.g. 2 content pages + 1 OneNote Printout cover page)
    // where deterministic OneNote signature + pixel-level asymmetric whitespace both agree.
    const oneNotePlusAsymmetricPixels =
      anyOneNoteTextSignature && asymmetricPixelIndices.length >= 1 && asymmetricPixelRatio >= 0.5;
    if ((allFlaggedUnsupported && hasPixelOrOneNoteCorroboration) || oneNotePlusAsymmetricPixels) {
      shouldRejectUnsupportedLayout = true;
      rejectionReason = anyOneNoteTextSignature
        ? `OneNote Printout layout detected with shrunk/asymmetric pages (${asymmetricPixelIndices.length}/${nonSchemeCount} asymmetric).`
        : 'Unsupported asymmetric multi-page canvas layout detected.';
    }
  }

  // 2. Compute symmetric grid batch sweeps (1x2, 2x1, 2x2) with false-positive guards
  const spread1x2Count = nonSchemeIndices.filter(
    idx => getRawLayout(idx) === '1x2' && isPageLandscape(pages[idx])
  ).length;
  const isMajoritySpreadBatch =
    nonSchemeCount >= 3 && (spread1x2Count / nonSchemeCount) >= 0.5;

  const count2x1 = nonSchemeIndices.filter(idx => getRawLayout(idx) === '2x1').length;
  const count2x2 = nonSchemeIndices.filter(idx => getRawLayout(idx) === '2x2').length;

  const allow2x1Batch = nonSchemeCount < 3 || (count2x1 >= 2 && (count2x1 / nonSchemeCount) >= 0.35);
  const isMajority2x1Batch = nonSchemeCount >= 3 && (count2x1 / nonSchemeCount) >= 0.5;

  const allow2x2Batch = nonSchemeCount < 3 || (count2x2 >= 2 && (count2x2 / nonSchemeCount) >= 0.35);
  const isMajority2x2Batch = nonSchemeCount >= 3 && (count2x2 / nonSchemeCount) >= 0.5;

  const effectivePageLayouts: PageLayoutType[] = pages.map((p, idx) => {
    const g = geometryResults[idx];
    if (!g || g.is_marking_scheme || g.detected_subject === 'NON_ACADEMIC') {
      return '1x1';
    }
    const rawLayout = getRawLayout(idx);
    const isLand = isPageLandscape(p);

    if (rawLayout === 'unsupported_canvas') {
      return shouldRejectUnsupportedLayout ? 'unsupported_canvas' : '1x1';
    }
    if (rawLayout === '1x2' || (isMajoritySpreadBatch && isLand)) {
      return isLand ? '1x2' : '1x1';
    }
    if (rawLayout === '2x2') {
      return allow2x2Batch ? '2x2' : '1x1';
    }
    if (isMajority2x2Batch) {
      return '2x2';
    }
    if (rawLayout === '2x1') {
      return allow2x1Batch ? '2x1' : '1x1';
    }
    if (isMajority2x1Batch && !isLand) {
      return '2x1';
    }
    return '1x1';
  });

  return {
    shouldRejectUnsupportedLayout,
    isOneNoteDetected: anyOneNoteTextSignature,
    rejectionReason,
    effectivePageLayouts,
    isMajoritySpreadBatch
  };
}

export function formatUnsupportedLayoutMessage(isOneNoteDetected: boolean): string {
  const sourceHint = isOneNoteDetected
    ? 'a **OneNote Printout** export where multiple exam pages are shrunk into one column with large empty margins and split page breaks'
    : 'a **shrunk / asymmetric multi-page canvas** (such as a OneNote Printout) where exam pages are pushed to one side or sliced across page breaks';

  return (
    `### Unsupported Page Layout Detected\n\n` +
    `This upload looks like ${sourceHint}. Because the exam pages are scaled down and cut mid-question across sheets, the text and handwriting become too small to mark accurately.\n\n` +
    `### How to Fix & Re-Upload\n` +
    `- **From OneNote:** Upload your original annotated PDF directly, or set OneNote's **Paper Size** to **A4 (1 page per sheet)** instead of Auto / Infinite Canvas before exporting to PDF.\n` +
    `- **From Print to PDF:** Choose **1 page per sheet (100% scale)** (standard 2-up \`1×2\`, \`2×1\`, or 4-up \`2×2\` full-sheet grids are also supported).\n` +
    `- **From Phone / Tablet Photos:** Upload **1 full exam page per photo** (or a clean side-by-side 2-page spread).\n\n` +
    `No credits were charged for this check. Click **Upload Corrected File** below to try again.`
  );
}

export function formatPreInspectUnsupportedLayoutBanner(isOneNoteDetected: boolean): {
  bannerTitle: string;
  bannerMessage: string;
} {
  if (isOneNoteDetected) {
    return {
      bannerTitle: 'OneNote Printout layout not supported — export 1 page per sheet (A4)',
      bannerMessage: 'Multiple exam pages are shrunk into one column with large empty margins and split page breaks. Upload the original PDF or set OneNote Paper Size to A4 (1 page per sheet) before exporting.'
    };
  }
  return {
    bannerTitle: 'Unsupported shrunk / asymmetric page layout — export 1 page per sheet',
    bannerMessage: 'Exam pages are scaled down into one side of the sheet or sliced across page breaks, making handwriting too small to mark accurately. Re-export at 100% scale (1 page per sheet) and upload again.'
  };
}
