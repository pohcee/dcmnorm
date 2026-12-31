// Touch on the panes (src/viewer/touch-input.js): one finger is the tool, two zoom and pan, a long press is the pane's
// menu, a tap picks a pane and a double tap is a double click. Real touch input: Chromium's (CDP
// Input.dispatchTouchEvent, with the browser's own handling of the touches), WebKit's tap (touchscreen.tap) and, for
// the rest, TouchEvents made in its page, on the element under the first point as a finger's are
// (DV_UITEST_WEBKIT, playwright.config.js).
const { test, expect } = require("./fixtures");
const { openKind, openPhantom } = require("./write-helpers");

test.use({ hasTouch: true, viewport: { width: 1000, height: 900 } });

// Fingers on the page: down(id, x, y), move(id, x, y), up(id), at points of the window. batch(fn): what fn does with
// them comes as one run of events. A finger that rests TOUCH_LONG_PRESS_MS (500 ms) is a long press, and on a busy
// machine a round trip to the page each event can take that long: a drag's or a pinch's events are sent at once, as a
// finger's come (WebKit's, made in the page, in one call; Chromium's input goes through the browser, one at a time).
async function fingers(page) {
  const name = page.context().browser().browserType().name();
  const at = new Map();
  if (name === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    const points = () => [...at].map(([id, p]) => ({ x: p.x, y: p.y, id, radiusX: 4, radiusY: 4, force: 1 }));
    const send = (type) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : points() });
    return {
      engine: name,
      batch: (fn) => fn(),
      async down(id, x, y) { at.set(id, { x, y }); await send("touchStart"); },
      async move(id, x, y) { at.set(id, { x, y }); await send("touchMove"); },
      // A point left out of the next event is lifted.
      async up(id) { at.delete(id); await send(at.size ? "touchMove" : "touchEnd"); },
    };
  }
  // WebKit: the touches as its own TouchEvents, each finger's on the element it was put down on.
  await page.evaluate(() => {
    const own = new Map(); // id -> {target, x, y}
    const touch = (id, p) => document.createTouch(window, p.target, id, p.x + scrollX, p.y + scrollY, p.x, p.y);
    const list = (entries) => document.createTouchList(...entries.map(([id, p]) => touch(id, p)));
    window.__dvFinger = (type, id, x, y) => {
      if (type === "touchstart") own.set(id, { target: document.elementFromPoint(x, y) || document.body, x, y });
      const p = own.get(id);
      if (type === "touchmove") Object.assign(p, { x, y });
      if (type === "touchend") own.delete(id);
      const changed = list([[id, p]]);
      const all = list([...own]);
      const event = new TouchEvent(type, { touches: all, targetTouches: all, changedTouches: changed, bubbles: true, cancelable: true, composed: true });
      p.target.dispatchEvent(event);
      return event.defaultPrevented;
    };
  });
  let queue = null;
  const send = (type, id, p) => {
    if (queue) return queue.push([type, id, p.x, p.y]);
    return page.evaluate(([t, i, x, y]) => window.__dvFinger(t, i, x, y), [type, id, p.x, p.y]);
  };
  return {
    engine: name,
    async batch(fn) {
      queue = [];
      try {
        await fn();
      } finally {
        const events = queue;
        queue = null;
        await page.evaluate((all) => all.forEach(([t, i, x, y]) => window.__dvFinger(t, i, x, y)), events);
      }
    },
    async down(id, x, y) { at.set(id, { x, y }); return send("touchstart", id, at.get(id)); },
    async move(id, x, y) { at.set(id, { x, y }); return send("touchmove", id, at.get(id)); },
    async up(id) { const p = at.get(id); at.delete(id); return send("touchend", id, p); },
  };
}

// A drag of one finger from (x, y) by (dx, dy), in `steps` moves.
async function drag(f, x, y, dx, dy, steps = 6) {
  await f.batch(async () => {
    await f.down(1, x, y);
    for (let i = 1; i <= steps; i += 1) await f.move(1, x + (dx * i) / steps, y + (dy * i) / steps);
    await f.up(1);
  });
}

