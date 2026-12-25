/**
 * Deterministic, zero-false-positive Unicode script routing for OCR.
 *
 * Mathpix does not support certain South/Southeast Asian and regional scripts
 * (such as Sinhala, Tamil, Telugu, Malayalam, etc.) and produces garbled output
 * when given those pages. This utility detects such scripts from the already-
 * extracted Classification text so ONLY those pages can be routed to Google
 * Cloud Vision (`VISION_VERBATIM`) without affecting English, European, or
 * STEM/Maths papers.
 */

/**
 * Unicode blocks for scripts that Mathpix does not reliably support AND that
 * never appear in standard English, European, or STEM/Maths notation.
 *
 * Deliberately EXCLUDES:
 *  - Latin / Latin Extended
 *  - Greek (\u0370-\u03FF, used heavily in Maths/Physics/Chemistry)
 *  - Mathematical operators and technical symbols (\u2100-\u2BFF)
 */
const MATHPIX_UNSUPPORTED_SCRIPT_REGEX =
  /[\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0D80-\u0DFF\u0E00-\u0E7F\u0E80-\u0EFF\u0F00-\u0FFF\u1000-\u109F\u1200-\u137F\u1780-\u17FF]/g;

const UNICODE_LETTER_REGEX = /\p{L}/gu;

export const MIN_UNSUPPORTED_SCRIPT_CHARS = 15;
export const MIN_UNSUPPORTED_SCRIPT_RATIO = 0.15;

/**
 * Returns true ONLY when the text clearly contains a Mathpix-unsupported script
 * (both >= 15 characters from those scripts AND >= 15% of all Unicode letters).
 *
 * Guarantees 0% false positives on English, Maths, Science, Greek-symbol, and
 * European-language papers, and prevents triggering on stray single-word quotes.
 */
export function hasMathpixUnsupportedScript(text: string | null | undefined): boolean {
  if (!text || typeof text !== 'string') return false;

  const unsupportedMatches = text.match(MATHPIX_UNSUPPORTED_SCRIPT_REGEX);
  if (!unsupportedMatches || unsupportedMatches.length < MIN_UNSUPPORTED_SCRIPT_CHARS) {
    return false;
  }

  const allLetterMatches = text.match(UNICODE_LETTER_REGEX);
  const totalLetters = allLetterMatches ? allLetterMatches.length : 0;
  if (totalLetters === 0) return false;

  return unsupportedMatches.length / totalLetters >= MIN_UNSUPPORTED_SCRIPT_RATIO;
}

/**
 * Collects all classification-extracted text for a specific pageIndex so script
 * routing can be decided per page without any extra LLM calls.
 */
export function extractPageClassificationText(
  allClassificationResults: Array<{ pageIndex: number; result?: any }> | undefined,
  pageIndex: number
): string {
  if (!Array.isArray(allClassificationResults)) return '';

  const entry = allClassificationResults.find(item => Number(item.pageIndex) === Number(pageIndex));
  const result = entry?.result;
  if (!result) return '';

  const chunks: string[] = [];
  if (typeof result.text === 'string') chunks.push(result.text);
  if (typeof result.extractedQuestionText === 'string') chunks.push(result.extractedQuestionText);

  if (Array.isArray(result.questions)) {
    for (const q of result.questions) {
      if (typeof q?.text === 'string') chunks.push(q.text);
      if (typeof q?.questionText === 'string') chunks.push(q.questionText);
      if (Array.isArray(q?.studentWorkLines)) {
        for (const line of q.studentWorkLines) {
          if (typeof line?.text === 'string') chunks.push(line.text);
          else if (typeof line?.t === 'string') chunks.push(line.t);
        }
      }
      if (Array.isArray(q?.subQuestions)) {
        for (const sq of q.subQuestions) {
          if (typeof sq?.text === 'string') chunks.push(sq.text);
          if (Array.isArray(sq?.studentWorkLines)) {
            for (const line of sq.studentWorkLines) {
              if (typeof line?.text === 'string') chunks.push(line.text);
              else if (typeof line?.t === 'string') chunks.push(line.t);
            }
          }
        }
      }
    }
  }

  return chunks.join(' ');
}

const SYMBOLIC_LATEX_FOR_MATHPIX_REGEX =
  /\\(?:frac|dfrac|tfrac|int|oint|sqrt|sum|prod|lim|begin\{(?:pmatrix|bmatrix|vmatrix|matrix|cases|aligned)\}|overrightarrow|binom)\b/;

/**
 * Returns true when classification text contains symbolic LaTeX notation (fractions, integrals,
 * radicals, summations, matrices, aligned equations) that benefits from upgrading a
 * `VISION_VERBATIM` page to `MATHPIX_LATEX`.
 */
export function hasSymbolicLatexRequiringMathpix(text: string | null | undefined): boolean {
  if (!text || typeof text !== 'string') return false;
  return SYMBOLIC_LATEX_FOR_MATHPIX_REGEX.test(text);
}

/**
 * Resolves the effective OCR strategy for a single page without mutating subjectProfile:
 * - Always switches away from Mathpix when the page contains a Mathpix-unsupported Unicode script.
 * - Upgrades a `VISION_VERBATIM` page to `MATHPIX_LATEX` ONLY when Pre-Flight flagged
 *   `pageNeedsLatexOcr === true` AND classification text confirms symbolic LaTeX equations.
 */
export function resolvePageOcrStrategy(
  defaultStrategy: 'MATHPIX_LATEX' | 'VISION_VERBATIM',
  pageClassificationText: string | null | undefined,
  pageNeedsLatexOcr?: boolean
): {
  strategy: 'MATHPIX_LATEX' | 'VISION_VERBATIM';
  routedForUnsupportedScript: boolean;
  upgradedToMathpixForEquations?: boolean;
} {
  if (hasMathpixUnsupportedScript(pageClassificationText)) {
    return { strategy: 'VISION_VERBATIM', routedForUnsupportedScript: true };
  }
  if (defaultStrategy === 'VISION_VERBATIM') {
    if (pageNeedsLatexOcr === true && hasSymbolicLatexRequiringMathpix(pageClassificationText)) {
      return {
        strategy: 'MATHPIX_LATEX',
        routedForUnsupportedScript: false,
        upgradedToMathpixForEquations: true
      };
    }
    return { strategy: 'VISION_VERBATIM', routedForUnsupportedScript: false };
  }
  return { strategy: defaultStrategy, routedForUnsupportedScript: false };
}
