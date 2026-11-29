import {
  evaluateGraceFollowUpEligibility,
  GRACE_FOLLOWUP_LIMIT,
} from '../services/creditService.js';

describe('Grace Follow-Up Eligibility at Exhausted Credits (<= 0)', () => {
  const markedSession = {
    id: 'sub-1795947993379-66p1am',
    userId: 'user-free-1',
    messageType: 'Marking',
    usageMode: 'marking',
    graceFollowUpsUsed: 0,
    messages: [{ markingContext: { questionResults: [{ number: '1' }] } }],
  };

  it('allows text-only Q&A and Explain on an existing marked session while under the 10-message cap', () => {
    const res = evaluateGraceFollowUpEligibility({
      userId: 'user-free-1',
      hasImageData: false,
      followUpMode: 'chat',
      sessionId: markedSession.id,
      existingSession: markedSession,
    });
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe('eligible');
    expect(res.used).toBe(0);
    expect(res.limit).toBe(GRACE_FOLLOWUP_LIMIT);
    expect(res.remaining).toBe(10);

    const explainRes = evaluateGraceFollowUpEligibility({
      userId: 'user-free-1',
      hasImageData: false,
      followUpMode: 'explain',
      sessionId: markedSession.id,
      existingSession: { ...markedSession, graceFollowUpsUsed: 9 },
    });
    expect(explainRes.allowed).toBe(true);
    expect(explainRes.remaining).toBe(1);
  });

  it('blocks once 10 grace follow-ups have been used on the session', () => {
    const res = evaluateGraceFollowUpEligibility({
      userId: 'user-free-1',
      hasImageData: false,
      followUpMode: 'chat',
      sessionId: markedSession.id,
      existingSession: { ...markedSession, graceFollowUpsUsed: 10 },
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('grace_limit_reached');
    expect(res.remaining).toBe(0);
  });

  it('strictly blocks image uploads in follow-up chat even on an existing marked session', () => {
    const res = evaluateGraceFollowUpEligibility({
      userId: 'user-free-1',
      hasImageData: true,
      followUpMode: 'chat',
      sessionId: markedSession.id,
      existingSession: markedSession,
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('image_not_allowed');
  });

  it('strictly blocks restricted follow-up modes (model-answer, marking-scheme, similarquestions)', () => {
    for (const mode of ['model-answer', 'marking-scheme', 'similarquestions']) {
      const res = evaluateGraceFollowUpEligibility({
        userId: 'user-free-1',
        hasImageData: false,
        followUpMode: mode,
        sessionId: markedSession.id,
        existingSession: markedSession,
      });
      expect(res.allowed).toBe(false);
      expect(res.reason).toBe('restricted_mode');
    }
  });

  it('blocks brand-new sessions, non-marked chat sessions, and sessions owned by another user', () => {
    expect(
      evaluateGraceFollowUpEligibility({
        userId: 'user-free-1',
        hasImageData: false,
        followUpMode: 'chat',
        sessionId: null,
        existingSession: null,
      }).reason
    ).toBe('missing_session');

    expect(
      evaluateGraceFollowUpEligibility({
        userId: 'user-free-1',
        hasImageData: false,
        followUpMode: 'chat',
        sessionId: 'session-plain-chat-1',
        existingSession: {
          id: 'session-plain-chat-1',
          userId: 'user-free-1',
          messageType: 'Chat',
          usageMode: 'chat',
          messages: [{}],
        },
      }).reason
    ).toBe('not_marked_session');

    expect(
      evaluateGraceFollowUpEligibility({
        userId: 'other-user',
        hasImageData: false,
        followUpMode: 'chat',
        sessionId: markedSession.id,
        existingSession: markedSession,
      }).reason
    ).toBe('session_not_owned');
  });
});
