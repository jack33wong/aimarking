/**
 * Scope-Aware Blank Question Page Handling Utilities
 *
 * Parses explicit user scope instructions from Student Input (e.g.,
 * "only mark to page 8", "mark Q1-Q12", "pages 1 to 6", "mark questions 1-10")
 * and applies scope-aware classification filtering before meta-page collection.
 */

export interface MarkingScope {
  type: 'pages' | 'questions' | 'attempted_only';
  minPage?: number; // 1-based inclusive
  maxPage?: number; // 1-based inclusive
  pageNumbers?: Set<number>;
  minQuestion?: number; // 1-based inclusive
  maxQuestion?: number; // 1-based inclusive
  questionNumbers?: Set<number>;
  excludedQuestionNumbers?: Set<number>;
  subQuestionIds?: Set<string>;
  excludedSubQuestionIds?: Set<string>;
  label: string; // e.g., "Pages 1–8", "Q1–Q12", "Page 4", "Q3, Q5, Q7", "Attempted Questions Only", "Excluding Q5"
}

function normalizeSubQuestionToken(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().toLowerCase().replace(/^q(?:uestion)?\s*/i, '');
  const m = cleaned.match(/^0*(\d{1,3})\s*[\(\.]?\s*([a-z]{1,2})\s*\)?$/);
  if (!m) return null;
  return `${parseInt(m[1], 10)}${m[2]}`;
}

