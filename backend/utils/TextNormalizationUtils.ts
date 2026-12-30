/**
 * Text Normalization Utilities
 * 
 * Provides standardized text normalization for similarity comparison.
 * Used across classification, OCR, and database text to ensure consistent matching.
 * 
 * IMPORTANT: This normalization is ONLY for comparison - original text with spaces
 * is still passed to AI for marking instructions.
 */

/**
 * Normalize text for similarity comparison
 * 
 * This function standardizes text by:
 * 1. Removing LaTeX formatting and delimiters
 * 2. Removing diagram descriptions
 * 3. Converting fractions and math operators
 * 4. Removing all spaces (handles OCR spacing artifacts)
 * 5. Preserving colons (:) and slashes (/) for ratios and fractions
 * 
 * @param text - Text to normalize (classification, OCR, or database text)
 * @returns Normalized text with no spaces, ready for similarity comparison
 * 
 * @example
 * normalizeTextForComparison("$$y = x^2 - 4$$") // Returns: "yx24"
 * normalizeTextForComparison("$y=x^{2}-4$") // Returns: "yx24"
 * normalizeTextForComparison("y = x^2 - 4") // Returns: "yx24"
 */
export function normalizeTextForComparison(
  text: string | null | undefined,
  options: { includeNumbers?: boolean } = { includeNumbers: false }
): string {
  if (!text || typeof text !== 'string') {
    return '';
  }

  // CRITICAL: Normalize OCR-extracted fractions that use newlines
  // OCR often extracts LaTeX \frac{1}{5} as literal "1\n5" with newlines
  // Convert "\n1\n5" or "1\n5" pattern to "1/5" format
  // Pattern: Optional delimiter, digit(s), \n, digit(s) -> fraction
  let normalized = text.replace(/(^|\s|\n)(\d+)\n(\d+)(\s|\n|$|!|\?|\.|,)/g, '$1$2/$3$4'); // "1\n5" → "1/5"

  // Also handle specific case where it's JUST newlines around numbers without spaces
  normalized = normalized.replace(/\\n(\d+)\\n(\d+)/g, '$1/$2'); // literal \n strings if escaped
  normalized = normalized.replace(/\n(\d+)\n(\d+)/g, ' $1/$2 '); // standard newlines

  // Remove diagram descriptions from database text (e.g., "[A coordinate grid shows...]")
  // Classification doesn't extract question diagrams, so we shouldn't compare against diagram descriptions
  normalized = normalized
    .replace(/\[.*?\]/g, '') // Remove [diagram description] blocks
    // Remove LaTeX formatting: \( \), \[ \], \frac{}{}, \times, etc.
    .replace(/\\\(|\\\)/g, '') // Remove \( and \)
    .replace(/\\\[|\\\]/g, '') // Remove \[ and \]
    // IMPORTANT: Handle mixed numbers BEFORE converting \frac{}{} to a/b
    // Pattern: digit + \frac{}{} → "digit fraction" (e.g., "3\frac{4}{5}" → "3 4/5")
    .replace(/(\d+)\\frac\{([^}]+)\}\{([^}]+)\}/g, '$1 $2/$3') // Mixed numbers: 3\frac{4}{5} → 3 4/5
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, '$1/$2') // Standalone fractions: \frac{a}{b} → a/b
    .replace(/\\times/g, 'x') // Convert \times to x
    .replace(/\\cdot/g, '*') // Convert \cdot to *
    .replace(/\\mathrm\{([^}]+)\}/g, '$1') // Remove \mathrm{}
    .replace(/\\mathbf\{([^}]+)\}/g, '$1') // Remove \mathbf{} (e.g., \mathbf{A} → A)
    .replace(/\\mathit\{([^}]+)\}/g, '$1') // Remove \mathit{}
    .replace(/\\text\{([^}]+)\}/g, '$1') // Remove \text{}
    .replace(/\\dot\{([^}]+)\}/g, '$1') // Remove \dot{} for recurring decimals
    .replace(/\\\\n/g, ' ') // Handle literal \\n strings from OCR/JSON
    .replace(/\\/g, '') // Remove backslashes but KEEP the command names (e.g. "frac", "sqrt")
    .replace(/\{|\}/g, '') // Remove braces
    .replace(/\$+/g, '') // Remove $ signs

  // --- QUESTION NUMBER STRIPPING ---
  // Only strip numbers if includeNumbers is FALSE (default)
  if (!options.includeNumbers) {
    // Remove question number prefixes (e.g., "1 ", "2 (a)", "Q1 ", "Question 1")
    // BUT: Only if followed by common question words or if it's clearly a question number pattern
    // Don't remove numbers that are part of math expressions (e.g., "35 / 24")
    normalized = normalized
      .replace(/^q\d+[a-z]?\s+/i, '') // Remove "Q1 ", "Q2a ", etc.
      .replace(/^question\s+\d+[a-z]?\s+/i, '') // Remove "Question 1 ", etc.
      .replace(/^\d+[a-z]?\s*\([a-z]\)\s*/i, '') // Remove "2 (a) ", etc.
      // Only remove question number patterns if followed by question words (work, find, calculate, etc.)
      .replace(/^(\d+[a-z]?)\s+(?![+\-×÷*/=])/i, (match, num, offset, string) => {
        const after = string.substring(offset + match.length);
        if (/^[+\-×÷*/=\d]/.test(after)) return match;
        if (/^(work|find|calculate|simplify|solve|show|prove|write|draw|explain|state|give|describe|complete|fill|here|the|this|a\s|an\s|is|are|was|were)/i.test(after)) {
          return '';
        }
        return match;
      });
  }

  normalized = normalized
    .toLowerCase()
    // Preserve colons (:) for ratio notation (e.g., "3:4", "S:M:L")
    // Remove other punctuation but keep / for fractions and : for ratios
    .replace(/[^\w\s/:]/g, '') // Remove punctuation (keep / for fractions, : for ratios, word chars)
    // Remove ALL spaces for similarity checking (simplifies matching, handles all OCR spacing artifacts)
    // Note: This is only for comparison - original text with spaces is still passed to AI
    .replace(/\s+/g, '') // Remove all spaces
    .trim();

  // Normalize sign variations: \frac{5}{x} and -\frac{5}{x} should match
  // Only normalize fractions (not other expressions) to avoid false matches
  // This handles cases where classification returns different sign than database
  // Remove negative before 'frac' anywhere in the string (not just at start)
  // After normalization, "y-frac5/x" becomes "yfrac5/x" to match "yfrac5/x"
  if (normalized.includes('frac')) {
    normalized = normalized.replace(/-frac/g, 'frac'); // Remove negative before 'frac' anywhere
  }

  return normalized;
}

