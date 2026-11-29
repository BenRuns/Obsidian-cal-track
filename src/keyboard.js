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

// ─── Mobile keyboard ──────────────────────────────────────────────────────────
//
// On phones the on-screen keyboard covers the bottom of the screen, often
// without the page getting shorter or the visual viewport saying so (Obsidian
// on iOS), so fields low in a modal end up under it. While a field has focus,
// the modal gets room below its content and the field is scrolled to the top
// of the modal, above where the keyboard sits. Where the visual viewport does
// report the keyboard (--cal-track-keyboard), the modal also stays above it.

/** @param {HTMLElement} el */
const scrolls = (el) =>
  el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);

const TYPING_FIELDS = 'input:not([type="checkbox"]):not([type="radio"]), textarea';

/**
 * For phones and tablets only; the caller checks Platform.isMobile. Uses
 * Obsidian's DOM helpers (addClass, toggleClass, setCssProps) and
 * activeDocument; test/browser/keyboard.browser.test.js provides them.
 * @param {{ containerEl: HTMLElement, modalEl: HTMLElement }} modal
 * @returns {() => void} undo
 */
function fitAboveKeyboard(modal) {
  const { containerEl, modalEl } = modal;
  containerEl.addClass('cal-track-modal-container');
  const vv = window.visualViewport;
  const fit = () => {
    const covered = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    containerEl.setCssProps({ '--cal-track-keyboard': `${Math.round(covered)}px` });
  };
  // A modal slides in for about this long after opening; fields measured
  // before then all look low.
  const opened = performance.now();
  const SLIDE_IN_MS = 500;
  /** @type {number[]} */
  let timers = [];
  /** @type {number | undefined} */
  let viewportTimer;
  // Whether the first check after focus has run.
  let settled = false;
  const clearTimers = () => {
    for (const t of timers) window.clearTimeout(t);
    timers = [];
    window.clearTimeout(viewportTimer);
  };
  /** @param {FocusEvent} e */
  const onFocus = (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.matches(TYPING_FIELDS)) return;
    // Once the keyboard is up and the modal has finished sliding in (both
    // animate), add room below the content only for a field the keyboard
    // covers, and bring it up. A field clear of the keyboard (the search box,
    // a portion's amount) gets no room, so iOS has nothing to scroll it away
    // into. Deciding at focus would measure a modal that's still sliding in,
    // where every field looks low.
    clearTimers();
    settled = false;
    // Before iOS shows the keyboard, move a low field up (see prepare),
    // unless the tap on it just did.
    const prepared = preparedEl === el || prepare(el);
    preparedEl = null;
    timers = [
      window.setTimeout(() => {
        fit();
        const { field, keyboard } = measure(el);
        // Room added on the tap stays: taking it away would drop the field
        // that was just moved up into it.
        if (field.bottom > keyboard) modalEl.addClass('cal-track-typing');
        else if (!prepared) modalEl.removeClass('cal-track-typing');
        bringIntoView(el);
        settled = true;
      }, 300),
      // iOS can still be scrolling or panning the screen after that, most of
      // all for the last field (Fat in Custom food), which has nothing below
      // it to scroll into until the room is added. Check again.
      window.setTimeout(() => keepInView(el), 700),
      window.setTimeout(() => keepInView(el), 1200),
    ];
  };
  // In a modal that has finished sliding in, a field the keyboard is about
  // to cover gets the room below it and is moved up at once, from where it
  // is, before the keyboard opens. Left alone, iOS shifts the whole screen up
  // to show it, then back, so the field drops back down before being
  // scrolled up (jitter). A modal still sliding in (a portion's amount,
  // focused as the modal opens) waits for the check at 300 ms instead.
  /** @type {HTMLElement | null} the field the last tap moved up */
  let preparedEl = null;
  /**
   * @param {HTMLElement} el
   * @returns {boolean} whether it added room and moved the field
   */
  const prepare = (el) => {
    if (performance.now() - opened <= SLIDE_IN_MS) return false;
    const { field, keyboard } = measure(el);
    if (field.bottom <= keyboard) return false;
    modalEl.addClass('cal-track-typing');
    bringIntoView(el, { now: true });
    return true;
  };
  // Lifting a finger off a field, before it gets focus: the earliest point to
  // move it. Not when the finger moved (scrolling the list) or the field
  // already has focus (moving the cursor).
  /** @type {{ x: number, y: number } | null} */
  let down = null;
  /** @param {PointerEvent} e */
  const onPointerDown = (e) => {
    down = { x: e.clientX, y: e.clientY };
  };
  /** @param {PointerEvent} e */
  const onPointerUp = (e) => {
    const el = e.target;
    const start = down;
    down = null;
    if (!(el instanceof HTMLElement) || !el.matches(TYPING_FIELDS)) return;
    if (el === activeDocument.activeElement || !start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) return;
    preparedEl = prepare(el) ? el : null;
  };
  // After the first check: keeps the focused field between the top of the
  // screen and the keyboard. Room is only ever added here, never taken away,
  // since taking it away would drop a field that was just scrolled up.
  /** @param {HTMLElement} el */
  const keepInView = (el) => {
    if (activeDocument.activeElement !== el) return;
    fit();
    const { field, keyboard } = measure(el);
    if (field.bottom > keyboard) modalEl.addClass('cal-track-typing');
    bringIntoView(el);
  };
  // The keyboard opening, closing or changing height, or iOS panning the
  // screen, after the first check: check the focused field again.
  const onViewport = () => {
    fit();
    if (!settled) return;
    window.clearTimeout(viewportTimer);
    viewportTimer = window.setTimeout(() => {
      const active = activeDocument.activeElement;
      if (
        active instanceof HTMLElement &&
        modalEl.contains(active) &&
        active.matches(TYPING_FIELDS)
      )
        keepInView(active);
    }, 150);
  };
  /** @param {HTMLElement} el */
  const measure = (el) => {
    const viewTop = vv?.offsetTop ?? 0;
    const keyboard = keyboardTop({
      innerHeight: window.innerHeight,
      viewTop,
      viewHeight: vv?.height ?? window.innerHeight,
    });
    return { field: el.getBoundingClientRect(), viewTop, keyboard };
  };
  // Scrolls only the modal's own scrolling area. scrollIntoView would also
  // scroll Obsidian's page behind it, pushing the whole modal (and its close
  // button) up under the status bar. The target is worked out from where the
  // field is now, so checking again during a smooth scroll aims at the same
  // place rather than scrolling twice as far.
  // now: jump there at once (before focus, ahead of iOS), not smoothly.
  /**
   * @param {HTMLElement} el
   * @param {{ now?: boolean }} [options]
   */
  const bringIntoView = (el, { now = false } = {}) => {
    if (!now && activeDocument.activeElement !== el) return;
    let box = el.parentElement;
    while (box && box !== modalEl && !scrolls(box)) box = box.parentElement;
    const area = box && modalEl.contains(box) ? box : modalEl;
    const { field, viewTop, keyboard } = measure(el);
    const offset = scrollForField({
      fieldTop: field.top,
      fieldBottom: field.bottom,
      areaTop: area.getBoundingClientRect().top,
      viewTop,
      keyboardTop: keyboard,
    });
    if (offset)
      area.scrollTo({ top: area.scrollTop + offset, behavior: now ? 'instant' : 'smooth' });
  };
  // Focus moving from one field to the next fires focusout then focusin, so
  // wait a moment before deciding the keyboard is gone.
  const onBlur = () => {
    window.setTimeout(() => {
      const active = activeDocument.activeElement;
      if (
        !(
          active instanceof HTMLElement &&
          modalEl.contains(active) &&
          active.matches(TYPING_FIELDS)
        )
      )
        modalEl.removeClass('cal-track-typing');
    }, 50);
  };
  vv?.addEventListener('resize', onViewport);
  vv?.addEventListener('scroll', onViewport);
  modalEl.addEventListener('pointerdown', onPointerDown, true);
  modalEl.addEventListener('pointerup', onPointerUp, true);
  modalEl.addEventListener('focusin', onFocus);
  modalEl.addEventListener('focusout', onBlur);
  fit();
  return () => {
    clearTimers();
    vv?.removeEventListener('resize', onViewport);
    vv?.removeEventListener('scroll', onViewport);
    modalEl.removeEventListener('pointerdown', onPointerDown, true);
    modalEl.removeEventListener('pointerup', onPointerUp, true);
    modalEl.removeEventListener('focusin', onFocus);
    modalEl.removeEventListener('focusout', onBlur);
  };
}

export { fitAboveKeyboard, keyboardTop, scrollForField };
