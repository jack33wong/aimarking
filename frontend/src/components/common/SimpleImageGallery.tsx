import React, { useState, useEffect, useMemo } from 'react';
import { Maximize2, Download, Check, X as XIcon, AlertCircle } from 'lucide-react';
import { engagementTracker } from '../../utils/engagementTracker';
import './SimpleImageGallery.css';

export interface PageScoreBadge {
  pageIndex: number;
  awarded: number;
  max: number;
  lost: number;
  questions: string[];
}

export interface MarkChipItem {
  mark: string;
  status: 'tick' | 'cross' | 'partial';
  label: string;
  q: string;
  pageIndex?: number;
}

interface SimpleImageGalleryProps {
  images: (string | { url: string; originalFileName?: string; fileSize?: number })[];
  onImageClick?: (index: number) => void;
  className?: string;
  showViewToggle?: boolean; // Deprecated but kept for signature compatibility
  onImageLoad?: () => void;
  variant?: 'default' | 'banana-hero' | 'banana-row' | 'banana-filmstrip';
  pageScores?: PageScoreBadge[];
  markChips?: MarkChipItem[];
  totalScoreBadge?: { awarded: number; max: number; percentage: number };
  onDownloadImage?: (index: number) => void;
}

type FilmstripFilter = 'all' | 'missed' | 'full';

const getImageSrc = (image: string | { url: string; originalFileName?: string; fileSize?: number } | null | undefined) => {
  if (!image) return '';
  const imageSrc = typeof image === 'string' ? image : image?.url;
  if (!imageSrc) return '';
  if (imageSrc.startsWith('data:') || imageSrc.startsWith('http')) {
    return imageSrc;
  }
  if (!imageSrc.includes('://')) {
    return `data:image/png;base64,${imageSrc}`;
  }
  return imageSrc;
};

