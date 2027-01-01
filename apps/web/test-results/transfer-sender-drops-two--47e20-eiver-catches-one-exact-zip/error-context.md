# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: transfer.spec.ts >> sender drops two files, receiver catches one exact zip
- Location: e2e/transfer.spec.ts:9:1

# Error details

```
Error: page.setInputFiles: Target page, context or browser has been closed
Browser logs:

<launching> /home/appuser/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell --disable-field-trial-config --disable-background-networking --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-back-forward-cache --disable-breakpad --disable-component-extensions-with-background-pages --disable-component-update --no-default-browser-check --disable-default-apps --disable-dev-shm-usage --disable-edgeupdater --disable-extensions --disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,SuppressFullscreenFromUnfocusedView,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion --enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies --allow-pre-commit-input --disable-hang-monitor --disable-ipc-flooding-protection --disable-popup-blocking --disable-prompt-on-repost --disable-renderer-backgrounding --disable-updater-scheduler --force-color-profile=srgb --metrics-recording-only --optimization-guide-performance-class=8 --no-first-run --password-store=basic --use-mock-keychain --no-service-autorun --disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings --enable-unsafe-swiftshader --edge-skip-compat-layer-relaunch --disable-stack-profiler --disable-infobars --disable-sync --do-not-de-elevate --headless --hide-scrollbars --mute-audio --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4 --no-sandbox --autoplay-policy=no-user-gesture-required --user-data-dir=/tmp/playwright_chromiumdev_profile-9ER7ek --remote-debugging-pipe --no-startup-window
<launched> pid=11120
[pid=11120][err] [0101/220015.573158:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory
[pid=11120][err] [0101/220015.593208:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
[pid=11120][err] [0101/220015.599413:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory
[pid=11120][err] [0101/220015.599547:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory
[pid=11120][err] [0101/220015.603225:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
[pid=11120][err] [0101/220015.603262:WARNING:dbus/object_proxy.cc:439] Failed to connect to NameOwnerChanged signal for object: /org/freedesktop/portal/desktop
[pid=11120][err] [0101/220015.603379:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
[pid=11120][err] [0101/220015.603389:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
[pid=11120][err] Fontconfig error: Cannot load default config file: File not found
[pid=11120][err] [0101/220015.635326:ERROR:dbus/object_proxy.cc:572] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: 
[pid=11120][err] [0101/220015.635776:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
[pid=11120][err] [0101/220015.638784:WARNING:device/bluetooth/dbus/bluez_dbus_manager.cc:209] Floss manager service not available, cannot set Floss enable/disable.
[pid=11120][err] [0101/220015.663044:ERROR:dbus/object_proxy.cc:572] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: 
[pid=11120][err] [0101/220015.665731:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:331] Failed to adjust OOM score of renderer with pid 11149: Permission denied (13)
[pid=11120][err] [0101/220015.759384:WARNING:media/gpu/vaapi/vaapi_wrapper.cc:1752] drmGetDevices2() has not found any devices
[pid=11120][err] [0101/220015.788503:WARNING:sandbox/policy/linux/sandbox_linux.cc:406] InitializeSandbox() called with multiple threads in process gpu-process.
[pid=11120][err] [0101/220015.818963:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:331] Failed to adjust OOM score of renderer with pid 11167: Permission denied (13)
[pid=11120][err] [0101/220015.960580:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:331] Failed to adjust OOM score of renderer with pid 11189: Permission denied (13)
[pid=11120][err] [0101/220016.133598:ERROR:third_party/blink/renderer/platform/fonts/font_fallback_list.cc:167] Last resort fallback font is not available: family="ui-sans-serif", generic=, size=28
[pid=11120][err] [0101/220016.140652:FATAL:third_party/skia/src/ports/SkFontMgr_FontConfigInterface.cpp:163] Not implemented.
Call log:
  - waiting for locator('input[type=file]')

```

# Test source

