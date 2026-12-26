/**
 * Canonical Question Identifier Value Object & Hierarchy Utilities
 *
 * Unifies question/sub-question parsing, normalization, formatting, and sorting across:
 *   - Standalone questions ("1", "6", "9", "Q6" -> "6")
 *   - Letter + nested Roman hierarchies ("2a", "13(a)(i)" -> "13ai", "13a.i" -> "13ai")
 *   - AQA / Science decimal hierarchies ("01.1" -> "1.1", "5" + ".1" -> "5.1")
 *   - Section-prefixed identifiers ("A1", "B2", "Section A Q1")
 */

export interface ParsedCanonicalQuestionId {
  raw: string;
  section?: string;
  baseNumber: string;
  subParts: string[];
  canonicalKey: string;
  isDecimalStyle: boolean;
}

/**
 * Strips leading "Q"/"Question", parentheses, spaces, inter-letter dots ("13a.i" -> "13ai"),
 * and leading zeroes ("01.1" -> "1.1") into a canonical lowercase lookup key.
 */
export function normQuestionKey(rawKey: unknown): string {
  return String(rawKey ?? '')
    .trim()
    .toLowerCase()
    .replace(/^section\s+([a-z])\s*[:\-·]?\s*/i, '$1')
    .replace(/^q(?:uestion)?\s*/i, '')
    .replace(/[\s()]/g, '')
    .replace(/([a-z])\.([a-z])/g, '$1$2')
    .replace(/^0+(?=\d)/, '');
}

/**
 * Extracts the leading integer question number ("12ii" -> "12", "01.1" -> "1", "P1·12a" -> "12").
 */
export function extractBaseQuestionNumber(questionNumber: string | null | undefined): string {
  if (!questionNumber) return '';
  const cleaned = String(questionNumber)
    .trim()
    .replace(/^p\d+[·.\-]\s*/i, '')
    .replace(/^section\s+[a-z]\s*[:\-·]?\s*/i, '');
  const match = cleaned.match(/^(?:q|question)?\s*[a-z]?(\d+)/i);
  const directDigits = cleaned.match(/^(?:q|question)?\s*(\d+)/i);
  if (directDigits) {
    return directDigits[1].replace(/^0+(?=\d)/, '');
  }
  return match ? match[1].replace(/^0+(?=\d)/, '') : '';
}

/**
 * Merges a parent sub-part label with a child sub-part label into one canonical flat token
 * without double-prefixing (e.g. "a" + "ai" -> "ai", "b" + "bii" -> "bii", "(1)" + "(1)①" -> "(1)①").
 * Handles worldwide numbering formats (letter+Roman, decimal, circled/bracketed).
 */
export function mergeSubPartLabels(parentPart: string, childPart: string): string {
  const cleanPart = (s: string) =>
    String(s || '')
      .trim()
      .replace(/^q/i, '')
      .replace(/[().\s]/g, '')
      .replace(/^0+(?=\d)/, '');

  const rawParent = String(parentPart || '').trim();
  const rawChild = String(childPart || '').trim();
  if (!rawParent) return rawChild;
  if (!rawChild) return rawParent;

  // Preserve non-ASCII circled/bracketed prefixes like "(1)" + "(1)①"
  const normRawParent = rawParent.replace(/\s+/g, '');
  const normRawChild = rawChild.replace(/\s+/g, '');
  if (normRawParent.length >= 2 && normRawChild.toLowerCase().startsWith(normRawParent.toLowerCase())) {
    return rawChild;
  }

  const p = cleanPart(rawParent);
  const c = cleanPart(rawChild);
  if (!p) return c || rawChild;
  if (!c) return p || rawParent;

  const pLower = p.toLowerCase();
  const cLower = c.toLowerCase();

  // Exact duplicate (e.g. "a" + "a")
  if (pLower === cLower) return c;

  // Single letter [a-h] + same letter followed by Roman numeral (e.g. "a" + "ai" -> "ai", "b" + "bii" -> "bii")
  if (/^[a-h]$/.test(pLower) && new RegExp(`^${pLower}(?:i{1,3}|iv|vi{0,3}|ix|x)$`).test(cLower)) {
    return c;
  }

  // Multi-char parent prefix already included in child (e.g. "ai" + "ai1" -> "ai1")
  if (pLower.length >= 2 && cLower.startsWith(pLower)) {
    return c;
  }

  // Decimal child already prefixed with parent (e.g. "1" + "1.2" -> "1.2")
  if (/^\d/.test(rawChild.replace(/^[().\s]+/, '')) && rawChild.includes('.')) {
    const cleanDecChild = rawChild.trim().replace(/^0+(?=\d)/, '');
    if (cleanDecChild.startsWith(`${p}.`)) return cleanDecChild;
  }

  // Pure digit + digit -> decimal sub-part (e.g. "1" + "2" -> "1.2")
  if (/^\d+$/.test(p) && /^\d+$/.test(c)) {
    return `${p}.${c}`;
  }

  return `${p}${c}`;
}

