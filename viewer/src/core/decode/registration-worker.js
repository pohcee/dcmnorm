// The registration's worker: a module worker of its own, so that the decode workers stay free for what is on the
// screen. It has its own dcmnorm-wasm, reads and decodes the two series itself with the decode worker's jobs
// (createDecodeHandler: volumePlan, frame), and registers them (registration-volume.js, registration-match.js). One
// frame and the two reduced volumes are what it holds; the page ends it when nothing more is asked
// (registration-jobs.js), and its memory goes.
//
// Protocol: the decode worker's (decode-pool.js), with one op:
//   register   {fixed, moving: RegistrationSeries, mode: "estimate" | "rigid", initialMatrix?, sameSide?, midline?,
//              timeLimitMs?, wholeReadMaxBytes?}  -> registration-match.js matchVolumes
// RegistrationSeries: {key (the same for the same series), modality, attenuationCorrected, files: [{id, readable, size, frames, frameIndex,
// metadata}]} (registration-jobs.js registrationSeries: nothing of the patient). It only runs its message loop in a
// worker started as REGISTRATION_WORKER (module-worker.js registrationWorkerFactory).

import { createDecodeHandler, isModuleWorker, runJob, serveWorker } from "./decode-worker.js";
import { coded, frameMessage, headerFiles, layerValues, storedLayerOf } from "./frame-jobs.js";
import { createVolumeBuilder, reductionOf } from "./registration-volume.js";
import { matchVolumes } from "./registration-match.js";
import { REGISTRATION_WORKER } from "./wasm-module.js";

const GREY = { uint16: Uint16Array, int16: Int16Array };

function samplesOf(result, plan) {
  const Samples = GREY[result.sampleFormat];
  if (!Samples) throw coded("VOLUME_UNSUPPORTED", `a series with ${result.sampleFormat} images can't be registered`);
  if (result.width !== plan.width || result.height !== plan.height) {
    throw coded("VOLUME_UNSUPPORTED", "slices in this series do not all share the same Rows/Columns");
  }
  const bytes = result.dataBytes.byteOffset % 2 ? result.dataBytes.slice() : result.dataBytes;
  return new Samples(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
}

/** The worker's logic over `env` (createDecodeHandler's): {handle("register", msg) -> {result}, dispose()}. */
export function createRegistrationHandler(env) {
  const decode = createDecodeHandler(env);
  // key -> RegistrationVolume, of the last pair: a reader's rigid run follows the automatic one.
  const volumes = new Map();

  const job = async (op, msg) => (await runJob(decode, { op, ...msg })).result;

  async function build({ modality, attenuationCorrected, files }, wholeReadMaxBytes) {
    const plan = await job("volumePlan", { files: headerFiles(files), wholeReadMaxBytes });
    const builder = createVolumeBuilder(plan, reductionOf(plan), modality);
    for (const { file, frame } of plan.slices) {
      const record = files[file];
      let result;
      try {
        result = await job("frame", frameMessage(record, frame, { output: "pixels", icc: "apply", wholeReadMaxBytes }));
      } catch (error) {
        // Which file it is: the page indexes it again.
        if (error && error.code === "FRAME_SPAN_INVALID") error.fileId = record.id;
        throw error;
      }
      const [values] = layerValues([{ record, frameIndex: frame }], [result]);
      builder.add(samplesOf(result, plan), storedLayerOf(result, values));
    }
    return { ...builder.finish(), attenuationCorrected };
  }

  async function volumeOf(series, wholeReadMaxBytes) {
    if (!volumes.has(series.key)) volumes.set(series.key, await build(series, wholeReadMaxBytes));
    return volumes.get(series.key);
  }

  return {
    async handle(op, msg) {
      if (op !== "register") throw coded("LOCAL_UNSUPPORTED_ACTION", `registration worker: unknown op ${op}`);
      const wanted = [msg.fixed.key, msg.moving.key];
      // Let go of what this pair doesn't need before its volumes are read.
      for (const key of [...volumes.keys()]) if (!wanted.includes(key)) volumes.delete(key);
      const fixed = await volumeOf(msg.fixed, msg.wholeReadMaxBytes);
      const moving = await volumeOf(msg.moving, msg.wholeReadMaxBytes);
      return { result: matchVolumes(env.wasm, fixed, moving, msg) };
    },
    dispose() {
      volumes.clear();
      decode.dispose();
    },
  };
}

if (isModuleWorker(REGISTRATION_WORKER)) serveWorker(createRegistrationHandler);