```ts
  1  | // π2π e2e test rig — two headless Chromium contexts, one room, real WebRTC.
  2  | // Runs against local `wrangler dev` (8787) + `vite preview` (5174).
  3  | // This closes the "never tested in real browsers" verification gap.
  4  | 
  5  | import { test, expect } from '@playwright/test';
  6  | import { unzipSync } from 'fflate';
  7  | import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
  8  | 
  9  | test('sender drops two files, receiver catches one exact zip', async ({ browser }) => {
  10 |   // two independent browser contexts = two peers
  11 |   const sender = await browser.newContext();
  12 |   const receiver = await browser.newContext({ acceptDownloads: true });
  13 |   const sPage = await sender.newPage();
  14 |   const rPage = await receiver.newPage();
  15 | 
  16 |   // make the test files: compressible text + incompressible random
  17 |   mkdirSync('/tmp/pi2pi-e2e', { recursive: true });
  18 |   const text = Buffer.from('pi2pi e2e — '.repeat(20_000));
  19 |   const rand = Buffer.alloc(120 * 1024);
  20 |   for (let i = 0; i < rand.length; i += 4096) {
  21 |     rand.subarray(i, Math.min(i + 4096, rand.length)).fill(Math.floor(Math.random() * 256));
  22 |   }
  23 |   writeFileSync('/tmp/pi2pi-e2e/notes.txt', text);
  24 |   writeFileSync('/tmp/pi2pi-e2e/data.bin', rand);
  25 | 
  26 |   // ---- sender side ----
  27 |   await sPage.goto('http://localhost:5199/');
> 28 |   await sPage.setInputFiles('input[type=file]', [
     |   ^ Error: page.setInputFiles: Target page, context or browser has been closed
  29 |     '/tmp/pi2pi-e2e/notes.txt',
  30 |     '/tmp/pi2pi-e2e/data.bin',
  31 |   ]);
  32 |   await expect(sPage.locator('.file .name')).toHaveCount(2);
  33 |   await sPage.click('button:has-text("Arm link")');
  34 | 
  35 |   // link appears once arming (chunk+hash) finishes
  36 |   await sPage.waitForSelector('.link', { timeout: 30_000 });
  37 |   const link = (await sPage.locator('.link').textContent()) ?? '';
  38 |   const url = link.replace(/\s*\(click to copy\)\s*$/, '').trim();
  39 |   expect(url).toMatch(/\/r\/[A-Za-z0-9]{12,}#k=.+&m=.+/);
  40 | 
  41 |   // ---- receiver side (?test forces memory mode — no save picker) ----
  42 |   const [rCode, frag] = url.split('#');
  43 |   const downloadPromise = rPage.waitForEvent('download', { timeout: 120_000 });
  44 |   await rPage.goto(`${rCode}?test#${frag}`);
  45 |   await rPage.click('button:has-text("Catch the file")');
  46 | 
  47 |   const download = await downloadPromise;
  48 |   expect(download.suggestedFilename()).toBe('pi2pi-drop.zip');
  49 |   const zipPath = '/tmp/pi2pi-e2e/caught.zip';
  50 |   await download.saveAs(zipPath);
  51 | 
  52 |   // ---- verify the caught zip is byte-exact vs the originals ----
  53 |   const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
  54 |   expect(Object.keys(entries).sort()).toEqual(['data.bin', 'notes.txt']);
  55 |   const caughtNotes = Buffer.from(entries['notes.txt']);
  56 |   const caughtData = Buffer.from(entries['data.bin']);
  57 |   expect(caughtNotes.equals(text)).toBe(true);
  58 |   expect(caughtData.equals(rand)).toBe(true);
  59 | 
  60 |   // receiver shows the merkle-verified success state
  61 |   await expect(rPage.locator('.ok')).toContainText('Caught', { timeout: 10_000 });
  62 | 
  63 |   await sender.close();
  64 |   await receiver.close();
  65 | });
  66 | 
```