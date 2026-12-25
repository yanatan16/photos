import { albumSlugFromKey } from '../../scripts/favorites.js';
import { count } from './albums.js';

// What the page makes of the server's status.

const BUSY_POLL_MS = 1000;
const IDLE_POLL_MS = 10_000;

const isRunning = ({ state }) => state === 'running';

export const pollDelay = (status) =>
  (status && [...status.jobs, status.publish].some(isRunning) ? BUSY_POLL_MS : IDLE_POLL_MS);

// Whether a job or publish has ended since `previous`, so that the albums may have
// changed. A quick one may never have been seen running.
export const hasFinishedWork = (previous, next) => {
  const finished = (status) => new Set(status.jobs.filter(job => !isRunning(job)).map(({ id }) => id));
  const before = finished(previous);
  const present = new Set(next.jobs.map(({ id }) => id));
  return [...finished(next)].some(id => !before.has(id))
    // Gone, because the admin was restarted.
    || previous.jobs.some(job => isRunning(job) && !present.has(job.id))
    || (previous.publish.state !== next.publish.state && !isRunning(next.publish));
};

// ── photos that were copied in and not uploaded ───────────────────────────────

// Those of a job that has ended. They may be in the album under a new name since.
export const unsentPhotos = (job, status) => {
  if (isRunning(job)) return [];
  const ids = new Set(job.items.map(({ id }) => id));
  return status.interrupted.filter(({ id }) => ids.has(id));
};

// Leaves out what is offered beside a job that failed, and what this page is
// copying in now (`drop`), which it will start itself.
export const interruptedByAlbum = (status, drop = null) => {
  const offered = new Set(status.jobs.flatMap(job => unsentPhotos(job, status)));
  const left = status.interrupted.filter(entry => !offered.has(entry) && !drop?.keys.has(entry.key));
  return [...Map.groupBy(left, ({ key }) => albumSlugFromKey(key))].map(([album, entries]) => ({ album, entries }));
};

// ── which jobs to show ────────────────────────────────────────────────────────

// The server remembers jobs that went well. They are news only to a page that saw
// them run, unless they came with a warning.
export const visibleJobs = (status, { seenJobs, dismissedJobs }) => status.jobs.filter(job =>
  isRunning(job) || (!dismissedJobs.has(job.id) && (job.state === 'failed' || job.message || seenJobs.has(job.id))));

// ── what cannot be done now ───────────────────────────────────────────────────

const usesAlbum = (job, slug) => job.album === slug || job.items.some(({ key }) => albumSlugFromKey(key) === slug);

// Why the album cannot be renamed or deleted, or null. While 'renaming', nothing in
// it can be changed.
export const albumBlock = (slug, { status, drop }) => {
  const unfinished = status?.unfinishedRename;
  if (unfinished && [unfinished.from, unfinished.to].includes(slug)) return 'renaming';
  if (drop?.album === slug) return 'copying';
  if (status?.jobs.some(job => isRunning(job) && usesAlbum(job, slug))) return 'uploading';
  return null;
};

// ── text ──────────────────────────────────────────────────────────────────────

export const jobTitle = ({ kind, state, total, items }, albumName) => {
  const noun = kind === 'originals' ? 'original' : 'photo';
  const target = kind === 'originals' ? '' : ` to ${albumName}`;
  if (state === 'running') return `Uploading ${count(total, noun)}${target}`;
  if (state === 'done') return `Uploaded ${count(total, noun)}${target}`;

  const failures = items.filter(item => item.state === 'failed').length;
  if (failures > 0) return `${count(failures, noun)} ${failures === 1 ? 'was' : 'were'} not uploaded${target}`;
  return `The upload${target} is not finished`;
};

// `problems` are { name, reason }. A reason that names its file needs no list.
export const groupByReason = (problems) =>
  [...Map.groupBy(problems, ({ reason }) => reason)].map(([reason, group]) => ({
    reason, names: group.map(({ name }) => name).filter(name => !reason.includes(`"${name}"`)),
  }));
