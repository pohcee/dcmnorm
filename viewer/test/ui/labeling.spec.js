const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// Labeling (docs/viewer.md "Labeling") in the page of examples/labeling/, and the parts of the viewer it stands on: marks of an
// extension's own, a tool for them, and small pictures. The task, the work and the model's answers are node-tested
// (test/labeling.test.js, test/model.test.js).

const KEPT = "dcmnorm-labeling-demo";
// Beside a built site it is the demo as it is published: node scripts/build-site.mjs --page examples/labeling/index.html --out <site>/labeling
const DEMO = () => `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_SITE ? "" : "examples/"}labeling/`;
const kept = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), KEPT);
const first = async (page) => (await kept(page))?.items[0];
const press = (page, name) => page.getByRole("button", { name }).click();

async function openDemo(page) {
  await page.goto(DEMO());
  await expect(page.getByText("Image 1 of 10")).toBeVisible({ timeout: 40000 });
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
}
async function draw(page, from, to) {
  const box = await page.locator("#viewer .viewport-area").first().boundingBox();
  await page.mouse.move(box.x + from[0], box.y + from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 5 });
  await page.mouse.up();
}

test.describe("the demo", () => {
  test("the viewer is the simplified one: one pane, no measuring tools, saving or reports", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (m) => /config\.|switched off/.test(m.text()) && errors.push(m.text()));
    await openDemo(page);
    await expect(page.locator("#viewer .viewport-pane")).toHaveCount(1);
    for (const id of ["#local-btn-open", "#dv-save-group", "#btn-measure", "#btn-mpr"]) {
      const part = page.locator(`#viewer ${id}`);
      if (await part.count()) await expect(part).toBeHidden();
    }
    await page.keyboard.press("m"); // the viewer's length tool
    await draw(page, [250, 250], [320, 300]);
    expect(await page.evaluate(() => globalThis.DV.studyStore.getMeasurementStore().list({}).length)).toBe(0);
    expect(errors).toEqual([]);
  });

  test("a reader draws, answers and goes on; it is kept, and there again after a reload, at the first image left", async ({ page }) => {
    await openDemo(page);
    await press(page, "Done, next");
    await expect(page.getByRole("alert")).toHaveText("Answer: How is the image?");
    await page.keyboard.press("1");
    await expect(page.getByRole("button", { name: /^Round spot/ }).first()).toHaveAttribute("aria-pressed", "true");
    await draw(page, [300, 300], [360, 350]);
    await expect(page.getByRole("button", { name: "Delete Round spot 1" })).toBeVisible();
    await page.getByLabel("Limited").check();
    await page.getByLabel("What is wrong with it?").pressSequentially("n1 dark"); // keys of the viewer's and the panel's, typed
    await expect(page.getByLabel("What is wrong with it?")).toHaveValue("n1 dark");
    await press(page, "Done, next");
    await expect(page.getByText("Image 2 of 10")).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const item = await first(page);
    expect(item.status).toBe("done");
    expect(item.answers.reason.value).toBe("n1 dark");
    expect(item.labels).toHaveLength(1);
    expect(item.labels[0]).toMatchObject({ label: "spot", type: "ellipse", source: "reader", state: "accepted", columns: 512, rows: 512 });

    await page.reload();
    await expect(page.getByText("Image 2 of 10")).toBeVisible({ timeout: 40000 });
    await press(page, "Back");
    await expect(page.getByRole("button", { name: "Delete Round spot 1" })).toBeVisible();
    await expect(page.getByLabel("What is wrong with it?")).toHaveValue("n1 dark");
    // Moved on the image: the same label with other points. Then deleted there.
    const box = await page.locator("#viewer .viewport-area").first().boundingBox();
    await page.getByRole("button", { name: /^Round spot 1/ }).click();
    await page.mouse.click(box.x + 330, box.y + 300);
    await draw(page, [330, 300], [330, 330]);
    await expect.poll(async () => JSON.stringify((await first(page)).labels[0].points)).not.toBe(JSON.stringify(item.labels[0].points));
    expect((await first(page)).labels[0].id).toBe(item.labels[0].id);
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await first(page)).labels.length).toBe(0);
  });

  test("a model suggests for all; the reader accepts, rejects and submits", async ({ page }) => {
    await openDemo(page);
    await press(page, "Suggest for all 10 left");
    await expect(page.getByText(/labels suggested\./)).toBeVisible({ timeout: 30000 });
    await expect(page.getByText("10 answers suggested.")).toBeVisible();
    await press(page, "Done, next");
    await expect(page.getByRole("alert")).toHaveText(/Accept or reject \d suggestions?\./);
    const names = page.getByRole("button", { name: /^Reject Round spot/ });
    const count = await names.count();
    expect(count).toBeGreaterThan(0);
    await names.first().click();
    await expect(names).toHaveCount(count - 1);
    for (let n = 0; n < 10; n += 1) {
      await expect(page.getByText(`Image ${n + 1} of 10`)).toBeVisible();
      await page.keyboard.press("y");
      await page.keyboard.press("n");
    }
    await expect(page.getByText("Everything is done. Look it over and submit it.")).toBeVisible();
    await press(page, "Submit");
    await expect(page.getByText("Submitted. Thank you.")).toBeVisible();
    const result = JSON.parse(await page.locator("#json").textContent());
    expect(result.progress).toEqual({ total: 10, done: 10, skipped: 0, todo: 0 });
    expect(result.items[0].labels.filter((l) => l.state === "rejected")).toHaveLength(1);
    expect(result.items.flatMap((i) => i.labels).every((l) => l.source === "model" && l.by === "Demo spot finder" && l.state !== "suggested")).toBe(true);
  });

  // docs/viewer.md "Masks in a task": what a model found on a small picture, corrected with the brush on the image itself.
  test("a mask that the model suggests is accepted, corrected with the brush and the eraser, and is in the result", async ({ page }) => {
    await openDemo(page);
    await press(page, "Only this one");
    await expect(page.getByRole("button", { name: "Accept Dark area 1" })).toBeVisible({ timeout: 30000 });
    const area = async () => (await first(page))?.labels.find((l) => l.label === "area");
    const inside = (mask) => mask.counts.reduce((n, run, i) => n + (i % 2 ? run : 0), 0);
    await expect.poll(async () => (await area())?.state).toBe("suggested");
    const given = await area();
    expect(given).toMatchObject({ type: "mask", source: "model", by: "Demo spot finder", columns: 512, rows: 512, frame: 1, mask: { size: [512, 512], encoding: "rle", order: "rows" } });
    expect(given.points).toBeUndefined();
    expect(given.edited).toBeUndefined();
    expect(inside(given.mask)).toBeGreaterThan(512 * 512 * 0.1);
    await press(page, "Accept Dark area 1");
    await expect.poll(async () => (await area()).state).toBe("accepted");
    expect((await area()).edited).toBeUndefined(); // looked at, and left as it was

    await page.getByRole("button", { name: /^Dark area/ }).first().click();
    await expect(page.getByRole("button", { name: "Brush", exact: true })).toHaveAttribute("aria-pressed", "true");
    const middle = await page.evaluate(() => {
      const box = document.querySelector("#viewer .viewport-area").getBoundingClientRect();
      return [box.width / 2, box.height / 2];
    });
    await draw(page, middle, [middle[0] + 40, middle[1]]); // the heart, which the model has left out
    await expect.poll(async () => inside((await area()).mask)).toBeGreaterThan(inside(given.mask));
    expect(await area()).toMatchObject({ id: given.id, state: "accepted", source: "model", edited: true });
    const painted = inside((await area()).mask);
    await page.keyboard.press("e"); // the eraser, of the same label
    await expect(page.getByRole("button", { name: "Eraser", exact: true })).toHaveAttribute("aria-pressed", "true");
    await draw(page, middle, [middle[0] + 10, middle[1]]);
    await expect.poll(async () => inside((await area()).mask)).toBeLessThan(painted);

    // Kept by the page alone: no work of the viewer's that is unsaved, and there again after a reload.
    const { mask } = await area();
    expect(await page.evaluate(() => globalThis.DV.segmentations.all().map((r) => r.model.isKeptElsewhere))).toEqual([true]);
    await page.getByLabel("Good").check();
    await press(page, "Reject Round spot 1");
    await page.keyboard.press("y");
    await page.keyboard.press("n");
    await expect(page.getByText("Image 2 of 10")).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Image 2 of 10")).toBeVisible({ timeout: 40000 });
    expect((await area()).mask).toEqual(mask);
    await press(page, "Back");
    await press(page, "Delete Dark area 1");
    await expect.poll(async () => (await area()).state).toBe("rejected");
    await expect.poll(() => page.evaluate(() => globalThis.DV.segmentations.all()[0].model.maskOf(1, 0)?.some((v) => v) ?? false)).toBe(false);
  });

  test("the reader's own server gets pictures and instructions and no identifier; its places are put on the image", async ({ page }) => {
    const bodies = [];
    await page.route("**/label", async (route) => {
      const request = route.request().postDataJSON();
      bodies.push(request);
      const images = request.images.map(({ id, width, height }) => ({ id, labels: [{ label: "spot", box: [width / 4, height / 4, width / 2, height / 2], confidence: 0.9 }], answers: { quality: "good" } }));
      await route.fulfill({ json: { images } });
    });
    await openDemo(page);
    await page.locator("#model").selectOption("server");
    await page.locator("#url").fill(`${process.env.DV_UITEST_WEB}/label`);
    await press(page, "Only this one");
    await expect(page.getByText("1 label suggested.")).toBeVisible();
    expect(bodies).toHaveLength(1);
    const [{ images, instructions }] = bodies;
    expect(images).toHaveLength(1);
    expect([images[0].width, images[0].height, images[0].mime]).toEqual([256, 256, "image/jpeg"]);
    expect(Buffer.from(images[0].data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(instructions).toContain("Mark every bright, round spot");
    expect(JSON.stringify({ ...bodies[0], images: null })).not.toMatch(/1\.2\.826|DEMO|NOBODY/);
    await expect.poll(async () => (await first(page))?.labels.map((l) => l.points)).toEqual([[[128, 128], [256, 256]]]);
  });

  test("a server that fails is said, and nothing else is lost", async ({ page, consoleErrors }) => {
    consoleErrors.allow(/status of 401/);
    await page.route("**/label", (route) => route.fulfill({ status: 401, body: "" }));
    await openDemo(page);
    await page.locator("#model").selectOption("server");
    await page.locator("#url").fill(`${process.env.DV_UITEST_WEB}/label`);
    await press(page, "Only this one");
    await expect(page.getByRole("alert")).toContainText("1 image failed: the model's server answered 401");
    await expect(page.getByRole("button", { name: "Suggest for all 10 left" })).toBeEnabled();
  });
});

