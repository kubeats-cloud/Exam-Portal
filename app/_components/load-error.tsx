/**
 * What a screen shows when a read failed. An empty table or a zero would be a
 * claim about the data; this is not.
 */
export function LoadError() {
  return (
    <p className="alert" role="alert">
      Could not be loaded. Reload the page.
    </p>
  );
}

/** A tile's figure from an exact count, or a dash when it could not be read. */
export function figure(read: { count: number | null; error: unknown }): string {
  return read.error || read.count === null ? '—' : String(read.count).padStart(2, '0');
}
