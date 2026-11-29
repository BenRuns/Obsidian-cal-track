// Keeping a focused field above the phone keyboard, in a real browser.
//
// Builds the Custom food modal's DOM with the plugin's styles.css and a
// stand-in for Obsidian's phone layout (obsidian-phone.css), runs the
// plugin's own fitAboveKeyboard (src/keyboard.js), and plays out what iOS
// does when you tap a field: the keyboard comes up over the bottom of the
// screen and iOS may shift the screen up to show the field, and later back.
// The plugin scrolls nothing itself; it adds room below the fields so you
// can scroll a low field up above the keyboard. The visual viewport is a fake the test
// drives, since a desktop browser has no on-screen keyboard.
//
//   npm run test:keyboard            with the stand-in layout
//   npm run test:keyboard:obsidian   with Obsidian's own CSS (downloads it)
//
// Needs Chromium for Playwright: npx playwright install chromium

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// OBSIDIAN_APP_CSS: a path to Obsidian's app.css, used instead of the stand-in.
const layoutCss = process.env.OBSIDIAN_APP_CSS
  ? readFileSync(process.env.OBSIDIAN_APP_CSS, 'utf8')
  : read('test/browser/obsidian-phone.css');

const keyboardJs = buildSync({
  entryPoints: [new URL('src/keyboard.js', root).pathname],
  bundle: true,
  format: 'iife',
  globalName: 'CalTrackKeyboard',
  write: false,
}).outputFiles[0].text;

const FIELDS = [
  ['Name', 'text', ''],
  ['Serving amount', 'number', ''],
  ['Serving unit', 'text', ''],
  ['Serving weight (g)', 'number', 'Optional, but lets you log it in grams or ounces too.'],
  ['Calories (kcal)', 'number', ''],
  ['Protein (g)', 'number', ''],
  ['Carbs (g)', 'number', ''],
  ['Fat (g)', 'number', ''],
];

// Obsidian's DOM helpers and activeDocument, which fitAboveKeyboard uses, and
// a visual viewport the test controls.
const shims = `
window.activeDocument = document;
Object.assign(HTMLElement.prototype, {
  addClass(c) { this.classList.add(c); },
  removeClass(c) { this.classList.remove(c); },
  toggleClass(c, on) { this.classList.toggle(c, on); },
  setCssProps(props) { for (const k in props) this.style.setProperty(k, props[k]); },
});
const fakeViewport = new EventTarget();
fakeViewport.height = innerHeight;
fakeViewport.offsetTop = 0;
Object.defineProperty(window, 'visualViewport', { value: fakeViewport, configurable: true });
`;

