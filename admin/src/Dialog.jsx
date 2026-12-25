import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button, Names, ServerText } from './Controls';
import { admin } from './useAdmin';

const canTakeFocus = (element) => element?.isConnected && element !== document.body && !element.disabled;

// The browser keeps the focus inside, and closes it on Escape. `nextFocus` finds
// where the focus goes if the button that opened this is gone afterwards.
export const Dialog = ({ title, isBusy = false, onCancel, nextFocus, children }) => {
  const ref = useRef(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    dialog.querySelector('[data-first-focus]')?.focus();
    return () => {
      ref.current = null;
      dialog.close();
      requestAnimationFrame(() => {
        if (document.querySelector('dialog[open]')) return;
        // A card may have taken it already.
        if (canTakeFocus(document.activeElement)) return;
        const target = [opener, nextFocus?.(), document.querySelector('h1')].find(canTakeFocus);
        target?.focus({ preventScroll: true });
      });
    };
  }, []);

  // Chrome closes a dialog on a second Escape, whatever onCancel says.
  const onClose = () => {
    if (!ref.current) return;
    if (isBusy) ref.current.showModal();
    else onCancel();
  };

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!isBusy) onCancel();
      }}
      onClose={onClose}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
};

// Runs what a dialog was opened for. The dialog stays, with the reason, if it fails.
export const useRequest = (work) => {
  const [state, setState] = useState({ isBusy: false, error: null });
  const isRunning = useRef(false);
  const isShown = useRef(true);
  useEffect(() => {
    isShown.current = true;
    return () => { isShown.current = false; };
  }, []);

  const run = async (...args) => {
    if (isRunning.current) return;
    isRunning.current = true;
    setState({ isBusy: true, error: null });
    let error = null;
    try {
      await work(...args);
    } catch (thrown) {
      error = thrown;
    }
    isRunning.current = false;
    // Back can leave the page, and the dialog with it, while this runs.
    if (error && !isShown.current) admin.reportFailure('A change you left did not finish', error);
    setState({ isBusy: false, error });
  };

  return { ...state, run };
};

const failureText = ({ code, message }) =>
  (code === 'stopped' ? 'The admin has stopped. Run `npm run admin` again, then try again here.' : message);

export const RequestError = ({ error }) => (
  <div role="alert">
    {error && (
      <div className="dialog-error">
        <ServerText>{failureText(error)}</ServerText>
        {error.command && <p><code>{error.command}</code></p>}
      </div>
    )}
  </div>
);

export const ConfirmDialog = ({
  title, names = [], confirmText, busyText = confirmText, kind = '', onConfirm, onCancel, nextFocus, children,
}) => {
  const { isBusy, error, run } = useRequest(onConfirm);
  return (
    <Dialog title={title} isBusy={isBusy} onCancel={onCancel} nextFocus={nextFocus}>
      {names.length > 0 && <Names names={names} />}
      {children}
      <RequestError error={error} />
      <div className="dialog-buttons">
        <Button data-first-focus isBusy={isBusy} onClick={onCancel}>Cancel</Button>
        <Button kind={kind || 'is-main'} isBusy={isBusy} onClick={run}>{isBusy ? busyText : confirmText}</Button>
      </div>
    </Dialog>
  );
};
