const mockStore = new Map<string, any>();
const txCreateMock = jest.fn();
const txGetMock = jest.fn();
const docGetMock = jest.fn();
const docUpdateMock = jest.fn();
const runTransactionMock = jest.fn();
const startNewUserWatchTimerMock = jest.fn();
const getUserByEmailMock = jest.fn();

// Serialize transactions just like Firestore optimistic concurrency control
let txChain: Promise<any> = Promise.resolve();

jest.mock('../config/firebase.js', () => ({
  getFirestore: () => ({
    collection: (name: string) => ({
      doc: (id: string) => {
        const key = `${name}/${id}`;
        return {
          key,
          get: async () => {
            docGetMock(key);
            // Yield microtask so concurrent callers all observe the initial miss before tx starts
            await Promise.resolve();
            const data = mockStore.get(key);
            return {
              exists: data !== undefined,
              data: () => data,
            };
          },
          set: async (data: any) => {
            mockStore.set(key, data);
          },
          update: async (patch: any) => {
            docUpdateMock(key, patch);
            if (!mockStore.has(key)) {
              const err: any = new Error(`Document not found: ${key}`);
              err.code = 5;
              throw err;
            }
            mockStore.set(key, { ...mockStore.get(key), ...patch });
          },
        };
      },
      where: (field: string, op: string, value: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const prefix = `${name}/`;
            const matches: any[] = [];
            for (const [key, data] of mockStore.entries()) {
              if (!key.startsWith(prefix)) continue;
              if (op === '==' && data?.[field] === value) {
                matches.push({ data: () => data });
                if (matches.length >= n) break;
              }
            }
            return {
              empty: matches.length === 0,
              docs: matches,
            };
          },
        }),
      }),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      runTransactionMock();
      const execute = async () => {
        const tx = {
          get: async (docRef: any) => {
            txGetMock(docRef.key);
            const data = mockStore.get(docRef.key);
            return {
              exists: data !== undefined,
              data: () => data,
            };
          },
          create: (docRef: any, data: any) => {
            if (mockStore.has(docRef.key)) {
              const err: any = new Error(`Document already exists: ${docRef.key}`);
              err.code = 6; // ALREADY_EXISTS
              throw err;
            }
            txCreateMock(docRef.key, data);
            mockStore.set(docRef.key, data);
          },
        };
        return fn(tx);
      };
      const result = txChain.then(execute, execute);
      txChain = result.catch(() => {});
      return result;
    },
  }),
  getFirebaseAuth: () => ({
    getUserByEmail: (...args: any[]) => getUserByEmailMock(...args),
  }),
}));

jest.mock('../services/AdminAlertService.js', () => ({
  AdminAlertService: {
    startNewUserWatchTimer: (...args: any[]) => startNewUserWatchTimerMock(...args),
  },
}));

jest.mock('../config/credit.config.js', () => ({
  CREDIT_CONFIG: {
    planCredits: {
      free: 10,
      pro: 100,
      ultra: 300,
      admin_test: 9999,
    },
  },
  costToCredits: (cost: number) => Math.ceil(cost * 100),
}));

import { getUserCredits, adminAdjustCredits, resolveUserId } from '../services/creditService.js';

