/**
 * Separate-Answer Stem Matcher (Tier 1 Auto-Match + Tier 2 Ambiguity Clarification)
 *
 * When a student uploads a blank Reference Question Paper PDF alongside unnumbered
 * loose handwritten answer photos (e.g., an essay headed "Transactional Writing: Guide"
 * without "Question 7" written on the page, plus an instruction like "Mark the
 * transactional writing I did the guide"), this helper:
 *   - Tier 1: Matches the student's instruction + handwritten heading/opening lines
 *             against all `questionOnly` candidate stems from the Reference PDF.
 *   - Tier 2: If still ambiguous (low confidence or close tie across multiple PDF
 *             questions), returns a concise 0-credit clarification prompt asking the
 *             student which question number they answered.
 */

import type { MarkingScope } from './MarkingScopeUtils.js';

export interface ReferenceQuestionCandidate {
  baseQNum: string;
  text: string;
  subQuestionsMap: Map<string, string>;
  donorImageData?: string;
}

export interface SeparateAnswerMatchResult {
  status: 'matched' | 'ambiguous' | 'not_applicable';
  matchedBaseQNum?: string;
  matchedCandidate?: ReferenceQuestionCandidate;
  confidence?: 'explicit' | 'high';
  score?: number;
  runnerUpScore?: number;
  clarificationReply?: string;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'has', 'had',
  'will', 'are', 'was', 'were', 'been', 'can', 'could', 'should', 'would', 'about',
  'into', 'they', 'their', 'them', 'our', 'you', 'what', 'how', 'why', 'when', 'where',
  'which', 'who', 'mark', 'marks', 'question', 'total', 'section', 'answer', 'lines',
  'text', 'write', 'writing', 'based', 'following', 'may', 'include', 'points', 'make',
  'wish', 'one', 'two', 'all', 'use', 'used', 'using', 'more', 'some', 'any', 'other',
  'not', 'but', 'there', 'here', 'also', 'very', 'just', 'like', 'than', 'then', 'out',
  'only', 'did', 'does', 'doing', 'done', 'being', 'such', 'each', 'both', 'most',
  'really', 'many', 'much', 'own', 'ways', 'way', 'time', 'things', 'thing', 'people',
  'response', 'marked', 'accurate', 'appropriate', 'vocabulary', 'spelling',
  'punctuation', 'grammar', 'support', 'brief', 'quotations', 'extract', 'booklet',
  'source', 'begin', 'page', 'spend', 'minutes', 'chosen', 'either'
]);

const GENRE_KEYWORDS = new Set([
  'guide', 'speech', 'letter', 'article', 'leaflet', 'report', 'review',
  'story', 'narrative', 'description', 'descriptive', 'diary', 'blog',
  'essay', 'email', 'magazine', 'newspaper', 'editorial', 'monologue', 'script'
]);

function tokenize(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

function extractGenreTokens(text: string): Set<string> {
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/);
  const found = new Set<string>();
  for (const t of tokens) {
    if (GENRE_KEYWORDS.has(t)) found.add(t);
  }
  return found;
}

/**
 * Checks whether the student's handwritten lines explicitly label a specific question number
 * (e.g. "Q7", "Question 7", "7)", "7."). If NOT, the classification's fallback Q1 is unnumbered.
 */
export function hasExplicitWrittenQuestionNumber(studentLines: string[], baseQNum: string): boolean {
  if (!baseQNum) return false;
  const escaped = baseQNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const explicitRegex = new RegExp(
    `(?:^|\\s)(?:question\\s*${escaped}|q\\s*${escaped})(?:\\b|\\s|[.:)])|^\\s*${escaped}\\s*[.):]`,
    'i'
  );
  // Check the first 8 lines of student work (where a question number heading would appear)
  const headLines = studentLines.slice(0, 8);
  return headLines.some((line) => explicitRegex.test(String(line || '').trim()));
}

/**
 * Tier 1 + Tier 2 matcher for an unnumbered loose handwritten answer paired with a blank Reference PDF.
 */