const SimpleImageGallery: React.FC<SimpleImageGalleryProps> = ({
  images,
  onImageClick,
  className = '',
  onImageLoad,
  variant = 'default',
  pageScores = [],
  markChips = [],
  totalScoreBadge,
  onDownloadImage
}) => {
  const [imageErrors, setImageErrors] = useState<Set<number>>(new Set());
  const [filmstripFilter, setFilmstripFilter] = useState<FilmstripFilter>('all');

  useEffect(() => {
    setImageErrors(new Set());
    setFilmstripFilter('all');
  }, [images]);

  const scoreByPage = useMemo(() => {
    const map = new Map<number, PageScoreBadge>();
    for (const ps of pageScores || []) {
      map.set(ps.pageIndex, ps);
    }
    return map;
  }, [pageScores]);

  const filterCounts = useMemo(() => {
    let missed = 0;
    let full = 0;
    for (let i = 0; i < (images?.length || 0); i++) {
      const ps = scoreByPage.get(i);
      if (!ps || ps.max <= 0) continue;
      if (ps.lost > 0) missed++;
      else full++;
    }
    return { all: images?.length || 0, missed, full };
  }, [images, scoreByPage]);

  if (!images || images.length === 0) {
    return null;
  }

  const handleImageError = (index: number, imageSrc: string) => {
    console.error(`Failed to load image ${index + 1}:`, imageSrc);
    setImageErrors(prev => new Set(prev).add(index));
  };

  const renderPagePill = (ps: PageScoreBadge | undefined) => {
    if (!ps || ps.max <= 0) return null;
    const qTag = ps.questions.length === 1 ? ` · Q${ps.questions[0]}` : '';
    if (ps.lost > 0) {
      return (
        <span className={`banana-page-pill missed ${ps.awarded === 0 ? 'zero' : ''}`}>
          -{ps.lost}{qTag}
        </span>
      );
    }
    return (
      <span className="banana-page-pill full">
        <Check size={11} />
        Full{qTag}
      </span>
    );
  };

  const renderMarkChipsStrip = () => {
    if (!markChips || markChips.length === 0) return null;
    return (
      <div className="banana-mark-chips-strip">
        {markChips.map((chip, idx) => (
          <button
            key={`${chip.q}-${idx}`}
            type="button"
            className={`banana-mark-chip status-${chip.status}`}
            onClick={() => {
              const targetPage = typeof chip.pageIndex === 'number' && chip.pageIndex >= 0 ? chip.pageIndex : 0;
              engagementTracker.recordPageView(targetPage);
              onImageClick?.(targetPage);
            }}
          >
            <span className="banana-chip-icon">
              {chip.status === 'tick' ? <Check size={12} /> : chip.status === 'partial' ? <AlertCircle size={12} /> : <XIcon size={12} />}
            </span>
            <span className="banana-chip-mark">{chip.mark}</span>
            {chip.label && <span className="banana-chip-label">{chip.label}</span>}
          </button>
        ))}
      </div>
    );
  };

  // --- NANO BANANA HERO (1 image) ---
  if (variant === 'banana-hero' && images.length === 1) {
    const imageSrc = getImageSrc(images[0]);
    const hasError = imageErrors.has(0);
    const heroPct = totalScoreBadge?.percentage ?? 0;
    const heroTone = heroPct >= 99 ? 'full' : heroPct >= 60 ? 'partial' : 'low';

    return (
      <div className={`banana-gallery-wrapper banana-hero-wrapper ${className}`}>
        <div
          className="banana-hero-card"
          onClick={() => {
            engagementTracker.recordPageView(0);
            onImageClick?.(0);
          }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              engagementTracker.recordPageView(0);
              onImageClick?.(0);
            }
          }}
        >
          {totalScoreBadge && totalScoreBadge.max > 0 && (
            <div className={`banana-hero-score-badge tone-${heroTone}`}>
              {totalScoreBadge.awarded}/{totalScoreBadge.max} · {heroPct}%
            </div>
          )}

          <div className="banana-floating-pill-bar" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="banana-pill-action primary"
              onClick={() => {
                engagementTracker.recordPageView(0);
                onImageClick?.(0);
              }}
              aria-label="Inspect marked image"
            >
              <Maximize2 size={13} />
              <span>Inspect</span>
            </button>
            {onDownloadImage && (
              <button
                type="button"
                className="banana-pill-action"
                onClick={() => onDownloadImage(0)}
                aria-label="Download marked image"
              >
                <Download size={13} />
              </button>
            )}
          </div>

          {!hasError ? (
            <img
              src={imageSrc}
              alt="Marked homework"
              className="banana-hero-image"
              onError={() => handleImageError(0, imageSrc)}
              onLoad={() => onImageLoad?.()}
            />
          ) : (
            <div className="thumbnail-error">
              <span>Failed to load</span>
            </div>
          )}
        </div>
        {renderMarkChipsStrip()}
      </div>
    );
  }

  // --- NANO BANANA ROW (2–3 images) ---
  if (variant === 'banana-row') {
    const colCount = Math.min(3, Math.max(2, images.length));
    return (
      <div className={`banana-gallery-wrapper ${className}`}>
        <div className={`banana-row-grid cols-${colCount}`}>
          {images.map((image, index) => {
            const imageSrc = getImageSrc(image);
            const hasError = imageErrors.has(index);
            const ps = scoreByPage.get(index);
            return (
              <div
                key={`${imageSrc}-${index}`}
                className="banana-portrait-card banana-row-card"
                onClick={() => {
                  engagementTracker.recordPageView(index);
                  onImageClick?.(index);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    engagementTracker.recordPageView(index);
                    onImageClick?.(index);
                  }
                }}
              >
                {renderPagePill(ps)}
                <div className="banana-card-hover-icon">
                  <Maximize2 size={13} />
                </div>
                {!hasError ? (
                  <img
                    src={imageSrc}
                    alt={`Page ${index + 1}`}
                    className="banana-portrait-image"
                    onError={() => handleImageError(index, imageSrc)}
                    onLoad={() => onImageLoad?.()}
                  />
                ) : (
                  <div className="thumbnail-error">
                    <span>Failed to load</span>
                  </div>
                )}
                <div className="banana-portrait-footer">
                  <span className="thumbnail-label">Page {index + 1}</span>
                </div>
              </div>
            );
          })}
        </div>
        {renderMarkChipsStrip()}
      </div>
    );
  }

  // --- NANO BANANA FILMSTRIP (4+ images / Full Past Papers) ---
  if (variant === 'banana-filmstrip') {
    const showFilters = filterCounts.missed > 0 && filterCounts.full > 0;
    const indexedImages = images.map((image, index) => ({ image, index, ps: scoreByPage.get(index) }));
    const visibleItems = indexedImages.filter(({ ps }) => {
      if (filmstripFilter === 'missed') return Boolean(ps && ps.lost > 0);
      if (filmstripFilter === 'full') return Boolean(ps && ps.max > 0 && ps.lost === 0);
      return true;
    });

    return (
      <div className={`banana-gallery-wrapper banana-filmstrip-wrapper ${className}`}>
        <div className="banana-filmstrip-header">
          <div className="banana-filmstrip-title">Marked Pages</div>
          {showFilters && (
            <div className="banana-filter-pills" role="tablist" aria-label="Filter marked pages">
              <button
                type="button"
                role="tab"
                aria-selected={filmstripFilter === 'all'}
                className={`banana-filter-pill ${filmstripFilter === 'all' ? 'active' : ''}`}
                onClick={() => setFilmstripFilter('all')}
              >
                All ({filterCounts.all})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filmstripFilter === 'missed'}
                className={`banana-filter-pill missed ${filmstripFilter === 'missed' ? 'active' : ''}`}
                onClick={() => setFilmstripFilter('missed')}
              >
                Missed Marks ({filterCounts.missed})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filmstripFilter === 'full'}
                className={`banana-filter-pill full ${filmstripFilter === 'full' ? 'active' : ''}`}
                onClick={() => setFilmstripFilter('full')}
              >
                Full Marks ({filterCounts.full})
              </button>
            </div>
          )}
        </div>

        <div className="banana-filmstrip-track">
          {visibleItems.map(({ image, index, ps }) => {
            const imageSrc = getImageSrc(image);
            const hasError = imageErrors.has(index);
            return (
              <div
                key={`${imageSrc}-${index}`}
                className="banana-portrait-card banana-filmstrip-card"
                onClick={() => {
                  engagementTracker.recordPageView(index);
                  onImageClick?.(index);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    engagementTracker.recordPageView(index);
                    onImageClick?.(index);
                  }
                }}
              >
                {renderPagePill(ps)}
                <div className="banana-card-hover-icon">
                  <Maximize2 size={12} />
                </div>
                {!hasError ? (
                  <img
                    src={imageSrc}
                    alt={`Page ${index + 1}`}
                    className="banana-portrait-image"
                    onError={() => handleImageError(index, imageSrc)}
                    onLoad={() => onImageLoad?.()}
                  />
                ) : (
                  <div className="thumbnail-error">
                    <span>Failed to load</span>
                  </div>
                )}
                <div className="banana-portrait-footer">
                  <span className="thumbnail-label">Page {index + 1}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // --- DEFAULT LEGACY HORIZONTAL VIEW ---
  return (
    <div className="gallery-container">
      <div className={`thumbnail-horizontal ${className}`}>
        {images.map((image, index) => {
          const imageSrc = getImageSrc(image);
          const hasError = imageErrors.has(index);

          return (
            <div
              key={`${imageSrc}-${index}`}
              className="thumbnail-item"
              onClick={() => {
                engagementTracker.recordPageView(index);
                onImageClick?.(index);
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  engagementTracker.recordPageView(index);
                  onImageClick?.(index);
                }
              }}
            >
              {!hasError ? (
                <img
                  key={`img-${imageSrc}-${index}`}
                  src={imageSrc}
                  alt={`Gallery item ${index + 1}`}
                  className="thumbnail-image"
                  onError={() => handleImageError(index, imageSrc)}
                  onLoad={() => {
                    setImageErrors(prev => {
                      const newSet = new Set(prev);
                      newSet.delete(index);
                      return newSet;
                    });
                    if (onImageLoad) onImageLoad();
                  }}
                />
              ) : (
                <div className="thumbnail-error">
                  <span>Failed to load</span>
                </div>
              )}
              <div className="thumbnail-overlay">
                <span className="thumbnail-label">Page {index + 1}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default SimpleImageGallery;
