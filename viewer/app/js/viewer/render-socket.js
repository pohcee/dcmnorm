/**
 * RenderSocket - the render-server WebSocket transport used by portal/viewer.html.
 *
 * Wraps connection/reconnect/ping lifecycle plus the binary/JSON framing protocol
 * (see render-server/ws/action-handler.js for the server side) behind a single
 * wsRequest(action, payload) Promise API. Correlates requests/responses by a
 * fresh GUID per call (the `pending` map), so multiple concurrent requests -
 * e.g. studies.metadata for several studies at once - are already safe; nothing
 * here assumes a single in-flight request or a single study/viewport.
 *
 * Emits events via on(event, callback):
 *   "status"  (value: "connecting"|"connected"|"disconnected"|"idle"|"signed-out")
 *   "ready"   () - fired when the server's post-open "ready" frame arrives
 *   "ping"    (latencyMs)
 *   "session-ended" () - the server closed the socket with SESSION_ENDED_CLOSE (below); fired once
 *
 * Idle disconnect: render-server bills per open request (Cloud Run cpu_idle, min 0 instances),
 * and an open socket is one long request. After IDLE_MS without user input or requests
 * (HIDDEN_IDLE_MS while the tab is hidden) and with nothing in flight, the socket is closed
 * with status "idle" instead of reconnecting. The next user input, the tab becoming visible,
 * or any wsRequest reconnects; "ready" then fires as after any reconnect.
 *
 * options.trackInput (default true): false for a page that is not the viewer (the worklist's
 * study warmer, js/study-warmer.js, #680) - user input there neither counts as activity nor
 * reopens an idle socket; only requests do.
 *
 * Reconnect re-issue (#856): a dropped socket no longer fails what was in flight. Requests for a
 * read-only action (REISSUE_ACTIONS) are held and re-sent, same id, action and payload (so their
 * priority too), on the next connection, which authenticates as every connection does (the token
 * in the URL, read again from storage). A request made while a reconnect is under way is held the
 * same way. A held request fails with "WebSocket disconnected" as before only when no connection
 * comes back within REISSUE_BUDGET_MS, or when it was already sent MAX_SENDS times (one that
 * takes the server down with it must not loop). Pings, studies.cancel and a cancelled request are
 * never re-sent. Status shows "connecting" meanwhile.
 *
 * Session ended (#407): the server re-checks the session of an open socket every minute and closes
 * it with SESSION_ENDED_CLOSE once it has ended (signed out elsewhere, revoked by an admin, expired,
 * the user disabled); an upgrade with such a token is closed the same way (a browser can't read a
 * refused upgrade's 401, which looks like any dropped connection). That close is final: no reconnect,
 * nothing held, every pending and later request fails at once, status "signed-out", and
 * "session-ended" fires for the page to sign out (viewer.html: removeAccessToken).
 *
 * Shared requests (#866): identical in-flight studies.render requests (same payload but for
 * `priority`) share one server request - every open asked for its first frame three times (the
 * prefetch queue and twice from the pane) within ~150 ms. Each caller still gets its own promise
 * and requestId. A caller asking at a higher priority than the shared request re-sends it at that
 * priority (the lower copy is cancelled if still queued; whichever answers first wins), and the
 * server hears a cancel only once every sharer has cancelled. A group's server copy is an ordinary
 * request, so a reconnect holds and re-sends it (#856) and its answer still settles the group.
 *
 * Interactive requests (#863): hasPendingInteractive() says whether a pane's own render (an
 * INTERACTIVE_ACTIONS request at "interactive", the server's default for them) is still waiting -
 * StudyStore's background lossless lane holds off while one is. requestCount / lastRequestId name
 * the server request a wsRequest call just made (StudyStore.dedupedGpuFetch keeps it to cancel).
 *
 * Bulk over HTTP (#426): when the server's "ready" frame says `bulkHttp` (render-server http/bulk.js),
 * texture requests (BULK_HTTP_ACTIONS) are sent as a streamed `POST <render>/bulk/<action>`
 * (js/viewer/render-bulk-http.js) instead of over the socket, so a 300 MB volume no longer holds up
 * the interactive frames behind it. Same id, payload (priority included), promise, requestId,
 * cancel() (it aborts the fetch; the server cancels the export) and observers; the token goes in the
 * Authorization header. At most BULK_HTTP_MAX_CONCURRENT at once (an HTTP/1.1 host allows the
 * browser 6 connections; production's load balancer speaks HTTP/2). A transport failure (not an
 * answer the websocket would give too) re-sends the request over the socket; BULK_HTTP_MAX_FAILURES
 * in a row turn the HTTP path off for the page. An HTTP request isn't on the socket, so a reconnect
 * neither fails nor re-sends it, and it needs no socket while it runs (an idle-closed one stays closed).
 */
