// Performance gates (spec section 13) over a run.mjs results file, against the spec's section 3 measurements.
//   node bench/gates.mjs <results.json> [--baseline results/2026-12-11-full.json]
//   node bench/gates.mjs --self-test
// Prints one line per gate: PASS / FAIL / MISSING, the measured value, the gate and the section 3 value (and, with
// --baseline, the 2026-12-11 measured value of the tomo datasets). Exits 1 on any FAIL. MISSING is a dataset the run did
// not have, and is not a failure; a dataset the run has fails a gate whose measure it lacks (the dataset threw, or the
// stage errored, was skipped or is absent). R1 is recorded, never gated: REC, or ERR (no exit code) when it could not be.
// Dataset names are run.mjs's: slide directories from fetch-slides.sh, tomo basenames from make_tomo.py.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The 2026-12-11 run named the tomo files by transfer syntax; its slide keys are level basenames that are not unique,
// so slides are not mapped.
export const BASELINE_ALIASES = Object.freeze({
  "tomo_raw.dcm": "native.dcm",
  "tomo_htj2k.dcm": "tomo_1.2.840.10008.1.2.4.201.dcm",
  "tomo_jls.dcm": "tomo_1.2.840.10008.1.2.4.80.dcm",
  "tomo_j2k.dcm": "tomo_1.2.840.10008.1.2.4.90.dcm",
});

// The 2026-12-11 stage that measured the same thing on the old path, per measure kind.
const BASELINE_DECODE = (b) => (b["decode_wasm-gray"] || b.decode_raw || {}).mean;
const BASELINE_PIPE = (field) => (b) => (b["pipe_frs_wasm-gray_cold"] || b.pipe_frs_raw_cold || {})[field];

// A check: {label, stage, field, max (number, or (datasetResult) => number | undefined), baseline?}.
const decodeMean = (max) => ({ label: "mean", stage: "decode_framedecoder", field: "mean", max, baseline: BASELINE_DECODE });
const first = (stage, max, baseline) => ({ label: "first", stage, field: "firstMs", max, baseline });
const all = (stage, max, baseline) => ({ label: "all", stage, field: "allMs", max, baseline });
// G6: the first frame through the viewer within 50 ms of the same dataset's measured FrameDecoder mean.
const decodePlus50 = (r) => {
  const mean = r && r.decode_framedecoder && r.decode_framedecoder.mean;
  return Number.isFinite(mean) ? mean + 50 : undefined;
};

// Section 3 is the 2026-12-11 measurement the spec quotes (a constant: the spec's text).
export const GATES = Object.freeze([
  { id: "G1", dataset: "tomo_htj2k.dcm", measure: "decode_framedecoder.mean", checks: [decodeMean(120)], gate: "<= 120 ms", section3: "333 ms" },
  { id: "G2", dataset: "tomo_jls.dcm", measure: "decode_framedecoder.mean", checks: [decodeMean(120)], gate: "<= 120 ms", section3: "358 ms" },
  { id: "G3", dataset: "3DHISTECH-2", measure: "indexFrames_4m_cold.ms", checks: [{ label: "ms", stage: "indexFrames_4m_cold", field: "ms", max: 1000 }], gate: "<= 1,000 ms", section3: "750 ms" },
  { id: "G4", dataset: "3DHISTECH-2", measure: "pipe_frs_imagedecoder_cold first / all", checks: [first("pipe_frs_imagedecoder_cold", 25), all("pipe_frs_imagedecoder_cold", 75)], gate: "<= 25 / <= 75 ms", section3: "17 / ~60 ms" },
  { id: "G5", dataset: "3DHISTECH-1", measure: "pipe_frs_imagedecoder_cold all", checks: [all("pipe_frs_imagedecoder_cold", 180)], gate: "<= 180 ms", section3: "~145 ms" },
  {
    id: "G6", dataset: "tomo_htj2k.dcm", measure: "source_cold first / all",
    checks: [first("source_cold", decodePlus50, BASELINE_PIPE("firstMs")), all("source_cold", 2000, BASELINE_PIPE("allMs"))],
    gate: "<= decode_framedecoder.mean + 50 / <= 2,000 ms", section3: "0.6 s / 5.5 s",
  },
  { id: "G7", dataset: "tomo_raw.dcm", measure: "source_cold first / all", checks: [first("source_cold", 100, BASELINE_PIPE("firstMs")), all("source_cold", 600, BASELINE_PIPE("allMs"))], gate: "<= 100 / <= 600 ms", section3: "65 / 300 ms" },
  { id: "G8", dataset: "CMU-1-JP2K-RCT-v2", measure: "decode_framedecoder.mean", checks: [decodeMean(9)], gate: "<= 9 ms", section3: "9 ms" },
  {
    id: "R1", dataset: "tomo_j2k.dcm", measure: "decode_framedecoder.mean, source_cold first / all", record: true,
    checks: [decodeMean(null), first("source_cold", null, BASELINE_PIPE("firstMs")), all("source_cold", null, BASELINE_PIPE("allMs"))],
    gate: "recorded, no gate", section3: "1,107 ms / 15 s",
  },
]);

