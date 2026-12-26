import { preInspectUploadedFiles } from './preInspectService';

jest.mock('../config/api', () => ({
  __esModule: true,
  default: { BASE_URL: 'https://api.example.com' },
}));

jest.mock('../config/firebase', () => ({
  auth: { currentUser: null },
}));

jest.mock('../utils/funnelTracker', () => ({
  setLatestPreInspectSessionId: jest.fn(),
}));

describe('preInspectUploadedFiles credit exhaustion handling', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('throws a typed credit error when the backend returns 403 credits_exhausted', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        error: 'You have exhausted your credits (-33.10 remaining). Please top up to continue.',
        credits_exhausted: true,
        remaining: -33.1,
      }),
    }) as unknown as typeof fetch;

    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'mock.pdf', {
      type: 'application/pdf',
    });

    await expect(preInspectUploadedFiles([pdf])).rejects.toMatchObject({
      message: 'You have exhausted your credits (-33.10 remaining). Please top up to continue.',
      credits_exhausted: true,
      remaining: -33.1,
    });
  });

  it('returns null for non-credit HTTP errors', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Internal server error' }),
    }) as unknown as typeof fetch;

    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'mock.pdf', {
      type: 'application/pdf',
    });

    await expect(preInspectUploadedFiles([pdf])).resolves.toBeNull();
  });
});
