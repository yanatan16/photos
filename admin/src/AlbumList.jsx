import { memo, useState } from 'react';
import { count, formatBytes } from '../../scripts/format.js';
import { albumHash, albumStatus, imageUrl } from './albums.js';
import { Button } from './Controls';
import { NewAlbumDialog } from './NameDialog';

const AlbumCard = memo(({ album, coverVersion }) => {
  const status = albumStatus(album);
  return (
    <li>
      <a className="album-card" href={albumHash(album.id)}>
        <div className="album-cover">
          {album.cover ? <img src={imageUrl(album.cover, coverVersion)} alt="" loading="lazy" /> : <span>No photos yet</span>}
        </div>
        <div className="album-info">
          <h2>{album.year && <span className="album-year">{album.year}</span>} {album.name}</h2>
          <p>
            {count(album.count, 'photo')}
            <span className={`album-status ${status === 'ready' ? '' : 'is-unfinished'}`}>{status}</span>
          </p>
        </div>
      </a>
    </li>
  );
});

const coverKey = ({ photos }) => photos.find(({ isCover }) => isCover)?.key;

const AlbumList = ({ albums, stagedBytes, versions }) => {
  const [isNaming, setIsNaming] = useState(false);
  return (
    <>
      <div className="page-head">
        <h1 tabIndex={-1}>Albums</h1>
        <Button kind="is-main" onClick={() => setIsNaming(true)}>New album</Button>
      </div>
      {albums.length === 0
        ? <p className="empty">There are no albums yet. Choose New album to make the first one.</p>
        : (
          <ul className="album-grid">
            {albums.map(album => <AlbumCard key={album.id} album={album} coverVersion={versions[coverKey(album)]} />)}
          </ul>
        )}
      {stagedBytes > 0 && (
        <p className="hint disk-use">
          Photos copied into the admin take up {formatBytes(stagedBytes)} on this disk. Each copy is removed once its original is uploaded.
        </p>
      )}
      {isNaming && <NewAlbumDialog onClose={() => setIsNaming(false)} />}
    </>
  );
};

export default AlbumList;
