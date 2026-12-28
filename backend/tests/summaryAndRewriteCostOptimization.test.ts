import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { MarkingController } from '../controllers/MarkingController.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import masterSummaryPrompt from '../config/prompts/master_summary_system_prompt.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import { englishLoRSystemPrompt } from '../config/prompts/english_lor_marking_prompt.js';

describe('AI Summary & On-Demand Grade 9 Upgrade Rewrite Cost Optimization', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('removes mastered/focusNext from masterSummary prompt and omits eager upgradeRewrite from essay marking prompts', () => {
    expect(masterSummaryPrompt).not.toContain('"mastered": [');
    expect(masterSummaryPrompt).not.toContain('"focusNext": [');
    expect(masterSummaryPrompt).toContain('Do NOT output "mastered" or "focusNext"');

    const byomsText = UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Geography');
    expect(byomsText).toContain('OMIT `upgradeRewrite`');

    const engText = englishLoRSystemPrompt('ENGLISH_LANGUAGE');
    expect(engText).toContain('OMIT `upgradeRewrite`');
    expect(engText).not.toContain('"upgradeRewrite":{"originalQuote"');
  });

  it('synthesizes $0 deterministic headline, markChips, and pageScores for 1–3 short Science/Maths questions', async () => {
    const textSpy = jest.spyOn(ModelProvider, 'callGeminiText');

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      [
        {
          questionNumber: '1',
          questionText: 'State which metal bar is iron and explain why.',
          sourcePages: [0],
          score: { awardedMarks: 2, totalMarks: 2 },
          annotations: [
            { action: 'tick', text: '+1', reasoning: 'Bar 2 identified as iron', pageIndex: 0 },
            { action: 'tick', text: '+1', reasoning: 'Repulsion proves permanent magnets', pageIndex: 0 },
          ],
        },
      ],
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 2, totalMarks: 2 }
    );

    expect(textSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(raw!);
    expect(parsed._type).toBe('AI_SUMMARY_V2');
    expect(parsed.headline).toContain('Bar 2 identified as iron');
    expect(parsed.markChips).toHaveLength(2);
    expect(parsed.markChips[0]).toMatchObject({ mark: '+1', status: 'tick', q: '1', pageIndex: 0 });
    expect(parsed.pageScores).toEqual([{ pageIndex: 0, awarded: 2, max: 2, lost: 0, questions: ['1'] }]);
    expect(parsed.mastered).toEqual([]);
    expect(parsed.focusNext).toEqual([]);
  });

  it('prefers holistic overallPerformanceSummary over raw [Flaw] annotation for deterministic headline when marks are lost', async () => {
    const textSpy = jest.spyOn(ModelProvider, 'callGeminiText');

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      [
        {
          questionNumber: '13',
          questionText: 'Evaluate the macroeconomic effects of a 5% fuel tax.',
          sourcePages: [0, 1, 2],
          overallPerformanceSummary: 'Strong structure and diagram; tighten tax incidence analysis.',
          score: { awardedMarks: 13, totalMarks: 20 },
          annotations: [
            { action: 'tick', text: 'L2 Knowledge', reasoning: 'Accurate indirect tax definitions', pageIndex: 0 },
            { action: 'cross', text: '[Flaw]', reasoning: 'Tax incidence uses Qe instead of Q1', pageIndex: 0 },
          ],
        },
      ],
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 13, totalMarks: 20 }
    );

    expect(textSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(raw!);
    expect(parsed.headline).toBe('Strong structure and diagram; tighten tax incidence analysis.');
    expect(parsed.headline).not.toContain('Tax incidence uses Qe instead of Q1');
  });

  it('uses deterministic $0 path for 3 short questions under 25 marks and accepts masterSummary JSON without mastered/focusNext', async () => {
    const textSpy = jest.spyOn(ModelProvider, 'callText').mockResolvedValueOnce({
      content: JSON.stringify({
        level: 'GCSE',
        headline: 'Solid foundation skills shown across core topics.',
        radarAxes: ['Number', 'Algebra', 'Geometry', 'Probability'],
        questionTopics: [
          { q: '1', axis: 'Number', topic: 'Fractions' },
          { q: '2', axis: 'Algebra', topic: 'Linear' },
          { q: '3', axis: 'Geometry', topic: 'Angles' },
          { q: '4', axis: 'Probability', topic: 'Trees' },
        ],
      }),
      usageTokens: 400,
    });

    // 3 short questions (12 marks total) -> $0 deterministic path
    const smallRaw = await SessionManagementService.generateMasterPerformanceSummary(
      [1, 2, 3].map((n) => ({
        questionNumber: String(n),
        questionText: `Short question ${n}`,
        sourcePages: [n - 1],
        score: { awardedMarks: 4, totalMarks: 4 },
        annotations: [{ action: 'tick', text: '+1', reasoning: `Good method Q${n}`, pageIndex: n - 1 }],
      })),
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 12, totalMarks: 12 }
    );
    expect(textSpy).not.toHaveBeenCalled();
    expect(JSON.parse(smallRaw!).pageScores).toHaveLength(3);

    // 4 questions -> calls masterSummary, accepts response WITHOUT mastered/focusNext
    const fullRaw = await SessionManagementService.generateMasterPerformanceSummary(
      [1, 2, 3, 4].map((n) => ({
        questionNumber: String(n),
        questionText: `Paper question ${n}`,
        sourcePages: [n - 1],
        score: { awardedMarks: n === 4 ? 2 : 5, totalMarks: 5 },
        annotations: [{ action: n === 4 ? 'cross' : 'tick', text: n === 4 ? '0' : 'B1', reasoning: 'Step', pageIndex: n - 1 }],
      })),
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 17, totalMarks: 20 }
    );
    expect(textSpy).toHaveBeenCalledTimes(1);
    const fullParsed = JSON.parse(fullRaw!);
    expect(fullParsed._type).toBe('AI_SUMMARY_V2');
    expect(fullParsed.headline).toContain('Solid foundation skills');
    expect(fullParsed.pageScores).toHaveLength(4);
    expect(fullParsed.pageScores[3]).toMatchObject({ pageIndex: 3, awarded: 2, max: 5, lost: 3 });
  });

  it('routes MarkingController.generateUpgradeRewrite strictly to lite tier and returns parsed rewrite', async () => {
    const geminiSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
      content: JSON.stringify({
        originalQuote: 'Inequality exists between Newham and Richmond.',
        upgradedVersion: 'Entrenched **wage disparity and housing segregation** drive sharp inequality between Newham and Richmond.',
        explanation: 'Evaluates root economic causes instead of simply stating a difference.',
      }),
      usageTokens: 320,
    });

    const req: any = {
      body: {
        subject: 'Geography',
        questionText: 'Assess the causes of inequality. (8 marks)',
        studentWork: 'Inequality exists between Newham and Richmond.',
        nextLevelGap: 'Evaluate root causes rather than describing symptoms.',
        maxMarks: 8,
        awardedMarks: 5,
      },
    };
    let statusCode = 200;
    let jsonBody: any = null;
    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        jsonBody = body;
        return this;
      },
    };

    await MarkingController.generateUpgradeRewrite(req, res);

    expect(geminiSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy.mock.calls[0][2]).toBe('lite');
    expect(statusCode).toBe(200);
    expect(jsonBody.success).toBe(true);
    expect(jsonBody.upgradeRewrite.upgradedVersion).toContain('wage disparity');
  });
});