/**
 * Systematic sanitization of OCR text to remove Mathpix alignment artifacts.
 * Replaces '&' only when followed by math operators (e.g., & =, & <).
 * Does NOT remove standalone '&' to preserve logic/text usage.
 * 
 * Used centrally by OCRService and MarkingInstructionService.
 * 
 * @param text - Raw OCR text
 * @returns Cleaned text
 */
export function sanitizeOcrArtifacts(text: string | null | undefined): string {
  if (!text) return '';

  let cleaned = text;

  // 1. Detect '&' followed by optional whitespace and an alignment-relevant operator
  // Regex: Operators: =, <, >, \le, \ge, \approx
  cleaned = cleaned.replace(/&(\s*(?:=|\\le|\\ge|<|>|\\approx))/g, '$1');

  // 2. Remove extra spaces between backslash and command (e.g., "\ frac" -> "\frac")
  // Common OCR artifact from Mathpix/other services
  cleaned = cleaned.replace(/\\\s+(frac|sqrt|left|right|alpha|beta|gamma|Delta|theta|lambda|sigma|pi|mu|infty|times|div|pm|mp|leq|geq|neq|approx|cdot)/g, '\\$1');

  // 3. Remove common LaTeX/OCR artifacts like double backslashes which are sometimes literal but shouldn't be
  // but be careful not to break standard escaped characters.

  // 4. Handle common fractional layout artifacts in plain text OCR (e.g. "600 / 0.6")
  // if it's not already in a LaTeX command.

  return cleaned;
}

/**
 * Safely combine a base question number with a sub-question part.
 *
 * Examples:
 *   ("5", "a")    -> "5a"     (GCSE letter style)
 *   ("5", "1")    -> "5.1"    (AQA decimal style)
 *   ("5", ".1")   -> "5.1"
 *   ("5", "5.1")  -> "5.1"    (part already fully qualified)
 *   ("1", "1")    -> "1.1"    (⚠️ must NOT collapse to "1" — previously dropped 1.1/2.2/3.3...)
 *   ("1", ".1")   -> "1.1"
 *   ("5", "5a")   -> "5a"     (part already fully qualified, letter style)
 */