const fmt = (v) => (v == null ? "?" : Number.isFinite(v) ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) : String(v));

/** One gate over `results` (run.mjs output) and the optional 2026-12-11 `baseline`: a row {id, status, values, ...}. */
export function evaluate(gate, results, baseline = null) {
  const r = (results && results.datasets && results.datasets[gate.dataset]) || null;
  const b = baseline && baseline.datasets ? baseline.datasets[BASELINE_ALIASES[gate.dataset]] || null : null;
  const values = [];
  const limits = [];
  const baselines = [];
  // broken: the dataset is in the run but a measure could not be had (the dataset threw, a stage errored, was skipped,
  // is absent, or G6's limit has no decode mean); over: a measure past its limit.
  let broken = false;
  let over = false;
  for (const c of gate.checks) {
    const stage = r ? r[c.stage] : undefined;
    const limit = typeof c.max === "function" ? c.max(r) : c.max;
    limits.push(limit);
    baselines.push(b && c.baseline ? c.baseline(b) : undefined);
    if (!r) {
      values.push(undefined);
      continue;
    }
    const why = r.error ? `dataset error: ${r.error}` : !stage ? `${c.stage} absent` : stage.error ? `error: ${stage.error}` : stage.skipped ? `skipped: ${stage.reason || "?"}` : null;
    if (why) {
      broken = true;
      values.push(String(why).slice(0, 100));
      continue;
    }
    const v = stage[c.field];
    if (!Number.isFinite(v)) {
      broken = true;
      values.push(`${c.stage}.${c.field} not a number`);
      continue;
    }
    values.push(v);
    if (gate.record) continue;
    if (limit === undefined) broken = true; // G6's limit needs the same dataset's decode mean
    else if (Number.isFinite(limit) && v > limit) over = true;
  }
  // Only an absent dataset is MISSING. A recorded measure (R1) never fails: an error there prints ERR.
  let status;
  if (!r) status = "MISSING";
  else if (gate.record) status = broken ? "ERR" : "REC";
  else status = broken || over ? "FAIL" : "PASS";
  const computed = gate.checks.some((c) => typeof c.max === "function");
  return { id: gate.id, dataset: gate.dataset, measure: gate.measure, status, values, limits, computed, baselines, gate: gate.gate, section3: gate.section3 };
}

export function formatRow(row) {
  const measured = row.values.map((v) => (typeof v === "string" ? v : fmt(v))).join(" / ");
  const limits = row.computed ? ` (here ${row.limits.map(fmt).join(" / ")} ms)` : "";
  const base = row.baselines.some((v) => Number.isFinite(v)) ? `  2026-12-11: ${row.baselines.map(fmt).join(" / ")} ms` : "";
  return `${row.id.padEnd(3)} ${row.status.padEnd(7)} ${row.dataset} ${row.measure} = ${measured} ms  gate ${row.gate}${limits}  section 3: ${row.section3}${base}`;
}

/** Every gate's row, and the exit code (1 on any FAIL). */
export function check(results, baseline = null) {
  const rows = GATES.map((g) => evaluate(g, results, baseline));
  return { rows, exitCode: rows.some((r) => r.status === "FAIL") ? 1 : 0 };
}