function extractBaseQuestionNum(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const m = String(raw).trim().match(/^(?:q\s*)?(\d+)/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Detects when a student pasted an actual exam question prompt into Student Input (`customText`)
 * alongside answers-only handwritten images (e.g. Q7 transactional writing prompt + "(Total for Question 7 = 45 marks)").
 * Returns the trimmed prompt text, or null if `customText` is empty, a system placeholder, or a short instruction.
 */
export function extractPastedQuestionPromptFromCustomText(customText?: string): string | null {
  if (!customText || typeof customText !== 'string') return null;
  const trimmed = customText.trim();
  if (trimmed.length < 35) return null;

  // Reject system-generated upload messages
  if (
    /^(?:attached\s+marking\s+scheme|marking\s+with\s+ai|grading\s+|retrying\s+upload|mark\s+paper\s+anyway|i\s+have\s+uploaded\s+\d+\s+file)/i.test(
      trimmed
    )
  ) {
    return null;
  }

  // Must carry at least one strong exam question / prompt signal
  const hasMarkAllocation =
    /total\s+for\s+question\s+\d+\s*(?:=|is)\s*\d{1,3}\s*marks?/i.test(trimmed) ||
    /[\[(]\s*\d{1,3}\s*marks?\s*[\])]/i.test(trimmed);
  const hasExamCommandVerb =
    /\b(write\s+a\s+(?:guide|speech|letter|article|leaflet|report|review|story|description|narrative|essay)|explain\s+(?:how|why|what)|compare\s+how|evaluate|describe|discuss|analyse|analyze|calculate|solve|find\s+the|show\s+that|prove\s+that|suggest(?:ing)?\s+ways|your\s+(?:guide|speech|letter|article|essay|story|response)\s+(?:may|should|will)\s+(?:include|be\s+marked))\b/i.test(
      trimmed
    );
  const hasNumberedQuoteStart = /^(?:question\s*)?\d{1,2}[a-z]?(?:[.)]|\s+['"‘“])/i.test(trimmed);
  const hasQuestionMark = trimmed.includes('?');

  if (!hasMarkAllocation && !hasExamCommandVerb && !hasNumberedQuoteStart && !hasQuestionMark) {
    return null;
  }

  // Reject short pure meta-instructions (e.g. "Please can you mark my transactional writing guide?")
  if (
    trimmed.length < 90 &&
    !hasMarkAllocation &&
    !hasNumberedQuoteStart &&
    /^(?:please\s+)?(?:only\s+)?(?:mark|grade|check|can\s+you|could\s+you|help\s+me)\b/i.test(trimmed)
  ) {
    return null;
  }

  return trimmed;
}

/**
 * Parses explicit page or question marking limits from user input text.
 * Returns null if no explicit scope limit is requested.
 */
export function parseMarkingScope(customText?: string): MarkingScope | null {
  if (!customText || typeof customText !== 'string') return null;
  const text = customText.trim();
  if (text.length < 3) return null;

  // Helper: extract trailing/compound question exclusions (e.g. "skip Q4", "don't mark Q5b")
  const parseCompoundExclusions = (): { base: Set<number>; sub: Set<string>; labelParts: string[] } | null => {
    const excludeMatch = text.match(
      /\b(?:skip(?:ped)?|ignore|exclude|except(?:\s+for)?|(?:do\s+not|don'?t)\s+(?:mark|grade|check))\s+((?:questions?|qs?\.?|q)\s*\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?(?:\s*(?:,|and|&)\s*(?:(?:questions?|qs?\.?|q)\s*)?\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?)*)\b/i
    );
    if (!excludeMatch || /\bexcept\s+(?:for\s+)?the\s+first\s+part\b/i.test(text)) {
      return null;
    }
    const base = new Set<number>();
    const sub = new Set<string>();
    const labelParts: string[] = [];
    const tokens = excludeMatch[1].match(/\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?/gi) || [];
    for (const tok of tokens) {
      const subNorm = normalizeSubQuestionToken(tok);
      if (subNorm) {
        sub.add(subNorm);
        labelParts.push(`Q${subNorm}`);
      } else {
        const n = parseInt(tok, 10);
        if (n >= 1 && n <= 200) {
          base.add(n);
          labelParts.push(`Q${n}`);
        }
      }
    }
    if (base.size === 0 && sub.size === 0) return null;
    return { base, sub, labelParts: Array.from(new Set(labelParts)) };
  };

  const attachExclusions = (scope: MarkingScope): MarkingScope => {
    const excl = parseCompoundExclusions();
    if (!excl) return scope;
    return {
      ...scope,
      ...(excl.base.size > 0 ? { excludedQuestionNumbers: excl.base } : {}),
      ...(excl.sub.size > 0 ? { excludedSubQuestionIds: excl.sub } : {}),
      label: `${scope.label} (excluding ${excl.labelParts.join(', ')})`
    };
  };

  // 1. Explicit page range: "mark pages 1-8", "only mark pages 2 to 6", "pages 1–8", "p1-p8", "p. 1-8"
  const pageRangeMatch = text.match(
    /\b(?:(?:only\s+)?(?:mark|grade|check)\s+)?(?:pages?|pp?\.?)\s*(\d{1,3})\s*(?:[-–—]|\bto\b|\bthrough\b)\s*(?:pages?|pp?\.?)?\s*(\d{1,3})\b/i
  );
  if (pageRangeMatch) {
    const a = parseInt(pageRangeMatch[1], 10);
    const b = parseInt(pageRangeMatch[2], 10);
    if (a >= 1 && b >= a && b <= 200) {
      return attachExclusions({
        type: 'pages',
        minPage: a,
        maxPage: b,
        label: a === b ? `Page ${a}` : `Pages ${a}–${b}`
      });
    }
  }

  // 1b. Non-contiguous page list: "mark pages 1, 3, 5", "only mark pages 1, 3 and 5"
  const pageListMatch = text.match(
    /\b(?:(?:only|just)\s+)?(?:(?:mark|grade|check)\s+)?(?:pages?|pp?\.?)\s*(\d{1,3}(?:\s*(?:,|and|&)\s*(?:(?:pages?|pp?\.?)\s*)?\d{1,3})+)\b/i
  );
  if (pageListMatch) {
    const nums = Array.from(pageListMatch[1].matchAll(/\d{1,3}/g))
      .map(m => parseInt(m[0], 10))
      .filter(n => n >= 1 && n <= 200);
    const uniqueSorted = [...new Set(nums)].sort((a, b) => a - b);
    if (uniqueSorted.length >= 2) {
      return attachExclusions({
        type: 'pages',
        pageNumbers: new Set(uniqueSorted),
        minPage: uniqueSorted[0],
        maxPage: uniqueSorted[uniqueSorted.length - 1],
        label: `Pages ${uniqueSorted.join(', ')}`
      });
    }
  }

  // 2. Explicit upper page bound: "only mark to page 8", "mark up to page 8", "mark until page 8", "up to p8", "first 8 pages"
  const pageUpToMatch = text.match(
    /\b(?:(?:only\s+)?(?:mark|grade|check)\s+)?(?:up\s+to|until|till|to|through)\s+(?:page|p\.?)\s*(\d{1,3})\b/i
  ) || text.match(
    /\b(?:only\s+)?(?:mark|grade|check)?\s*(?:the\s+)?first\s+(\d{1,3})\s+pages?\b/i
  );
  if (pageUpToMatch) {
    const maxPage = parseInt(pageUpToMatch[1], 10);
    if (maxPage >= 1 && maxPage <= 200) {
      return attachExclusions({
        type: 'pages',
        minPage: 1,
        maxPage,
        label: maxPage === 1 ? 'Page 1' : `Pages 1–${maxPage}`
      });
    }
  }

  // 3. Explicit single page: "only mark page 4", "mark page 4 only", "mark page 4", "just page 3"
  const singlePageMatch = text.match(
    /\b(?:(?:only|just)\s+(?:mark|grade|check)\s+|(?:mark|grade|check)\s+(?:only\s+)?|just\s+)page\s*(\d{1,3})\b/i
  ) || text.match(
    /\b(?:mark|grade|check)\s+page\s*(\d{1,3})\s+only\b/i
  );
  if (singlePageMatch) {
    const p = parseInt(singlePageMatch[1], 10);
    if (p >= 1 && p <= 200) {
      return attachExclusions({
        type: 'pages',
        minPage: p,
        maxPage: p,
        label: `Page ${p}`
      });
    }
  }

  // 4. Explicit question range: "mark Q1-Q12", "only mark Q1 to Q12", "mark questions 1-12", "Q1–Q12", "questions 1 to 12"
  const qRangeMatch = text.match(
    /\b(?:(?:only\s+)?(?:mark|grade|check)\s+)?(?:questions?|qs?\.?|q)\s*(\d{1,3})\s*(?:[-–—]|\bto\b|\bthrough\b)\s*(?:questions?|qs?\.?|q)?\s*(\d{1,3})\b/i
  );
  if (qRangeMatch) {
    const a = parseInt(qRangeMatch[1], 10);
    const b = parseInt(qRangeMatch[2], 10);
    if (a >= 1 && b >= a && b <= 200) {
      return {
        type: 'questions',
        minQuestion: a,
        maxQuestion: b,
        label: a === b ? `Q${a}` : `Q${a}–Q${b}`
      };
    }
  }

  // 5. Explicit upper question bound: "only mark to Q12", "mark up to question 12", "mark until Q8"
  const qUpToMatch = text.match(
    /\b(?:(?:only\s+)?(?:mark|grade|check)\s+)?(?:up\s+to|until|till|to|through)\s+(?:question|q\.?)\s*(\d{1,3})\b/i
  ) || text.match(
    /\b(?:only\s+)?(?:mark|grade|check)?\s*(?:the\s+)?first\s+(\d{1,3})\s+questions?\b/i
  );
  if (qUpToMatch) {
    const maxQ = parseInt(qUpToMatch[1], 10);
    if (maxQ >= 1 && maxQ <= 200) {
      return {
        type: 'questions',
        minQuestion: 1,
        maxQuestion: maxQ,
        label: maxQ === 1 ? 'Q1' : `Q1–Q${maxQ}`
      };
    }
  }

  // 6. Explicit list/single question (including sub-questions like Q5a, Q5b): "mark q1 and q2", "only mark Q5a"
  const explicitQListMatch = text.match(
    /\b(?:(?:only|just)\s+(?:mark|grade|check)|(?:mark|grade|check)(?:\s+only)?)\s+((?:questions?|qs?\.?|q)\s*\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?(?:\s*(?:,|and|&)\s*(?:(?:questions?|qs?\.?|q)\s*)?\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?)*)\b/i
  );
  if (explicitQListMatch) {
    const rawTokens = explicitQListMatch[1].match(/\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?/gi) || [];
    const baseNums: number[] = [];
    const subIds: string[] = [];
    for (const tok of rawTokens) {
      const subNorm = normalizeSubQuestionToken(tok);
      if (subNorm) {
        subIds.push(subNorm);
        const bn = extractBaseQuestionNum(subNorm);
        if (bn !== null) baseNums.push(bn);
      } else {
        const n = parseInt(tok, 10);
        if (n >= 1 && n <= 200) baseNums.push(n);
      }
    }
    const uniqueBases = [...new Set(baseNums)].sort((a, b) => a - b);
    const uniqueSubs = [...new Set(subIds)].sort();
    if (uniqueSubs.length > 0) {
      const labels = rawTokens
        .map(t => {
          const sn = normalizeSubQuestionToken(t);
          if (sn) return `Q${sn}`;
          const n = parseInt(t, 10);
          return Number.isFinite(n) ? `Q${n}` : '';
        })
        .filter(Boolean);
      const pureBaseSet = new Set(
        rawTokens
          .filter(t => !normalizeSubQuestionToken(t))
          .map(t => parseInt(t, 10))
          .filter(n => n >= 1 && n <= 200)
      );
      return {
        type: 'questions',
        ...(pureBaseSet.size > 0 ? { questionNumbers: pureBaseSet } : {}),
        subQuestionIds: new Set(uniqueSubs),
        label: Array.from(new Set(labels)).join(', ')
      };
    }
    if (uniqueBases.length > 0) {
      return {
        type: 'questions',
        questionNumbers: new Set(uniqueBases),
        label: uniqueBases.map(n => `Q${n}`).join(', ')
      };
    }
  }

  // 7. Explicit question exclusion (including sub-questions like "skip Q5b"): "skip question 5", "don't mark Q5"
  const excludeQMatch = text.match(
    /\b(?:skip(?:ped)?|ignore|exclude|except(?:\s+for)?|(?:do\s+not|don'?t)\s+(?:mark|grade|check))\s+((?:questions?|qs?\.?|q)\s*\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?(?:\s*(?:,|and|&)\s*(?:(?:questions?|qs?\.?|q)\s*)?\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?)*)\b/i
  );
  if (excludeQMatch && !/\bexcept\s+(?:for\s+)?the\s+first\s+part\b/i.test(text)) {
    const rawTokens = excludeQMatch[1].match(/\d{1,3}(?:\s*\(?[a-z]{1,2}\)?)?/gi) || [];
    const baseNums: number[] = [];
    const subIds: string[] = [];
    const labelParts: string[] = [];
    for (const tok of rawTokens) {
      const subNorm = normalizeSubQuestionToken(tok);
      if (subNorm) {
        subIds.push(subNorm);
        labelParts.push(`Q${subNorm}`);
      } else {
        const n = parseInt(tok, 10);
        if (n >= 1 && n <= 200) {
          baseNums.push(n);
          labelParts.push(`Q${n}`);
        }
      }
    }
    const uniqueBases = [...new Set(baseNums)].sort((a, b) => a - b);
    const uniqueSubs = [...new Set(subIds)].sort();
    if (uniqueBases.length > 0 || uniqueSubs.length > 0) {
      return {
        type: 'questions',
        ...(uniqueBases.length > 0 ? { excludedQuestionNumbers: new Set(uniqueBases) } : {}),
        ...(uniqueSubs.length > 0 ? { excludedSubQuestionIds: new Set(uniqueSubs) } : {}),
        label: `Excluding ${Array.from(new Set(labelParts)).join(', ')}`
      };
    }
  }

  // 8. Attempted / Answered / Handwritten questions only (when explicitly asking to mark/grade only attempted/answered/handwritten work)
  const attemptedOnlyMatch =
    /^(?:please\s+)?(?:only\s+|just\s+)?(?:attempted|answered|completed)\s*(?:questions?|parts?|pages?|work)?\s*(?:only)?$/i.test(text) ||
    /\b(?:attempted|answered|completed)\s+(?:questions?\s+|parts?\s+|pages?\s+|work\s+)?only\b/i.test(text) ||
    /\b(?:only|just)\s+(?:the\s+)?(?:attempted|answered|completed)\s+(?:questions?|parts?|pages?|work)\b/i.test(text) ||
    /\b(?:(?:only|just)\s+(?:mark|grade)|(?:mark|grade)\s+(?:only|just))\s+(?:the\s+)?(?:attempted|answered|completed|hand\s*written|my\s+answers?|what\s+i\s+(?:did|wrote|answered))\b/i.test(text) ||
    /\b(?:mark|grade)\s+(?:attempted|answered|completed|hand\s*written)\s+(?:questions?\s+|pages?\s+|work\s+)?only\b/i.test(text) ||
    /\b(?:skip|ignore|exclude|don'?t\s+(?:mark|grade))\s+(?:any\s+|all\s+|the\s+)?(?:blank|unattempted|unanswered|skipped|empty)\s+(?:questions?|pages?)\b/i.test(text);
  if (attemptedOnlyMatch) {
    return {
      type: 'attempted_only',
      label: 'Attempted Questions Only'
    };
  }

  return null;
}

export function isPageInScope(oneBasedPage: number, scope: MarkingScope): boolean {
  if (scope.type !== 'pages') return true;
  if (scope.pageNumbers && scope.pageNumbers.size > 0) {
    return scope.pageNumbers.has(oneBasedPage);
  }
  if (scope.minPage !== undefined && oneBasedPage < scope.minPage) return false;
  if (scope.maxPage !== undefined && oneBasedPage > scope.maxPage) return false;
  return true;
}

export function isQuestionInScope(questionNumber: string | number | undefined, scope: MarkingScope): boolean {
  const baseNum = extractBaseQuestionNum(questionNumber);
  const subNorm = normalizeSubQuestionToken(questionNumber);
  if (scope.excludedSubQuestionIds && scope.excludedSubQuestionIds.size > 0 && subNorm) {
    if (scope.excludedSubQuestionIds.has(subNorm)) return false;
  }
  if (scope.excludedQuestionNumbers && scope.excludedQuestionNumbers.size > 0 && baseNum !== null) {
    if (scope.excludedQuestionNumbers.has(baseNum)) return false;
  }
  if (scope.type !== 'questions') return true;
  if (baseNum === null) return false;
  const hasBaseInclude = Boolean(scope.questionNumbers && scope.questionNumbers.size > 0);
  const hasSubInclude = Boolean(scope.subQuestionIds && scope.subQuestionIds.size > 0);
  if (hasBaseInclude || hasSubInclude) {
    if (hasSubInclude && subNorm && scope.subQuestionIds!.has(subNorm)) return true;
    if (hasBaseInclude && scope.questionNumbers!.has(baseNum)) return true;
    return false;
  }
  if (scope.minQuestion !== undefined && baseNum < scope.minQuestion) return false;
  if (scope.maxQuestion !== undefined && baseNum > scope.maxQuestion) return false;
  return true;
}

export function hasValidMappedQuestions(result: any): boolean {
  if (!result) return false;
  if (Array.isArray(result.questions) && result.questions.some((q: any) => extractBaseQuestionNum(q?.questionNumber) !== null)) {
    return true;
  }
  return false;
}

function questionHasStudentWork(q: any): boolean {
  if (!q) return false;
  if (q.hasStudentDrawing === true) return true;
  if (typeof q.studentWork === 'string' && q.studentWork.trim().length > 0) return true;
  if (Array.isArray(q.studentWorkLines) && q.studentWorkLines.some((l: any) => {
    const t = (l?.text ?? l?.t ?? '').trim();
    return t.length > 0;
  })) return true;
  if (Array.isArray(q.subQuestions) && q.subQuestions.some((sq: any) => questionHasStudentWork(sq))) {
    return true;
  }
  return false;
}

/**
 * Applies explicit user scope filtering and unscoped blank-question-page preservation
 * to classification results before meta-page collection.
 *
 * Rules:
 * 1. If explicit user scope is present:
 *    - Exclude pages/questions outside the scope (reclassify to 'metadata', mark `_excludedByScope = true`).
 *    - In-scope blank question pages when student work exists stay in Marking Mode.
 * 2. If NO explicit user scope is present:
 *    - If 100% of the paper is blank (`hasAnyStudentWork === false`): do nothing so `All question-only` routing is preserved.
 *    - If student work exists (`hasAnyStudentWork === true` and not ejectedPureReferenceFiles):
 *      NEVER reclassify a page to 'metadata' (or add to [PIPELINE-META]) if the Mapper assigned valid question number(s) to it.
 *      Promote blank question pages to `questionAnswer` (tagged `_isBlankQuestionPage = true` and `q.isUnattempted = true`)
 *      so they enter Marking Mode (and short-circuit to 0/max) and the denominator reflects the full exam.
 *      Only blank pages with NO mapped questions are reclassified to 'metadata'.
 */
export function applyScopeAndBlankPageHandling(params: {
  allClassificationResults: Array<{ pageIndex: number; result: any }>;
  markingScope: MarkingScope | null;
  hasAnyStudentWork: boolean;
  ejectedPureReferenceFiles: boolean;
}): {
  excludedPageIndices: number[];
  preservedBlankQuestionPageIndices: number[];
} {
  const { allClassificationResults, markingScope, hasAnyStudentWork, ejectedPureReferenceFiles } = params;
  const excludedPageIndices: number[] = [];
  const preservedBlankQuestionPageIndices: number[] = [];

  // 1. Apply explicit user scope filtering first (before meta-page filtering)
  if (markingScope) {
    for (const item of allClassificationResults) {
      if (!item.result) continue;
      const oneBasedPage = item.pageIndex + 1;

      if (markingScope.type === 'pages') {
        if (!isPageInScope(oneBasedPage, markingScope)) {
          const existingQs = Array.isArray(item.result.questions)
            ? item.result.questions.map((q: any) => String(q.questionNumber || '')).filter(Boolean)
            : [];
          if (existingQs.length > 0) {
            item.result.mapperHints = [...new Set([...(item.result.mapperHints || []), ...existingQs])];
          }
          item.result._excludedByScope = true;
          item.result.category = 'metadata';
          item.result.questions = [];
          excludedPageIndices.push(item.pageIndex);
          continue;
        }
      } else if (markingScope.type === 'questions') {
        if (Array.isArray(item.result.questions) && item.result.questions.length > 0) {
          const kept = item.result.questions.filter((q: any) => isQuestionInScope(q.questionNumber, markingScope));
          if (kept.length === 0) {
            const existingQs = item.result.questions.map((q: any) => String(q.questionNumber || '')).filter(Boolean);
            item.result.mapperHints = [...new Set([...(item.result.mapperHints || []), ...existingQs])];
            item.result._excludedByScope = true;
            item.result.category = 'metadata';
            item.result.questions = [];
            excludedPageIndices.push(item.pageIndex);
            continue;
          } else if (kept.length !== item.result.questions.length) {
            item.result.questions = kept;
          }
        }
      }

      // Scoped Marking Rule: When ANY markingScope is active (pages, questions, or attempted_only)
      // and the paper has student work, ONLY include attempted/marked questions in the denominator
      // and NEVER produce "Not attempted" annotations on blank questions or blank pages.
      if (hasAnyStudentWork) {
        if (item.result.category === 'questionOnly' || item.result._isBlankMappedPage) {
          const existingQs = Array.isArray(item.result.questions)
            ? item.result.questions.map((q: any) => String(q.questionNumber || '')).filter(Boolean)
            : [];
          if (existingQs.length > 0) {
            item.result.mapperHints = [...new Set([...(item.result.mapperHints || []), ...existingQs])];
          }
          item.result._excludedByScope = true;
          item.result.category = 'metadata';
          item.result.questions = [];
          if (!excludedPageIndices.includes(item.pageIndex)) {
            excludedPageIndices.push(item.pageIndex);
          }
          continue;
        }

        if (Array.isArray(item.result.questions) && item.result.questions.length > 0) {
          const hasAnyExplicitStudentWorkField = item.result.questions.some(
            (q: any) =>
              q?.studentWork !== undefined ||
              Array.isArray(q?.studentWorkLines) ||
              q?.hasStudentDrawing !== undefined ||
              (Array.isArray(q?.subQuestions) && q.subQuestions.length > 0)
          );
          const attemptedQuestions = item.result.questions.filter(
            (q: any) => !q?.isUnattempted && (questionHasStudentWork(q) || (!hasAnyExplicitStudentWorkField && item.result.category === 'questionAnswer'))
          );
          if (attemptedQuestions.length === 0) {
            const existingQs = item.result.questions.map((q: any) => String(q.questionNumber || '')).filter(Boolean);
            if (existingQs.length > 0) {
              item.result.mapperHints = [...new Set([...(item.result.mapperHints || []), ...existingQs])];
            }
            item.result._excludedByScope = true;
            item.result.category = 'metadata';
            item.result.questions = [];
            if (!excludedPageIndices.includes(item.pageIndex)) {
              excludedPageIndices.push(item.pageIndex);
            }
          } else if (attemptedQuestions.length !== item.result.questions.length) {
            item.result.questions = attemptedQuestions;
          }
        }
      }
    }
  }

  // 2. Non-Scoped Marking Rule: When NO markingScope is active and student work exists,
  // preserve blank question pages in Marking Mode so the denominator reflects the full exam
  // and blank questions display a neutral "Not attempted (0/max)" pill.
  // (When 100% of the uploaded paper is blank, hasAnyStudentWork is false -> preserve All question-only routing!)
  if (!markingScope && hasAnyStudentWork && !ejectedPureReferenceFiles) {
    for (const item of allClassificationResults) {
      if (!item.result || item.result._excludedByScope) continue;
      if (item.result.category === 'questionOnly') {
        if (hasValidMappedQuestions(item.result)) {
          // Keep in Marking Mode — NEVER add to [PIPELINE-META]
          item.result.category = 'questionAnswer';
          item.result._isBlankQuestionPage = true;
          if (Array.isArray(item.result.questions)) {
            item.result.questions.forEach((q: any) => {
              if (!questionHasStudentWork(q)) {
                q.isUnattempted = true;
              }
            });
          }
          preservedBlankQuestionPageIndices.push(item.pageIndex);
        } else {
          // Pure filler/blank page with no mapped question numbers -> safe to reclassify as metadata
          item.result.category = 'metadata';
          item.result.questions = [];
        }
      }
    }
  }

  return { excludedPageIndices, preservedBlankQuestionPageIndices };
}

export interface UploadIntentGeometrySummary {
  totalPages: number;
  handwrittenPageCount: number;
  handwrittenOneBasedPages: number[];
  acceptableQualityPageCount: number;
  detectedSubjectName: string;
  paperCodeHint?: string;
  examBoardHint?: string;
  fileNames: string[];
  hasUploadedMarkingScheme: boolean;
  requiresExternalMarkingScheme: boolean;
}

export interface UserInstructionProfile {
  strictness?: 'strict' | 'standard' | 'lenient';
  focusAreas?: string[];
  responseLanguage?: string;
  detailLevel?: 'concise' | 'detailed' | 'step_by_step' | 'hints_only';
  ignoreTeacherMarkings?: boolean;
  customRubricText?: string;
  sanitizedRawInstruction?: string;
  gradingInstructions?: string;
  pastedReferenceMaterial?: string;
  requestedExamBoard?: string;
  _fromLlmIntent?: boolean;
  scope: MarkingScope | null;
}

export interface UploadInstructionIntentResult {
  action: 'PAUSE_FOR_CHECK' | 'MARK_NOW';
  checkType?: 'HANDWRITING_READABILITY' | 'FILE_CONFIRMATION' | 'GENERAL_QUESTION' | null;
  checkReply?: string;
  containsTypedAnswer?: boolean;
  scope: MarkingScope | null;
  profile?: UserInstructionProfile;
}

const KNOWN_LANGUAGE_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(simplified\s+chinese|traditional\s+chinese|chinese|mandarin|cantonese)\b/i, label: 'Chinese' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(spanish|español)\b/i, label: 'Spanish' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(french|français)\b/i, label: 'French' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(german|deutsch)\b/i, label: 'German' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(arabic)\b/i, label: 'Arabic' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(japanese)\b/i, label: 'Japanese' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(korean)\b/i, label: 'Korean' },
  { regex: /\b(?:in|using|translate\s+to|reply\s+in|explain\s+in|feedback\s+in)\s+(hindi|urdu|malay|portuguese|italian|welsh|polish)\b/i, label: '' },
  { regex: /(?:^|\s)(chinese|mandarin|cantonese)\s*(?:please|pls)?\b|中文|普通话|粵語|廣東話/i, label: 'Chinese' },
  { regex: /\b(?:en\s+español|spanish\s+please)\b/i, label: 'Spanish' },
  { regex: /\b(?:en\s+français|french\s+please)\b/i, label: 'French' },
  { regex: /\b(?:auf\s+deutsch|german\s+please)\b/i, label: 'German' },
];

/**
 * Deterministically extracts structured user instruction preferences from `customText`
 * (strictness, language, detail level, ignoring teacher ink, focus areas, pasted rubric text).
 * Zero LLM cost and safe to call anywhere (marking, remark, verifier, summary, question mode).
 */
export function extractDeterministicInstructionProfile(customText?: string): Partial<UserInstructionProfile> {
  const raw = String(customText || '').trim();
  if (!raw || raw.length < 3 || SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(raw)) {
    return {};
  }

  const profile: Partial<UserInstructionProfile> = {};

  // 1. Strictness
  if (/\b(?:strict(?:ly)?|harsh(?:ly)?|tough(?:ly)?|no\s+benefit\s+of\s+the\s+doubt|zero\s+leniency|very\s+rigorous|exam[- ]board\s+strict)\b/i.test(raw)) {
    profile.strictness = 'strict';
  } else if (/\b(?:lenient(?:ly)?|generous(?:ly)?|encouraging(?:ly)?|soft(?:ly)?|be\s+kind)\b/i.test(raw)) {
    profile.strictness = 'lenient';
  }

  // 2. Detail level
  if (/\b(?:hints?\s+only|only\s+(?:give\s+)?hints?|don'?t\s+(?:give|show|reveal|spoil)\s+(?:the\s+)?(?:final\s+)?answer|no\s+spoilers?)\b/i.test(raw)) {
    profile.detailLevel = 'hints_only';
  } else if (/\b(?:step[\s-]by[\s-]step|show\s+(?:all|every)\s+steps?|break\s+(?:it\s+)?down\s+step)\b/i.test(raw)) {
    profile.detailLevel = 'step_by_step';
  } else if (/\b(?:detailed|thorough|in[\s-]depth|comprehensive|full\s+explanation|explain\s+in\s+detail|lots\s+of\s+detail)\b/i.test(raw)) {
    profile.detailLevel = 'detailed';
  } else if (/\b(?:concise|brief(?:ly)?|short(?:\s+feedback|\s+only)?|quick\s+summary|keep\s+it\s+short)\b/i.test(raw)) {
    profile.detailLevel = 'concise';
  }

  // 3. Response language
  for (const { regex, label } of KNOWN_LANGUAGE_PATTERNS) {
    const m = raw.match(regex);
    if (m) {
      const lang = label || (m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase());
      profile.responseLanguage = lang;
      break;
    }
  }

  // 4. Ignore teacher ink / prior markings
  if (/\b(?:ignore|disregard|don'?t\s+(?:look\s+at|use|copy|read))\s+(?:(?:the|any|all|existing|previous|prior|handwritten)\s+)*(?:(?:red|green|blue)\s+(?:and\s+(?:red|green|blue)\s+)?)?(?:teacher(?:'?s)?|tutor(?:'?s)?|grader(?:'?s)?)?\s*(?:marks?|markings?|comments?|notes?|ticks?|crosses?|annotations?|ink|corrections?|feedback)\b/i.test(raw)) {
    profile.ignoreTeacherMarkings = true;
  }

  // 5. Focus areas (strip pasted extract/source/passage blocks first so prose like "1 million units" never triggers Physics "Units accuracy")
  const rawForFocusAreas = raw
    .replace(/\b(?:extract|source|passage)\s+[A-Z0-9]\b[\s\S]*/i, '')
    .replace(/\bunit\s*\d+[a-z]?\b/gi, '');
  const focusAreas: string[] = [];
  if (
    /\b(?:check|penali[sz]e|strict(?:\s+on)?|focus(?:\s+on)?|pay\s+attention\s+to|watch(?:\s+for)?|verify|include|missing|correct|wrong|proper|si|accuracy\s+(?:of|on))\s+(?:the\s+|my\s+)?units?\b|\bunits?\s+(?:accuracy|conversion|conversions|marks?|errors?|mistakes?|strictly)\b/i.test(
      rawForFocusAreas
    )
  ) {
    focusAreas.push('Units accuracy');
  }
  if (/\b(?:method\s+marks?|working\s+out|show(?:ing)?\s+working)\b/i.test(rawForFocusAreas)) focusAreas.push('Method & working marks');
  if (/\b(?:weakness(?:es)?|mistakes?|errors?|where\s+i\s+lost\s+marks?)\b/i.test(rawForFocusAreas)) focusAreas.push('Weaknesses & mark losses');
  if (/\b(?:spag|spelling|punctuation|grammar)\b/i.test(rawForFocusAreas)) focusAreas.push('SPaG / technical accuracy');
  if (/\b(?:ao[1-6])\b/i.test(rawForFocusAreas)) {
    const aos = Array.from(new Set((rawForFocusAreas.match(/\bAO[1-6]\b/gi) || []).map(a => a.toUpperCase())));
    if (aos.length > 0) focusAreas.push(`Assessment Objectives (${aos.join(', ')})`);
  }
  if (/\b(?:significant\s+figures?|sig\s*figs?|s\.?f\.?|decimal\s+places?|d\.?p\.?|rounding)\b/i.test(rawForFocusAreas)) {
    focusAreas.push('Rounding & significant figures');
  }
  if (focusAreas.length > 0) {
    profile.focusAreas = focusAreas;
  }

  // 6. Pasted text rubric / mark scheme
  const rubricMatch = raw.match(/\b(?:mark(?:ing)?\s*scheme|rubric|grading\s+criteria|answer\s+key)\s*[:\-]\s*([\s\S]{15,})/i);
  if (rubricMatch && rubricMatch[1]?.trim()) {
    profile.customRubricText = rubricMatch[1].trim().slice(0, 2000);
  }

  return profile;
}

export const SYSTEM_GENERATED_CUSTOM_TEXT_REGEX =
  /^(?:Attached Marking Scheme\b|Marking with AI (?:using General Rubric|Mark Scheme)\b|Mark Paper Anyway\b|Retrying upload\b|Grading\s+.*\(\d+\s*pages\)|Start Marking\b|Mark Attempted Questions Only\b|Mark Full Paper\b)/i;

export function isSystemGeneratedCustomText(text?: string): boolean {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  return (
    SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(trimmed) ||
    /^Uploaded\s+(?:document|file|image|pdf)/i.test(trimmed) ||
    /^I have uploaded\s+\d+\s+file/i.test(trimmed)
  );
}

/**
 * Deterministic check for whether the student typed their own answer directly in `customText`
 * (e.g. uploading a printed question sheet and typing "my answer: ... mark /6").
 */
export function hasTypedStudentAnswerInText(customText?: string): boolean {
  if (!customText || typeof customText !== 'string') return false;
  const text = customText.trim();
  if (text.length < 25 || SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(text)) return false;

  // Explicit answer marker followed by substantive student response (>= 15 chars)
  const hasExplicitAnswerMarker =
    /\b(?:my\s+an(?:swer|wser|ser)|here(?:'s|\s+is)\s+my\s+an(?:swer|wser|ser)|student\s+answer|my\s+response|my\s+attempt|answer\s*:)\s*[:\-]?\s*\S.{14,}/is.test(text);
  if (hasExplicitAnswerMarker) return true;

  // Explicit essay/paragraph response section label (e.g. "Paragraph Response", "Essay Response")
  const hasLabeledWrittenResponse =
    text.length >= 120 &&
    /\b(?:paragraph\s+response|essay\s+response|student(?:'s)?\s+(?:response|paragraph|essay|answer))\b/i.test(text) &&
    !extractPastedQuestionPromptFromCustomText(text);
  if (hasLabeledWrittenResponse) return true;

  // Substantive typed response (>= 60 chars / >= 12 words) asking to mark/check if points are right,
  // without asking about handwriting/scan readability.
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const asksToGradeOrCheckCorrectness =
    /\b(?:mark\s*(?:\/\s*\d+|out\s+of\s+\d+|this|my|it)|grade\s*(?:this|my|it)|out\s+of\s+\d+|\/\s*\d+|(?:see|check|tell\s+me)\s+if\s+(?:they(?:'?re)?|it(?:'?s)?|this|these|my\s+points?)\s+(?:are|is)\s+(?:right|correct)|how\s+many\s+marks)\b/i.test(text);
  const mentionsHandwritingOrReadability =
    /\b(?:hand\s*writing|hand\s*written|blurry|readable|legible|can\s+(?:you|u)\s+(?:see|read))\b/i.test(text);

  return text.length >= 60 && wordCount >= 12 && asksToGradeOrCheckCorrectness && !mentionsHandwritingOrReadability;
}

/**
 * Deterministic cue guard required before allowing LLM `PAUSE_FOR_CHECK` to halt marking.
 * Prevents false positives when a student asks to mark their work ("mark /6 i just wanna see if theyre right")
 * without ever asking about handwriting visibility, file clarity, or waiting before marking.
 */
export function hasExplicitPreCheckCue(customText?: string): boolean {
  if (!customText || typeof customText !== 'string') return false;
  const text = customText.trim();
  if (text.length < 3 || SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(text)) return false;
  if (isDeterministicPreCheckPauseIntent(text)) return true;

  return /\b(?:hand\s*writing|hand\s*written|readable|legible|blurry|clear\s+enough|can\s+(?:you|u)\s+(?:see|read)|confirm\s+(?:if|that|whether)\s+(?:you|u)|wait\s+before|don'?t\s+(?:mark|grade)|do\s+not\s+(?:mark|grade)|not\s+(?:mark|grade)\s+yet|pause\s+marking|before\s+(?:you\s+)?(?:mark|grade)|first\s+(?:confirm|check|let\s+me\s+know|tell\s+me)|(?:will|gonna|going\s+to)\s+(?:send|upload|attach)\s+(?:the\s+)?(?:mark(?:ing)?\s*scheme|ms))\b/i.test(text);
}

/**
 * Deterministic check for whether a student's upload instruction is asking to
 * check/confirm handwriting readability or file visibility BEFORE marking (or asking NOT to mark yet).
 */
export function isDeterministicPreCheckPauseIntent(customText?: string): boolean {
  if (!customText || typeof customText !== 'string') return false;
  const text = customText.trim();
  if (text.length < 3 || SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(text)) return false;

  // 1. "check hand written only", "check handwriting only", "just check my handwriting", "confirm if you can see the handwriting"
  const checkHandwritingOnly =
    /\b(?:(?:only|just|first)\s+)?(?:check|confirm|verify|see|tell\s+me)\s+(?:if\s+(?:you|u)\s+can\s+(?:see|read)\s+)?(?:the\s+|my\s+)?(?:hand\s*writing|hand\s*written|writing|file|scan|upload)(?:\s+only|\s+first)?\b/i.test(text) &&
    !/\b(?:and\s+(?:then\s+)?(?:mark|grade)|mark\s+(?:my\s+|the\s+)?(?:answers?|questions?|work|paper))\b/i.test(text);

  // 2. "first confirm if u can see the handwriting", "I will send the mark scheme after/first confirm..."
  const waitBeforeMarking =
    /\b(?:first\s+(?:confirm|check|let\s+me\s+know|tell\s+me)|(?:will|gonna|going\s+to)\s+(?:send|upload|attach)\s+(?:the\s+)?(?:mark(?:ing)?\s*scheme|ms)\s+but\s+first)\b/i.test(text) ||
    /\b(?:(?:do\s+not|don'?t)\s+(?:mark|grade)(?:\s+it|\s+this|\s+yet)?|wait\s+before\s+marking|pause\s+marking|no\s+marking\s+yet)\b/i.test(text) ||
    /\bcan\s+(?:you|u)\s+(?:see|read)\s+(?:the\s+|my\s+)?(?:hand\s*writing|hand\s*written|writing)\b/i.test(text);

  return checkHandwritingOnly || waitBeforeMarking;
}

export function buildDeterministicPreCheckReply(
  summary: UploadIntentGeometrySummary
): string {
  const fileLabel = summary.fileNames.length > 0
    ? summary.fileNames.map(f => `"${f}"`).join(', ')
    : 'your uploaded document';
  const pageCountLabel = `${summary.totalPages} page${summary.totalPages === 1 ? '' : 's'}`;
  const paperInfoParts = [
    summary.examBoardHint,
    summary.detectedSubjectName,
    summary.paperCodeHint ? `(${summary.paperCodeHint})` : ''
  ].filter(Boolean);
  const paperDesc = paperInfoParts.length > 0 ? paperInfoParts.join(' ') : 'Academic Exam Paper';

  let handwritingLine = '';
  if (summary.handwrittenPageCount > 0) {
    const samplePages = summary.handwrittenOneBasedPages.slice(0, 12).join(', ');
    const moreSuffix = summary.handwrittenOneBasedPages.length > 12 ? ', ...' : '';
    handwritingLine = `✅ **Handwriting & Readability:** Yes! Your handwriting is **clear and readable** across **${summary.handwrittenPageCount} of ${summary.totalPages} page${summary.totalPages === 1 ? '' : 's'}** (Page${summary.handwrittenOneBasedPages.length === 1 ? '' : 's'} ${samplePages}${moreSuffix}).`;
  } else {
    handwritingLine = `ℹ️ **Handwriting Check:** I can clearly read the printed questions across all **${pageCountLabel}**, though I did not detect handwritten student answers on the pages.`;
  }

  const nextStepLine = summary.requiresExternalMarkingScheme && !summary.hasUploadedMarkingScheme
    ? `📋 **Next Step (${summary.detectedSubjectName}):** I have paused marking as requested (no pages or credits were used). Whenever you're ready, click **Attach Marking Scheme** below to grade against your official mark scheme, or click **Mark with AI (General Mark Scheme)** to grade right away!`
    : `⏸️ **Marking Paused:** I have checked your file without starting the grading process yet (no credits were deducted). Whenever you're ready, choose how you'd like to mark your paper below:`;

  return (
    `🔍 **File & Handwriting Check Complete** (${fileLabel} — ${pageCountLabel})\n\n` +
    `- **Detected Paper:** ${paperDesc}\n` +
    `- ${handwritingLine}\n\n` +
    `${nextStepLine}`
  );
}

/**
 * Interprets the user's upload instruction (`customText`) using a fast structured LLM call
 * (`gemini-3.5-flash-lite` via phase='preFlight') combined with deterministic regex safeguards.
 *
 * Returns:
 * - `action: 'PAUSE_FOR_CHECK'` when the user asks to check handwriting readability / confirm file visibility / not mark yet
 * - `action: 'MARK_NOW'` with optional `scope` (`pages`, `questions` including `excludedQuestionNumbers`, or `attempted_only`)
 */
export async function resolveUploadInstructionIntent(params: {
  customText?: string;
  geometrySummary: UploadIntentGeometrySummary;
  bypassPreCheckPause?: boolean;
  tracker?: any;
}): Promise<UploadInstructionIntentResult> {
  const { customText, geometrySummary, bypassPreCheckPause, tracker } = params;
  if (!customText || typeof customText !== 'string') {
    return { action: 'MARK_NOW', scope: null };
  }
  const trimmed = customText.trim();
  if (trimmed.length < 3 || SYSTEM_GENERATED_CUSTOM_TEXT_REGEX.test(trimmed)) {
    return { action: 'MARK_NOW', scope: parseMarkingScope(trimmed) };
  }

  const deterministicScope = parseMarkingScope(trimmed);
  const deterministicProfile = extractDeterministicInstructionProfile(trimmed);
  const deterministicTypedAnswer = hasTypedStudentAnswerInText(trimmed);
  const deterministicPreCheck = !bypassPreCheckPause && !deterministicTypedAnswer && isDeterministicPreCheckPauseIntent(trimmed);
  const hasPreCheckCue = !deterministicTypedAnswer && hasExplicitPreCheckCue(trimmed);

  // If deterministic regex already matched a pure numeric scope (e.g. "only mark pages 1-8", "mark Q1-Q5")
  // and there is no conversational pre-check cue or typed student answer, return immediately in 0ms!
  if (
    deterministicScope &&
    !deterministicPreCheck &&
    !deterministicTypedAnswer &&
    trimmed.split(/\s+/).length <= 8 &&
    !/\b(?:hand\s*writing|hand\s*written|confirm|see|read|skip|except|haven'?t\s+learnt|wait)\b/i.test(trimmed)
  ) {
    return {
      action: 'MARK_NOW',
      containsTypedAnswer: false,
      scope: deterministicScope,
      profile: {
        ...deterministicProfile,
        sanitizedRawInstruction: trimmed,
        scope: deterministicScope
      }
    };
  }

  try {
    const { ModelProvider } = await import('../../utils/ModelProvider.js');
    const systemPrompt =
      `You are an intent classifier for an AI Exam Marking system. ` +
      `Analyze the student's upload instruction along with the uploaded document's pre-flight summary, and output ONLY valid JSON matching this schema:\n` +
      `{\n` +
      `  "action": "PAUSE_FOR_CHECK" | "MARK_NOW",\n` +
      `  "checkType": "HANDWRITING_READABILITY" | "FILE_CONFIRMATION" | "GENERAL_QUESTION" | null,\n` +
      `  "checkReply": "string (only when action is PAUSE_FOR_CHECK)",\n` +
      `  "containsTypedAnswer": true | false,\n` +
      `  "scopeMode": "FULL_PAPER" | "ATTEMPTED_ONLY" | "SPECIFIC_PAGES" | "SPECIFIC_QUESTIONS",\n` +
      `  "includePages": [number],\n` +
      `  "includeQuestions": [number],\n` +
      `  "excludeQuestions": [number],\n` +
      `  "scopeLabel": "string",\n` +
      `  "strictness": "strict" | "standard" | "lenient" | null,\n` +
      `  "detailLevel": "concise" | "detailed" | "step_by_step" | "hints_only" | null,\n` +
      `  "responseLanguage": "string | null",\n` +
      `  "ignoreTeacherMarkings": true | false,\n` +
      `  "focusAreas": ["string"],\n` +
      `  "hasPastedRubric": true | false,\n` +
      `  "gradingInstructions": "string | null",\n` +
      `  "hasPastedReferenceMaterial": true | false,\n` +
      `  "requestedExamBoard": "string | null"\n` +
      `}\n\n` +
      `RULES:\n` +
      `1. Set "containsTypedAnswer": true ONLY if the student typed their own answer/explanation/working directly in the Student Instruction text (e.g. "my answer: ...", or a typed response they want graded), rather than only giving instructions about an uploaded script. Set "containsTypedAnswer": false if the text is ONLY a pasted exam question or prompt (e.g. "How does the writer present...", "In your answer, you should write about...", "(Total for Question 1 = 30 marks)") without the student's own written answer.\n` +
      `2. Set "action": "PAUSE_FOR_CHECK" ONLY if the student explicitly asks to:\n` +
      `   - check or confirm if their handwriting is readable/visible (e.g. "check hand written only", "confirm if u can see the handwriting", "is my writing clear?"), OR\n` +
      `   - wait before marking because they will send the mark scheme next, OR\n` +
      `   - explicitly tells you NOT to mark/grade yet.\n` +
      `   NEVER set "action": "PAUSE_FOR_CHECK" if the student typed their own answer in the text, or explicitly asks to mark/grade their work (e.g. "mark /6", "grade this", "see if they're right"), or did NOT ask about handwriting readability/visibility/waiting — even when 0 handwritten pages were detected on the uploaded image.\n` +
      `3. Set "action": "MARK_NOW" if the student wants you to mark/grade their work now.\n` +
      `   - If they ask to mark ONLY the questions/parts they attempted/answered/handwrote, OR say they skipped part of a question (e.g. "only mark the questions I answered", "grade attempted questions only", "skip blank questions", "I skipped question 5 except for the first part"), set "scopeMode": "ATTEMPTED_ONLY" (do NOT put Q5 in "excludeQuestions" if they answered part of Q5 — ATTEMPTED_ONLY will grade the attempted part and automatically exclude the skipped parts!).\n` +
      `   - If they ask to mark specific questions or skip/exclude an ENTIRE question (e.g. "mark Q1 to Q4", "skip all of question 5"), set "scopeMode": "SPECIFIC_QUESTIONS" and populate "includeQuestions" or "excludeQuestions".\n` +
      `   - If they ask to mark specific pages (e.g. "mark pages 1-8"), set "scopeMode": "SPECIFIC_PAGES" and populate "includePages".\n` +
      `   - Otherwise set "scopeMode": "FULL_PAPER".\n` +
      `4. When "action" is "PAUSE_FOR_CHECK", write a warm, concise "checkReply" in Markdown that directly answers their question using the provided Document Pre-Flight Facts (confirming the exact number of pages with readable handwriting, the detected subject/paper code, that marking is paused with 0 credits used, and inviting them to click the button below when ready).\n` +
      `5. Set "strictness", "detailLevel", and "responseLanguage" to null unless the student EXPLICITLY requests them. Do NOT infer "detailed" from generic marking requests like "please correct this", "mark this", or "give me the final mark". Set "responseLanguage" to null when the student simply writes in English without explicitly requesting a specific output language (only set "responseLanguage" if the student explicitly asks to respond in a named language or writes their instruction in a non-English language).\n` +
      `6. NEVER extract "focusAreas" from words inside pasted case-study extracts, articles, or source passages (e.g., "1 million units" in a business extract is NOT "Units accuracy"). Put ONLY the student's actual marking instructions in "gradingInstructions", set "hasPastedReferenceMaterial": true when extracts/sources/passages are pasted, and set "requestedExamBoard" when the student names an exam board (e.g., "Pearson Edexcel", "AQA", "OCR").`;

    const userPrompt =
      `Student Instruction: "${trimmed}"\n\n` +
      `Document Pre-Flight Facts:\n` +
      `- File(s): ${geometrySummary.fileNames.join(', ') || 'Uploaded Document'}\n` +
      `- Total Pages: ${geometrySummary.totalPages}\n` +
      `- Pages with Readable Handwriting Detected: ${geometrySummary.handwrittenPageCount} of ${geometrySummary.totalPages} (Pages: ${geometrySummary.handwrittenOneBasedPages.join(', ') || 'none'})\n` +
      `- Detected Subject: ${geometrySummary.detectedSubjectName}${geometrySummary.paperCodeHint ? ` (${geometrySummary.paperCodeHint})` : ''}\n` +
      `- Has Mark Scheme Attached: ${geometrySummary.hasUploadedMarkingScheme}\n` +
      `- Requires External Mark Scheme: ${geometrySummary.requiresExternalMarkingScheme}`;

    const llmRes = await ModelProvider.callGeminiText(
      systemPrompt,
      userPrompt,
      'fast',
      true,
      tracker,
      'preFlight'
    );

    const cleanJson = (llmRes.content || '').trim().replace(/^```json\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleanJson);
    const isPurePastedQuestionPrompt =
      !deterministicTypedAnswer && Boolean(extractPastedQuestionPromptFromCustomText(trimmed));
    const containsTypedAnswer =
      deterministicTypedAnswer || (!isPurePastedQuestionPrompt && parsed?.containsTypedAnswer === true);

    if (
      !bypassPreCheckPause &&
      !containsTypedAnswer &&
      (deterministicPreCheck || (parsed?.action === 'PAUSE_FOR_CHECK' && hasPreCheckCue))
    ) {
      const reply = (typeof parsed?.checkReply === 'string' && parsed.checkReply.trim().length >= 20)
        ? parsed.checkReply.trim()
        : buildDeterministicPreCheckReply(geometrySummary);
      return {
        action: 'PAUSE_FOR_CHECK',
        checkType: parsed?.checkType || 'HANDWRITING_READABILITY',
        checkReply: reply,
        containsTypedAnswer: false,
        scope: deterministicScope
      };
    }

    // Build MarkingScope from LLM response (falling back to deterministicScope)
    let llmScope: MarkingScope | null = null;
    const scopeMode = String(parsed?.scopeMode || '').toUpperCase();
    const includePages: number[] = Array.isArray(parsed?.includePages)
      ? parsed.includePages.map((v: unknown) => Number(v)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 200)
      : [];
    const includeQuestions: number[] = Array.isArray(parsed?.includeQuestions)
      ? parsed.includeQuestions.map((v: unknown) => Number(v)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 200)
      : [];
    const excludeQuestions: number[] = Array.isArray(parsed?.excludeQuestions)
      ? parsed.excludeQuestions.map((v: unknown) => Number(v)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 200)
      : [];

    if (scopeMode === 'ATTEMPTED_ONLY') {
      llmScope = {
        type: 'attempted_only',
        ...(excludeQuestions.length > 0 ? { excludedQuestionNumbers: new Set(excludeQuestions) } : {}),
        label: parsed?.scopeLabel || 'Attempted Questions Only'
      };
    } else if (scopeMode === 'SPECIFIC_PAGES' && includePages.length > 0) {
      const sorted = [...new Set(includePages)].sort((a, b) => a - b);
      const isContiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1);
      llmScope = {
        type: 'pages',
        ...(isContiguous
          ? { minPage: sorted[0], maxPage: sorted[sorted.length - 1] }
          : { pageNumbers: new Set(sorted) }),
        label: parsed?.scopeLabel || (sorted.length === 1 ? `Page ${sorted[0]}` : `Pages ${sorted[0]}–${sorted[sorted.length - 1]}`)
      };
    } else if (scopeMode === 'SPECIFIC_QUESTIONS' && (includeQuestions.length > 0 || excludeQuestions.length > 0)) {
      const sortedInc = [...new Set(includeQuestions)].sort((a, b) => a - b);
      const sortedExc = [...new Set(excludeQuestions)].sort((a, b) => a - b);
      llmScope = {
        type: 'questions',
        ...(sortedInc.length > 0 ? { questionNumbers: new Set(sortedInc) } : {}),
        ...(sortedExc.length > 0 ? { excludedQuestionNumbers: new Set(sortedExc) } : {}),
        label:
          parsed?.scopeLabel ||
          (sortedInc.length > 0
            ? sortedInc.map(n => `Q${n}`).join(', ')
            : `Excluding ${sortedExc.map(n => `Q${n}`).join(', ')}`)
      };
    }

    const finalScope = llmScope || deterministicScope;
    const validStrictness = (v: any): UserInstructionProfile['strictness'] =>
      v === 'strict' || v === 'standard' || v === 'lenient' ? v : undefined;
    const validDetailLevel = (v: any): UserInstructionProfile['detailLevel'] =>
      v === 'concise' || v === 'detailed' || v === 'step_by_step' || v === 'hints_only' ? v : undefined;
    const llmFocusAreas = Array.isArray(parsed?.focusAreas)
      ? parsed.focusAreas.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 6)
      : [];
    const hasLlmFocusAreasField = Array.isArray(parsed?.focusAreas);
    // Trust the LLM's semantic focusAreas directly instead of union-merging regex guesses on top
    const finalFocusAreas = hasLlmFocusAreasField
      ? llmFocusAreas
      : (deterministicProfile.focusAreas || []);
    const gradingInstructions =
      typeof parsed?.gradingInstructions === 'string' && parsed.gradingInstructions.trim()
        ? parsed.gradingInstructions.trim()
        : undefined;
    const requestedExamBoard =
      typeof parsed?.requestedExamBoard === 'string' && parsed.requestedExamBoard.trim()
        ? parsed.requestedExamBoard.trim()
        : undefined;
    let pastedReferenceMaterial: string | undefined;
    if (parsed?.hasPastedReferenceMaterial === true) {
      const extractStartMatch = trimmed.match(/\b(?:extract|source|passage)\s+[A-Z0-9]\b[\s\S]*/i);
      if (extractStartMatch) {
        pastedReferenceMaterial = extractStartMatch[0].trim().slice(0, 6000);
      } else if (gradingInstructions && trimmed.length > gradingInstructions.length + 20) {
        pastedReferenceMaterial = trimmed.replace(gradingInstructions, '').trim().slice(0, 6000);
      } else {
        pastedReferenceMaterial = trimmed.slice(0, 6000);
      }
    }
    const llmLangRaw = typeof parsed?.responseLanguage === 'string' && parsed.responseLanguage.trim()
      ? parsed.responseLanguage.trim()
      : undefined;
    const llmLang =
      llmLangRaw && /^english$/i.test(llmLangRaw) && !/\benglish\b/i.test(trimmed)
        ? undefined
        : llmLangRaw;
    const mergedProfile: UserInstructionProfile = {
      ...(deterministicProfile.strictness || validStrictness(parsed?.strictness)
        ? { strictness: deterministicProfile.strictness || validStrictness(parsed?.strictness) }
        : {}),
      ...(deterministicProfile.detailLevel || validDetailLevel(parsed?.detailLevel)
        ? { detailLevel: deterministicProfile.detailLevel || validDetailLevel(parsed?.detailLevel) }
        : {}),
      ...(deterministicProfile.responseLanguage || llmLang
        ? { responseLanguage: deterministicProfile.responseLanguage || llmLang }
        : {}),
      ...(deterministicProfile.ignoreTeacherMarkings || parsed?.ignoreTeacherMarkings === true
        ? { ignoreTeacherMarkings: true }
        : {}),
      ...(finalFocusAreas.length > 0 ? { focusAreas: finalFocusAreas } : {}),
      ...(gradingInstructions ? { gradingInstructions } : {}),
      ...(pastedReferenceMaterial ? { pastedReferenceMaterial } : {}),
      ...(requestedExamBoard ? { requestedExamBoard } : {}),
      ...(deterministicProfile.customRubricText
        ? { customRubricText: deterministicProfile.customRubricText }
        : parsed?.hasPastedRubric === true
          ? { customRubricText: trimmed.slice(0, 2000) }
          : {}),
      sanitizedRawInstruction: trimmed,
      _fromLlmIntent: true,
      scope: finalScope
    };

    return {
      action: 'MARK_NOW',
      containsTypedAnswer,
      scope: finalScope,
      profile: mergedProfile
    };
  } catch (err) {
    const fallbackProfile: UserInstructionProfile = {
      ...deterministicProfile,
      sanitizedRawInstruction: trimmed,
      scope: deterministicScope
    };
    if (deterministicPreCheck) {
      return {
        action: 'PAUSE_FOR_CHECK',
        checkType: 'HANDWRITING_READABILITY',
        checkReply: buildDeterministicPreCheckReply(geometrySummary),
        containsTypedAnswer: false,
        scope: deterministicScope,
        profile: fallbackProfile
      };
    }
    return {
      action: 'MARK_NOW',
      containsTypedAnswer: deterministicTypedAnswer,
      scope: deterministicScope,
      profile: fallbackProfile
    };
  }
}
