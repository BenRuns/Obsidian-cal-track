# Handoff: Look up food search box on phones

Note from a cloud Claude Code session for the session on Ben's computer.
**Delete this file before merging.**

## The bug

On a phone, the Look up food search box disappears: the list of foods is
visible but the search box isn't (screenshot showed no keyboard, list
scrolled down).

## What this branch has now

1. `8021841` (Ben's): when a field is tapped, only adds the 60vh of room
   below the content for a field the keyboard will cover, measures scrolling
   from the top of the visible screen, and ~700 ms after focus scrolls back a
   field that went off the top. Logic in `src/keyboard.js`, tests in
   `test/keyboard.test.js`. Covers the search box being pushed away **as the
   keyboard opens**.
2. `bcf8c79` (cloud session): on phones, only the results list scrolls in
   Look up food; the header, search fields and status stay put. The modal
   gets class `cal-track-search-modal` (`src/main.js`, `onOpen`), and the
   layout is the last block of `styles.css`. Covers the search box scrolling
   away **when you scroll the results** (the screenshot case). Also adds the
   CHANGELOG line.

The two don't conflict. With 2, the search box isn't inside a scrolling
area, so `bringIntoView` falls back to the modal, which no longer scrolls;
and `padding-bottom: 0` overrides the typing room for this modal only.

## Checked in the cloud

- `npm test` passes (121 tests on `8021841`), lint and build pass.
- In a phone-sized browser mock of the modal: on `8021841` alone,
  scrolling the list 600px left the search box 482px above the screen; with
  `bcf8c79`, the box stays put and only the list scrolls.
- **Not tried on a real phone.** Obsidian's real modal DOM/CSS wasn't
  available, only a mock.

## To do

- [ ] Run `npm test`, `npm run lint`, `npm run lint:obsidian`, `npm run build`.
- [ ] Try on iPhone: open Look up food, scroll the list (search stays);
      tap search with the list scrolled (search stays, keyboard opens);
      search, scroll results, search again.
- [ ] Check other Cal Track modals (Portion, Custom food, Combo) still keep
      their fields above the keyboard: they still use the one-scrolling-area
      layout and the typing room.
- [ ] Minor: test "a field already near the top of the area is not scrolled
      further" uses a field entirely below `keyboardTop` (420–460 vs 400), so
      it asserts a field stays under the keyboard. Unrealistic setup, but
      rename it or change the numbers.
- [ ] Delete this file, then open the PR.
