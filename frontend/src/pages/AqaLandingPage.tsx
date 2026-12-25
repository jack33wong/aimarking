import React from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import LandingPageHeader from '../components/layout/LandingPageHeader';
import HeroAnimation from '../components/layout/HeroAnimation';
import LandingFooter from '../components/layout/LandingFooter';
import SeoHeader from '../components/common/SeoHeader';
import { saveLandingExamContext } from '../utils/landingContext';
import SupportedPapers from '../components/landing/SupportedPapers';
import './AqaLandingPage.css';

export const AqaLandingPage: React.FC = () => {
    const navigate = useNavigate();
    const location = useLocation();

    const isEnglishRoute = location.pathname.includes('english') ||
        new URLSearchParams(location.search).get('subject') === 'english' ||
        new URLSearchParams(location.search).get('tab') === 'english';

    const [startAnimations, setStartAnimations] = React.useState(false);

    React.useEffect(() => {
        saveLandingExamContext({
            board: 'AQA',
            subject: isEnglishRoute ? 'English Language' : 'Mathematics',
            qualification: isEnglishRoute ? 'GCSE' : '',
            sourcePath: location.pathname + location.search,
        });
    }, [isEnglishRoute, location.pathname, location.search]);

    React.useEffect(() => {
        const timer = setTimeout(() => setStartAnimations(true), 100);
        return () => clearTimeout(timer);
    }, []);

    const handleFilterChange = React.useCallback(
        ({ qualification, subject }: { qualification: string; board: string; subject: string }) => {
            saveLandingExamContext({
                board: 'AQA',
                subject,
                qualification,
                sourcePath: location.pathname + location.search,
            });
        },
        [location.pathname, location.search]
    );

    return (
        <div className="light-mode-forced aqa-landing-page">
            <SeoHeader
                title={isEnglishRoute
                    ? "AQA GCSE English Language Model Answers & AI Marking | Spec 8700"
                    : "AQA GCSE & A-Level Maths Model Answers & AI Marking | Spec 8300 & 7357"}
                description={isEnglishRoute
                    ? "Get instant AQA GCSE English Language (8700/1 & 8700/2) model answers and AI marking for past papers. Accurate marking schemes for Creative & Viewpoints (2020-2025)."
                    : "Get instant AQA GCSE Maths (8300) and A-Level Maths (7357) model answers and AI marking for past papers. Accurate marking schemes and step-by-step solutions (2020-2025)."}
                canonicalUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-aqa-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-aqa-gcse-maths-past-papers"}
                ogTitle={isEnglishRoute
                    ? "AQA GCSE English Language Model Answers | Instant AI Marking & Grades"
                    : "AQA GCSE & A-Level Maths Model Answers | Instant AI Marking & Grades"}
                ogDescription={isEnglishRoute
                    ? "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for AQA 8700 English Language (2020-2025)."
                    : "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for all AQA 8300 GCSE & 7357 A-Level maths papers (2020-2025)."}
                ogUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-aqa-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-aqa-gcse-maths-past-papers"}
            />

            <LandingPageHeader />

            <section className="landing-section aqa-hero-section">
                <div className={`aqa-hero-content ${startAnimations ? 'trigger-anim' : ''}`}>
                    <h1 className="aqa-hero-title">
                        Instantly Mark Your <span className="aqa-highlight-blue">AQA</span> {isEnglishRoute ? 'English Language' : 'Maths'} Papers
                    </h1>
                    <p className="aqa-hero-subtitle">
                        {isEnglishRoute
                            ? 'Stop staring at confusing AQA mark schemes. Scan your handwritten 2020-2025 past papers and let our AI instantly grade your essays like a real examiner. Supports GCSE English Language (8700/1 Creative & 8700/2 Viewpoints).'
                            : 'Stop staring at confusing AQA mark schemes. Scan your handwritten 2020-2025 past papers and let our AI instantly grade your work like a real examiner. Supports GCSE Maths (8300) and A-Level Maths (7357).'}
                    </p>

                    <div className="hero-cta-group">
                        <div className="anim-item">
                            <button className="hero-primary-cta" onClick={() => navigate('/app?action=scan')}>
                                <span>Scan Your AQA Paper</span>
                                <svg className="w-6 h-6 cta-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="24" height="24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"></path>
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"></path>
                                </svg>
                            </button>

                            <button className="hero-secondary-cta" onClick={() => navigate('/app?action=select')}>
                                <span>Upload PDF / Image</span>
                                <svg className="w-6 h-6 cta-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="24" height="24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path>
                                </svg>
                            </button>

                            <p className="hero-trust-microcopy">
                                {isEnglishRoute
                                    ? 'Supports AQA 2020-2025 GCSE English Language (8700). No credit card required.'
                                    : 'Supports AQA 2020-2025 (GCSE Higher/Foundation Maths & A-Level Maths). No credit card required.'}
                            </p>
                        </div>
                    </div>
                </div>
            </section>

            <HeroAnimation subject={isEnglishRoute ? 'english' : 'maths'} />

            <section className="landing-section aqa-feature-row">
                <div className="aqa-feature-container">
                    <div className="aqa-feature-visual">
                        <div className="aqa-mockup-frame">
                            <img
                                src={isEnglishRoute ? '/images/english_spatial_marking_q2.jpg' : '/images/spatial_mapping_v3.png'}
                                alt={isEnglishRoute ? 'AQA 8700 English Language LoR Marking' : 'AQA Maths Logic Analysis'}
                                style={{ width: '100%', borderRadius: '8px' }}
                            />
                            <div className="aqa-badge-overlay">
                                {isEnglishRoute ? 'AQA 8700 LoR Check' : 'AQA 8300 & 7357 Logic Check'}
                            </div>
                        </div>
                    </div>
                    <div className="aqa-feature-text">
                        <h2 className="aqa-section-title">
                            {isEnglishRoute ? 'Hit Every Level & Assessment Objective' : 'Get Every Method & Accuracy Mark'}
                        </h2>
                        <p className="aqa-section-body">
                            {isEnglishRoute
                                ? 'AQA 8700 examiners reward perceptive language analysis (AO2), structural shifts, and critical evaluation (AO4). Our AI grades your handwritten essays against official Levels of Response marking schemes, showing you exactly how to push from Level 3 to Level 4.'
                                : 'AQA Maths examiners reward clear method steps (M1) even when your final answer slips. Our AI reads your handwritten working step-by-step to find every hidden mark you deserve, showing you exactly how to boost your grade.'}
                        </p>
                    </div>
                </div>
            </section>

            <section className="landing-section aqa-feature-row">
                <div className="aqa-feature-container">
                    <div className="aqa-feature-text">
                        <h2 className="aqa-section-title">Stuck on a Hard Question?</h2>
                        <p className="aqa-section-body">
                            {isEnglishRoute
                                ? 'Generate Grade 9, Level 4 model exemplars using the exact analytical structure, embedded quotes, and evaluative phrasing that AQA 8700 examiners look for across Paper 1 and Paper 2.'
                                : 'Generate perfect, step-by-step model answers using the exact mathematical layout and terminology that AQA 8300 and 7357 examiners look for to award full M1 and A1 marks.'}
                        </p>
                    </div>
                    <div className="aqa-feature-visual">
                        <div className="exemplar-preview-container">
                            <div className="aqa-mobile-frame">
                                <div className="aqa-mobile-screen">
                                    <img
                                        src={isEnglishRoute ? '/images/english_model_answer_exemplar.jpg?v=3' : '/images/aqa_question_mode_v2.png'}
                                        alt={isEnglishRoute ? 'GCSE English Language Grade 9 Model Exemplar with AO2 Level 4 Annotations' : 'GCSE Maths Step-by-Step Model Answer'}
                                        style={{
                                            width: '100%',
                                            height: '100%',
                                            objectFit: isEnglishRoute ? 'contain' : 'cover',
                                            objectPosition: 'top center',
                                            padding: isEnglishRoute ? '10px 8px 0 8px' : '0',
                                            boxSizing: 'border-box',
                                            backgroundColor: '#ffffff'
                                        }}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            <SupportedPapers
                sectionId="papers"
                lockedBoard="AQA"
                defaultQualification="ALL"
                defaultSubject={isEnglishRoute ? 'English Language' : 'Mathematics'}
                accentColor="#004B98"
                title="AQA Official Past Paper Library"
                byoTitle="Don't see your AQA paper yet?"
                byoButtonLabel="Upload AQA Paper + Mark Scheme"
                onFilterChange={handleFilterChange}
            />

            <section className="tutor-feature-section">
                <h2 className="section-title center">Stop Guessing Why You Lost Marks</h2>
                <div className="tutor-feature-card">
                    <div className="tutor-card-visual">
                        <div className="board-chat-mockup">
                            {isEnglishRoute ? (
                                <>
                                    <div className="chat-bubble user">
                                        How do I push my Question 4 response to Level 4 on AQA 8700/1?
                                    </div>
                                    <div className="chat-bubble ai">
                                        To reach <strong>Level 4 (Perceptive &amp; Detailed)</strong>, go beyond analyzing quotes in isolation. Zoom in on how structural shifts and the writer&apos;s tone shape the reader&apos;s reaction.
                                    </div>
                                </>
                            ) : (
                                <>
                                    <div className="chat-bubble user">Why is this only 2 marks?</div>
                                    <div className="chat-bubble ai">
                                        You missed the <strong>A1 Accuracy Mark</strong>. For AQA Maths, you must
                                        explicitly state the value of the rearrangement to get full marks.
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="tutor-card-text">
                        <h2 className="board-section-title">Your 24/7 Personal AQA Tutor</h2>
                        <p className="board-section-body">
                            Don't just look at a red 'X'. Chat directly with our AI to understand why you dropped a mark, get a simpler explanation of the AQA mark scheme, and confidently tackle the next paper.
                        </p>
                        <div className="feature-tag">Pro &amp; Ultra Feature</div>
                    </div>
                </div>
            </section>

            <LandingFooter />
        </div>
    );
};

export default AqaLandingPage;