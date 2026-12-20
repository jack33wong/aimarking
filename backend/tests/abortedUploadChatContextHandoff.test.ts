import { EventEmitter } from 'events';
import axios from 'axios';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { hasTypedStudentAnswerInText } from '../services/marking/MarkingScopeUtils.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import messagesRouter from '../routes/messages.js';
import { GuestUsageService } from '../services/guestUsageService.js';
import { FirestoreService } from '../services/firestoreService.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { DiagramBridgeService } from '../services/diagram/DiagramBridgeService.js';

jest.mock('../config/firebase.js', () => ({
  getFirestore: jest.fn(() => null),
  getFirebaseAuth: jest.fn(() => null),
  getUserRole: jest.fn(async () => 'student')
}));

jest.mock('../services/creditService.js', () => ({
  checkCredits: jest.fn(async () => ({ canProceed: true, remaining: 100 })),
  deductCredits: jest.fn(async () => undefined)
}));

const invokeChatRoute = async (body: any, authUser?: any) => {
  const layer = (messagesRouter as any).stack.find(
    (l: any) => l.route && l.route.path === '/chat' && l.route.methods?.post
  );
  if (!layer) {
    throw new Error('POST /chat route not found on messagesRouter');
  }

  const req: any = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: '/chat',
    path: '/chat',
    headers: {},
    ip: '127.0.0.1',
    body,
    user: authUser
  });

  let statusCode = 200;
  let jsonBody: any = undefined;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      jsonBody = payload;
      return this;
    }
  };

  const handlers = layer.route.stack.map((s: any) => s.handle);
  const routeHandler = handlers[handlers.length - 1];
  await routeHandler(req, res, (err: any) => {
    if (err) throw err;
  });

  return { status: statusCode, body: jsonBody };
};

const INSPECTOR_CALLS_PARAGRAPH =
  'Idea 1: Priestley uses Eva Smith to expose the struggle the working woman faced in the Edwardian era. Eva Smith is a victim of the rich men she meets.\n' +
  'Idea 2: As the play progresses, Priestley uses Gerald to show how the rich aristocrats treated poor, unfortunate working-class women such as Eva Smith.\n' +
  'Paragraph Response\n' +
  'Gerald casually mentions when the Inspector was investigating him, "She lived economically on what I have allowed." ' +
  'The noun "economically" shows how little he gave Eva Smith. The possessive pronoun "I" gives a sense of ownership.';

const buildSampleInspection = () =>
  ChatContextBuilder.buildUploadedFileInspectionSummary({
    geometryResults: [
      {
        is_marking_scheme: true,
        is_acceptable_quality: true,
        detected_subject: 'ENGLISH_LITERATURE',
        exam_board: 'AQA',
        evidence_text_snippet: 'Level 6 26–30+ Convincing, critical analysis and exploration',
        visual_observations: 'Screenshot of AQA GCSE English Literature mark scheme grid'
      },
      {
        is_marking_scheme: true,
        is_acceptable_quality: true,
        detected_subject: 'ENGLISH_LITERATURE',
        exam_board: 'AQA',
        evidence_text_snippet: 'AO1 — 12 marks, AO2 — 12 marks, AO3 — 6 marks',
        visual_observations: 'Screenshot showing AQA Literature AO weightings'
      }
    ],
    files: [
      { originalname: 'Screenshot_20261217_212144_Chrome.jpg' },
      { originalname: 'Screenshot_20261217_212138_Chrome.jpg' }
    ]
  });

