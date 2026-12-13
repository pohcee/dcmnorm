// Test fixtures shared by every spec. `consoleErrors` (automatic) fails a test on any console error or uncaught page
// error that the test did not allow with consoleErrors.allow(/regex/), and on any request (page, worker, iframe) whose
// origin is not the static server's (DV_UITEST_WEB): the viewer makes no network request of its own.
const { test: base, expect } = require("@playwright/test");

const test = base.extend({
  consoleErrors: [
    async ({ context }, use, testInfo) => {
      const origin = new URL(process.env.DV_UITEST_WEB).origin;
      const errors = [];
      const allowed = [];
      const outside = [];
      const watch = (page) => {
        page.on("console", (msg) => {
          if (msg.type() !== "error") return;
          const loc = msg.location();
          errors.push(`${msg.text()}${loc && loc.url ? ` (${loc.url}:${loc.lineNumber})` : ""} [page ${page.url()}]`);
        });
        page.on("pageerror", (err) => errors.push(`uncaught: ${err.stack || err.message} [page ${page.url()}]`));
      };
      context.pages().forEach(watch);
      context.on("page", watch);
      context.on("request", (r) => {
        const url = r.url();
        if (/^(data|blob|about):/.test(url)) return;
        if (new URL(url).origin !== origin) outside.push(url);
      });
      await use({
        allow: (re) => allowed.push(re),
        get all() {
          return errors.slice();
        },
      });
      const unexpected = errors.filter((e) => !allowed.some((re) => re.test(e)));
      if (errors.length) await testInfo.attach("console-errors.txt", { body: errors.join("\n"), contentType: "text/plain" });
      expect(outside, "requests outside the static origin").toEqual([]);
      expect(unexpected, "unexpected console errors").toEqual([]);
    },
    { auto: true },
  ],
});

module.exports = { test, expect };
