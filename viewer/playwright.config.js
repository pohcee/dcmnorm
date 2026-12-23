const { defineConfig } = require("@playwright/test");

// DV_UITEST_WEBKIT=<ws url>: run the specs in WebKit (what iOS runs) through a Playwright server at that address, e.g.
// `npx playwright run-server` in a container on the host's network (the specs' pages are on a loopback port).
const WEBKIT = process.env.DV_UITEST_WEBKIT;

module.exports = defineConfig({
  testDir: "./test",
  testMatch: /.*\.spec\.js/,
  globalSetup: require.resolve("./test/ui/server.js"),
  outputDir: "./test/ui/artifacts/test-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 30000,
  expect: { timeout: 10000 },
  reporter: [["list"]],
  use: {
    browserName: WEBKIT ? "webkit" : "chromium",
    ...(WEBKIT ? { connectOptions: { wsEndpoint: WEBKIT } } : {}),
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
