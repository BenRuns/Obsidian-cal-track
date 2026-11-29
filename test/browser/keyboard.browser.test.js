// Keeping a focused field above the phone keyboard, in a real browser.
//
// Builds the Custom food modal's DOM with the plugin's styles.css and a
// stand-in for Obsidian's phone layout (obsidian-phone.css), runs the
// plugin's own fitAboveKeyboard (src/keyboard.js), and plays out what iOS
// does when you tap a field: the keyboard comes up over the bottom of the
// screen and, where the modal can't scroll the field into view, iOS shifts
// the screen up and later back. The visual viewport is a fake the test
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
 * @param {{ shift?: 'none' | 'stays' | 'back', shiftBackAfter?: number, viewportReportsKeyboard?: boolean, tapAfter?: number, arrow?: boolean }} how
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
      // Every frame: where the field is on screen, to count how many times
      // it changes direction (jitter).
      const trace = [];
      let tracing = true;
      const sample = () => {
        trace.push(Math.round(input.getBoundingClientRect().top - vv.offsetTop));
        if (tracing) requestAnimationFrame(sample);
      };
      let scrollCalls = 0;
      const realScrollTo = Element.prototype.scrollTo;
      Element.prototype.scrollTo = function (...args) {
        scrollCalls++;
        return realScrollTo.apply(this, args);
      };
      CalTrackKeyboard.fitAboveKeyboard({
        containerEl: document.querySelector('.modal-container'),
        modalEl,
      });
      // iPhone keyboard with the number pad and its bar: about 40% of the screen.
      const keyboardHeight = Math.round(innerHeight * 0.4);
      const keyboardTop = innerHeight - keyboardHeight;

      // The modal has been open a moment (tapAfter: 0 is a field focused as
      // the modal opens, like a portion's amount). You scroll the list down to
      // reach the field (all the way, for the last ones), then tap it.
      await sleep(how.tapAfter ?? 800);
      content.scrollTop = input.getBoundingClientRect().bottom > innerHeight / 2 ? 1e6 : 0;
      requestAnimationFrame(sample);
      await sleep(50);
      // A finger lifted off the field (arrow: true is the ∨ button above the
      // keyboard instead, which only moves focus).
      if (!how.arrow) {
        const box = input.getBoundingClientRect();
        const at = { clientX: box.left + 10, clientY: box.top + 10, bubbles: true };
        input.dispatchEvent(new PointerEvent('pointerdown', at));
        input.dispatchEvent(new PointerEvent('pointerup', at));
      }
      input.focus({ preventScroll: true });
      await sleep(60);
      document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
      const reports = how.viewportReportsKeyboard ?? true;
      if (reports) vv.height = keyboardTop;
      let shifted = 0;
      if (how.shift && how.shift !== 'none') {
        // If the keyboard would cover the field, iOS shifts the whole screen
        // up to show it (never more than the keyboard's height). On a phone
        // it does this even when the fields could scroll instead.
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
      tracing = false;
      // Moves of 2 px or more, and how often the direction flips.
      const moves = [];
      for (let i = 1; i < trace.length; i++) {
        const d = trace[i] - trace[i - 1];
        if (Math.abs(d) >= 2) moves.push(Math.sign(d));
      }
      let reversals = 0;
      for (let i = 1; i < moves.length; i++) if (moves[i] !== moves[i - 1]) reversals++;

      const r = input.getBoundingClientRect();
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
        scrollTop: Math.round(content.scrollTop),
        typing: modalEl.classList.contains('cal-track-typing'),
        scrollCalls,
        reversals,
        trace: trace.filter((v, i) => i === 0 || v !== trace[i - 1]).join(' '),
      };
    },
    { field, how },
  );
  await ctx.close();
  return result;
}

/** @param {Awaited<ReturnType<typeof tap>>} r */
function assertVisible(r) {
  assert.ok(
    r.top >= r.visibleTop && r.bottom <= r.visibleBottom,
    `field at ${r.top}–${r.bottom}, visible ${r.visibleTop}–${r.visibleBottom} ` +
      `(shifted ${r.shifted}, scrolled ${r.scrollTop})`,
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
    assertVisible(await tap('Fat (g)'));
  });

  test("Fat: the visual viewport doesn't report the keyboard", async () => {
    assertVisible(await tap('Fat (g)', { viewportReportsKeyboard: false }));
  });

  test('Fat: iOS shifts the screen up to show it and leaves it there', async () => {
    assertVisible(await tap('Fat (g)', { shift: 'stays' }));
  });

  // The bug from 2026-11-28: the check 300 ms after focus saw Fat on the
  // shifted screen and did nothing; when iOS shifted back, Fat was under the
  // keyboard.
  test('Fat: iOS shifts the screen up, then back after 0.5 s', async () => {
    assertVisible(await tap('Fat (g)', { shift: 'back', shiftBackAfter: 500 }));
  });

  test('Fat: iOS shifts the screen up, then back after 0.9 s', async () => {
    assertVisible(await tap('Fat (g)', { shift: 'back', shiftBackAfter: 900 }));
  });

  // The jitter from 2026-11-28: iOS shifted the screen up, then back, so Fat
  // went up, dropped under the keyboard, and was scrolled up again.
  test('Fat moves up once: no jitter, no screen shift', async () => {
    for (const how of [{ shift: 'back' }, { shift: 'stays' }, {}, { shift: 'back', arrow: true }]) {
      const r = await tap('Fat (g)', /** @type {any} */ (how));
      assertVisible(r);
      assert.equal(
        r.reversals,
        0,
        `${JSON.stringify(how)}: changed direction ${r.reversals} times: ${r.trace}`,
      );
      assert.equal(r.shifted, 0, `${JSON.stringify(how)}: iOS shifted the screen ${r.shifted} px`);
    }
  });

  test('Fat focused as the modal opens still ends up visible', async () => {
    assertVisible(await tap('Fat (g)', { shift: 'back', tapAfter: 0 }));
  });

  test('Name, clear of the keyboard, gets no room and does not move', async () => {
    const r = await tap('Name');
    assertVisible(r);
    assert.equal(r.typing, false);
    assert.equal(r.scrollTop, 0);
  });
});
