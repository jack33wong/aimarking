/**
 * Pure helpers for aggregating Admin Usage metrics (lastActive & engagement)
 */

export function parseValidTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  let ms: number;
  if (typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function') {
    const date = (value as { toDate: () => Date }).toDate();
    ms = date instanceof Date ? date.getTime() : Number.NaN;
  } else if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string') {
    ms = new Date(value).getTime();
  } else {
    return null;
  }

  return Number.isFinite(ms) ? ms : null;
}

export function isTimestampInFilterRange(
  timestampMs: number | null,
  filter: string,
  startTime: number,
  endTime: number
): boolean {
  if (timestampMs === null || !Number.isFinite(timestampMs)) {
    return false;
  }
  if (filter === 'all') {
    return true;
  }
  return timestampMs >= startTime && timestampMs < endTime;
}

export function mergeLastActiveIso(
  currentLastActiveIso: string | null | undefined,
  candidateMs: number | null,
  filter: string,
  startTime: number,
  endTime: number
): string {
  const currentIso = typeof currentLastActiveIso === 'string' ? currentLastActiveIso : '';
  if (!isTimestampInFilterRange(candidateMs, filter, startTime, endTime)) {
    return currentIso;
  }

  const currentMs = parseValidTimestampMs(currentIso);
  if (currentMs === null || candidateMs! > currentMs) {
    return new Date(candidateMs!).toISOString();
  }

  return currentIso;
}

export function pickNewerEngagement(existing: any, incoming: any): any {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const existingMs = parseValidTimestampMs(existing?.lastViewedAt);
  const incomingMs = parseValidTimestampMs(incoming?.lastViewedAt);

  if (incomingMs === null) return existing;
  if (existingMs === null) return incoming;

  return incomingMs >= existingMs ? incoming : existing;
}
