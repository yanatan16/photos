import { useEffect, useState } from 'react';
import { HashRouter } from 'react-router-dom';
import LoadStatus from '../components/LoadStatus';
import ClientGallery from './ClientGallery';
import PasswordForm from './PasswordForm';
import { loadAlbum, openAlbum } from './clientAlbum';

const LOADING = { status: 'loading' };

// A download waits for this check, so a stalled one has to give up.
const RECHECK_TIMEOUT_MS = 5000;

const fetchWithTimeout = (url, options) =>
  fetch(url, { ...options, signal: AbortSignal.timeout(RECHECK_TIMEOUT_MS) });

const ClientApp = ({ id }) => {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState(LOADING);

  useEffect(() => {
    // A slow answer to an abandoned request must not replace the current one.
    let stale = false;
    loadAlbum(id).then(
      result => {
        if (!stale) setState(result);
      },
      err => {
        if (stale) return;
        console.warn('Failed to load the album:', err.message);
        setState({ status: 'error' });
      }
    );
    return () => { stale = true; };
  }, [id, attempt]);

  const albumName = state.album?.name;
  useEffect(() => {
    document.title = albumName ?? 'Private album';
  }, [albumName]);

  const retry = () => {
    setState(LOADING);
    setAttempt(n => n + 1);
  };

  const submitPassword = async (password) => {
    const result = await openAlbum(id, password);
    if (result.status === 'ready') setState(result);
    return result.status;
  };

  const reload = async () => {
    const result = await loadAlbum(id, fetchWithTimeout);
    setState(result.status === 'locked' ? { status: 'locked', wasOpen: true } : result);
    return result;
  };

  if (state.status === 'locked') {
    return <PasswordForm wasOpen={state.wasOpen} onSubmit={submitPassword} />;
  }
  if (state.status !== 'ready') return <LoadStatus status={state.status} onRetry={retry} />;

  // The open photo is in the address, so unlocking again returns to it.
  return (
    <HashRouter>
      <ClientGallery album={state.album} reload={reload} />
    </HashRouter>
  );
};

export default ClientApp;
