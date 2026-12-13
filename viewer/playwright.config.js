const { defineConfig } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "./test/ui",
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
    browserName: "chromium",
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