/**
 * Safely combines a base question number with a sub-question part.
 * Preserves AQA decimal parts (`combineQuestionAndPart("1", "1") === "1.1"`) when explicitly combining a parent + sub-part.
 * Deduplicates single-letter parent + same-letter Roman child (`"4a" + "ai" -> "4ai"`, `"4b" + "bii" -> "4bii"`).
 * For annotation `subQuestion` fields that may echo a standalone parent question number ("6" on Q6),
 * use `resolveAnnotationSubQuestionLabel` instead.
 */
export function combineQuestionAndPart(base: string, part: string): string {
  if (!part) return String(base || '').trim().replace(/^0+(?=\d)/, '');
  if (!base) return String(part || '').trim().replace(/^0+(?=\d)/, '');

  const b = String(base).trim().replace(/^0+(?=\d)/, '');
  const rawP = String(part)
    .trim()
    .replace(/[\s()]/g, '')
    .replace(/([a-z])\.([a-z])/gi, '$1$2')
    .replace(/^0+(?=\d)/, '');

  if (rawP.startsWith(b + '.')) return rawP;
  if (/^\d+\./.test(rawP)) return rawP;

  const p = rawP.startsWith('.') ? rawP.substring(1) : rawP;
  if (!p) return b;

  if (p.toLowerCase().startsWith(b.toLowerCase()) && /^[a-z(]/i.test(p.slice(b.length))) {
    return `${b}${p.slice(b.length)}`;
  }

  // Deduplicate single-letter parent + same-letter Roman child (e.g. "4a" + "ai" -> "4ai", "4b" + "bii" -> "4bii")
  const trailingLetterMatch = b.match(/^(\d+)([a-h])$/i);
  if (trailingLetterMatch) {
    const letter = trailingLetterMatch[2].toLowerCase();
    if (new RegExp(`^${letter}(?:i{1,3}|iv|vi{0,3}|ix|x)$`, 'i').test(p)) {
      return `${trailingLetterMatch[1]}${p}`;
    }
  }

  if (/^\d/.test(p)) return `${b}.${p}`;
  return `${b}${p}`;
}

export interface SubQuestionContextHints {
  subQuestionMaxScores?: Record<string, any> | null;
  subQuestionMarks?: Record<string, any> | null;
  subQuestionTexts?: Record<string, any> | null;
  subQuestionNumbers?: string[] | null;
  subQuestionPageMap?: Record<string, any> | null;
}

/**
 * Checks whether a question's scheme or page map actually defines a decimal sub-question
 * such as `1.1`, `6.6`, or `9.9` under `baseQ`.
 */
export function hasExplicitDecimalSubQuestion(
  baseQ: string,
  candidatePart: string,
  hints?: SubQuestionContextHints
): boolean {
  if (!hints) return false;
  const decimalTarget = `${baseQ}.${candidatePart}`.toLowerCase();
  const keySources: string[] = [
    ...Object.keys(hints.subQuestionMaxScores || {}),
    ...Object.keys(hints.subQuestionMarks || {}),
    ...Object.keys(hints.subQuestionTexts || {}),
    ...Object.keys(hints.subQuestionPageMap || {}),
    ...(Array.isArray(hints.subQuestionNumbers) ? hints.subQuestionNumbers : []),
  ];

  for (const rawK of keySources) {
    const nk = normQuestionKey(rawK);
    if (nk === decimalTarget) return true;
    // Also detect AQA-style decimal sibling keys like "1.2" when candidatePart === "1"
    if (candidatePart === '1' && new RegExp(`^${baseQ.replace(/\D/g, '')}\\.[2-9]\\d*$`).test(nk)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves an AI-emitted `anno.subQuestion` against `questionId` WITHOUT corrupting standalone
 * questions ("1" -> "1.1", "6" -> "6.6", "9" -> "9.9") when no decimal sub-part exists in the scheme.
 *
 * Rules:
 * 1. If `rawSubQuestion` is empty or `"main"`, returns `""`.
 * 2. If `rawSubQuestion` equals `baseQ` (e.g. AI wrote `"subQuestion": "6"` on standalone Q6, or `"1"` on standalone Q1):
 *    - Returns `"1.1"` ONLY if `hasExplicitDecimalSubQuestion("1", "1", hints)` is true (genuine AQA `01.1` question).
 *    - Otherwise returns `baseQ` (`"6"`, `"1"`, `"9"`) so standalone questions stay clean!
 * 3. Otherwise delegates to `combineQuestionAndPart(baseQ, cleanedSub)`.
 */
export function resolveAnnotationSubQuestionLabel(
  questionId: string | number,
  rawSubQuestion: unknown,
  hints?: SubQuestionContextHints
): string {
  if (rawSubQuestion === null || rawSubQuestion === undefined) return '';
  const rawStr = String(rawSubQuestion).trim();
  if (!rawStr || /^main$/i.test(rawStr)) return '';

  const baseQ = String(questionId ?? '').trim().replace(/^q(?:uestion)?\s*/i, '').replace(/^0+(?=\d)/, '');
  const cleanedSub = rawStr
    .replace(/^q(?:uestion)?\s*/i, '')
    .replace(/[\s()]/g, '')
    .replace(/([a-z])\.([a-z])/gi, '$1$2')
    .replace(/^0+(?=\d)/, '');

  if (!cleanedSub) return '';
  if (!baseQ) return cleanedSub;

  if (cleanedSub.toLowerCase() === baseQ.toLowerCase()) {
    if (hasExplicitDecimalSubQuestion(baseQ, cleanedSub, hints)) {
      return `${baseQ}.${cleanedSub}`;
    }
    return baseQ;
  }

  return combineQuestionAndPart(baseQ, cleanedSub);
}

/**
 * Numeric-aware natural comparator for question keys ("1.2" < "1.10", "2a" < "2b", "13ai" < "13aii" < "13b").
 */
export function compareCanonicalQuestionKeys(a: string, b: string): number {
  const pa = normQuestionKey(a).split(/(\d+)/).filter(Boolean);
  const pb = normQuestionKey(b).split(/(\d+)/).filter(Boolean);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isNaN(nx) && !Number.isNaN(ny) && x !== '' && y !== '') {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      return x.localeCompare(y);
    }
  }
  return 0;
}

/**
 * Parses a question string into structured `ParsedCanonicalQuestionId`.
 */
export function parseCanonicalQuestionId(rawInput: string): ParsedCanonicalQuestionId {
  const raw = String(rawInput || '').trim();
  const explicitSection = raw.match(/^section\s+([A-Z])\b/i);
  const compactSection = !explicitSection && !/^q\d/i.test(raw) ? raw.match(/^([A-Z])(?=\d)/i) : null;
  const section = explicitSection ? explicitSection[1].toUpperCase() : compactSection ? compactSection[1].toUpperCase() : undefined;
  const canonicalKey = normQuestionKey(raw);
  const baseNumber = extractBaseQuestionNumber(raw);
  const isDecimalStyle = /^\d+\.\d+/.test(canonicalKey);

  let remainder = canonicalKey;
  if (section && remainder.startsWith(section.toLowerCase())) {
    remainder = remainder.slice(section.length);
  }
  if (baseNumber && remainder.startsWith(baseNumber)) {
    remainder = remainder.slice(baseNumber.length);
  }
  remainder = remainder.replace(/^\./, '');

  const subParts: string[] = [];
  if (remainder) {
    if (isDecimalStyle) {
      subParts.push(...remainder.split('.').filter(Boolean));
    } else {
      const romanTail = remainder.match(/^([a-h])(i{1,3}|iv|v|vi{0,3}|ix|x)$/i);
      if (romanTail) {
        subParts.push(romanTail[1], romanTail[2]);
      } else {
        subParts.push(remainder);
      }
    }
  }

  return {
    raw,
    section,
    baseNumber,
    subParts,
    canonicalKey,
    isDecimalStyle,
  };
}
