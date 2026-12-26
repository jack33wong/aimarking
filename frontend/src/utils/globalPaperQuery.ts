export function hasExplicitQuestionReference(text?: string | null): boolean {
  return /(?:question|q)\s*\d+/i.test(String(text || ''));
}

export function isGlobalPaperQuery(text?: string | null): boolean {
  const normalized = String(text || '').trim();
  if (!normalized) return false;
  return /\b(?:whole\s+paper|entire\s+paper|overall|total\s+(?:score|marks?)|raw\s+(?:score|marks?)|final\s+(?:score|marks?|grade)|ums(?:\s+(?:score|marks?|grade|points?|conversion|table))?|what(?:'s|s|\s+is)?\s+my\s+(?:ums|grade|score|mark|marks|percentage|final\s+mark)|my\s+(?:ums|overall\s+grade|final\s+grade|percentage)|all\s+(?:my\s+)?(?:questions?|mistakes?|errors?|answers?|marks?)|weakest|strongest|summary|grade\s+boundar\w*|what\s+grade|predicted\s+grade|estimated\s+grade|across\s+the\s+paper|every\s+question|how\s+did\s+i\s+do|paper\s+feedback)\b/i.test(normalized);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips stale persisted `contextQuestionId` values on whole-paper follow-up turns
 * (such as "whats my UMS" and its reply) so legacy sessions do not re-focus a question
 * or jump the ImageViewer on reload/scroll.
 */
export function resolveEffectiveMessageContextQuestionId(
  message: any,
  sessionMessages?: any[]
): string | undefined {
  if (!message?.contextQuestionId) return undefined;
  const rawQ = String(message.contextQuestionId).trim();
  if (!rawQ) return undefined;

  const content = typeof message.content === 'string' ? message.content : '';

  if (message.role === 'user') {
    if (!hasExplicitQuestionReference(content) && isGlobalPaperQuery(content)) {
      return undefined;
    }
    return rawQ;
  }

  if (message.role === 'assistant') {
    if (
      content.includes(':::your-work') ||
      content.includes('model-answer-block') ||
      content.includes('step-title') ||
      message.type === 'question_response'
    ) {
      return rawQ;
    }

    const escapedQ = escapeRegExp(rawQ);
    if (new RegExp(`\\b(?:question|q)\\s*${escapedQ}(?:[a-z]|\\b)`, 'i').test(content)) {
      return rawQ;
    }

    if (Array.isArray(sessionMessages) && message.id !== undefined && message.id !== null) {
      const msgIdx = sessionMessages.findIndex((m) => m?.id === message.id);
      if (msgIdx > 0) {
        for (let i = msgIdx - 1; i >= 0; i--) {
          const candidate = sessionMessages[i];
          if (candidate?.role === 'user') {
            const userContent = typeof candidate.content === 'string' ? candidate.content : '';
            if (!hasExplicitQuestionReference(userContent) && isGlobalPaperQuery(userContent)) {
              return undefined;
            }
            break;
          }
        }
      }
    }

    return rawQ;
  }

  return rawQ;
}
