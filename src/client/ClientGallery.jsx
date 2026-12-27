import { useState } from 'react';
import PhotoGrid from '../components/PhotoGrid';
import '../components/PhotoGallery.css';
import { addressByUrl } from '../utils/photoAddress';
import { startDownload } from '../utils/startDownload';
import {
  createRecheck, downloadablePhoto, fileAfterRecheck, formatSize, readyZip,
} from './clientAlbum';
import './client.css';

const ClientGallery = ({ album, reload }) => {
  const [recheck] = useState(() => createRecheck(reload));
  const [preparing, setPreparing] = useState(false);
  const [zipWithdrawn, setZipWithdrawn] = useState(false);
  const zip = readyZip(album);
  const count = album.photos.length;

  const downloadPhoto = async (photo) => {
    if (preparing) return;
    setPreparing(true);
    const result = await recheck.now();
    const file = fileAfterRecheck(result, photo, latest => downloadablePhoto(latest, photo.url));
    if (file) startDownload(file);
    setPreparing(false);
  };

  const downloadAll = async (e) => {
    e.preventDefault();
    if (preparing) return;
    setPreparing(true);
    const result = await recheck.now();
    const file = fileAfterRecheck(result, zip, readyZip);
    if (file) startDownload(file);
    setZipWithdrawn(!file);
    setPreparing(false);
  };

  return (
    <main className="photo-gallery-container">
      <header className="gallery-header">
        <h1 className="gallery-title">{album.name}</h1>
        <div className="client-actions">
          <p className="gallery-count">{count} {count === 1 ? 'photo' : 'photos'}</p>
          {zip && (
            <a href={zip.url} download={zip.filename} onClick={downloadAll} className="download-all">
              {preparing ? 'Preparing…' : `Download all ${formatSize(zip.size)}`}
            </a>
          )}
        </div>
        {zipWithdrawn && !zip && (
          <p className="download-message" role="alert">
            The photos have changed, so the full download is being prepared again.
            Try again in a few minutes.
          </p>
        )}
      </header>
      <PhotoGrid
        photos={album.photos}
        photoAddress={addressByUrl}
        onDownload={downloadPhoto}
        preparingDownload={preparing}
        onImageError={recheck.afterImageError}
      />
    </main>
  );
};

export default ClientGallery;
