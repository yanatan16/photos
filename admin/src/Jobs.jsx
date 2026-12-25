import { useState } from 'react';
import { albumSlugFromKey, filenameFromKey } from '../../scripts/favorites.js';
import { count, formatBytes } from '../../scripts/format.js';
import { discardText, nameOfSlug } from './albums.js';
import { Card, Cards } from './Cards';
import { Button, Names, Problems, ServerText } from './Controls';
import { ConfirmDialog } from './Dialog';
import { interruptedByAlbum, jobTitle, unsentPhotos, visibleJobs } from './status.js';
import { admin } from './useAdmin';

const namesOf = (entries) => entries.map(({ key }) => filenameFromKey(key));

const itemText = ({ state, note }) => (state === 'running' ? note ?? 'starting' : state);

// ── copying in ────────────────────────────────────────────────────────────────

const Reading = ({ album }) => (
  <Card>
    <h2>Reading what you added to {nameOfSlug(album)}</h2>
    <p className="hint">Keep this tab open. The photos are copied in next, then uploaded.</p>
  </Card>
);

const Copying = ({ drop: { album, done, total } }) => (
  <Card>
    <h2>Copying {count(total, 'photo')} in for {nameOfSlug(album)}</h2>
    <progress value={done} max={total || 1} aria-label="Photos copied in" />
    <p className="hint">{done} of {total} copied. Keep this tab open until they all are. Uploading starts after that.</p>
  </Card>
);

// ── uploading ─────────────────────────────────────────────────────────────────

const Running = ({ job }) => {
  const running = job.items.filter(({ state }) => state === 'running');
  return (
    <>
      <progress value={job.done} max={job.total} aria-label="Files uploaded" />
      <p className="hint">
        {job.done} of {job.total} done{job.bytesDone > 0 && `, ${formatBytes(job.bytesDone)} sent`}. Uploading continues if you close this tab, as long as the admin keeps running in the terminal.
      </p>
      <ul className="job-items">
        {running.map(item => <li key={item.key}>{filenameFromKey(item.key)} <span>{itemText(item)}</span></li>)}
      </ul>
    </>
  );
};

const AllItems = ({ job }) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <details onToggle={event => setIsOpen(event.target.open)}>
      <summary>All {count(job.total, 'file')}</summary>
      {isOpen && (
        <ul className="job-items is-long">
          {job.items.map(item => (
            <li key={item.key}>
              {job.kind === 'originals' ? item.key : filenameFromKey(item.key)} <span>{itemText(item)}</span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
};

// For photos that are copied in but not uploaded.
const UnsentActions = ({ entries, sendText, state, onDiscard }) => {
  const album = albumSlugFromKey(entries[0].key);
  const isBusy = state.busy.has(`uploads:${album}`);
  const unfinished = state.status.unfinishedRename;
  const isLocked = Boolean(unfinished) && [unfinished.from, unfinished.to].includes(album);
  return (
    <div className="card-actions">
      <Button
        kind="is-main"
        isBusy={isBusy}
        disabled={isLocked}
        onClick={() => admin.startUpload({ album, ids: entries.map(({ id }) => id) })}
      >
        {sendText}
      </Button>
      <Button isBusy={isBusy} disabled={isLocked} onClick={() => onDiscard({ album, entries })}>Discard</Button>
    </div>
  );
};

const EndedActions = ({ job, state, onDiscard }) => {
  const unsent = unsentPhotos(job, state.status);
  if (unsent.length > 0) return <UnsentActions entries={unsent} sendText="Retry" state={state} onDiscard={onDiscard} />;
  const canRetry = job.kind === 'originals' && job.state === 'failed' && state.status.originals.count > 0;
  return (
    <div className="card-actions">
      {canRetry && (
        <Button
          kind="is-main"
          isBusy={state.busy.has('originals')}
          disabled={Boolean(state.status.unfinishedRename)}
          onClick={admin.startOriginals}
        >
          Retry
        </Button>
      )}
      <Button onClick={() => admin.dismissJob(job.id)}>Dismiss</Button>
    </div>
  );
};

const Job = ({ job, state, onDiscard }) => {
  const title = <h2 aria-live="polite">{jobTitle(job, job.album && nameOfSlug(job.album))}</h2>;
  if (job.state === 'done' && !job.message) {
    return (
      <Card className="is-line">
        {title}
        <Button onClick={() => admin.dismissJob(job.id)}>Dismiss</Button>
      </Card>
    );
  }

  const failed = job.items.filter(item => item.state === 'failed')
    .map(({ key, error }) => ({ name: filenameFromKey(key), reason: error }));
  return (
    <Card className={job.state === 'failed' ? 'is-problem' : ''}>
      {title}
      {job.state === 'running' && <Running job={job} />}
      {job.message && <ServerText>{job.message}</ServerText>}
      <Problems problems={failed} message={job.message ?? ''} />
      {job.total > 1 && <AllItems job={job} />}
      {job.state !== 'running' && <EndedActions job={job} state={state} onDiscard={onDiscard} />}
    </Card>
  );
};

// ── interrupted ───────────────────────────────────────────────────────────────

const Interrupted = ({ group: { album, entries }, state, onDiscard }) => (
  <Card className="is-problem">
    <h2>{count(entries.length, 'photo')} for {nameOfSlug(album)} {entries.length === 1 ? 'was' : 'were'} not uploaded</h2>
    <p className="hint">{entries.length === 1 ? 'It was' : 'They were'} copied in, but the upload was interrupted.</p>
    <Names names={namesOf(entries)} />
    <UnsentActions entries={entries} sendText="Resume" state={state} onDiscard={onDiscard} />
  </Card>
);

const DiscardDialog = ({ discarding: { album, entries }, albums, onClose }) => (
  <ConfirmDialog
    title={`Discard ${count(entries.length, 'photo')}?`}
    names={namesOf(entries)}
    confirmText={entries.length === 1 ? 'Discard photo' : 'Discard photos'}
    kind="is-danger"
    onCancel={onClose}
    onConfirm={() => {
      onClose();
      admin.discardUploads({ album, ids: entries.map(({ id }) => id) });
    }}
  >
    <p>{discardText(entries, albums?.find(({ id }) => id === album))} Your own files stay where they are.</p>
  </ConfirmDialog>
);

const Jobs = ({ state }) => {
  const [discarding, setDiscarding] = useState(null);
  const { status, drop } = state;
  return (
    <Cards>
      {drop?.phase === 'reading' && <Reading album={drop.album} />}
      {drop?.phase === 'copying' && drop.total > 0 && <Copying drop={drop} />}
      {interruptedByAlbum(status, drop).map(group => (
        <Interrupted key={group.album} group={group} state={state} onDiscard={setDiscarding} />
      ))}
      {visibleJobs(status, state).map(job => <Job key={job.id} job={job} state={state} onDiscard={setDiscarding} />)}
      {discarding && <DiscardDialog discarding={discarding} albums={state.albums} onClose={() => setDiscarding(null)} />}
    </Cards>
  );
};

export default Jobs;
