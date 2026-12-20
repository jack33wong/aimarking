import React from 'react';
import '@testing-library/jest-dom';
import { render, waitFor, act } from '@testing-library/react';
import { useCredits, _resetCreditCacheForTests } from './useCredits';
import EventManager from '../utils/eventManager';

let mockUser: { uid: string } | null = { uid: 'user-1' };

jest.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const makeCredits = (uid: string, remainingCredits = 10) => ({
  userId: uid,
  planId: 'free' as const,
  totalCredits: 10,
  usedCredits: 10 - remainingCredits,
  remainingCredits,
  resetDate: Date.now() + 86400000,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const Consumer = ({ id }: { id: string }) => {
  const { credits } = useCredits();
  return <div data-testid={id}>{credits ? `${credits.userId}:${credits.remainingCredits}` : 'none'}</div>;
};

describe('useCredits deduplication', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    _resetCreditCacheForTests();
    mockUser = { uid: 'user-1' };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('fires only 1 fetch when 2 consumers mount concurrently', async () => {
    const fetchMock = jest.fn().mockImplementation(
      (url: string) =>
        new Promise((resolve) =>
          setTimeout(() => {
            const uid = url.includes('user-2') ? 'user-2' : 'user-1';
            resolve({
              ok: true,
              json: async () => makeCredits(uid, 10),
            });
          }, 20)
        )
    );
    global.fetch = fetchMock as any;

    const { getByTestId } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:10');
      expect(getByTestId('c2')).toHaveTextContent('user-1:10');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces simultaneous refreshCredits events across mounted consumers', async () => {
    let callCount = 0;
    const fetchMock = jest.fn().mockImplementation(() => {
      callCount += 1;
      const balance = callCount === 1 ? 10 : 7;
      return new Promise((resolve) =>
        setTimeout(() => {
          resolve({
            ok: true,
            json: async () => makeCredits('user-1', balance),
          });
        }, 20)
      );
    });
    global.fetch = fetchMock as any;

    const { getByTestId } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:10');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      EventManager.dispatch('refreshCredits');
    });

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:7');
      expect(getByTestId('c2')).toHaveTextContent('user-1:7');
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears cache and fires 1 fetch when switching user.uid', async () => {
    const fetchMock = jest.fn().mockImplementation(
      (url: string) =>
        new Promise((resolve) =>
          setTimeout(() => {
            const uid = url.includes('user-2') ? 'user-2' : 'user-1';
            resolve({
              ok: true,
              json: async () => makeCredits(uid, uid === 'user-2' ? 25 : 10),
            });
          }, 20)
        )
    );
    global.fetch = fetchMock as any;

    const { getByTestId, rerender } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:10');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mockUser = { uid: 'user-2' };
    rerender(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-2:25');
      expect(getByTestId('c2')).toHaveTextContent('user-2:25');
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/credits/user-2');
  });
});
