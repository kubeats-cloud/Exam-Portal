'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, CloseIcon } from './icons';

/**
 * Dialogs and toasts — the prototype's `modal()`, `closeModal()` and `toast()`.
 *
 * ## Why these are real components and not a helper that writes innerHTML
 *
 * The reference builds a dialog by assigning a string to `#modal`. This
 * application has no `innerHTML` sink anywhere, deliberately — "no sink beats
 * sanitised sink" is one of the security pass's findings, and a stem, an option
 * or a candidate's own answer can appear inside a dialog. So the same markup is
 * emitted as JSX instead: `.modal-back` → `.modal` → `.panel-head` with a close
 * button → body → `.modal-footer`, which is exactly what `modal()` produces.
 *
 * What the reference leaves to the browser and this does not:
 *
 *  - **Focus.** The dialog takes focus when it opens and returns it to whatever
 *    opened it when it closes. A modal that leaves focus behind it is a modal a
 *    keyboard user cannot reach or escape.
 *  - **Escape.** Closes, as `modal-back`'s click-outside already did.
 *  - **Scroll.** The page behind does not scroll while a dialog is open.
 *
 * Presentational. Nothing here reads a session or makes a decision.
 */

export function Modal({
  title,
  open,
  onClose,
  footer,
  large = false,
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  footer?: React.ReactNode;
  /** `.modal.large` — the reference's wide dialog, for a page of answers. */
  large?: boolean;
  children: React.ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);
  const opener = useRef<Element | null>(null);

  /*
    The latest `onClose`, read through a ref so it is NOT a dependency of the
    effect below. Every caller passes an inline arrow, so its identity changes on
    every render of the parent, and the parent re-renders on every keystroke of a
    controlled input inside the dialog. As a dependency it re-ran the effect each
    time: the cleanup focused the opener, the setup focused the panel, and the
    field lost focus after one character.
  */
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;

    opener.current = document.activeElement;
    panel.current?.focus();

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close.current();
    };
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      if (opener.current instanceof HTMLElement) opener.current.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="modal-back"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={large ? 'modal large' : 'modal'}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={panel}
        tabIndex={-1}
      >
        <div className="panel-head">
          <h2>{title}</h2>
          <button className="icon-btn" type="button" aria-label="Close dialog" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        {children}
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

/**
 * The transient confirmation strip in the corner — the reference's `toast()`.
 *
 * `role="status"` rather than `alert`: a toast says something finished, and
 * interrupting a screen reader mid-sentence to say "Saved" is worse than
 * waiting for a pause. Anything a candidate MUST act on is a dialog, not this.
 */
export function Toast({ message, onDone }: { message: string | null; onDone: () => void }) {
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(onDone, 2600);
    return () => clearTimeout(timer);
  }, [message, onDone]);

  if (!message) return null;

  return (
    <div className="toast" role="status">
      <CheckIcon size={17} />
      &nbsp;{message}
    </div>
  );
}

/** `[message, show]` — the shape nearly every screen that toasts wants. */
export function useToast(): [React.ReactNode, (message: string) => void] {
  const [message, setMessage] = useState<string | null>(null);
  const clear = useCallback(() => setMessage(null), []);
  return [<Toast key="toast" message={message} onDone={clear} />, setMessage];
}
