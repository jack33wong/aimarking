const mockStore = new Map<string, any>();
const txCreateMock = jest.fn();
const txGetMock = jest.fn();
const docGetMock = jest.fn();
const runTransactionMock = jest.fn();
const startNewUserWatchTimerMock = jest.fn();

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
        };
      },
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

import { getUserCredits } from '../services/creditService.js';

describe('creditService.getUserCredits', () => {
  beforeEach(() => {
    mockStore.clear();
    txCreateMock.mockClear();
    txGetMock.mockClear();
    docGetMock.mockClear();
    runTransactionMock.mockClear();
    startNewUserWatchTimerMock.mockClear();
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
