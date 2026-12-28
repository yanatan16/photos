import { useSearchParams } from 'react-router-dom';
import PhotoViewer from './PhotoViewer';
import { addressByIndex } from '../utils/photoAddress';
import './PhotoGrid.css';

const PhotoGrid = ({
  photos, photoAddress = addressByIndex, onDownload, preparingDownload, onImageError,
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedIndex = photoAddress.read(photos, searchParams.get('photo'));

  const openPhoto = (index) => setSearchParams(prev => {
    const next = new URLSearchParams(prev);
    next.set('photo', photoAddress.write(photos, index));
    return next;
  });

  const closePhoto = () => setSearchParams(prev => {
    const next = new URLSearchParams(prev);
    next.delete('photo');
    return next;
  });

  return (
    <>
      <div className="photo-grid">
        {photos.map((photo, index) => (
          <button
            key={photo.url}
            className="photo-card"
            onClick={() => openPhoto(index)}
          >
            <img
              src={photo.thumbnail}
              alt={photo.filename}
              loading="lazy"
              onError={() => onImageError?.(photo.thumbnail)}
            />
          </button>
        ))}
      </div>
      {selectedIndex !== null && selectedIndex < photos.length && (
        <PhotoViewer
          photos={photos}
          currentIndex={selectedIndex}
          onClose={closePhoto}
          onNavigate={openPhoto}
          onDownload={onDownload}
          preparingDownload={preparingDownload}
          onImageError={onImageError}
        />
      )}
    </>
  );
};

export default PhotoGrid;
