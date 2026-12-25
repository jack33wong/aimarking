import React, { useRef, useEffect } from 'react';
import './HeroAnimation.css';

interface HeroAnimationProps {
    subject?: 'all' | 'maths' | 'english';
}

const SCANNER_DESCRIPTION: Record<'all' | 'maths' | 'english', string> = {
    all: "Don't waste time taking 20 separate photos. Use our fast batch-scanner to upload your whole mock paper at once. Our AI accurately reads handwritten equations, multi-page essays, crossed-out working, and any subject paper with its mark scheme.",
    maths: "Don't waste time taking 20 separate photos. Use our fast batch-scanner to upload your whole mock paper at once. Our AI perfectly reads messy pencil marks, crossed-out working, and complex fractions to find your method marks.",
    english: "Don't waste time taking 20 separate photos. Use our fast batch-scanner to upload your whole multi-page essay at once. Our AI accurately reads handwritten paragraphs, crossed-out edits, and margin notes to grade against official LoR marking schemes."
};

export const HeroAnimation: React.FC<HeroAnimationProps> = ({ subject = 'all' }) => {
    const videoRef = useRef<HTMLVideoElement>(null);

    useEffect(() => {
        // Ensure video starts playing if it hasn't already
        if (videoRef.current) {
            videoRef.current.play().catch(err => {
                console.log("Autoplay prevented or failed:", err);
            });
        }
    }, []);

    return (
        <div className="hero-animation-container static-scanner-showcase">
            <div className="hero-main-row" id="scanner">
                <div className="hero-text-side">
                    <h2 className="hero-headline static-headline">
                        Built-In Scanner for Messy Handwriting
                    </h2>
                    <p className="hero-static-description active">
                        {SCANNER_DESCRIPTION[subject]}
                    </p>
                </div>

                <div className="hero-image-side">
                    {/* Circle background - Tan/Cream accent */}
                    <div className="hero-circle-bg scanner-bg" />

                    <div className="hero-floating-frame smartphone-mockup">
                        <video
                            ref={videoRef}
                            className="scanner-video"
                            autoPlay
                            muted
                            loop
                            playsInline
                            preload="auto"
                            poster="/images/mobilescan3_poster.png"
                        >
                            <source src="https://firebasestorage.googleapis.com/v0/b/intellimark-6649e.firebasestorage.app/o/video%2Fmobilescan3.mp4?alt=media&token=a5d13680-177d-4445-bc0b-54c7c7d9876e" type="video/mp4" />
                            Your browser does not support the video tag.
                        </video>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default HeroAnimation;
