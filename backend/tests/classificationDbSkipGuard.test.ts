import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  resolveSingleDbPaperCandidate,
  verifyCanaryChunkAndLateAnchor,
  backfillSkippedPrintedTextFromDb,
} from '../services/marking/ClassificationDbSkipGuard.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { ModelProvider } from '../utils/ModelProvider.js';

const MOCK_WEC11_DB_PAPER = {
  id: 'edexcel-wec11-01-jan-2024',
  metadata: {
    exam_board: 'Pearson Edexcel',
    exam_code: 'WEC11/01',
    exam_series: 'January 2024',
    subject: 'Economics',
  },
  questions: [
    {
      question_number: '1',
      question_text:
        'Which one of the following is a characteristic of symmetric information? Buyers and sellers have the same level of information. (1)',
    },
    {
      question_number: '2',
      question_text:
        '70 million citizens in Bangladesh live in areas where there is a risk of flooding. The Government of Bangladesh plans to spend $400 billion to build 600 kilometres of sea defences. (1)',
    },
    {
      question_number: '3',
      question_text:
        'The cross elasticity of demand for Pepsi Cola with respect to a change in the price of Coca-Cola is estimated to be +0.62 in North America. (1)',
    },
    {
      question_number: '8',
      question_text:
        'Unilever experienced an increase in total costs of €4.4 billion in 2022 and raised prices by 13.2% in Europe causing a 6.8% decrease in items sold. Explain rational decision making. (4)',
    },
    {
      question_number: '9',
      question_text:
        'In 2022 the Government of Zimbabwe introduced a tax on energy drinks of $0.05 per litre and increased VAT from 14.5% to 15%. Explain specific and ad valorem tax. (4)',
    },
  ],
};

const AMBIGUOUS_9MA01_PAPERS = [
  { ...MOCK_WEC11_DB_PAPER, id: '9ma0-2019', metadata: { exam_board: 'Pearson Edexcel', exam_code: '9MA0/01', exam_series: 'June 2019', subject: 'Mathematics' } },
  { ...MOCK_WEC11_DB_PAPER, id: '9ma0-2020', metadata: { exam_board: 'Pearson Edexcel', exam_code: '9MA0/01', exam_series: 'June 2020', subject: 'Mathematics' } },
];

