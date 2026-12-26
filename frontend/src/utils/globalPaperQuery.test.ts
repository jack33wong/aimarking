import {
  isGlobalPaperQuery,
  resolveEffectiveMessageContextQuestionId,
} from './globalPaperQuery';

describe('globalPaperQuery', () => {
  it('identifies whole-paper queries including UMS and ignores single-question queries', () => {
    expect(isGlobalPaperQuery('whats my UMS')).toBe(true);
    expect(isGlobalPaperQuery("what's my UMS score?")).toBe(true);
    expect(isGlobalPaperQuery('what grade did I get?')).toBe(true);
    expect(isGlobalPaperQuery('what is my raw score and estimated grade?')).toBe(true);
    expect(isGlobalPaperQuery('Why did I lose a mark on Q4?')).toBe(false);
    expect(isGlobalPaperQuery('why did I lose a mark here?')).toBe(false);
  });

  it('strips stale contextQuestionId from user "whats my UMS" and its assistant reply', () => {
    const messages = [
      { id: 'm-mark', role: 'assistant', content: 'Marked paper' },
      {
        id: 'm-user-ums',
        role: 'user',
        content: 'whats my UMS',
        contextQuestionId: '4',
      },
      {
        id: 'm-ai-ums',
        role: 'assistant',
        content:
          "I don't have access to the official Edexcel January 2020 Unit 1 Biology UMS conversion table... Raw Score: 60/80",
        contextQuestionId: '4',
      },
    ];

    expect(resolveEffectiveMessageContextQuestionId(messages[1], messages)).toBeUndefined();
    expect(resolveEffectiveMessageContextQuestionId(messages[2], messages)).toBeUndefined();
  });

  it('preserves contextQuestionId on a legitimate contextual follow-up', () => {
    const messages = [
      {
        id: 'm-user-q4',
        role: 'user',
        content: 'why did I lose a mark here?',
        contextQuestionId: '4',
      },
      {
        id: 'm-ai-q4',
        role: 'assistant',
        content: 'You needed to mention linear increase.',
        contextQuestionId: '4',
      },
    ];

    expect(resolveEffectiveMessageContextQuestionId(messages[0], messages)).toBe('4');
    expect(resolveEffectiveMessageContextQuestionId(messages[1], messages)).toBe('4');
  });

  it('preserves contextQuestionId when assistant content has :::your-work or mentions Question 4', () => {
    const userMsg = {
      id: 'm-user-global',
      role: 'user',
      content: 'whats my UMS',
      contextQuestionId: '4',
    };
    const yourWorkReply = {
      id: 'm-ai-work',
      role: 'assistant',
      content: ':::your-work\nSome work\n:::',
      contextQuestionId: '4',
    };
    const explicitQ4Reply = {
      id: 'm-ai-q4-explicit',
      role: 'assistant',
      content: 'In Question 4 you scored 9/10.',
      contextQuestionId: '4',
    };
    const messages = [userMsg, yourWorkReply, explicitQ4Reply];

    expect(resolveEffectiveMessageContextQuestionId(yourWorkReply, messages)).toBe('4');
    expect(resolveEffectiveMessageContextQuestionId(explicitQ4Reply, messages)).toBe('4');
  });

  it('handles special characters in contextQuestionId safely', () => {
    const msg = {
      id: 'm-ai-special',
      role: 'assistant',
      content: 'Check P1·Q4 for full marks.',
      contextQuestionId: 'P1·Q4',
    };
    expect(resolveEffectiveMessageContextQuestionId(msg, [msg])).toBe('P1·Q4');
  });
});
