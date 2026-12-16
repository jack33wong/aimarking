import { resolveExecutionPlan } from '../config/aiModels.js';
import { getPrompt } from '../config/prompts.js';
import { SUBJECT_PROFILES } from '../config/subjectProfiles.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';

describe('Follow-up chat budget, generic MCQ rubric, and context trimming fixes', () => {
  it('routes contextChat with LOW thinking and >=16384 maxOutputTokens on fast tier', () => {
    const plan = resolveExecutionPlan('fast', 'contextChat');
    expect(plan.thinkingLevel).toBe('LOW');
    expect(plan.maxOutputTokens).toBeGreaterThanOrEqual(16384);

    const qModePlan = resolveExecutionPlan('fast', 'questionMode');
    expect(qModePlan.thinkingLevel).toBe('MEDIUM');
    expect(qModePlan.maxOutputTokens).toBeGreaterThanOrEqual(16384);
  });

  it('uses POINT_BASED generic MCQ rubric instead of GCSE essay rubric for Economics 1-mark MCQs', () => {
    const prompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '40',
        totalMarks: 1,
        marks: [],
        isGeneric: true,
      } as any,
      {
        subjectFamily: 'HUMANITIES_ESSAY',
        subjectName: 'Economics',
        paradigm: 'POINT_BASED',
        isMcq: true,
      }
    );

    expect(prompt).toContain('[PARADIGM: POINT_BASED]');
    expect(prompt).toContain('Generic Point-Based / MCQ Rubric Mode');
    expect(prompt).not.toContain('[PARADIGM: LEVEL_OF_RESPONSE]');
    expect(prompt).not.toContain('Cambridge IGCSE History');
  });

  it('trims raw page OCR dumps and [GENERIC_GCSE_LOGIC] boilerplate on large MCQ follow-up chats', () => {
    const rawPageOcr = Array.from(
      { length: 12 },
      (_, i) => `[p0_ocr_${i}]: "Printed page line ${i} with copyright footer"`
    ).join('\n');

    const genericScheme =
      '[GENERIC_GCSE_LOGIC] [PARADIGM: LEVEL_OF_RESPONSE]\n> [INSTRUCTION]: CHIEF EXAMINER — Generic Essay Rubric';

    const questionResults = Array.from({ length: 12 }, (_, idx) => ({
      number: String(idx + 1),
      text: `Economics MCQ Question ${idx + 1}`,
      earnedMarks: idx % 2 === 0 ? 1 : 0,
      totalMarks: 1,
      scheme: genericScheme,
      studentWork: rawPageOcr,
      parts: [
        {
          part: '',
          marks: [
            {
              icon: idx % 2 === 0 ? 'tick' : 'cross',
              code: idx % 2 === 0 ? '+1' : '0',
              work: `B. Option text for Q${idx + 1}`,
              reasoning: idx % 2 === 0 ? 'Correct' : 'Incorrect; Ans: C',
            },
          ],
        },
      ],
    }));

    const prompt = ChatContextBuilder.formatContextAsPrompt({
      sessionType: 'Marking',
      overallScore: { earned: 6, total: 12, percentage: 50, scoreText: '6/12' },
      questionResults,
    } as any);

    expect(prompt).toContain('Marked with General AI Rubric');
    expect(prompt).not.toContain('[GENERIC_GCSE_LOGIC]');
    expect(prompt).not.toContain('[p0_ocr_0]:');
    expect(prompt).toContain('B. Option text for Q1');
    expect(prompt).toContain('B. Option text for Q12');
  });

  it('instructs contextual follow-up chat not to leak self-talk and to correct flawed generic-rubric marks', () => {
    const econPrompt = getPrompt('marking.contextual.system', {
      ...SUBJECT_PROFILES.UNIVERSAL_BYOMS,
      displayName: 'Economics',
    });
    expect(econPrompt).toContain('General AI Rubric');
    expect(econPrompt).toContain('Never leak internal hesitation or self-talk');
  });
});