describe('ClassificationDbSkipGuard & Static Prefix-Cache System Prompt', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...origEnv };
  });

  describe('1. resolveSingleDbPaperCandidate (Layer 1 — Single-Paper Lock)', () => {
    it('locks onto a single exact board + paperCode + examSeries match', async () => {
      const locked = await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [
          { is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024', is_marking_scheme: false },
        ],
        allDbPapers: [MOCK_WEC11_DB_PAPER, ...AMBIGUOUS_9MA01_PAPERS],
      });

      expect(locked).not.toBeNull();
      expect(locked!.paperId).toBe('edexcel-wec11-01-jan-2024');
      expect(locked!.questionTextByBaseQ.size).toBe(5);
    });

    it('rejects ambiguous multi-year papers when examSeries/year is missing (e.g. unseen 9MA0/01)', async () => {
      const locked = await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: '9MA0/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: '9MA0/01', is_marking_scheme: false }],
        allDbPapers: AMBIGUOUS_9MA01_PAPERS,
      });

      expect(locked).toBeNull();
    });

    it('rejects unofficial/practice papers and respects ENABLE_CLASSIFICATION_DB_SKIP_TEXT=false', async () => {
      const unofficial = await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [
          { is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024', is_official_paper: false, unofficial_reason: 'Mock test' },
        ],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      });
      expect(unofficial).toBeNull();

      process.env.ENABLE_CLASSIFICATION_DB_SKIP_TEXT = 'false';
      const disabled = await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      });
      expect(disabled).toBeNull();
    });
  });

  describe('2. verifyCanaryChunkAndLateAnchor (Layer 2 — Canary + Anti-Mix + Numeric Agreement)', () => {
    it('unlocks when >=2 Canary Qs match (including numbers) AND >=1 back-half Pre-Flight snippet matches', async () => {
      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      }))!;

      const res = verifyCanaryChunkAndLateAnchor({
        lockedPaper: locked,
        canaryQuestions: [
          {
            questionNumber: '2',
            text: '70 million citizens in Bangladesh live in areas where there is a risk of flooding. The Government plans to spend $400 billion to build 600 kilometres of sea defences.',
          },
          {
            questionNumber: '3',
            text: 'The cross elasticity of demand for Pepsi Cola with respect to a change in the price of Coca-Cola is estimated to be +0.62 in North America.',
          },
        ],
        geometryResults: [
          { is_cover_page: true, has_printed_questions: true, evidence_text_snippet: 'Edexcel Economics' },
          { has_printed_questions: true, evidence_text_snippet: '70 million citizens in Bangladesh flooding' },
          { has_printed_questions: true, evidence_text_snippet: 'Unilever experienced an increase in total costs of 4.4 billion in 2022 and raised prices by 13.2' },
          { has_printed_questions: true, evidence_text_snippet: 'In 2022 the Government of Zimbabwe introduced a tax on energy drinks of 0.05 per litre' },
        ],
        totalPages: 4,
      });

      expect(res.unlocked).toBe(true);
      expect(res.matchedCanaryCount).toBe(2);
      expect(res.matchedLateCount).toBe(2);
    });

    it('rejects a shadow/modified paper where wording matches but numbers were tweaked', async () => {
      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      }))!;

      const res = verifyCanaryChunkAndLateAnchor({
        lockedPaper: locked,
        canaryQuestions: [
          {
            questionNumber: '2',
            // Tweaked numbers: 70 -> 95, 400 -> 850, 600 -> 1200!
            text: '95 million citizens in Bangladesh live in areas where there is a risk of flooding. The Government plans to spend $850 billion to build 1200 kilometres of sea defences.',
          },
          {
            questionNumber: '8',
            // Tweaked numbers: 4.4 -> 9.1, 13.2 -> 24.5, 6.8 -> 11.4!
            text: 'Unilever experienced an increase in total costs of €9.1 billion in 2022 and raised prices by 24.5% in Europe causing a 11.4% decrease in items sold.',
          },
        ],
        geometryResults: [
          { has_printed_questions: true, evidence_text_snippet: 'page 1' },
          { has_printed_questions: true, evidence_text_snippet: 'In 2022 the Government of Zimbabwe introduced a tax on energy drinks' },
        ],
        totalPages: 2,
      });

      expect(res.unlocked).toBe(false);
      expect(res.reason).toContain('canary_contradiction_or_modified_numbers');
    });

    it('rejects a mixed/stapled worksheet whose back half does not match the locked DB paper', async () => {
      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      }))!;

      const res = verifyCanaryChunkAndLateAnchor({
        lockedPaper: locked,
        canaryQuestions: [
          { questionNumber: '2', text: MOCK_WEC11_DB_PAPER.questions[1].question_text },
          { questionNumber: '3', text: MOCK_WEC11_DB_PAPER.questions[2].question_text },
        ],
        geometryResults: [
          { has_printed_questions: true, evidence_text_snippet: 'Bangladesh flooding' },
          { has_printed_questions: true, evidence_text_snippet: 'Pepsi Cola Coca Cola' },
          { has_printed_questions: true, evidence_text_snippet: 'Calculate the eigenvalues of the 3x3 transformation matrix shown below' },
          { has_printed_questions: true, evidence_text_snippet: 'Prove by mathematical induction that the series converges uniformly' },
        ],
        totalPages: 4,
      });

      expect(res.unlocked).toBe(false);
      expect(res.reason).toContain('late_page_mismatch');
    });

    it('holds fail-safe when no usable back-half Pre-Flight anchor snippets exist', async () => {
      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      }))!;

      const res = verifyCanaryChunkAndLateAnchor({
        lockedPaper: locked,
        canaryQuestions: [
          { questionNumber: '2', text: MOCK_WEC11_DB_PAPER.questions[1].question_text },
          { questionNumber: '3', text: MOCK_WEC11_DB_PAPER.questions[2].question_text },
        ],
        geometryResults: [
          { has_printed_questions: true, evidence_text_snippet: 'Bangladesh' },
          { has_printed_questions: true, evidence_text_snippet: 'Question 2 continued' },
        ],
        totalPages: 2,
      });

      expect(res.unlocked).toBe(false);
      expect(res.reason).toBe('no_late_page_anchor_snippets');
    });
  });

  describe('3. backfillSkippedPrintedTextFromDb & ClassificationService Integration', () => {
    it('hydrates omitted "t" from DB and flags uncataloged question numbers for single-page self-heal', async () => {
      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WEC11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024' }],
        allDbPapers: [MOCK_WEC11_DB_PAPER],
      }))!;

      const pageQs = [
        { questionNumber: '8', text: '' },
        { questionNumber: '99', text: '' }, // Not in DB -> trigger self-heal!
      ];
      const out = backfillSkippedPrintedTextFromDb(pageQs, locked);
      expect(out.hydratedCount).toBe(1);
      expect(pageQs[0].text).toContain('Unilever');
      expect(out.missingBaseQs).toEqual(['99']);
    });

    it('keeps taskSystemPrompt byte-identical across normal chunks and triggers DB skip-"t" + single-page self-heal end-to-end', async () => {
      process.env.FORCE_CLASSIFICATION_PACKING = 'true';
      process.env.CLASSIFICATION_PACK_MAX_PAGES = '2';
      process.env.EVAL_COLD_CACHE = 'true';

      const chatSpy = jest
        .spyOn(ModelProvider, 'callGeminiChat')
        // Call 1: Canary task (pages 0, 1 -> Q2, Q3) WITH full printed text
        .mockResolvedValueOnce({
          content: JSON.stringify({
            pages: [
              { c: 'qa', qs: [{ qn: '2', t: MOCK_WEC11_DB_PAPER.questions[1].question_text, w: [['D Public goods', 15, 40, 40, 4]] }] },
              { c: 'qa', qs: [{ qn: '3', t: MOCK_WEC11_DB_PAPER.questions[2].question_text, w: [['B Substitutes', 15, 50, 40, 4]] }] },
            ],
          }),
          usageTokens: 3200,
          inputTokens: 2800,
          outputTokens: 400,
        })
        // Call 2: Unlocked skip-"t" task (pages 2, 3 -> Q8 in DB, Q99 uncataloged -> self-heal page 3!)
        .mockResolvedValueOnce({
          content: JSON.stringify({
            pages: [
              { c: 'qa', qs: [{ qn: '8', t: '', w: [['Rational decision making maximizes utility', 12, 45, 70, 5]] }] },
              { c: 'qa', qs: [{ qn: '99', t: '', w: [['Extra custom answer', 12, 55, 50, 4]] }] },
            ],
          }),
          usageTokens: 2900,
          inputTokens: 2700,
          outputTokens: 200,
        })
        // Call 3: Self-heal ONLY page 3 with full printed text
        .mockResolvedValueOnce({
          content: JSON.stringify({
            pages: [
              { c: 'qa', qs: [{ qn: '99', t: 'Custom bonus question added by teacher (2)', w: [['Extra custom answer', 12, 55, 50, 4]] }] },
            ],
          }),
          usageTokens: 2500,
          inputTokens: 2300,
          outputTokens: 200,
        });

      const fakeImages = [0, 1, 2, 3].map(i => ({ imageData: `data:image/jpeg;base64,DBSKIP_IMG_${i}`, pageIndex: i }));
      const pageMaps = [
        { pageIndex: 0, questions: ['2'], category: 'questionAnswer' as const },
        { pageIndex: 1, questions: ['3'], category: 'questionAnswer' as const },
        { pageIndex: 2, questions: ['8'], category: 'questionAnswer' as const },
        { pageIndex: 3, questions: ['99'], category: 'questionAnswer' as const },
      ];

      const res = await ClassificationService.classifyMultipleImages(
        fakeImages,
        'fast',
        false,
        undefined,
        pageMaps,
        false,
        null,
        false,
        undefined,
        {
          geoPaperCodeHint: 'WEC11/01',
          geometryResults: [
            { is_cover_page: true, paper_code_hint: 'WEC11/01', exam_series: 'January 2024', has_printed_questions: true, evidence_text_snippet: 'Bangladesh flooding' },
            { has_printed_questions: true, evidence_text_snippet: 'Pepsi Cola Coca-Cola +0.62' },
            { has_printed_questions: true, evidence_text_snippet: 'Unilever experienced an increase in total costs of 4.4 billion in 2022 and raised prices by 13.2' },
            { has_printed_questions: true, evidence_text_snippet: 'In 2022 the Government of Zimbabwe introduced a tax on energy drinks of 0.05 per litre' },
          ],
          allDbPapers: [MOCK_WEC11_DB_PAPER],
        }
      );

      expect(chatSpy).toHaveBeenCalledTimes(3);
      const canarySysPrompt = String(chatSpy.mock.calls[0][0]);
      const canaryUserPrompt = String(chatSpy.mock.calls[0][1]);
      const skipSysPrompt = String(chatSpy.mock.calls[1][0]);
      const healSysPrompt = String(chatSpy.mock.calls[2][0]);

      // Dynamic chunk hints moved out of systemPrompt into userPrompt!
      expect(canarySysPrompt).not.toContain('Question(s):');
      expect(canaryUserPrompt).toContain('Extract Question(s)');
      // Call 1 & Call 3 (both normal non-skip) share BYTE-IDENTICAL systemPrompt for implicit prefix cache!
      expect(canarySysPrompt).toBe(healSysPrompt);
      // Call 2 received DB-VERIFIED PAPER MODE instruction
      expect(skipSysPrompt).toContain('DB-VERIFIED PAPER MODE');
      // Q8 backfilled from DB verbatim; Q99 self-healed from page 3 alone
      expect(res.find(r => r.pageIndex === 2)?.result.questions?.[0].text).toContain('Unilever');
      expect(res.find(r => r.pageIndex === 3)?.result.questions?.[0].text).toContain('Custom bonus question');
    });

    it('hydrates sub_questions using question_part (fullExamPapers schema) and flags missing sub-questions for self-heal', async () => {
      const dbPaperWithQuestionPart = {
        id: 'official_paper_wbi11_01_autumn_2020',
        metadata: {
          exam_board: 'Pearson Edexcel',
          exam_code: 'WBI11/01',
          exam_series: 'October/November 2020',
        },
        questions: [
          {
            question_number: '1',
            question_text: 'Protein structure stem.',
            sub_questions: [{ question_part: 'a', question_text: 'Complete the account about primary structure.' }],
          },
          {
            question_number: '2',
            question_text: 'Bengal tigers stem.',
            sub_questions: [{ question_part: '2a', question_text: 'State what is meant by genotype.' }],
          },
          {
            question_number: '4',
            question_text: 'DNA replication stem.',
            sub_questions: [{ question_part: 'ai', question_text: 'Draw a circle around one mononucleotide.' }],
          },
        ],
      };

      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WBI11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WBI11/01', exam_series: 'October/November 2020' }],
        allDbPapers: [dbPaperWithQuestionPart],
      }))!;

      expect(locked).not.toBeNull();

      const pageQs = [
        {
          questionNumber: '4',
          text: '',
          subQuestions: [
            { part: 'ai', text: '' }, // Should hydrate from question_part: 'ai'
            { part: 'bii', text: '' }, // Missing from DB -> should flag base Q4 for self-heal
          ],
        },
        {
          questionNumber: '2',
          text: '',
          subQuestions: [
            { part: 'a', text: '' }, // Should hydrate from question_part: '2a' (leading baseQ stripped)
          ],
        },
      ];

      const out = backfillSkippedPrintedTextFromDb(pageQs, locked);
      expect(pageQs[0].text).toBe('DNA replication stem.');
      expect(pageQs[0].text).not.toContain('Draw a circle');
      expect(pageQs[0].subQuestions[0].text).toBe('Draw a circle around one mononucleotide.');
      expect(pageQs[1].subQuestions[0].text).toBe('State what is meant by genotype.');
      expect(out.missingBaseQs).toEqual(['4']);
    });

    it('hydrates nested Roman (3(a)(i)) and decimal (4.5.1) sub-parts without duplicating sub-questions into parent stem', async () => {
      const worldFormatsPaper = {
        id: 'official_world_formats',
        metadata: {
          exam_board: 'AQA',
          exam_code: '8464/B/1F',
          exam_series: 'June 2024',
        },
        questions: [
          {
            question_number: '1',
            question_text: 'Standalone Q1.',
          },
          {
            question_number: '3',
            question_text: 'Cardiac cycle lead-in.',
            sub_questions: [{ question_part: '3(a)(i)', question_text: 'Which row describes atrial systole?' }],
          },
          {
            question_number: '4',
            question_text: 'Cell division lead-in.',
            sub_questions: [{ question_part: '4.5.1', question_text: 'Calculate magnification.' }],
          },
        ],
      };

      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: '8464/B/1F',
        geometryResults: [{ is_cover_page: true, paper_code_hint: '8464/B/1F', exam_series: 'June 2024' }],
        allDbPapers: [worldFormatsPaper],
      }))!;

      const pageQs = [
        { questionNumber: '3', text: '', subQuestions: [{ part: 'ai', text: '' }] },
        { questionNumber: '4', text: '', subQuestions: [{ part: '5.1', text: '' }] },
      ];

      const out = backfillSkippedPrintedTextFromDb(pageQs, locked);
      expect(out.missingBaseQs).toEqual([]);
      expect(pageQs[0].text).toBe('Cardiac cycle lead-in.');
      expect(pageQs[0].subQuestions[0].text).toBe('Which row describes atrial systole?');
      expect(pageQs[1].text).toBe('Cell division lead-in.');
      expect(pageQs[1].subQuestions[0].text).toBe('Calculate magnification.');
    });

    it('rejects cached classification entries containing unhydrated empty sub-questions and uses cls_v4 cache keys', () => {
      const unhealthyCache = [
        {
          pageIndex: 0,
          result: {
            category: 'questionOnly' as const,
            reasoning: 'cached db-skip',
            questions: [
              {
                questionNumber: '4',
                text: 'DNA replication stem.',
                subQuestions: [{ part: 'ai', text: '' }],
              },
            ],
            apiUsed: 'gemini-helium',
            usageTokens: 0,
          },
        },
      ];
      const healthyWithWork = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer' as const,
            reasoning: 'student continuation',
            questions: [
              {
                questionNumber: '4',
                text: 'DNA replication stem.',
                subQuestions: [{ part: 'ai', text: '', studentWorkLines: [{ text: 'hydrogen bonds' }] }],
              },
            ],
            apiUsed: 'gemini-helium',
            usageTokens: 0,
          },
        },
      ];
      const healthyWithText = [
        {
          pageIndex: 0,
          result: {
            category: 'questionOnly' as const,
            reasoning: 'hydrated',
            questions: [
              {
                questionNumber: '4',
                text: 'DNA replication stem.',
                subQuestions: [{ part: 'ai', text: 'Draw a circle around one mononucleotide.' }],
              },
            ],
            apiUsed: 'gemini-helium',
            usageTokens: 0,
          },
        },
      ];

      expect(ClassificationService.isCachedClassificationHealthy(unhealthyCache as any)).toBe(false);
      expect(ClassificationService.isCachedClassificationHealthy(healthyWithWork as any)).toBe(true);
      expect(ClassificationService.isCachedClassificationHealthy(healthyWithText as any)).toBe(true);

      const healthyContainerStub = [
        {
          pageIndex: 0,
          result: {
            category: 'questionOnly' as const,
            reasoning: 'container stub',
            questions: [
              {
                questionNumber: '4',
                text: 'DNA replication stem.',
                subQuestions: [
                  { part: 'b', text: '' }, // Container stub with hydrated child 'bi' -> healthy!
                  { part: 'bi', text: 'Complete the diagram.' },
                ],
              },
            ],
            apiUsed: 'gemini-helium',
            usageTokens: 0,
          },
        },
      ];
      expect(ClassificationService.isCachedClassificationHealthy(healthyContainerStub as any)).toBe(true);

      const computeKey = (ClassificationService as any).computeImagesCacheKey.bind(ClassificationService);
      const key = computeKey([{ imageData: 'data:image/jpeg;base64,ABC' }], 'fast', false);
      expect(typeof key).toBe('string');
      expect(key).toHaveLength(64);
    });

    it('never leaks sub-question text across questions (e.g. Q1b/Q2c/Q3aii into Q4b/Q5b/Q5c/Q8aii)', async () => {
      const bioPaper = {
        id: 'official_bio_wbi11_oct_2020',
        metadata: {
          exam_board: 'Pearson Edexcel',
          exam_code: 'WBI11/01',
          exam_series: 'October/November 2020',
        },
        questions: [
          {
            question_number: '1',
            question_text: 'Protein stem.',
            sub_questions: [{ question_part: 'b', question_text: 'Table of protein bonds.' }],
          },
          {
            question_number: '2',
            question_text: 'Tiger stem.',
            sub_questions: [{ question_part: 'c', question_text: 'Phenotypic ratio of orange tigers.' }],
          },
          {
            question_number: '3',
            question_text: 'Cardiac cycle stem.',
            sub_questions: [{ question_part: 'aii', question_text: 'Explain why there is a delay of 0.01 s.' }],
          },
          {
            question_number: '4',
            question_text: 'DNA stem.',
            sub_questions: [
              { question_part: 'bi', question_text: 'Complete the Meselson-Stahl diagram.' },
              { question_part: 'bii', question_text: 'Dispersive theory MCQ.' },
            ],
          },
          {
            question_number: '5',
            question_text: 'Obesity stem.',
            sub_questions: [
              { question_part: 'bi', question_text: 'Glucomannan branching.' },
              { question_part: 'ci', question_text: 'Low-fat vs low-carb table.' },
            ],
          },
          {
            question_number: '8',
            question_text: 'LDL stem.',
            sub_questions: [
              { question_part: 'a', question_text: 'Compare triglyceride and phospholipid.' },
              { question_part: 'b', question_text: 'LDL cholesterol transport.' },
              { question_part: 'ci', question_text: 'Volume calculation.' },
              { question_part: 'cii', question_text: 'LDL graph evaluation.' },
            ],
          },
        ],
      };

      const locked = (await resolveSingleDbPaperCandidate({
        geoPaperCodeHint: 'WBI11/01',
        geometryResults: [{ is_cover_page: true, paper_code_hint: 'WBI11/01', exam_series: 'October/November 2020' }],
        allDbPapers: [bioPaper],
      }))!;

      // Container stubs 4b, 5b, 5c must NOT borrow Q1b/Q2c text and must NOT falsely trigger self-heal
      const q4q5 = [
        { questionNumber: '4', text: '', subQuestions: [{ part: 'b', text: '' }, { part: 'bi', text: '' }, { part: 'bii', text: '' }] },
        { questionNumber: '5', text: '', subQuestions: [{ part: 'b', text: '' }, { part: 'bi', text: '' }, { part: 'c', text: '' }, { part: 'ci', text: '' }] },
      ];
      const out45 = backfillSkippedPrintedTextFromDb(q4q5, locked);
      expect(q4q5[0].subQuestions[0].text).toBe('');
      expect(q4q5[1].subQuestions[0].text).toBe('');
      expect(q4q5[1].subQuestions[2].text).toBe('');
      expect(out45.missingBaseQs).toEqual([]);

      // Misread 8aii must NOT borrow Q3aii text and MUST trigger self-heal for Q8
      const q8 = [{ questionNumber: '8', text: '', subQuestions: [{ part: 'aii', text: '' }] }];
      const out8 = backfillSkippedPrintedTextFromDb(q8, locked);
      expect(q8[0].subQuestions[0].text).toBe('');
      expect(out8.missingBaseQs).toEqual(['8']);
    });
  });
});
