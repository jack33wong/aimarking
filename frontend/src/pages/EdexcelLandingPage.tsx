import React from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import LandingPageHeader from '../components/layout/LandingPageHeader';
import HeroAnimation from '../components/layout/HeroAnimation';
import LandingFooter from '../components/layout/LandingFooter';
import SeoHeader from '../components/common/SeoHeader';
import { saveLandingExamContext } from '../utils/landingContext';
import SupportedPapers from '../components/landing/SupportedPapers';
import './EdexcelLandingPage.css';

export const EdexcelLandingPage: React.FC = () => {
    const navigate = useNavigate();
    const location = useLocation();

    const isEnglishRoute = location.pathname.includes('english') ||
        new URLSearchParams(location.search).get('subject') === 'english' ||
        new URLSearchParams(location.search).get('tab') === 'english';

    const [startAnimations, setStartAnimations] = React.useState(false);

    React.useEffect(() => {
        saveLandingExamContext({
            board: 'Pearson Edexcel',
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
                board: 'Pearson Edexcel',
                subject,
                qualification,
                sourcePath: location.pathname + location.search,
            });
        },
        [location.pathname, location.search]
    );

    return (
        <div className="light-mode-forced edexcel-landing-page">
            <SeoHeader
                title={isEnglishRoute
                    ? "Edexcel GCSE English Language Model Answers & AI Marking | Spec 1EN0"
                    : "Edexcel GCSE & A-Level Maths Model Answers & AI Marking | Spec 1MA1 & 9MA0"}
                description={isEnglishRoute
                    ? "Get instant Pearson Edexcel GCSE English Language (1EN0/01 & 1EN0/02) model answers and AI marking for past papers. Fiction & Non-Fiction (2020-2025)."
                    : "Get instant Pearson Edexcel GCSE Maths (1MA1) and A-Level Maths (9MA0) model answers and AI marking for past papers. Step-by-step solutions for Higher & Foundation (2020-2025)."}
                canonicalUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-edexcel-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-edexcel-gcse-maths-past-papers"}
                ogTitle={isEnglishRoute
                    ? "Edexcel GCSE English Language Model Answers | Instant AI Marking"
                    : "Edexcel GCSE & A-Level Maths Model Answers | Instant AI Marking"}
                ogDescription={isEnglishRoute
                    ? "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for Edexcel 1EN0 English Language (2020-2025)."
                    : "Stop searching for mark schemes. Get instant examiner-grade model answers and AI marking for all Edexcel 1MA1 GCSE & 9MA0 A-Level maths papers (2020-2025)."}
                ogUrl={isEnglishRoute
                    ? "https://aimarking.ai/mark-edexcel-gcse-english-language-past-papers"
                    : "https://aimarking.ai/mark-edexcel-gcse-maths-past-papers"}
            />

            <LandingPageHeader />

            <section className="landing-section edexcel-hero-section">
                <div className={`edexcel-hero-content ${startAnimations ? 'trigger-anim' : ''}`}>
                    <h1 className="edexcel-hero-title">
                        Instantly Mark Your <span className="edexcel-highlight-navy">Edexcel</span> {isEnglishRoute ? 'English Language' : 'Maths'} Papers
                    </h1>
                    <p className="edexcel-hero-subtitle">
                        {isEnglishRoute
                            ? 'Stop staring at confusing Pearson mark schemes. Scan your handwritten 2020-2025 past papers and let our AI instantly grade your essays like a real examiner. Supports GCSE English Language (1EN0/01 Fiction & 1EN0/02 Non-Fiction).'
                            : 'Stop staring at confusing Pearson mark schemes. Scan your handwritten 2020-2025 past papers and let our AI instantly grade your work like a real examiner. Supports GCSE Maths (1MA1) and A-Level Maths (9MA0).'}
                    </p>

                    <div className="hero-cta-group">
                        <div className="anim-item">
                            <button className="hero-primary-cta" onClick={() => navigate('/app?action=scan')}>
                                <span>Scan Your Edexcel Paper</span>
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
                                    ? 'Supports Edexcel 2020-2025 GCSE English Language (1EN0). No credit card required.'
                                    : 'Supports Edexcel 2020-2025 (GCSE Higher/Foundation Maths & A-Level Maths). No credit card required.'}
                            </p>
                        </div>
                    </div>
                </div>
            </section>

            <HeroAnimation subject={isEnglishRoute ? 'english' : 'maths'} />

            <section className="landing-section edexcel-feature-row">
                <div className="edexcel-feature-container">
                    <div className="edexcel-feature-visual">
                        <div className="edexcel-mockup-frame">
                            <img
                                src={isEnglishRoute ? '/images/english_spatial_marking_q2.jpg' : '/images/spatial_mapping_v3.png'}
                                alt={isEnglishRoute ? 'Edexcel 1EN0 English Language LoR Marking' : 'Edexcel Maths Logic Analysis'}
                                style={{ width: '100%', borderRadius: '8px' }}
                            />
                            <div className="edexcel-badge-overlay">
                                {isEnglishRoute ? 'Edexcel 1EN0 LoR Check' : 'Edexcel 1MA1 & 9MA0 Check'}
                            </div>
                        </div>
                    </div>
                    <div className="edexcel-feature-text">
                        <h2 className="edexcel-section-title">
                            {isEnglishRoute ? 'Master the Edexcel 1EN0 Marking Schemes' : 'Master the Edexcel Maths Mark Scheme'}
                        </h2>
                        <p className="edexcel-section-body">
                            {isEnglishRoute
                                ? 'Edexcel 1EN0 exams reward detailed language/structure analysis, critical evaluation, and comparative non-fiction synthesis. Our AI grades your handwritten essays against official Levels of Response marking schemes so you know exactly how to reach Level 4.'
                                : 'Edexcel Maths exams are known for challenging multi-step problems. Our AI verifies your entire logical path, ensuring you pick up every M1 method mark and follow-through mark traditional schemes make hard to understand.'}
                        </p>
                        <ul className="edexcel-strategy-list">
                            {isEnglishRoute ? (
                                <>
                                    <li>AO1–AO6 Assessment Objective Breakdown</li>
                                    <li>Levels of Response (LoR) Marking Scheme Grading</li>
                                    <li>Examiner-Style Essay Feedback</li>
                                </>
                            ) : (
                                <>
                                    <li>Instant Step-by-Step Verification</li>
                                    <li>Precise Follow-through Marking</li>
                                    <li>Examiner-Style Feedback &amp; Marking Schemes</li>
                                </>
                            )}
                        </ul>
                    </div>
                </div>
            </section>

            <section className="landing-section edexcel-feature-row">
                <div className="edexcel-feature-container">
                    <div className="edexcel-feature-text">
                        <h2 className="edexcel-section-title">Model Answers You'll Actually Understand</h2>
                        <p className="edexcel-section-body">
                            {isEnglishRoute
                                ? 'Tired of vague mark scheme descriptors? Generate Grade 9, Level 4 model exemplars that show you how to weave quotes, evaluate perspectives, and structure high-scoring fiction and non-fiction responses.'
                                : 'Tired of cryptic mark schemes? Generate perfect, step-by-step model answers that explain not just WHAT the answer is, but WHY. Perfect for mastering Grade 8/9 GCSE and A-Level maths questions.'}
                        </p>
                        <ul className="edexcel-strategy-list">
                            {isEnglishRoute ? (
                                <>
                                    <li>Untiered 1EN0/01 &amp; 1EN0/02 Exemplars</li>
                                    <li>Level 4 Analytical &amp; Comparative Structure</li>
                                    <li>Transactional &amp; Imaginative Writing Models</li>
                                </>
                            ) : (
                                <>
                                    <li>Higher &amp; Foundation Math Coverage</li>
                                    <li>A-Level Pure, Stats &amp; Mechanics</li>
                                    <li>Alternative Method Support</li>
                                </>
                            )}
                        </ul>
                    </div>
                    <div className="edexcel-feature-visual">
                        <div className="exemplar-preview-container">
                            <div className="edexcel-mobile-frame">
                                <div className="edexcel-mobile-screen">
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
                lockedBoard="Pearson Edexcel"
                defaultQualification="ALL"
                defaultSubject={isEnglishRoute ? 'English Language' : 'Mathematics'}
                accentColor="#003057"
                title="Edexcel Official Past Paper Library"
                byoTitle="Don't see your Edexcel paper yet?"
                byoButtonLabel="Upload Edexcel Paper + Mark Scheme"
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
                                        How do I score full marks on Edexcel 1EN0/02 Question 4?
                                    </div>
                                    <div className="chat-bubble ai">
                                        For <strong>Edexcel 1EN0/02 Q4 comparison</strong>, synthesize both texts paragraph-by-paragraph with integrated comparative connectives, directly comparing the writers&apos; differing perspectives.
                                    </div>
                                </>
                            ) : (
                                <>
                                    <div className="chat-bubble user">Why is this mark scheme so confusing?</div>
                                    <div className="chat-bubble ai">
                                        Pearson mark schemes use specific codes. For this question, the <strong>M1 mark</strong> is for the process of using the sine rule, while the <strong>A1 mark</strong> is for the accuracy of your final decimal.
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="tutor-card-text">
                        <h2 className="board-section-title">Your 24/7 Personal Edexcel Tutor</h2>
                        <p className="board-section-body">
                            Don't just look at a red 'X'. Chat directly with our AI to understand why you dropped a mark, get a simpler explanation of the Edexcel mark scheme, and confidently tackle the next paper.
                        </p>
                        <div className="feature-tag">Pro &amp; Ultra Feature</div>
                    </div>
                </div>
            </section>

            <LandingFooter />
        </div>
    );
};

export default EdexcelLandingPage;