const page = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width">
<style>${layoutCss}</style>
<style>${read('styles.css')}</style>
<script>${shims}</script>
<script>${keyboardJs}</script>
</head><body class="is-mobile is-phone is-ios">
<div class="modal-container mod-dim cal-track-modal-container"><div class="modal-bg"></div>
<div class="modal"><div class="modal-header"><div class="modal-title">Custom food</div></div>
<div class="modal-content">
<p class="setting-item-description">Copy the numbers from the nutrition label. Saved to my foods for next time.</p>
${FIELDS.map(
  ([name, type, desc]) =>
    `<div class="setting-item"><div class="setting-item-info"><div class="setting-item-name">${name}</div><div class="setting-item-description">${desc}</div></div><div class="setting-item-control"><input type="${type}" data-name="${name}"></div></div>`,
).join('')}
<div class="setting-item"><div class="setting-item-control"><button class="mod-cta">Save</button></div></div>
</div></div></div>
</body></html>`;

/** @type {import('playwright').Browser} */
let browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
});

/**
 * Opens the modal on an iPhone-sized screen, scrolls to the field and taps
 * it, then brings up the keyboard.
 * @param {string} field
 * @param {{ shift?: 'none' | 'stays' | 'back', shiftBackAfter?: number, viewportReportsKeyboard?: boolean, thenScrollTo?: string }} how
 *   shift: whether iOS shifts the screen up to show the field, and whether it
 *   shifts back. viewportReportsKeyboard: whether the visual viewport gets
 *   shorter for the keyboard (in Obsidian on iOS it may not).
 */
async function tap(field, how = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  await p.setContent(page);
  const result = await p.evaluate(
    async ({ field, how }) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const vv = /** @type {any} */ (window.visualViewport);
      const changed = () => {
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
      };
      const modalEl = document.querySelector('.modal');
      const content = document.querySelector('.modal-content');
      const input = document.querySelector(`[data-name="${field}"]`);
      CalTrackKeyboard.fitAboveKeyboard({
        containerEl: document.querySelector('.modal-container'),
        modalEl,
      });
      // iPhone keyboard with the number pad and its bar: about 40% of the screen.
      const keyboardHeight = Math.round(innerHeight * 0.4);
      const keyboardTop = innerHeight - keyboardHeight;

      // You scroll the list down to reach the field (all the way, for the
      // last ones), then tap it.
      content.scrollTop = input.getBoundingClientRect().bottom > innerHeight / 2 ? 1e6 : 0;
      const scrollBefore = content.scrollTop;
      input.focus({ preventScroll: true });
      await sleep(60);
      document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
      const reports = how.viewportReportsKeyboard ?? true;
      if (reports) vv.height = keyboardTop;
      let shifted = 0;
      if (how.shift && how.shift !== 'none') {
        // The modal can't scroll the field up, so iOS shifts the screen up
        // just enough to show it (never more than the keyboard's height).
        const needed = Math.round(input.getBoundingClientRect().bottom - keyboardTop + 12);
        shifted = Math.min(keyboardHeight, Math.max(0, needed));
        vv.offsetTop = shifted;
      }
      changed();
      if (how.shift === 'back') {
        await sleep(how.shiftBackAfter ?? 500);
        vv.offsetTop = 0;
        changed();
      }
      await sleep(2000);

      // Whether anything scrolled the fields by itself, then whether you can
      // scroll the field up above the keyboard.
      const scrolledBy = Math.round(content.scrollTop - scrollBefore);
      content.scrollTop = 1e6;
      const target = how.thenScrollTo
        ? document.querySelector(`[data-name="${how.thenScrollTo}"]`)
        : input;
      const r = target.getBoundingClientRect();
      // What's on screen, in page coordinates: from the top of the visual
      // viewport down to the keyboard.
      const visibleTop = vv.offsetTop;
      const visibleBottom = vv.offsetTop + (reports ? vv.height : keyboardTop);
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        visibleTop,
        visibleBottom,
        shifted,
        scrolledBy,
        typing: modalEl.classList.contains('cal-track-typing'),
      };
    },
    { field, how },
  );
  await ctx.close();
  return result;
}

/**
 * Nothing scrolled by itself, and the fields scroll far enough to bring the
 * field above the keyboard: scrolled all the way, its bottom is above the
 * keyboard (it may go on past the top; anywhere between is in view).
 * @param {Awaited<ReturnType<typeof tap>>} r
 */
function assertScrollable(r) {
  assert.equal(r.scrolledBy, 0, `the fields scrolled ${r.scrolledBy} px by themselves`);
  assert.ok(
    r.bottom <= r.visibleBottom,
    `scrolled all the way, field bottom at ${r.bottom}, keyboard at ${r.visibleBottom} ` +
      `(shifted ${r.shifted})`,
  );
}

describe(`Custom food on a phone (${process.env.OBSIDIAN_APP_CSS ? "Obsidian's CSS" : 'stand-in layout'})`, () => {
  test('the fields scroll, not the modal', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await ctx.newPage();
    await p.setContent(page);
    const layout = await p.evaluate(() => {
      const modal = document.querySelector('.modal');
      const content = document.querySelector('.modal-content');
      return {
        modalScrolls: modal.scrollHeight > modal.clientHeight,
        contentScrolls: content.scrollHeight > content.clientHeight,
        modalHeight: modal.getBoundingClientRect().height,
      };
    });
    await ctx.close();
    assert.deepEqual(layout, { modalScrolls: false, contentScrolls: true, modalHeight: 844 });
  });

  test('Fat: the keyboard covers it, the screen does not shift', async () => {
    assertScrollable(await tap('Fat (g)'));
  });

  test("Fat: the visual viewport doesn't report the keyboard", async () => {
    assertScrollable(await tap('Fat (g)', { viewportReportsKeyboard: false }));
  });

  test('Fat: iOS shifts the screen up to show it and leaves it there', async () => {
    const r = await tap('Fat (g)', { shift: 'stays' });
    assert.equal(r.scrolledBy, 0);
  });

  // Where the visual viewport reports the keyboard, the modal shrinks to sit
  // above it, so the fields can scroll Fat up even without the room.
  test('Fat: iOS shifts the screen up, then back after 0.5 s', async () => {
    assertScrollable(await tap('Fat (g)', { shift: 'back', shiftBackAfter: 500 }));
  });

  test('Fat: iOS shifts the screen up, then back after 0.9 s', async () => {
    assertScrollable(await tap('Fat (g)', { shift: 'back', shiftBackAfter: 900 }));
  });

  // Where it doesn't (Obsidian on iOS), only the room lets you scroll Fat up,
  // so it has to be there after iOS shifts the screen up and back.
  test("Fat: iOS shifts the screen up and back, the viewport doesn't report the keyboard", async () => {
    assertScrollable(
      await tap('Fat (g)', { shift: 'back', shiftBackAfter: 500, viewportReportsKeyboard: false }),
    );
  });

  // The bug from 2026-11-28: with Name focused there was no room, so where
  // the keyboard isn't reported you couldn't scroll down to Fat.
  test('Name focused: it does not move, and you can scroll down to Fat', async () => {
    for (const viewportReportsKeyboard of [false, true]) {
      const r = await tap('Name', { viewportReportsKeyboard, thenScrollTo: 'Fat (g)' });
      assertScrollable(r);
    }
  });
});
