import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import Sidebar from './Sidebar';
import EventManager, { EVENT_TYPES } from '../../utils/eventManager';

let mockJobsBySessionId: Record<string, any> = {};
let mockAuthState: { user: any; loading: boolean; isAdmin: () => boolean } = {
  user: { uid: 'user-1' },
  loading: false,
  isAdmin: () => false,
};
let mockIntersectionCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
const mockGetAuthToken = jest.fn().mockResolvedValue('mock-token');
const mockGetMarkingHistoryFromSessions = jest.fn();

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthState.user,
    loading: mockAuthState.loading,
    getAuthToken: mockGetAuthToken,
    isAdmin: mockAuthState.isAdmin,
  }),
}));

jest.mock('../../contexts/MarkingJobContext', () => ({
  useMarkingJob: () => ({
    jobsBySessionId: mockJobsBySessionId,
    unreadSessionIds: {},
    dismissJob: jest.fn(),
    markSessionRead: jest.fn(),
  }),
}));

jest.mock('../../hooks/useSubscription', () => ({
  useSubscription: () => ({
    checkPermission: () => true,
    loading: false,
  }),
}));

jest.mock('../../services/markingHistoryService', () => ({
  __esModule: true,
  default: {
    getMarkingHistoryFromSessions: (...args: any[]) => mockGetMarkingHistoryFromSessions(...args),
    deleteSession: jest.fn(),
    updateSession: jest.fn(),
  },
}));

jest.mock('../../services/markingApiService', () => ({
  simpleSessionService: {
    clearAllSessions: jest.fn(),
    updateSidebarSessionsBatch: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
    getCurrentSession: jest.fn(() => null),
    setCurrentSession: jest.fn(),
  },
}));