// The parts an extension gets, over the synthetic study of patient A.
test.describe("an extension's own marks, tool and pictures", () => {
  const open = async (page, options = {}) => {
    await hostPage(page);
    await page.evaluate(async (given) => {
      const extensions = [{ id: "host.x", activate: ({ session }) => void (window.__x = session) }];
      await window.__host.open({ studyUid: "1.2.826.0.1.3680043.10.1512.1", extensions, ...given });
      window.__image = () => window.__x.view.state();
    }, options);
    await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
    await expect.poll(() => page.evaluate(() => !!window.__image()?.sop)).toBe(true);
  };

  test("a mark is there, is changed and goes; it is no unsaved work, and another extension's is left alone", async ({ page }) => {
    await open(page);
    const got = await page.evaluate(() => {
      const { sop } = window.__image();
      const { annotations } = window.__x;
      const id = annotations.add({ type: "rect", sop, points: [[2, 3], [8, 9]], label: { name: "Here", color: "#ff0000" } });
      const added = annotations.list().find((a) => a.id === id);
      const isChanged = annotations.update(id, { points: [[1, 1], [5, 5]], label: { name: "There" } });
      const now = annotations.list().find((a) => a.id === id);
      return {
        added, now, isChanged, elsewhere: annotations.add({ type: "rect", sop: "1.2.3", points: [[1, 1], [2, 2]] }), other: annotations.update("nothing", {}),
        unsaved: window.__host.session.unsaved(), isGone: annotations.remove(id) && annotations.list().length === 0,
      };
    });
    expect(got.added).toMatchObject({ type: "rect", extension: "host.x", made: [[2, 3], [8, 9]], label: { name: "Here", color: "#ff0000" } });
    expect(got.now).toMatchObject({ made: [[1, 1], [5, 5]], label: { name: "There" } });
    expect([got.isChanged, got.elsewhere, got.other, got.unsaved, got.isGone]).toEqual([true, null, false, false, true]);
  });

  test("its tool draws with its label until the reader takes another", async ({ page }) => {
    await open(page);
    expect(await page.evaluate(() => window.__x.tools.use("ellipse", { label: { id: "a", name: "A" } }))).toBe(true);
    await draw(page, [200, 200], [260, 250]);
    const mine = () => page.evaluate(() => window.__x.annotations.list().map((a) => [a.type, a.extension, a.label && a.label.id]));
    await expect.poll(mine).toEqual([["ellipse", "host.x", "a"]]);
    expect(await page.evaluate(() => window.__x.tools.current())).toEqual({ tool: "measure-ellipse", extension: "host.x", label: { id: "a", name: "A" } });
    await page.keyboard.press("e"); // the viewer's own ellipse
    await page.waitForTimeout(50);
    expect((await page.evaluate(() => window.__x.tools.current())).extension).toBeUndefined();
  });

  test("a picture is as small as asked, in the image's proportions, and none is given without allow.exportImage", async ({ page }) => {
    await open(page);
    const ask = () => page.evaluate(async () => {
      const list = window.__x.images.list();
      const of = list.find((i) => i.modality === "CT" && i.here);
      const got = await window.__x.images.render({ sop: of.sop }, { maxSize: 100, format: "png" });
      return got && { ...got, blob: got.blob.type, of: [of.columns, of.rows], burnedIn: of.burnedIn };
    });
    const got = await ask();
    expect(got.blob).toBe("image/png");
    expect([got.columns, got.rows]).toEqual(got.of);
    expect(got.width / got.height).toBeCloseTo(got.columns / got.rows, 1);
    expect(Math.max(got.width, got.height)).toBeLessThanOrEqual(100);
    expect(got.burnedIn).toBe(null);
    expect(await page.evaluate(() => window.__x.images.render({ sop: "1.2.3" }))).toBe(null);
    await page.evaluate(() => window.__host.session.configure({ allow: { exportImage: false } }));
    expect(await ask()).toBe(null);
  });
});

