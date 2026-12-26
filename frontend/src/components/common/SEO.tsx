import React from 'react';
import { Helmet } from 'react-helmet-async';

interface SEOProps {
    title?: string;
    description?: string;
    canonical?: string;
    ogType?: string;
    keywords?: string;
    schemaData?: object;
    noIndex?: boolean;
    image?: string;
    themeColor?: string;
}

const SEO: React.FC<SEOProps> = ({
    title,
    description,
    canonical,
    ogType = 'website',
    keywords,
    schemaData,
    noIndex = false,
    image,
    themeColor
}) => {
    const siteTitle = "AI Marking | Instant Handwritten Exam Paper Grading & Feedback";
    const fullTitle = title ? `${title} | AI Marking` : siteTitle;
    const defaultDescription = "Instantly mark handwritten GCSE, IGCSE, A-Level, IAL, O Level, National 5, IB & AP® past papers with AI. Get accurate grades, method marks, and examiner feedback.";
    const metaDescription = description || defaultDescription;

    const isNonCanonicalHost =
        typeof window !== 'undefined' &&
        !['aimarking.ai', 'www.aimarking.ai', 'localhost', '127.0.0.1'].includes(
            window.location.hostname.toLowerCase()
        );
    const shouldNoIndex = noIndex || isNonCanonicalHost;

    // ENFORCE NON-WWW CANONICAL & UNIQUE PER PAGE
    // Never leak window.location.origin (e.g. auth.aimarking.ai) into canonical or og:url.
    let url = canonical;
    if (!url && typeof window !== 'undefined') {
        url = `https://aimarking.ai${window.location.pathname}`;
    }
    url = url || "https://aimarking.ai/";
    url = url.replace(/^https?:\/\/(?:(?:www|auth)\.)?aimarking\.ai/i, 'https://aimarking.ai');
    if (/^https:\/\/aimarking\.ai\/.+/.test(url)) {
        url = url.replace(/\/+$/, '');
    } else if (url === 'https://aimarking.ai') {
        url = 'https://aimarking.ai/';
    }

    // ENFORCE NON-WWW IMAGE & VALID DEFAULT ASSET
    let ogImage = image || "https://aimarking.ai/images/about/hero_v7.png";
    ogImage = ogImage.replace(/^https?:\/\/(?:(?:www|auth)\.)?aimarking\.ai/i, 'https://aimarking.ai');

    return (
        <Helmet>
            {/* Basic metadata */}
            <title>{fullTitle}</title>
            <meta name="description" content={metaDescription} />
            {keywords && <meta name="keywords" content={keywords} />}
            <link rel="canonical" href={url} />
            {shouldNoIndex && <meta name="robots" content="noindex, nofollow" />}
            {themeColor && <meta name="theme-color" content={themeColor} />}

            {/* Open Graph */}
            <meta property="og:title" content={fullTitle} />
            <meta property="og:description" content={metaDescription} />
            <meta property="og:type" content={ogType} />
            <meta property="og:url" content={url} />
            <meta property="og:image" content={ogImage} />

            {/* Twitter */}
            <meta name="twitter:title" content={fullTitle} />
            <meta name="twitter:description" content={metaDescription} />
            <meta name="twitter:image" content={ogImage} />

            {/* Structured Data */}
            {schemaData && (
                <script type="application/ld+json">
                    {JSON.stringify(schemaData, null, 2)}
                </script>
            )}
        </Helmet>
    );
};

export default SEO;
