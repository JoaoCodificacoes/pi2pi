import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 180_000,
  retries: 0,
  workers: 1,
  use: {
    headless: true,
    // WebRTC between two contexts on one host uses host candidates;
    // real network egress isn't needed, but allow it if present
    launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] },
  },
  reporter: [['list']],
});