export function combineQuestionAndPart(base: string, part: string): string {
  if (!part) return String(base || '').trim().replace(/^0+(?=\d)/, '');
  if (!base) return String(part || '').trim().replace(/^0+(?=\d)/, '');

  const b = String(base).trim().replace(/^0+(?=\d)/, '');
  const rawP = String(part).trim().replace(/^0+(?=\d)/, '');

  // Part already fully qualified with a decimal separator (e.g. base "1", part "1.1")
  if (rawP.startsWith(b + '.')) return rawP;

  // If rawP already has a full question number format like "1.1" or "2.3"
  if (/^\d+\./.test(rawP)) {
    return rawP;
  }

  const p = rawP.startsWith('.') ? rawP.substring(1) : rawP;
  if (!p) return b;

  // Part already fully qualified in letter/roman style (e.g. base "5", part "5a" / "5(a)")
  if (p.startsWith(b) && /^[a-z(]/i.test(p.slice(b.length))) return p;

  // Deduplicate single-letter parent + same-letter Roman child (e.g. "4a" + "ai" -> "4ai", "4b" + "bii" -> "4bii")
  const trailingLetterMatch = b.match(/^(\d+)([a-h])$/i);
  if (trailingLetterMatch) {
    const letter = trailingLetterMatch[2].toLowerCase();
    if (new RegExp(`^${letter}(?:i{1,3}|iv|vi{0,3}|ix|x)$`, 'i').test(p)) {
      return `${trailingLetterMatch[1]}${p}`;
    }
  }

  // Numeric sub-part (e.g. base "5", part "1" or ".1") -> "5.1".
  // NOTE: This intentionally also applies when p === b ("1" + "1" -> "1.1").
  if (/^\d/.test(p)) return `${b}.${p}`;

  // Standard GCSE letter/roman format (e.g. base "5", part "a") -> "5a"
  return `${b}${p}`;
}

export { mergeSubPartLabels } from '../domain/curriculum/CanonicalQuestionId.js';

/**
 * Extract base question number from a question number string
 * 
 * Extracts the leading numeric part, handling:
 * - Simple numbers: "12" -> "12"
 * - Sub-questions with letters: "2a" -> "2", "12ii" -> "12", "12iii" -> "12"
 * - Prefixed numbers: "Q12ii" -> "12"
 * 
 * @param questionNumber - Question number string (e.g., "12ii", "2a", "Q12", "21")
 * @returns Base numeric part (e.g., "12", "2", "21"), or empty string if no digits found
 * 
 * @example
 * getBaseQuestionNumber("12ii") // Returns: "12"
 * getBaseQuestionNumber("2a") // Returns: "2"
 * getBaseQuestionNumber("Q12ii") // Returns: "12"
 * getBaseQuestionNumber("21") // Returns: "21"
 * getBaseQuestionNumber(null) // Returns: ""
 */
export function getBaseQuestionNumber(questionNumber: string | null | undefined): string {
  if (!questionNumber) return '';
  const qNumStr = String(questionNumber).trim().replace(/^[ps]\d+[·.\-]\s*/i, '');
  // Extract leading digits, optionally skipping a 'Q' or 'q' prefix, and strip leading zeros (e.g. "01" -> "1")
  // Examples: "12ii" -> "12", "2a" -> "2", "Q12ii" -> "12", "P1·12a" -> "12", "S2-4a" -> "4", "02" -> "2"
  const match = qNumStr.match(/^(?:q|question)?\s*(\d+)/i);
  return match ? match[1].replace(/^0+(?=\d)/, '') : '';
}

/**
 * Extract the scope prefix from a scoped question key (e.g. "S2-4a" -> "S2-", "P4-2b" -> "P4-", "4a" -> "").
 */
export function extractQuestionScopePrefix(questionNumber: string | null | undefined): string {
  if (!questionNumber) return '';
  const match = String(questionNumber).trim().match(/^([ps]\d+[·\-]\s*)/i);
  return match ? match[1].replace(/\s+/g, '').toUpperCase() : '';
}

/**
 * Strip any scope prefix from a question number (e.g. "S2-4a" -> "4a", "P4-2(b)" -> "2(b)").
 */
export function stripQuestionScopePrefix(questionNumber: string | null | undefined): string {
  if (!questionNumber) return '';
  return String(questionNumber).trim().replace(/^[ps]\d+[·\-]\s*/i, '');
}

/**
 * Extract the scoped base question number, preserving any section/pack scope prefix ("S2-", "P4-", "P1·").
 * Examples:
 * - "4a" -> "4"
 * - "04(a)(i)" -> "4"
 * - "S2-4a" -> "S2-4"
 * - "P4-2b" -> "P4-2"
 * - "P1·12a" -> "P1·12"
 */
export function getScopedBaseQuestionNumber(questionNumber: string | null | undefined): string {
  if (!questionNumber) return '';
  const trimmed = String(questionNumber).trim();
  const prefix = extractQuestionScopePrefix(trimmed);
  const base = getBaseQuestionNumber(trimmed);
  if (!base) return prefix ? `${prefix}${stripQuestionScopePrefix(trimmed)}` : '';
  return `${prefix}${base}`;
}

/**
 * Normalize LaTeX delimiters to consistent $ format
 * 
 * Converts all LaTeX delimiter formats to $ delimiters for consistency:
 * - \( ... \) → $ ... $
 * - \[ ... \] → $ ... $
 * - Removes spaces around $ delimiters
 * 
 * This ensures marking scheme and OCR text use the same delimiter format
 * so AI can properly match them.
 * 
 * @param text - Text with LaTeX delimiters
 * @returns Text with normalized $ delimiters
 * 
 * @example
 * normalizeLatexDelimiters("\\( 3 \\sqrt{5} \\)") // Returns: "$3\\sqrt{5}$"
 * normalizeLatexDelimiters("\\[ x^2 \\]") // Returns: "$x^2$"
 */
export function normalizeLatexDelimiters(text: string): string {
  if (!text || typeof text !== 'string') {
    return text;
  }

  // Replace \( ... \) with $ ... $ (non-greedy match to handle nested cases)
  text = text.replace(/\\\(([^\\]*?)\\\)/g, '$$1$');
  // Replace \[ ... \] with $ ... $ (display math to inline)
  text = text.replace(/\\\[([^\\]*?)\\\]/g, '$$1$');
  // Remove any remaining standalone \( or \) that weren't matched (cleanup)
  text = text.replace(/\\\(/g, '');
  text = text.replace(/\\\)/g, '');
  text = text.replace(/\\\[/g, '');
  text = text.replace(/\\\]/g, '');
  // Normalize spaces around $ delimiters (remove spaces immediately after $ and before $)
  // This helps match: "$ 3 \sqrt{5} $" with "3$sqrt{5}$" in marking scheme
  text = text.replace(/\$\s+/g, '$');
  text = text.replace(/\s+\$/g, '$');

  return text;
}

/**
 * Normalize sub-question part for consistent comparison
 * Handles various formats: "(i)", "i", "(I)", "I", "ii", "(ii)", etc.
 * 
 * @param part - Sub-question part from classification or question number (e.g., "(i)", "i", "ii", "(ii)")
 * @returns Normalized sub-question part in lowercase (e.g., "i", "ii", "iii", "a", "b")
 * 
 * @example
 * normalizeSubQuestionPart("(i)") // Returns: "i"
 * normalizeSubQuestionPart("i") // Returns: "i"
 * normalizeSubQuestionPart("(I)") // Returns: "i"
 * normalizeSubQuestionPart("(ii)") // Returns: "ii"
 * normalizeSubQuestionPart("ii") // Returns: "ii"
 */
export function normalizeSubQuestionPart(part: string | null | undefined): string {
  if (!part || typeof part !== 'string') {
    return '';
  }

  // Remove parentheses, spaces, and convert to lowercase
  // Handles: "(i)", "i", "(I)", "I", " (i) ", etc.
  return part
    .trim()
    .replace(/[()]/g, '') // Remove parentheses
    .replace(/\s+/g, '') // Remove spaces
    .toLowerCase(); // Convert to lowercase
}

/**
 * Format full question text with proper numbering and labels
 * 
 * Formats question text in the standard format:
 * - Main question: "{baseQuestionNumber}. {mainQuestionText}"
 * - Sub-questions: "{part}) {subQuestionText}"
 * 
 * Used consistently for:
 * - AI Marking Instruction prompts
 * - detectedQuestion storage
 * - Model Answer prompts
 * 
 * @param baseQuestionNumber - Base question number (e.g., "5")
 * @param mainQuestionText - Main question text (e.g., "Sophie drives...")
 * @param subQuestionNumbers - Array of full sub-question numbers (e.g., ["5a", "5b"])
 * @param subQuestionTexts - Array of sub-question texts (e.g., ["Work out...", "Is your answer..."])
 * @returns Formatted full question text with proper numbering and labels
 * 
 * @example
 * formatFullQuestionText(
 *   "5",
 *   "Sophie drives a distance of 513 kilometres...",
 *   ["5a", "5b"],
 *   ["Work out an estimate...", "Is your answer..."]
 * )
 * // Returns:
 * // "5. Sophie drives a distance of 513 kilometres...
 * //
 * // a) Work out an estimate...
 * //
 * // b) Is your answer..."
 */
export function formatFullQuestionText(
  baseQuestionNumber: string,
  mainQuestionText: string,
  subQuestionNumbers: string[],
  subQuestionTexts: string[]
): string {
  const parts: string[] = [];

  // Format main question with number prefix
  if (mainQuestionText) {
    parts.push(`${baseQuestionNumber}. ${mainQuestionText}`);
  }

  // Format sub-questions with labels
  if (subQuestionNumbers.length > 0 && subQuestionTexts.length > 0) {
    const formattedSubQuestions = subQuestionTexts.map((subQText, index) => {
      if (index < subQuestionNumbers.length) {
        const fullSubQNum = subQuestionNumbers[index]; // e.g., "5a"
        const subQPart = fullSubQNum.replace(/^\d+/, ''); // Extract "a" from "5a"
        return `${subQPart}) ${subQText}`;
      }
      return subQText; // Fallback if no matching number
    });
    parts.push(...formattedSubQuestions);
  }

  return parts.join('\n\n');
}

/**
 * Extract question numbers from filename (e.g., "q19.png" -> ["19"], "q13-14.png" -> ["13", "14"])
 * @param fileName - The filename to extract question numbers from
 * @returns Array of question numbers found in filename, or null if none found
 */
export function extractQuestionNumberFromFilename(fileName?: string): string[] | null {
  if (!fileName) return null;

  // Extract question numbers from filename patterns like "q13-14", "q21", etc.
  const matches = fileName.toLowerCase().match(/q(\d+[a-z]?)/g);
  return matches ? matches.map(m => m.replace('q', '')) : null;
}


/**
 * Compare two sub-question parts for sorting
 * Handles numeric (1, 2), alphabetic (a, b), Roman (i, ii), and combined (2a, 2b) parts.
 * 
 * @param partA - First sub-question part
 * @param partB - Second sub-question part
 * @returns -Negative if A < B, Positive if A > B, 0 if equal
 */
export function compareSubQuestionParts(partA: string | null | undefined, partB: string | null | undefined): number {
  // Helper to normalize part for comparison
  const normalize = (p: string) => (p || '').toLowerCase().replace(/[()]/g, '').trim();
  const pA = normalize(partA || '');
  const pB = normalize(partB || '');

  // If both are numbers, compare numerically
  const numA = parseInt(pA);
  const numB = parseInt(pB);
  if (!isNaN(numA) && !isNaN(numB)) return numA - numB;

  // Roman numeral map for common sub-parts
  const roman = { 'i': 1, 'ii': 2, 'iii': 3, 'iv': 4, 'v': 5, 'vi': 6, 'vii': 7, 'viii': 8, 'ix': 9, 'x': 10 };
  const rA = roman[pA as keyof typeof roman];
  const rB = roman[pB as keyof typeof roman];

  // Sort Roman numerals specially
  if (rA && rB) return rA - rB;

  // Handle nested cases like "ai", "aii", "b"
  // Split into alpha and roman parts if possible
  const splitNested = (s: string) => {
    const match = s.match(/^([a-z]+)(i+|v+|x+)$/);
    return match ? { alpha: match[1], roman: match[2] } : { alpha: s, roman: '' };
  };

  const splitA = splitNested(pA);
  const splitB = splitNested(pB);

  // Compare alpha part first
  if (splitA.alpha !== splitB.alpha) return splitA.alpha.localeCompare(splitB.alpha);

  // Compare roman part if alphas are equal
  if (splitA.roman && splitB.roman) {
    const valA = roman[splitA.roman as keyof typeof roman] || 0;
    const valB = roman[splitB.roman as keyof typeof roman] || 0;
    return valA - valB;
  }

  // Fallback to standard string compare
  return pA.localeCompare(pB);
}

/**
 * Clean and truncate question text for use as a session title.
 * Removes AI markers, generic prefixes, and normalizes spacing.
 * 
 * @param text - Extracted question text
 * @param mode - 'Question' or 'Marking'
 * @param maxLength - Maximum length (default 30)
 * @returns Cleaned and truncated title
 */
/**
 * Sanitizes raw exam paper codes / mark-scheme filename artifacts for display in titles.
 * Examples:
 * - "9MA0_02_2606_MS |" -> "9MA0/02"
 * - "1MA1/1H"           -> "1MA1/1H"
 * - "WMA14_01_2406_QP"  -> "WMA14/01"
 */
export function sanitizePaperCodeForTitle(code: string | undefined | null): string {
  if (!code || typeof code !== 'string') return '';
  let cleaned = code
    .replace(/\|.*$/, '')
    .replace(/\.(pdf|png|jpe?g|webp)$/i, '')
    .trim();

  // Strip trailing document type suffixes (_MS, _QP, _ER, _INS, _RMS, _QUE) and 4-digit series codes (_2606, _2305)
  cleaned = cleaned
    .replace(/(?:[_\-\s]+(?:MS|QP|ER|INS|RMS|QUE))+$/i, '')
    .replace(/[_\-\s]+\d{4}$/, '')
    .replace(/(?:[_\-\s]+(?:MS|QP|ER|INS|RMS|QUE))+$/i, '')
    .trim();

  // Convert underscore-separated paper code parts (e.g. 9MA0_02 or 0610_41) to slash format (9MA0/02, 0610/41)
  if (/^[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(cleaned)) {
    cleaned = cleaned.replace('_', '/');
  } else {
    cleaned = cleaned.replace(/_+/g, ' ');
  }

  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Truncates text cleanly on a word boundary so titles never cut mid-word.
 */
export function truncateAtWordBoundary(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;

  const slice = trimmed.substring(0, maxLength);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLength * 0.5) ? slice.substring(0, lastSpace) : slice;
  return cut.replace(/[\s.,;:\-–—•]+$/, '').trimEnd() + '…';
}

/**
 * Formats a concise, meaningful title for rejected or pre-flight-blocked uploads
 * instead of falling back to a bare date.
 */
export function formatRejectionTitle(
  reason?: string | null,
  subjectName?: string | null,
  isUnsupportedWithoutScheme?: boolean
): string {
  const cleanSubject = (subjectName || '').trim();
  if (isUnsupportedWithoutScheme) {
    if (cleanSubject && !/^(this subject|unknown|general|n\/a)$/i.test(cleanSubject)) {
      return `${cleanSubject} · Mark Scheme Needed`;
    }
    return 'Mark Scheme Needed';
  }

  const lower = (reason || '').toLowerCase();
  if (lower.includes('unsupported page layout')) return 'Unsupported Page Layout';
  if (lower.includes('too dense')) return 'Page Too Dense';
  if (lower.includes('blurry') || lower.includes('unreadable')) return 'Unreadable Upload';
  if (lower.includes('not educational') || lower.includes('non-educational')) return 'Non-Exam Upload';
  return 'Upload Issue';
}

/**
 * Converts question text into readable plain text for session titles:
 * - Preserves short inline math symbols (e.g. "$A$ and $B$" -> "A and B", "\mathrm{f}(x)" -> "f(x)")
 * - Strips display equations, LaTeX environments, and pure-math-only stems
 */
export function stripLatexAndMathForTitle(text: string | undefined): string {
  if (!text || !text.trim()) return '';

  let cleaned = text.trim();

  // Remove AI-generated markers, markdown, and generic prefixes
  cleaned = cleaned.replace(/:::[^\s\n]+/g, '');
  cleaned = cleaned.replace(/\*\*/g, '').replace(/###/g, '').trim();

  const genericPrefixes = [
    'Unknown General Generic Question (N/A)',
    'Unknown General Generic Question',
    'General Generic Question'
  ];
  for (const prefix of genericPrefixes) {
    if (cleaned.startsWith(prefix)) {
      cleaned = cleaned.replace(prefix, '').trim();
    }
  }

  // Remove LaTeX environments (\begin{...}...\end{...}) and display math blocks ($$...$$, \[...\])
  cleaned = cleaned
    .replace(/\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\}/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\\[[\s\S]*?\\\]/g, ' ');

  // Convert short, readable inline math ($...$, \(...\)) to plain text (e.g. "$A$" -> "A", "$f(x)$" -> "f(x)");
  // strip long or equation-heavy inline math blocks.
  const simplifyInlineMath = (_match: string, inner: string): string => {
    const plain = latexToPlainText(inner).replace(/\s+/g, ' ').trim();
    if (!plain || plain.length > 12 || /[=<>≤≥≠≈]/.test(plain)) {
      return ' ';
    }
    return ` ${plain} `;
  };
  cleaned = cleaned
    .replace(/\\\(([^]*?)\\\)/g, simplifyInlineMath)
    .replace(/\$([^$\n]+)\$/g, simplifyInlineMath);

  // Convert remaining simple inline LaTeX (e.g. \mathrm{f}(x)) to plain text, while stripping complex equations
  cleaned = cleaned
    .replace(/\\(?:mathrm|text|textbf|textit|mathbf)\{([^{}]*)\}/g, '$1')
    .replace(/\\frac\s*\{[^{}]*\}\s*\{[^{}]*\}/g, ' ');

  // Remove remaining LaTeX commands with arguments and bare commands
  for (let i = 0; i < 2; i++) {
    cleaned = cleaned.replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{[^{}]*\})+/g, ' ');
  }
  cleaned = cleaned
    .replace(/\\[a-zA-Z]+\*?/g, ' ')
    .replace(/[_^]\{[^}]*\}/g, ' ')
    .replace(/[{}]/g, ' ');

  // Remove full equations (e.g. f(x) = ..., y = ..., x > -1)
  cleaned = cleaned
    .replace(/\b[a-zA-Z]\s*\([^)]*\)\s*=\s*[^.,;\n]*/g, ' ')
    .replace(/\b[a-zA-Z0-9]+\s*[=<>≤≥≠≈]\s*[^.,;\n]*/g, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ');

  // Collapse whitespace and trim leading/trailing punctuation
  cleaned = cleaned
    .replace(/\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,;:\-–—•|]+|[\s.,;:\-–—•|]+$/g, '')
    .trim();

  // Require meaningful natural-language prose (at least 6 letters and 2+ English words of >=2 letters)
  const mathTokens = new Set(['sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'log', 'ln', 'exp', 'lim', 'dx', 'dy', 'dt', 'fx']);
  const proseWords = (cleaned.match(/[a-zA-Z]{2,}/g) || []).filter(w => !mathTokens.has(w.toLowerCase()));
  const alphaCount = proseWords.join('').length;
  if (alphaCount < 6 || proseWords.length < 2) {
    return '';
  }

  return cleaned;
}

export function generateGenericTitleFromText(
  text: string | undefined,
  mode: 'Question' | 'Marking',
  maxLength: number = 48,
  options?: { subject?: string; fallbackTitle?: string }
): string {
  const rawSubject = (options?.subject || '').trim();
  const validSubject =
    rawSubject && !/^(general|generic question|unknown|n\/a)$/i.test(rawSubject)
      ? rawSubject
      : '';

  const fallback =
    options?.fallbackTitle ||
    (validSubject ? `${validSubject} Practice` : (mode === 'Marking' ? 'Untitled Paper' : 'Untitled Question'));

  if (!text || !text.trim()) {
    return fallback;
  }

  const cleaned = stripLatexAndMathForTitle(text);

  // Handle cases where extraction failed or only math/LaTeX remained after cleaning
  const lower = cleaned.toLowerCase();
  if (!cleaned || lower.includes('unable to extract') || lower.includes('no text detected') || lower.includes('extraction failed')) {
    return fallback;
  }

  const truncated = truncateAtWordBoundary(cleaned, maxLength);
  return validSubject ? `${validSubject} · ${truncated}` : truncated;
}

/**
 * Converts LaTeX strings to readable plain text for display.
 * Unlike normalizeTextForComparison, this preserves spaces and readability.
 * 
 * @param text - LaTeX string (e.g. "\frac{1}{2}")
 * @returns Readable plain text (e.g. "1/2")
 */
export function latexToPlainText(text: string | null | undefined): string {
  if (!text || typeof text !== 'string') return '';

  let plain = text;

  // 0. Pre-process Escaped Backslashes
  // Some OCR results come with double backslashes (e.g. "\\frac")
  // Convert them to single internal representation for easier matching.
  plain = plain.replace(/\\\\/g, '\\');

  // 1. Delimiters
  plain = plain.replace(/\\\(([^\\]*?)\\\)/g, '$1');
  plain = plain.replace(/\\\[([^\\]*?)\\\]/g, '$1');
  plain = plain.replace(/\$/g, '');

  // 2. Common LaTeX commands to readable equivalents
  // Resolve inner commands (\sqrt, superscripts/subscripts) BEFORE \frac so nested braces like \frac{\sqrt{30}}{30} resolve cleanly
  plain = plain
    .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
    .replace(/\\sqrt\s*([a-zA-Z0-9]+)/g, '√$1')
    .replace(/\^\{([^{}]*)\}/g, '^$1')
    .replace(/_\{([^{}]*)\}/g, '_$1');

  // Iteratively resolve \frac{num}{den} from innermost to outermost.
  // Preserve a space after a whole-number prefix for mixed numbers (e.g. "2\frac{4}{5}" -> "2 4/5", NOT "24/5").
  // Parenthesize compound numerators/denominators (e.g. "\frac{6 + 5y}{y - 2}" -> "(6 + 5y)/(y - 2)")
  // while keeping simple fractions (e.g. "\frac{9}{50}" -> "9/50") clean.
  const wrapCompoundFractionPart = (part: string): string => {
    const trimmed = part.trim();
    if (!trimmed) return trimmed;
    if (/^\([^()]+\)$/.test(trimmed)) return trimmed;
    // Contains a binary +, -, or / (ignoring a single leading sign like -3 or -x)
    const bodyWithoutLeadingSign = trimmed.replace(/^[+-]\s*/, '');
    if (/[+\-/]/.test(bodyWithoutLeadingSign)) {
      return `(${trimmed})`;
    }
    return trimmed;
  };
  for (let i = 0; i < 3; i++) {
    plain = plain.replace(
      /(\d)\s*\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g,
      (_m, whole, num, den) => `${whole} ${wrapCompoundFractionPart(num)}/${wrapCompoundFractionPart(den)}`
    );
    plain = plain.replace(
      /\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g,
      (_m, num, den) => `${wrapCompoundFractionPart(num)}/${wrapCompoundFractionPart(den)}`
    );
  }

  plain = plain
    .replace(/√\((\d+|[a-zA-Z])\)/g, '√$1')
    .replace(/\\times/g, '×')
    .replace(/\\div/g, '÷')
    .replace(/\\pm/g, '±')
    .replace(/\\leq/g, '≤')
    .replace(/\\geq/g, '≥')
    .replace(/\\neq/g, '≠')
    .replace(/\\approx/g, '≈')
    .replace(/\\degree/g, '°')
    .replace(/\\cdot/g, '·')
    .replace(/\\alpha/g, 'α')
    .replace(/\\beta/g, 'β')
    .replace(/\\theta/g, 'θ')
    .replace(/\\pi/g, 'π')
    .replace(/\\sigma/g, 'σ')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\sum/g, 'Σ')
    .replace(/\\infty/g, '∞');

  // 3. Formatting commands
  plain = plain
    .replace(/\\mathrm\{([^}]+)\}/g, '$1')
    .replace(/\\mathbf\{([^}]+)\}/g, '$1')
    .replace(/\\mathit\{([^}]+)\}/g, '$1')
    .replace(/\\text\{([^}]+)\}/g, '$1')
    .replace(/\\cancel\{([^}]+)\}/g, '$1')
    .replace(/\\\{/g, '{')
    .replace(/\\\}/g, '}');

  // 4. Superscripts and Subscripts (Simple conversion to Unicode if common, or keep ^/_)
  // For SVG text, we'll use ^ and _ for now as Unicode mapping is complex for all digits
  plain = plain
    .replace(/\^\{([^}]+)\}/g, '^$1')
    .replace(/_\{([^}]+)\}/g, '_$1');

  // 5. Cleanup remaining backslashes and redundant braces
  plain = plain
    .replace(/\\/g, '')
    .replace(/\{|\}/g, '');

  return plain.trim();
}

