/**
 * Lightweight In-Memory Stem Token Inverted Index
 *
 * Pre-indexes distinctive content tokens (>= 4 chars, stop-words excluded) across cached
 * `fullExamPapers` so Global Search (`!isNarrowSearch`) pre-filters large multi-subject catalogs
 * in < 1ms instead of running full hybrid string similarity over every question of every paper.
 */

const INDEX_STOP_WORDS = new Set([
  'question', 'questions', 'answer', 'answers', 'mark', 'marks', 'total', 'show', 'working',
  'find', 'calculate', 'explain', 'state', 'give', 'write', 'down', 'describe', 'complete',
  'table', 'diagram', 'figure', 'below', 'above', 'following', 'correct', 'value', 'values',
  'each', 'from', 'with', 'that', 'this', 'have', 'which', 'what', 'when', 'where', 'your',
  'using', 'used', 'into', 'than', 'more', 'less', 'most', 'some', 'only', 'both', 'line',
  'lines', 'space', 'provided', 'paper', 'section', 'part', 'parts'
]);

export function tokenizeForStemIndex(text: string): string[] {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/\\[a-z]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 4 && !INDEX_STOP_WORDS.has(tok) && !/^\d+$/.test(tok));
}

export class StemInvertedIndex {
  private tokenToPaperIndices = new Map<string, Set<number>>();
  private indexedPapersRef: any[] | null = null;

  build(papers: any[]): void {
    this.tokenToPaperIndices.clear();
    this.indexedPapersRef = papers;

    papers.forEach((paper, idx) => {
      const questions = paper?.questions || {};
      const qList: any[] = Array.isArray(questions) ? questions : Object.values(questions);
      const chunks: string[] = [];

      for (const q of qList) {
        if (!q) continue;
        chunks.push(q.question_text || q.text || q.question || '');
        const subs = q.sub_questions || q.subQuestions || [];
        if (Array.isArray(subs)) {
          for (const sq of subs) {
            chunks.push(sq?.question_text || sq?.text || sq?.question || '');
          }
        }
      }

      const tokens = new Set(tokenizeForStemIndex(chunks.join(' ')));
      for (const tok of tokens) {
        let bucket = this.tokenToPaperIndices.get(tok);
        if (!bucket) {
          bucket = new Set<number>();
          this.tokenToPaperIndices.set(tok, bucket);
        }
        bucket.add(idx);
      }
    });
  }

  isBuiltFor(papers: any[]): boolean {
    return this.indexedPapersRef === papers && this.tokenToPaperIndices.size > 0;
  }

  clear(): void {
    this.tokenToPaperIndices.clear();
    this.indexedPapersRef = null;
  }

  /**
   * Returns top candidate papers sharing distinctive stem tokens with `queryText`.
   * Safely falls back to the full `pool` if the query has < 3 distinctive tokens (e.g. pure math equations)
   * or if zero token hits occur.
   */
  filterGlobalPool(pool: any[], allPapersRef: any[], queryText: string, maxCandidates: number = 30): any[] {
    if (pool.length <= maxCandidates) return pool;
    const queryTokens = Array.from(new Set(tokenizeForStemIndex(queryText)));
    if (queryTokens.length < 3) return pool;

    if (!this.isBuiltFor(allPapersRef)) {
      this.build(allPapersRef);
    }

    const allowedSet = pool === allPapersRef ? null : new Set(pool);
    const hitScores = new Map<any, number>();

    for (const tok of queryTokens) {
      const paperIdxs = this.tokenToPaperIndices.get(tok);
      if (!paperIdxs || paperIdxs.size === 0) continue;
      // Inverse document frequency weight so rare terms (e.g. "trapezium", "immeasurable", "hexadecimal") weigh higher
      const idfWeight = 1 / Math.log2(2 + paperIdxs.size);
      for (const idx of paperIdxs) {
        const p = allPapersRef[idx];
        if (!p || (allowedSet && !allowedSet.has(p))) continue;
        hitScores.set(p, (hitScores.get(p) || 0) + idfWeight);
      }
    }

    if (hitScores.size === 0) return pool;

    return Array.from(hitScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxCandidates)
      .map(([paper]) => paper);
  }
}
