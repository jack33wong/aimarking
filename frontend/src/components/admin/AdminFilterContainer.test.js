import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import AdminFilterContainer from './AdminFilterContainer';
import {
  normalizeAdminBoard,
  normalizeAdminQualification,
  normalizeAdminSubject,
  deriveAdminFilterOptions,
  filterAdminEntries
} from './adminFilterUtils';

describe('adminFilterUtils', () => {
  test('normalizes exam boards, qualifications, and subjects consistently', () => {
    expect(normalizeAdminBoard('Edexcel')).toBe('Pearson Edexcel');
    expect(normalizeAdminBoard('Pearson')).toBe('Pearson Edexcel');
    expect(normalizeAdminBoard('WJEC Eduqas')).toBe('WJEC Eduqas');
    expect(normalizeAdminBoard('Cambridge')).toBe('CIE');
    expect(normalizeAdminBoard('CustomBoard')).toBe('CustomBoard');
    expect(normalizeAdminBoard('N/A')).toBe('');

    expect(normalizeAdminQualification('International GCSE')).toBe('IGCSE');
    expect(normalizeAdminQualification('GCSE')).toBe('GCSE');
    expect(normalizeAdminQualification('International A-Level')).toBe('IAL');
    expect(normalizeAdminQualification('A Level')).toBe('A-Level');
    expect(normalizeAdminQualification('AS-Level')).toBe('AS-Level');

    expect(normalizeAdminSubject('maths')).toBe('Mathematics');
    expect(normalizeAdminSubject('ENGLISH LANGUAGE')).toBe('English Language');
    expect(normalizeAdminSubject('Economics')).toBe('Economics');
  });

  test('dynamically derives options across all 4 tab schemas', () => {
    const examPapers = [
      { id: '1', metadata: { exam_board: 'Edexcel', qualification: 'IGCSE', subject: 'English Language', exam_code: '4EA1/01' } },
      { id: '2', metadata: { exam_board: 'WJEC Eduqas', qualification: 'GCSE', subject: 'Mathematics', exam_code: 'C300U10-1' } },
      { id: '3', metadata: { exam_board: 'AQA', qualification: 'A-Level', subject: 'Economics', exam_code: '7136/1' } }
    ];

    const paperOpts = deriveAdminFilterOptions(examPapers, 'json');
    expect(paperOpts.boards).toEqual(['All', 'AQA', 'Pearson Edexcel', 'WJEC Eduqas']);
    expect(paperOpts.qualifications).toEqual(['All', 'GCSE', 'IGCSE', 'A-Level']);
    expect(paperOpts.subjects).toEqual(['All', 'Mathematics', 'Economics', 'English Language']);

    const markingSchemes = [
      { id: 'ms1', examDetails: { board: 'OCR', qualification: 'GCSE', subject: 'Maths', paperCode: 'J560/01' } }
    ];
    const msOpts = deriveAdminFilterOptions(markingSchemes, 'marking');
    expect(msOpts.boards).toEqual(['All', 'OCR']);
    expect(msOpts.qualifications).toEqual(['All', 'GCSE']);
    expect(msOpts.subjects).toEqual(['All', 'Mathematics']);

    const gradeBoundaries = [
      {
        id: 'gb1',
        exam_board: 'Pearson Edexcel',
        qualification: 'GCSE',
        subjects: [
          { name: 'Mathematics', code: '1MA1' },
          { name: 'Physics', code: '1PH0' }
        ]
      }
    ];
    const gbOpts = deriveAdminFilterOptions(gradeBoundaries, 'boundaries');
    expect(gbOpts.boards).toEqual(['All', 'Pearson Edexcel']);
    expect(gbOpts.qualifications).toEqual(['All', 'GCSE']);
    expect(gbOpts.subjects).toEqual(['All', 'Mathematics', 'Physics']);

    const examinerReports = [
      { id: 'er1', examDetails: { exam_board: 'CIE', qualification: 'IAL', subject: 'Chemistry', paperCode: '9701/11' } }
    ];
    const erOpts = deriveAdminFilterOptions(examinerReports, 'reports');
    expect(erOpts.boards).toEqual(['All', 'CIE']);
    expect(erOpts.qualifications).toEqual(['All', 'IAL']);
    expect(erOpts.subjects).toEqual(['All', 'Chemistry']);
  });

  test('does not cross-match GCSE with IGCSE or A-Level with IAL', () => {
    const entries = [
      { id: 'gcse', metadata: { exam_board: 'Pearson Edexcel', qualification: 'GCSE', subject: 'Mathematics' } },
      { id: 'igcse', metadata: { exam_board: 'Pearson Edexcel', qualification: 'IGCSE', subject: 'Mathematics' } },
      { id: 'alevel', metadata: { exam_board: 'Pearson Edexcel', qualification: 'A-Level', subject: 'Mathematics' } },
      { id: 'ial', metadata: { exam_board: 'Pearson Edexcel', qualification: 'IAL', subject: 'Mathematics' } }
    ];

    expect(filterAdminEntries(entries, 'json', { qualification: 'GCSE' }).map(e => e.id)).toEqual(['gcse']);
    expect(filterAdminEntries(entries, 'json', { qualification: 'IGCSE' }).map(e => e.id)).toEqual(['igcse']);
    expect(filterAdminEntries(entries, 'json', { qualification: 'A-Level' }).map(e => e.id)).toEqual(['alevel']);
    expect(filterAdminEntries(entries, 'json', { qualification: 'IAL' }).map(e => e.id)).toEqual(['ial']);
  });
});

describe('AdminFilterContainer', () => {
  const sampleEntries = [
    { id: '1', metadata: { exam_board: 'WJEC Eduqas', qualification: 'GCSE', subject: 'English Language' } },
    { id: '2', metadata: { exam_board: 'Pearson Edexcel', qualification: 'IGCSE', subject: 'Economics' } }
  ];

  test('renders dynamic DB options and invokes callbacks on click', () => {
    const onBoard = jest.fn();
    const onQual = jest.fn();
    const onSubj = jest.fn();

    render(
      <AdminFilterContainer
        entries={sampleEntries}
        tabType="json"
        examBoard="All"
        qualification="All"
        subject="All"
        onExamBoardChange={onBoard}
        onQualificationChange={onQual}
        onSubjectChange={onSubj}
      />
    );

    expect(screen.getByRole('button', { name: 'WJEC Eduqas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pearson Edexcel' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'IGCSE' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Economics' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'WJEC Eduqas' }));
    expect(onBoard).toHaveBeenCalledWith('WJEC Eduqas');

    fireEvent.click(screen.getByRole('button', { name: 'IGCSE' }));
    expect(onQual).toHaveBeenCalledWith('IGCSE');

    fireEvent.click(screen.getByRole('button', { name: 'Economics' }));
    expect(onSubj).toHaveBeenCalledWith('Economics');
  });

  test('auto-resets stale filters to All when not present in current tab DB entries', () => {
    const onBoard = jest.fn();
    const onQual = jest.fn();
    const onSubj = jest.fn();

    render(
      <AdminFilterContainer
        entries={sampleEntries}
        tabType="json"
        examBoard="OCR"
        qualification="A-Level"
        subject="Biology"
        onExamBoardChange={onBoard}
        onQualificationChange={onQual}
        onSubjectChange={onSubj}
        loading={false}
      />
    );

    expect(onBoard).toHaveBeenCalledWith('All');
    expect(onQual).toHaveBeenCalledWith('All');
    expect(onSubj).toHaveBeenCalledWith('All');
  });
});