/**
 * Format page map into authoritative plain-text markdown for LLM marking prompts.
 * Converts raw JSON objects into clear, bulleted sub-question page mappings
 * with both 1-based page numbers and 0-based image indices.
 */
export function formatPageMapForPrompt(pageMap?: Record<string, any> | null): string {
  if (!pageMap || typeof pageMap !== 'object') return '';
  const entries = Object.entries(pageMap);
  if (entries.length === 0) return '';

  // Sort sub-questions cleanly (e.g. base 8 first, then 8.1, 8.2, 8.3)
  const sortedEntries = [...entries].sort(([a], [b]) => {
    const aIsBase = /^\d+$/.test(a);
    const bIsBase = /^\d+$/.test(b);
    if (aIsBase && !bIsBase) return -1;
    if (!aIsBase && bIsBase) return 1;
    return a.localeCompare(b, undefined, { numeric: true });
  });

  const formattedLines = sortedEntries.map(([label, pages]) => {
    // Skip standalone dot or suffix duplicates like ".1" if full labels are used
    if (label.startsWith('.')) return null;

    const rawPages = Array.isArray(pages) ? pages : [pages];
    const pageNums = rawPages.map(p => Number(p)).filter(n => !isNaN(n));
    if (pageNums.length === 0) return null;
    const pageStrings = pageNums.map(p => `Page ${p + 1} (image index ${p})`).join(', ');
    const isSub = /[a-z]|\./i.test(label);
    const itemPrefix = isSub ? `Sub-question ${label}` : `Question ${label}`;
    return `- ${itemPrefix}: ${pageStrings}`;
  }).filter(Boolean);

  if (formattedLines.length === 0) return '';

  return `## SUB-QUESTION PAGE MAP (AUTHORITATIVE)\nThe student's work for each question/part appears on the following attached image pages:\n${formattedLines.join('\n')}\n`;
}

