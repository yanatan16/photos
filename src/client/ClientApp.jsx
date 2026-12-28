import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HashRouter } from 'react-router-dom';
import LoadStatus from '../components/LoadStatus';
import ClientGallery from './ClientGallery';
import PasswordForm from './PasswordForm';
import { fetchWithin, loadAlbum, openAlbum } from './clientAlbum';

const LOADING = { status: 'loading' };

// A download waits for this check, and browsers may block one that starts more
// than about five seconds after the click.
const RECHECK_TIMEOUT_MS = 2500;
const UNLOCK_TIMEOUT_MS = 20_000;

const ClientApp = ({ id }) => {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState(LOADING);
  const scrollWhenLocked = useRef(null);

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

  // The password form is one screen tall, so showing it scrolls to the top.
  useLayoutEffect(() => {
    if (state.status !== 'ready' || scrollWhenLocked.current === null) return;
    window.scrollTo(0, scrollWhenLocked.current);
    scrollWhenLocked.current = null;
  }, [state.status]);

  const retry = () => {
    setState(LOADING);
    setAttempt(n => n + 1);
  };

  const submitPassword = async (password) => {
    const result = await openAlbum(id, password, fetchWithin(UNLOCK_TIMEOUT_MS));
    if (result.status === 'ready') setState(result);
    return result.status;
  };

  const reload = async () => {
    const result = await loadAlbum(id, fetchWithin(RECHECK_TIMEOUT_MS));
    if (result.status === 'locked') {
      scrollWhenLocked.current = window.scrollY;
      setState({ status: 'locked', wasOpen: true });
    } else {
      setState(result);
    }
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