// Two fingers about (x, y), `apart` px apart, to `apart2` apart about (x + dx, y + dy).
async function pinch(f, x, y, apart, apart2, dx = 0, dy = 0, steps = 6) {
  await f.batch(async () => {
    await f.down(1, x - apart / 2, y);
    await f.down(2, x + apart / 2, y);
    for (let i = 1; i <= steps; i += 1) {
      const half = (apart + ((apart2 - apart) * i) / steps) / 2;
      const cx = x + (dx * i) / steps;
      const cy = y + (dy * i) / steps;
      await f.move(1, cx - half, cy);
      await f.move(2, cx + half, cy);
    }
    await f.up(2);
    await f.up(1);
  });
}

const paneBox = (page, i = 0) => page.locator(".viewport-pane .viewport-area").nth(i).boundingBox();
const view = (page, i = 0) => page.evaluate((k) => {
  const c = DV.viewportGrid.controllers[k];
  return { ...c.viewerImageState, image: c.selectedSeriesImageIndex, wc: c.currentWindowCenter, ww: c.currentWindowWidth };
}, i);
const setTool = (page, mode, i = 0) => page.evaluate(([m, k]) => DV.viewportGrid.controllers[k].setViewerToolMode(m), [mode, i]);
const lengths = (page) => page.evaluate(() => DV.studyStore.getMeasurementStore().list({}).filter((r) => r.type === "length").map((r) => r.points));
const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