const EXAM_BOILERPLATE_PATTERNS: RegExp[] = [
  // Mark allocations & totals across all subjects (handles both "is N marks" and "= N mark(s)")
  /\(\s*total\s+for\s+question\s+\d+[a-z]?\s*(?:is|=)\s*\d+\s+marks?\s*\)/gi,
  /total\s+for\s+question\s+\d+[a-z]?\s*(?:is|=)\s*\d+\s+marks?/gi,
  /\(\s*\d+\s+marks?\s+for\s+[^)]+\)/gi,
  /\[\s*\d+\s+marks?\s*\]/gi,
  /\(\s*\d+\s+marks?\s*\)/gi,
  /(?:^|\s)\(\s*\d{1,2}\s*\)(?=\s|$)/g,
  // Generic exam rubric & timing instructions
  /you\s+are\s+advised\s+to\s+spend\s+about\s+\d+\s+minutes[^.]*\.?/gi,
  /you\s+are\s+advised\s+to\s+plan\s+your\s+answer(?:\s+to\s+question\s+\d+[a-z]?)?\s+before\s+you\s+start\s+to\s+write\.?/gi,
  /you\s+are\s+reminded\s+of\s+the\s+need\s+to\s+plan\s+your\s+answer\.?/gi,
  /you\s+should\s+leave\s+enough\s+time\s+to\s+check\s+your\s+work\s+at\s+the\s+end\.?/gi,
  /write\s+in\s+full\s+sentences\.?/gi,
  /do\s+not\s+write\s+outside\s+the\s+box\.?/gi,
  /turn\s+over\s*►?/gi,
  // Shared Edexcel / AQA / CIE section headers, source-booklet framing & MCQ stems
  /\bsection\s+[a-z]\b/gi,
  /study\s+figures?\s+[^.]{0,80}?\s+in\s+the\s+source\s+booklet\s+before\s+answering\s+question\s+\d+\.?/gi,
  /write\s+your\s+answers?\s+in\s+the\s+space\s+provided(?:\s+on\s+the\s+following\s+pages?)?\.?/gi,
  /illustrate\s+your\s+answer\s+with\s+an?\s+(?:appropriate|supply\s+and\s+demand)?\s*diagram\.?/gi,
  /\bwith\s+reference\s+to\s+(?:figure|extract|source)s?\s+[a-z0-9]+(?:\s*(?:,|and)\s*(?:figure|extract|source)?\s*[a-z0-9]+)*\s*,?/gi,
  /\(\s*(?:extract|figure)\s+[a-z0-9]+(?:\s*,\s*lines?\s*\d+(?:\s*[-–]\s*\d+)?)?\s*\)/gi,
  /\bwhich\s+one\s+of\s+the\s+following(?:\s+(?:combinations|statements?))?\s+(?:best\s+summarises|is\s+an\s+example\s+of|is\s+a\s+characteristic\s+of|can\s+be\s+deduced\s+from\s+this\s+information|shows|is\s+most\s+likely\s+to)/gi,
  // Shared GCSE English / essay writing-task framing
  /write\s+an?\s+(?:article|letter|speech|essay|leaflet|blog|email)\s+for\s+(?:a|your)\s+[^.]{0,60}?\s+in\s+which\s+you\s+(?:argue|explain|persuade|advise|describe)\s+your\s+point\s+of\s+view\s+on\s+this\s+statement\.?/gi
];

