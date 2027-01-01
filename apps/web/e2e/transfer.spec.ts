// π2π e2e test rig — two headless Chromium contexts, one room, real WebRTC.
// Runs against local `wrangler dev` (8787) + `vite preview` (5174).
// This closes the "never tested in real browsers" verification gap.

import { test, expect } from '@playwright/test';
import { unzipSync } from 'fflate';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';

test('sender drops two files, receiver catches one exact zip', async ({ browser }) => {
  // two independent browser contexts = two peers
  const sender = await browser.newContext();
  const receiver = await browser.newContext({ acceptDownloads: true });
  const sPage = await sender.newPage();
  const rPage = await receiver.newPage();

  // make the test files: compressible text + incompressible random
  mkdirSync('/tmp/pi2pi-e2e', { recursive: true });
  const text = Buffer.from('pi2pi e2e — '.repeat(20_000));
  const rand = Buffer.alloc(120 * 1024);
  for (let i = 0; i < rand.length; i += 4096) {
    rand.subarray(i, Math.min(i + 4096, rand.length)).fill(Math.floor(Math.random() * 256));
  }
  writeFileSync('/tmp/pi2pi-e2e/notes.txt', text);
  writeFileSync('/tmp/pi2pi-e2e/data.bin', rand);

  // ---- sender side ----
  await sPage.goto('http://localhost:5199/');
  await sPage.setInputFiles('input[type=file]', [
    '/tmp/pi2pi-e2e/notes.txt',
    '/tmp/pi2pi-e2e/data.bin',
  ]);
  await expect(sPage.locator('.file .name')).toHaveCount(2);
  await sPage.click('button:has-text("Arm link")');

  // link appears once arming (chunk+hash) finishes
  await sPage.waitForSelector('.link', { timeout: 30_000 });
  const link = (await sPage.locator('.link').textContent()) ?? '';
  const url = link.replace(/\s*\(click to copy\)\s*$/, '').trim();
  expect(url).toMatch(/\/r\/[A-Za-z0-9]{12,}#k=.+&m=.+/);

  // ---- receiver side (?test forces memory mode — no save picker) ----
  const [rCode, frag] = url.split('#');
  const downloadPromise = rPage.waitForEvent('download', { timeout: 120_000 });
  await rPage.goto(`${rCode}?test#${frag}`);
  await rPage.click('button:has-text("Catch the file")');

  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('pi2pi-drop.zip');
  const zipPath = '/tmp/pi2pi-e2e/caught.zip';
  await download.saveAs(zipPath);

  // ---- verify the caught zip is byte-exact vs the originals ----
  const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
  expect(Object.keys(entries).sort()).toEqual(['data.bin', 'notes.txt']);
  const caughtNotes = Buffer.from(entries['notes.txt']);
  const caughtData = Buffer.from(entries['data.bin']);
  expect(caughtNotes.equals(text)).toBe(true);
  expect(caughtData.equals(rand)).toBe(true);

  // receiver shows the merkle-verified success state
  await expect(rPage.locator('.ok')).toContainText('Caught', { timeout: 10_000 });

  await sender.close();
  await receiver.close();
});