export function matchUnnumberedSeparateAnswerToReferencePdf(params: {
  candidates: ReferenceQuestionCandidate[];
  customText?: string;
  markingScope?: MarkingScope | null;
  studentLines: string[];
  paperLabel?: string;
}): SeparateAnswerMatchResult {
  const { candidates, customText = '', markingScope, studentLines, paperLabel } = params;

  if (!candidates || candidates.length === 0) {
    return { status: 'not_applicable' };
  }

  // Only 1 candidate question in the entire reference PDF -> trivial unambiguous match
  if (candidates.length === 1) {
    return {
      status: 'matched',
      matchedBaseQNum: candidates[0].baseQNum,
      matchedCandidate: candidates[0],
      confidence: 'high',
      score: 10,
      runnerUpScore: 0,
    };
  }

  // 1. Explicit single-question scope from user instruction (e.g. user replied "Q7" or "mark Q7")
  if (markingScope?.type === 'questions') {
    const explicitNums: number[] = [];
    if (markingScope.questionNumbers && markingScope.questionNumbers.size === 1) {
      explicitNums.push(...Array.from(markingScope.questionNumbers));
    } else if (
      typeof markingScope.minQuestion === 'number' &&
      markingScope.minQuestion === markingScope.maxQuestion
    ) {
      explicitNums.push(markingScope.minQuestion);
    }
    if (explicitNums.length === 1) {
      const targetStr = String(explicitNums[0]);
      const exact = candidates.find((c) => c.baseQNum === targetStr);
      if (exact) {
        return {
          status: 'matched',
          matchedBaseQNum: exact.baseQNum,
          matchedCandidate: exact,
          confidence: 'explicit',
          score: 100,
          runnerUpScore: 0,
        };
      }
    }
  }

  // Also check explicit "Q7" / "Question 7" mention directly in customText
  const directQMatch = customText.match(/\b(?:question|q)\.?\s*(\d{1,2})\b/i);
  if (directQMatch) {
    const targetStr = String(parseInt(directQMatch[1], 10));
    const exact = candidates.find((c) => c.baseQNum === targetStr);
    if (exact) {
      return {
        status: 'matched',
        matchedBaseQNum: exact.baseQNum,
        matchedCandidate: exact,
        confidence: 'explicit',
        score: 100,
        runnerUpScore: 0,
      };
    }
  }

  // 2. Build document frequency across candidate stems so unique keywords carry higher weight
  const candidateTokenSets = candidates.map((c) => {
    const fullText = [c.text, ...Array.from(c.subQuestionsMap.values())].join(' ');
    return {
      candidate: c,
      tokens: new Set(tokenize(fullText)),
      genres: extractGenreTokens(fullText),
    };
  });

  const docFreq = new Map<string, number>();
  for (const item of candidateTokenSets) {
    for (const t of item.tokens) {
      docFreq.set(t, (docFreq.get(t) || 0) + 1);
    }
  }

  const instructionText = customText.trim();
  const headingText = studentLines.slice(0, 3).join(' ');
  const bodyOpeningText = studentLines.slice(3, 18).join(' ');

  const instructionTokens = new Set(tokenize(instructionText));
  const headingTokens = new Set(tokenize(headingText));
  const bodyTokens = new Set(tokenize(bodyOpeningText));

  const instructionGenres = extractGenreTokens(instructionText);
  const headingGenres = extractGenreTokens(headingText);
  const bodyGenres = extractGenreTokens(bodyOpeningText);

  const scored = candidateTokenSets.map(({ candidate, tokens, genres }) => {
    let score = 0;

    // Genre matches (strongest discriminator for English / Essay papers: guide vs speech vs article)
    for (const g of genres) {
      if (instructionGenres.has(g)) score += 6.0;
      if (headingGenres.has(g)) score += 5.0;
      else if (bodyGenres.has(g)) score += 2.0;
    }

    // Content keyword overlap (IDF-weighted)
    for (const t of tokens) {
      const df = docFreq.get(t) || 1;
      const idfWeight = df === 1 ? 2.0 : 0.6;
      if (instructionTokens.has(t)) score += idfWeight * 2.0;
      if (headingTokens.has(t)) score += idfWeight * 1.5;
      else if (bodyTokens.has(t)) score += idfWeight * 0.8;
    }

    return { candidate, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const top1 = scored[0];
  const top2 = scored[1] || { score: 0 };

  const isHighConfidence =
    top1.score >= 4.0 &&
    (top2.score === 0 || (top1.score >= top2.score * 1.6 && top1.score - top2.score >= 3.0));

  if (isHighConfidence) {
    return {
      status: 'matched',
      matchedBaseQNum: top1.candidate.baseQNum,
      matchedCandidate: top1.candidate,
      confidence: 'high',
      score: Number(top1.score.toFixed(2)),
      runnerUpScore: Number(top2.score.toFixed(2)),
    };
  }

  // 3. Tier 2: Ambiguous — build a concise clarification prompt listing the detected PDF questions
  const sortedCandidates = [...candidates].sort((a, b) => Number(a.baseQNum) - Number(b.baseQNum));
  const previewLines = sortedCandidates.slice(0, 10).map((c) => {
    const cleanSnippet = c.text.replace(/\s+/g, ' ').trim().slice(0, 95);
    const ellipsis = c.text.replace(/\s+/g, ' ').trim().length > 95 ? '…' : '';
    return `- **Question ${c.baseQNum}**: ${cleanSnippet}${ellipsis}`;
  });
  const moreNote =
    sortedCandidates.length > 10 ? `\n- *(and ${sortedCandidates.length - 10} more question(s) in the paper)*` : '';
  const paperRef = paperLabel ? ` (**${paperLabel}**)` : '';

  const clarificationReply =
    `I received your exam paper${paperRef} and your handwritten answer pages, but your handwritten pages don't show a question number so I couldn't be sure which question you answered:\n\n` +
    `${previewLines.join('\n')}${moreNote}\n\n` +
    `Please reply with the **question number** you answered (for example, **"Q7"**), and I'll mark it right away — no credits have been used yet.`;

  return {
    status: 'ambiguous',
    score: Number(top1.score.toFixed(2)),
    runnerUpScore: Number(top2.score.toFixed(2)),
    clarificationReply,
  };
}
