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
 *                                         listed, with a cut-short stream and a wrong NumberOfFrames; unshownFrames (optional):
 *                                         frames that couldn't be shown this time, named and listed the same way
 *   damageOf(status, frameIndex)          why that frame is damaged, or null, with its frame numbers as the pane counts
 *   CineClock(frame, count, fps, now)     which frame of a cine (a video or any other) is due at a time; no frame is ever
 *                                         skipped. It buffers about a second ahead before it starts and stalls when
 *                                         decoding falls behind. due(now, current, isReady, maxLead) -> the frame to draw,
 *                                         or null; ready(isReady, maxLead): whether it would move at once; buffering,
 *                                         waitingFor; shown, stalls, stalledMs and firstMoveAt count
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVPaneVideo = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  // Without DVI18n or require (a bare script context): English.
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : (() => {
    const fill = (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all));
    return { t: fill, tn: (one, other, n, p) => fill(n === 1 ? one : other, { ...p, n }) };
  })();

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
    return numbers.length > LISTED ? t("{list} and {count} more", { list: shown, count: numbers.length - LISTED }) : shown;
  }

  // The decoders count frames from 0, also in "it is predicted from frame 18, which is damaged", and the pane from 1.
  function damageOf(status, frameIndex) {
    const here = status.damagedFrames.find((f) => f.frameIndex === frameIndex);
    return here ? here.reason.replace(/\bfrom frame (\d+)/, (_, n) => `from frame ${Number(n) + 1}`) : null;
  }

  function note(status, frameIndex) {
    if (!status) return null;
    const reason = damageOf(status, frameIndex);
    if (reason !== null) return t("Frame {frame} is damaged and can't be shown: {reason}.", { frame: frameIndex + 1, reason });
    // A frame that couldn't be decoded this time, for a reason other than its bytes (unshownFrames: a later request tries again).
    const unshown = status.unshownFrames || [];
    const here = unshown.find((f) => f.frameIndex === frameIndex);
    if (here) return t("Frame {frame} couldn't be shown: {reason}.", { frame: frameIndex + 1, reason: here.reason });
    const parts = [];
    const damaged = status.damagedFrames.map((f) => f.frameIndex + 1);
    if (damaged.length) parts.push(damaged.length === 1 ? t("Frame {frame} is damaged and can't be shown.", { frame: damaged[0] }) : tn("{n} frame is damaged and can't be shown: {list}.", "{n} frames are damaged and can't be shown: {list}.", damaged.length, { list: list(damaged) }));
    const missed = unshown.map((f) => f.frameIndex + 1);
    if (missed.length) parts.push(missed.length === 1 ? t("Frame {frame} couldn't be shown.", { frame: missed[0] }) : tn("{n} frame couldn't be shown: {list}.", "{n} frames couldn't be shown: {list}.", missed.length, { list: list(missed) }));
    if (status.incomplete) parts.push(t("This video is incomplete: {reason}.", { reason: status.incomplete }));
    if (status.declaredFrames != null && status.declaredFrames !== status.frames) parts.push(t("The file says {declared} frames, the video has {frames}.", { declared: status.declaredFrames, frames: status.frames }));
    return parts.length ? parts.join(" ") : null;
  }

  // How much a cine buffers before its clock starts, and after a stall before it goes on.
  const BUFFER_SECONDS = 1;
  const REBUFFER_SHARE = 0.25;

  // The clock of a cine (a video, a colour JPEG loop, an angiography run): every frame is shown, none is dropped.
  // Its clock starts once the frames ahead are decoded for about a second of playing (the whole loop if it is shorter;
  // at most maxLead frames: what the stack holds ahead); when the next frame isn't decoded in time it stalls (buffering)
  // until a quarter of that is decoded again, and goes on from there. A frame that comes late because drawing took long is
  // shown next, and the clock goes on from it: it never catches up by skipping.
  class CineClock {
    constructor(frame, count, fps, now) {
      this.count = count;
      this.fps = fps;
      this.period = 1000 / fps;
      this.shown = 0;
      this.skipped = 0; // always: nothing is dropped
      this.stalls = 0; // times it had to wait for a frame once it was playing
      this.stalledMs = 0;
      this.startedAt = now;
      this.firstMoveAt = null; // when the first frame after the one it started at was shown
      this.at(frame, now);
    }

    at(frame, now, share = 1) {
      this.frame = frame;
      this.buffering = true;
      this.bufferSince = now;
      this.bufferShare = share; // 1: the whole lead, else part of it
      this.nextAt = null;
      this.waitingFor = null;
    }

    _need(maxLead) {
      const lead = Math.max(1, Math.min(this.count - 1, Math.ceil(this.fps * BUFFER_SECONDS), maxLead));
      return this.bufferShare >= 1 ? lead : Math.max(1, Math.ceil(lead * this.bufferShare));
    }

    // Whether `need` frames after the current one are ready; the first that isn't is waitingFor.
    _covered(need, isReady) {
      for (let i = 1; i <= need; i += 1) {
        const frame = (this.frame + i) % this.count;
        if (!isReady(frame)) {
          this.waitingFor = frame;
          return false;
        }
      }
      this.waitingFor = null;
      return true;
    }

    _show(now) {
      this.frame = (this.frame + 1) % this.count;
      this.shown += 1;
      if (this.firstMoveAt === null) this.firstMoveAt = now;
      // On time: the next one a period later. Late (drawing took long): the clock goes on from now.
      this.nextAt = this.nextAt !== null && now - this.nextAt < this.period ? this.nextAt + this.period : now + this.period;
      return this.frame;
    }

    // Whether it would move at once: not buffering, or the frames it buffers are ready (it waits for none of them).
    ready(isReady = () => true, maxLead = this.count - 1) {
      return !this.buffering || this._covered(this._need(maxLead), isReady);
    }

    // The frame to draw at `now`, or null. `current` is the pane's own frame: when the reader moved it, playing buffers again
    // from there. maxLead: the most frames ahead that can be ready at once.
    due(now, current, isReady = () => true, maxLead = this.count - 1) {
      if (current !== this.frame) this.at(current, now);
      if (this.buffering) {
        if (!this._covered(this._need(maxLead), isReady)) return null;
        if (this.firstMoveAt !== null || this.shown > 0) this.stalledMs += now - this.bufferSince;
        this.buffering = false;
        return this._show(now);
      }
      if (now < this.nextAt) return null;
      const next = (this.frame + 1) % this.count;
      if (!isReady(next)) {
        this.stalls += 1;
        this.at(this.frame, now, REBUFFER_SHARE);
        this.waitingFor = next;
        return null;
      }
      return this._show(now);
    }
  }

  return Object.freeze({ isVideo, needsOpen, applyInfo, note, damageOf, CineClock });
});
