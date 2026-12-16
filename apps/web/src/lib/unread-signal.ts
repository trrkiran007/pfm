/**
 * R64 m6 (COM-01): the unread count changed on this page (an item marked read, or all of them). The bell listens and reads the
 * server's count again; the count itself is never computed here.
 */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onUnreadChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function unreadChanged(): void {
  for (const l of [...listeners]) l();
}
