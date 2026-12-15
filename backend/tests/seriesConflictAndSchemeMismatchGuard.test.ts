import { describe, it, expect } from '@jest/globals';
import {
  extractExamSeriesHint,
  hasSeriesConflict
} from '../services/marking/questionDetectionService.js';
import { stripExamBoilerplateForSimilarity } from '../utils/TextNormalizationUtils.js';
import { SimilarityService } from '../services/marking/SimilarityService.js';
import { MarkingResultParser } from '../services/marking/MarkingResultParser.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import markingSchemeSystemPrompt from '../config/prompts/marking_scheme_system_prompt.js';

describe('Series conflict guard, boilerplate stripping, and scheme-mismatch override', () => {
  describe('extractExamSeriesHint & hasSeriesConflict', () => {
    it('extracts October, January, Summer, November, March, and Oct/Nov series accurately', () => {
      expect(extractExamSeriesHint('October 2024')).toEqual({ year: '2024', season: 'october' });
      expect(extractExamSeriesHint('January 2024')).toEqual({ year: '2024', season: 'january' });
      expect(extractExamSeriesHint('May/June 2023')).toEqual({ year: '2023', season: 'summer' });
      expect(extractExamSeriesHint('Oct/Nov 2024')).toEqual({ year: '2024', season: 'oct_nov' });
      expect(extractExamSeriesHint('Feb/March 2024')).toEqual({ year: '2024', season: 'march' });
    });

    it('flags October 2024 vs January 2024 as a conflict (blocks WEC11/01 cross-series mismatch)', () => {
      expect(hasSeriesConflict('October 2024', 'January 2024')).toBe(true);
      expect(hasSeriesConflict('January 2024', 'October 2024')).toBe(true);
      expect(hasSeriesConflict('October 2024', 'June 2024')).toBe(true);
      expect(hasSeriesConflict('October 2024', 'October 2023')).toBe(true);
    });

    it('allows matching series, compatible Oct/Nov, or missing series info', () => {
      expect(hasSeriesConflict('October 2024', 'October 2024')).toBe(false);
      expect(hasSeriesConflict('October 2024', 'Oct/Nov 2024')).toBe(false);
      expect(hasSeriesConflict('November 2024', 'Oct/Nov 2024')).toBe(false);
      expect(hasSeriesConflict('October 2024', '')).toBe(false);
      expect(hasSeriesConflict(null, 'January 2024')).toBe(false);
    });
  });

  describe('Boilerplate stripping for cross-series Edexcel Economics WEC11/01', () => {
    it('prevents Oct 2024 Q1 (mixed economy) from high-scoring against Jan 2024 Q1 (symmetric information)', () => {
      const octQ1 =
        'Which one of the following combinations best summarises how resources are allocated in a mixed economy? (Total for Question 1 = 1 mark)';
      const janQ1 =
        'Which one of the following is a characteristic of symmetric information? (Total for Question 1 = 1 mark)';

      const strippedOct = stripExamBoilerplateForSimilarity(octQ1);
      const strippedJan = stripExamBoilerplateForSimilarity(janQ1);
      expect(strippedOct.toLowerCase()).not.toContain('total for question');
      expect(strippedOct.toLowerCase()).not.toContain('which one of the following');
      expect(strippedJan.toLowerCase()).not.toContain('which one of the following');

      const score = SimilarityService.calculateQuestionHybridScore(octQ1, janQ1, false);
      expect(score.text).toBeLessThan(0.5);
    });

    it('prevents Oct 2024 Q12 (uranium/coal/nuclear) from matching Jan 2024 Q12 (PED/chicken/junk food)', () => {
      const octQ12 = `Study Figure 1 and Extracts A, B and C in the Source Booklet before answering Question 12. Write your answers in the space provided on the following pages.
(a) Define the term 'speculation'. (Extract A, line 7) (2)
(b) With reference to Figure 1 and Extract A, analyse one demand factor and one supply factor that caused the price of uranium to more than double between January 2020 and September 2023. Illustrate your answer with a supply and demand diagram. (6)
(c) With reference to Extract B, explain whether the supply of nuclear reactors is price elastic or price inelastic. (4)
(d) With reference to Extract C, examine two microeconomic effects of the introduction of an indirect tax on the production of coal. (8)
(e) With reference to Extract B, discuss the likely effects of subsidies paid to the nuclear power industry on consumers and governments. Illustrate your answer with an appropriate diagram. (14)`;

      const janQ12 = `SECTION C
Study Figures 1 and 2 and Extracts A and B in the Source Booklet before answering Question 12.
Write your answers in the space provided on the following pages.
(a) Define the term 'price elasticity of demand'. (Figure 2) (2)
(b) Between 2020 and 2021 real incomes increased by 6.8% in Beijing.
With reference to Figure 2, explain whether chicken is a normal good or an inferior good. (4)
(d) With reference to the second and third paragraphs of Extract A, examine two external costs associated with chicken production. (8)
(e) With reference to Extract B and your own knowledge, discuss the impact of the introduction of an indirect tax on 'junk food'.
Illustrate your answer with an appropriate diagram. (14)`;

      const score = SimilarityService.calculateQuestionHybridScore(octQ12, janQ12, false);
      // Previously scored ~0.825 with structure (text > 0.70); with boilerplate stripped, must be well below 0.80
      const hybridWithMatchingQNum = score.total * 0.7 + 1.0 * 0.3;
      expect(hybridWithMatchingQNum).toBeLessThan(0.75);
    });
  });

  describe('Scheme-mismatch override wire normalization & prompt guardrail', () => {
    it('expands compact wire flag "smo": true into schemeMismatchOverride: true', () => {
      const normalized = MarkingResultParser.normalizeWireResponse({
        qn: '12',
        s: [24, 34],
        smo: true,
        an: [{ a: 'tick', t: '+1', l: 'p0_q12_line_1', o: 'p0_ocr_2', q: '12a', r: 'Correct definition of speculation' }],
        fb: 'Graded against printed question on page image due to mismatched scheme.'
      });
      expect(normalized.schemeMismatchOverride).toBe(true);
      expect(normalized.studentScore).toEqual({
        awardedMarks: 24,
        totalMarks: 34,
        scoreText: '24/34'
      });
    });

    it('includes strict 3-condition guardrail in official-scheme prompts and omits it in generic mode', () => {
      const byomsPrompt = UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Economics', {
        examBoard: 'Pearson Edexcel',
        qualification: 'IAL',
        subjectFamily: 'HUMANITIES_ESSAY'
      });
      expect(byomsPrompt).toContain('WRONG-SCHEME OVERRIDE GUARDRAIL');
      expect(byomsPrompt).toContain('"smo":true');

      const officialMathsPrompt = markingSchemeSystemPrompt(false);
      expect(officialMathsPrompt).toContain('Wrong-Scheme Override Guardrail');
      expect(officialMathsPrompt).toContain('"smo":true');

      const genericMathsPrompt = markingSchemeSystemPrompt(true);
      expect(genericMathsPrompt).not.toContain('Wrong-Scheme Override Guardrail');
    });
  });
});