test.describe("touch on a stack", () => {
  test.beforeEach(async ({ page }) => {
    await openPhantom(page);
  });

  test("one finger scrolls the stack with Scroll, the default tool; the page doesn't scroll", async ({ page }) => {
    const f = await fingers(page);
    const box = await paneBox(page);
    expect((await view(page)).image).toBe(0);
    await drag(f, box.x + box.width / 2, box.y + 100, 0, 61);
    expect((await view(page)).image).toBe(4); // 15 px a step
    await drag(f, box.x + box.width / 2, box.y + 200, 0, -31);
    expect((await view(page)).image).toBe(2);
    expect(await page.evaluate(() => [scrollX, scrollY, document.scrollingElement.scrollTop])).toEqual([0, 0, 0]);
  });

  test("one finger windows with W/L, zooms with Zoom and pans with Pan", async ({ page }) => {
    const f = await fingers(page);
    const box = await paneBox(page);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await setTool(page, "window");
    const before = await view(page);
    await drag(f, x, y, 40, 0);
    const windowed = await view(page);
    expect(windowed.ww).toBeGreaterThan(before.ww);
    expect(windowed.wc).toBeCloseTo(before.wc, 5);
    await setTool(page, "zoom");
    await drag(f, x, y, 0, 80);
    expect((await view(page)).zoom).toBeCloseTo(1.2, 5);
    await setTool(page, "pan");
    await drag(f, x, y, 30, -20);
    const panned = await view(page);
    expect(panned.panX).toBeCloseTo(30, 0);
    expect(panned.panY).toBeCloseTo(-20, 0);
  });

  test("two fingers zoom about their middle, whatever the tool, and pan with it", async ({ page }) => {
    const f = await fingers(page);
    const box = await paneBox(page);
    // Off the pane's centre, so that a zoom about the centre would move the point under the fingers.
    const mx = box.x + box.width / 2 + 80;
    const my = box.y + box.height / 2 - 60;
    const under = (v, x, y) => [(x - (box.x + box.width / 2) - v.panX) / v.zoom, (y - (box.y + box.height / 2) - v.panY) / v.zoom];
    const before = await view(page);
    await pinch(f, mx, my, 100, 200);
    const after = await view(page);
    expect(after.zoom).toBeCloseTo(2, 2);
    expect(after.image).toBe(before.image); // no scroll
    const [u0, v0] = under(before, mx, my);
    const [u1, v1] = under(after, mx, my);
    expect(Math.abs(u1 - u0)).toBeLessThan(0.5);
    expect(Math.abs(v1 - v0)).toBeLessThan(0.5);
    // Apart as far, moved: a pan, the zoom stays.
    await setTool(page, "window");
    await pinch(f, mx, my, 120, 120, -50, 40);
    const moved = await view(page);
    expect(moved.zoom).toBeCloseTo(after.zoom, 5);
    expect(moved.panX - after.panX).toBeCloseTo(-50, 0);
    expect(moved.panY - after.panY).toBeCloseTo(40, 0);
    expect(moved.ww).toBe(after.ww);
  });

  test("a long press opens the pane's menu; a short one doesn't", async ({ page }) => {
    const f = await fingers(page);
    const box = await paneBox(page);
    const menu = page.locator(".vp-ctx-menu").first();
    // A short one: up at once (a pause here would be as long as the machine is slow).
    await f.batch(async () => {
      await f.down(1, box.x + 200, box.y + 200);
      await f.up(1);
    });
    await page.waitForTimeout(500);
    await expect(menu).toBeHidden();
    await f.down(1, box.x + 200, box.y + 200);
    await f.move(1, box.x + 203, box.y + 204); // a finger is never quite still
    await expect(menu).toBeVisible({ timeout: 3000 });
    await f.up(1);
    await frames(page);
    await expect(menu).toBeVisible();
    expect((await view(page)).image).toBe(0);
  });

  test("a length is drawn by a finger and its end moved by a finger; a second finger drops one being drawn", async ({ page }) => {
    await page.evaluate(() => DV.viewportGrid.setLayout("1x2")); // a pane with room for all of it
    const f = await fingers(page);
    const box = await paneBox(page);
    await setTool(page, "measure-length");
    const x = box.x + box.width / 2 - 100;
    const y = box.y + box.height / 2;
    await drag(f, x, y, 150, 0);
    const [first] = await lengths(page);
    expect(await lengths(page)).toHaveLength(1);
    // Its end, beside it by more than a mouse's handle radius (7 px): a finger's hit area is larger.
    await drag(f, x + 150 + 12, y + 10, 0, 60);
    const [moved] = await lengths(page);
    expect(await lengths(page)).toHaveLength(1);
    expect(moved[0]).toEqual(first[0]);
    expect(moved[1]).not.toEqual(first[1]);
    // A drawing that a second finger comes into is no measurement.
    const zoom = (await view(page)).zoom;
    await f.batch(async () => {
      await f.down(1, x, y + 100);
      for (const d of [10, 20, 30]) await f.move(1, x + d, y + 100);
      await f.down(2, x + 150, y + 100);
      for (const d of [10, 20, 30]) await f.move(2, x + 150 + d, y + 100);
    });
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].measureOverlay.pending)).toBe(false);
    await f.up(2);
    await f.up(1);
    expect(await lengths(page)).toHaveLength(1);
    expect((await view(page)).zoom).toBeGreaterThan(zoom);
    // Nor one placed by a tap.
    await page.touchscreen.tap(x, y + 150);
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].measureOverlay.pending)).toBe(true);
    await pinch(f, x + 100, y, 100, 140);
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].measureOverlay.pending)).toBe(false);
    expect(await lengths(page)).toHaveLength(1);
    // Two taps: a length too.
    await page.touchscreen.tap(x, y + 150);
    await page.waitForTimeout(400); // no double tap
    await page.touchscreen.tap(x + 80, y + 150);
    expect(await lengths(page)).toHaveLength(2);
  });

  test("a finger paints a segment; a second finger drops the stroke and zooms", async ({ page }) => {
    const f = await fingers(page);
    const box = await paneBox(page);
    const [x, y] = [box.x + box.width / 2 - 60, box.y + box.height / 2];
    const painted = () => page.evaluate(async () => {
      const api = DV.viewerExtensions.segmentations;
      let n = 0;
      for (const one of api.list()) {
        for (const segment of one.segments) {
          const { planes } = await api.mask({ segmentation: one.id, segment: segment.uid });
          for (const plane of planes) n += plane.data.reduce((sum, v) => sum + (v ? 1 : 0), 0);
        }
      }
      return n;
    });
    await setTool(page, "segment-brush");
    await drag(f, x, y, 120, 0);
    const first = await painted();
    expect(first).toBeGreaterThan(0);
    const before = await view(page);
    expect(before.image).toBe(0);
    await f.batch(async () => {
      await f.down(1, x, y + 100);
      for (const d of [10, 20, 30]) await f.move(1, x + d, y + 100);
      await f.down(2, x + 150, y + 100);
      for (const d of [10, 20, 30]) await f.move(2, x + 150 + d, y + 100);
      await f.up(2);
      await f.up(1);
    });
    expect(await painted()).toBe(first);
    expect((await view(page)).zoom).toBeGreaterThan(before.zoom);
    // One step to undo: the dropped stroke left none.
    await page.keyboard.press("Control+z");
    expect(await painted()).toBe(0);
  });

  test("a pane's text isn't selected by a finger that rests on it; a report's still can be", async ({ page }) => {
    const select = (selector) => page.locator(selector).first().evaluate((el) => {
      const style = getComputedStyle(el);
      return style.webkitUserSelect || style.userSelect;
    });
    expect(await select(".viewport-pane .viewport-area")).toBe("none");
    expect(await select(".viewport-pane .viewer-sr")).toBe("text");
    expect(await select(".viewport-pane .viewer-pdf")).toBe("text");
  });

  test("a tap on a value of the HUD is an ordinary click: its menu opens", async ({ page }) => {
    const hud = page.locator(".viewport-pane .hud-subtitle").first();
    const box = await hud.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator(".vp-ctx-menu").first()).toBeVisible();
  });
});

