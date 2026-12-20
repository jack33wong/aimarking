import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { ModelProvider } from '../utils/ModelProvider.js';

describe('Radar Topic Aggregation & Deterministic Reconciliation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reconciles all 31 Edexcel 1MA1/1F questions (54/80) even when LLM omits full-mark questions', async () => {
    const questions = [
      { questionNumber: '1', questionText: 'Write 38% as a decimal.', score: { awardedMarks: 1, totalMarks: 1 } },
      { questionNumber: '2', questionText: 'What fraction of this shape is shaded?', score: { awardedMarks: 1, totalMarks: 1 } },
      { questionNumber: '3', questionText: 'From the list, write down the smallest number.', score: { awardedMarks: 0, totalMarks: 1 } },
      { questionNumber: '4', questionText: 'Work out -9 + 5', score: { awardedMarks: 1, totalMarks: 1 } },
      { questionNumber: '6', questionText: 'Diagram of a circle. Explain why one of the labels is wrong.', score: { awardedMarks: 0, totalMarks: 1 } },
      { questionNumber: '7', questionText: 'Write down three different factors of 20', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '8', questionText: 'Work out the size of the angle marked x. Acute obtuse angle.', score: { awardedMarks: 3, totalMarks: 3 } },
      { questionNumber: '9', questionText: 'Write down coordinates of point B. Midpoint of AB. Line y = -4.', score: { awardedMarks: 3, totalMarks: 4 } },
      { questionNumber: '10', questionText: 'Special offer price £2 and 80p. Has Max got enough money?', score: { awardedMarks: 2, totalMarks: 4 } },
      { questionNumber: '11', questionText: '700 tickets sold. Estimate total money paid.', score: { awardedMarks: 6, totalMarks: 6 } },
      { questionNumber: '12', questionText: 'Here are 6 numbers. Work out the mean.', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '13', questionText: 'Simplify 15a/3. Factorise 8d - 6.', score: { awardedMarks: 4, totalMarks: 4 } },
      { questionNumber: '14', questionText: '73% adult tickets. Ratio 2 : 5. Fraction of people.', score: { awardedMarks: 4, totalMarks: 5 } },
      { questionNumber: '15', questionText: 'Work out fraction 6/7 x 5/12.', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '16', questionText: 'Ingredients for 20 biscuits. Recipe for 60 biscuits.', score: { awardedMarks: 0, totalMarks: 2 } },
      { questionNumber: '17', questionText: '200 counters in a bag. What percentage are yellow?', score: { awardedMarks: 1, totalMarks: 4 } },
      { questionNumber: '18', questionText: 'Write a formula for T in terms of b and c.', score: { awardedMarks: 1, totalMarks: 3 } },
      { questionNumber: '19', questionText: 'First five terms of arithmetic sequence. Find nth term.', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '20', questionText: 'Work out 8.46 divide 0.15', score: { awardedMarks: 3, totalMarks: 3 } },
      { questionNumber: '21', questionText: 'Work out mixed number 7 3/8 - 2 1/2.', score: { awardedMarks: 3, totalMarks: 3 } },
      { questionNumber: '22', questionText: 'A cube has surface area 150 cm^2. Work out volume.', score: { awardedMarks: 1, totalMarks: 4 } },
      { questionNumber: '23', questionText: 'Daily rainfall table. Draw a frequency polygon.', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '24', questionText: 'Complete the Venn diagram. Find probability of B complement.', score: { awardedMarks: 2, totalMarks: 5 } },
      { questionNumber: '25', questionText: 'Scatter graph showing ages and weights. Describe relationship.', score: { awardedMarks: 1, totalMarks: 3 } },
      { questionNumber: '26', questionText: 'Price increases by 20% adding £240. Percentage before increase.', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '27', questionText: 'Cylinder pressure = force / area. Volume 1200 cm^3.', score: { awardedMarks: 3, totalMarks: 3 } },
      { questionNumber: '28', questionText: 'Use these graphs to solve simultaneous equations.', score: { awardedMarks: 0, totalMarks: 1 } },
      { questionNumber: '29', questionText: 'Work out value of indices 4^-8 x 4^9 / 4.', score: { awardedMarks: 0, totalMarks: 2 } },
      { questionNumber: '30', questionText: 'Write down exact value of cos 60 degrees.', score: { awardedMarks: 1, totalMarks: 1 } },
      { questionNumber: '31', questionText: 'Probability tree diagram. Work out probability.', score: { awardedMarks: 0, totalMarks: 2 } },
      { questionNumber: '32', questionText: 'Solve p - 2 = 3', score: { awardedMarks: 1, totalMarks: 1 } },
    ];

    const totalAwarded = questions.reduce((s, q) => s + q.score.awardedMarks, 0);
    const totalMax = questions.reduce((s, q) => s + q.score.totalMarks, 0);
    expect(totalAwarded).toBe(54);
    expect(totalMax).toBe(80);

    // Simulate the bug from sub-1797765630779-x6s4xd where LLM only mapped 8 lost-mark questions
    const callSpy = jest.spyOn(ModelProvider, 'callText').mockResolvedValueOnce({
      content: JSON.stringify({
        level: 'GCSE',
        headline: 'Solid foundation skills shown; focus revision on multi-step reasoning.',
        radarAxes: ['Number', 'Algebra', 'Ratio & Proportion', 'Geometry', 'Probability', 'Statistics'],
        questionTopics: [
          { q: '3', axis: 'Number' },
          { q: '6', axis: 'Geometry' },
          { q: '10', axis: 'Number' },
          { q: '16', axis: 'Ratio and Proportion' },
          { q: '17', axis: 'Number' },
          { q: '22', axis: 'Geometry' },
          { q: '24', axis: 'Probability' },
          { q: '31', axis: 'Probability' },
        ],
      }),
      usageTokens: 571,
    });

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      questions,
      'fast',
      undefined,
      '4',
      '4',
      { '5': 61, '4': 50, '3': 37, '2': 24, '1': 11 },
      { awardedMarks: 54, totalMarks: 80 },
      { examBoard: 'Pearson Edexcel', subject: 'Mathematics', examCode: '1MA1/1F', examSeries: 'Summer 2023', tier: 'Foundation' }
    );

    expect(callSpy).toHaveBeenCalledTimes(1);
    const [, sentUserPrompt] = callSpy.mock.calls[0];
    expect(sentUserPrompt).toContain('REQUIRED QUESTION IDS TO MAP (31 total');

    const parsed = JSON.parse(raw!);
    expect(parsed.radar).toHaveLength(6);
    expect(parsed.radar.every((r: any) => r.assessed === true)).toBe(true);

    const mappedAwarded = parsed.radar.reduce((s: number, r: any) => s + r.awarded, 0);
    const mappedTotal = parsed.radar.reduce((s: number, r: any) => s + r.total, 0);
    expect(mappedAwarded).toBe(54);
    expect(mappedTotal).toBe(80);
    expect(Math.round((mappedAwarded / mappedTotal) * 100)).toBe(68);
  });

  it('normalizes sub-question IDs, deduplicates mappings, and performs fuzzy axis matching', async () => {
    jest.spyOn(ModelProvider, 'callText').mockResolvedValueOnce({
      content: JSON.stringify({
        level: 'GCSE',
        headline: 'Good progress across core maths topics.',
        radarAxes: ['Number', 'Ratio & Proportion', 'Geometry', 'Probability'],
        questionTopics: [
          { q: 'Q8a', axis: 'Geometry' },
          { q: '8b', axis: 'Geometry' }, // duplicate base Q8 — must not double-count
          { q: '16', axis: 'Ratio and Proportion' }, // '&' vs 'and'
          { q: '24', axis: 'Probability' },
          { q: '1', axis: 'Number' },
        ],
      }),
      usageTokens: 200,
    });

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      [
        { questionNumber: '1', questionText: 'Write 0.5 as a fraction', score: { awardedMarks: 2, totalMarks: 2 } },
        { questionNumber: '8', questionText: 'Find angle x', score: { awardedMarks: 3, totalMarks: 4 } },
        { questionNumber: '16', questionText: 'Recipe ratio scaling', score: { awardedMarks: 4, totalMarks: 5 } },
        { questionNumber: '24', questionText: 'Tree diagram probability', score: { awardedMarks: 1, totalMarks: 3 } },
      ],
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 10, totalMarks: 14 },
      { examBoard: 'Edexcel', subject: 'Mathematics', examCode: '1MA1/1F' }
    );

    const parsed = JSON.parse(raw!);
    const geom = parsed.radar.find((r: any) => r.axis === 'Geometry');
    const ratio = parsed.radar.find((r: any) => r.axis === 'Ratio & Proportion');
    expect(geom).toMatchObject({ awarded: 3, total: 4, score: 75, assessed: true });
    expect(ratio).toMatchObject({ awarded: 4, total: 5, score: 80, assessed: true });
    expect(parsed.radar.reduce((s: number, r: any) => s + r.total, 0)).toBe(14);
  });

  it('supports dynamic syllabus axes for Biology and non-English LoR Geography without dumping into axesList[0]', async () => {
    jest.spyOn(ModelProvider, 'callText').mockResolvedValueOnce({
      content: JSON.stringify({
        level: 'GCSE',
        headline: 'Balanced understanding across core geography topics.',
        radarAxes: ['Urban Change', 'Coastal Systems', 'River Landscapes', 'Ecosystems'],
        questionTopics: [
          { q: '1', axis: 'Urban Change' },
          { q: '2', axis: 'Coastal Systems' },
          { q: '3', axis: 'River Landscapes' },
          { q: '4', axis: 'Ecosystems' },
        ],
      }),
      usageTokens: 250,
    });

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      [
        {
          questionNumber: '1',
          questionText: 'Assess urban inequality in London.',
          score: { awardedMarks: 6, totalMarks: 8 },
          rubricEvaluation: {
            aoBreakdown: [{ ao: 'AO3', skill: 'Evaluation', awardedMarks: 6, maxMarks: 8 }],
          },
        },
        {
          questionNumber: '2',
          questionText: 'Explain wave-cut platform formation on coasts.',
          score: { awardedMarks: 4, totalMarks: 6 },
          rubricEvaluation: {
            aoBreakdown: [{ ao: 'AO1', skill: 'Knowledge', awardedMarks: 4, maxMarks: 6 }],
          },
        },
        {
          questionNumber: '3',
          questionText: 'Describe meander formation in a river.',
          score: { awardedMarks: 5, totalMarks: 6 },
          rubricEvaluation: {
            aoBreakdown: [{ ao: 'AO2', skill: 'Application', awardedMarks: 5, maxMarks: 6 }],
          },
        },
        {
          questionNumber: '4',
          questionText: 'Evaluate tropical rainforest management.',
          score: { awardedMarks: 7, totalMarks: 8 },
          rubricEvaluation: {
            aoBreakdown: [{ ao: 'AO4', skill: 'Judgement', awardedMarks: 7, maxMarks: 8 }],
          },
        },
      ],
      'fast',
      undefined,
      null,
      null,
      null,
      { awardedMarks: 22, totalMarks: 28 },
      { examBoard: 'AQA', subject: 'Geography', examCode: '8035/1' }
    );

    const parsed = JSON.parse(raw!);
    expect(parsed.radar.map((r: any) => r.axis)).toEqual([
      'Urban Change',
      'Coastal Systems',
      'River Landscapes',
      'Ecosystems',
    ]);
    expect(parsed.radar[0]).toMatchObject({ awarded: 6, total: 8, score: 75, assessed: true });
    expect(parsed.radar[1]).toMatchObject({ awarded: 4, total: 6, score: 67, assessed: true });
    expect(parsed.radar[2]).toMatchObject({ awarded: 5, total: 6, score: 83, assessed: true });
    expect(parsed.radar[3]).toMatchObject({ awarded: 7, total: 8, score: 88, assessed: true });
  });
});
