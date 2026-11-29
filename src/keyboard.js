// ─── Where the phone keyboard is ──────────────────────────────────────────────
//
// Where the top of the on-screen keyboard is, to tell whether it covers a
// field. Positions are viewport pixels (getBoundingClientRect).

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

// ─── Mobile keyboard ──────────────────────────────────────────────────────────
//
// On phones the on-screen keyboard covers the bottom of the screen, often
// without the page getting shorter or the visual viewport saying so (Obsidian
// on iOS), so fields low in a modal end up under it with nothing below them
// to scroll into. While a field has focus and the keyboard covers part of
// the modal, the modal gets room below its content, so you can scroll any
// field up above the keyboard, not just the focused one. Nothing is
// scrolled for you: moving the field automatically fought with iOS's own
// scrolling and made it jump. Where the visual viewport does report the
// keyboard (--cal-track-keyboard), the modal also stays above it.

const TYPING_FIELDS = 'input:not([type="checkbox"]):not([type="radio"]), textarea';

/**
 * For phones and tablets only; the caller checks Platform.isMobile. Uses
 * Obsidian's DOM helpers (addClass, removeClass, setCssProps) and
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
  /** @returns {HTMLElement | null} the focused field in this modal */
  const focused = () => {
    const el = activeDocument.activeElement;
    return el instanceof HTMLElement && modalEl.contains(el) && el.matches(TYPING_FIELDS)
      ? el
      : null;
  };
  // Adds the room if the keyboard covers part of the modal, while a field
  // has focus. Only ever adds: taking the room away would drop a field you
  // just scrolled up into it.
  const addRoomIfCovered = () => {
    if (!focused()) return;
    const keyboard = keyboardTop({
      innerHeight: window.innerHeight,
      viewTop: vv?.offsetTop ?? 0,
      viewHeight: vv?.height ?? window.innerHeight,
    });
    if (modalEl.getBoundingClientRect().bottom > keyboard) modalEl.addClass('cal-track-typing');
  };
  /** @type {number | undefined} */
  let timer;
  // Decided once the keyboard is up and the modal has finished sliding in
  // (both animate): measured at focus, every field in a modal still sliding
  // in looks low, and the room let iOS scroll a field clear of the keyboard
  // (the search box, a portion's amount) away into it.
  const onFocus = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      fit();
      addRoomIfCovered();
    }, 300);
  };
  // The keyboard opening, closing or changing height, or iOS shifting the
  // screen up and back: check again. On the shifted screen the field can
  // look clear of the keyboard, then end up under it when iOS shifts back.
  const onViewport = () => {
    fit();
    addRoomIfCovered();
  };
  // Focus moving from one field to the next fires focusout then focusin, so
  // wait a moment before deciding the keyboard is gone.
  const onBlur = () => {
    window.setTimeout(() => {
      if (!focused()) modalEl.removeClass('cal-track-typing');
    }, 50);
  };
  vv?.addEventListener('resize', onViewport);
  vv?.addEventListener('scroll', onViewport);
  modalEl.addEventListener('focusin', onFocus);
  modalEl.addEventListener('focusout', onBlur);
  fit();
  return () => {
    window.clearTimeout(timer);
    vv?.removeEventListener('resize', onViewport);
    vv?.removeEventListener('scroll', onViewport);
    modalEl.removeEventListener('focusin', onFocus);
    modalEl.removeEventListener('focusout', onBlur);
  };
}

export { fitAboveKeyboard, keyboardTop };
