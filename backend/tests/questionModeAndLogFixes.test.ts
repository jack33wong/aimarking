import { jest } from '@jest/globals';
import { resolveExecutionPlan } from '../config/aiModels.js';
import { buildQuestionOnlyUserPrompt } from '../config/prompts/question_only_user_prompt.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { rescueMinorityUnsupportedPagesInSupportedBatch } from '../services/marking/PreFlightRules.js';
import { ModeSplitService } from '../services/marking/ModeSplitService.js';
import { ModelProvider } from '../utils/ModelProvider.js';

describe('Question Mode accuracy & log pipeline fixes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses at least MEDIUM thinking for fast-tier questionMode while keeping utility phases unchanged', () => {
    expect(resolveExecutionPlan('fast', 'questionMode').thinkingLevel).toBe('MEDIUM');
    expect(resolveExecutionPlan('thinking', 'questionMode').thinkingLevel).toBe('HIGH');
    expect(resolveExecutionPlan('fast', 'classification').thinkingLevel).toBe('LOW');
    expect(resolveExecutionPlan('fast', 'preInspect').thinkingLevel).toBe('NONE');
  });

  it('keeps \\times properly escaped in MATHS_QUESTION_ONLY_USER_PROMPT (no raw tab)', () => {
    const prompt = buildQuestionOnlyUserPrompt('Solve x = 1', 'Generic');
    expect(prompt).toContain('$1.23 \\times 10^{-7}$');
    expect(prompt).not.toContain('\times');
  });

  it('preserves multi-request count when merging preInspect usage into UsageTracker', () => {
    const tracker = new UsageTracker();
    tracker.recordPreInspect(11343, 707, 0, 'gemini-3.5-flash-lite', 0.00517, 3);
    expect(tracker.getBreakdown().preInspect.requestCount).toBe(3);
    expect(tracker.getRequestCounts().preInspect).toBe(3);
  });

  it('does not drop exam continuation pages like "Question 8" as NON_ACADEMIC', async () => {
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        visual_observations: 'Lined continuation sheet with Question 8 header',
        is_acceptable_quality: true,
        rejection_reason: '',
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: false,
        detected_subject: 'NON_ACADEMIC',
        evidence_text_snippet: 'Question 8',
      }),
      usageTokens: 100,
    } as any);

    const res = await ImageGeometryService.analyze('base64', 1000, 1400);
    expect(res.detected_subject).not.toBe('NON_ACADEMIC');
    expect(res.is_supported_doc).toBe(true);
  });

  it('rescues isolated continuation page flagged as NON_ACADEMIC inside a multi-page Maths paper', () => {
    const geos: any[] = [
      { detected_subject: 'MATHS', is_supported_doc: true, is_acceptable_quality: true, is_marking_scheme: false },
      { detected_subject: 'MATHS', is_supported_doc: true, is_acceptable_quality: true, is_marking_scheme: false },
      {
        detected_subject: 'NON_ACADEMIC',
        is_supported_doc: false,
        is_acceptable_quality: true,
        is_marking_scheme: false,
        evidence_text_snippet: 'Question 8 continued',
        visual_observations: 'Lined answer sheet',
      },
    ];

    const result = rescueMinorityUnsupportedPagesInSupportedBatch(geos);
    expect(result.rescuedCount).toBe(1);
    expect(geos[2].detected_subject).toBe('MATHS');
    expect(geos[2].is_supported_doc).toBe(true);
  });

  it('routes pure question paper with frontPage and blank metadata pages to question mode (not mixed)', () => {
    const pages: any[] = [
      { pageIndex: 0, originalFileName: 'mock.pdf', imageData: 'p0', width: 100, height: 140 },
      { pageIndex: 1, originalFileName: 'mock.pdf', imageData: 'p1', width: 100, height: 140 },
      { pageIndex: 2, originalFileName: 'mock.pdf', imageData: 'p2', width: 100, height: 140 },
    ];
    const results: any[] = [
      { pageIndex: 0, result: { category: 'frontPage', questions: [] } },
      { pageIndex: 1, result: { category: 'questionOnly', questions: [{ questionNumber: '1', text: 'Find x' }] } },
      { pageIndex: 2, result: { category: 'metadata', questions: [] } },
    ];

    const split = ModeSplitService.splitMixedContent(pages, results);
    expect(split.mode).toBe('question');
    expect(split.markingPages.length).toBe(0);
    expect(split.questionOnlyPages.length).toBe(1);
  });
});
