import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import './client.css';
import ClientApp from './ClientApp';
import { albumIdFromPath } from './clientAlbum';

const id = albumIdFromPath(window.location.pathname);

createRoot(document.getElementById('root')).render(
  <StrictMode>
    {id ? (
      <ClientApp id={id} />
    ) : (
      <main className="client-message">
        <p>This link is incomplete. Check that you copied all of it.</p>
      </main>
    )}
  </StrictMode>,
);
