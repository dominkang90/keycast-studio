// Small rules for exports, kept apart from the exporter so they can be tested without a browser.

const DAY = 864e5;

/** The skip record after one more export by the file-reading route: ok forgets, a failure skips longer. */
export function fastHealthAfter(entry, ok, now) {
  if (ok) return null;
  const fails = (entry?.fails || 0) + 1;
  return { fails, until: now + Math.min(14 * DAY, 3 * DAY * 2 ** (fails - 1)) };
}

/** Whether the file-reading route is being skipped right now. */
export function fastSkipped(entry, now) {
  return !!entry && now < entry.until;
}

/**
 * Speed and time left for the progress line, once there is enough to tell: k is the share done,
 * len the finished video's length and elapsed the seconds spent, both in seconds. null early on.
 */
export function exportPace(k, len, elapsed) {
  if (!(k > 0.02) || !(elapsed > 1.5) || !(len > 0)) return null;
  const speed = (k * len) / elapsed;
  return { speed, left: Math.max(0, ((1 - k) * len) / speed) };
}
