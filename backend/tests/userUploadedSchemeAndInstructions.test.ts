import { describe, it, expect } from '@jest/globals';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { extractDeterministicInstructionProfile } from '../services/marking/MarkingScopeUtils.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import {
  detectExplicitFollowUpMode,
  isGlobalPaperQuery,
  detectRemarkIntentFromChat
} from '../routes/messages.js';

describe('User-uploaded mark scheme priority & strict instruction adherence', () => {
  describe('Phase 1: Canonical digital-text hashing & question-scoped page slicing', () => {
    it('computeCanonicalDigitalTextCacheKey ignores watermarks, URLs, and Page X of Y footers', () => {
      const pmtVersion = [
        'Physics & Maths Tutor\nhttps://www.physicsandmathstutor.com\nPage 1 of 2\nQuestion 1\nSolve 2x = 6\nM1 x = 3\nA1 final answer 3',
        '© 2024 PhysicsAndMathsTutor.com\nPage 2 of 2\nQuestion 2\nDifferentiate x^2\nB1 2x'
      ];
      const saveMyExamsVersion = [
        'Save My Exams\nhttps://savemyexams.co.uk\nPage 1 of 2\nQuestion 1\nSolve 2x = 6\nM1 x = 3\nA1 final answer 3',
        '© 2025 SaveMyExams.com\nPage 2 of 2\nQuestion 2\nDifferentiate x^2\nB1 2x'
      ];

      const keyA = MarkingSchemeParserService.computeCanonicalDigitalTextCacheKey(pmtVersion);
      const keyB = MarkingSchemeParserService.computeCanonicalDigitalTextCacheKey(saveMyExamsVersion);

      expect(keyA.startsWith('text_v1:')).toBe(true);
      expect(keyA).toBe(keyB);
    });

    it('computeCanonicalDigitalTextCacheKey changes when a single mark digit changes (M1 -> M2)', () => {
      const original = ['Question 1\nSolve 2x = 6\nM1 x = 3\nA1 final answer'];
      const modified = ['Question 1\nSolve 2x = 6\nM2 x = 3\nA1 final answer'];

      const keyOriginal = MarkingSchemeParserService.computeCanonicalDigitalTextCacheKey(original);
      const keyModified = MarkingSchemeParserService.computeCanonicalDigitalTextCacheKey(modified);

      expect(keyOriginal).not.toBe(keyModified);
    });

    it('selectScopedMarkSchemePageIndices slices long MS to cover + target Qs + trailing continuation page', () => {
      // 12-page mark scheme: pages 0-1 cover/guidance, pages 2-11 correspond to Q1-Q10
      const pages = [
        'Cover Page - GCSE Mathematics Mark Scheme',
        'General Marking Guidance',
        'Question 1\nAnswer to Q1\nM1 step',
        'Question 2\nAnswer to Q2\nM1 step',
        'Question 3\nAnswer to Q3\nM1 step',
        'Question 4\nAnswer to Q4\nM1 step',
        'Question 5\nAnswer to Q5\nM1 step',
        'Question 6\nAnswer to Q6\nM1 step',
        'Question 7\nAnswer to Q7\nM1 step',
        'Question 8\nAnswer to Q8\nM1 step',
        'Question 9\nAnswer to Q9\nM1 step',
        'Question 10\nAnswer to Q10\nM1 step'
      ];

      const slice = MarkingSchemeParserService.selectScopedMarkSchemePageIndices(pages, ['2', '7']);
      // Should keep cover (0,1), Q2 (3) + continuation (4), Q7 (8) + continuation (9) = 6/12 pages (50% < 65%)
      expect(slice).toEqual([0, 1, 3, 4, 8, 9]);
    });

    it('selectScopedMarkSchemePageIndices returns null on short PDFs (< 8 pages)', () => {
      const shortPages = [
        'Cover',
        'Guidance',
        'Question 1\nM1',
        'Question 2\nM1',
        'Question 3\nM1'
      ];
      expect(MarkingSchemeParserService.selectScopedMarkSchemePageIndices(shortPages, ['1'])).toBeNull();
    });

    it('selectScopedMarkSchemePageIndices returns null when slice saves less than 35% of pages', () => {
      const pages = [
        'Cover',
        'Guidance',
        'Question 1\nM1',
        'Question 2\nM1',
        'Question 3\nM1',
        'Question 4\nM1',
        'Question 5\nM1',
        'Question 6\nM1'
      ];
      // Targeting 1, 3, 5 keeps almost every page -> saves < 35% -> returns null
      expect(
        MarkingSchemeParserService.selectScopedMarkSchemePageIndices(pages, ['1', '3', '5'])
      ).toBeNull();
    });
  });

  describe('Phase 2: User instruction profile extraction & strict prompt formatting', () => {
    it('extractDeterministicInstructionProfile extracts strictness, language, detail level, teacher ink, and focus areas', () => {
      const profile = extractDeterministicInstructionProfile(
        'Please mark very strictly, ignore the red teacher marks, give detailed feedback in Chinese, and focus on units and significant figures.'
      );

      expect(profile.strictness).toBe('strict');
      expect(profile.ignoreTeacherMarkings).toBe(true);
      expect(profile.detailLevel).toBe('detailed');
      expect(profile.responseLanguage).toBe('Chinese');
      expect(profile.focusAreas).toEqual(
        expect.arrayContaining(['Units accuracy', 'Rounding & significant figures'])
      );
    });

    it('extractDeterministicInstructionProfile detects lenient and step-by-step instructions', () => {
      const profile = extractDeterministicInstructionProfile(
        'Be lenient and show step-by-step feedback focusing on method marks and AO2.'
      );

      expect(profile.strictness).toBe('lenient');
      expect(profile.detailLevel).toBe('step_by_step');
      expect(profile.focusAreas).toEqual(
        expect.arrayContaining(['Method & working marks', 'Assessment Objectives (AO2)'])
      );
    });

    it('formatStudentInstruction renders MANDATORY USER INSTRUCTIONS header and profile bullets while stripping score sheets', () => {
      const rawText = [
        'Mark strictly and respond in Spanish. Ignore red teacher ticks.',
        'Q1: 2/4',
        'Q2: 0/5',
        'Q3: 1/3'
      ].join('\n');

      const profile = { scope: null, ...extractDeterministicInstructionProfile(rawText) };
      const formatted = MarkingPromptService.formatStudentInstruction(rawText, { profile });

      expect(formatted).toContain('## MANDATORY USER INSTRUCTIONS (FOLLOW STRICTLY)');
      expect(formatted).toContain('Strictness: STRICT');
      expect(formatted).toContain('Ignore Existing Teacher Markings');
      expect(formatted).toContain('Response Language: Spanish');
      expect(formatted).toContain('NEVER copy awarded scores');
      // Anti-score-sheet guard should still remove awarded score lines
      expect(formatted).not.toContain('Q1: 2/4');
      expect(formatted).not.toContain('Q2: 0/5');
      expect(formatted).not.toContain('Q3: 1/3');
    });
  });

  describe('Phase 3: Follow-up chat routing, global query detection, re-mark intent & context prompt', () => {
    it('detectExplicitFollowUpMode does NOT hijack conversational questions mentioning marking scheme or model answer', () => {
      expect(detectExplicitFollowUpMode("Why didn't you follow my marking scheme?")).toBeUndefined();
      expect(detectExplicitFollowUpMode('Compare my answer to the model answer for Q2')).toBeUndefined();
      expect(detectExplicitFollowUpMode('I disagree with your marking scheme on Q2')).toBeUndefined();
      expect(detectExplicitFollowUpMode('What if I had used a different marking scheme?')).toBeUndefined();
    });

    it('detectExplicitFollowUpMode DOES route explicit short command requests', () => {
      expect(detectExplicitFollowUpMode('Show marking scheme')).toBe('marking-scheme');
      expect(detectExplicitFollowUpMode('Model answer for Q3')).toBe('model-answer');
      expect(detectExplicitFollowUpMode('Similar practice questions')).toBe('similarquestions');
      expect(detectExplicitFollowUpMode('explain why', 'marking-scheme')).toBe('marking-scheme');
    });

    it('isGlobalPaperQuery identifies whole-paper queries and ignores single-question queries', () => {
      expect(isGlobalPaperQuery('How did I do on the whole paper?')).toBe(true);
      expect(isGlobalPaperQuery('What are all my mistakes overall?')).toBe(true);
      expect(isGlobalPaperQuery('What grade did I get?')).toBe(true);
      expect(isGlobalPaperQuery('whats my UMS')).toBe(true);
      expect(isGlobalPaperQuery("what's my UMS score?")).toBe(true);
      expect(isGlobalPaperQuery('what is my raw score and estimated grade?')).toBe(true);
      expect(isGlobalPaperQuery('Why did I lose a mark on Q3(b)?')).toBe(false);
      expect(isGlobalPaperQuery('Why did I lose a mark on Q4?')).toBe(false);
    });

    it('detectRemarkIntentFromChat ignores hypotheticals and matches imperative re-mark requests', () => {
      expect(detectRemarkIntentFromChat('What if I had written x = 4?', ['2'])).toBeNull();
      expect(detectRemarkIntentFromChat('Would I get more marks if I simplified?', ['2'])).toBeNull();

      expect(detectRemarkIntentFromChat('Please re-mark Q2 strictly', ['2'])).toEqual({
        instruction: 'Please re-mark Q2 strictly',
        targetQuestionNumber: '2'
      });

      expect(detectRemarkIntentFromChat('Re-grade my whole paper with stricter marking', [])).toEqual({
        instruction: 'Re-grade my whole paper with stricter marking',
        targetQuestionNumber: null
      });
    });

    it('ChatContextBuilder.formatContextAsPrompt renders Marking Basis and Standing User Instructions', () => {
      const prompt = ChatContextBuilder.formatContextAsPrompt(
        {
          sessionType: 'Marking',
          totalQuestionsMarked: 1,
          questionResults: [
            {
              number: '1',
              text: 'Solve 2x = 6',
              scheme: 'M1 x = 3',
              totalMarks: 2,
              earnedMarks: 2,
              hasScheme: true,
              parts: []
            }
          ],
          overallScore: { awarded: 2, total: 2, percentage: 100, scoreText: '2/2' },
          markingSource: {
            type: 'user_uploaded',
            label: 'teacher_ms.pdf',
            fileName: 'teacher_ms.pdf',
            uncoveredQuestions: ['3']
          },
          initialUserInstruction: 'Mark strictly and explain in Chinese'
        },
        null
      );

      expect(prompt).toContain('** Marking Basis **');
      expect(prompt).toContain('teacher_ms.pdf');
      expect(prompt).toContain('Q3 not in uploaded scheme');
      expect(prompt).toContain('** Standing User Instructions');
      expect(prompt).toContain('Mark strictly and explain in Chinese');
    });
  });
});
