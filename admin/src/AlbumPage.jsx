import { useCallback, useState } from 'react';
import { count } from '../../scripts/format.js';
import { HOME_HASH, albumStatus, fullName, unsentCopyWarning } from './albums.js';
import { Button } from './Controls';
import { ConfirmDialog } from './Dialog';
import DropArea from './DropArea';
import { RenameDialog } from './NameDialog';
import { goFrom } from './navigation.js';
import PhotoTile from './PhotoTile';
import { admin } from './useAdmin';

const KEPT_BY_S3 = 'S3 keeps deleted files for 30 days, but restoring them is a manual job.';

const BLOCKED = {
  renaming: 'Nothing here can be changed until the rename is finished.',
  copying: 'The album can be renamed or deleted once the photos are uploaded.',
  uploading: 'The album can be renamed or deleted, and its photos deleted, once the upload is done.',
};

const dropBlockedText = (block, isCopying) => {
  if (block === 'renaming') return 'Photos can be added once the rename is finished.';
  return isCopying ? 'You can add more photos once the last ones are copied in.' : null;
};

const DeletePhotoDialog = ({ photo, album, interrupted, onClose }) => {
  const warning = unsentCopyWarning(album.photos, interrupted, album.id, photo.key);
  const nextFocus = () => {
    const buttons = [...document.querySelectorAll('[data-delete]')];
    const index = album.photos.findIndex(({ key }) => key === photo.key);
    return buttons[Math.min(index, buttons.length - 1)];
  };
  return (
    <ConfirmDialog
      title={`Delete ${photo.filename}?`}
      confirmText="Delete photo"
      kind="is-danger"
      nextFocus={nextFocus}
      onCancel={onClose}
      // The tile goes at once, and comes back if this fails.
      onConfirm={() => {
        onClose();
        admin.deletePhoto(photo);
      }}
    >
      <p>It is removed from {fullName(album)} and from the site. {KEPT_BY_S3}</p>
      {warning && <p className="caution">{warning}</p>}
    </ConfirmDialog>
  );
};

const DeleteAlbumDialog = ({ album, interrupted, onClose }) => {
  const warning = unsentCopyWarning(album.photos, interrupted, album.id);
  return (
    <ConfirmDialog
      title={`Delete ${fullName(album)}?`}
      names={album.photos.map(({ filename }) => filename)}
      confirmText="Delete album"
      busyText="Deleting…"
      kind="is-danger"
      onCancel={onClose}
      onConfirm={async () => {
        await admin.deleteAlbum(album.id);
        onClose();
        goFrom(album.id, HOME_HASH, { isReplacing: true });
      }}
    >
      <p>
        {album.count > 0
          ? `The album and ${album.count === 1 ? 'its photo are' : `all ${album.count} photos in it are`} removed from the site. ${KEPT_BY_S3}`
          : 'No photos have been uploaded to this album.'}
      </p>
      {warning && <p className="caution">{warning}</p>}
    </ConfirmDialog>
  );
};

// `block` is why the album cannot be renamed or deleted now, or null, and
// `interrupted` the uploads that did not finish, in any album.
const AlbumPage = ({ album, block, busy, versions, isCopying, interrupted }) => {
  // 'rename', 'delete', or the photo to delete.
  const [asking, setAsking] = useState(null);
  const close = useCallback(() => setAsking(null), []);
  const isLocked = block === 'renaming';

  return (
    <>
      <a className="link" href={HOME_HASH}><span aria-hidden="true">← </span>All albums</a>
      <div className="page-head">
        <div>
          <h1 tabIndex={-1}>{album.year && <span className="album-year">{album.year}</span>} {album.name}</h1>
          <p className="hint">{count(album.count, 'photo')}, {albumStatus(album)}</p>
        </div>
        <div className="page-head-actions">
          <Button disabled={block !== null} onClick={() => setAsking('rename')}>Rename</Button>
          <Button kind="is-danger" disabled={block !== null} onClick={() => setAsking('delete')}>Delete album</Button>
        </div>
      </div>
      {block && <p className="hint">{BLOCKED[block]}</p>}
      {album.missingOriginals > 0 && (
        <p className="caution">
          {album.missingOriginals === 1
            ? '1 photo has no full-size file, and is marked below. To add it, drop the full-size file here under the same name and choose to replace the photo.'
            : `${album.missingOriginals} photos have no full-size file, and are marked below. To add them, drop the full-size files here under the same names and choose to replace the photos.`}
        </p>
      )}
      <DropArea album={album.id} blockedText={dropBlockedText(block, isCopying)} />
      <ul className="photo-grid">
        {album.photos.map(photo => (
          <PhotoTile
            key={photo.key}
            photo={photo}
            albumId={album.id}
            version={versions[photo.key]}
            isSavingFavorite={busy.has(`favorite:${photo.key}`)}
            isSavingCover={busy.has(`cover:${album.id}`)}
            isLocked={isLocked}
            canDelete={block !== 'uploading'}
            onDelete={setAsking}
          />
        ))}
      </ul>
      {asking === 'rename' && <RenameDialog album={album} onClose={close} />}
      {asking === 'delete' && <DeleteAlbumDialog album={album} interrupted={interrupted} onClose={close} />}
      {asking?.key && <DeletePhotoDialog photo={asking} album={album} interrupted={interrupted} onClose={close} />}
    </>
  );
};

export default AlbumPage;
