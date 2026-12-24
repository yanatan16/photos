import { useEffect, useState } from 'react';
import './LoadStatus.css';

// Most loads finish sooner than this, and text that flashes past reads as a glitch.
const LOADING_DELAY_MS = 300;

// Its own component so that the delay starts again on every retry.
const Loading = () => {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="load-status" role="status">
      {slow && <p>Loading photos…</p>}
    </div>
  );
};

const LoadStatus = ({ status, onRetry }) =>
  status === 'error' ? (
    <div className="load-status" role="alert">
      <p>Couldn't load the photos.</p>
      <button className="load-retry" onClick={onRetry}>Retry</button>
    </div>
  ) : (
    <Loading />
  );

export default LoadStatus;
