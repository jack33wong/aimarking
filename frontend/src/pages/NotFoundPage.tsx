import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import LandingPageHeader from '../components/layout/LandingPageHeader';
import LandingFooter from '../components/layout/LandingFooter';
import SEO from '../components/common/SEO';

const NotFoundPage: React.FC = () => {
    useEffect(() => {
        window.scrollTo(0, 0);
    }, []);

    return (
        <div className="light-mode-forced" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', backgroundColor: '#ffffff' }}>
            <SEO
                title="Page Not Found"
                description="The page you are looking for could not be found."
                noIndex={true}
            />
            <LandingPageHeader />
            <main
                style={{
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '120px 24px 80px',
                    textAlign: 'center',
                    maxWidth: '640px',
                    margin: '0 auto'
                }}
            >
                <p style={{ fontSize: '0.875rem', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#1a93fe', marginBottom: '12px' }}>
                    404 Error
                </p>
                <h1 style={{ fontSize: '2.5rem', fontWeight: 700, color: '#1a1a19', marginBottom: '16px', lineHeight: 1.2 }}>
                    Page not found
                </h1>
                <p style={{ fontSize: '1.1rem', color: '#5e5e5b', marginBottom: '32px', lineHeight: 1.6 }}>
                    The page you are looking for may have moved or no longer exists.
                </p>
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', justifyContent: 'center' }}>
                    <Link to="/" className="hero-primary-cta" style={{ textDecoration: 'none' }}>
                        Back to Home
                    </Link>
                    <Link to="/app" className="hero-secondary-cta" style={{ textDecoration: 'none' }}>
                        Open AI Marking App
                    </Link>
                </div>
            </main>
            <LandingFooter />
        </div>
    );
};

export default NotFoundPage;
