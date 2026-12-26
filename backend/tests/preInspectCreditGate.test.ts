import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Request, Response } from 'express';

const mockCheckCredits = jest.fn<any>();
const mockInspectFiles = jest.fn<any>();
const mockRecordSessionTurn = jest.fn<any>();

jest.mock('../services/creditService.js', () => ({
  checkCredits: mockCheckCredits,
  deductCredits: jest.fn(),
}));

jest.mock('../services/marking/PreInspectService.js', () => ({
  PreInspectService: {
    inspectFiles: mockInspectFiles,
    peekCachedInspectionSummary: jest.fn(),
  },
}));

jest.mock('../services/AdminAlertService.js', () => ({
  AdminAlertService: {
    recordSessionTurn: mockRecordSessionTurn,
    notifyCrash: jest.fn(),
    notifyMarkingLog: jest.fn(),
    extractUploadedFileLinksFromResult: jest.fn(() => []),
    uploadFilesForLog: jest.fn(async () => []),
  },
}));

import { MarkingController } from '../controllers/MarkingController.js';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res as Response & { statusCode: number; body: any };
}

function createMockFile(name = 'mock.pdf'): Express.Multer.File {
  const buf = Buffer.from('%PDF-1.4 mock');
  return {
    fieldname: 'files',
    originalname: name,
    encoding: '7bit',
    mimetype: 'application/pdf',
    buffer: buf,
    size: buf.length,
  } as Express.Multer.File;
}

function createMockPreInspectResult() {
  return {
    preInspectToken: 'pi-test-token',
    overallStatus: 'ready',
    docType: 'student_work',
    isWarning: false,
    markSchemeSource: 'none',
    hasMarkScheme: false,
    requiresMarkScheme: false,
    hasHandwriting: true,
    bannerTitle: 'Ready to mark',
    bannerMessage: '',
    perFileRoles: [],
    suggestions: [],
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      requestCount: 1,
      costUsd: 0.001,
    },
    durationMs: 50,
  };
}

describe('MarkingController.preInspectFiles credit gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInspectFiles.mockResolvedValue(createMockPreInspectResult());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('blocks credit-exhausted authenticated users with 403 and skips inspection and digest recording', async () => {
    mockCheckCredits.mockResolvedValue({
      canProceed: false,
      warning: '❌ You have exhausted your credits (-33.10 remaining). Please top up to continue using AI features.',
      remaining: -33.1,
      errorCode: 'CREDITS_EXHAUSTED',
      creditsNeeded: 0.5,
    });

    const req = {
      files: [createMockFile('Zeyad Mock 4 (1).pdf')],
      body: {},
      headers: {},
      ip: '127.0.0.1',
      get: jest.fn(() => 'Jest/1.0'),
      user: { uid: 'user-exhausted', email: 'guestlies@gmail.com' },
      userPlan: 'free',
    } as unknown as Request;
    const res = createMockRes();

    await MarkingController.preInspectFiles(req, res);

    expect(mockCheckCredits).toHaveBeenCalledWith('user-exhausted', 0.005, 'free');
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      error: '❌ You have exhausted your credits (-33.10 remaining). Please top up to continue using AI features.',
      credits_exhausted: true,
      remaining: -33.1,
    });
    expect(mockInspectFiles).not.toHaveBeenCalled();
    expect(mockRecordSessionTurn).not.toHaveBeenCalled();
  });

  it('allows authenticated users with remaining credits to run pre-inspect', async () => {
    mockCheckCredits.mockResolvedValue({
      canProceed: true,
      remaining: 10,
    });

    const req = {
      files: [createMockFile('mock.pdf')],
      body: {},
      headers: {},
      ip: '127.0.0.1',
      get: jest.fn(() => 'Jest/1.0'),
      user: { uid: 'user-ok', email: 'ok@example.com' },
      userPlan: 'free',
    } as unknown as Request;
    const res = createMockRes();

    await MarkingController.preInspectFiles(req, res);

    expect(mockCheckCredits).toHaveBeenCalledWith('user-ok', 0.005, 'free');
    expect(mockInspectFiles).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.body.preInspectToken).toBe('pi-test-token');
  });

  it('bypasses credit check for guest users so auth-wall conversion flow is preserved', async () => {
    const req = {
      files: [createMockFile('guest-mock.pdf')],
      body: {},
      headers: { 'x-forwarded-for': '46.40.250.1' },
      ip: '127.0.0.1',
      get: jest.fn(() => 'Jest/1.0'),
      userPlan: 'free',
    } as unknown as Request;
    const res = createMockRes();

    await MarkingController.preInspectFiles(req, res);

    expect(mockCheckCredits).not.toHaveBeenCalled();
    expect(mockInspectFiles).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.body.preInspectToken).toBe('pi-test-token');
  });
});
