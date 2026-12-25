import { useEffect, useId, useState } from 'react';
import { albumHash, fullName } from './albums.js';
import { Button } from './Controls';
import { Dialog, RequestError, useRequest } from './Dialog';
import { goFrom } from './navigation.js';
import { admin } from './useAdmin';

const PREVIEW_DELAY_MS = 120;

// What the server makes of the name, a moment after the typing stops.
const usePreview = (name) => {
  const [preview, setPreview] = useState(null);

  useEffect(() => {
    let isOld = false;
    if (!name.trim()) {
      setPreview(null);
      return undefined;
    }
    const timer = setTimeout(() => {
      admin.previewName(name).then(
        (answer) => { if (!isOld) setPreview(answer); },
        () => { if (!isOld) setPreview(null); },
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      isOld = true;
      clearTimeout(timer);
    };
  }, [name]);

  return preview;
};

const Preview = ({ preview }) => {
  if (!preview) return 'Start with a year to show it beside the name, as in 2026 Lake weekend.';
  if (!preview.slug) return 'An album name needs at least one letter or number.';
  return (
    <>
      Shown as <strong>{preview.name}</strong>{preview.year ? <>, year <strong>{preview.year}</strong></> : ', with no year'}
    </>
  );
};

const NameDialog = ({ title, initialName = '', submitText, busyText, onSubmit, onCancel, children }) => {
  const [name, setName] = useState(initialName);
  const preview = usePreview(name);
  const { isBusy, error, run } = useRequest(onSubmit);
  const inputId = useId();
  const previewId = useId();

  const submit = (event) => {
    event.preventDefault();
    if (name.trim()) run(name);
  };

  return (
    <Dialog title={title} isBusy={isBusy} onCancel={onCancel}>
      <form onSubmit={submit}>
        <label htmlFor={inputId}>Name</label>
        <input
          id={inputId}
          data-first-focus
          type="text"
          autoComplete="off"
          value={name}
          readOnly={isBusy}
          aria-describedby={previewId}
          onChange={event => setName(event.target.value)}
        />
        <p id={previewId} className="hint" aria-live="polite"><Preview preview={preview} /></p>
        {children}
        <RequestError error={error} />
        <div className="dialog-buttons">
          <Button isBusy={isBusy} onClick={onCancel}>Cancel</Button>
          <Button type="submit" kind="is-main" isBusy={isBusy} disabled={!name.trim()}>
            {isBusy ? busyText : submitText}
          </Button>
        </div>
      </form>
    </Dialog>
  );
};

export const NewAlbumDialog = ({ onClose }) => (
  <NameDialog
    title="New album"
    submitText="Create album"
    busyText="Creating…"
    onCancel={onClose}
    onSubmit={async (name) => {
      const { slug } = await admin.createAlbum(name);
      onClose();
      goFrom(null, albumHash(slug));
    }}
  >
    <p className="hint">It appears on the site once photos are uploaded to it.</p>
  </NameDialog>
);

export const RenameDialog = ({ album, onClose }) => (
  <NameDialog
    title={`Rename ${fullName(album)}`}
    initialName={fullName(album)}
    submitText="Rename album"
    busyText="Renaming…"
    onCancel={onClose}
    onSubmit={async (name) => {
      const { slug } = await admin.renameAlbum(album.id, name);
      onClose();
      goFrom(album.id, albumHash(slug), { isReplacing: true });
    }}
  >
    <p className="caution">Links to the old name will stop working.</p>
  </NameDialog>
);
