import { memo } from 'react';
import { imageUrl } from './albums.js';
import { Button } from './Controls';
import { admin } from './useAdmin';

const Icon = ({ isFilled = false, children }) => (
  <svg
    viewBox="0 0 24 24"
    fill={isFilled ? 'currentColor' : 'none'}
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const HeartIcon = ({ isFilled }) => (
  <Icon isFilled={isFilled}>
    <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z" />
  </Icon>
);

const CoverIcon = () => (
  <Icon>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </Icon>
);

const TrashIcon = () => (
  <Icon>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6M14 11v6" />
    <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
  </Icon>
);

const fullSizeNote = ({ waiting, hasOriginal }) => {
  if (waiting) return 'Full size waiting';
  return hasOriginal ? null : 'Full size missing';
};

// Drawn again only when something about this photo changes, as an album may have
// hundreds and the status is read every second.
const PhotoTile = memo(({ photo, albumId, version, isSavingFavorite, isSavingCover, isLocked, canDelete, onDelete }) => {
  const { filename, favorite, isCover } = photo;
  const note = fullSizeNote(photo);
  return (
    <li className="tile">
      <a
        className="tile-image"
        href={imageUrl(photo.web, version)}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open the web size of ${filename}`}
        title="Open the web size"
      >
        <img src={imageUrl(photo.thumbnail, version)} alt="" loading="lazy" decoding="async" />
        {isCover && <span className="tile-badge is-cover">Cover</span>}
        {note && <span className="tile-badge is-unfinished">{note}</span>}
      </a>
      <p className="tile-name" title={filename}>{filename}</p>
      <div className="tile-actions">
        <Button
          kind="is-icon"
          className={favorite ? 'is-favorite' : ''}
          aria-pressed={favorite}
          aria-label={`Favorite: ${filename}`}
          title={favorite ? 'Remove from favorites' : 'Add to favorites'}
          isBusy={isSavingFavorite}
          disabled={isLocked}
          onClick={() => admin.setFavorite(photo, !favorite)}
        >
          <HeartIcon isFilled={favorite} />
        </Button>
        <Button
          kind="is-icon"
          className={isCover ? 'is-cover' : ''}
          aria-pressed={isCover}
          aria-label={`Album cover: ${filename}`}
          title={isCover ? 'This is the cover' : 'Make this the cover'}
          isBusy={isSavingCover || isCover}
          disabled={isLocked}
          onClick={() => admin.setCover(photo, albumId)}
        >
          <CoverIcon />
        </Button>
        <Button
          kind="is-icon"
          className="is-delete"
          data-delete={photo.key}
          aria-label={`Delete ${filename}`}
          title={canDelete ? 'Delete' : 'Photos can be deleted when nothing is uploading to this album'}
          disabled={isLocked || !canDelete}
          onClick={() => onDelete(photo)}
        >
          <TrashIcon />
        </Button>
      </div>
    </li>
  );
});

export default PhotoTile;
