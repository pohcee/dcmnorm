/**
 * DVPaneVideo - what a pane needs for a video (MPEG-2, H.264, HEVC) that the local source decodes itself
 * (docs/viewer.md "Video"). No DOM; viewport-controller.js and movie-save.js use it.
 *
 *   needsOpen(source, studyUid, instanceInfo)  whether the instance is a video and what its stream says was not taken over
 *                                         into this instanceInfo yet. (The source may have read the stream already, for a thumbnail.)
 *   applyInfo(instanceInfo, metadata, info)  takes over what the stream says: its own frame count (over NumberOfFrames) and
 *                                         its rate. True when the frame count changed
 *   note(status, frameIndex)              the sentence about damage for the frame on screen, or null: a damaged frame is
 *                                         black, so that frame is named with its reason; on a good frame the others are
 *                                         listed, with a cut-short stream and a wrong NumberOfFrames
 *   damageOf(status, frameIndex)          why that frame is damaged, or null, with its frame numbers as the pane counts
 *   PlaybackClock(frame, count, fps, now) which frame is due at a time. A frame that could not be drawn in time is
 *                                         skipped, so that a video keeps its speed. due(now, current, isReady) -> the frame
 *                                         to draw, or null; shown, skipped and waits count
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVPaneVideo = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const LISTED = 5;

  function isVideo(source, studyUid, sopUid) {
    return !!(source && typeof source.isVideo === "function" && source.isVideo(studyUid, sopUid));
  }

  function needsOpen(source, studyUid, instanceInfo) {
    return isVideo(source, studyUid, instanceInfo.sopInstanceUID) && instanceInfo.videoFrameRate === undefined;
  }

  function applyInfo(instanceInfo, metadata, info) {
    const before = Math.floor(Number(instanceInfo.numberOfFrames)) || 1;
    instanceInfo.numberOfFrames = info.frames;
    instanceInfo.videoFrameRate = info.frameRate || null;
    if (metadata) metadata.NumberOfFrames = info.frames;
    return before !== info.frames;
  }

  function list(numbers) {
    const shown = numbers.slice(0, LISTED).join(", ");
    return numbers.length > LISTED ? `${shown} and ${numbers.length - LISTED} more` : shown;
  }

  // The decoders count frames from 0, also in "it is predicted from frame 18, which is damaged", and the pane from 1.
  function damageOf(status, frameIndex) {
    const here = status.damagedFrames.find((f) => f.frameIndex === frameIndex);
    return here ? here.reason.replace(/\bfrom frame (\d+)/, (_, n) => `from frame ${Number(n) + 1}`) : null;
  }

  function note(status, frameIndex) {
    if (!status) return null;
    const reason = damageOf(status, frameIndex);
    if (reason !== null) return `Frame ${frameIndex + 1} is damaged and can't be shown: ${reason}.`;
    const parts = [];
    const damaged = status.damagedFrames.map((f) => f.frameIndex + 1);
    if (damaged.length) parts.push(damaged.length === 1 ? `Frame ${damaged[0]} is damaged and can't be shown.` : `${damaged.length} frames are damaged and can't be shown: ${list(damaged)}.`);
    if (status.incomplete) parts.push(`This video is incomplete: ${status.incomplete}.`);
    if (status.declaredFrames != null && status.declaredFrames !== status.frames) parts.push(`The file says ${status.declaredFrames} frames, the video has ${status.frames}.`);
    return parts.length ? parts.join(" ") : null;
  }

  const FIRST_WAIT_MS = 150;

  class PlaybackClock {
    constructor(frame, count, fps, now) {
      this.count = count;
      this.fps = fps;
      this.shown = 0;
      this.skipped = 0;
      this.waits = 0;
      this.waitMs = FIRST_WAIT_MS; // how long a frame that was not ready took, lately
      this.at(frame, now);
    }

    at(frame, now) {
      this.start = frame;
      this.startedAt = now;
      this.frame = frame;
      this.step = 0;
      this.wait = null; // {step, since}
    }

    _frameAt(step) {
      return (this.start + step) % this.count;
    }

    _show(step) {
      this.shown += 1;
      this.skipped += step - this.step - 1;
      this.step = step;
      this.frame = this._frameAt(step);
      return this.frame;
    }

    // The frame that playing waits for, or null: the one to decode now.
    get waitingFor() {
      return this.wait && this._frameAt(this.wait.step);
    }

    // The frame to draw at `now`, or null while the last one is still due. `current` is the pane's own frame: when the
    // reader moved it, playing goes on from there.
    //
    // A due frame may not be ready (isReady(frame)) because decoding does not keep up. Then the newest ready one before it
    // is drawn if there is one that was not shown. If not, playing waits for a frame further on, as far as decoding is
    // expected to take (at most maxLead frames), and what is between is dropped. If that one comes late as well, playing
    // goes on from it at that moment. So however slow decoding is, what it gives is shown.
    due(now, current, isReady = () => true, maxLead = this.count - 1) {
      if (current !== this.frame) this.at(current, now);
      const due = Math.floor(((now - this.startedAt) * this.fps) / 1000 + 1e-6);
      if (due <= this.step) return null;
      if (this.wait && due > this.wait.step && isReady(this.waitingFor)) {
        this.waitMs = (this.waitMs + now - this.wait.since) / 2;
        const frame = this._show(this.wait.step);
        this.at(frame, now);
        return frame;
      }
      if (isReady(this._frameAt(due))) {
        this.wait = null;
        return this._show(due);
      }
      for (let step = due - 1; step > this.step && step > due - this.count; step--) if (isReady(this._frameAt(step))) return this._show(step);
      if (!this.wait) {
        this.waits += 1;
        this.wait = { step: due + Math.max(1, Math.min(Math.ceil((this.waitMs * this.fps) / 1000), maxLead)), since: now };
      }
      return null;
    }
  }

  return Object.freeze({ isVideo, needsOpen, applyInfo, note, damageOf, PlaybackClock });
});