// labeling() in a page of the host's own, over the synthetic study of patient A: `given` is run in the page and gives its options.
test.describe("a host's own task", () => {
  test.skip(!!process.env.DV_UITEST_SITE, "src/labeling is not a part of the built viewer");
  const STUDY = "1.2.826.0.1.3680043.10.1512.1";
  const TASK = { id: "t", title: "Look", labels: [{ id: "a", name: "Alpha" }], questions: [{ id: "q", text: "Good?", options: ["yes", "no"] }] };
  async function start(page, task, given, { files, patient, studyUid = STUDY } = {}) {
    await hostPage(page, { files });
    await page.evaluate(`window.__calls = []; window.__given = (${given})()`);
    await page.evaluate(async ([taskOf, study]) => {
      const { labeling } = await import(window.__host.module.replace("index.js", "labeling/index.js"));
      window.__work = labeling({ task: taskOf, ...window.__given });
      await window.__host.open(window.__work.options(study));
    }, [task, { studyUid, ...(patient ? { patient } : {}) }]);
    await expect(page.getByRole("button", { name: "Done, next" })).toBeVisible({ timeout: 30000 });
  }

  test("labels that can't be loaded are never written over; Try again loads them", async ({ page }) => {
    await start(page, TASK, () => ({
      load: async () => {
        if (!window.__up) throw new Error("the server is down");
        return null;
      },
      save: async (result) => void window.__calls.push(result),
    }));
    await expect(page.getByRole("alert")).toHaveText("The labels could not be loaded: the server is down");
    await expect(page.getByRole("button", { name: /^Alpha/ })).toBeDisabled();
    await expect(page.getByLabel("yes")).toBeDisabled();
    await page.waitForTimeout(1200);
    expect(await page.evaluate(() => [window.__calls.length, window.__work.result()])).toEqual([0, null]);
    await page.evaluate(() => (window.__up = true));
    await press(page, "Try again");
    await page.getByLabel("yes").check();
    await expect.poll(() => page.evaluate(() => window.__calls.length)).toBe(1);
  });

  test("labels that can't be saved are said, tried again, and asked about before the viewer closes", async ({ page }) => {
    await start(page, TASK, () => ({
      save: () => { // it throws at once, before there is a promise
        window.__calls.push("save");
        if (!window.__up) throw new Error("no room");
      },
    }));
    await page.getByLabel("yes").check();
    await expect(page.getByText("Not saved: no room")).toBeVisible();
    await page.evaluate(() => void window.__host.session.close().then((closed) => (window.__closed = closed)));
    await expect(page.getByText("The labels of this study have not been saved.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate(() => window.__closed)).toBe(false);
    await page.evaluate(() => (window.__up = true));
    await press(page, "Try again");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.__host.session.close())).toBe(true);
  });

  test("by series: a request for each with its frames, an answer for the whole, and labels on the frame they are of", async ({ page }) => {
    await start(page, { ...TASK, unit: "series", images: { modalities: ["MR", "CT"] } }, () => ({
      model: {
        name: "m", version: "1", format: "png", parallel: 1,
        send: async (request) => {
          window.__calls.push(request.images.map((i) => [i.modality, i.frame ?? null]));
          const last = request.images.at(-1);
          return { images: [{ id: last.id, labels: [{ label: "a", box: [2, 2, last.width / 2, last.height / 2] }], answers: { q: "no" } }] };
        },
      },
    }));
    const got = await page.evaluate(() => window.__work.suggest());
    expect(got).toMatchObject({ labels: 3, answers: 3, refused: 0, failed: [] });
    const { calls, result } = await page.evaluate(() => ({ calls: window.__calls, result: window.__work.result() }));
    expect(calls).toHaveLength(3);
    expect(calls).toContainEqual([["MR", 1], ["MR", 2], ["MR", 3]]);
    expect(result.items).toHaveLength(3);
    const frames = result.items.map((item) => item.labels[0].frame).sort();
    expect(frames).toEqual([1, 1, 3]);
    expect(result.items.every((item) => item.answers.q.state === "suggested" && item.answers.q.by === "m 1")).toBe(true);
    // Applied from elsewhere: it takes the place of what waits, but not of what the reader has done.
    const applied = await page.evaluate(() => {
      const [{ labels: [{ sop }] }] = window.__work.result().items;
      return window.__work.apply([{ sop, labels: [{ label: "a", box: [1, 1, 9, 9] }, { label: "zzz", box: [1, 1, 9, 9] }] }], { by: "batch" });
    });
    expect(applied).toEqual({ labels: 1, answers: 0, refused: 1 });
    const [item] = (await page.evaluate(() => window.__work.result())).items;
    expect(item.labels.map((l) => [l.by, l.points])).toEqual([["batch", [[1, 1], [9, 9]]]]);
  });

  test("an answer is never kept with an image that isn't shown, and a question that comes up takes nothing of what is typed", async ({ page }) => {
    const task = { ...TASK, images: { modalities: ["CT"] }, questions: [{ id: "w", text: "Which?", type: "text" }, { id: "more", text: "More?", type: "text", when: { question: "w", is: "yes" } }] };
    await start(page, task, () => ({}));
    await page.getByLabel("Which?").pressSequentially("yes");
    await expect(page.getByLabel("More?")).toBeVisible();
    await page.keyboard.type("!");
    await expect(page.getByLabel("Which?")).toHaveValue("yes!");
    const got = await page.evaluate(async () => {
      const { items } = window.__work.result();
      // Two at once: the last one counts, and what is shown and what is worked on are one.
      const [first, second] = await Promise.all([window.__work.goTo(items[1].key), window.__work.goTo(items[2].key)]);
      return { first, second, key: items[2].key };
    });
    expect([got.first, got.second]).toEqual([false, true]);
    await page.getByLabel("Which?").fill("third");
    const { items } = await page.evaluate(() => window.__work.result());
    const said = items.filter((item) => item.answers.w).map((item) => [item.answers.w.value, item.key === got.key]);
    expect(said.sort()).toEqual([["third", true], ["yes!", false]]);
  });

  test("an older save that is late doesn't come after the study is open again", async ({ page }) => {
    await start(page, TASK, () => ({
      load: async () => { window.__calls.push("load"); return window.__kept ?? null; },
      save: async (result) => {
        window.__calls.push("save");
        await new Promise((resolve) => (window.__let = resolve));
        window.__kept = result;
        window.__calls.push("saved");
      },
    }));
    await page.getByLabel("yes").check();
    await expect.poll(() => page.evaluate(() => window.__calls.at(-1))).toBe("save");
    await page.evaluate(async (studyUid) => {
      await window.__host.session.close({ ask: false });
      window.__opening = window.__host.open(window.__work.options({ studyUid }));
    }, STUDY);
    await expect(page.getByText("Loading the labels...")).toBeVisible({ timeout: 30000 });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__calls)).toEqual(["load", "save"]);
    await page.evaluate(() => window.__let());
    await expect(page.getByLabel("yes")).toBeChecked();
    expect(await page.evaluate(() => window.__calls)).toEqual(["load", "save", "saved", "load"]);
  });

  test("a whole slide: labels made elsewhere are put on it in pixels of its base level, shown, moved and kept", async ({ page }) => {
    const F = await import("../fixtures.mjs");
    const slide = F.syntheticSlide(await F.loadWasm(), { columns: 2048, rows: 1536, tile: 256, levels: [1, 4] });
    const files = { S: slide.map((f) => ({ path: f.name, base64: Buffer.from(f.bytes).toString("base64") })) };
    const task = { ...TASK, labels: [{ id: "a", name: "Alpha", shape: "polygon" }, { id: "b", name: "Beta" }] };
    await start(page, task, () => ({ save: async (result) => void window.__calls.push(result) }), { files, patient: "S", studyUid: F.SLIDE_STUDY });
    const { sop } = slide[0];
    const marks = () => page.evaluate(() => window.__work.result().items[0].labels.map(({ type, points, columns, rows, state }) => ({ type, points, columns, rows, state })));
    const triangle = [[800, 400], [1600, 400], [1600, 1200]];
    const sum = await page.evaluate(([of, points, level]) => window.__work.apply([
      { sop: of, labels: [
        { label: "a", points, confidence: 0.7 }, // places that a smaller level doesn't have
        { label: "b", box: [200, 200, 600, 500] },
        { label: "b", box: [200, 200, 2600, 500] }, // beside the slide
      ] },
      { sop: level, labels: [{ label: "b", box: [1, 1, 9, 9] }] }, // a slide is meant by its base level
    ], { by: "batch" }), [sop, triangle, slide[1].sop]);
    expect(sum).toEqual({ labels: 2, answers: 0, refused: 2 });
    const size = { columns: 2048, rows: 1536 };
    expect(await marks()).toEqual([
      { type: "polygon", points: triangle, ...size, state: "suggested" },
      { type: "rect", points: [[200, 200], [600, 500]], ...size, state: "suggested" },
    ]);
    // Drawn where they belong: the reader takes the box by its edge, and it is moved in the same pixels.
    await page.getByRole("button", { name: "Beta 1", exact: false }).first().click();
    const at = (p) => page.evaluate((q) => DV.viewportGrid.activeController.slideViewport.baseToScreen(q), p);
    await expect.poll(() => page.evaluate(() => window.__work.result() && DV.viewportGrid.activeController.slideViewport.active)).toBe(true);
    await page.waitForTimeout(300);
    await draw(page, await at([400, 200]), await at([500, 300]));
    await expect.poll(async () => (await marks())[1].state).toBe("accepted");
    const [, { points: moved }] = await marks();
    for (const [i, [x, y]] of [[300, 300], [700, 600]].entries()) {
      expect(Math.abs(moved[i][0] - x)).toBeLessThan(8);
      expect(Math.abs(moved[i][1] - y)).toBeLessThan(8);
    }
    await expect.poll(() => page.evaluate(() => window.__calls.at(-1)?.items[0].labels.length)).toBe(2);
  });

  const count = (mask) => (mask.tiles || [mask]).reduce((sum, { counts }) => sum + counts.reduce((n, run, i) => n + (i % 2 ? run : 0), 0), 0);
  const MASKS = { ...TASK, unit: "series", images: { modalities: ["MR"] }, labels: [{ id: "m", name: "Lesion", shape: "mask", min: 1 }, { id: "n", name: "Other", shape: "mask" }], questions: [] };

  test("masks of a series: one for each frame, in one row, undone and refused as the reader says", async ({ page }) => {
    await start(page, MASKS, () => ({ save: async (result) => void window.__calls.push(result) }));
    const labels = () => page.evaluate(() => window.__work.result().items[0].labels.map(({ label, frame, state, source, edited, mask }) => ({ label, frame, state, source, edited, mask })));
    expect(await page.evaluate(() => window.__work.goTo(window.__work.result().items[0].key))).toBe(true);
    const { sop, columns, rows } = await page.evaluate(() => {
      const c = DV.viewportGrid.activeController;
      const { sopInstanceUID } = c.getSelectedImageInstance();
      return { sop: sopInstanceUID, ...DV.segmentationImageOf(sopInstanceUID, 0, DV.findInstanceMetadataInStudy(c.studyEntry.metadata, null, sopInstanceUID)) };
    });
    await press(page, "Done, next");
    await expect(page.getByRole("alert")).toHaveText("Lesion: at least 1 is needed.");
    // Half the size of the image, two parts of one label on a frame, and one that doesn't fit.
    const half = [rows / 2, columns / 2];
    const sum = await page.evaluate(([of, size]) => window.__work.apply([
      { sop: of, frame: 1, labels: [
        { label: "m", mask: { size, encoding: "polygons", polygons: [[[1, 1], [5, 1], [5, 5], [1, 5]]] }, confidence: 0.9 },
        { label: "m", mask: { size, encoding: "polygons", polygons: [[[6, 6], [8, 6], [8, 8], [6, 8]]] }, confidence: 0.6 },
        { label: "m", mask: { size: [size[0], size[1] * 3], encoding: "rle", order: "rows", counts: [0, 1] } },
      ] },
      { sop: of, frame: 2, labels: [{ label: "m", points: [[2, 2], [10, 2], [10, 10], [2, 10]] }] },
    ], { by: "batch 1" }), [sop, half]);
    expect(sum).toEqual({ labels: 2, answers: 0, refused: 1 });
    expect((await labels()).map(({ frame, state, mask }) => [frame, state, count(mask)])).toEqual([[1, "suggested", 4 * (16 + 4)], [2, "suggested", 64]]);
    const row = page.getByRole("listitem").filter({ hasText: "Lesion 1" });
    await expect(row).toContainText("(2 images) suggested 60%");
    const dashed = () => page.evaluate(() => DV.segmentations.all().flatMap((r) => r.model.segments.map((s) => [...(s.dashed || [])].sort())));
    await expect.poll(dashed).toEqual([[0, 1]]);
    await press(page, "Reject Lesion 1");
    await expect.poll(async () => (await labels()).map(({ state }) => state)).toEqual(["rejected", "rejected"]);

    // Painted: on the image that is shown, one label for the frame, and none is left when it is undone.
    await page.keyboard.press("1");
    await draw(page, [250, 250], [320, 300]);
    const mine = async () => (await labels()).filter(({ source }) => source === "reader");
    await expect.poll(async () => (await mine()).length).toBe(1);
    const once = count((await mine())[0].mask);
    await draw(page, [320, 300], [380, 260]);
    await expect.poll(async () => count((await mine())[0].mask)).toBeGreaterThan(once);
    await page.keyboard.press("Control+z");
    await expect.poll(async () => count((await mine())[0].mask)).toBe(once);
    await page.keyboard.press("2");
    await draw(page, [250, 250], [320, 300]); // over the first: each label by itself
    await expect.poll(async () => (await mine()).map(({ label, mask }) => [label, count(mask) > 0])).toEqual([["m", true], ["n", true]]);
    expect(count((await mine())[0].mask)).toBe(once);
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await mine()).length).toBe(1);
    await page.keyboard.press("n"); // at once: what was painted counts
    await expect.poll(() => page.evaluate(() => window.__work.result().items[0].status)).toBe("done");
    expect(await page.evaluate(() => window.__host.session.unsaved())).toBe(false);
  });

  test("a mask on a whole slide is of one level, in tiles, and comes back as it was", async ({ page }) => {
    const F = await import("../fixtures.mjs");
    const slide = F.syntheticSlide(await F.loadWasm(), { columns: 2048, rows: 1536, tile: 256, levels: [1, 4] });
    const files = { S: slide.map((f) => ({ path: f.name, base64: Buffer.from(f.bytes).toString("base64") })) };
    const given = () => ({ load: async () => window.__kept ?? null, save: async (result) => void (window.__kept = result) });
    await start(page, { ...MASKS, unit: "image", images: {} }, given, { files, patient: "S", studyUid: F.SLIDE_STUDY });
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.active)).toBe(true);
    await page.waitForTimeout(300);
    await page.keyboard.press("1");
    await draw(page, [250, 250], [340, 300]);
    const kept = () => page.evaluate(() => window.__kept?.items[0].labels[0]);
    await expect.poll(async () => (await kept())?.type).toBe("mask");
    const label = await kept();
    expect(label).toMatchObject({ sop: slide[0].sop, columns: 2048, rows: 1536, frame: 1 });
    expect([[1536, 2048], [384, 512]]).toContainEqual(label.mask.size);
    expect(label.mask.tiles.every((tile) => tile.rows === 256 && tile.columns === 256)).toBe(true);
    await page.evaluate(async (studyUid) => {
      await window.__host.session.close({ ask: false });
      await window.__host.open(window.__work.options({ studyUid, patient: "S" }));
    }, F.SLIDE_STUDY);
    await expect(page.getByRole("button", { name: "Delete Lesion 1" })).toBeVisible({ timeout: 30000 });
    await expect.poll(() => page.evaluate(() => DV.segmentations.all().map((r) => r.model.measure(1)?.pixels))).toEqual([count(label.mask)]);
    // Painted on, it is the same label.
    await page.keyboard.press("1");
    await draw(page, [340, 300], [400, 250]);
    await expect.poll(async () => count((await kept()).mask)).toBeGreaterThan(count(label.mask));
    expect((await kept()).id).toBe(label.id);
  });

  test("a mask of a part of a slide: in its place at the level that is painted at, each part by itself, and painted on", async ({ page }) => {
    const F = await import("../fixtures.mjs");
    const slide = F.syntheticSlide(await F.loadWasm(), { columns: 2048, rows: 1536, tile: 256, levels: [1, 4] });
    const files = { S: slide.map((f) => ({ path: f.name, base64: Buffer.from(f.bytes).toString("base64") })) };
    await start(page, { ...MASKS, unit: "image", images: {} }, () => ({
      save: async (result) => void (window.__kept = result),
      model: { name: "M", maxSize: 256, format: "png", pause: 1, send: async ({ images: [{ width, height }] }) => ({ images: [{ id: "image-1", labels: [{ label: "m", polygons: [[[0, 0], [width / 2, 0], [width / 2, height / 2], [0, height / 2]]] }] }] }) },
    }), { files, patient: "S", studyUid: F.SLIDE_STUDY });
    await page.evaluate(() => window.__work.suggest({ region: [768, 512, 256, 256] }));
    await page.evaluate(() => window.__work.suggest({ region: [100, 100, 200, 200] }));
    const labels = () => page.evaluate(() => window.__work.result().items[0].labels);
    const [first, second] = await labels();
    expect([first, second].map(({ mask, state }) => [mask.size, count(mask), state])).toEqual([[[384, 512], 32 * 32, "suggested"], [[384, 512], 25 * 25, "suggested"]]);
    expect(first.mask.tiles.map(({ row, column, counts }) => [row, column, counts[0], counts[1]])).toEqual([[0, 0, 128 * 256 + 192, 32]]);
    // Asked again about one part: its suggestion makes room, the other stays.
    await page.evaluate(() => window.__work.suggest({ region: [88, 88, 224, 224] }));
    await expect.poll(async () => (await labels()).map(({ mask }) => count(mask))).toEqual([32 * 32, 28 * 28]);
    const pixels = () => page.evaluate(() => DV.segmentations.all().flatMap((r) => r.model.segments.map((s) => r.model.measure(s.slot)?.pixels || 0)).filter(Boolean).sort());
    await expect.poll(pixels).toEqual([32 * 32, 28 * 28].sort());
    await page.getByRole("button", { name: "Lesion 1 suggested" }).click();
    await expect(page.getByRole("button", { name: "Brush", exact: true })).toHaveAttribute("aria-pressed", "true");
    const at = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.baseToScreen([900, 660]));
    await draw(page, at, [at[0] + 30, at[1] + 10]);
    await expect.poll(async () => (await labels()).map(({ id, state, edited, by }) => [id, state, !!edited, by])).toEqual([[first.id, "accepted", true, "M"], [expect.any(String), "suggested", false, "M"]]);
    expect(count((await labels())[0].mask)).toBeGreaterThan(32 * 32);
  });

  test("two readers' masks: one finding where they share enough, each in the reader's colour", async ({ page }) => {
    await hostPage(page);
    await page.evaluate(async ([task, studyUid]) => {
      const { labeling, reviewing } = await import(window.__host.module.replace("index.js", "labeling/index.js"));
      const results = [];
      const box = (a, b) => ({ encoding: "polygons", polygons: [[[a, a], [b, a], [b, b], [a, b]]] });
      for (const [reader, first, second] of [["Ada", [2, 12], [2, 6]], ["Ben", [3, 12], [8, 12]]]) {
        const work = labeling({ task });
        await window.__host.open(work.options({ studyUid }));
        while (!work.result()) await new Promise((r) => setTimeout(r, 50));
        const { sop } = work.result().items[0];
        const labels = [first, second].map((at, i) => ({ label: ["m", "n"][i], mask: box(...at) }));
        work.apply([{ sop, labels }], { accept: true });
        const result = work.result();
        result.items[0].status = "done";
        results.push({ reader, result });
        await window.__host.session.close({ ask: false });
      }
      window.__review = reviewing({ task, load: () => results });
      await window.__host.open(window.__review.options({ studyUid }));
    }, [{ ...MASKS, unit: "image", images: { modalities: ["CT"] } }, STUDY]);
    await expect(page.getByText("The readers differ in 1 of the 1 that two or more have finished")).toBeVisible({ timeout: 30000 });
    const { items } = await page.evaluate(() => window.__review.comparison());
    const [item] = items.filter(({ differs }) => differs);
    expect(item.labels.map(({ label, agreed, marks }) => [label, agreed, marks.map(Boolean)])).toEqual([["m", true, [true, true]], ["n", false, [true, false]], ["n", false, [false, true]]]);
    const shown = () => page.evaluate(() => DV.segmentations.list().map(({ title, visible, segments }) => [title, visible, segments.map(({ name }) => name)]));
    await expect.poll(shown).toEqual([["Ada", true, ["Lesion, Ada", "Other, Ada"]], ["Ben", true, ["Lesion, Ben", "Other, Ben"]]]);
    await page.getByRole("checkbox", { name: /^Ben/ }).uncheck();
    await expect.poll(async () => (await shown()).map(([, visible]) => visible)).toEqual([true, false]);
  });

  test("a part of a slide goes to the model, from the level that has the detail, and its labels come back to their place", async ({ page }) => {
    const F = await import("../fixtures.mjs");
    const slide = F.syntheticSlide(await F.loadWasm(), { columns: 2048, rows: 1536, tile: 256, levels: [1, 4] });
    const files = { S: slide.map((f) => ({ path: f.name, base64: Buffer.from(f.bytes).toString("base64") })) };
    // The model's stand-in reads the picture it gets, and marks a quarter of it.
    await start(page, TASK, () => ({
      model: {
        name: "M", maxSize: 256, format: "png", pause: 1,
        async send({ images: [{ blob, width, height, micronsPerPixel }], input }) {
          const bitmap = await createImageBitmap(blob);
          const context = new OffscreenCanvas(width, height).getContext("2d");
          context.drawImage(bitmap, 0, 0);
          const { data } = context.getImageData(0, 0, width, height);
          const colours = new Set();
          for (let i = 0; i < data.length; i += 4) colours.add(data.slice(i, i + 3).join());
          window.__calls.push({ size: [bitmap.width, bitmap.height, width, height], micronsPerPixel, colours: [...colours], questions: input.questions.length });
          return { images: [{ id: "image-1", labels: [{ label: "a", box: [0, 0, width / 2, height / 2] }], answers: { q: "yes" } }] };
        },
      },
    }), { files, patient: "S", studyUid: F.SLIDE_STUDY });
    const colour = (...at) => F.slideTileColour(...at).join();
    const ask = (which) => page.evaluate(async (w) => {
      const { labels, refused, failed, skipped } = await window.__work.suggest(w);
      return { labels, refused, failed: failed.map(({ error }) => error.message), skipped: skipped.length, sent: window.__calls.at(-1), marks: window.__work.result().items[0].labels.map(({ points }) => points) };
    }, which);
    const good = { labels: 1, refused: 1, failed: [], skipped: 0 };

    // One tile of the base level.
    const one = await ask({ region: [768, 512, 256, 256] });
    expect(one).toMatchObject({ ...good, sent: { size: [256, 256, 256, 256], micronsPerPixel: 0.5, colours: [colour(0, 3, 2)], questions: 0 }, marks: [[[768, 512], [896, 640]]] });
    // Over several, at half their size: nothing between them.
    const some = await ask({ region: [700, 400, 512, 300] });
    expect(some.sent.size).toEqual([256, 150, 256, 150]);
    expect(some.sent.colours.sort()).toEqual([2, 3, 4].flatMap((column) => [1, 2].map((row) => colour(0, column, row))).sort());
    // What was suggested there before has made room, and only there.
    expect(some.marks).toEqual([[[700, 400], [956, 550]]]);
    const far = await ask({ region: [1500, 1300, 5000, 5000] });
    expect(far.marks).toEqual([[[700, 400], [956, 550]], [[1500, 1300], [1774, 1418]]]);
    // All of it comes from the small level.
    const whole = await ask({ region: [0, 0, 2048, 1536] });
    expect(whole.sent).toMatchObject({ size: [256, 192, 256, 192], micronsPerPixel: 4 });
    expect(whole.sent.colours.sort()).toEqual([[0, 0], [1, 0], [0, 1], [1, 1]].map(([column, row]) => colour(1, column, row)).sort());

    // The reader's way: what the pane shows.
    await expect(page.getByRole("button", { name: /Suggest for .* left/ })).toBeDisabled();
    await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.applySlideView({ centerX: 1024, centerY: 768, scale: 2 }));
    const seen = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.seenRect());
    await page.getByRole("button", { name: "Suggest for this view" }).click();
    await expect.poll(() => page.evaluate(() => window.__calls.length)).toBe(5);
    await expect(page.getByText("1 label suggested.")).toBeVisible();
    const last = await page.evaluate(() => window.__work.result().items[0].labels.at(-1).points);
    expect(last[0]).toEqual([Math.floor(seen[0]), Math.floor(seen[1])]);
  });

  test("a part of a slide in grey is windowed as the pane does, with a hole in white", async ({ page }) => {
    const F = await import("../fixtures.mjs");
    const slide = F.syntheticSlide(await F.loadWasm(), { columns: 1024, rows: 1024, tile: 256, levels: [1, 4], monochrome: true, sparseHoles: [[1, 0]] });
    const files = { S: slide.map((f) => ({ path: f.name, base64: Buffer.from(f.bytes).toString("base64") })) };
    await start(page, TASK, () => ({
      model: {
        name: "M", maxSize: 512, format: "png", pause: 1, window: { center: 128, width: 256 },
        async send({ images: [{ blob, width, height }] }) {
          const context = new OffscreenCanvas(width, height).getContext("2d");
          context.drawImage(await createImageBitmap(blob), 0, 0);
          window.__calls = [100, 400].map((x) => [...context.getImageData(x, 100, 1, 1).data.slice(0, 3)]);
          return { images: [] };
        },
      },
    }), { files, patient: "S", studyUid: F.SLIDE_STUDY });
    await page.evaluate(() => window.__work.suggest({ region: [0, 0, 512, 256] }));
    const grey = F.slideTileGray(0, 0, 0);
    const [there, hole] = await page.evaluate(() => window.__calls);
    expect(hole).toEqual([255, 255, 255]);
    for (const value of there) expect(Math.abs(value - grey)).toBeLessThanOrEqual(1);
  });

  test("several labelers' results: each in a colour, what differs is said and gone to, and no mark can be moved", async ({ page }) => {
    await hostPage(page);
    await page.evaluate(async ([task, studyUid]) => {
      const { labeling, reviewing } = await import(window.__host.module.replace("index.js", "labeling/index.js"));
      // Two readers' work, made in the viewer.
      const results = [];
      for (const [reader, box, q] of [["Ada", [10, 10, 20, 20], "yes"], ["Ben", [11, 11, 21, 21], "no"]]) {
        const work = labeling({ task });
        await window.__host.open(work.options({ studyUid }));
        while (!work.result()) await new Promise((r) => setTimeout(r, 50));
        const { sop } = work.result().items[0];
        work.apply([{ sop, labels: [{ label: "a", box }, ...(reader === "Ada" ? [{ label: "a", box: [2, 2, 8, 8] }] : [])], answers: { q } }], { accept: true });
        const result = work.result();
        result.items[0].status = "done";
        results.push({ reader, result });
        await window.__host.session.close({ ask: false });
      }
      window.__review = reviewing({ task, load: () => results });
      await window.__host.open(window.__review.options({ studyUid }));
    }, [{ ...TASK, images: { modalities: ["CT"] } }, STUDY]);
    const panel = page.getByRole("list", { name: "Labels on this image" });
    await expect(page.getByText("The readers differ in 1 of the 1 that two or more have finished")).toBeVisible({ timeout: 30000 });
    const key = await page.evaluate(() => window.__review.comparison().items.find((item) => item.differs).key);
    await page.evaluate((k) => window.__review.goTo(k), key);
    await expect(panel.getByRole("listitem")).toHaveCount(2);
    await expect(panel).toContainText("not by Ben");
    await expect(page.getByRole("group", { name: /Good\?/ })).toContainText("Adayes");
    const marks = () => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.store().list().map(({ id, points, readOnly, label }) => ({ id, points, readOnly, name: label.name })));
    const before = await marks();
    expect(before.map(({ name, readOnly }) => [name, readOnly]).sort()).toEqual([["Alpha, Ada", true], ["Alpha, Ada", true], ["Alpha, Ben", true]]);
    await panel.getByRole("button").first().click();
    await page.keyboard.press("Delete");
    expect(await marks()).toEqual(before);
    await page.getByRole("checkbox", { name: /^Ben/ }).uncheck();
    expect((await marks()).map(({ name }) => name)).toEqual(["Alpha, Ada", "Alpha, Ada"]);
  });
});