async function selfTest() {
  const assert = (await import("node:assert/strict")).default;
  const stage = (o) => o;
  const results = {
    datasets: {
      // G6's first-frame limit is this dataset's decode mean (80) + 50 = 130: 120 passes. tomo_jls's mean (10) would
      // make it 60 and fail it.
      "tomo_htj2k.dcm": { decode_framedecoder: stage({ mean: 80 }), source_cold: stage({ firstMs: 120, allMs: 1500 }) },
      "tomo_jls.dcm": { decode_framedecoder: stage({ mean: 10 }) },
      "tomo_raw.dcm": { source_cold: stage({ firstMs: 90, allMs: 700 }) },
      "3DHISTECH-2": { indexFrames_4m_cold: stage({ ms: 600 }), pipe_frs_imagedecoder_cold: { error: "boom" } },
      "tomo_j2k.dcm": { decode_framedecoder: stage({ mean: 900 }), source_cold: stage({ firstMs: 950, allMs: 9000 }) },
    },
  };
  const baseline = {
    datasets: {
      "native.dcm": { decode_raw: { mean: 0.02 }, pipe_frs_raw_cold: { firstMs: 65, allMs: 334 } },
      "tomo_1.2.840.10008.1.2.4.201.dcm": { "decode_wasm-gray": { mean: 333 }, "pipe_frs_wasm-gray_cold": { firstMs: 627, allMs: 5594 } },
      "tomo_1.2.840.10008.1.2.4.80.dcm": { "decode_wasm-gray": { mean: 358 } },
      "tomo_1.2.840.10008.1.2.4.90.dcm": { "decode_wasm-gray": { mean: 1107 }, "pipe_frs_wasm-gray_cold": { firstMs: 1825, allMs: 15626 } },
      "2": { pipe_frs_imagedecoder_cold: { firstMs: 17, allMs: 60 } },
    },
  };
  const { rows, exitCode } = check(results, baseline);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by.G1.status, "PASS");
  assert.equal(by.G2.status, "PASS");
  assert.equal(by.G3.status, "PASS");
  assert.equal(by.G4.status, "FAIL", "an errored stage fails its gate");
  assert.equal(by.G5.status, "MISSING");
  // G6 uses the same dataset's measured decode.
  assert.equal(by.G6.limits[0], 130);
  assert.equal(by.G6.status, "PASS");
  const slower = check({ datasets: { ...results.datasets, "tomo_htj2k.dcm": { ...results.datasets["tomo_htj2k.dcm"], source_cold: { firstMs: 131, allMs: 1500 } } } }).rows.find((r) => r.id === "G6");
  assert.equal(slower.status, "FAIL");
  const noDecode = check({ datasets: { "tomo_htj2k.dcm": { source_cold: { firstMs: 1, allMs: 1 } } } }).rows;
  assert.equal(noDecode.find((r) => r.id === "G6").status, "FAIL", "G6 without its dataset's decode mean");
  assert.equal(noDecode.find((r) => r.id === "G1").status, "FAIL", "a present dataset without the stage");
  // A skipped stage (FrameDecoder refused the codec) fails its gates, and G6's, whose limit it is.
  const skipped = check({ datasets: { "tomo_htj2k.dcm": { decode_framedecoder: { skipped: true, reason: "FrameDecoder: unsupported:transfer_syntax" }, source_cold: { firstMs: 1, allMs: 1 } } } });
  const skippedBy = Object.fromEntries(skipped.rows.map((r) => [r.id, r]));
  assert.equal(skippedBy.G1.status, "FAIL");
  assert.match(skippedBy.G1.values[0], /skipped: FrameDecoder/);
  assert.equal(skippedBy.G6.status, "FAIL");
  assert.equal(skipped.exitCode, 1);
  // A dataset that threw fails every gate on it.
  const threw = check({ datasets: { "CMU-1-JP2K-RCT-v2": { dataset: "CMU-1-JP2K-RCT-v2", error: "Error: boom" } } });
  assert.equal(threw.rows.find((r) => r.id === "G8").status, "FAIL");
  assert.match(threw.rows.find((r) => r.id === "G8").values[0], /dataset error: Error: boom/);
  assert.equal(threw.exitCode, 1);
  // A recorded measure that errored prints ERR and leaves the exit code alone.
  const recErr = check({ datasets: { "tomo_j2k.dcm": { decode_framedecoder: { error: "boom" }, source_cold: { firstMs: 1, allMs: 1 } } } });
  assert.equal(recErr.rows.find((r) => r.id === "R1").status, "ERR");
  assert.equal(recErr.exitCode, 0);
  assert.equal(by.G7.status, "FAIL"); // 700 > 600
  assert.equal(by.G8.status, "MISSING");
  assert.equal(by.R1.status, "REC");
  // The aliases resolve the 2026-12-11 tomo keys; slides are not mapped.
  assert.deepEqual(by.G1.baselines, [333]);
  assert.deepEqual(by.G2.baselines, [358]);
  assert.deepEqual(by.G6.baselines, [627, 5594]);
  assert.deepEqual(by.G7.baselines, [65, 334]);
  assert.deepEqual(by.R1.baselines, [1107, 1825, 15626]);
  assert.deepEqual(by.G4.baselines, [undefined, undefined]);
  assert.equal(exitCode, 1);
  // Nothing measured: every gate MISSING, exit 0.
  const empty = check({ datasets: {} });
  assert.ok(empty.rows.every((r) => r.status === "MISSING"));
  assert.equal(empty.exitCode, 0);
  for (const row of rows) assert.match(formatRow(row), new RegExp(`^${row.id}`));
  console.log("gates self-test ok");
}

async function main(argv) {
  if (argv[0] === "--self-test") return selfTest();
  const at = argv.indexOf("--baseline");
  let baselinePath = null;
  if (at >= 0) {
    baselinePath = argv[at + 1];
    argv.splice(at, 2);
  }
  const [file] = argv;
  if (!file || (at >= 0 && !baselinePath)) {
    console.error("usage: gates.mjs <results.json> [--baseline results/2026-12-11-full.json] | --self-test");
    process.exit(2);
  }
  const results = JSON.parse(readFileSync(file, "utf8"));
  const baseline = baselinePath ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
  const { rows, exitCode } = check(results, baseline);
  for (const row of rows) console.log(formatRow(row));
  process.exitCode = exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv.slice(2));