describe('Sidebar processing title sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAuthToken.mockResolvedValue('mock-token');
    mockJobsBySessionId = {};
    mockAuthState = {
      user: { uid: 'user-1' },
      loading: false,
      isAdmin: () => false,
    };
    mockIntersectionCallback = null;
    // IntersectionObserver mock for JSDOM
    const observeSpy = jest.fn();
    (global as any).IntersectionObserver = class {
      constructor(cb: any) {
        mockIntersectionCallback = cb;
      }
      observe(el: any) { observeSpy(el); }
      unobserve() {}
      disconnect() {}
    };
    (global as any).__observeSpy = observeSpy;
  });

  it('displays "Processing..." for a processing session with fallback title and updates to real title on completion', async () => {
    mockGetMarkingHistoryFromSessions.mockResolvedValue({
      success: true,
      sessions: [
        {
          id: 'sub-999',
          title: 'Chat Session',
          messageType: 'Marking',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    mockJobsBySessionId = {
      'sub-999': { sessionId: 'sub-999', title: 'Processing...', status: 'processing' },
    };

    const { rerender } = render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Processing...')).toBeInTheDocument();
    });
    expect(screen.getByTitle('Processing')).toBeInTheDocument();

    // Simulate job completion and SESSION_UPDATED with real title
    mockJobsBySessionId = {};
    act(() => {
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, {
        session: {
          id: 'sub-999',
          title: 'AQA Physics 7408 Paper 1',
          messageType: 'Marking',
          updatedAt: '2026-01-01T00:01:00Z',
        },
      });
    });

    rerender(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('AQA Physics 7408 Paper 1')).toBeInTheDocument();
    });
    expect(screen.queryByText('Processing...')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Processing')).not.toBeInTheDocument();
  });

  it('displays "Processing..." for a processing session even when prior title was "Upload Issue", then updates to real title on completion', async () => {
    mockGetMarkingHistoryFromSessions.mockResolvedValue({
      success: true,
      sessions: [
        {
          id: 'sub-upload-issue',
          title: 'Upload Issue',
          messageType: 'Marking',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    mockJobsBySessionId = {
      'sub-upload-issue': { sessionId: 'sub-upload-issue', title: 'Processing...', status: 'processing' },
    };

    const { rerender } = render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Processing...')).toBeInTheDocument();
    });
    expect(screen.queryByText('Upload Issue')).not.toBeInTheDocument();
    expect(screen.getByTitle('Processing')).toBeInTheDocument();

    mockJobsBySessionId = {};
    act(() => {
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, {
        session: {
          id: 'sub-upload-issue',
          title: 'Edexcel Maths 1MA1 Paper 2',
          messageType: 'Marking',
          updatedAt: '2026-01-01T00:01:00Z',
        },
      });
    });

    rerender(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Edexcel Maths 1MA1 Paper 2')).toBeInTheDocument();
    });
    expect(screen.queryByText('Processing...')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Processing')).not.toBeInTheDocument();
  });

  it('fetches All Users directly on admin login/refresh with page size 20 and shows the latest session', async () => {
    mockAuthState = {
      user: null,
      loading: true,
      isAdmin: () => false,
    };
    mockGetMarkingHistoryFromSessions.mockResolvedValue({
      success: true,
      rawCount: 1,
      sessions: [
        {
          id: 'sub-latest-rs',
          title: 'AQA RS 8062/11 Buddhism',
          userId: 'free-user-1',
          userEmail: 't.haider.s2020@gmail.com',
          messageType: 'Question',
          createdAt: '2026-12-10T12:54:16.000Z',
          updatedAt: '2026-12-10T12:54:16.000Z',
          lastMessage: { content: 'Model Answers Generated', role: 'assistant' },
        },
      ],
    });

    const { rerender } = render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    expect(mockGetMarkingHistoryFromSessions).not.toHaveBeenCalled();

    // Simulate Firebase Auth resolving with an admin user
    mockAuthState = {
      user: { uid: 'admin-1', isAdmin: true },
      loading: false,
      isAdmin: () => true,
    };

    rerender(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('AQA RS 8062/11 Buddhism')).toBeInTheDocument();
    });

    // Should have fetched 'all' directly with limit 20, compact mode, and without a wasted 'admin-1' fetch
    expect(mockGetMarkingHistoryFromSessions).toHaveBeenCalledTimes(1);
    expect(mockGetMarkingHistoryFromSessions).toHaveBeenCalledWith(
      'all',
      20,
      'mock-token',
      undefined,
      null,
      null,
      expect.objectContaining({ compact: true, favorite: false })
    );
  });

  it('loads additional pages on demand when scrolling to the bottom', async () => {
    const firstPage = Array.from({ length: 20 }, (_, i) => ({
      id: `sub-page1-${i}`,
      title: `Session P1 #${i}`,
      messageType: 'Marking',
      createdAt: new Date(Date.UTC(2026, 11, 10, 12, 59 - i, 0)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 10, 12, 59 - i, 0)).toISOString(),
      lastMessage: { content: 'Done', role: 'assistant' },
    }));

    const secondPage = [
      {
        id: 'sub-page2-0',
        title: 'Session P2 #0',
        messageType: 'Marking',
        createdAt: '2026-12-10T12:00:00.000Z',
        updatedAt: '2026-12-10T12:00:00.000Z',
        lastMessage: { content: 'Older session', role: 'assistant' },
      },
    ];

    mockGetMarkingHistoryFromSessions
      .mockResolvedValueOnce({ success: true, rawCount: 20, sessions: firstPage })
      .mockResolvedValueOnce({ success: true, rawCount: 1, sessions: secondPage });

    render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Session P1 #0')).toBeInTheDocument();
    });
    expect(screen.queryByText('Session P2 #0')).not.toBeInTheDocument();

    await waitFor(() => {
      expect((global as any).__observeSpy).toHaveBeenCalled();
    });

    // Trigger IntersectionObserver to load next page on demand
    act(() => {
      mockIntersectionCallback?.([{ isIntersecting: true }]);
    });

    await waitFor(() => {
      expect(mockGetMarkingHistoryFromSessions).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByText('Session P2 #0')).toBeInTheDocument();
    });
    expect(mockGetMarkingHistoryFromSessions).toHaveBeenLastCalledWith(
      'user-1',
      20,
      'mock-token',
      firstPage[19].updatedAt,
      null,
      null,
      { compact: true }
    );
  });

  it('shows a loading skeleton before data arrives and supports manual refresh', async () => {
    let resolveFirst!: (v: any) => void;
    const firstPromise = new Promise((res) => { resolveFirst = res; });

    mockGetMarkingHistoryFromSessions
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        success: true,
        rawCount: 2,
        sessions: [
          {
            id: 'sub-new',
            title: 'Brand New Session',
            messageType: 'Question',
            createdAt: '2026-12-10T13:10:00.000Z',
            updatedAt: '2026-12-10T13:10:00.000Z',
            lastMessage: { content: 'Fresh answer', role: 'assistant' },
          },
          {
            id: 'sub-old',
            title: 'Older Session',
            messageType: 'Marking',
            createdAt: '2026-12-10T09:00:00.000Z',
            updatedAt: '2026-12-10T09:00:00.000Z',
            lastMessage: { content: 'Done', role: 'assistant' },
          },
        ],
      });

    render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    // Skeleton should render instead of "No history yet" while loading
    expect(screen.getByLabelText('Loading history')).toBeInTheDocument();
    expect(screen.queryByText('No history yet')).not.toBeInTheDocument();

    await act(async () => {
      resolveFirst({
        success: true,
        rawCount: 1,
        sessions: [
          {
            id: 'sub-old',
            title: 'Older Session',
            messageType: 'Marking',
            createdAt: '2026-12-10T09:00:00.000Z',
            updatedAt: '2026-12-10T09:00:00.000Z',
            lastMessage: { content: 'Done', role: 'assistant' },
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Older Session')).toBeInTheDocument();
    });

    // Click refresh button to pull latest head immediately
    fireEvent.click(screen.getByLabelText('Refresh history'));

    await waitFor(() => {
      expect(screen.getByText('Brand New Session')).toBeInTheDocument();
    });
    expect(mockGetMarkingHistoryFromSessions).toHaveBeenCalledTimes(2);
  });

  it('shows a bin icon for soft-deleted sessions in admin All Users view', async () => {
    mockAuthState = {
      user: { uid: 'admin-1', isAdmin: true },
      loading: false,
      isAdmin: () => true,
    };

    mockGetMarkingHistoryFromSessions.mockResolvedValue({
      success: true,
      rawCount: 2,
      sessions: [
        {
          id: 'sub-deleted-1',
          title: 'Deleted Buddhism Paper',
          userId: 'free-user-1',
          userEmail: 'student@example.com',
          messageType: 'Question',
          isDeleted: true,
          deletedAt: '2026-12-10T13:00:00.000Z',
          createdAt: '2026-12-10T12:54:16.000Z',
          updatedAt: '2026-12-10T12:54:16.000Z',
          lastMessage: { content: 'Model Answers Generated', role: 'assistant' },
        },
        {
          id: 'sub-active-1',
          title: 'Active Physics Paper',
          userId: 'free-user-2',
          messageType: 'Marking',
          isDeleted: false,
          createdAt: '2026-12-10T12:40:00.000Z',
          updatedAt: '2026-12-10T12:40:00.000Z',
          lastMessage: { content: 'Marking completed', role: 'assistant' },
        },
      ],
    });

    render(
      <Sidebar
        isOpen={true}
        onMarkingHistoryClick={jest.fn()}
        onMarkingResultSaved={jest.fn()}
        onMarkHomeworkClick={jest.fn()}
        onMenuToggle={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Deleted Buddhism Paper')).toBeInTheDocument();
    });

    expect(screen.getByTitle('Deleted')).toBeInTheDocument();
    const deletedRow = screen.getByText('Deleted Buddhism Paper').closest('.mark-history-item');
    expect(deletedRow).toHaveClass('is-deleted');
    const activeRow = screen.getByText('Active Physics Paper').closest('.mark-history-item');
    expect(activeRow).not.toHaveClass('is-deleted');
  });
});
