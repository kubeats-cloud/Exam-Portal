'use client';

import { useState } from 'react';
import { Icon } from './icons';
import { Modal } from './overlay';

/**
 * The header's notification bell — the prototype's `notifications()` dialog.
 *
 * ## It never invents a notification
 *
 * The reference hard-codes two sample notices. This takes its items from the
 * server (a route group's layout passes what it already loaded — the next
 * scheduled sitting, an identity check still to do) and renders exactly those.
 * With nothing to say it says so, rather than showing a plausible notice nobody
 * generated: a notification is a claim that something happened.
 *
 * The red dot is therefore conditional too. A permanent dot beside a bell that
 * opens an empty dialog trains people to ignore it.
 */
export function NotificationsBell({
  items,
}: {
  items: { icon: 'calendar' | 'shield' | 'alert' | 'mail'; title: string; body: string }[];
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        className="icon-btn notification"
        type="button"
        aria-label={items.length ? `Notifications (${items.length})` : 'Notifications'}
        onClick={() => setOpen(true)}
      >
        <Icon name="bell" />
        {items.length > 0 ? <i /> : null}
      </button>

      <Modal title="Notifications" open={open} onClose={() => setOpen(false)}>
        {items.length === 0 ? (
          <div className="empty">You have no notifications.</div>
        ) : (
          items.map((item) => (
            <div className="event" key={item.title}>
              <Icon name={item.icon} />
              <div>
                <b>{item.title}</b>
                <p>{item.body}</p>
              </div>
            </div>
          ))
        )}
      </Modal>
    </>
  );
}