/**
 * Strip recurring exam-board rubric boilerplate and mark-breakdown text before
 * question similarity scoring so shared instructions/marks cannot inflate
 * similarity between unrelated questions. Falls back to original text if
 * stripping leaves too little content.
 */
export function stripExamBoilerplateForSimilarity(text: string): string {
  if (!text || typeof text !== 'string') return '';

  let stripped = text;
  for (const pattern of EXAM_BOILERPLATE_PATTERNS) {
    stripped = stripped.replace(pattern, ' ');
  }
  stripped = stripped.replace(/\s+/g, ' ').trim();

  // Preserve ultra-short questions where stripping would leave < 8 non-space chars
  const nonSpaceLen = stripped.replace(/\s+/g, '').length;
  return nonSpaceLen >= 8 ? stripped : text;
}

/**
 * Compacts born-digital PDF embedded text by stripping repeating exam margin stamps
 * (e.g. "DO NOT WRITE IN THIS AREA") and collapsing long runs of dotted/underscored/dashed
 * answer lines while preserving blank-page notices and all printed question wording/marks.
 */
export function compactDigitalPdfPageText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';

  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/\bDO\s+NOT\s+WRITE\s+IN\s+THIS\s+AREA\b/gi, ' ')
    .replace(/(?:\.\s*){5,}/g, ' ')
    .replace(/_{4,}/g, ' ')
    .replace(/-{6,}/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

