import { useState } from 'react';
import PhotoGrid from '../components/PhotoGrid';
import '../components/PhotoGallery.css';
import { startDownload } from '../utils/startDownload';
import { createRecheck, formatSize, readyZip } from './clientAlbum';
import './client.css';

const ClientGallery = ({ album, reload }) => {
  const [recheck] = useState(() => createRecheck(reload));
  const zip = readyZip(album);
  const count = album.photos.length;

  const downloadPhoto = async (photo) => {
    const { status } = await recheck.now();
    if (status !== 'locked') startDownload(photo);
  };

  const downloadAll = async (e) => {
    e.preventDefault();
    const { status, album: latest = album } = await recheck.now();
    // The zip may have been replaced since this page opened.
    const latestZip = readyZip(latest);
    if (status !== 'locked' && latestZip) startDownload(latestZip);
  };

  return (
    <main className="photo-gallery-container">
      <header className="gallery-header">
        <h1 className="gallery-title">{album.name}</h1>
        <div className="client-actions">
          <p className="gallery-count">{count} {count === 1 ? 'photo' : 'photos'}</p>
          {zip && (
            <a href={zip.url} download={zip.filename} onClick={downloadAll} className="download-all">
              Download all {formatSize(zip.size)}
            </a>
          )}
        </div>
      </header>
      <PhotoGrid
        photos={album.photos}
        onDownload={downloadPhoto}
        onImageError={recheck.afterImageError}
      />
    </main>
  );
};

export default ClientGallery;
