import assert from 'node:assert/strict';
import test from 'node:test';
import { keyboardTop } from '../src/keyboard.js';

test('keyboardTop uses the visual viewport when it reports the keyboard', () => {
  assert.equal(keyboardTop({ innerHeight: 800, viewTop: 0, viewHeight: 450 }), 450);
});

test('keyboardTop assumes the bottom half when the viewport reports nothing (iOS)', () => {
  assert.equal(keyboardTop({ innerHeight: 800, viewTop: 0, viewHeight: 800 }), 400);
});
