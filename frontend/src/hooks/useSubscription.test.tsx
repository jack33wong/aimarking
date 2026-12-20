import React from 'react';
import '@testing-library/jest-dom';
import { render, waitFor, act } from '@testing-library/react';
import { useSubscription, _resetSubscriptionCacheForTests } from './useSubscription';
import EventManager, { EVENT_TYPES } from '../utils/eventManager';

let mockUser: { uid: string } | null = { uid: 'user-1' };

jest.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const makeSubscription = (uid: string, planId = 'pro') => ({
  id: `sub-${uid}`,
  userId: uid,
  email: `${uid}@example.com`,
  planId,
  billingCycle: 'monthly',
  amount: 990,
  currency: 'gbp',
  stripeSubscriptionId: `stripe-${uid}`,
  stripeCustomerId: `cus-${uid}`,
  status: 'active' as const,
  currentPeriodStart: Math.floor(Date.now() / 1000),
  currentPeriodEnd: Math.floor(Date.now() / 1000) + 86400,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const Consumer = ({ id }: { id: string }) => {
  const { planId, subscription } = useSubscription();
  return <div data-testid={id}>{subscription ? `${subscription.userId}:${planId}` : `none:${planId}`}</div>;
};

describe('useSubscription deduplication', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    _resetSubscriptionCacheForTests();
    mockUser = { uid: 'user-1' };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('fires only 1 fetch when 3 consumers mount concurrently', async () => {
    const fetchMock = jest.fn().mockImplementation(
      (url: string) =>
        new Promise((resolve) =>
          setTimeout(() => {
            const uid = url.includes('user-2') ? 'user-2' : 'user-1';
            resolve({
              ok: true,
              json: async () => ({
                hasSubscription: true,
                subscription: makeSubscription(uid, 'pro'),
              }),
            });
          }, 20)
        )
    );
    global.fetch = fetchMock as any;

    const { getByTestId } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
        <Consumer id="c3" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:pro');
      expect(getByTestId('c2')).toHaveTextContent('user-1:pro');
      expect(getByTestId('c3')).toHaveTextContent('user-1:pro');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces simultaneous SUBSCRIPTION_UPDATED events across mounted consumers', async () => {
    let callCount = 0;
    const fetchMock = jest.fn().mockImplementation(() => {
      callCount += 1;
      const planId = callCount === 1 ? 'pro' : 'ultra';
      return new Promise((resolve) =>
        setTimeout(() => {
          resolve({
            ok: true,
            json: async () => ({
              hasSubscription: true,
              subscription: makeSubscription('user-1', planId),
            }),
          });
        }, 20)
      );
    });
    global.fetch = fetchMock as any;

    const { getByTestId } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
        <Consumer id="c3" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:pro');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      EventManager.dispatch(EVENT_TYPES.SUBSCRIPTION_UPDATED);
    });

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:ultra');
      expect(getByTestId('c2')).toHaveTextContent('user-1:ultra');
      expect(getByTestId('c3')).toHaveTextContent('user-1:ultra');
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
              json: async () => ({
                hasSubscription: true,
                subscription: makeSubscription(uid, uid === 'user-2' ? 'ultra' : 'pro'),
              }),
            });
          }, 20)
        )
    );
    global.fetch = fetchMock as any;

    const { getByTestId, rerender } = render(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
        <Consumer id="c3" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-1:pro');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mockUser = { uid: 'user-2' };
    rerender(
      <>
        <Consumer id="c1" />
        <Consumer id="c2" />
        <Consumer id="c3" />
      </>
    );

    await waitFor(() => {
      expect(getByTestId('c1')).toHaveTextContent('user-2:ultra');
      expect(getByTestId('c2')).toHaveTextContent('user-2:ultra');
      expect(getByTestId('c3')).toHaveTextContent('user-2:ultra');
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/payment/user-subscription/user-2');
  });
});