class RenderSocket {
  static PROTOCOL_VERSION = 1;
  static HEADER_SIZE = 32;
  static GZIP_THRESHOLD_BYTES = 32768;
  static COMPRESSION = Object.freeze({ none: 0, gzip: 1 });
  static PAYLOAD_TYPE = Object.freeze({ json: 0, text: 1, binary: 2 });
  static IDLE_MS = 10 * 60 * 1000;
  static HIDDEN_IDLE_MS = 3 * 60 * 1000;
  static IDLE_CHECK_MS = 30 * 1000;
  static ACTIVITY_EVENTS = Object.freeze(["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]);
  // Every studies.* action that only reads (render-server ws/studies-handler.js). studies.cancel
  // is left out: it names ids on the connection that closed, which the server already dropped.
  static REISSUE_ACTIONS = Object.freeze(new Set([
    "studies.metadata",
    "studies.render",
    "studies.pdf",
    "studies.histogram",
    "studies.mprReformat",
    "studies.imageTexture",
    "studies.imageStackTexture",
    "studies.mprVolumeTexture",
    "studies.movie",
    "studies.register",
  ]));
  // The first send plus two re-sends: about three reconnects' worth (#856).
  static MAX_SENDS = 3;
  // How long a held request waits for a connection: the 1/2/4/8 s backoff plus slow attempts.
  static REISSUE_BUDGET_MS = 30 * 1000;
  // server-shared ws/session-watch.js SESSION_ENDED_CLOSE_CODE.
  static SESSION_ENDED_CLOSE = 4401;
  // See "Shared requests" above. Ranks as render-server's ws/work-scheduler.js PRIORITIES; a
  // studies.render without one runs as "interactive" there (studies-handler.js DEFAULT_PRIORITY).
  static SHARED_ACTIONS = Object.freeze(["studies.render"]);
  static PRIORITY_RANK = Object.freeze({ interactive: 0, thumbnail: 1, texture: 2, prefetch: 3, background: 4 });
  // The actions render-server runs as "interactive" when the request names no priority (#863).
  static INTERACTIVE_ACTIONS = Object.freeze(["studies.render", "studies.pdf", "studies.histogram", "studies.mprReformat"]);
  // See "Bulk over HTTP" above.
  static BULK_HTTP_ACTIONS = Object.freeze(["studies.mprVolumeTexture", "studies.imageStackTexture", "studies.imageTexture"]);
  static BULK_HTTP_MAX_CONCURRENT = 4;
  static BULK_HTTP_MAX_FAILURES = 3;

  static isInteractiveRequest(action, payload) {
    if (!RenderSocket.INTERACTIVE_ACTIONS.includes(action)) return false;
    const priority = payload && typeof payload === "object" ? payload.priority : undefined;
    return priority == null || priority === "interactive";
  }

  constructor(options = {}) {
    this.trackInput = options.trackInput !== false;
    this.ws = null;
    this.wsReady = false;
    this.pingHandle = null;
    this.pingLatencySamplesMs = [];
    this.PING_SAMPLE_WINDOW = 12;
    this.reconnectHandle = null;
    this.reconnectAttempt = 0;
    this.reconnectInFlight = false;
    this.isPageUnloading = false;
    this.sessionEnded = false;
    // id -> { resolve, reject, action, payload, ws, sends, held, heldSince, cancelled }. A held
    // entry is waiting for a connection (#856); every other one is on the socket `ws` it was sent on.
    this.pending = new Map();
    this.heldTimer = null;
    // Shared requests (#866): share key -> group, and each sharer's requestId -> its group.
    this.sharedRequests = new Map();
    this.sharedById = new Map();
    this.listeners = { status: [], ready: [], ping: [], "session-ended": [] };
    // Completion observers for every wsRequest (see onRequestComplete) - viewer-metrics.js.
    this.requestObservers = [];
    // Total bytes of every frame received on any connection this page has opened.
    this.bytesReceived = 0;
    // Server requests made so far and the last one's id (see the class comment, #863).
    this.requestCount = 0;
    this.lastRequestId = null;
    // Bulk over HTTP (#426): the ready frame's bulkHttp (0 = not offered), consecutive transport
    // failures, and requests on it: id -> { controller, cancelled, started }; `bulkHttpQueue` waits for a slot.
    this.bulkHttp = 0;
    // Frame stack slabs (#865): the ready frame's stackSlabBytes (0 = not offered) and stackSlabMinBytes
    // (render-server StudyService; study-store.js planFrameStackSlabs).
    this.stackSlabBytes = 0;
    this.stackSlabMinBytes = 0;
    this.bulkHttpFailures = 0;
    this.bulkHttpDisabled = false;
    this.httpPending = new Map();
    this.bulkHttpQueue = [];
    this.bulkHttpRunning = 0;
    this.lastActivityAt = Date.now();
    this.hiddenSince = null;
    this.idleClosed = false;
    this.idleCloseInProgress = false;
    this.resumePromise = null;
    this._installIdleWatch();
  }

  // ---- idle disconnect (see class comment) ----

  _installIdleWatch() {
    this._onActivityInput = () => this.noteActivity();
    this._watchedWindows = new Set();
    // trackInput false (the worklist warmer): no input watch; requests still count as activity.
    if (this.trackInput) this.watchActivity(window);
    // Hidden state stays the owner page's own: secondary windows (#679) only add input activity.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.hiddenSince = Date.now();
      } else {
        this.hiddenSince = null;
        if (this.trackInput) this.noteActivity();
      }
    });
    if (document.hidden) this.hiddenSince = Date.now();
    this.idleCheckHandle = setInterval(() => this._checkIdle(), RenderSocket.IDLE_CHECK_MS);
  }

  // User input somewhere the viewer is shown: resets the idle timer and reconnects an
  // idle-closed socket. What the watched windows' input listeners call.
  noteActivity() {
    this.lastActivityAt = Date.now();
    if (this.idleClosed) this._resumeFromIdle().catch(() => {});
  }

  // Counts input in another same-origin window (a secondary-screen viewer surface, #679) as
  // activity, like input on this page. Idempotent; unwatchActivity removes the same listeners.
  watchActivity(win) {
    if (!win || this._watchedWindows.has(win)) return;
    this._watchedWindows.add(win);
    for (const type of RenderSocket.ACTIVITY_EVENTS) {
      win.addEventListener(type, this._onActivityInput, { capture: true, passive: true });
    }
  }

  unwatchActivity(win) {
    if (!win || !this._watchedWindows.has(win)) return;
    this._watchedWindows.delete(win);
    for (const type of RenderSocket.ACTIVITY_EVENTS) {
      win.removeEventListener(type, this._onActivityInput, { capture: true });
    }
  }

  _hasInFlightWork() {
    if (this.httpPending.size > 0) return true;
    for (const req of this.pending.values()) {
      if (req.action !== "ping") return true;
    }
    return false;
  }

  // A pane's own render is waiting for its answer (held for a reconnect included), see the class comment.
  hasPendingInteractive() {
    for (const req of this.pending.values()) {
      if (!req.cancelled && RenderSocket.isInteractiveRequest(req.action, req.payload)) return true;
    }
    return false;
  }

  _checkIdle() {
    if (this.isPageUnloading || this.idleClosed || !this.wsReady || !this.ws) return;
    if (this._hasInFlightWork()) return;
    const now = Date.now();
    const idleFor = now - this.lastActivityAt;
    const hiddenFor = this.hiddenSince != null ? now - Math.max(this.hiddenSince, this.lastActivityAt) : 0;
    if (idleFor < RenderSocket.IDLE_MS && hiddenFor < RenderSocket.HIDDEN_IDLE_MS) return;
    console.log(`[render-socket] closing idle connection (idle ${Math.round(idleFor / 1000)} s${this.hiddenSince != null ? ", tab hidden" : ""})`);
    this.idleClosed = true;
    this.idleCloseInProgress = true;
    this.clearReconnectLoop();
    try {
      this.ws.close(1000, "idle");
    } catch (_) {
      // The close listener still runs (or the socket is already gone).
    }
  }

  _resumeFromIdle() {
    if (this.sessionEnded) return Promise.reject(RenderSocket._sessionEndedError());
    if (!this.idleClosed) return Promise.resolve();
    if (this.resumePromise) return this.resumePromise;
    console.log("[render-socket] resuming after idle disconnect");
    this.resumePromise = this.connect()
      .then(() => {
        this.idleClosed = false;
        this.lastActivityAt = Date.now();
      })
      .catch((error) => {
        // Fall back to the normal backoff loop so the viewer keeps trying.
        this.idleClosed = false;
        this._scheduleReconnect(error && error.message ? error.message : "resume failed");
        throw error;
      })
      .finally(() => {
        this.resumePromise = null;
      });
    return this.resumePromise;
  }

  // Registers callback({action, payload, ms, bytes, ok, response, errorCode}) to run after every
  // wsRequest settles: ms is the client-observed round trip, bytes the binary payload size (0 for
  // JSON-only results). Observers run after the caller's own handlers and can't affect them.
  onRequestComplete(callback) {
    this.requestObservers.push(callback);
  }

  _notifyRequestComplete(info) {
    for (const callback of this.requestObservers) {
      try {
        callback(info);
      } catch (error) {
        console.error("[render-socket] request observer threw", error);
      }
    }
  }

  on(event, callback) {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(callback);
  }

  _emit(event, ...args) {
    (this.listeners[event] || []).forEach((cb) => {
      try {
        cb(...args);
      } catch (error) {
        console.error(`[render-socket] listener for "${event}" threw`, error);
      }
    });
  }

  _setStatus(value) {
    this._emit("status", value);
  }

  getAveragePingLatencyMs() {
    if (this.pingLatencySamplesMs.length === 0) return null;
    const total = this.pingLatencySamplesMs.reduce((sum, value) => sum + value, 0);
    return Math.round(total / this.pingLatencySamplesMs.length);
  }

  _recordPingLatencySample(latencyMs) {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    this.pingLatencySamplesMs.push(Math.round(latencyMs));
    if (this.pingLatencySamplesMs.length > this.PING_SAMPLE_WINDOW) {
      this.pingLatencySamplesMs = this.pingLatencySamplesMs.slice(-this.PING_SAMPLE_WINDOW);
    }
    this._emit("ping", latencyMs);
  }

  _resetPingLatencySamples() {
    this.pingLatencySamplesMs = [];
  }

  async _gunzipBytes(bytes) {
    if (!window.DecompressionStream) {
      throw new Error("DecompressionStream is not available in this browser");
    }
    // Piped, not written through a writer whose write()/close() promises nobody awaits: on bytes that are not gzip
    // those two rejected unhandled ("uncaught: The compressed data was not valid") next to this call's own rejection
    // (#1164). Now a bad payload rejects this call once and the caller decides.
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const arrayBuffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  _chooseCompression(payloadLength) {
    if (payloadLength < RenderSocket.GZIP_THRESHOLD_BYTES) return RenderSocket.COMPRESSION.none;
    if (!window.CompressionStream || !window.DecompressionStream) return RenderSocket.COMPRESSION.none;
    return RenderSocket.COMPRESSION.gzip;
  }

  async _gzipBytes(bytes) {
    const stream = new CompressionStream("gzip");
    const writer = stream.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const arrayBuffer = await new Response(stream.readable).arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  async _encodeFrame(payloadType, payloadBytes) {
    let finalPayload = payloadBytes;
    const compression = this._chooseCompression(payloadBytes.length);
    if (compression === RenderSocket.COMPRESSION.gzip) {
      finalPayload = await this._gzipBytes(payloadBytes);
    }

    const frame = new Uint8Array(RenderSocket.HEADER_SIZE + finalPayload.length);
    const view = new DataView(frame.buffer);
    view.setUint8(0, RenderSocket.PROTOCOL_VERSION);
    view.setUint8(1, 0);
    view.setUint8(2, compression);
    view.setUint8(3, payloadType);
    view.setUint32(20, finalPayload.length, false);
    frame.set(finalPayload, RenderSocket.HEADER_SIZE);
    return frame;
  }

  async _decodeFrame(rawValue) {
    let bytes = null;
    if (rawValue instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawValue);
    } else if (ArrayBuffer.isView(rawValue)) {
      bytes = new Uint8Array(rawValue.buffer, rawValue.byteOffset, rawValue.byteLength);
    } else {
      return null;
    }

    if (bytes.length < RenderSocket.HEADER_SIZE) {
      throw new Error("WS frame too small");
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint8(0);
    if (version !== RenderSocket.PROTOCOL_VERSION) {
      throw new Error("Unsupported WS protocol version");
    }

    const compression = view.getUint8(2);
    const payloadType = view.getUint8(3);
    const payloadLength = view.getUint32(20, false);
    const payloadStart = RenderSocket.HEADER_SIZE;
    const payloadEnd = payloadStart + payloadLength;
    if (bytes.length < payloadEnd) {
      throw new Error("WS frame payload incomplete");
    }

    let payloadBytes = bytes.subarray(payloadStart, payloadEnd);
    if (compression === RenderSocket.COMPRESSION.gzip) {
      payloadBytes = await this._gunzipBytes(payloadBytes);
    } else if (compression !== RenderSocket.COMPRESSION.none) {
      throw new Error("Unsupported WS compression");
    }

    return { payloadType, payloadBytes };
  }

  _decodeBinaryEnvelope(rawValue) {
    let bytes = null;
    if (rawValue instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawValue);
    } else if (ArrayBuffer.isView(rawValue)) {
      bytes = new Uint8Array(rawValue.buffer, rawValue.byteOffset, rawValue.byteLength);
    } else {
      return null;
    }

    if (bytes.length < 4) {
      throw new Error("Invalid binary websocket payload");
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const metaLength = view.getUint32(0, false);
    if (bytes.length < 4 + metaLength) {
      throw new Error("Incomplete binary websocket metadata");
    }

    const metaBytes = bytes.subarray(4, 4 + metaLength);
    const dataBytes = bytes.subarray(4 + metaLength);
    const meta = JSON.parse(new TextDecoder().decode(metaBytes));
    return { meta, dataBytes };
  }

  // Returns the response promise; `promise.requestId` is the id `cancel()` takes. The server's
  // work scheduler reports queueMs/workMs on scheduled actions (see render-server's
  // ws/work-scheduler.js); observers get them too.
  wsRequest(action, payload) {
    if (RenderSocket.SHARED_ACTIONS.includes(action) && payload && typeof payload === "object") return this._sharedRequest(action, payload);
    return this._observedRequest(action, payload);
  }

  // One server request, reported to the observers (so metrics count what went over the wire, not
  // how many callers shared it).
  _observedRequest(action, payload) {
    const startedAt = performance.now();
    const id = createGUID();
    this.requestCount += 1;
    this.lastRequestId = id;
    const promise = this._useBulkHttp(action) ? this._bulkRequest(id, action, payload) : this._wsRequest(id, action, payload);
    promise.requestId = id;
    if (this.requestObservers.length > 0) {
      promise.then(
        (response) => this._notifyRequestComplete({
          action, payload, ok: true, response,
          ms: performance.now() - startedAt,
          // Over HTTP the bytes as sent (the browser decoded the gzip), like the socket's frame.
          bytes: response && Number.isFinite(response.wireBytes) ? response.wireBytes : response && response.dataBytes instanceof Uint8Array ? response.dataBytes.length : 0,
        }),
        (error) => this._notifyRequestComplete({
          action, payload, ok: false, response: null, bytes: 0,
          ms: performance.now() - startedAt,
          errorCode: error && error.code ? error.code : null,
        }),
      );
    }
    return promise;
  }

  // Asks the server to drop requests (ids from wsRequest's promise.requestId) - their promises then
  // reject with code "CANCELLED". Fire-and-forget. A queued one is dropped; one that already started
  // stops at its next safe point and sends no body (render-server since #863; an older one lets it
  // complete as usual). A held request (#856) is on no server and rejects here; every
  // cancelled one is marked so a disconnect before the server's answer doesn't re-send it.
  // A shared request (#866) is cancelled only once all its sharers cancelled; until then a
  // cancelled sharer just gets the result like the others.
  cancel(ids) {
    const requests = new Set();
    for (const id of (ids || []).filter(Boolean)) {
      const group = this.sharedById.get(id);
      if (!group) {
        requests.add(id);
        continue;
      }
      const sharer = group.sharers.get(id);
      if (sharer) sharer.cancelled = true;
      if (!group.cancelRequested && [...group.sharers.values()].every((other) => other.cancelled)) {
        group.cancelRequested = true;
        for (const serverId of group.serverIds) requests.add(serverId);
      }
    }
    this._cancelRequests([...requests]);
  }

  // Per request: held -> rejected here, never sent; on the server -> studies.cancel; over HTTP
  // (#426) -> the fetch is aborted (the server cancels it when the request goes away).
  _cancelRequests(ids) {
    const list = (ids || []).filter(Boolean);
    if (list.length === 0) return;
    const onServer = [];
    for (const id of list) {
      const http = this.httpPending.get(id);
      if (http) {
        http.cancelled = true;
        http.controller.abort();
        continue;
      }
      const req = this.pending.get(id);
      if (!req) continue;
      req.cancelled = true;
      if (req.held) {
        this.pending.delete(id);
        req.reject(RenderSocket._cancelledError());
      } else {
        onServer.push(id);
      }
    }
    if (onServer.length === 0 || !this.wsReady) return;
    this.wsRequest("studies.cancel", { ids: onServer }).catch(() => {});
  }

  static _cancelledError() {
    const error = new Error("Request cancelled by the client before it started");
    error.code = "CANCELLED";
    return error;
  }

  // A request with no connection to go on. Code PAGE_UNLOADING when the page is being left (teardownForUnload): nothing
  // failed that anyone needs to hear about, so callers that report load errors skip it (#1217: the viewer logged "WebSocket
  // disconnected" for a render still in flight when the reader went back to the worklist, and "WebSocket is not connected"
  // for one a pane started during the unload).
  _connectionError(message = "WebSocket disconnected") {
    const error = new Error(message);
    if (this.isPageUnloading) error.code = "PAGE_UNLOADING";
    return error;
  }

  _canReissue(action) {
    return RenderSocket.REISSUE_ACTIONS.has(action);
  }

  // A reconnect loop is running (not idle, not leaving): a new request can wait for it (#856).
  _isReconnecting() {
    return !this.isPageUnloading && !this.idleClosed && !!(this.reconnectHandle || this.reconnectInFlight);
  }

  _hold(id, req) {
    req.held = true;
    if (req.heldSince == null) req.heldSince = Date.now();
    this.pending.set(id, req);
    this._armHeldTimer();
  }

  // One timer for every held request: fires at the oldest one's deadline, fails what is past it.
  _armHeldTimer() {
    if (this.heldTimer) {
      clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
    let oldest = null;
    for (const req of this.pending.values()) {
      if (req.held && (oldest == null || req.heldSince < oldest)) oldest = req.heldSince;
    }
    if (oldest == null) return;
    const delayMs = Math.max(0, oldest + RenderSocket.REISSUE_BUDGET_MS - Date.now());
    this.heldTimer = setTimeout(() => {
      this.heldTimer = null;
      this._failHeld(Date.now() - RenderSocket.REISSUE_BUDGET_MS);
      this._armHeldTimer();
    }, delayMs);
  }

  // Rejects held requests held since `cutoff` or earlier (every one without it).
  _failHeld(cutoff = Infinity) {
    for (const [id, req] of this.pending.entries()) {
      if (!req.held || req.heldSince > cutoff) continue;
      this.pending.delete(id);
      req.reject(this._connectionError());
    }
  }

  // Socket `ws` closed: of the requests sent on it, reject what can't wait for the next
  // connection and hold the rest. Held ones keep waiting, their budget unchanged.
  _onSocketClosed(ws) {
    for (const [id, req] of this.pending.entries()) {
      if (req.held || req.ws !== ws) continue;
      if (req.cancelled) {
        this.pending.delete(id);
        req.reject(RenderSocket._cancelledError());
      } else if (!this.isPageUnloading && this._canReissue(req.action) && req.sends < RenderSocket.MAX_SENDS) {
        this._hold(id, req);
      } else {
        this.pending.delete(id);
        req.reject(this._connectionError());
      }
    }
  }

  // A connection is up: send every held request on it, same id, action and payload.
  _flushHeld() {
    const held = [];
    for (const [id, req] of this.pending.entries()) {
      if (req.held) held.push([id, req]);
    }
    if (held.length === 0) return;
    console.log(`[render-socket] re-sending ${held.length} request(s) after reconnect`);
    for (const [id, req] of held) {
      req.held = false;
      req.heldSince = null;
      this._send(id, req);
    }
    this._armHeldTimer();
  }

  _send(id, req) {
    req.sends += 1;
    const ws = this.ws;
    req.ws = ws;
    (async () => {
      const payloadObj = { id, action: req.action, payload: req.payload };
      const payloadBuf = new TextEncoder().encode(JSON.stringify(payloadObj));
      const frame = await this._encodeFrame(RenderSocket.PAYLOAD_TYPE.json, payloadBuf);
      ws.send(frame);
    })().catch((error) => {
      if (this.pending.get(id) !== req) return;
      this.pending.delete(id);
      req.reject(error);
    });
  }

  _sharedRequest(action, payload) {
    const { priority, ...rest } = payload;
    const key = `${action}|${renderSocketStableJson(rest)}`;
    let group = this.sharedRequests.get(key);
    if (!group) {
      group = { key, action, sharers: new Map(), serverIds: new Set(), supersededIds: new Set(), rank: Infinity, cancelRequested: false, error: null };
      this.sharedRequests.set(key, group);
    }
    const id = createGUID();
    const promise = new Promise((resolve, reject) => group.sharers.set(id, { resolve, reject, cancelled: false }));
    promise.requestId = id;
    this.sharedById.set(id, group);
    const rank = Object.prototype.hasOwnProperty.call(RenderSocket.PRIORITY_RANK, priority) ? RenderSocket.PRIORITY_RANK[priority] : 0;
    // A new copy when this caller outranks the one in flight, or joins one already being cancelled
    // (its server copy may be dropped, and this caller hasn't cancelled).
    if (rank < group.rank || group.cancelRequested) this._sendShared(group, payload, rank);
    return promise;
  }

  _sendShared(group, payload, rank) {
    const replaced = [...group.serverIds];
    const alreadyCancelled = group.cancelRequested;
    group.rank = rank;
    group.cancelRequested = false;
    for (const serverId of replaced) group.supersededIds.add(serverId);
    const request = this._observedRequest(group.action, payload);
    group.serverIds.add(request.requestId);
    request.then(
      (response) => this._settleShared(group, request.requestId, response, null),
      (error) => this._settleShared(group, request.requestId, null, error),
    );
    // The copy this one replaces leaves the server's queue if it hasn't started yet.
    if (!alreadyCancelled) this._cancelRequests(replaced);
  }

  // The first answer settles every sharer. An error waits for any other copy still outstanding,
  // and a replaced copy's own CANCELLED is never what the sharers see.
  _settleShared(group, serverId, response, error) {
    group.serverIds.delete(serverId);
    if (this.sharedRequests.get(group.key) !== group) return;
    if (error) {
      if (!group.supersededIds.has(serverId) || !group.error) group.error = error;
      if (group.serverIds.size > 0) return;
    }
    this.sharedRequests.delete(group.key);
    // The slower copy, if it is still queued.
    if (!error) this._cancelRequests([...group.serverIds]);
    for (const [id, sharer] of group.sharers) {
      this.sharedById.delete(id);
      if (error) sharer.reject(group.error);
      else sharer.resolve(response);
    }
  }

  // ---- bulk over HTTP (#426, see the class comment) ----

  _useBulkHttp(action) {
    return this.bulkHttp >= 1 && !this.bulkHttpDisabled && !this.isPageUnloading && !this.sessionEnded
      && RenderSocket.BULK_HTTP_ACTIONS.includes(action)
      && typeof renderBulkHttpRequest === "function" && typeof fetch === "function" && typeof AbortController === "function";
  }

  // Over HTTP, falling back to the socket (same id) on a transport failure. A cancel while it runs
  // rejects with CANCELLED and never falls back.
  async _bulkRequest(id, action, payload) {
    this.lastActivityAt = Date.now();
    const entry = { controller: new AbortController(), cancelled: false, started: false };
    this.httpPending.set(id, entry);
    try {
      await this._bulkSlot(entry);
      const token = getStoredBearerToken();
      if (!token) throw new Error("No stored bearer token");
      const response = await renderBulkHttpRequest({
        baseUrl: renderBulkHttpBase(getRenderWsHost()),
        token,
        action,
        id,
        payload,
        signal: entry.controller.signal,
      });
      this.bulkHttpFailures = 0;
      if (Number.isFinite(response.wireBytes)) this.bytesReceived += response.wireBytes;
      return response;
    } catch (error) {
      // The session ended while it ran (#407, _endSession aborted it): final, no socket re-send.
      if (entry.sessionEnded || this.sessionEnded) throw RenderSocket._sessionEndedError();
      if (entry.cancelled || (error && error.code === "CANCELLED")) throw RenderSocket._cancelledError();
      if (error && error.bulkAnswer) {
        this.bulkHttpFailures = 0;
        throw error;
      }
      this.bulkHttpFailures += 1;
      if (this.bulkHttpFailures >= RenderSocket.BULK_HTTP_MAX_FAILURES && !this.bulkHttpDisabled) {
        this.bulkHttpDisabled = true;
        console.warn(`[render-socket] bulk over HTTP failed ${this.bulkHttpFailures} times in a row; textures go over the socket from now on`);
      }
      console.warn(`[render-socket] ${action} over HTTP failed (${error && error.message ? error.message : error}); re-sending it over the socket`);
    } finally {
      if (this.httpPending.get(id) === entry) this.httpPending.delete(id);
      if (entry.started) {
        this.bulkHttpRunning -= 1;
        this._pumpBulkSlots();
      } else {
        this.bulkHttpQueue = this.bulkHttpQueue.filter((waiting) => waiting.entry !== entry);
      }
    }
    // Outside the try (only a transport failure gets here): from now on an ordinary socket request,
    // which cancel() reaches in `pending`.
    return this._wsRequest(id, action, payload);
  }

  // Resolves once this request may start its fetch (BULK_HTTP_MAX_CONCURRENT); rejects with CANCELLED
  // when it is cancelled while it waits.
  _bulkSlot(entry) {
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(RenderSocket._cancelledError());
      entry.controller.signal.addEventListener("abort", onAbort, { once: true });
      this.bulkHttpQueue.push({ entry, start: () => {
        entry.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      } });
      this._pumpBulkSlots();
    });
  }

  _pumpBulkSlots() {
    while (this.bulkHttpRunning < RenderSocket.BULK_HTTP_MAX_CONCURRENT && this.bulkHttpQueue.length > 0) {
      const next = this.bulkHttpQueue.shift();
      if (next.entry.cancelled) continue;
      next.entry.started = true;
      this.bulkHttpRunning += 1;
      next.start();
    }
  }

  async _wsRequest(id, action, payload) {
    if (this.sessionEnded) throw RenderSocket._sessionEndedError();
    if (action !== "ping") this.lastActivityAt = Date.now();
    if (this.idleClosed) {
      if (action === "ping" || action === "studies.cancel") throw new Error("WebSocket is idle");
      await this._resumeFromIdle();
    }
    return new Promise((resolve, reject) => {
      const req = { resolve, reject, action, payload, ws: null, sends: 0, held: false, heldSince: null, cancelled: false };
      if (!this.wsReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        // Mid-reconnect, a read waits for the connection instead of failing the open (#856).
        if (this._canReissue(action) && this._isReconnecting()) {
          this._hold(id, req);
          return;
        }
        reject(this._connectionError("WebSocket is not connected"));
        return;
      }
      this.pending.set(id, req);
      this._send(id, req);
    });
  }

  _resolveAsync(callback) {
    setTimeout(callback, 0);
  }

  // `errorCode` (see shared-server/ws/server.js's sendError) is a distinct, optional
  // machine-readable string reason - e.g. "GPU_VOLUME_TOO_LARGE" - separate from the numeric
  // HTTP-style `code`. Attached to the rejected Error's own `.code` so a caller can branch on it
  // (Node's own `error.code` convention) instead of pattern-matching the free-text message.
  _toRejectionError(message) {
    const error = new Error(message.error || "WebSocket request failed");
    if (message.errorCode) error.code = message.errorCode;
    return error;
  }

  async _handleTextResult(message) {
    const pendingReq = this.pending.get(message.id);
    if (!pendingReq) return;

    if (message.type === "error") {
      this.pending.delete(message.id);
      this._resolveAsync(() => pendingReq.reject(this._toRejectionError(message)));
      return;
    }
    if (message.type === "progress") return;
    if (message.type !== "result") return;

    const responseData = message.data;
    this.pending.delete(message.id);
    this._resolveAsync(() => pendingReq.resolve(responseData));
  }

  async _handleBinaryResult(meta, dataBytes) {
    if (!meta || typeof meta !== "object") return;
    const pendingReq = this.pending.get(meta.id);
    if (!pendingReq) return;

    if (meta.type === "error") {
      this.pending.delete(meta.id);
      this._resolveAsync(() => pendingReq.reject(this._toRejectionError(meta)));
      return;
    }
    if (meta.type === "progress") return;
    if (meta.type !== "result") return;

    const responseData = meta.data && typeof meta.data === "object" ? { ...meta.data } : {};
    if (dataBytes instanceof Uint8Array && dataBytes.length > 0) {
      responseData.dataBytes = dataBytes;
    }
    this.pending.delete(meta.id);
    this._resolveAsync(() => pendingReq.resolve(responseData));
  }

  _startPingLoop() {
    if (this.pingHandle) clearInterval(this.pingHandle);
    const sendPing = async () => {
      try {
        const startedAt = performance.now();
        await this.wsRequest("ping", { ts: Date.now() });
        this._recordPingLatencySample(performance.now() - startedAt);
      } catch (_) {
        // Connection errors are handled in close/error listeners.
      }
    };
    sendPing();
    this.pingHandle = setInterval(sendPing, 30000);
  }

  clearReconnectLoop() {
    if (this.reconnectHandle) {
      clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
    this.reconnectInFlight = false;
  }

  _scheduleReconnect(reason) {
    if (this.isPageUnloading || this.sessionEnded) return;
    if (this.wsReady) return;
    if (this.reconnectHandle || this.reconnectInFlight) return;

    this.reconnectAttempt += 1;
    const delayMs = Math.min(30000, 1000 * Math.pow(2, this.reconnectAttempt - 1));
    const reasonText = reason ? ` (${reason})` : "";
    console.warn(`[render-socket] scheduling reconnect attempt ${this.reconnectAttempt} in ${delayMs}ms${reasonText}`);
    this._setStatus("connecting");

    this.reconnectHandle = setTimeout(async () => {
      this.reconnectHandle = null;
      this.reconnectInFlight = true;
      try {
        await this._connectAttemptAny();
        this.reconnectAttempt = 0;
        this.reconnectInFlight = false;
        console.log("[render-socket] reconnect successful");
      } catch (error) {
        this.reconnectInFlight = false;
        const message = error && error.message ? error.message : "Reconnect failed";
        console.warn("[render-socket] reconnect failed:", message);
        this._scheduleReconnect(message);
      }
    }, delayMs);
  }

  _getEndpoints() {
    const token = getStoredBearerToken();
    if (!token) {
      throw new Error("No stored bearer token");
    }
    const tokenQuery = `token=${encodeURIComponent(token)}`;
    return [`${getRenderWsHost()}?${tokenQuery}`];
  }

  _connectAttempt(endpoint) {
    return new Promise((resolve, reject) => {
      try {
        const ws = new WebSocket(endpoint);
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        let readyReceived = false;
        let connectResolved = false;
        let readyFallbackTimeout = null;

        const resolveConnected = () => {
          if (connectResolved) return;
          connectResolved = true;
          // Also the no-ready-frame path: held requests (#856) go out on this connection.
          this._flushHeld();
          resolve();
        };

        const connectionTimeout = setTimeout(() => {
          console.error("[render-socket] connection timeout");
          ws.close();
          reject(new Error("WebSocket connection timeout"));
        }, 10000);

        ws.addEventListener("open", () => {
          clearTimeout(connectionTimeout);
          this.wsReady = true;
          this._resetPingLatencySamples();
          this._setStatus("connected");
          this._startPingLoop();

          readyFallbackTimeout = setTimeout(() => {
            if (!readyReceived) {
              console.warn("[render-socket] ready frame not received; continuing after open");
              resolveConnected();
            }
          }, 1200);
        });

        ws.addEventListener("message", (event) => {
          if (event.data && typeof event.data.byteLength === "number") this.bytesReceived += event.data.byteLength;
          this._decodeFrame(event.data)
            .then((frame) => {
              if (!frame) return;

              if (frame.payloadType === RenderSocket.PAYLOAD_TYPE.binary) {
                const parsedBinary = this._decodeBinaryEnvelope(frame.payloadBytes);
                return this._handleBinaryResult(parsedBinary.meta, parsedBinary.dataBytes);
              }

              if (frame.payloadType === RenderSocket.PAYLOAD_TYPE.json || frame.payloadType === RenderSocket.PAYLOAD_TYPE.text) {
                const messageText = new TextDecoder().decode(frame.payloadBytes);
                const message = JSON.parse(messageText);
                if (message.type === "ready") {
                  readyReceived = true;
                  // Per connection: a reconnect can reach a revision without the bulk route (#426).
                  this.bulkHttp = Number(message.bulkHttp) || 0;
                  // So are stack slabs (#865): a revision without them answers a slab request with the whole stack.
                  this.stackSlabBytes = Number(message.stackSlabBytes) || 0;
                  this.stackSlabMinBytes = Number(message.stackSlabMinBytes) || 0;
                  if (readyFallbackTimeout) {
                    clearTimeout(readyFallbackTimeout);
                    readyFallbackTimeout = null;
                  }
                  this.reconnectAttempt = 0;
                  this.clearReconnectLoop();
                  // Held requests (#856) go out before "ready" listeners queue new work.
                  this._flushHeld();
                  this._emit("ready");
                  resolveConnected();
                  return;
                }
                return this._handleTextResult(message);
              }
            })
            .catch((error) => {
              console.error("[render-socket] error handling frame:", error);
            });
        });

        ws.addEventListener("close", (event) => {
          clearTimeout(connectionTimeout);
          if (readyFallbackTimeout) {
            clearTimeout(readyFallbackTimeout);
            readyFallbackTimeout = null;
          }
          if (event && event.code === RenderSocket.SESSION_ENDED_CLOSE) {
            this._endSession(ws);
            if (!readyReceived && !connectResolved) reject(RenderSocket._sessionEndedError());
            return;
          }
          this._onSocketClosed(ws);
          // A superseded socket closing late leaves the current connection's state alone; what it
          // held goes out on that connection if it is up.
          if (ws !== this.ws) {
            this.idleCloseInProgress = false;
            if (this.wsReady) this._flushHeld();
            if (!readyReceived && !connectResolved) reject(new Error("WebSocket closed before ready"));
            return;
          }
          const holding = [...this.pending.values()].some((req) => req.held);
          this.wsReady = false;
          this._resetPingLatencySamples();
          const closedForIdle = this.idleCloseInProgress;
          this.idleCloseInProgress = false;
          // Requests waiting to be re-sent: show the reconnect, not an error (#856).
          this._setStatus(closedForIdle ? "idle" : holding ? "connecting" : "disconnected");
          if (this.pingHandle) {
            clearInterval(this.pingHandle);
            this.pingHandle = null;
          }

          if (!readyReceived && !connectResolved) {
            reject(new Error("WebSocket closed before ready"));
            return;
          }

          if (closedForIdle) {
            // A read that raced the idle close: reconnect for it rather than strand it.
            if (holding) this._resumeFromIdle().catch(() => {});
            return;
          }
          this._scheduleReconnect("socket closed");
        });

        ws.addEventListener("error", () => {
          clearTimeout(connectionTimeout);
          this._setStatus("disconnected");
          reject(new Error("WebSocket connection error"));
        });
      } catch (error) {
        this._setStatus("disconnected");
        reject(error);
      }
    });
  }

  // The server ended the session (SESSION_ENDED_CLOSE): stop for good. Everything pending or held fails
  // now, nothing reconnects (not the backoff loop, not an idle resume, not a new request).
  _endSession(ws) {
    if (this.sessionEnded) return;
    this.sessionEnded = true;
    console.warn("[render-socket] session ended by the server; not reconnecting");
    this.clearReconnectLoop();
    if (this.heldTimer) {
      clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id);
      req.reject(RenderSocket._sessionEndedError());
    }
    // Bulk over HTTP (#426): abort the fetches; _bulkRequest rejects them with SESSION_ENDED.
    for (const entry of this.httpPending.values()) {
      entry.sessionEnded = true;
      try { entry.controller.abort(); } catch (_) { /* already aborted */ }
    }
    if (this.pingHandle) {
      clearInterval(this.pingHandle);
      this.pingHandle = null;
    }
    if (ws === this.ws) this.wsReady = false;
    this.idleClosed = false;
    this.idleCloseInProgress = false;
    this._setStatus("signed-out");
    this._emit("session-ended");
  }

  static _sessionEndedError() {
    const error = new Error("Session ended");
    error.code = "SESSION_ENDED";
    return error;
  }

  async _connectAttemptAny() {
    if (this.sessionEnded) throw RenderSocket._sessionEndedError();
    const endpoints = this._getEndpoints();
    let lastError = null;
    for (const endpoint of endpoints) {
      try {
        await this._connectAttempt(endpoint);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("Failed to connect to WebSocket");
  }

  // options.attempts (default 1): the viewer's first connect tries a few times with the same
  // 1/2/4 s backoff as a reconnect, so one failed handshake doesn't fail the open (#856).
  async connect(options = {}) {
    const attempts = Math.max(1, options.attempts || 1);
    this._setStatus("connecting");
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this._connectAttemptAny();
        return;
      } catch (error) {
        if (attempt >= attempts || this.isPageUnloading || this.sessionEnded) throw error;
        const delayMs = 1000 * Math.pow(2, attempt - 1);
        console.warn(`[render-socket] connect attempt ${attempt} failed (${error && error.message ? error.message : error}); retrying in ${delayMs}ms`);
        this._setStatus("connecting");
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  teardownForUnload() {
    this.isPageUnloading = true;
    this.clearReconnectLoop();
    if (this.heldTimer) {
      clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
    this._failHeld();
    if (this.idleCheckHandle) {
      clearInterval(this.idleCheckHandle);
      this.idleCheckHandle = null;
    }
    if (this.pingHandle) {
      clearInterval(this.pingHandle);
      this.pingHandle = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {
        // Ignore close errors during unload.
      }
    }
  }
}

// JSON with object keys sorted, so two payloads built in a different key order share a key (#866).
function renderSocketStableJson(value) {
  if (Array.isArray(value)) return `[${value.map(renderSocketStableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${renderSocketStableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}
