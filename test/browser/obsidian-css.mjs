// Runs the keyboard tests against Obsidian's own CSS, to check the stand-in
// layout (obsidian-phone.css) still matches it. Downloads the current
// Obsidian release once into .cache/obsidian/ (not committed: Obsidian's
// files aren't ours to redistribute), takes app.css out of it, and runs
// keyboard.browser.test.js with OBSIDIAN_APP_CSS pointing at it.
//
//   npm run test:keyboard:obsidian

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const dir = new URL('../../.cache/obsidian/', import.meta.url);
mkdirSync(dir, { recursive: true });

const releases = await (
  await fetch(
    'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/desktop-releases.json',
  )
).json();
const css = new URL(`app-${releases.latestVersion}.css`, dir);

if (!existsSync(css)) {
  console.log(`Downloading Obsidian ${releases.latestVersion}…`);
  const res = await fetch(releases.downloadUrl);
  if (!res.ok) throw new Error(`${releases.downloadUrl}: HTTP ${res.status}`);
  writeFileSync(css, appCss(gunzipSync(Buffer.from(await res.arrayBuffer()))));
}

// An asar archive: a size, then a JSON index of the files, then their bytes.
/** @param {Buffer} asar */
function appCss(asar) {
  const headerSize = asar.readUInt32LE(4);
  const jsonSize = asar.readUInt32LE(12);
  const index = JSON.parse(asar.toString('utf8', 16, 16 + jsonSize));
  const file = index.files['app.css'];
  if (!file) throw new Error('No app.css in the Obsidian release');
  const start = 8 + headerSize + Number(file.offset);
  return asar.subarray(start, start + file.size);
}

console.log(`Testing with Obsidian ${releases.latestVersion}'s CSS`);
const run = spawnSync(process.execPath, ['--test', 'test/browser/keyboard.browser.test.js'], {
  stdio: 'inherit',
  env: { ...process.env, OBSIDIAN_APP_CSS: css.pathname },
});
process.exit(run.status ?? 1);
