import { useEffect, useState } from 'react';
import { loadPhotos } from './loadPhotos.js';

const LOADING = { status: 'loading', data: null };

export const usePhotos = () => {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState(LOADING);

  useEffect(() => {
    // A slow answer to an abandoned request (a retry, or StrictMode's second
    // run) must not replace what the current one found.
    let stale = false;
    loadPhotos().then(
      data => {
        if (!stale) setState({ status: 'ready', data });
      },
      err => {
        if (stale) return;
        console.warn('Failed to load photos:', err.message);
        setState({ status: 'error', data: null });
      }
    );
    return () => { stale = true; };
  }, [attempt]);

  const retry = () => {
    setState(LOADING);
    setAttempt(n => n + 1);
  };

  return { ...state, retry };
};