test("a tap picks a pane, a double tap maximizes it and another restores the layout", async ({ page }) => {
  await openKind(page, "stack", { panes: 2 });
  const box = await paneBox(page, 1);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  expect(await page.evaluate(() => DV.viewportGrid.activeIndex)).toBe(0);
  await page.touchscreen.tap(x, y);
  expect(await page.evaluate(() => DV.viewportGrid.activeIndex)).toBe(1);
  expect(await page.evaluate(() => !!DV.viewportGrid.maximizedController())).toBe(false);
  await page.waitForTimeout(400);
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  expect(await page.evaluate(() => DV.viewportGrid.maximizedController() === DV.viewportGrid.controllers[1])).toBe(true);
  await page.waitForTimeout(400);
  const full = await paneBox(page, 1);
  await page.touchscreen.tap(full.x + 100, full.y + 100);
  await page.touchscreen.tap(full.x + 100, full.y + 100);
  expect(await page.evaluate(() => !!DV.viewportGrid.maximizedController())).toBe(false);
});

test("a slide: one finger pans, two fingers zoom about their middle and pan", async ({ page }) => {
  await openKind(page, "slide");
  const f = await fingers(page);
  const box = await paneBox(page);
  const camera = () => page.evaluate(() => ({ ...DV.viewportGrid.activeController.slideViewport.camera }));
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const before = await camera();
  await drag(f, x, y, 60, 0);
  const panned = await camera();
  expect(panned.scale).toBeCloseTo(before.scale, 6);
  expect(JSON.stringify(panned)).not.toBe(JSON.stringify(before));
  // The slide's point under the middle stays there.
  const base = (c) => page.evaluate(([c, at]) => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const size = s._canvasCssSizeForTest();
    return DVSlideModel.screenToBase(c, at, size.width, size.height);
  }, [c, [box.width / 2 + 40, box.height / 2]]);
  const under = await base(panned);
  await pinch(f, x + 40, y, 100, 200);
  const zoomed = await camera();
  expect(zoomed.scale / panned.scale).toBeCloseTo(2, 1);
  const now = await base(zoomed);
  expect(Math.abs(now[0] - under[0])).toBeLessThan(2 / zoomed.scale);
  expect(Math.abs(now[1] - under[1])).toBeLessThan(2 / zoomed.scale);
});

