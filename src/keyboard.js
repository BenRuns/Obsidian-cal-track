// ─── Scrolling a focused field above the keyboard ─────────────────────────────
//
// On phones the on-screen keyboard covers the lower part of the screen. When a
// field under it gets focus, the modal's scrolling area is scrolled so the
// field sits near the top of what's visible. Fields already clear of the
// keyboard (the search box at the top of Look up food) are left where they
// are, unless something else (iOS, as the keyboard opens) has scrolled them
// off the top, and then they're brought back. Distances are measured from the
// top of the visible screen, not from the top of the scrolling area, which
// can sit above the screen while the keyboard opens.

// When the visual viewport doesn't report the keyboard (Obsidian on iOS),
// assume it covers the bottom half of the screen.
const ASSUMED_KEYBOARD_SHARE = 0.5;

/**
 * Where the keyboard's top edge is, in viewport pixels.
 * @param {{ innerHeight: number, viewTop: number, viewHeight: number }} screen
 */
function keyboardTop({ innerHeight, viewTop, viewHeight }) {
  const covered = innerHeight - viewHeight - viewTop;
  return covered > 0 ? viewTop + viewHeight : innerHeight * (1 - ASSUMED_KEYBOARD_SHARE);
}

/**
 * How far to scroll the area (px): positive scrolls down, bringing a field
 * under the keyboard up; negative scrolls back up to a field that went off
 * the top; 0 leaves it. All positions are viewport pixels
 * (getBoundingClientRect); margin leaves room for the field's label above it.
 * @param {{ fieldTop: number, fieldBottom: number, areaTop: number, viewTop: number, keyboardTop: number, margin?: number }} options
 */
function scrollForField({ fieldTop, fieldBottom, areaTop, viewTop, keyboardTop, margin = 48 }) {
  const top = Math.max(areaTop, viewTop);
  if (fieldTop < top) return Math.round(fieldTop - top - margin);
  if (fieldBottom <= keyboardTop) return 0;
  return Math.max(0, Math.round(fieldTop - top - margin));
}

export { keyboardTop, scrollForField };
