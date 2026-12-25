import { useEffect, useMemo, useRef, useState } from 'react';
import { count, formatBytes } from '../../scripts/format.js';
import AlbumList from './AlbumList';
import AlbumPage from './AlbumPage';
import { HOME_HASH, albumHash, albumSlugFromHash, applyEdits, fullName, nameOfSlug } from './albums.js';
import { Button } from './Controls';
import { ConfirmDialog } from './Dialog';
import Jobs from './Jobs';
import { goFrom } from './navigation.js';
import Notices from './Notices';
import { albumBlock } from './status.js';
import { admin, useAdmin } from './useAdmin';

const useHash = () => {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
};

const Header = ({ status, busy }) => {
  const { originals, jobs, publish } = status ?? { originals: { count: 0, bytes: 0 }, jobs: [], publish: {} };
  const isSending = busy.has('originals') || jobs.some(({ kind, state }) => kind === 'originals' && state === 'running');
  const isRenaming = Boolean(status?.unfinishedRename);
  const isPublishing = busy.has('publish') || publish.state === 'running';
  return (
    <header className="site-bar">
      <a className="brand" href={HOME_HASH}>Photos admin</a>
      <div className="site-bar-actions">
        {status && (
          <span className="site-bar-text">
            {originals.count === 0
              ? 'No originals waiting'
              : `${count(originals.count, 'original')} waiting (${formatBytes(originals.bytes)})`}
          </span>
        )}
        <Button isBusy={isSending} disabled={!isSending && (originals.count === 0 || isRenaming)} onClick={admin.startOriginals}>
          {isSending ? 'Uploading originals…' : 'Upload originals'}
        </Button>
        <Button isBusy={isPublishing} disabled={!status} onClick={admin.publish}>
          {isPublishing ? 'Publishing…' : 'Publish albums'}
        </Button>
      </div>
      {isRenaming && originals.count > 0 && (
        <p className="site-bar-note">Originals can be uploaded once the rename is finished.</p>
      )}
      {publish.state === 'running' && publish.message && <p className="site-bar-note">{publish.message}</p>}
    </header>
  );
};

const ReplaceDialog = ({ question: { album, names, answer } }) => (
  <ConfirmDialog
    title={`Replace ${count(names.length, 'photo')}?`}
    names={names}
    confirmText={names.length === 1 ? 'Replace it' : `Replace all ${names.length}`}
    onConfirm={() => answer(true)}
    onCancel={() => answer(false)}
  >
    <p>
      {names.length === 1 ? 'A photo with this name is' : 'Photos with these names are'} already
      in {nameOfSlug(album)}. Cancel keeps {names.length === 1 ? 'it' : 'them'} and adds only the new photos.
    </p>
  </ConfirmDialog>
);

const Page = ({ state, albums, slug }) => {
  if (!albums) {
    const cannotLoad = state.problem || state.signIn || state.isStopped;
    return <p className="empty">{cannotLoad ? 'The albums could not be loaded.' : 'Loading albums…'}</p>;
  }
  if (slug === null) return <AlbumList albums={albums} stagedBytes={state.status?.stagedBytes ?? 0} versions={state.versions} />;

  const album = albums.find(({ id }) => id === slug);
  if (!album) {
    return (
      <div className="empty">
        <h1 tabIndex={-1}>No such album</h1>
        <p>There is no album at this address. It may have been renamed or deleted.</p>
        <p><a className="link" href={HOME_HASH}>See all albums</a></p>
      </div>
    );
  }
  return (
    <AlbumPage
      key={album.id}
      album={album}
      block={albumBlock(album.id, state)}
      busy={state.busy}
      versions={state.versions}
      isCopying={state.drop !== null}
      interrupted={state.status?.interrupted ?? []}
    />
  );
};

const App = () => {
  const state = useAdmin();
  const slug = albumSlugFromHash(useHash());
  const albums = useMemo(() => applyEdits(state.albums, state.edits), [state.albums, state.edits]);
  const open = albums?.find(({ id }) => id === slug);

  const title = open ? fullName(open) : null;
  useEffect(() => { document.title = title ? `${title} · Photos admin` : 'Photos admin'; }, [title]);

  // As a new page would, except when the admin is first opened.
  const shown = useRef(slug);
  useEffect(() => {
    if (shown.current === slug) return;
    shown.current = slug;
    window.scrollTo(0, 0);
    document.querySelector('h1')?.focus({ preventScroll: true });
  }, [slug]);

  const finishRename = async () => {
    const from = state.status.unfinishedRename.from;
    const answer = await admin.finishRename();
    if (answer) goFrom(from, albumHash(answer.slug), { isReplacing: true });
  };

  return (
    <div className="shell">
      <Header status={state.status} busy={state.busy} />
      <Notices state={state} onFinishRename={finishRename} />
      {state.status && <Jobs state={state} />}
      <main><Page state={state} albums={albums} slug={slug} /></main>
      {state.question && <ReplaceDialog question={state.question} />}
    </div>
  );
};

export default App;
