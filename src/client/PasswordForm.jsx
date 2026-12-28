import { useState } from 'react';
import './client.css';

const MESSAGES = {
  wrong: 'That password did not work. Check it and try again.',
  busy: 'Too many tries just now. Wait a moment and try again.',
  cookies: 'The password is right, but this browser is blocking the cookie that opens the album. '
    + 'Allow cookies for this site and try again.',
  failed: 'Something went wrong. Try again in a moment.',
  expired: 'Enter the password again to continue.',
};

const PasswordForm = ({ wasOpen, onSubmit }) => {
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState(wasOpen ? 'expired' : null);
  const message = MESSAGES[notice];

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;

    setSubmitting(true);
    // Cleared so that the same message twice in a row is announced twice.
    setNotice(null);
    let outcome;
    try {
      outcome = await onSubmit(password);
    } catch (err) {
      console.warn('Failed to open the album:', err.message);
      outcome = 'failed';
    }
    setNotice(outcome);
    setSubmitting(false);
  };

  return (
    <main className="password-page">
      <form className="password-form" onSubmit={handleSubmit}>
        <h1 className="password-title">Private album</h1>
        <label htmlFor="album-password">Password</label>
        <div className="password-field">
          <input
            id="album-password"
            type={visible ? 'text' : 'password'}
            value={password}
            onChange={e => setPassword(e.target.value)}
            autoComplete="current-password"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={notice === 'wrong'}
            aria-describedby={message && 'password-message'}
            required
            autoFocus
          />
          <button
            type="button"
            className="password-toggle"
            onClick={() => setVisible(v => !v)}
            aria-label={visible ? 'Hide password' : 'Show password'}
          >
            {visible ? 'Hide' : 'Show'}
          </button>
        </div>
        {message && (
          <p id="password-message" className="password-message" role="alert">{message}</p>
        )}
        {/* Not disabled while it works, which would drop keyboard focus. */}
        <button type="submit" className="password-submit" aria-disabled={submitting}>
          {submitting ? 'Opening…' : 'Open album'}
        </button>
      </form>
    </main>
  );
};

export default PasswordForm;