describe('creditService.getUserCredits', () => {
  beforeEach(() => {
    mockStore.clear();
    txCreateMock.mockClear();
    txGetMock.mockClear();
    docGetMock.mockClear();
    docUpdateMock.mockClear();
    runTransactionMock.mockClear();
    startNewUserWatchTimerMock.mockClear();
    getUserByEmailMock.mockReset();
    txChain = Promise.resolve();
  });

  it('initializes a new user only once across 3 concurrent requests', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const [c1, c2, c3] = await Promise.all([
        getUserCredits('new-uid'),
        getUserCredits('new-uid'),
        getUserCredits('new-uid'),
      ]);

      expect(txCreateMock).toHaveBeenCalledTimes(1);
      expect(startNewUserWatchTimerMock).toHaveBeenCalledTimes(1);
      expect(startNewUserWatchTimerMock).toHaveBeenCalledWith('new-uid');

      expect(c1.remainingCredits).toBe(10);
      expect(c2).toEqual(c1);
      expect(c3).toEqual(c1);

      const initLogs = logSpy.mock.calls.filter(([msg]) =>
        String(msg).includes('Initializing missing credit record')
      );
      const initializedLogs = logSpy.mock.calls.filter(([msg]) =>
        String(msg).includes('Initialized 10 credits')
      );
      expect(initLogs).toHaveLength(1);
      expect(initializedLogs).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('uses the fast-path read without a transaction once the record exists', async () => {
    const first = await getUserCredits('existing-uid');
    expect(runTransactionMock).toHaveBeenCalledTimes(1);
    expect(txCreateMock).toHaveBeenCalledTimes(1);

    runTransactionMock.mockClear();
    txCreateMock.mockClear();
    startNewUserWatchTimerMock.mockClear();

    const second = await getUserCredits('existing-uid');
    expect(second).toEqual(first);
    expect(runTransactionMock).not.toHaveBeenCalled();
    expect(txCreateMock).not.toHaveBeenCalled();
    expect(startNewUserWatchTimerMock).not.toHaveBeenCalled();
  });
});

describe('creditService.adminAdjustCredits', () => {
  beforeEach(() => {
    mockStore.clear();
    docUpdateMock.mockClear();
    getUserByEmailMock.mockReset();
    mockStore.set('userCredits/uid-123', {
      userId: 'uid-123',
      planId: 'ultra',
      totalCredits: 600,
      usedCredits: 107.38,
      remainingCredits: 492.62,
      resetDate: 1800000000000,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
  });

  it('adds positive adjustment with exact 2-decimal rounding and returns updated credits', async () => {
    const updated = await adminAdjustCredits('uid-123', 100);
    expect(updated.totalCredits).toBe(600);
    expect(updated.remainingCredits).toBe(592.62);
    expect(updated.usedCredits).toBe(7.38);
    expect(mockStore.get('userCredits/uid-123')).toMatchObject({
      totalCredits: 600,
      remainingCredits: 592.62,
      usedCredits: 7.38,
    });
  });

  it('subtracts negative adjustment and floors remainingCredits at 0', async () => {
    const updated = await adminAdjustCredits('uid-123', -100);
    expect(updated.remainingCredits).toBe(392.62);
    expect(updated.usedCredits).toBe(207.38);

    const floored = await adminAdjustCredits('uid-123', -999);
    expect(floored.remainingCredits).toBe(0);
    expect(floored.usedCredits).toBe(600);
  });

  it('allows positive adjustment exceeding usedCredits', async () => {
    const updated = await adminAdjustCredits('uid-123', 600);
    expect(updated.remainingCredits).toBe(1092.62);
    expect(updated.usedCredits).toBe(-492.62);
  });

  it('throws when no credit record exists for user', async () => {
    await expect(adminAdjustCredits('missing-uid', 100)).rejects.toThrow(
      'Credits not initialized for this user'
    );
  });
});

describe('creditService.resolveUserId', () => {
  beforeEach(() => {
    mockStore.clear();
    getUserByEmailMock.mockReset();
  });

  it('returns non-email UID unchanged', async () => {
    await expect(resolveUserId('abc-uid-123')).resolves.toBe('abc-uid-123');
    expect(getUserByEmailMock).not.toHaveBeenCalled();
  });

  it('resolves email case-insensitively and trimmed via userSubscriptions', async () => {
    mockStore.set('userSubscriptions/sub-1', {
      userId: 'resolved-uid-1',
      email: 'ayechanthadar.appleid@gmail.com',
    });

    await expect(resolveUserId('  AyeChanthadar.AppleId@gmail.com  ')).resolves.toBe(
      'resolved-uid-1'
    );
    expect(getUserByEmailMock).not.toHaveBeenCalled();
  });

  it('falls back to Firebase Auth when email is not in userSubscriptions', async () => {
    getUserByEmailMock.mockResolvedValue({ uid: 'auth-uid-2' });

    await expect(resolveUserId('Fallback@Example.com')).resolves.toBe('auth-uid-2');
    expect(getUserByEmailMock).toHaveBeenCalledWith('fallback@example.com');
  });

  it('returns null when neither Firestore nor Firebase Auth finds the email', async () => {
    getUserByEmailMock.mockRejectedValue(new Error('auth/user-not-found'));

    await expect(resolveUserId('nobody@example.com')).resolves.toBeNull();
  });
});
