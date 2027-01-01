import {
  parseValidTimestampMs,
  isTimestampInFilterRange,
  mergeLastActiveIso,
  pickNewerEngagement,
} from '../utils/adminUsageHelpers.js';

describe('adminUsageHelpers', () => {
  describe('parseValidTimestampMs', () => {
    it('parses Firestore-like Timestamp, Date, ISO string, and finite number', () => {
      const iso = '2027-01-01T15:22:00.000Z';
      const ms = new Date(iso).getTime();

      expect(parseValidTimestampMs({ toDate: () => new Date(iso) })).toBe(ms);
      expect(parseValidTimestampMs(new Date(iso))).toBe(ms);
      expect(parseValidTimestampMs(iso)).toBe(ms);
      expect(parseValidTimestampMs(ms)).toBe(ms);
    });

    it('returns null for missing or invalid values', () => {
      expect(parseValidTimestampMs(undefined)).toBeNull();
      expect(parseValidTimestampMs(null)).toBeNull();
      expect(parseValidTimestampMs('')).toBeNull();
      expect(parseValidTimestampMs('not-a-date')).toBeNull();
      expect(parseValidTimestampMs(Number.NaN)).toBeNull();
      expect(parseValidTimestampMs(Number.POSITIVE_INFINITY)).toBeNull();
      expect(parseValidTimestampMs({ toDate: () => new Date('invalid') })).toBeNull();
    });
  });

  describe('isTimestampInFilterRange', () => {
    const start = new Date('2027-01-01T00:00:00.000Z').getTime();
    const end = new Date('2027-01-02T00:00:00.000Z').getTime();

    it('always returns true for filter=all when timestamp is valid', () => {
      expect(isTimestampInFilterRange(start - 100000, 'all', 0, Infinity)).toBe(true);
      expect(isTimestampInFilterRange(end + 100000, 'all', 0, Infinity)).toBe(true);
      expect(isTimestampInFilterRange(null, 'all', 0, Infinity)).toBe(false);
    });

    it('enforces [startTime, endTime) bounds for ranged filters', () => {
      expect(isTimestampInFilterRange(start, 'yesterday', start, end)).toBe(true);
      expect(isTimestampInFilterRange(end - 1, 'yesterday', start, end)).toBe(true);
      expect(isTimestampInFilterRange(start - 1, 'yesterday', start, end)).toBe(false);
      expect(isTimestampInFilterRange(end, 'yesterday', start, end)).toBe(false);
    });
  });

  describe('mergeLastActiveIso', () => {
    const yesterdayStart = new Date('2026-12-31T00:00:00.000Z').getTime();
    const todayStart = new Date('2027-01-01T00:00:00.000Z').getTime();
    const todayMarkIso = '2027-01-01T15:22:00.000Z';
    const todayRevisitMs = new Date('2027-01-01T17:10:00.000Z').getTime();
    const todayEarlierMs = new Date('2027-01-01T10:00:00.000Z').getTime();

    it('updates lastActive when engagement.lastViewedAt is newer than tx.timestamp', () => {
      expect(
        mergeLastActiveIso(todayMarkIso, todayRevisitMs, 'day', todayStart, Infinity)
      ).toBe('2027-01-01T17:10:00.000Z');
    });

    it('keeps existing lastActive when candidate is older', () => {
      expect(
        mergeLastActiveIso(todayMarkIso, todayEarlierMs, 'day', todayStart, Infinity)
      ).toBe(todayMarkIso);
    });

    it('respects filter bounds and ignores out-of-range lastViewedAt for yesterday filter', () => {
      const yesterdayActiveIso = '2026-12-31T20:00:00.000Z';
      const beforeYesterdayMs = new Date('2026-12-30T23:59:59.000Z').getTime();

      expect(
        mergeLastActiveIso(yesterdayActiveIso, todayRevisitMs, 'yesterday', yesterdayStart, todayStart)
      ).toBe(yesterdayActiveIso);
      expect(
        mergeLastActiveIso(yesterdayActiveIso, beforeYesterdayMs, 'yesterday', yesterdayStart, todayStart)
      ).toBe(yesterdayActiveIso);
    });

    it('accepts an in-range lastViewedAt even when currentLastActiveIso is empty', () => {
      expect(
        mergeLastActiveIso('', todayRevisitMs, 'day', todayStart, Infinity)
      ).toBe('2027-01-01T17:10:00.000Z');
    });

    it('always accepts any valid newer timestamp under filter=all', () => {
      const oldIso = '2026-01-01T00:00:00.000Z';
      expect(mergeLastActiveIso(oldIso, todayRevisitMs, 'all', 0, Infinity)).toBe(
        '2027-01-01T17:10:00.000Z'
      );
    });
  });

  describe('pickNewerEngagement', () => {
    it('returns the engagement object with the newer lastViewedAt', () => {
      const older = { lastViewedAt: '2027-01-01T12:00:00.000Z', totalActiveSec: 10 };
      const newer = { lastViewedAt: '2027-01-01T17:00:00.000Z', totalActiveSec: 50 };

      expect(pickNewerEngagement(older, newer)).toBe(newer);
      expect(pickNewerEngagement(newer, older)).toBe(newer);
    });

    it('handles missing engagement or missing lastViewedAt cleanly', () => {
      const withTs = { lastViewedAt: '2027-01-01T17:00:00.000Z' };
      const withoutTs = { totalActiveSec: 20 };

      expect(pickNewerEngagement(undefined, withTs)).toBe(withTs);
      expect(pickNewerEngagement(withTs, undefined)).toBe(withTs);
      expect(pickNewerEngagement(withoutTs, withTs)).toBe(withTs);
      expect(pickNewerEngagement(withTs, withoutTs)).toBe(withTs);
      expect(pickNewerEngagement(undefined, withoutTs)).toBe(withoutTs);
    });
  });
});
