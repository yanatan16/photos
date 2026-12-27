import { useEffect, useState } from 'react';
import './PhotoViewer.css';
import LicenseNotice from './LicenseNotice';
import { wasShownToday, markShownToday } from '../utils/licenseNotice';
import { startDownload } from '../utils/startDownload';

const EXIF_FIELDS = [
  { key: 'camera', primary: true },
  { key: 'lens' },
  { key: 'focalLength' },
  { key: 'aperture' },
  { key: 'shutter' },
  { key: 'iso' },
];

const ChevronIcon = ({ direction }) => (
  <svg
    className="viewer-nav-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {direction === 'left' ? (
      <polyline points="15 6 9 12 15 18" />
    ) : (
      <polyline points="9 6 15 12 9 18" />
    )}
  </svg>
);

const CloseIcon = () => (
  <svg
    className="viewer-close-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="6" y1="6" x2="18" y2="18" />
    <line x1="18" y1="6" x2="6" y2="18" />
  </svg>
);

const ExifStrip = ({ photo }) => {
  const fields = EXIF_FIELDS.filter(f => photo[f.key]);
  if (fields.length === 0) return null;
  return (
    <div className="viewer-exif">
      {fields.map(({ key, primary }) => (
        <span key={key} className={`exif-item${primary ? '' : ' exif-secondary'}`}>
          {photo[key]}
        </span>
      ))}
    </div>
  );
};

// Client albums pass `onDownload`, which takes the place of the license notice.
const PhotoViewer = ({
  photos, currentIndex, onClose, onNavigate, onDownload, preparingDownload = false, onImageError,
}) => {
  const [noticeOpen, setNoticeOpen] = useState(false);

  const currentPhoto = photos[currentIndex];
  const isFirst = currentIndex === 0;
  const isLast = currentIndex === photos.length - 1;

  const goToPrevious = () => {
    if (!isFirst) {
      onNavigate(currentIndex - 1);
    }
  };

  const goToNext = () => {
    if (!isLast) {
      onNavigate(currentIndex + 1);
    }
  };

  const handleKeyDown = (e) => {
    if (noticeOpen) {
      if (e.key === 'Escape') setNoticeOpen(false);
      return;
    }
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'ArrowLeft') {
      goToPrevious();
    } else if (e.key === 'ArrowRight') {
      goToNext();
    }
  };

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  if (!currentPhoto) return null;

  const imageUrl = currentPhoto.web || currentPhoto.url;

  const handleDownloadClick = (e) => {
    if (onDownload) {
      e.preventDefault();
      onDownload(currentPhoto);
      return;
    }
    if (wasShownToday(window.localStorage)) return;
    e.preventDefault();
    setNoticeOpen(true);
  };

  const continueDownload = () => {
    markShownToday(window.localStorage);
    setNoticeOpen(false);
    startDownload(currentPhoto);
  };

  const handleBackdropClick = (e) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  return (
    <div className="photo-viewer-overlay" onClick={handleBackdropClick}>
      <button className="viewer-close" onClick={onClose} aria-label="Close">
        <CloseIcon />
      </button>

      <div className="viewer-content">
        <button
          className="viewer-nav viewer-nav-left"
          onClick={goToPrevious}
          disabled={isFirst}
          aria-label="Previous photo"
        >
          <ChevronIcon direction="left" />
        </button>

        <div className="viewer-image-container">
          <img
            src={imageUrl}
            alt={currentPhoto.filename}
            onError={() => onImageError?.(imageUrl)}
            className="viewer-image"
          />
          <div className="viewer-info">
            <span className="viewer-filename">{currentPhoto.filename}</span>
            <span className="viewer-counter">
              {currentIndex + 1} / {photos.length}
            </span>
            {/* Null only in client albums. Public photos have no fullSize at all. */}
            {currentPhoto.fullSize === null ? (
              <span className="viewer-pending">Full size coming soon</span>
            ) : (
              <a
                href={currentPhoto.url}
                download={currentPhoto.filename}
                onClick={handleDownloadClick}
                className="viewer-download"
                aria-label={preparingDownload ? 'Preparing download' : 'Download original'}
              >
                {preparingDownload ? 'Preparing…' : '↓'}
              </a>
            )}
          </div>
          <ExifStrip photo={currentPhoto} />
        </div>

        <button
          className="viewer-nav viewer-nav-right"
          onClick={goToNext}
          disabled={isLast}
          aria-label="Next photo"
        >
          <ChevronIcon direction="right" />
        </button>
      </div>

      {noticeOpen && (
        <LicenseNotice onContinue={continueDownload} onCancel={() => setNoticeOpen(false)} />
      )}
    </div>
  );
};

export default PhotoViewer;
