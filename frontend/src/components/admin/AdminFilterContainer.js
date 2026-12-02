import React, { useMemo, useEffect } from 'react';
import { deriveAdminFilterOptions } from './adminFilterUtils';
import './AdminFilterContainer.css';

/**
 * Reusable filter bar for Admin Page tabs:
 *  - Exam Papers ('json')
 *  - Marking Schemes ('marking')
 *  - Grade Boundaries ('boundaries')
 *  - Examiner Reports ('reports')
 *
 * Dynamically derives Exam Board, Qualification, and Subject filter options
 * from the database entries loaded for the active tab.
 */
const AdminFilterContainer = ({
  entries = [],
  tabType = 'json',
  examBoard = 'All',
  qualification = 'All',
  subject = 'All',
  onExamBoardChange,
  onQualificationChange,
  onSubjectChange,
  loading = false
}) => {
  const { boards, qualifications, subjects } = useMemo(
    () => deriveAdminFilterOptions(entries, tabType, { examBoard, qualification }),
    [entries, tabType, examBoard, qualification]
  );

  // Auto-reset active filters to 'All' if they are no longer present in the tab's DB data
  useEffect(() => {
    if (loading || entries.length === 0) return;

    if (examBoard !== 'All' && !boards.includes(examBoard)) {
      onExamBoardChange?.('All');
    }
  }, [loading, entries.length, boards, examBoard, onExamBoardChange]);

  useEffect(() => {
    if (loading || entries.length === 0) return;

    if (qualification !== 'All' && !qualifications.includes(qualification)) {
      onQualificationChange?.('All');
    }
  }, [loading, entries.length, qualifications, qualification, onQualificationChange]);

  useEffect(() => {
    if (loading || entries.length === 0) return;

    if (subject !== 'All' && !subjects.includes(subject)) {
      onSubjectChange?.('All');
    }
  }, [loading, entries.length, subjects, subject, onSubjectChange]);

  return (
    <div className="admin-filter-container">
      {/* Row 1: Dynamic Exam Boards + Separator + Dynamic Qualifications */}
      <div className="admin-filter-row">
        <div className="admin-filter-tabs" role="group" aria-label="Filter by exam board">
          {boards.map((board) => (
            <button
              key={board}
              type="button"
              className={`admin-filter-tab ${examBoard === board ? 'admin-filter-tab--active' : ''}`}
              onClick={() => onExamBoardChange?.(board)}
            >
              {board}
            </button>
          ))}
        </div>

        {qualifications.length > 1 && (
          <>
            <div className="admin-filter-separator" />

            <div className="admin-filter-tabs" role="group" aria-label="Filter by qualification">
              {qualifications.map((qual) => (
                <button
                  key={qual}
                  type="button"
                  className={`admin-filter-tab ${qualification === qual ? 'admin-filter-tab--active' : ''}`}
                  onClick={() => onQualificationChange?.(qual)}
                >
                  {qual}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Row 2: Dynamic Subjects */}
      {subjects.length > 1 && (
        <div className="admin-filter-row admin-filter-row--subjects">
          <div className="admin-filter-tabs" role="group" aria-label="Filter by subject">
            {subjects.map((subj) => (
              <button
                key={subj}
                type="button"
                className={`admin-filter-tab ${subject === subj ? 'admin-filter-tab--active' : ''}`}
                onClick={() => onSubjectChange?.(subj)}
              >
                {subj}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminFilterContainer;
