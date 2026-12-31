import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import PerformanceSummaryPanel, { parseCoachingBullets } from './PerformanceSummaryPanel';
import SimpleImageGallery from '../common/SimpleImageGallery';
import apiClient from '../../services/apiClient';
import { engagementTracker } from '../../utils/engagementTracker';

jest.mock('../../services/apiClient', () => ({
  __esModule: true,
  default: { post: jest.fn(), get: jest.fn() },
}));

jest.mock('../../contexts/MarkingPageContext', () => ({
  useMarkingPage: () => ({ activeQuestionId: null }),
}));

const MockMarkdown: React.FC<{ content: string }> = ({ content }) => <div>{content}</div>;

describe('PerformanceSummaryPanel 3-tier layout & provenance', () => {
  it('renders Compact tier for 1-question upload without radar chart or redundant KPI boxes', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Apply isosceles triangle rules in circle theorems.',
      markingSource: { type: 'general', label: 'General Mark Scheme' },
      score: {
        awardedMarks: 1,
        totalMarks: 3,
        percentage: 33,
        questionsTotal: 1,
        questionsFullMarks: 0,
        questionsAttempted: 1,
      },
      radar: [
        { axis: 'Geometry', score: 33, awarded: 1, total: 3, assessed: true },
        { axis: 'Algebra', score: 50, awarded: 0, total: 0, assessed: false },
        { axis: 'Number', score: 50, awarded: 0, total: 0, assessed: false },
      ],
      mastered: [],
      focusNext: [{ q: 'Q1', marksLost: 2, text: 'Apply isosceles triangle rules' }],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Marked with General Mark Scheme')).toBeInTheDocument();
    expect(screen.getByText('Apply isosceles triangle rules in circle theorems.')).toBeInTheDocument();
    expect(screen.queryByText('MASTERY BY TOPIC')).not.toBeInTheDocument();
    expect(screen.queryByText('Questions marked')).not.toBeInTheDocument();
    expect(screen.queryByText('Marks to Recover')).not.toBeInTheDocument();
  });

  it('renders Full tier with Official Mark Scheme badge, View Scheme modal, Next Grade Gap, and boundary provenance', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Strong core biology understanding.',
      examInfo: {
        examBoard: 'CIE',
        subject: 'Biology',
        examCode: '0610/41',
        examSeries: 'May/June 2026',
        tier: 'Higher',
      },
      markingSource: { type: 'official', label: 'CIE 0610/41 (May/June 2026)' },
      score: {
        awardedMarks: 58,
        totalMarks: 80,
        percentage: 73,
        questionsTotal: 6,
        questionsFullMarks: 1,
        questionsAttempted: 5,
      },
      grading: {
        grade: '8',
        predictedGrade: '8',
        boundaries: { '9': 65, '8': 58, '7': 51 },
        boundariesSource: 'estimated',
      },
      radar: [
        { axis: 'Cell Transport', score: 70, awarded: 7, total: 10, assessed: true },
        { axis: 'Enzymes', score: 90, awarded: 9, total: 10, assessed: true },
        { axis: 'Ecology', score: 20, awarded: 2, total: 10, assessed: true },
      ],
      mastered: [{ q: 'Q4', text: 'Circulatory physiology' }],
      focusNext: [{ q: 'Q5', marksLost: 8, text: 'Attempt all parts of ecology questions' }],
    };

    const detectedQuestion = {
      found: true,
      examPapers: [
        {
          examBoard: 'CIE',
          examCode: '0610/41',
          examSeries: 'May/June 2026',
          questions: [
            { questionNumber: '1', marks: 12, markingScheme: '- B1: Diffusion rate increases with SA:V' },
            { questionNumber: '5', marks: 8, markingScheme: '- M1: Identify trophic level\n- A1: Correct pyramid of biomass' },
          ],
        },
      ],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        detectedQuestion={detectedQuestion}
      />
    );

    // Split provenance label + [Exam Code | View] chip + boundary caption
    expect(screen.getByText('Marked with Official Mark Scheme')).toBeInTheDocument();
    expect(screen.getByText('CIE 0610/41')).toBeInTheDocument();
    expect(screen.getByText(/Estimated boundaries/i)).toBeInTheDocument();

    // Non-duplicate KPIs: Next Grade Gap (+7 to Grade 9) instead of duplicate Grade Achieved / Predicted Grade
    expect(screen.getByText('+7')).toBeInTheDocument();
    expect(screen.getByText('Marks to Grade 9')).toBeInTheDocument();
    expect(screen.queryByText('Grade Achieved')).not.toBeInTheDocument();

    // Marks to Recover & Strengths moved to Nano Banana Marked Pages filmstrip filter pills
    expect(screen.queryByText('Marks to Recover')).not.toBeInTheDocument();
    expect(screen.queryByText('Strengths')).not.toBeInTheDocument();

    // Radar shown because >= 3 assessed axes
    expect(screen.getByText('MASTERY BY TOPIC')).toBeInTheDocument();

    // 1-Click View Scheme modal opened directly from the [CIE 0610/41 ›] chip (showing full exam meta + Question/Marks total table)
    fireEvent.click(screen.getByText('CIE 0610/41'));
    expect(screen.getByText('Mark Scheme Used')).toBeInTheDocument();
    expect(screen.getByText('CIE Biology 0610/41 (May/June 2026)')).toBeInTheDocument();
    expect(screen.getByText('Question')).toBeInTheDocument();
    expect(screen.getByText('Total')).toBeInTheDocument();
    expect(screen.getByText('20')).toBeInTheDocument();
    expect(screen.getByText(/Identify trophic level/i)).toBeInTheDocument();
    expect(screen.getByText('M1')).toHaveClass('tmua-scheme-point-code');
    expect(screen.getByText('A1')).toHaveClass('tmua-scheme-point-code');
  });

  it('sanitizes raw filename-like examCode (9MA0_02_2606_MS) into clean exam meta info', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Outstanding performance.',
      examInfo: {
        examBoard: 'Edexcel',
        subject: 'Mathematics',
        examCode: '9MA0_02_2606_MS',
        examSeries: 'Summer 2026',
      },
      score: {
        awardedMarks: 98,
        totalMarks: 100,
        percentage: 98,
        questionsTotal: 15,
        questionsFullMarks: 13,
        questionsAttempted: 15,
      },
      radar: [],
      mastered: [],
      focusNext: [],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Marked with Official Mark Scheme')).toBeInTheDocument();
    expect(screen.getByText('Edexcel 9MA0/02')).toBeInTheDocument();
  });

  it('shows user-uploaded mark scheme filename badge', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Full marks achieved.',
      markingSource: { type: 'user_uploaded', label: '9MA0_02_MS.pdf', fileName: '9MA0_02_MS.pdf' },
      score: {
        awardedMarks: 4,
        totalMarks: 4,
        percentage: 100,
        questionsTotal: 1,
        questionsFullMarks: 1,
        questionsAttempted: 1,
      },
      radar: [],
      mastered: [],
      focusNext: [],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Marked with Your Mark Scheme')).toBeInTheDocument();
    expect(screen.getByText('9MA0_02_MS.pdf')).toBeInTheDocument();
    expect(screen.getByText('Full Marks')).toBeInTheDocument();
  });

  it('shows Breakdown chip and Question/Marks total table for non-official General Mark Scheme multi-question papers (e.g. 51 / 112)', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Solid attempt across custom worksheet.',
      markingSource: { type: 'general', label: 'General Mark Scheme' },
      score: {
        awardedMarks: 51,
        totalMarks: 112,
        percentage: 46,
        questionsTotal: 2,
        questionsFullMarks: 0,
        questionsAttempted: 2,
      },
      radar: [],
      mastered: [],
      focusNext: [],
    };

    const markingContext = {
      questionResults: [
        { number: '1', earnedMarks: 30, totalMarks: 60, hasScheme: false, scheme: '[GENERIC_GCSE_LOGIC]\n[INSTRUCTION]: CHIEF EXAMINER — Generic Rubric Mode' },
        { number: '2', earnedMarks: 21, totalMarks: 52, hasScheme: false, scheme: '[GENERIC_GCSE_LOGIC]\nRAW OCR BLOCKS' },
      ],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        markingContext={markingContext}
      />
    );

    expect(screen.getByText('Marked with General Mark Scheme')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Breakdown'));
    expect(screen.getByText('Mark Scheme Used')).toBeInTheDocument();
    expect(screen.getByText('Q1')).toBeInTheDocument();
    expect(screen.getByText('Q2')).toBeInTheDocument();
    expect(screen.getByText('Scored')).toBeInTheDocument();
    expect(screen.getAllByText('51').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('112').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/no official or custom mark scheme was attached/i)).toBeInTheDocument();
    expect(screen.queryByText(/GENERIC_GCSE_LOGIC|CHIEF EXAMINER|RAW OCR BLOCKS/i)).not.toBeInTheDocument();
  });

  it('renders expandable Handwriting clarity card on Full tier, reveals OCR vs intended details, and fires telemetry', () => {
    const hwOpenSpy = jest.spyOn(engagementTracker, 'recordHandwritingPanelOpen');
    const hwJumpSpy = jest.spyOn(engagementTracker, 'recordHandwritingQuestionJump');
    const schemeSpy = jest.spyOn(engagementTracker, 'recordMarkSchemeModalOpen');
    const onQuestionClick = jest.fn();

    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Strong algebraic foundation.',
      markingSource: { type: 'user_uploaded', label: 'scheme.pdf', fileName: 'scheme.pdf' },
      score: {
        awardedMarks: 40,
        totalMarks: 50,
        percentage: 80,
        questionsTotal: 6,
        questionsFullMarks: 2,
        questionsAttempted: 6,
      },
      grading: {
        grade: 'A',
        predictedGrade: 'A',
        boundaries: { 'A*': 41, A: 34, B: 28 },
        boundariesSource: 'estimated',
      },
      radar: [],
      mastered: [{ q: 'Q4', text: 'Vector magnitude' }],
      focusNext: [{ q: 'Q6', marksLost: 6, text: 'Modulus equations' }],
      handwriting: {
        rating: 'fair',
        label: 'Fair',
        confidenceRate: 0.84,
        tip: 'Form letters clearly in key terms (Q6).',
        issues: [
          {
            q: '6',
            subQ: '6c',
            pageIndex: 5,
            ocrText: 'alkane',
            intendedText: 'alkene',
            note: 'Write key term letters distinctly so examiners do not misread them.'
          }
        ]
      }
    };

    const markingContext = {
      questionResults: [
        { number: '1', earnedMarks: 8, totalMarks: 8, hasScheme: true, scheme: '- B1: Correct' },
        { number: '6', earnedMarks: 2, totalMarks: 8, hasScheme: true, scheme: '- M1: Modulus split' },
      ],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        markingContext={markingContext}
        onQuestionClick={onQuestionClick}
      />
    );

    // 3rd stat card shows Handwriting clarity instead of duplicate Overall accuracy
    expect(screen.getByText('Fair')).toBeInTheDocument();
    expect(screen.getByText('Handwriting clarity')).toBeInTheDocument();
    expect(screen.queryByText('Overall accuracy')).not.toBeInTheDocument();
    expect(screen.queryByText('Handwriting Review')).not.toBeInTheDocument();

    // Clicking the card expands the inline drawer & records telemetry
    fireEvent.click(screen.getByText('Handwriting clarity').closest('button')!);
    expect(hwOpenSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Handwriting Review')).toBeInTheDocument();
    expect(screen.getByText('alkane')).toBeInTheDocument();
    expect(screen.getByText('alkene')).toBeInTheDocument();

    // Clicking View on paper jumps to Q6c's exact page (5) & records jump telemetry
    expect(screen.getByText('Q6c')).toBeInTheDocument();
    fireEvent.click(screen.getByText('View on paper'));
    expect(hwJumpSpy).toHaveBeenCalledTimes(1);
    expect(onQuestionClick).toHaveBeenCalledWith('6', 5);

    // Clicking Mark Scheme chip records mark scheme telemetry
    fireEvent.click(screen.getByText('scheme.pdf'));
    expect(schemeSpy).toHaveBeenCalledTimes(1);

    hwOpenSpy.mockRestore();
    hwJumpSpy.mockRestore();
    schemeSpy.mockRestore();
  });

  it('uses "not in database" (not "not yet published") for past exam series with estimated boundaries and shows Top grade band on AS-Level Grade A', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Strong organic and physical chemistry foundations.',
      examInfo: {
        examBoard: 'CIE',
        subject: 'Chemistry',
        examCode: '9701/22',
        examSeries: 'May/June 2022',
      },
      markingSource: { type: 'user_uploaded', label: '9701_s22_ms_22.pdf', fileName: '9701_s22_ms_22.pdf' },
      score: {
        awardedMarks: 45,
        totalMarks: 60,
        percentage: 75,
        questionsTotal: 6,
        questionsFullMarks: 1,
        questionsAttempted: 6,
      },
      grading: {
        grade: 'A',
        predictedGrade: 'A',
        boundaries: { A: 40, B: 34, C: 28, D: 22, E: 16 },
        boundariesSource: 'estimated',
      },
      radar: [],
      mastered: [{ q: 'Q6', text: 'Empirical formula deductions' }],
      focusNext: [{ q: 'Q5', marksLost: 6, text: 'Specify aqueous vs ethanolic conditions' }],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(
      screen.getByText('Estimated boundaries (official May/June 2022 boundaries not in database)')
    ).toBeInTheDocument();
    expect(screen.getByText('Top')).toBeInTheDocument();
    expect(screen.getByText('Highest grade band')).toBeInTheDocument();
  });

  it('renders LaTeX snippets in Handwriting Review via MarkdownMathRenderer instead of raw code text', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Full marks achieved — all required working shown.',
      score: {
        awardedMarks: 4,
        totalMarks: 4,
        percentage: 100,
        questionsTotal: 1,
        questionsFullMarks: 1,
        questionsAttempted: 1,
      },
      radar: [],
      mastered: [],
      focusNext: [],
      handwriting: {
        rating: 'fair',
        label: 'Fair',
        tip: 'Write symbols clearly in Q1bii.',
        issues: [
          {
            q: '1',
            subQ: '1bii',
            pageIndex: 0,
            ocrText: 'F = mg \\sin\\theta \\quad R, F_R = \\frac{\\sqrt{3}}{2} mg \\times \\frac{13}{40}',
            note: 'Some steps were difficult to read clearly.'
          }
        ]
      }
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    fireEvent.click(screen.getByText(/Handwriting: Fair/i).closest('button')!);
    expect(screen.getByText('Handwriting Review')).toBeInTheDocument();
    expect(
      screen.getByText('$F = mg \\sin\\theta \\quad R, F_R = \\frac{\\sqrt{3}}{2} mg \\times \\frac{13}{40}$')
    ).toBeInTheDocument();
  });

  it('keeps Clear badge with 1 exam tip, category pill, exam-scan note, and cropped thumbnail preview', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Solid physics foundations across the paper.',
      score: {
        awardedMarks: 56,
        totalMarks: 84,
        percentage: 67,
        questionsTotal: 11,
        questionsFullMarks: 1,
        questionsAttempted: 11,
      },
      radar: [
        { axis: 'Waves', score: 80, awarded: 8, total: 10, assessed: true },
        { axis: 'Forces', score: 65, awarded: 13, total: 20, assessed: true },
        { axis: 'Electricity', score: 58, awarded: 7, total: 12, assessed: true },
      ],
      mastered: [{ q: 'Q1', text: 'Wave behaviour matching' }],
      focusNext: [{ q: 'Q11', marksLost: 7, text: 'Convert grams to kilograms' }],
      handwriting: {
        rating: 'clear',
        label: 'Clear',
        tip: 'Clear overall — 1 small clarity tip to protect marks on real exam scans.',
        source: 'vision_llm',
        issues: [
          {
            q: '2',
            subQ: '2a',
            pageIndex: 1,
            ocrText: '0.010',
            intendedText: '0.016',
            note: 'Close the loop on 6 clearly so examiners do not read 0.',
            category: 'ambiguous_digit',
            severity: 'warn',
            cropDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
          }
        ]
      }
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Clear')).toBeInTheDocument();
    expect(screen.getByText('1 exam tip')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Handwriting clarity').closest('button')!);
    expect(screen.getByText('Ambiguous digit')).toBeInTheDocument();
    expect(screen.getByText(/Real exam papers are scanned in greyscale/i)).toBeInTheDocument();
    const cropImg = screen.getByAltText('Handwriting excerpt from Q2a') as HTMLImageElement;
    expect(cropImg).toBeInTheDocument();
    expect(cropImg.src).toContain('data:image/jpeg;base64,');
  });

  it('hides estimated grade boundaries and grade badge for non-exam homework sheets marked with General Mark Scheme', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Outstanding mastery of curve sketching, intercepts, and algebraic transformations across all questions.',
      examInfo: null,
      markingSource: { type: 'general', label: 'General Mark Scheme' },
      score: {
        awardedMarks: 154,
        totalMarks: 159,
        percentage: 97,
        questionsTotal: 16,
        questionsFullMarks: 12,
        questionsAttempted: 16,
      },
      // Legacy saved session payload with synthetic estimated boundaries
      grading: {
        grade: 'A*',
        predictedGrade: 'A*',
        boundaries: { 'A*': 135, A: 115, B: 95, C: 76, D: 57, E: 38 },
        boundariesSource: 'estimated',
      },
      radar: [],
      mastered: [{ q: 'Q1', text: 'Factorising and sketching negative cubics' }],
      focusNext: [{ q: 'Q12', marksLost: 2, text: 'Specify stretch scale factor precisely' }],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Marked with General Mark Scheme')).toBeInTheDocument();
    expect(screen.getAllByText('97%').length).toBeGreaterThan(0);
    expect(screen.queryByText('Mark Required')).not.toBeInTheDocument();
    expect(screen.queryByText(/Estimated boundaries/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Highest grade band')).not.toBeInTheDocument();
    expect(screen.queryByText('A*')).not.toBeInTheDocument();
    expect(screen.getByText('Questions attempted')).toBeInTheDocument();
  });

  it('parseCoachingBullets does not truncate or split on abbreviations like e.g. or decimals', () => {
    const q2NextLevelGap =
      '**Next Level (Level 4, 19–24 marks)**: Move beyond identifying devices to unpacking *how* specific language choices evoke emotional or intellectual shifts in the reader, rather than leaving ideas unexamined (e.g. explain how the extended metaphor of the flower/plant conveys linguistic rebirth).';

    const bullets = parseCoachingBullets(q2NextLevelGap);
    expect(bullets).toEqual([q2NextLevelGap]);
    expect(bullets.some(b => b === 'g.')).toBe(false);

    const multiSentence =
      'Move beyond feature-spotting (e.g. naming extended metaphor or Dr. Jekyll). Explain how each image shapes reader tension by at least 2.5 paragraphs. Conclude with a comparative judgement.';
    const splitBullets = parseCoachingBullets(multiSentence);
    expect(splitBullets).toEqual([
      'Move beyond feature-spotting (e.g. naming extended metaphor or Dr. Jekyll).',
      'Explain how each image shapes reader tension by at least 2.5 paragraphs.',
      'Conclude with a comparative judgement.',
    ]);
  });

  it('renders Nano Banana compactHeroMode lead-in without bulky dashboard box', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Full marks — Bar 2 identified as iron; repulsion proves permanent magnets.',
      markingSource: { type: 'general', label: 'General Mark Scheme' },
      score: {
        awardedMarks: 2,
        totalMarks: 2,
        percentage: 100,
        questionsTotal: 1,
        questionsFullMarks: 1,
        questionsAttempted: 1,
      },
      radar: [],
      mastered: [],
      focusNext: [],
    };
    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        compactHeroMode={true}
      />
    );
    expect(screen.getByText('2/2')).toBeInTheDocument();
    expect(screen.getByText('Full marks — Bar 2 identified as iron; repulsion proves permanent magnets.')).toBeInTheDocument();
    expect(screen.queryByText('AI PERFORMANCE SUMMARY')).not.toBeInTheDocument();
  });

  it('requests on-demand Grade 9 Upgrade Rewrite via /api/marking/upgrade-rewrite when clicked', async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({
      data: {
        success: true,
        upgradeRewrite: {
          originalQuote: 'Inequality exists between Newham and Richmond.',
          upgradedVersion: 'Entrenched **wage disparity** drives inequality between Newham and Richmond.',
          explanation: 'Evaluates root economic causes.',
        },
      },
    });

    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Solid Level 2 answer.',
      markingSource: { type: 'general', label: 'General Mark Scheme' },
      score: {
        awardedMarks: 5,
        totalMarks: 8,
        percentage: 63,
        questionsTotal: 1,
        questionsFullMarks: 0,
        questionsAttempted: 1,
      },
      radar: [],
      mastered: [],
      focusNext: [],
      questionCoaching: [
        {
          q: '1',
          rubricStamp: '5/8 · Level 2',
          awardedLevel: 2,
          levelLabel: 'Level 2',
          awardedMarks: 5,
          maxMarks: 8,
          coaching: {
            rationale: '**Evidence**: Used stimulus data.',
            nextLevelGap: '**Assess causes**: Evaluate root economic drivers.',
            upgradeRewrite: null,
          },
          coachingContext: {
            questionText: 'Assess the causes of inequality (8)',
            studentWork: 'Inequality exists between Newham and Richmond.',
            subject: 'Geography',
          },
        },
      ],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        sessionId="sess-1"
        messageId="msg-1"
      />
    );

    const btn = screen.getByRole('button', { name: /Generate Grade 9 Upgrade Rewrite/i });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByText('Grade 9 Analytical Upgrade Rewrite')).toBeInTheDocument();
    });
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/marking/upgrade-rewrite',
      expect.objectContaining({
        sessionId: 'sess-1',
        messageId: 'msg-1',
        questionNumber: '1',
      })
    );
  });

  it('filters Nano Banana filmstrip marked pages by Missed Marks and Full Marks', () => {
    render(
      <SimpleImageGallery
        images={['data:image/jpeg;base64,A', 'data:image/jpeg;base64,B', 'data:image/jpeg;base64,C']}
        variant="banana-filmstrip"
        pageScores={[
          { pageIndex: 0, awarded: 2, max: 5, lost: 3, questions: ['22'] },
          { pageIndex: 1, awarded: 4, max: 4, lost: 0, questions: ['13'] },
          { pageIndex: 2, awarded: 1, max: 3, lost: 2, questions: ['16'] },
        ]}
      />
    );

    expect(screen.getByText('All (3)')).toBeInTheDocument();
    expect(screen.getByText('Missed Marks (2)')).toBeInTheDocument();
    expect(screen.getByText('Full Marks (1)')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Full Marks (1)'));
    expect(screen.getByText('Page 2')).toBeInTheDocument();
    expect(screen.queryByText('Page 1')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Missed Marks (2)'));
    expect(screen.getByText('Page 1')).toBeInTheDocument();
    expect(screen.getByText('Page 3')).toBeInTheDocument();
    expect(screen.queryByText('Page 2')).not.toBeInTheDocument();
  });

  it('does not render raw markChips strip (L2 Knowledge / [Flaw]) in banana-row variant', () => {
    const { container } = render(
      <SimpleImageGallery
        images={[
          'data:image/jpeg;base64,A',
          'data:image/jpeg;base64,B',
          'data:image/jpeg;base64,C',
        ]}
        variant="banana-row"
        pageScores={[
          { pageIndex: 0, awarded: 13, max: 20, lost: 7, questions: ['13'] },
        ]}
        markChips={[
          { mark: 'L2 Knowledge', status: 'tick', label: 'Accurate definitions', q: '13', pageIndex: 0 },
          { mark: '[Flaw]', status: 'cross', label: 'Tax incidence uses Qe instead of Q1', q: '13', pageIndex: 0 },
        ]}
      />
    );

    expect(screen.getByText('Page 1')).toBeInTheDocument();
    expect(screen.getByText('Page 2')).toBeInTheDocument();
    expect(screen.getByText('Page 3')).toBeInTheDocument();
    expect(container.querySelector('.banana-mark-chips-strip')).not.toBeInTheDocument();
    expect(screen.queryByText('L2 Knowledge')).not.toBeInTheDocument();
    expect(screen.queryByText('[Flaw]')).not.toBeInTheDocument();
  });

  it('does not render duplicate score badge overlay in banana-hero variant', () => {
    const { container } = render(
      <SimpleImageGallery
        images={['data:image/jpeg;base64,A']}
        variant="banana-hero"
        totalScoreBadge={{ awarded: 13, max: 20, percentage: 65 }}
        markChips={[
          { mark: '[Flaw]', status: 'cross', label: 'Tax incidence uses Qe instead of Q1', q: '13', pageIndex: 0 },
        ]}
      />
    );

    expect(screen.getByAltText('Marked homework')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Inspect marked image/i })).toBeInTheDocument();
    expect(container.querySelector('.banana-hero-score-badge')).not.toBeInTheDocument();
    expect(container.querySelector('.banana-mark-chips-strip')).not.toBeInTheDocument();
    expect(screen.queryByText('13/20 · 65%')).not.toBeInTheDocument();
  });

  it('renders dynamic TopicRadarChart labels, awarded/total marks, defensive percentages, and hover/click active state', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Strong understanding across biology syllabus topics.',
      examInfo: {
        examBoard: 'AQA',
        subject: 'Biology',
        examCode: '8461/1H',
      },
      markingSource: { type: 'official', label: 'AQA Biology 8461/1H' },
      score: {
        awardedMarks: 45,
        totalMarks: 60,
        percentage: 75,
        questionsTotal: 6,
        questionsFullMarks: 3,
        questionsAttempted: 6,
      },
      radar: [
        // Deliberately pass a stale `score` to verify defensive recomputation from awarded/total
        { axis: 'Cell Biology', score: 12, awarded: 15, total: 20, assessed: true },
        { axis: 'Bioenergetics', score: 90, awarded: 18, total: 20, assessed: true },
        { axis: 'Ecology', score: 60, awarded: 12, total: 20, assessed: true },
      ],
      mastered: [],
      focusNext: [],
    };

    const { container } = render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('MASTERY BY TOPIC')).toBeInTheDocument();
    expect(screen.getAllByText('Cell Biology').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Bioenergetics').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Ecology').length).toBeGreaterThanOrEqual(2);

    expect(screen.getByText('15/20')).toBeInTheDocument();
    expect(screen.getByText('18/20')).toBeInTheDocument();
    expect(screen.getByText('12/20')).toBeInTheDocument();

    // Defensive recomputation: 15/20 => 75% (not stale 12%)
    expect(screen.getAllByText('75%').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('90%').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('60%').length).toBeGreaterThanOrEqual(2);

    // Interactive click/hover sync highlights corresponding breakdown row and SVG label
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    fireEvent.click(rows[0]);
    expect(rows[0]).toHaveClass('active');
    expect(container.querySelector('.tmua-radar-label.is-active')).toBeInTheDocument();

    // Toggle off on second click
    fireEvent.click(rows[0]);
    expect(rows[0]).not.toHaveClass('active');
  });

  it('repairs legacy saved radar arrays (6/22 out of 54/80) using markingContext.questionResults', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Solid foundation skills shown; focus your revision on multi-step reasoning and indices.',
      examInfo: {
        examBoard: 'Pearson Edexcel',
        subject: 'Mathematics',
        examCode: '1MA1/1F',
        examSeries: 'Summer 2023',
        tier: 'Foundation',
      },
      markingSource: { type: 'user_uploaded', label: '1ma1-1f-rms-20230824.pdf', fileName: '1ma1-1f-rms-20230824.pdf' },
      score: {
        awardedMarks: 54,
        totalMarks: 80,
        percentage: 68,
        questionsTotal: 31,
        questionsFullMarks: 17,
        questionsAttempted: 29,
      },
      grading: {
        grade: '4',
        predictedGrade: '4',
        boundaries: { '5': 61, '4': 50, '3': 37, '2': 24, '1': 11 },
        boundariesSource: 'official',
      },
      // Exact corrupted legacy radar persisted in Firestore for sub-1797765630779-x6s4xd (only 6/22 marks)
      radar: [
        { axis: 'Number', score: 0, awarded: 0, total: 1, assessed: true },
        { axis: 'Ratio & Proportion', score: 30, awarded: 3, total: 10, assessed: true },
        { axis: 'Geometry', score: 25, awarded: 1, total: 4, assessed: true },
        { axis: 'Probability', score: 29, awarded: 2, total: 7, assessed: true },
      ],
      mastered: [],
      focusNext: [],
    };

    const markingContext = {
      questionResults: [
        { number: '1', earnedMarks: 1, totalMarks: 1, text: 'Write 38% as a decimal.' },
        { number: '2', earnedMarks: 1, totalMarks: 1, text: 'What fraction of this shape is shaded?' },
        { number: '3', earnedMarks: 0, totalMarks: 1, text: 'From the list, write down the smallest number.' },
        { number: '4', earnedMarks: 1, totalMarks: 1, text: 'Work out -9 + 5' },
        { number: '6', earnedMarks: 0, totalMarks: 1, text: 'Diagram of a circle. Explain why one of the labels is wrong.' },
        { number: '7', earnedMarks: 2, totalMarks: 2, text: 'Write down three different factors of 20' },
        { number: '8', earnedMarks: 3, totalMarks: 3, text: 'Work out the size of the angle marked x. Acute obtuse angle.' },
        { number: '9', earnedMarks: 3, totalMarks: 4, text: 'Write down coordinates of point B. Midpoint of AB. Line y = -4.' },
        { number: '10', earnedMarks: 2, totalMarks: 4, text: 'Special offer price £2 and 80p. Has Max got enough money?' },
        { number: '11', earnedMarks: 6, totalMarks: 6, text: '700 tickets sold. Estimate total money paid.' },
        { number: '12', earnedMarks: 2, totalMarks: 2, text: 'Here are 6 numbers. Work out the mean.' },
        { number: '13', earnedMarks: 4, totalMarks: 4, text: 'Simplify 15a/3. Factorise 8d - 6.' },
        { number: '14', earnedMarks: 4, totalMarks: 5, text: '73% adult tickets. Ratio 2 : 5. Fraction of people.' },
        { number: '15', earnedMarks: 2, totalMarks: 2, text: 'Work out fraction 6/7 x 5/12.' },
        { number: '16', earnedMarks: 0, totalMarks: 2, text: 'Ingredients for 20 biscuits. Recipe for 60 biscuits.' },
        { number: '17', earnedMarks: 1, totalMarks: 4, text: '200 counters in a bag. What percentage are yellow?' },
        { number: '18', earnedMarks: 1, totalMarks: 3, text: 'Write a formula for T in terms of b and c.' },
        { number: '19', earnedMarks: 2, totalMarks: 2, text: 'First five terms of arithmetic sequence. Find nth term.' },
        { number: '20', earnedMarks: 3, totalMarks: 3, text: 'Work out 8.46 divide 0.15' },
        { number: '21', earnedMarks: 3, totalMarks: 3, text: 'Work out mixed number 7 3/8 - 2 1/2.' },
        { number: '22', earnedMarks: 1, totalMarks: 4, text: 'A cube has surface area 150 cm^2. Work out volume.' },
        { number: '23', earnedMarks: 2, totalMarks: 2, text: 'Daily rainfall table. Draw a frequency polygon.' },
        { number: '24', earnedMarks: 2, totalMarks: 5, text: 'Complete the Venn diagram. Find probability of B complement.' },
        { number: '25', earnedMarks: 1, totalMarks: 3, text: 'Scatter graph showing ages and weights. Describe relationship.' },
        { number: '26', earnedMarks: 2, totalMarks: 2, text: 'Price increases by 20% adding £240. Percentage before increase.' },
        { number: '27', earnedMarks: 3, totalMarks: 3, text: 'Cylinder pressure = force / area. Volume 1200 cm^3.' },
        { number: '28', earnedMarks: 0, totalMarks: 1, text: 'Use these graphs to solve simultaneous equations.' },
        { number: '29', earnedMarks: 0, totalMarks: 2, text: 'Work out value of indices 4^-8 x 4^9 / 4.' },
        { number: '30', earnedMarks: 1, totalMarks: 1, text: 'Write down exact value of cos 60 degrees.' },
        { number: '31', earnedMarks: 0, totalMarks: 2, text: 'Probability tree diagram. Work out probability.' },
        { number: '32', earnedMarks: 1, totalMarks: 1, text: 'Solve p - 2 = 3' },
      ],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
        markingContext={markingContext}
      />
    );

    // Must no longer show the corrupted legacy 0/1 Number or 6/22 partial radar
    expect(screen.queryByText('0/1')).not.toBeInTheDocument();
    expect(screen.queryByText('3/10')).not.toBeInTheDocument();
    expect(screen.queryByText('1/4')).not.toBeInTheDocument();
    expect(screen.getAllByText('Algebra').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Statistics').length).toBeGreaterThanOrEqual(2);

    // Sum of all displayed topic marks equals full paper 54/80
    const marksEls = Array.from(document.querySelectorAll('.tmua-radar-topic-marks'));
    expect(marksEls).toHaveLength(6);
    const [sumAwarded, sumTotal] = marksEls.reduce(
      ([a, t], el) => {
        const [x, y] = (el.textContent || '0/0').split('/').map(Number);
        return [a + x, t + y];
      },
      [0, 0]
    );
    expect(sumAwarded).toBe(54);
    expect(sumTotal).toBe(80);
  });

  it('renders smaller Photo quality sub-line inside Handwriting clarity card and expands Photo & Scan Quality details', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'ALEVEL',
      headline: 'Solid attempt on Physics Unit 1.',
      score: {
        awardedMarks: 33,
        totalMarks: 80,
        percentage: 41,
        questionsTotal: 18,
        questionsFullMarks: 4,
        questionsAttempted: 18,
      },
      radar: [
        { axis: 'Mechanics', score: 39, awarded: 7, total: 18, assessed: true },
        { axis: 'Materials', score: 13, awarded: 2, total: 15, assessed: true },
      ],
      mastered: [{ q: 'Q1', text: 'Scalar quantities' }],
      focusNext: [{ q: 'Q17', marksLost: 11, text: 'Young modulus and pulleys' }],
      handwriting: {
        rating: 'clear',
        label: 'Clear',
        tip: 'Clean, legible handwriting.',
        source: 'vision_llm',
        issues: [],
      },
      photoQuality: {
        rating: 'fair',
        label: 'Fair',
        tip: 'Some pages were photographed at an angle or in dim light — shooting flat from directly above in bright, even light helps read small diagrams and symbols more accurately.',
        isDigitalPdf: false,
        affectedPageCount: 4,
        totalPageCount: 21,
        topReasons: ['angled', 'dim_lighting'],
        issues: [
          {
            pageIndex: 6,
            pageNumber: 7,
            questions: ['10'],
            reasons: ['angled', 'dim_lighting'],
          },
        ],
      },
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    const photoSubline = screen.getByText(/Photo:\s*Fair\s*\(4p\)/i);
    const cardButton = photoSubline.closest('button')!;
    expect(cardButton).toHaveTextContent('Clear');
    expect(cardButton).toHaveTextContent('Handwriting clarity');
    expect(cardButton).toHaveTextContent('Photo: Fair (4p)');

    fireEvent.click(cardButton);
    expect(screen.getByText('Photo & Scan Quality')).toBeInTheDocument();
    expect(screen.getByText(/Page 7/i)).toBeInTheDocument();
    expect(screen.getByText(/Q10/i)).toBeInTheDocument();
    expect(screen.getByText('Angled')).toBeInTheDocument();
    expect(screen.getByText('Dim light')).toBeInTheDocument();
  });

  it('hides Photo quality sub-line inside Handwriting clarity card for digital PDFs', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Clean digital submission.',
      score: {
        awardedMarks: 70,
        totalMarks: 80,
        percentage: 88,
        questionsTotal: 10,
        questionsFullMarks: 7,
        questionsAttempted: 10,
      },
      radar: [
        { axis: 'Algebra', score: 90, awarded: 18, total: 20, assessed: true },
      ],
      mastered: [],
      focusNext: [],
      handwriting: {
        rating: 'clear',
        label: 'Clear',
        tip: 'Clean, legible handwriting.',
        source: 'vision_llm',
        issues: [],
      },
      photoQuality: {
        rating: 'good',
        label: 'Good',
        tip: '',
        isDigitalPdf: true,
        affectedPageCount: 0,
        totalPageCount: 10,
        topReasons: [],
        issues: [],
      },
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('Handwriting clarity')).toBeInTheDocument();
    expect(screen.queryByText(/Photo:/i)).not.toBeInTheDocument();
  });

  it('compares partial-paper score directly when boundaries are already scaled to upload total (~Grade 8, not ~Grade 9)', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Strong problem-solving skills shown overall, but focus on quadratics and inequalities.',
      score: {
        awardedMarks: 26,
        totalMarks: 33,
        percentage: 79,
        questionsTotal: 8,
        questionsFullMarks: 6,
        questionsAttempted: 8,
      },
      grading: {
        grade: 'Partial Paper',
        predictedGrade: '~Grade 8',
        boundaries: { '9': 28, '8': 24, '7': 20, '6': 16, '5': 12, '4': 9, '3': 6 },
        boundariesSource: 'estimated',
      },
      radar: [],
      mastered: [],
      focusNext: [],
      handwriting: {
        rating: 'clear',
        label: 'Clear',
        tip: 'Clean, legible handwriting.',
        source: 'vision_llm',
        issues: [],
      },
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    expect(screen.getByText('~Grade 8')).toBeInTheDocument();
    expect(screen.queryByText('~Grade 9')).not.toBeInTheDocument();
  });

  it('still prorates partial-paper score onto full-paper boundaries when boundaries exceed uploaded total', () => {
    const payload = {
      _type: 'AI_SUMMARY_V2',
      level: 'GCSE',
      headline: 'Partial paper matched against official full-paper boundaries.',
      score: {
        awardedMarks: 26,
        totalMarks: 33,
        percentage: 79,
        questionsTotal: 8,
        questionsFullMarks: 6,
        questionsAttempted: 8,
      },
      grading: {
        grade: 'Partial Paper',
        predictedGrade: '~Grade 8',
        boundaries: { '9': 68, '8': 57, '7': 46, '6': 35, '5': 25, '4': 16 },
        boundariesSource: 'official',
      },
      radar: [],
      mastered: [],
      focusNext: [],
    };

    render(
      <PerformanceSummaryPanel
        rawSummary={JSON.stringify(payload)}
        MarkdownMathRenderer={MockMarkdown}
      />
    );

    // Math.round(0.79 * 80) = 63 >= 57 (Grade 8) and < 68 (Grade 9)
    expect(screen.getByText('~Grade 8')).toBeInTheDocument();
    expect(screen.queryByText('~Grade 9')).not.toBeInTheDocument();
  });
});
