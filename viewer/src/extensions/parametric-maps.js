// The parametric maps as an extension and the host's page read, show and make them (docs/viewer-host-contract.md "Maps from code"), over the
// session's store (src/viewer/parametric-map-store.js).
//
//   createParametricMaps({ DV, live }) -> { parametricMaps, maps }
//     parametricMaps()   the list
//     maps   { setVisible, setStyle, valueAt, goTo, create, remove, release }: `owner` first for create, remove and release, the id of the extension
//            that calls, or null for the page. A refusal is an error with a code (DV_PM_...), and then nothing was changed.
//            release(owner): the extension is gone; what it made is the reader's from then on
//
// The data is taken as it is when it is given, whatever its owner does with it afterwards.

const KINDS = ["manual", "semiautomatic", "automatic"];
const TILE = 256; // of a slide's map, as it is kept and written
const MAX_BYTES = 256 * 1024 * 1024; // of the maps that code made, together
const isSize = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0 && n <= 65535);
const isCount = (n) => Number.isInteger(n) && n > 0;
const isAt = (n) => Number.isInteger(n) && n >= 0;

export function createParametricMaps({ DV, live }) {
  const need = (ok, code, text) => {
    if (!ok) throw Object.assign(new Error(text), { code });
  };
  const store = () => {
    need(live() && DV.parametricMaps, "DV_PM_GRID", "no study is open");
    return DV.parametricMaps;
  };
  const recordOf = (id) => {
    const record = store().record(id);
    need(record, "DV_PM_GRID", "there is no such parametric map");
    return record;
  };
  const isShort = (value, most) => typeof value === "string" && value.trim() !== "" && value.trim().length <= most;

  // ---- what is given ----

  // A code as the contract has it, as the store and the files have it.
  function readCode(code, what) {
    const { value, scheme, meaning } = code || {};
    need(isShort(value, 16) && isShort(scheme, 16) && isShort(meaning, 64), "DV_PM_VALUES", `${what} must be { value, scheme, meaning }, of at most 16, 16 and 64 characters`);
    return { codeValue: value.trim(), codingSchemeDesignator: scheme.trim(), codeMeaning: meaning.trim() };
  }

  function readUnit(unit) {
    need(unit !== undefined, "DV_PM_VALUES", 'unit must be said: a UCUM code as "ms", a code, or null for values that have none');
    if (unit === null) return { codeValue: "1", codingSchemeDesignator: "UCUM", codeMeaning: "no units" };
    if (typeof unit !== "string") return readCode(unit, "unit");
    need(isShort(unit, 16), "DV_PM_VALUES", "unit: a UCUM code has at most 16 characters");
    return { codeValue: unit.trim(), codingSchemeDesignator: "UCUM", codeMeaning: unit.trim() };
  }

  function readInfo({ name, quantity = null, unit, range = null }) {
    need(isShort(name, 64), "DV_PM_VALUES", "name must say what the values are, in at most 64 characters");
    const isRange = range === null || (Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]);
    need(isRange, "DV_PM_VALUES", "range must be [lowest, highest]");
    return { name: name.trim(), quantity: quantity && readCode(quantity, "quantity"), unit: readUnit(unit), range: range && [...range] };
  }

  function readSource(source) {
    const { kind, name, version } = source || {};
    need(KINDS.includes(kind), "DV_PM_VALUES", `source.kind must be one of ${KINDS.join(", ")}`);
    need(isShort(name, 64), "DV_PM_VALUES", "source.name must say what made the map, in at most 64 characters");
    return { kind, name: name.trim(), ...(version ? { version: String(version).slice(0, 64) } : {}) };
  }

  /** The numbers of a plane as 32 bit floats of their own; what isn't finite is no value. */
  function readData(data, count) {
    const isNumbers = !!data && typeof data === "object" && Number.isInteger(data.length) && typeof data[0] !== "bigint"; // a DataView has no length
    need(isNumbers && data.length === count, "DV_PM_VALUES", `data must have ${count} numbers, row by row, as size says`);
    const out = Float32Array.from(data);
    let any = false;
    for (let i = 0; i < out.length; i++) {
      if (Number.isFinite(out[i])) any = true;
      else out[i] = NaN;
    }
    return { values: out, any };
  }

  // ---- where it lies ----

  // The map's pixels lie over the whole of the image, as the ones of a reduced picture of it do.
  function needAspect([rows, columns], image, anyAspect) {
    const isLike = Math.abs((rows * image.columns) / image.rows - columns) <= 1 || Math.abs((columns * image.rows) / image.columns - rows) <= 1;
    need(anyAspect || isLike, "DV_PM_GRID", `the map is ${rows} x ${columns}, the image ${image.rows} x ${image.columns}: not the same proportions (anyAspect takes it)`);
  }

  // The plane of an image, in as many pixels as the map has.
  function resized(plane, [rows, columns]) {
    const { geometry: g } = plane;
    const spacing = [(g.spacing[0] * plane.rows) / rows, (g.spacing[1] * plane.columns) / columns];
    const [down, across] = [(spacing[0] - g.spacing[0]) / 2, (spacing[1] - g.spacing[1]) / 2];
    // Its place is the middle of the first pixel.
    return { ...plane, rows, columns, spacing, geometry: { ...g, spacing, position: g.position.map((v, i) => v + across * g.row[i] + down * g.column[i]) } };
  }

  function spread(values, [rows, columns], to) {
    const out = new Float32Array(to.rows * to.columns);
    for (let y = 0, i = 0; y < to.rows; y++) {
      const from = Math.floor(((y + 0.5) * rows) / to.rows) * columns;
      for (let x = 0; x < to.columns; x++, i++) out[i] = values[from + Math.floor(((x + 0.5) * columns) / to.columns)];
    }
    return out;
  }

  const room = (bytes) => {
    const held = store().all().reduce((n, r) => n + (r.model && r.model.made ? r.model.made.values.length * r.size.rows * r.size.columns * 4 : 0), 0);
    need(held + bytes <= MAX_BYTES, "DV_PM_LIMIT", `the maps made by code have at most ${MAX_BYTES / 1024 / 1024} MB together`);
  };

  function onImages(entry, series, sop, { size, planes, anyAspect }) {
    let made;
    try {
      made = DV.segmentationEditor.gridFor(entry, { series, sop });
    } catch (error) {
      need(false, "DV_PM_GRID", error.message);
    }
    const { on } = made;
    let { grid } = made;
    const [image] = grid.planes;
    needAspect(size, image, anyAspect);
    const isSame = size[0] === image.rows && size[1] === image.columns;
    const isPlaced = grid.kind === "planes";
    need(isSame || isPlaced || (size[0] <= image.rows && size[1] <= image.columns), "DV_PM_GRID", "the map has more pixels than the image, which has no place in the patient");
    const to = isPlaced ? { rows: size[0], columns: size[1] } : { rows: image.rows, columns: image.columns };
    room(planes.length * to.rows * to.columns * 4);
    const seen = new Set();
    const frames = [];
    const values = [];
    let any = false;
    for (const { on: of, tile, data } of planes) {
      need(tile === undefined, "DV_PM_GRID", "only a slide has tiles");
      const { sop: name, frame = 0 } = of || {};
      const plane = grid.planes.findIndex((p) => p.sources.some((s) => s.sop === name && s.frame === frame));
      need(plane >= 0, "DV_PM_GRID", `frame ${frame} of ${name} is no image of the series that the map is on`);
      need(!seen.has(plane), "DV_PM_GRID", "a frame is named twice");
      seen.add(plane);
      const read = readData(data, size[0] * size[1]);
      any = any || read.any;
      frames.push({ plane, x: 0, y: 0 });
      values.push(isSame || isPlaced ? read.values : spread(read.values, size, to));
    }
    if (!isSame && isPlaced) grid = { ...grid, isOfImages: false, planes: grid.planes.map((p) => resized(p, size)) };
    return { grid, on, size: to, frames, values, any };
  }

  function onSlide(entry, series, sop, { size, planes, level, anyAspect }) {
    const slide = DV.segmentationSlideOfSeries(entry, series);
    need(slide, "DV_PM_GRID", "the slide doesn't say how large it is");
    need(!sop || slide.sops.has(sop), "DV_PM_GRID", "there is no such image of the slide");
    const isTiled = planes.some((p) => p.tile !== undefined);
    need(level ? isCount(level.totalRows) && isCount(level.totalColumns) : !isTiled, "DV_PM_GRID", "level must be { totalRows, totalColumns }: how large all of the map is, when it is given in tiles");
    const [rows, columns] = level ? [level.totalRows, level.totalColumns] : size;
    const { base } = slide;
    need(rows <= base.rows && columns <= base.columns, "DV_PM_GRID", "the map has more pixels than the slide");
    needAspect([rows, columns], base, anyAspect);
    // On a level of the slide it is that level's; else it has pixels of its own over all of it.
    const own = slide.levels.find((l) => l.rows === rows && l.columns === columns);
    const spacing = base.spacing && [(base.spacing[0] * base.rows) / rows, (base.spacing[1] * base.columns) / columns];
    const grid = DVSegmentationSlide.gridOn(slide, own || { sop: base.sop, rows, columns, spacing, place: null }); // eslint-disable-line no-undef
    const tile = { rows: Math.min(TILE, rows), columns: Math.min(TILE, columns) };
    const across = Math.ceil(columns / tile.columns);
    const named = new Set();
    const places = planes.map(({ on: of, tile: at = { row: 0, column: 0 } }) => {
      need(!of || !of.sop || slide.sops.has(of.sop), "DV_PM_GRID", `${of && of.sop} is no image of the slide`);
      need(isAt(at.row) && isAt(at.column) && at.row < rows && at.column < columns, "DV_PM_GRID", "tile must be { row, column }: its first value in all of the map, from 0");
      const name = `${at.row}/${at.column}`;
      need(!named.has(name), "DV_PM_GRID", "a tile is named twice");
      named.add(name);
      return { ...at, down: Math.min(size[0], rows - at.row), right: Math.min(size[1], columns - at.column) };
    });
    const wanted = new Set();
    for (const { row, column, down, right } of places) {
      for (let y = Math.floor(row / tile.rows); y * tile.rows < row + down; y++) for (let x = Math.floor(column / tile.columns); x * tile.columns < column + right; x++) wanted.add(y * across + x);
    }
    room(wanted.size * tile.rows * tile.columns * 4);
    const tiles = new Map([...wanted].sort((a, b) => a - b).map((index) => [index, new Float32Array(tile.rows * tile.columns).fill(NaN)]));
    let any = false;
    planes.forEach(({ data }, i) => {
      const read = readData(data, size[0] * size[1]);
      any = any || read.any;
      const { row, column, down, right } = places[i];
      for (let y = 0; y < down; y++) {
        const [ty, iy] = [Math.floor((row + y) / tile.rows), (row + y) % tile.rows];
        for (let x = 0; x < right;) {
          const [tx, ix] = [Math.floor((column + x) / tile.columns), (column + x) % tile.columns];
          const run = Math.min(tile.columns - ix, right - x);
          tiles.get(ty * across + tx).set(read.values.subarray(y * size[1] + x, y * size[1] + x + run), iy * tile.columns + ix);
          x += run;
        }
      }
    });
    return {
      grid, on: { study: entry.studyInstanceUID, series: series.seriesInstanceUID, sop: grid.planes[0].sources[0].sop }, size: tile, any,
      frames: [...tiles.keys()].map((index) => ({ plane: 0, x: (index % across) * tile.columns, y: Math.floor(index / across) * tile.rows })), values: [...tiles.values()],
    };
  }

  // ---- the calls ----

  const maps = {
    create(owner, options) {
      const { on, title, size, planes, level = null, anyAspect = false, keep = true } = options || {};
      need(on && typeof on.series === "string", "DV_PM_GRID", "on must be { series }, with `sop` for one image of it");
      need(isSize(size), "DV_PM_GRID", "size must be [rows, columns] of each plane's data, at most 65535");
      need(Array.isArray(planes) && planes.length > 0 && planes.every((p) => p && typeof p === "object"), "DV_PM_GRID", "planes must be a list, with one plane or more");
      const info = readInfo(options);
      const source = readSource(options.source);
      const s = store();
      need(keep === false || !s.heldFor, "DV_PM_LOCKED", "the page holds another user's unsaved maps");
      const entry = DV.studyStore.getEntry(on.study || DV.getStudyUid());
      const listed = ((entry && entry.seriesList) || []).filter((one) => one.seriesInstanceUID === on.series);
      const series = listed.find((one) => on.sop && DV.getSeriesImageInstances(one).some((i) => i.sopInstanceUID === on.sop)) || listed[0];
      need(series, "DV_PM_GRID", "there is no such series in the studies that are open");
      const { any, ...made } = (series.slide ? onSlide : onImages)(entry, series, on.sop || null, { size, planes, level, anyAspect });
      need(any, "DV_PM_VALUES", "there is no value in it");
      const record = globalThis.DVParametricMapOwn.newRecord(entry.studyInstanceUID, { ...made, title: String(title || info.name).slice(0, 64), extension: owner, info, source, isKeptElsewhere: keep === false });
      s.addOwn(record);
      s.changed([{ parametricMap: record.id, what: "added", by: "code" }]);
      s.showOnly(record);
      return record.id;
    },

    remove(owner, id) {
      const record = recordOf(id);
      need(record.isOwn, "DV_PM_LOCKED", "it is an object of the study");
      const { extension } = record.model;
      need((extension || null) === owner, "DV_PM_LOCKED", extension ? `it belongs to the extension "${extension}"` : "no extension made it");
      need(store().remove(record), "DV_PM_LOCKED", "it is another user's unsaved work, held on this page");
    },

    setVisible: (id, visible) => void store().setVisible(recordOf(id).id, !!visible),

    /** `map`: which one of the file, from 0; the rest is of the one that is shown then. */
    async setStyle(id, change) {
      const { map, colormap, range, opacity, below, smooth } = change || {};
      const record = recordOf(id);
      const isRange = range === undefined || (Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]);
      need(isRange, "DV_PM_VALUES", "range must be [lowest, highest]");
      need(opacity === undefined || (opacity >= 0 && opacity <= 1), "DV_PM_VALUES", "opacity must be 0 to 1");
      need(colormap === undefined || DV.cmFindColormap(colormap) || (colormap === "file" && record.palette), "DV_PM_VALUES", `there is no colormap "${colormap}"`);
      const s = store();
      const needShown = () => need(live() && s === DV.parametricMaps && record.state === "ready", "DV_PM_VALUES", record.problem || "it can't be shown");
      await s.describe(record);
      needShown();
      need(map === undefined || (Number.isInteger(map) && record.maps[map]), "DV_PM_GRID", `it has no map ${map}`);
      const at = map === undefined ? record.at : map;
      await s.styled(record, at);
      needShown();
      if (map !== undefined) s.setMap(id, map);
      s.setStyle(id, { colormap, ...(range ? { low: range[0], high: range[1] } : {}), opacity, below, smooth }, "code", at);
    },

    /** The value at a point of an image, in its pixels from the outer corner of the first one: {value, unit}, value null where there is none. */
    async valueAt(id, where) {
      const { on, at } = where || {};
      const { sop, frame = 0 } = on || {};
      need(typeof sop === "string" && isAt(frame), "DV_PM_GRID", "on must be { sop, frame }, the frame from 0");
      need(Array.isArray(at) && at.length === 2 && at.every(Number.isFinite), "DV_PM_GRID", "at must be [x, y]");
      const s = store();
      const record = recordOf(id);
      await s.describe(record);
      need(record.state === "ready", "DV_PM_VALUES", record.problem || "it can't be read");
      const place = s.placeOf(record, { sop, frame }, at);
      need(place, "DV_PM_GRID", `the map isn't on frame ${frame} of ${sop}`);
      for (;;) {
        const value = s.valueAt(record, place.plane, place.at);
        if (value !== undefined) return { value, unit: codeOf(s.mapOf(record).unit) };
        await s.told();
        need(live() && s === DV.parametricMaps && record.state === "ready", "DV_PM_VALUES", record.problem || "the study was closed");
      }
    },

    goTo: async (id) => live() && !!DV.parametricMaps && (await DV.parametricMaps.goTo({ parametricMap: id })) === true,

    release(owner) {
      if (DV.parametricMaps) DV.parametricMaps.releaseOwner(owner);
    },
  };

  const codeOf = (c) => (c ? { value: c.codeValue || "", scheme: c.codingSchemeDesignator || "", meaning: c.codeMeaning || "" } : null);
  const parametricMaps = () => (live() && DV.parametricMaps ? DV.parametricMaps.list().map((one) => ({ ...one, maps: one.maps.map((m) => ({ ...m, quantity: codeOf(m.quantity), unit: codeOf(m.unit) })) })) : []);
  return { parametricMaps, maps };
}

/** The calls for one owner, as a host sees them. `ask(fn)`: runs it, or says why not. */
export const mapCalls = (ask) => ({
  setVisible: (id, visible) => ask((m) => m.setVisible(id, visible)),
  setStyle: (id, change) => ask((m) => m.setStyle(id, change)),
  valueAt: (id, where) => ask((m) => m.valueAt(id, where)),
  goTo: (id) => ask((m) => m.goTo(id)),
  create: (options) => ask((m, owner) => m.create(owner, options)),
  remove: (id) => ask((m, owner) => m.remove(owner, id)),
});
