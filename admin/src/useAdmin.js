import { useEffect, useSyncExternalStore } from 'react';
import { createAdminStore } from './adminStore.js';
import { createApi } from './api.js';

// The actions. What they change comes back through useAdmin.
export const admin = createAdminStore({ api: createApi() });

// A file dropped beside the drop area would open in place of this page.
const refuseDrop = (event) => {
  if (event.defaultPrevented) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'none';
};

// Coming back from the terminal, where the admin is started and signed in.
const onFocus = () => {
  if (admin.getSnapshot().signIn) admin.trySignIn();
  admin.refreshStatus();
};

const warnBeforeClosing = (event) => {
  event.preventDefault();
  // Safari and older versions of Chrome go by this.
  event.returnValue = true;
};

// For the top of the page only: it keeps the status up to date.
export const useAdmin = () => {
  const state = useSyncExternalStore(admin.subscribe, admin.getSnapshot);

  useEffect(() => {
    admin.start();
    window.addEventListener('focus', onFocus);
    window.addEventListener('dragover', refuseDrop);
    window.addEventListener('drop', refuseDrop);
    return () => {
      admin.stop();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('dragover', refuseDrop);
      window.removeEventListener('drop', refuseDrop);
    };
  }, []);

  // Only then: once every file is copied in, the upload does not need this page.
  const isCopying = state.drop !== null;
  useEffect(() => {
    if (!isCopying) return undefined;
    window.addEventListener('beforeunload', warnBeforeClosing);
    return () => window.removeEventListener('beforeunload', warnBeforeClosing);
  }, [isCopying]);

  return state;
};
