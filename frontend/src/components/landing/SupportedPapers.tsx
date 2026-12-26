import React, { useMemo, useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { ShieldCheck, ChevronLeft, ChevronRight, Loader2, Upload } from 'lucide-react';
import { trackPaperInteraction } from '../../utils/analytics';
import { saveLandingExamContext } from '../../utils/landingContext';
import '../../pages/PastPaperShared.css';
import './SupportedPapers.css';

export interface CatalogPaper {
    id: string;
    qualification: string;
    board: string;
    subject: string;
    code: string;
    name: string;
    series: string;
    tier: string;
    tierCode: string;
    type: string;
    publicDownloadable?: boolean;
}

export interface SupportedPapersProps {
    sectionId?: string;
    badgeText?: string;
    title?: string;
    statusText?: string;
    accentColor?: string;
    lockedBoard?: string;
    lockedQualifications?: string[];
    lockedSubject?: string;
    catalogFilter?: (paper: CatalogPaper) => boolean;
    defaultQualification?: string;
    defaultSubject?: string;
    byoTitle?: string;
    byoDescription?: string;
    byoButtonLabel?: string;
    emptyMessage?: string;
    onFilterChange?: (selection: { qualification: string; board: string; subject: string }) => void;
}

const DEFAULT_ACCENT_COLOR = '#7f00ff';

const QUAL_ORDER = [
    'GCSE', 'IGCSE', 'A-Level', 'IAL', 'AS-Level', 'International AS',
    'O Level', 'National 5', 'Level 3', 'IB', 'AP'
];

const compareQualifications = (a: string, b: string): number => {
    const ia = QUAL_ORDER.indexOf(a);
    const ib = QUAL_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
};

const hexToRgbString = (hex: string): string => {
    const cleaned = (hex || '').trim().replace(/^#/, '');
    if (cleaned.length === 3) {
        const r = parseInt(cleaned[0] + cleaned[0], 16);
        const g = parseInt(cleaned[1] + cleaned[1], 16);
        const b = parseInt(cleaned[2] + cleaned[2], 16);
        if ([r, g, b].every((n) => !Number.isNaN(n))) return `${r}, ${g}, ${b}`;
    } else if (cleaned.length === 6) {
        const r = parseInt(cleaned.slice(0, 2), 16);
        const g = parseInt(cleaned.slice(2, 4), 16);
        const b = parseInt(cleaned.slice(4, 6), 16);
        if ([r, g, b].every((n) => !Number.isNaN(n))) return `${r}, ${g}, ${b}`;
    }
    return '127, 0, 255';
};

const getShortBoardName = (board: string): string => {
    if (/pearson\s+edexcel/i.test(board || '')) return 'Edexcel';
    return board;
};

const matchesBoard = (paperBoard: string, targetBoard: string): boolean => {
    const a = (paperBoard || '').trim().toLowerCase();
    const b = (targetBoard || '').trim().toLowerCase();
    if (!a || !b) return false;
    if (a === b) return true;
    const isEdexcel = (s: string) => s === 'edexcel' || s === 'pearson edexcel';
    if (isEdexcel(a) && isEdexcel(b)) return true;
    return false;
};

const isEnglishPaper = (codeOrTitle: string = '') =>
    /\b(8700|8702|1EN0|1ET0|J351|J352|C700|C720)\b|english/i.test(codeOrTitle);

const getPaperTypeLabel = (paper: CatalogPaper) => {
    const isEnglish = isEnglishPaper(`${paper.code} ${paper.subject}`);
    if (!isEnglish) {
        return paper.tier || paper.type || '';
    }
    const code = (paper.code || paper.name || '').toUpperCase();
    if (code.includes('8700/1') || code.includes('8700-1')) return 'PAPER 1 • CREATIVE';
    if (code.includes('8700/2') || code.includes('8700-2')) return 'PAPER 2 • VIEWPOINTS';
    if (code.includes('1EN0/01') || code.includes('1EN0-01') || code.includes('1EN0/1') || code.includes('1EN0-1')) return 'PAPER 1 • FICTION';
    if (code.includes('1EN0/02') || code.includes('1EN0-02') || code.includes('1EN0/2') || code.includes('1EN0-2')) return 'PAPER 2 • NON-FICTION';
    if (code.includes('J351/01') || code.includes('J351-01') || code.includes('J351/1') || code.includes('J351-1')) return 'PAPER 1 • NON-FICTION';
    if (code.includes('J351/02') || code.includes('J351-02') || code.includes('J351/2') || code.includes('J351-2')) return 'PAPER 2 • LITERARY';
    return paper.tier || paper.type || '';
};

const getBoardToolUrl = (board: string, qualification: string, subject: string): string => {
    const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const bLower = board.toLowerCase();
    const qLower = qualification.toLowerCase();
    const sLower = subject.toLowerCase();

    if ((qLower === 'gcse' || qLower === 'a-level' || qLower === 'as-level') && sLower.includes('math')) {
        if (bLower.includes('edexcel')) return '/mark-edexcel-gcse-maths-past-papers';
        if (bLower === 'aqa') return '/mark-aqa-gcse-maths-past-papers';
        if (bLower === 'ocr') return '/mark-ocr-gcse-maths-past-papers';
    }
    if (qLower === 'gcse' && sLower.includes('english')) {
        if (bLower.includes('edexcel')) return '/mark-edexcel-gcse-english-language-past-papers';
        if (bLower === 'aqa') return '/mark-aqa-gcse-english-language-past-papers';
        if (bLower === 'ocr') return '/mark-ocr-gcse-english-language-past-papers';
    }
    if (qLower === 'igcse') return '/exams/cambridge-igcse';
    if (qLower === 'o level' || qLower === 'o-level') return '/exams/cambridge-o-level';
    if (qLower === 'ial' || qLower === 'international as') return '/exams/international-a-level';
    if (qLower === 'national 5' || bLower === 'sqa') return '/exams/sqa-national-5';
    if (qLower === 'ib') return '/exams/ib-diploma';
    if (qLower === 'ap' || bLower.includes('college board')) return '/exams/ap-stem-frq';

    const boardSlug = bLower.includes('edexcel') ? 'edexcel' : slugify(board);
    return `/exams/${slugify(qualification)}/${boardSlug}/${slugify(subject)}`;
};

const parseSeriesDate = (s: string) => {
    const parts = (s || '').split(' ');
    if (parts.length < 2) return 0;
    const months: Record<string, number> = {
        'january': 0, 'february': 1, 'march': 2, 'april': 3, 'may': 4, 'june': 5,
        'summer': 5, 'may/june': 5, 'july': 6, 'august': 7, 'september': 8,
        'october': 9, 'october/november': 10, 'november': 10, 'december': 11
    };
    const m = months[parts[0].toLowerCase()] ?? 5;
    const y = parseInt(parts[parts.length - 1], 10) || 0;
    return new Date(y, m).getTime();
};

export const SupportedPapers: React.FC<SupportedPapersProps> = ({
    sectionId = 'supported-papers',
    badgeText = 'Live Syllabus Coverage',
    title = 'Auto-Growing Official Past Paper Library',
    statusText = 'Updated dynamically from verified official mark schemes in our database',
    accentColor = DEFAULT_ACCENT_COLOR,
    lockedBoard,
    lockedQualifications,
    lockedSubject,
    catalogFilter,
    defaultQualification,
    defaultSubject,
    byoTitle = "Don't see your paper yet (e.g. IGCSE, IAL, O Level, National 5, IB, or AP® STEM FRQ)?",
    byoDescription = "Upload your handwritten paper together with its official mark scheme PDF — it's marked immediately and automatically added to the library.",
    byoButtonLabel = 'Upload Paper + Mark Scheme',
    emptyMessage = 'No papers match this filter yet.',
    onFilterChange
}) => {
    const navigate = useNavigate();
    const location = useLocation();
    const scrollRefs = useRef<(HTMLDivElement | null)[]>([]);
    const onFilterChangeRef = useRef(onFilterChange);
    onFilterChangeRef.current = onFilterChange;

    const [catalog, setCatalog] = useState<CatalogPaper[]>([]);
    const [loading, setLoading] = useState(true);
    const [selectedQualification, setSelectedQualification] = useState<string>('ALL');
    const [selectedBoard, setSelectedBoard] = useState<string>('ALL');
    const [selectedSubject, setSelectedSubject] = useState<string>('ALL');

    const resolvedAccent = accentColor || DEFAULT_ACCENT_COLOR;
    const accentRgb = useMemo(() => hexToRgbString(resolvedAccent), [resolvedAccent]);
    const lockedQualificationsKey = useMemo(
        () => (lockedQualifications ? lockedQualifications.map((q) => q.toLowerCase()).join('|') : ''),
        [lockedQualifications]
    );
    const hasCustomFilter = Boolean(catalogFilter);

    const handleScroll = (index: number, direction: 'left' | 'right') => {
        const container = scrollRefs.current[index];
        if (container) {
            const scrollAmount = container.clientWidth;
            container.scrollBy({
                left: direction === 'left' ? -scrollAmount : scrollAmount,
                behavior: 'smooth'
            });
        }
    };

    useEffect(() => {
        let isMounted = true;
        const fetchData = async () => {
            try {
                const response = await fetch('/api/exams/public-list');
                const json = await response.json();
                if (isMounted && json.success && Array.isArray(json.catalog)) {
                    setCatalog(json.catalog);
                }
            } catch (error) {
                console.error('Error fetching exam data:', error);
            } finally {
                if (isMounted) setLoading(false);
            }
        };
        fetchData();
        return () => {
            isMounted = false;
        };
    }, []);

    // Scope catalog by locked props / custom predicate before computing filter options
    const scopedCatalog = useMemo(() => {
        const qualSet = lockedQualificationsKey
            ? new Set(lockedQualificationsKey.split('|').filter(Boolean))
            : null;
        const subjLower = lockedSubject ? lockedSubject.trim().toLowerCase() : '';

        return catalog.filter((p) => {
            if (catalogFilter && !catalogFilter(p)) return false;
            if (lockedBoard && !matchesBoard(p.board, lockedBoard)) return false;
            if (qualSet && !qualSet.has((p.qualification || '').trim().toLowerCase())) return false;
            if (subjLower && (p.subject || '').trim().toLowerCase() !== subjLower) return false;
            return true;
        });
    }, [catalog, catalogFilter, lockedBoard, lockedQualificationsKey, lockedSubject]);

    // Initialize/reset selections whenever catalog loads or scoping/defaults change
    useEffect(() => {
        if (loading) return;

        let nextQual = 'ALL';
        if (defaultQualification === 'ALL') {
            nextQual = 'ALL';
        } else if (defaultQualification) {
            const match = scopedCatalog.find(
                (p) => (p.qualification || '').trim().toLowerCase() === defaultQualification.trim().toLowerCase()
            );
            nextQual = match ? match.qualification : 'ALL';
        } else if (lockedQualificationsKey) {
            nextQual = 'ALL';
        } else {
            const gcseMatch = scopedCatalog.find((p) => (p.qualification || '').toLowerCase() === 'gcse');
            nextQual = gcseMatch ? gcseMatch.qualification : 'ALL';
        }

        let nextSubject = 'ALL';
        if (defaultSubject === 'ALL') {
            nextSubject = 'ALL';
        } else {
            const requestedSubject =
                defaultSubject !== undefined
                    ? defaultSubject
                    : (!lockedQualificationsKey && !hasCustomFilter ? 'Mathematics' : undefined);

            if (requestedSubject) {
                const reqLower = requestedSubject.trim().toLowerCase();
                const subjMatch = scopedCatalog.find(
                    (p) =>
                        (nextQual === 'ALL' || p.qualification === nextQual) &&
                        (p.subject || '').trim().toLowerCase() === reqLower
                );
                nextSubject = subjMatch ? subjMatch.subject : 'ALL';
            }
        }

        setSelectedQualification(nextQual);
        setSelectedBoard('ALL');
        setSelectedSubject(nextSubject);
    }, [
        loading,
        scopedCatalog,
        lockedBoard,
        lockedQualificationsKey,
        lockedSubject,
        defaultQualification,
        defaultSubject,
        hasCustomFilter
    ]);

    // Notify parent when effective selection changes
    useEffect(() => {
        if (loading || !onFilterChangeRef.current) return;
        onFilterChangeRef.current({
            qualification: selectedQualification === 'ALL' ? '' : selectedQualification,
            board: lockedBoard || (selectedBoard === 'ALL' ? '' : selectedBoard),
            subject: lockedSubject || (selectedSubject === 'ALL' ? '' : selectedSubject)
        });
    }, [loading, selectedQualification, selectedBoard, selectedSubject, lockedBoard, lockedSubject]);

    // Dynamic cascading filter options derived strictly from scoped DB records
    const availableQualifications = useMemo(() => {
        const set = new Set(scopedCatalog.map((p) => p.qualification).filter(Boolean));
        return Array.from(set).sort(compareQualifications);
    }, [scopedCatalog]);

    const availableBoards = useMemo(() => {
        const filtered = selectedQualification === 'ALL'
            ? scopedCatalog
            : scopedCatalog.filter((p) => p.qualification === selectedQualification);
        return Array.from(new Set(filtered.map((p) => p.board).filter(Boolean))).sort();
    }, [scopedCatalog, selectedQualification]);

    const availableSubjects = useMemo(() => {
        const filtered = scopedCatalog.filter((p) =>
            (selectedQualification === 'ALL' || p.qualification === selectedQualification) &&
            (selectedBoard === 'ALL' || p.board === selectedBoard)
        );
        return Array.from(new Set(filtered.map((p) => p.subject).filter(Boolean))).sort();
    }, [scopedCatalog, selectedQualification, selectedBoard]);

    const handleSelectQualification = (qual: string) => {
        setSelectedQualification(qual);
        setSelectedBoard('ALL');
        setSelectedSubject('ALL');
    };

    const handleSelectBoard = (board: string) => {
        setSelectedBoard(board);
        setSelectedSubject('ALL');
    };

    // Group matching papers into sections by (board, qualification, subject) -> series[]
    const groupedSections = useMemo(() => {
        const matching = scopedCatalog.filter((p) =>
            (selectedQualification === 'ALL' || p.qualification === selectedQualification) &&
            (selectedBoard === 'ALL' || p.board === selectedBoard) &&
            (selectedSubject === 'ALL' || p.subject === selectedSubject)
        );

        const sectionMap = new Map<string, {
            board: string;
            qualification: string;
            subject: string;
            seriesMap: Map<string, CatalogPaper[]>;
        }>();

        matching.forEach((paper) => {
            const key = `${paper.board}__${paper.qualification}__${paper.subject}`;
            if (!sectionMap.has(key)) {
                sectionMap.set(key, {
                    board: paper.board,
                    qualification: paper.qualification,
                    subject: paper.subject,
                    seriesMap: new Map()
                });
            }
            const sec = sectionMap.get(key)!;
            const seriesKey = paper.series || 'Other';
            if (!sec.seriesMap.has(seriesKey)) {
                sec.seriesMap.set(seriesKey, []);
            }
            sec.seriesMap.get(seriesKey)!.push(paper);
        });

        return Array.from(sectionMap.values())
            .map((sec) => {
                const seriesList = Array.from(sec.seriesMap.entries())
                    .map(([series, papers]) => ({
                        series,
                        papers: papers.sort((a, b) => (a.code || '').localeCompare(b.code || '', undefined, { numeric: true, sensitivity: 'base' }))
                    }))
                    .sort((a, b) => parseSeriesDate(b.series) - parseSeriesDate(a.series));
                return {
                    board: sec.board,
                    qualification: sec.qualification,
                    subject: sec.subject,
                    toolUrl: getBoardToolUrl(sec.board, sec.qualification, sec.subject),
                    seriesList
                };
            })
            .sort((a, b) =>
                a.board.localeCompare(b.board) ||
                compareQualifications(a.qualification, b.qualification) ||
                a.subject.localeCompare(b.subject)
            );
    }, [scopedCatalog, selectedQualification, selectedBoard, selectedSubject]);

    const showLevelRow = !loading && availableQualifications.length > 1;
    const showBoardRow = !loading && !lockedBoard && availableBoards.length > 1;
    const showSubjectRow = !loading && !lockedSubject && availableSubjects.length > 1;

    return (
        <section
            id={sectionId}
            className="supported-papers"
            style={{
                '--sp-accent': resolvedAccent,
                '--sp-accent-rgb': accentRgb,
                '--board-accent-color': resolvedAccent
            } as React.CSSProperties}
        >
            <div className="papers-container">
                <div className="badge-container center">
                    <span className="performance-badge">{badgeText}</span>
                </div>
                <h2>{title}</h2>
                <div className="status-freshness">
                    <span className="live-dot"></span>
                    <span className="status-text">{statusText}</span>
                </div>

                {/* Row 1: Dynamic Qualification / Level Pills */}
                {showLevelRow && (
                    <div className="supported-papers-tabs" role="tablist" aria-label="Exam levels">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={selectedQualification === 'ALL'}
                            className={`supported-papers-tab-btn ${selectedQualification === 'ALL' ? 'active' : ''}`}
                            onClick={() => handleSelectQualification('ALL')}
                        >
                            <span className="tab-text">All Levels</span>
                        </button>
                        {availableQualifications.map((qual) => (
                            <button
                                key={qual}
                                type="button"
                                role="tab"
                                aria-selected={selectedQualification === qual}
                                className={`supported-papers-tab-btn ${selectedQualification === qual ? 'active' : ''}`}
                                onClick={() => handleSelectQualification(qual)}
                            >
                                <span className="tab-text">{qual}</span>
                            </button>
                        ))}
                    </div>
                )}

                {/* Row 2 & 3: Dynamic Cascading Board & Subject Subfilters */}
                {(showBoardRow || showSubjectRow) && (
                    <div className="supported-papers-subfilters-wrap">
                        {showBoardRow && (
                            <div className="supported-papers-subfilter-row" role="tablist" aria-label="Exam boards">
                                <button
                                    type="button"
                                    className={`supported-subfilter-pill ${selectedBoard === 'ALL' ? 'active' : ''}`}
                                    onClick={() => handleSelectBoard('ALL')}
                                >
                                    All Boards
                                </button>
                                {availableBoards.map((board) => (
                                    <button
                                        key={board}
                                        type="button"
                                        className={`supported-subfilter-pill ${selectedBoard === board ? 'active' : ''}`}
                                        onClick={() => handleSelectBoard(board)}
                                    >
                                        {board}
                                    </button>
                                ))}
                            </div>
                        )}
                        {showSubjectRow && (
                            <div className="supported-papers-subfilter-row" role="tablist" aria-label="Subjects">
                                <button
                                    type="button"
                                    className={`supported-subfilter-pill ${selectedSubject === 'ALL' ? 'active' : ''}`}
                                    onClick={() => setSelectedSubject('ALL')}
                                >
                                    All Subjects
                                </button>
                                {availableSubjects.map((subject) => (
                                    <button
                                        key={subject}
                                        type="button"
                                        className={`supported-subfilter-pill ${selectedSubject === subject ? 'active' : ''}`}
                                        onClick={() => setSelectedSubject(subject)}
                                    >
                                        {subject}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                <div className="papers-display">
                    {loading ? (
                        <div className="papers-loading" style={{ gridColumn: '1 / -1' }}>
                            <Loader2 className="spinner" size={40} />
                            <p>Fetching the latest past papers...</p>
                        </div>
                    ) : groupedSections.length > 0 ? (
                        groupedSections.map((section, i) => (
                            <div key={`${section.board}-${section.qualification}-${section.subject}`} className="board-section">
                                <div className="board-main-header">
                                    <div className="header-top">
                                        <span className="board-logo-pill">
                                            <span className="board-pill-meta">{section.board} · {section.qualification}</span>
                                            <span className="board-pill-subject">{section.subject}</span>
                                        </span>
                                    </div>
                                    <div className="header-bottom">
                                        <a
                                            href={section.toolUrl}
                                            className="board-tool-link"
                                            onClick={(e) => {
                                                e.preventDefault();
                                                if (section.toolUrl === location.pathname) {
                                                    saveLandingExamContext({
                                                        board: section.board,
                                                        qualification: section.qualification,
                                                        subject: section.subject,
                                                        sourcePath: location.pathname + location.search
                                                    });
                                                    navigate('/app?action=select');
                                                } else {
                                                    navigate(section.toolUrl);
                                                }
                                            }}
                                        >
                                            Try {getShortBoardName(section.board)} {section.subject} AI Marking →
                                        </a>
                                    </div>
                                </div>

                                <div className="board-scroll-wrapper">
                                    <button
                                        className="mobile-pagination-btn left"
                                        onClick={() => handleScroll(i, 'left')}
                                        aria-label="Previous year"
                                    >
                                        <ChevronLeft size={20} />
                                    </button>

                                    <div
                                        className="board-content-scroll"
                                        ref={(el) => { scrollRefs.current[i] = el; }}
                                    >
                                        {section.seriesList.map((s, si) => (
                                            <div key={si} className="series-group">
                                                <div className="series-header">
                                                    <h4>
                                                        {section.qualification} {section.subject} · {s.series}
                                                    </h4>
                                                </div>
                                                <div className="series-papers-list">
                                                    {s.papers.map((paper, pi) => {
                                                        const typeLabel = getPaperTypeLabel(paper);
                                                        return (
                                                            <div key={paper.id || pi} className="paper-row">
                                                                <div className="paper-info">
                                                                    <span className="paper-count">{paper.name}:</span>
                                                                    <span className="paper-code-tag">{paper.code}</span>
                                                                    {typeLabel && (
                                                                        <span className="paper-type-label">
                                                                            {typeLabel}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <div className="paper-actions">
                                                                    <button
                                                                        onClick={() => {
                                                                            const paperCode = (paper.code || '').replace('/', '-');
                                                                            const parts = (s.series || '').split(' ');
                                                                            const seriesYear = parts.length >= 2
                                                                                ? parts[0].substring(0, 3).toUpperCase() + parts[parts.length - 1]
                                                                                : '';
                                                                            const finalCode = seriesYear ? `${paperCode}-${seriesYear}` : paperCode;
                                                                            trackPaperInteraction(finalCode, 'MODEL');
                                                                            navigate(`/app?code=${encodeURIComponent(finalCode)}&mode=model`);
                                                                        }}
                                                                        className="action-link model"
                                                                    >
                                                                        Model
                                                                    </button>
                                                                    <button
                                                                        onClick={() => {
                                                                            const paperCode = (paper.code || '').replace('/', '-');
                                                                            const parts = (s.series || '').split(' ');
                                                                            const seriesYear = parts.length >= 2
                                                                                ? parts[0].substring(0, 3).toUpperCase() + parts[parts.length - 1]
                                                                                : '';
                                                                            const finalCode = seriesYear ? `${paperCode}-${seriesYear}` : paperCode;
                                                                            trackPaperInteraction(finalCode, 'MARK');
                                                                            navigate(`/app?code=${encodeURIComponent(finalCode)}&mode=markingscheme`);
                                                                        }}
                                                                        className="action-link mark"
                                                                    >
                                                                        Mark
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        ))}
                                    </div>

                                    <button
                                        className="mobile-pagination-btn right"
                                        onClick={() => handleScroll(i, 'right')}
                                        aria-label="Next year"
                                    >
                                        <ChevronRight size={20} />
                                    </button>
                                </div>
                            </div>
                        ))
                    ) : (
                        <div className="no-papers-found" style={{ gridColumn: '1 / -1' }}>
                            <p>{emptyMessage}</p>
                        </div>
                    )}
                </div>

                {/* BYO Upload CTA for any handwritten paper not yet in DB */}
                <div className="supported-papers-byo-cta">
                    <div className="byo-cta-copy">
                        <strong>{byoTitle}</strong>
                        <span>{byoDescription}</span>
                    </div>
                    <button
                        type="button"
                        className="byo-cta-btn"
                        onClick={() => navigate('/app?action=select')}
                    >
                        <Upload size={16} />
                        <span>{byoButtonLabel}</span>
                    </button>
                </div>

                <p className="papers-note">
                    <ShieldCheck size={14} style={{ verticalAlign: 'middle', marginRight: '4px' }} />
                    Mark scheme pages are always free and never count toward your page limit.
                </p>
            </div>
        </section>
    );
};

export default SupportedPapers;
