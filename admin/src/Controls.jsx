import { groupByReason } from './status.js';

// While `isBusy`, a button does nothing but keeps the keyboard's place, which
// `disabled` would lose.
export const Button = ({ isBusy = false, onClick, kind = '', className = '', children, ...props }) => (
  <button
    type="button"
    className={`button ${kind} ${className}`}
    aria-disabled={isBusy || undefined}
    onClick={isBusy ? undefined : onClick}
    {...props}
  >
    {children}
  </button>
);

// Text from the server: it may have several lines, and commands in backticks.
export const ServerText = ({ children }) => (
  <p className="server-text">
    {children.split('`').map((piece, index) => (index % 2 === 1 ? <code key={index}>{piece}</code> : piece))}
  </p>
);

export const Names = ({ names }) => (
  <ul className="names">
    {names.map((name, index) => <li key={index}>{name}</li>)}
  </ul>
);

// `problems` are { name, reason }. One that `message`, shown above, has said already
// is not said again: every photo may have failed in the same way.
export const Problems = ({ problems, message = '' }) => groupByReason(problems).map(({ reason, names }) => (
  <div key={reason} className="problem">
    {!message.includes(reason) && <ServerText>{reason}</ServerText>}
    {names.length > 0 && <Names names={names} />}
  </div>
));
