import React from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import LandingPageHeader from '../components/layout/LandingPageHeader';
import HeroAnimation from '../components/layout/HeroAnimation';
import LandingFooter from '../components/layout/LandingFooter';
import SeoHeader from '../components/common/SeoHeader';
import { saveLandingExamContext } from '../utils/landingContext';
import SupportedPapers from '../components/landing/SupportedPapers';
import './OcrLandingPage.css';

export const OcrLandingPage: React.FC = () => {
    const navigate = useNavigate();
    const location = useLocation();

    const isEnglishRoute = location.pathname.includes('english') ||
        new URLSearchParams(location.search).get('subject') === 'english' ||
        new URLSearchParams(location.search).get('tab') === 'english';

    const [startAnimations, setStartAnimations] = React.useState(false);

    React.useEffect(() => {
        saveLandingExamContext({
            board: 'OCR',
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
                board: 'OCR',
                subject,
                qualification,
                sourcePath: location.pathname + location.search,
            });
        },
        [location.pathname, location.search]
    );

    return (
        <div className="light-mode-forced ocr-landing-page">
            <SeoHeader
                title={isEnglishRoute
                    ? "OCR GCSE English Language Model Answers & AI Marking | Spec J351"
                    : "OCR GCSE Maths Model Answers & AI Marking | Spec J560"}
                description={isEnglishRoute
                    ? "Get instant OCR GCSE English Language (J351/01 & J351/02) model answers and AI marking for past papers. Non-Fiction & Literary (2020-2026)."
                    : "Get instant OCR GCSE Maths (J560) model answers and AI marking for past papers. Detailed mark schemes and step-by-step solutions (2020-2026)."}
                canonicalUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-ocr-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-ocr-gcse-maths-past-papers"}
                ogTitle={isEnglishRoute
                    ? "OCR GCSE English Language Model Answers | Instant AI Marking"
                    : "OCR GCSE Maths Model Answers | Instant AI Marking"}
                ogDescription={isEnglishRoute
                    ? "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for OCR J351 English Language (2020-2026)."
                    : "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for all OCR J560 GCSE Maths papers (2020-2026)."}
                ogUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-ocr-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-ocr-gcse-maths-past-papers"}
            />

            <LandingPageHeader />

            <section className="landing-section ocr-hero-section">
                <div className={`ocr-hero-content ${startAnimations ? 'trigger-anim' : ''}`}>
                    <h1 className="ocr-hero-title">
                        Instantly Mark Your <span className="ocr-highlight-green">OCR</span> {isEnglishRoute ? 'English Language' : 'Maths'} Papers
                    </h1>
                    <p className="ocr-hero-subtitle">
                        {isEnglishRoute
                            ? 'Stop staring at confusing OCR mark schemes. Scan your handwritten 2020-2026 past papers and let our AI instantly grade your essays like a real examiner. Supports GCSE English Language (J351/01 Non-Fiction & J351/02 Literary).'
                            : 'Stop staring at confusing OCR mark schemes. Scan your handwritten 2020-2026 past papers and let our AI instantly grade your work like a real examiner. Supports GCSE Maths (J560).'}
                    </p>
                    {!isEnglishRoute && (
                        <p className="ocr-hero-subtitle">(Note: OCR A-Level Maths support is currently in training and launching soon!)</p>
                    )}
                    <div className="hero-cta-group">
                        <div className="anim-item">
                            <button className="hero-primary-cta" onClick={() => navigate('/app?action=scan')}>
                                <span>Scan Your OCR Paper</span>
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
                                    ? 'Supports OCR 2020-2026 GCSE English Language (J351). No credit card required.'
                                    : 'Supports OCR 2020-2026 (GCSE Higher/Foundation Maths J560). No credit card required.'}
                            </p>
                        </div>
                    </div>
                </div>
            </section>

            <HeroAnimation subject={isEnglishRoute ? 'english' : 'maths'} />

            <section className="landing-section ocr-feature-row">
                <div className="ocr-feature-container">
                    <div className="ocr-feature-visual">
                        <div className="ocr-mockup-frame">
                            <img
                                src={isEnglishRoute ? '/images/english_spatial_marking_q2.jpg' : '/images/spatial_mapping_v3.png'}
                                alt={isEnglishRoute ? 'OCR J351 English Language LoR Marking' : 'OCR Maths Logic Analysis'}
                                style={{ width: '100%', borderRadius: '8px' }}
                            />
                            <div className="ocr-badge-overlay">
                                {isEnglishRoute ? 'OCR J351 LoR Check' : 'OCR J560 Logic Check'}
                            </div>
                        </div>
                    </div>
                    <div className="ocr-feature-text">
                        <h2 className="ocr-section-title">
                            {isEnglishRoute ? 'OCR English Marking Schemes & Synthesis' : 'OCR Maths Examiner Logic'}
                        </h2>
                        <p className="ocr-section-body">
                            {isEnglishRoute
                                ? 'OCR J351 tests perceptive analysis and comparison across contrasting 19th & 21st-century texts. Our AI grades your handwritten essays against official Levels of Response marking schemes, ensuring you get credit for every analytical synthesis and evaluative point.'
                                : 'OCR J560 papers test multi-step problem solving and mathematical reasoning. Our AI reads your handwritten working step-by-step to recognize OCR-specific marking patterns, ensuring you get every valid method and special-case mark.'}
                        </p>
                    </div>
                </div>
            </section>

            <section className="landing-section ocr-feature-row">
                <div className="ocr-feature-container">
                    <div className="ocr-feature-text">
                        <h2 className="ocr-section-title">Crystal Clear Solutions &amp; Model Exemplars</h2>
                        <p className="ocr-section-body">
                            {isEnglishRoute
                                ? 'Our model exemplars break down the hardest OCR J351 synthesis, evaluation, and writing tasks. Learn the exact comparative layout and analytical phrasing required to secure Level 4 / Grade 9 marks.'
                                : 'Our model answers break down the most difficult OCR J560 questions into manageable steps. Learn the exact mathematical terminology and proof structure required to secure full M1 and A1 marks.'}
                        </p>
                    </div>
                    <div className="ocr-feature-visual">
                        <div className="exemplar-preview-container">
                            <div className="ocr-mobile-frame">
                                <div className="ocr-mobile-screen">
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
                lockedBoard="OCR"
                defaultQualification="ALL"
                defaultSubject={isEnglishRoute ? 'English Language' : 'Mathematics'}
                accentColor="#029d42"
                title="OCR Official Past Paper Library"
                byoTitle="Don't see your OCR paper yet?"
                byoButtonLabel="Upload OCR Paper + Mark Scheme"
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
                                        How do I score full marks on OCR J351/01 Question 2?
                                    </div>
                                    <div className="chat-bubble ai">
                                        For <strong>OCR J351/01 Q2</strong>, ensure you synthesize specific similarities across both texts with embedded quotes, focusing on the writers&apos; thoughts and feelings rather than external facts.
                                    </div>
                                </>
                            ) : (
                                <>
                                    <div className="chat-bubble user">How do I get the 'special case' marks?</div>
                                    <div className="chat-bubble ai">
                                        For OCR Maths, these are often <strong>SC marks</strong>. If you used the wrong perimeter but your method was consistent, our AI identifies this and awards the credit automatically.
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="tutor-card-text">
                        <h2 className="board-section-title">Your 24/7 Personal OCR Tutor</h2>
                        <p className="board-section-body">
                            Don't just look at a red 'X'. Chat directly with our AI to understand why you dropped a mark, get a simpler explanation of the OCR mark scheme, and confidently tackle the next paper.
                        </p>
                        <div className="feature-tag">Pro &amp; Ultra Feature</div>
                    </div>
                </div>
            </section>

            <LandingFooter />
        </div>
    );
};

export default OcrLandingPage;
