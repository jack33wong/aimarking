import { describe, it, expect } from '@jest/globals';
import { MarkingPromptAdapter } from '../services/marking/core/MarkingPromptAdapter.js';
import { SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE } from '../services/marking/ClassificationDbSkipGuard.js';
import classificationSystemPrompt from '../config/prompts/classification_system_prompt.js';
import classificationMapperSystemPrompt from '../config/prompts/classification_mapper_system_prompt.js';
import worksheetFallbackPrompt from '../config/prompts/worksheet_fallback_prompt.js';
import markingSchemeSystemPrompt from '../config/prompts/marking_scheme_system_prompt.js';
import { englishLoRSystemPrompt } from '../config/prompts/english_lor_marking_prompt.js';

describe('Phase 3 Cost Refactor: Slim Non-DB Classification, Coverage-Aware [QT] Guard & Prompt Diet', () => {
  describe('MarkingPromptAdapter.compactPromptBlocksForWire coverage-aware guard', () => {
    it('compacts [PRINTED_INSTRUCTION] to [QT Q1a (2)] when questionTextCorpus covers the full sentence', () => {
      const fullSentence = 'Explain why there is a short delay at the AVN after impulses leave the SAN (2)';
      const blocks = [
        { id: 'p0_ocr_1', text: `${fullSentence} [PRINTED_INSTRUCTION [Q1a]]`, pageIndex: 0 },
        { id: 'p0_ocr_2', text: 'allows ventricles to fill with blood', pageIndex: 0 }
      ];

      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(
        blocks,
        fullSentence,
        'allows ventricles to fill with blood'
      );

      expect(compacted[0].text).toBe('[QT Q1a (2)]');
      expect(compacted[1].text).toBe('allows ventricles to fill with blood');
    });

    it('preserves full printed OCR text alongside [QT Q1a] when questionTextCorpus is only a slim non-DB summary', () => {
      const fullSentence = 'With reference to Fig. 1.1, explain why there is a short delay at the AVN after impulses leave the SAN before ventricular contraction begins (2)';
      const slimSummary = 'Explain AVN delay [2]';
      const blocks = [
        { id: 'p0_ocr_1', text: `${fullSentence} [PRINTED_INSTRUCTION [Q1a]]`, pageIndex: 0 },
        { id: 'p0_ocr_2', text: 'allows ventricles to fill with blood', pageIndex: 0 }
      ];

      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(
        blocks,
        slimSummary,
        'allows ventricles to fill with blood'
      );

      expect(compacted[0].text).toContain('before ventricular contraction begins');
      expect(compacted[0].text).toContain('[QT Q1a]');
      expect(compacted[1].text).toBe('allows ventricles to fill with blood');
    });
  });

  describe('SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE', () => {
    it('enforces <= 10-word stem summaries, printed mark allocations, and full verbatim student work', () => {
      expect(SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE).toContain('<= 10-word stem summary');
      expect(SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE).toContain('exact printed mark allocation');
      expect(SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE).toContain('100% FULL VERBATIM STUDENT WORK');
    });
  });

  describe('Compressed System Prompts', () => {
    it('keeps classification_system_prompt compact (< 6,000 chars) with all critical rules intact', () => {
      expect(classificationSystemPrompt.length).toBeLessThan(6000);
      expect(classificationSystemPrompt).toContain('"questionAnswer"');
      expect(classificationSystemPrompt).toContain('"questionOnly"');
      expect(classificationSystemPrompt).toContain('"metadata"');
      expect(classificationSystemPrompt).toContain('"none"');
      expect(classificationSystemPrompt).toContain('"dp"');
      expect(classificationSystemPrompt).toContain('`og`');
      expect(classificationSystemPrompt).toContain('Double-escape');
    });

    it('requires visual evidence for drawings across all three classification prompts (no blind text heuristics)', () => {
      expect(classificationSystemPrompt).toContain('VISUAL EVIDENCE REQUIRED');
      expect(classificationSystemPrompt).toContain('NEVER force');
      expect(classificationSystemPrompt).not.toContain('ALWAYS set `"d":true`');

      expect(classificationMapperSystemPrompt).toContain('visibly drawn');
      expect(classificationMapperSystemPrompt).not.toContain('drawing prompt:');

      expect(worksheetFallbackPrompt).toContain('VISUAL EVIDENCE REQUIRED');
      expect(worksheetFallbackPrompt).toContain('NEVER force');
      expect(worksheetFallbackPrompt).not.toContain("Even if you cannot visually see a student's drawing");
      expect(worksheetFallbackPrompt).not.toContain('STEP 1 - QUESTION TEXT HEURISTIC');
    });

    it('keeps marking_scheme_system_prompt compact (< 7,000 chars) with all gates and test-asserted guardrails', () => {
      const official = markingSchemeSystemPrompt(false);
      const generic = markingSchemeSystemPrompt(true);

      expect(official.length).toBeLessThan(7000);
      expect(official).toContain('Wrong-Scheme Override Guardrail');
      expect(official).toContain('"smo":true');
      expect(generic).not.toContain('Wrong-Scheme Override Guardrail');
      for (const p of [official, generic]) {
        expect(p).toContain('GATE A');
        expect(p).toContain('GATE B');
        expect(p).toContain('GATE C');
        expect(p).toContain('GATE D');
        expect(p).toContain('GATE E');
        expect(p).toContain('Missing:');
        expect(p).toContain('Divide by 1000; Ans: 56');
        expect(p).toContain('not_attempted');
      }
    });

    it('keeps englishLoRSystemPrompt compact (< 8,500 chars) without duplicate polarity blocks', () => {
      const eng = englishLoRSystemPrompt('ENGLISH_LANGUAGE');
      expect(eng.length).toBeLessThan(8500);
      expect(eng).toContain('PURPOSE, AUDIENCE & FORM (PAF) CHECK');
      expect(eng).toContain('AO6 SENTENCE DEMARCATION CALIBRATION');
      expect(eng).toContain('MATCH ON-SCRIPT AO6 ANNOTATIONS TO FEEDBACK');
      expect(eng).toContain('STRICT VERBATIM QUOTE GROUNDING');
      expect(eng).toContain('CRITICAL OCR SPELLING GUARD');
      expect(eng).toContain('4EA1');
      expect(eng).toContain('OMIT `upgradeRewrite`');
      expect(eng.split('STRICT QUESTION POLARITY GUARD').length - 1).toBe(1);
    });
  });
});