test("tiles: two fingers zoom about their middle in the tile that is under them", async ({ page }) => {
  await openKind(page, "tiles");
  const f = await fingers(page);
  const box = await paneBox(page);
  const cell = await page.evaluate(() => DV.viewportGrid.activeController.tileMode.cellRects()[0]);
  // At the tile's centre: nothing pans.
  await pinch(f, box.x + cell.x + cell.w / 2, box.y + cell.y + cell.h / 2, 60, 90);
  const after = await view(page);
  expect(after.zoom).toBeCloseTo(1.5, 1);
  expect(Math.abs(after.panX)).toBeLessThan(1);
  expect(Math.abs(after.panY)).toBeLessThan(1);
});

test("3D: two fingers zoom about their middle, and pan with it", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "3d");
  const f = await fingers(page);
  const box = await paneBox(page);
  const off = { x: 80, y: -50 };
  // Where the camera's plane is under a point `off` the pane's centre, along the screen's axes in mm.
  const under = ({ x, y }) => page.evaluate(([px, py]) => {
    const c = DV.viewportGrid.activeController;
    const m = c.mprController;
    const mm = m.spacingMm / c.getViewScale();
    const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
    return { u: dot(m.origin, m.rowDir) + px * mm, v: dot(m.origin, m.colDir) + py * mm, spacing: m.spacingMm };
  }, [x, y]);
  const before = await under(off);
  await pinch(f, box.x + box.width / 2 + off.x, box.y + box.height / 2 + off.y, 80, 160, 30, 20);
  const after = await under({ x: off.x + 30, y: off.y + 20 });
  expect(before.spacing / after.spacing).toBeCloseTo(2, 1);
  expect(Math.abs(after.u - before.u)).toBeLessThan(before.spacing * 2);
  expect(Math.abs(after.v - before.v)).toBeLessThan(before.spacing * 2);
});

test("MPR: one finger goes through the planes with Rotate, the plane doesn't turn; the cube still turns it", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "mpr");
  const f = await fingers(page);
  const box = await paneBox(page);
  const plane = () => page.evaluate(() => { const m = DV.viewportGrid.controllers[0].mprController; return { origin: m.origin.slice(), rowDir: m.rowDir.slice(), colDir: m.colDir.slice() }; });
  expect(await page.evaluate(() => DV.viewportGrid.controllers[0].viewerToolMode)).toBe("mpr-rotate");
  const before = await plane();
  await drag(f, box.x + box.width / 2, box.y + 100, 0, 46);
  const after = await plane();
  expect(after.rowDir).toEqual(before.rowDir);
  expect(after.colDir).toEqual(before.colDir);
  expect(after.origin).not.toEqual(before.origin);
  const cube = page.locator(".viewport-pane .viewport-orientation-cube").first();
  await expect(cube).toBeVisible();
  const c = await cube.boundingBox();
  await drag(f, c.x + c.width / 2, c.y + c.height / 2, 30, 0);
  expect((await plane()).rowDir).not.toEqual(after.rowDir);
});

test.describe("a phone", () => {
  test.use({ isMobile: true });

  test("a pinch on a pane doesn't zoom the page, nor does a drag scroll it", async ({ page }) => {
    await openPhantom(page);
    await page.setViewportSize({ width: 393, height: 659 });
    // The panes are laid out for the phone.
    let box = null;
    await expect.poll(async () => {
      const last = box;
      await frames(page);
      box = await paneBox(page);
      return !!last && JSON.stringify(last) === JSON.stringify(box) && box.width <= 393;
    }).toBe(true);
    const f = await fingers(page);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const page0 = () => page.evaluate(() => ({ scale: visualViewport.scale, x: scrollX, y: scrollY, top: visualViewport.offsetTop }));
    const before = await page0();
    await pinch(f, x, y, 60, 200);
    await drag(f, x, y + 40, 0, -120);
    await frames(page);
    expect(await page0()).toEqual(before);
    expect((await view(page)).zoom).toBeGreaterThan(1.5);
    if (f.engine !== "chromium") {
      // WebKit's own handling isn't made by TouchEvents of the page: they are prevented, which is what stops it.
      expect(await f.down(1, x, y)).toBe(true);
      expect(await f.move(1, x, y + 30)).toBe(true);
      expect(await f.up(1)).toBe(true);
    }
  });
});