describe('Aborted upload to follow-up chat context handoff', () => {
  beforeEach(() => {
    jest.spyOn(GuestUsageService, 'checkLimit').mockResolvedValue({ allowed: true, remaining: 10, limit: 10 } as any);
    jest.spyOn(GuestUsageService, 'incrementUsage').mockResolvedValue(undefined as any);
    jest.spyOn(AdminAlertService, 'markUserActive').mockImplementation(() => {});
    jest.spyOn(AdminAlertService, 'recordSessionTurn').mockImplementation(() => {});
    jest.spyOn(DiagramBridgeService, 'processDiagramHints').mockImplementation(async (text) => text);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('builds a Firestore-safe UploadedFileInspectionSummary with no undefined nested keys and formats it into inventoryPrompt', () => {
    const inspection = buildSampleInspection();
    expect(inspection).toBeDefined();
    expect(inspection?.examBoard).toBe('AQA');
    expect(inspection?.subject).toBe('English Literature');
    expect(inspection?.hasMarkScheme).toBe(true);
    expect(inspection?.items).toHaveLength(2);

    // Ensure no nested key has value === undefined (Firestore rejects nested undefined)
    const assertNoUndefined = (obj: any) => {
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          expect(v).not.toBeUndefined();
          assertNoUndefined(v);
        }
      }
    };
    assertNoUndefined(inspection);

    const inventory = ChatContextBuilder.formatSessionUploadInventory([
      {
        role: 'user',
        content: INSPECTOR_CALLS_PARAGRAPH,
        imageDataArray: [
          { originalFileName: 'Screenshot_20261217_212144_Chrome.jpg', url: 'https://storage.googleapis.com/bucket/s1.jpg', fileSize: 1000 },
          { originalFileName: 'Screenshot_20261217_212138_Chrome.jpg', url: 'https://storage.googleapis.com/bucket/s2.jpg', fileSize: 1000 }
        ]
      },
      {
        role: 'assistant',
        content: 'No academic questions or student work were detected in the uploaded image. Please upload an exam question paper or student homework.',
        uploadedFileInspection: inspection
      }
    ]);

    expect(inventory.detectedSubjectHint).toBe('English Literature');
    expect(inventory.inventoryPrompt).toContain('MARKING STOPPED WITH SYSTEM/VALIDATION MESSAGE');
    expect(inventory.inventoryPrompt).toContain('AQA');
    expect(inventory.inventoryPrompt).toContain('English Literature');
    expect(inventory.inventoryPrompt).toContain('Contains Mark Scheme/Rubric: Yes');
    expect(inventory.inventoryPrompt).toContain('Level 6 26–30+');
    expect(inventory.inventoryPrompt).toContain('AO1 — 12 marks');
  });

  it('attaches stored rubric screenshots and Pre-Inspect metadata in POST /api/messages/chat using callGeminiChat (forceJsonResponse=false)', async () => {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const axiosGetSpy = jest.spyOn(axios, 'get').mockResolvedValue({
      data: fakeJpeg,
      headers: { 'content-type': 'image/jpeg' }
    } as any);
    const callChatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: 'Based on your attached AQA mark scheme, this paragraph sits around Level 4 (16–20 / 30).',
      usageTokens: 320,
      inputTokens: 250,
      outputTokens: 70
    } as any);
    const callTextSpy = jest.spyOn(ModelProvider, 'callGeminiText');

    const inspection = buildSampleInspection();
    jest.spyOn(FirestoreService, 'getUnifiedSession').mockResolvedValue({
      id: 'sub-1797542579480-o1ctyb',
      userId: 'user-lit-1',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: INSPECTOR_CALLS_PARAGRAPH,
          imageDataArray: [
            { originalFileName: 'Screenshot_20261217_212144_Chrome.jpg', url: 'https://storage.googleapis.com/aimarking-bucket/s1.jpg', fileSize: 50000 },
            { originalFileName: 'Screenshot_20261217_212138_Chrome.jpg', url: 'https://storage.googleapis.com/aimarking-bucket/s2.jpg', fileSize: 50000 }
          ]
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'No academic questions or student work were detected in the uploaded image. Please upload an exam question paper or student homework.',
          uploadedFileInspection: inspection,
          detectedSubjectName: 'English Literature'
        }
      ]
    } as any);
    jest.spyOn(FirestoreService, 'addMessageToUnifiedSession').mockResolvedValue(undefined as any);

    const res = await invokeChatRoute(
      {
        message: 'Tell me what this student would get on this test',
        model: 'gemini-4-hydrogen',
        sessionId: 'sub-1797542579480-o1ctyb',
        contextQuestionId: 'all'
      },
      { uid: 'user-lit-1', email: 'salmanqamar417@gmail.com' }
    );

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(axiosGetSpy).toHaveBeenCalledTimes(2);
    expect(callTextSpy).not.toHaveBeenCalled();
    expect(callChatSpy).toHaveBeenCalledTimes(1);

    const [systemPrompt, userPrompt, attachedImages, _model, forceJson, _tracker, phase] = callChatSpy.mock.calls[0];
    expect(forceJson).toBe(false);
    expect(phase).toBe('contextChat');
    expect(Array.isArray(attachedImages)).toBe(true);
    expect(attachedImages).toHaveLength(2);
    expect((attachedImages as string[])[0]).toMatch(/^data:image\/jpeg;base64,/);

    expect(systemPrompt).toContain('GCSE English Literature');
    expect(systemPrompt).toContain('NEVER use Maths codes like [M1], [A1], [B1]');
    expect(userPrompt).toContain('AQA');
    expect(userPrompt).toContain('English Literature');
    expect(userPrompt).toContain('Level 6 26–30+');
    expect(userPrompt).toContain('AO1 — 12 marks');
    expect(userPrompt).toContain('Attached Session Images (Visual Context)');
  });

  it('falls back gracefully to callGeminiText while keeping Pre-Inspect metadata and ENGLISH_LITERATURE prompt when image download fails', async () => {
    jest.spyOn(axios, 'get').mockRejectedValue(new Error('network timeout'));
    const callChatSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
    const callTextSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: 'Using the extracted AQA English Literature criteria, this paragraph sits around Level 4.',
      usageTokens: 180,
      inputTokens: 140,
      outputTokens: 40
    } as any);

    const inspection = buildSampleInspection();
    jest.spyOn(FirestoreService, 'getUnifiedSession').mockResolvedValue({
      id: 'sub-fallback-1',
      userId: 'user-lit-2',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: INSPECTOR_CALLS_PARAGRAPH,
          imageDataArray: [
            { originalFileName: 'Screenshot_20261217_212144_Chrome.jpg', url: 'https://firebasestorage.googleapis.com/v0/b/test/o/s1.jpg', fileSize: 50000 }
          ]
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'No academic questions or student work were detected in the uploaded image. Please upload an exam question paper or student homework.',
          uploadedFileInspection: inspection
        }
      ]
    } as any);
    jest.spyOn(FirestoreService, 'addMessageToUnifiedSession').mockResolvedValue(undefined as any);

    const res = await invokeChatRoute(
      {
        message: 'What mark would this get?',
        model: 'gemini-4-hydrogen',
        sessionId: 'sub-fallback-1'
      },
      { uid: 'user-lit-2', email: 'student@example.com' }
    );

    expect(res.status).toBe(200);
    expect(callChatSpy).not.toHaveBeenCalled();
    expect(callTextSpy).toHaveBeenCalledTimes(1);

    const [systemPrompt, userPrompt] = callTextSpy.mock.calls[0];
    expect(systemPrompt).toContain('GCSE English Literature');
    expect(userPrompt).toContain('AQA');
    expect(userPrompt).toContain('English Literature');
    expect(userPrompt).toContain('Level 6 26–30+');
    expect(userPrompt).toContain('AO1 — 12 marks');
  });

  it('blocks untrusted non-Firebase/GCS hosts in loadUnmarkedSessionReferenceImages (SSRF guard)', async () => {
    const axiosGetSpy = jest.spyOn(axios, 'get');
    const result = await ChatContextBuilder.loadUnmarkedSessionReferenceImages([
      {
        role: 'user',
        content: 'Uploaded',
        imageDataArray: [
          { originalFileName: 'meta.jpg', url: 'http://169.254.169.254/latest/meta-data/', fileSize: 100 },
          { originalFileName: 'evil.jpg', url: 'https://evil.example.com/a.jpg', fileSize: 100 }
        ]
      }
    ]);

    expect(axiosGetSpy).not.toHaveBeenCalled();
    expect(result.images).toEqual([]);
    expect(result.fileNames).toEqual([]);
  });

  it('detects labeled essay/paragraph responses as typed student answers while still rejecting bare exam prompts', () => {
    expect(hasTypedStudentAnswerInText(INSPECTOR_CALLS_PARAGRAPH)).toBe(true);

    const bareExamPrompt =
      'English Literature question: How does Priestley present Gerald Croft in An Inspector Calls?\n' +
      'In your answer, you should write about:\n' +
      'how Gerald treats Eva Smith\n' +
      'how Priestley uses Gerald to expose upper-class attitudes.\n' +
      '(30)\n' +
      '(Total for Question 1 = 30 marks)';
    expect(hasTypedStudentAnswerInText(bareExamPrompt)).toBe(false);
  });

  it('does not download images or call callGeminiChat for already-marked sessions with markingContext', async () => {
    const axiosGetSpy = jest.spyOn(axios, 'get');
    const callChatSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
    const callTextSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: 'You earned 22/30 on this essay.',
      usageTokens: 100,
      inputTokens: 80,
      outputTokens: 20
    } as any);

    jest.spyOn(FirestoreService, 'getUnifiedSession').mockResolvedValue({
      id: 'sess-already-marked',
      userId: 'user-lit-3',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: 'My essay',
          imageDataArray: [
            { originalFileName: 'essay.jpg', url: 'https://storage.googleapis.com/aimarking-bucket/essay.jpg', fileSize: 40000 }
          ]
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Marked essay',
          markingContext: {
            sessionType: 'Marking',
            detectedSubject: 'ENGLISH_LITERATURE',
            totalQuestionsMarked: 1,
            overallScore: { awarded: 22, total: 30, percentage: 73, scoreText: '22/30' },
            questionResults: [
              { number: '1', text: 'Write about Gerald', scheme: '', totalMarks: 30, earnedMarks: 22, hasScheme: true, pageIndex: 0, parts: [] }
            ]
          }
        }
      ]
    } as any);
    jest.spyOn(FirestoreService, 'addMessageToUnifiedSession').mockResolvedValue(undefined as any);

    const res = await invokeChatRoute(
      {
        message: 'Why did I get 22/30?',
        model: 'gemini-4-hydrogen',
        sessionId: 'sess-already-marked'
      },
      { uid: 'user-lit-3', email: 'student@example.com' }
    );

    expect(res.status).toBe(200);
    expect(axiosGetSpy).not.toHaveBeenCalled();
    expect(callChatSpy).not.toHaveBeenCalled();
    expect(callTextSpy).toHaveBeenCalledTimes(1);
  });
});
