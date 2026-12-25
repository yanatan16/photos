import { useLayoutEffect, useRef } from 'react';

const isLost = () => document.activeElement === null || document.activeElement === document.body;

// A list of cards. When the button that was just used goes, often with its card,
// the focus moves to the card now in that place, or else to the page's heading.
// Otherwise the keyboard would start again from the top of the page.
export const Cards = ({ className = '', children, ...props }) => {
  const list = useRef(null);
  // The focused element in here, and the place of its card.
  const last = useRef(null);

  const note = (element) => {
    last.current = { element, index: [...list.current.children].findIndex(card => card.contains(element)) };
  };

  useLayoutEffect(() => {
    // A dialog that closes gives the focus back without an event that React sees.
    if (list.current.contains(document.activeElement)) note(document.activeElement);
    if (!last.current || last.current.element.isConnected) return;
    const { index } = last.current;
    last.current = null;
    if (!isLost() || document.querySelector('dialog[open]')) return;
    const cards = list.current.querySelectorAll(':scope > .card');
    const target = cards[Math.min(index, cards.length - 1)] ?? document.querySelector('h1');
    target?.focus({ preventScroll: true });
  });

  return (
    <div
      ref={list}
      className={`cards ${className}`}
      onFocus={({ target }) => note(target)}
      onBlur={() => { last.current = null; }}
      {...props}
    >
      {children}
    </div>
  );
};

export const Card = ({ className = '', children }) => (
  <section className={`card ${className}`} tabIndex={-1}>{children}</section>
);
