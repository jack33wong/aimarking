import { jest } from '@jest/globals';
import { SUBJECT_PROFILES, buildUniversalEnglishRubricFallback } from '../config/subjectProfiles.js';
import { getPrompt } from '../config/prompts.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { questionDetectionService } from '../services/marking/questionDetectionService.js';
import { MarkingServiceLocator } from '../services/marking/MarkingServiceLocator.js';
import {
  QuestionModeHandlerService,
  resolveQuestionModeThinkingOverride,
} from '../services/marking/QuestionModeHandlerService.js';
import { convertMarkingSchemeToPlainText } from '../services/marking/MarkingHelpers.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { SessionManagementService } from '../services/sessionManagementService.js';

describe('Question Mode & Generic Mode English Subject-Awareness Fixes (Problems A, B, C)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Problem A: MarkingSchemeOrchestrationService Generic Mode for LEVEL_OF_RESPONSE', () => {
    it('uses Universal English LoR rubric instead of 132 Maths M1/A1/B1 codes when found: false for ENGLISH_LANGUAGE', async () => {
      jest.spyOn(questionDetectionService, 'detectQuestion').mockResolvedValue({
        found: false,
        message: 'No match found'
      } as any);

      const q5Text = "'Students should spend less time on screens and more time outdoors.' Write an article for your school website in which you argue your point of view on this statement. (24 marks for content and organisation 16 marks for technical accuracy)";
      const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [{ text: q5Text, questionNumber: '5', sourceImageIndex: 0 }],
        { questions: [{ questionNumber: '5', text: q5Text }] },
        '8700/2',
        undefined,
        true,
        SUBJECT_PROFILES.ENGLISH_LANGUAGE
      );

      expect(result.detectionResults).toHaveLength(1);
      const match = result.detectionResults[0].detectionResult.match;
      expect(result.detectionResults[0].detectionResult.found).toBe(false);
      expect(match.isGeneric).toBe(true);
      expect(match.subject).toBe('GCSE English Language');
      expect(match.detectedSubject).toBe('ENGLISH_LANGUAGE');
      expect(match.markingScheme.questionMarks.marks).toEqual([]);
      expect(match.markingScheme.generalMarkingGuidance).toContain('UNIVERSAL GCSE ENGLISH LANGUAGE WRITING RUBRIC');
      expect(match.markingScheme.generalMarkingGuidance).toContain('AO5 Content & Organisation');
      expect(match.markingScheme.generalMarkingGuidance).toContain('AO6 Technical Accuracy');
      expect(match.markingScheme.generalMarkingGuidance).not.toContain('Prioritize correct mathematics');
      expect(match.markingScheme.generalMarkingGuidance).not.toContain('Use M1, M2, M3');
    });

    it('uses Universal English Literature LoR rubric when found: false for ENGLISH_LITERATURE', async () => {
      jest.spyOn(questionDetectionService, 'detectQuestion').mockResolvedValue({
        found: false,
        message: 'No match found'
      } as any);

      const litText = 'Explore how Shakespeare presents ambition in Macbeth. [30 marks]';
      const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [{ text: litText, questionNumber: '1', sourceImageIndex: 0 }],
        { questions: [{ questionNumber: '1', text: litText }] },
        '8702/1',
        undefined,
        true,
        SUBJECT_PROFILES.ENGLISH_LITERATURE
      );

      const match = result.detectionResults[0].detectionResult.match;
      expect(match.subject).toBe('GCSE English Literature');
      expect(match.detectedSubject).toBe('ENGLISH_LITERATURE');
      expect(match.markingScheme.questionMarks.marks).toEqual([]);
      expect(match.markingScheme.generalMarkingGuidance).toContain('UNIVERSAL GCSE ENGLISH LITERATURE LEVEL-OF-RESPONSE RUBRIC');
      expect(match.markingScheme.generalMarkingGuidance).not.toContain('Prioritize correct mathematics');
    });

    it('preserves sequential M1/A1/B1 rubric for MATHS Generic Mode (regression check)', async () => {
      jest.spyOn(questionDetectionService, 'detectQuestion').mockResolvedValue({
        found: false,
        message: 'No match found'
      } as any);

      const mathsText = 'Solve 3x + 7 = 22 [2 marks]';
      const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [{ text: mathsText, questionNumber: '1', sourceImageIndex: 0 }],
        { questions: [{ questionNumber: '1', text: mathsText }] },
        null,
        undefined,
        false,
        SUBJECT_PROFILES.MATHS
      );

      const match = result.detectionResults[0].detectionResult.match;
      expect(match.markingScheme.questionMarks.marks.length).toBeGreaterThan(0);
      expect(match.markingScheme.questionMarks.marks.some((m: any) => m.mark === 'M1')).toBe(true);
      expect(match.markingScheme.generalMarkingGuidance).toContain('Prioritize correct mathematics');
    });
  });

  describe('Problem B: Subject-aware Question Mode prompts & propagation', () => {
    it('getPrompt("marking.questionOnly.*") switches to English examiner prompts for ENGLISH_LANGUAGE and preserves Maths default', () => {
      const defaultSys = getPrompt('marking.questionOnly.system');
      expect(defaultSys).toContain('mathematics examiner');

      const engSys = getPrompt('marking.questionOnly.system', SUBJECT_PROFILES.ENGLISH_LANGUAGE);
      expect(engSys).toContain('GCSE English Language');
      expect(engSys).not.toContain('mathematics examiner');

      const defaultUser = getPrompt('marking.questionOnly.user', 'Solve x+1=2', 'M1 A1');
      expect(defaultUser).toContain('mathematics question');
      expect(defaultUser).toContain('You are a mathematician');

      const engUser = getPrompt('marking.questionOnly.user', 'Write an article...', 'AO5/AO6 rubric', SUBJECT_PROFILES.ENGLISH_LANGUAGE);
      expect(engUser).toContain('GCSE English Language');
      expect(engUser).toContain('NEVER use Maths mark codes');
      expect(engUser).not.toContain('mathematics question');
      expect(engUser).not.toContain('You are a mathematician');
      expect(engUser).not.toContain('<span class="mark-code">[M1]</span>');
      expect(engUser).not.toContain('<span class="marking-code">[M1]</span>');
      expect(engUser).not.toContain('class="mark-code"');
      expect(engUser).toContain('class="marking-code"');
      expect(engUser).toContain('at most ONE');
      expect(defaultUser).not.toContain('class="mark-code"');
      expect(defaultUser).toContain('class="marking-code"');
    });

    it('MarkingServiceLocator.generateChatResponse passes English prompts for questionOnly when subjectProfile is ENGLISH_LANGUAGE', async () => {
      const spy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: '<span class="model_question">Q5</span><div class="model_answer"><p>Sample</p></div>',
        usageTokens: 100,
        inputTokens: 60,
        outputTokens: 40
      } as any);

      await MarkingServiceLocator.generateChatResponse(
        'Write an article',
        'Write an article',
        'gemini-2.5-flash' as any,
        'questionOnly',
        false,
        undefined,
        false,
        undefined,
        undefined,
        SUBJECT_PROFILES.ENGLISH_LANGUAGE
      );

      expect(spy).toHaveBeenCalledTimes(1);
      const [sysPrompt, userPrompt] = spy.mock.calls[0];
      expect(sysPrompt).toContain('GCSE English Language');
      expect(sysPrompt).not.toContain('mathematics examiner');
      expect(userPrompt).not.toContain('Solve as a mathematician');
      expect(userPrompt).not.toContain('You are a mathematician');
      expect(userPrompt).toContain('NEVER use Maths mark codes');
    });

    it('QuestionModeHandlerService.handleQuestionMode propagates subjectProfile end-to-end in Generic English Mode', async () => {
      jest.spyOn(questionDetectionService, 'detectQuestion').mockResolvedValue({
        found: false,
        message: 'No match found'
      } as any);

      const geminiSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: '<span class="model_question">Write an article</span><div class="model_answer"><p>Compelling opening. <span class="marking-code">[AO5 L4: Tone]</span></p></div>',
        usageTokens: 120,
        inputTokens: 70,
        outputTokens: 50
      } as any);

      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'persistQuestionSession').mockResolvedValue({ sessionId: 'sess-test', unifiedSession: {} } as any);

      const q5Text = 'Write an article for your school website arguing your point of view. (24 marks for content and organisation 16 marks for technical accuracy)';
      const result = await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '5', text: q5Text }]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'base64', originalFileName: '8700_2_q5.png' } as any],
        files: [{ originalname: '8700_2_q5.png', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-2.5-flash',
        userId: 'user-1',
        submissionId: 'sub-test',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: '8700/2',
        subjectProfile: SUBJECT_PROFILES.ENGLISH_LANGUAGE
      });

      expect(geminiSpy).toHaveBeenCalledTimes(1);
      const [sysPrompt, userPrompt] = geminiSpy.mock.calls[0];
      expect(sysPrompt).toContain('GCSE English Language');
      expect(userPrompt).not.toContain('You are a mathematician');
      expect(userPrompt).toContain('UNIVERSAL GCSE ENGLISH LANGUAGE WRITING RUBRIC');
      expect(result.message.markingContext?.detectedSubject).toBe('ENGLISH_LANGUAGE');
      expect(result.message.markingContext?.examInfo?.subject).toBe('GCSE English Language');
    });
  });

  describe('Problem C: ChatContextBuilder excludes "General" and omits placeholder Exam line', () => {
    it('replaces "General" subject with resolvedProfile.displayName and omits "N/A Generic Question Unknown"', async () => {
      const ctx = await ChatContextBuilder.buildQuestionModeContext({
        detectedQuestion: {
          found: false,
          examPapers: [
            {
              examBoard: 'Unknown',
              examCode: 'Generic Question',
              examSeries: 'N/A',
              subject: 'General',
              tier: 'N/A',
              isGeneric: true,
              questions: [
                {
                  questionNumber: '5',
                  questionText: 'Write an article for your school website.',
                  marks: 40,
                  markingScheme: ''
                }
              ]
            }
          ]
        },
        subjectProfile: SUBJECT_PROFILES.ENGLISH_LANGUAGE,
        examPaperHint: '8700/2'
      });

      expect(ctx.detectedSubject).toBe('ENGLISH_LANGUAGE');
      expect(ctx.examInfo?.subject).toBe('GCSE English Language');

      const prompt = ChatContextBuilder.formatContextAsPrompt(ctx);
      expect(prompt).toContain('** Subject **: GCSE English Language');
      expect(prompt).not.toContain('N/A Generic Question Unknown');
      expect(prompt).not.toContain('** Subject **: General');
    });

    it('replaces "General" subject in buildMarkingContext as well', async () => {
      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '5',
            questionText: 'Write an article for your school website.',
            score: { awardedMarks: 30, totalMarks: 40 },
            annotations: []
          }
        ],
        questionDetection: {
          found: false,
          match: {
            board: 'Unknown',
            paperCode: 'Generic Question',
            year: 'N/A',
            tier: 'N/A',
            subject: 'General',
            paperTitle: 'General (No Match)'
          }
        },
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 30, totalMarks: 40, percentage: 75, scoreText: '30/40' }
      });

      expect(ctx.detectedSubject).toBe('ENGLISH_LANGUAGE');
      expect(ctx.examInfo?.subject).toBe('GCSE English Language');

      const prompt = ChatContextBuilder.formatContextAsPrompt(ctx);
      expect(prompt).toContain('** Subject **: GCSE English Language');
      expect(prompt).not.toContain('N/A Generic Question Unknown');
      expect(prompt).not.toContain('** Subject **: General');
    });
  });

  describe('LoR Rubric Non-Overlapping Mark Bands', () => {
    it('computes contiguous, non-overlapping Level 1-4 mark bands for 40-mark writing (24 AO5 + 16 AO6)', () => {
      const rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '5',
        questionText: 'Write an article for your school website.',
        totalMarks: 40
      });

      // AO5 (24 marks): 1-6, 7-12, 13-18, 19-24
      expect(rubric).toContain('19-24 marks');
      expect(rubric).toContain('13-18 marks');
      expect(rubric).toContain('7-12 marks');
      expect(rubric).toContain('1-6 marks');
      expect(rubric).not.toContain('18-24 marks');

      // AO6 (16 marks): 1-4, 5-8, 9-12, 13-16
      expect(rubric).toContain('13-16 marks');
      expect(rubric).toContain('9-12 marks');
      expect(rubric).toContain('5-8 marks');
      expect(rubric).toContain('1-4 marks');
      expect(rubric).not.toContain('12-16 marks');
    });

    it('computes contiguous, non-overlapping Level 1-4 mark bands for 20-mark Q4 and 8-mark Q2/Q3 reading', () => {
      const q4Rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '4',
        questionText: 'To what extent do you agree?',
        totalMarks: 20
      });
      expect(q4Rubric).toContain('16-20 marks');
      expect(q4Rubric).toContain('11-15 marks');
      expect(q4Rubric).toContain('6-10 marks');
      expect(q4Rubric).toContain('1-5 marks');

      const q2Rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '2',
        questionText: 'How does the writer use language?',
        totalMarks: 8
      });
      expect(q2Rubric).toContain('7-8 marks');
      expect(q2Rubric).toContain('5-6 marks');
      expect(q2Rubric).toContain('3-4 marks');
      expect(q2Rubric).toContain('1-2 marks');
    });
  });

  describe('SQA National 5 RUAE Question Mode Fixes (Passage Attachment, Attached MS & Point-Based Rubrics)', () => {
    it('does NOT misclassify SQA N5 Q5/Q6/Q7 reading questions as 40-mark GCSE Writing tasks', () => {
      const q5Rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '5',
        questionText: 'Look at lines 26–31. By referring to one example of language, explain how the writer makes it clear that Frankie is in control of the situation. (2)',
        paperCode: 'X824/75',
        board: 'SQA',
        totalMarks: 2
      });
      expect(q5Rubric).not.toContain('WRITING RUBRIC');
      expect(q5Rubric).not.toContain('AO5');
      expect(q5Rubric).toContain('POINT_BASED');
      expect(q5Rubric).toContain('2 Marks');

      const q6Rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '6',
        questionText: 'Look at lines 32–43. Using your own words as far as possible, explain which aspects of the song appealed to the writer. You should make six key points in your answer. (6)',
        paperCode: 'X824/75',
        board: 'SQA',
        totalMarks: 6
      });
      expect(q6Rubric).not.toContain('WRITING RUBRIC');
      expect(q6Rubric).toContain('OWN-WORDS COMPREHENSION RUBRIC');
      expect(q6Rubric).toContain('6 Marks');

      const q7Rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '7',
        questionText: 'Look at lines 44–52. Using your own words as far as possible, explain how listening to Taylor Swift has affected the writer. You should make four key points in your answer. (4)',
        paperCode: 'X824/75',
        board: 'SQA',
        totalMarks: 4
      });
      expect(q7Rubric).not.toContain('WRITING RUBRIC');
      expect(q7Rubric).toContain('OWN-WORDS COMPREHENSION RUBRIC');
      expect(q7Rubric).toContain('4 Marks');
    });

    it('attaches preserved referencePassagePages images via callGeminiChat (forceJsonResponse=false) and uses SQA point-based instructions', async () => {
      jest.spyOn(questionDetectionService, 'detectQuestion').mockResolvedValue({
        found: false,
        message: 'No match found'
      } as any);

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: '<span class="model_question">Look at lines 1–7...</span><div class="model_answer"><p>He is overly self-critical. <span class="marking-code">[1: own-words point]</span></p></div>',
        usageTokens: 150,
        inputTokens: 100,
        outputTokens: 50
      } as any);
      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText');

      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'persistQuestionSession').mockResolvedValue({ sessionId: 'sess-sqa', unifiedSession: {} } as any);

      const q1Text = 'Look at lines 1–7. Using your own words as far as possible, explain what impression we are given of the writer. You should make two key points in your answer. (2)';
      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '1', text: q1Text }]
        },
        standardizedPages: [{ pageIndex: 3, imageData: 'data:image/jpeg;base64,QPAGE', originalFileName: 'N5_2025.pdf' } as any],
        referencePassagePages: [
          { pageIndex: 1, imageData: 'data:image/jpeg;base64,PASSAGE1', originalFileName: 'N5_2025.pdf' } as any,
          { pageIndex: 2, imageData: 'data:image/jpeg;base64,PASSAGE2', originalFileName: 'N5_2025.pdf' } as any
        ],
        files: [{ originalname: 'N5_2025.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-sqa',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'X824/75 May 2025',
        subjectProfile: SUBJECT_PROFILES.ENGLISH_LANGUAGE,
        coverMeta: { examBoard: 'SQA', paperCode: 'X824/75', examSeries: 'May 2025', qualification: 'National 5' }
      });

      expect(textSpy).not.toHaveBeenCalled();
      expect(chatSpy).toHaveBeenCalledTimes(1);
      const [_sysPrompt, userPrompt, attachedImages, _model, forceJson, _tracker, phase] = chatSpy.mock.calls[0];
      expect(attachedImages).toEqual(['data:image/jpeg;base64,PASSAGE1', 'data:image/jpeg;base64,PASSAGE2']);
      expect(forceJson).toBe(false);
      expect(phase).toBe('questionMode');
      expect(userPrompt).toContain('[SOURCE PASSAGE / READING INSERT ATTACHED]');
      expect(userPrompt).toContain('SQA RUAE / POINT-BASED OWN-WORDS COMPREHENSION RUBRIC');
      expect(userPrompt).not.toContain('WRITING RUBRIC');
    });

    it('passes user-attached customMarkingScheme through QuestionModeHandlerService into orchestration', async () => {
      const orchSpy = jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValue({
        markingSchemesMap: new Map(),
        detectionStats: { totalQuestions: 1, detected: 1, notDetected: 0, withMarkingScheme: 1, withoutMarkingScheme: 0, bySimilarityRange: { high: 1, medium: 0, low: 0 }, questionDetails: [] },
        updatedClassificationResult: { category: 'questionOnly', questions: [{ questionNumber: '1', text: 'Look at lines 1-7. (2)' }] },
        detectionResults: [{
          question: { questionNumber: '1', text: 'Look at lines 1-7. (2)', sourceImageIndex: 0 },
          detectionResult: {
            found: true,
            match: {
              board: 'SQA',
              paperCode: 'X824/75',
              examSeries: 'May 2025',
              subject: 'English Language',
              questionNumber: '1',
              marks: 2,
              parentQuestionMarks: 2,
              markingScheme: {
                questionMarks: { marks: [{ mark: 'B1', answer: 'He is insecure / self-critical' }] }
              }
            }
          }
        }]
      } as any);

      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: '<span class="model_question">Q1</span><div class="model_answer"><p>He feels insecure. <span class="marking-code">[1]</span></p></div>',
        usageTokens: 100,
        inputTokens: 60,
        outputTokens: 40
      } as any);
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'persistQuestionSession').mockResolvedValue({ sessionId: 'sess-ms', unifiedSession: {} } as any);

      const customScheme = { examDetails: { board: 'SQA', paperCode: 'X824/75' }, questions: { '1': { marks: 2 } } };
      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '1', text: 'Look at lines 1-7. (2)' }]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'base64', originalFileName: 'N5_2025.pdf' } as any],
        files: [{ originalname: 'N5_2025.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-ms',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'X824/75 May 2025',
        subjectProfile: SUBJECT_PROFILES.ENGLISH_LANGUAGE,
        customMarkingScheme: customScheme
      });

      expect(orchSpy).toHaveBeenCalledTimes(1);
      expect(orchSpy.mock.calls[0][3]).toBe(customScheme);
    });

    it('serializes custom allQuestions mark schemes into plain text and never downgrades ENGLISH_LANGUAGE to MATHS on paperCode="Uploaded"', async () => {
      const sqaAllQuestionsScheme = {
        allQuestions: {
          '1': {
            totalMarks: 2,
            expected_response: 'Any two points.',
            possible_answers: [
              "'feeling worthless' glossed by eg he thinks he is of little value/he is insecure (1)",
              "'I always have been tough on myself' glossed by eg he has been constantly self-critical (1)"
            ]
          }
        },
        generalMarkingGuidance: 'Marking should always be positive.'
      };

      const plain = convertMarkingSchemeToPlainText(sqaAllQuestionsScheme, '1');
      expect(plain).toContain('Any two points.');
      expect(plain).toContain('feeling worthless');
      expect(plain).toContain('constantly self-critical');

      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValue({
        markingSchemesMap: new Map(),
        detectionStats: { totalQuestions: 1, detected: 1, notDetected: 0, withMarkingScheme: 1, withoutMarkingScheme: 0, bySimilarityRange: { high: 1, medium: 0, low: 0 }, questionDetails: [] },
        updatedClassificationResult: { category: 'questionOnly', questions: [{ questionNumber: '1', text: 'Look at lines 1–7. (2)' }] },
        detectionResults: [{
          question: { questionNumber: '1', text: 'Look at lines 1–7. (2)', sourceImageIndex: 0 },
          detectionResult: {
            found: true,
            match: {
              board: 'SQA',
              paperCode: 'Uploaded',
              examSeries: '2025',
              subject: 'General Subject',
              paperTitle: 'Custom Uploaded Marking Scheme',
              questionNumber: '1',
              marks: 2,
              parentQuestionMarks: 2,
              markingScheme: sqaAllQuestionsScheme
            }
          }
        }]
      } as any);

      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: '<span class="model_question">Q1</span><div class="model_answer"><p>He is insecure. <span class="marking-code">[1]</span></p></div>',
        usageTokens: 100,
        inputTokens: 60,
        outputTokens: 40
      } as any);
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'persistQuestionSession').mockResolvedValue({ sessionId: 'sess-sqa-2', unifiedSession: {} } as any);

      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '1', text: 'Look at lines 1–7. (2)' }]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'base64', originalFileName: 'N5_2025.pdf' } as any],
        files: [{ originalname: 'N5_2025.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-sqa-2',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'X824/75 May 2025',
        subjectProfile: SUBJECT_PROFILES.ENGLISH_LANGUAGE,
        coverMeta: { examBoard: 'SQA', paperCode: 'X824/75', examSeries: 'May 2025', qualification: 'National 5' }
      });

      expect(textSpy).toHaveBeenCalledTimes(1);
      const [sysPrompt, userPrompt] = textSpy.mock.calls[0];
      expect(sysPrompt).not.toContain('mathematics examiner');
      expect(userPrompt).not.toContain('following mathematics question');
      expect(userPrompt).toContain('Any two points.');
      expect(userPrompt).toContain('feeling worthless');
      expect(userPrompt).not.toContain('No marking scheme available.');
    });

    it('uses callGeminiText (never callGeminiChat) for plain text in QuestionMode and uses dbParentMarks instead of over-summing grouped sub-questions', async () => {
      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValue({
        detectionStats: { total: 4, found: 4 },
        detectionResults: ['2a', '2b', '2c', '2d'].map((qn, idx) => ({
          question: {
            questionNumber: qn,
            text: `Part ${qn} prompt text`,
            parentText: 'Most Bengal tigers are orange.',
            sourceImageIndex: 0
          },
          detectionResult: {
            found: true,
            match: {
              board: 'Pearson Edexcel',
              qualification: 'IAL',
              paperCode: 'WBI11/01',
              examSeries: 'October/November 2020',
              subject: 'Biology',
              questionNumber: '2',
              subQuestionNumber: qn.slice(1),
              marks: 6,
              parentQuestionMarks: 6,
              markingScheme: { questionMarks: { marks: [{ mark: '1', answer: `Answer ${idx + 1}` }] } }
            }
          }
        }))
      } as any);

      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: '<span class="model_question">Q2</span><div class="model_answer"><p>Model answer.</p></div>',
        usageTokens: 100,
        inputTokens: 60,
        outputTokens: 40
      } as any);
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'persistQuestionSession').mockResolvedValue({ sessionId: 'sess-wbi-q2', unifiedSession: {} } as any);

      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [
            {
              questionNumber: '2',
              text: 'Most Bengal tigers are orange.',
              subQuestions: ['a', 'b', 'c', 'd'].map((p) => ({ part: p, text: `Part 2${p} prompt text` }))
            }
          ]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'base64', originalFileName: 'WBI11_01.pdf' } as any],
        files: [{ originalname: 'WBI11_01.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-wbi-q2',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'WBI11/01 October/November 2020',
        subjectProfile: SUBJECT_PROFILES.UNIVERSAL_BYOMS,
        coverMeta: { examBoard: 'Pearson Edexcel', paperCode: 'WBI11/01', examSeries: 'October/November 2020', qualification: 'IAL' }
      });

      expect(chatSpy).not.toHaveBeenCalled();
      expect(textSpy).toHaveBeenCalledTimes(1);
      expect(textSpy.mock.calls[0][1]).toContain('MAXIMUM MARKS: 6');
      expect(textSpy.mock.calls[0][1]).not.toContain('MAXIMUM MARKS: 24');
      // Preserves sub-part labels instead of clobbering to bare "2"
      expect(textSpy.mock.calls[0][1]).toContain('(a) Part 2a prompt text');
      expect(textSpy.mock.calls[0][1]).toContain('(b) Part 2b prompt text');
      expect(textSpy.mock.calls[0][1]).toContain('(c) Part 2c prompt text');
      expect(textSpy.mock.calls[0][1]).toContain('(d) Part 2d prompt text');

      // Verify diagram-referencing question attaches valid page image even when official mark scheme exists
      chatSpy.mockResolvedValue({
        content: '<span class="model_question">Q3</span><div class="model_answer"><p>Diagram answer.</p></div>',
        usageTokens: 120,
        inputTokens: 70,
        outputTokens: 50
      } as any);
      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValueOnce({
        detectionStats: { total: 1, found: 1 },
        detectionResults: [
          {
            question: {
              questionNumber: '3a',
              text: 'The diagram illustrates the cardiac cycle. Calculate duration.',
              parentText: 'Cardiac cycle stem.',
              sourceImageIndex: 0
            },
            detectionResult: {
              found: true,
              match: {
                board: 'Pearson Edexcel',
                qualification: 'IAL',
                paperCode: 'WBI11/01',
                examSeries: 'October/November 2020',
                subject: 'Biology',
                questionNumber: '3',
                marks: 2,
                parentQuestionMarks: 2,
                markingScheme: { questionMarks: { marks: [{ mark: '1', answer: '0.32 s' }] } }
              }
            }
          }
        ]
      } as any);

      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '3', text: 'Cardiac cycle stem.', subQuestions: [{ part: 'a', text: 'The diagram illustrates the cardiac cycle. Calculate duration.' }] }]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'data:image/jpeg;base64,DIAGRAMPAGE', originalFileName: 'WBI11_01.pdf' } as any],
        files: [{ originalname: 'WBI11_01.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-wbi-q3',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'WBI11/01 October/November 2020',
        subjectProfile: SUBJECT_PROFILES.UNIVERSAL_BYOMS,
        coverMeta: { examBoard: 'Pearson Edexcel', paperCode: 'WBI11/01', examSeries: 'October/November 2020', qualification: 'IAL' }
      });

      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(chatSpy.mock.calls[0][2]).toEqual(['data:image/jpeg;base64,DIAGRAMPAGE']);
      chatSpy.mockClear();

      // Verify BYOMS/custom scheme without parentQuestionMarks still caps grouped sub-questions at parent marks (9, not 45)
      textSpy.mockClear();
      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValueOnce({
        detectionStats: { total: 5, found: 5 },
        detectionResults: ['3a', '3ai', '3aii', '3aiii', '3aiv'].map((qn) => ({
          question: {
            questionNumber: qn,
            text: `Part ${qn} prompt`,
            parentText: 'Cardiac cycle stem.',
            sourceImageIndex: 0
          },
          detectionResult: {
            found: true,
            match: {
              board: 'Pearson Edexcel',
              qualification: 'IAL',
              paperCode: 'WBI11/01',
              examSeries: 'October/November 2020',
              subject: 'Biology',
              questionNumber: '3',
              marks: 9,
              // parentQuestionMarks intentionally undefined (BYOMS/custom scheme shape)
              markingScheme: { questionMarks: { marks: [{ mark: '1', answer: 'ans' }] } }
            }
          }
        }))
      } as any);

      await QuestionModeHandlerService.handleQuestionMode({
        classificationResult: {
          category: 'questionOnly',
          questions: [{ questionNumber: '3', text: 'Cardiac cycle stem.', subQuestions: ['a', 'ai', 'aii', 'aiii', 'aiv'].map((p) => ({ part: p, text: `Part 3${p} prompt` })) }]
        },
        standardizedPages: [{ pageIndex: 0, imageData: 'base64', originalFileName: 'WBI11_01.pdf' } as any],
        files: [{ originalname: 'WBI11_01.pdf', buffer: Buffer.from('') } as any],
        actualModel: 'gemini-helium',
        userId: 'user-1',
        submissionId: 'sub-wbi-q3-byoms',
        req: { body: {} },
        res: { write: jest.fn(), end: jest.fn() } as any,
        startTime: Date.now(),
        logStep: () => () => {},
        usageTracker: undefined as any,
        suppressSseCompletion: true,
        examPaperHint: 'WBI11/01 October/November 2020',
        subjectProfile: SUBJECT_PROFILES.UNIVERSAL_BYOMS,
        coverMeta: { examBoard: 'Pearson Edexcel', paperCode: 'WBI11/01', examSeries: 'October/November 2020', qualification: 'IAL' }
      });

      expect(textSpy).toHaveBeenCalledTimes(1);
      expect(textSpy.mock.calls[0][1]).toContain('MAXIMUM MARKS: 9');
      expect(textSpy.mock.calls[0][1]).not.toContain('MAXIMUM MARKS: 45');

      // Also verify direct call to generateChatResponse with useOcrText=false and plain text does not route to callGeminiChat
      textSpy.mockClear();
      await MarkingServiceLocator.generateChatResponse(
        'Lead-in Context:\nPlain question text only',
        'Lead-in Context:\nPlain question text only',
        'gemini-helium' as any,
        'questionOnly',
        false,
        undefined,
        false,
        undefined,
        undefined,
        SUBJECT_PROFILES.UNIVERSAL_BYOMS
      );
      expect(chatSpy).not.toHaveBeenCalled();
      expect(textSpy).toHaveBeenCalledTimes(1);
    });

    it('resolveQuestionModeThinkingOverride keeps MEDIUM for essays/LoR/no-scheme/non-fast and drops structured official point-based Qs to LOW', () => {
      // Keeps MEDIUM: English Language / Literature LoR paradigm
      expect(
        resolveQuestionModeThinkingOverride({
          hasOfficialScheme: true,
          combinedMarkingScheme: 'AO5/AO6 guidance',
          combinedQuestionText: 'Write an article',
          paradigm: 'LEVEL_OF_RESPONSE',
          isFastTier: true,
        }).thinkingLevel
      ).toBeUndefined();

      // Keeps MEDIUM: Biology 6-mark LoR (Indicative Content / Level Descriptors)
      expect(
        resolveQuestionModeThinkingOverride({
          hasOfficialScheme: true,
          combinedMarkingScheme: 'Indicative Content: triplet code, degenerate, non-overlapping. Level Descriptors: L3 (5-6m)',
          combinedQuestionText: 'Explain the nature of the genetic code.',
          paradigm: 'POINT_BASED',
          maxSubQuestionMarks: 6,
          isFastTier: true,
        }).thinkingLevel
      ).toBeUndefined();

      // Keeps MEDIUM: Printed QWC asterisk *(a)
      expect(
        resolveQuestionModeThinkingOverride({
          hasOfficialScheme: true,
          combinedMarkingScheme: '- [1 mark] point',
          combinedQuestionText: '*(a) Explain the nature of the genetic code.',
          paradigm: 'POINT_BASED',
          maxSubQuestionMarks: 4,
          isFastTier: true,
        }).thinkingLevel
      ).toBeUndefined();

      // Keeps MEDIUM: No official mark scheme (solving from first principles)
      expect(
        resolveQuestionModeThinkingOverride({
          hasOfficialScheme: false,
          combinedMarkingScheme: '',
          combinedQuestionText: 'State the probability.',
          paradigm: 'POINT_BASED',
          maxSubQuestionMarks: 1,
          isFastTier: true,
        }).thinkingLevel
      ).toBeUndefined();

      // Keeps MEDIUM/HIGH: Non-fast tier (thinking / pro)
      expect(
        resolveQuestionModeThinkingOverride({
          hasOfficialScheme: true,
          combinedMarkingScheme: '- [1 mark] combination of alleles',
          combinedQuestionText: 'State what is meant by genotype. (1)',
          paradigm: 'POINT_BASED',
          maxSubQuestionMarks: 1,
          isFastTier: false,
        }).thinkingLevel
      ).toBeUndefined();

      // Drops to LOW: Structured point-based official scheme on fast tier (e.g. Bio Q1-Q5, Q7, short Maths)
      const lowDecision = resolveQuestionModeThinkingOverride({
        hasOfficialScheme: true,
        combinedMarkingScheme: 'Part 2a: - [1 mark] combination of alleles\nPart 2b: - [1 mark] 1 in 2',
        combinedQuestionText: 'State what is meant by genotype. (1)',
        paradigm: 'POINT_BASED',
        maxSubQuestionMarks: 3,
        standaloneTotalMarks: 6,
        isGrouped: true,
        isFastTier: true,
      });
      expect(lowDecision).toEqual({
        thinkingLevel: 'LOW',
        forceThinkingLevel: true,
        reason: 'official_point_based_scheme',
      });
    });
  });
});
