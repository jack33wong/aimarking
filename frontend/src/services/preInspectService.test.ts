import {
  preInspectUploadedFiles,
  selectLooseImageIndicesForPreInspect,
} from './preInspectService';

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

describe('selectLooseImageIndicesForPreInspect', () => {
  const mkFile = (name: string, type: string) =>
    new File([new Uint8Array([1, 2, 3])], name, { type });

  it('includes the first .png screenshot index for a 4 .jpeg + 2 .png fresh upload', () => {
    const files = [
      mkFile('IMG_7072.jpeg', 'image/jpeg'),
      mkFile('IMG_7073.jpeg', 'image/jpeg'),
      mkFile('IMG_7074.jpeg', 'image/jpeg'),
      mkFile('IMG_7075.jpeg', 'image/jpeg'),
      mkFile('IMG_7076.png', 'image/png'),
      mkFile('IMG_7077.png', 'image/png'),
    ];
    expect(selectLooseImageIndicesForPreInspect(files)).toEqual([0, 4, 5]);
  });

  it('selects [0, 3, 5] (first, mid, last) for 6 all-.jpeg files', () => {
    const files = Array.from({ length: 6 }, (_, i) =>
      mkFile(`IMG_${7072 + i}.jpeg`, 'image/jpeg')
    );
    expect(selectLooseImageIndicesForPreInspect(files)).toEqual([0, 3, 5]);
  });

  it('adds newly attached .png screenshot index even when 2 .jpeg files are already inspected', () => {
    const files = [
      mkFile('IMG_7072.jpeg', 'image/jpeg'),
      mkFile('IMG_7073.jpeg', 'image/jpeg'),
      mkFile('IMG_7074.jpeg', 'image/jpeg'),
      mkFile('IMG_7075.jpeg', 'image/jpeg'),
      mkFile('IMG_7076.png', 'image/png'),
      mkFile('IMG_7077.png', 'image/png'),
    ];
    expect(selectLooseImageIndicesForPreInspect(files, new Set([0, 2]))).toEqual([0, 2, 4]);
  });

  it('keeps existing 2 indices on incremental same-MIME .jpeg upload', () => {
    const files = Array.from({ length: 6 }, (_, i) =>
      mkFile(`IMG_${7072 + i}.jpeg`, 'image/jpeg')
    );
    expect(selectLooseImageIndicesForPreInspect(files, new Set([0, 1]))).toEqual([0, 1]);
  });
});
