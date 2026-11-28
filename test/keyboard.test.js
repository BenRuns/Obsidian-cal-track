import assert from 'node:assert/strict';
import test from 'node:test';
import { keyboardTop, scrollForField } from '../src/keyboard.js';

test('keyboardTop uses the visual viewport when it reports the keyboard', () => {
  assert.equal(keyboardTop({ innerHeight: 800, viewTop: 0, viewHeight: 450 }), 450);
});

test('keyboardTop assumes the bottom half when the viewport reports nothing (iOS)', () => {
  assert.equal(keyboardTop({ innerHeight: 800, viewTop: 0, viewHeight: 800 }), 400);
});

test('a field already above the keyboard is not scrolled', () => {
  // The search box at the top of Look up food.
  assert.equal(
    scrollForField({ fieldTop: 110, fieldBottom: 150, areaTop: 60, viewTop: 0, keyboardTop: 400 }),
    0,
  );
});

test('a field under the keyboard is brought near the top of the area', () => {
  assert.equal(
    scrollForField({ fieldTop: 600, fieldBottom: 640, areaTop: 60, viewTop: 0, keyboardTop: 400 }),
    600 - 60 - 48,
  );
});

test('an area that starts above the screen does not make the scroll overshoot', () => {
  // Measured from the area's top (-200) this would scroll 752 px and push the
  // field off the top of the screen; from the screen's top it stays in view.
  assert.equal(
    scrollForField({
      fieldTop: 600,
      fieldBottom: 640,
      areaTop: -200,
      viewTop: 0,
      keyboardTop: 400,
    }),
    600 - 0 - 48,
  );
});

test('a field at the keyboard edge but already near the top of the area is not scrolled', () => {
  // On a short screen the area itself starts just above the keyboard.
  assert.equal(
    scrollForField({ fieldTop: 380, fieldBottom: 420, areaTop: 360, viewTop: 0, keyboardTop: 400 }),
    0,
  );
});

test('a field scrolled off the top is brought back', () => {
  // The search box after iOS scrolled the modal's content as the keyboard opened.
  assert.equal(
    scrollForField({ fieldTop: -40, fieldBottom: 0, areaTop: 60, viewTop: 0, keyboardTop: 400 }),
    -40 - 60 - 48,
  );
});
