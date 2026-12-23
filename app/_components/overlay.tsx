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
 *  - **Focus.** The dialog takes focus when it opens, keeps Tab inside, and
 *    returns focus to whatever opened it when it closes. A modal that leaves focus behind it is a modal a
 *    keyboard user cannot reach or escape.
 *  - **Escape.** Closes, as `modal-back`'s click-outside already did.
 *  - **Scroll.** The page behind does not scroll while a dialog is open.
 *
 * Presentational. Nothing here reads a session or makes a decision.
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * What every blocking dialog needs from the keyboard: focus goes in when it
 * opens, Tab stays inside, and focus returns to the opener when it closes.
 *
 * `onEscape` is optional because some dialogs must not be dismissible: a paused
 * exam and an integrity warning both have to be dealt with.
 *
 * Put the ref on the panel, with `tabIndex={-1}`.
 */
export function useDialogFocus(open: boolean, onEscape?: () => void) {
  const panel = useRef<HTMLDivElement | null>(null);

  /*
    The latest `onEscape`, read through a ref so it is NOT a dependency of the
    effect below. Every caller passes an inline arrow, so its identity changes on
    every render of the parent, and the parent re-renders on every keystroke of a
    controlled input inside the dialog. As a dependency it re-ran the effect each
    time: the cleanup focused the opener, the setup focused the panel, and the
    field lost focus after one character.
  */
  const escape = useRef(onEscape);
  useEffect(() => {
    escape.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!open) return;

    const opener = document.activeElement;
    if (!panel.current?.contains(opener)) panel.current?.focus();

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        escape.current?.();
        return;
      }
      // A field that uses Tab itself (the code editor) has already handled it.
      if (event.key !== 'Tab' || event.defaultPrevented || !panel.current) return;

      const stops = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (element) => element.getClientRects().length > 0,
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      const active = document.activeElement;

      if (!first || !last) {
        event.preventDefault();
        panel.current.focus();
      } else if (!panel.current.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === panel.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open]);

  return panel;
}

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
  const panel = useDialogFocus(open, onClose);
  /*
    A press that STARTED on the backdrop, not merely one that ended there:
    selecting text in a field and letting go outside the dialog is a click on the
    backdrop to the browser, and it closed the dialog with the typing in it.
  */
  const pressedBackdrop = useRef(false);

  if (!open) return null;

  return (
    <div
      className="modal-back"
      onMouseDown={(event) => {
        pressedBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && pressedBackdrop.current) onClose();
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
