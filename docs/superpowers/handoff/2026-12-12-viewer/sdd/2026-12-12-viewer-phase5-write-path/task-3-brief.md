### Task 3: `start()` wiring: the default sink, the identity plugin, hooks as listener lists

**Files:**
- Create: `viewer/src/viewer/identity.js`, global `DVIdentity`, a classic script.
- Modify:
  - `viewer/src/start.js`:
    - `sink`: an object is the host's own; `null` means none;
    - `undefined` with an opened **provider** (the pickers or a host `provider`) means `DVSinks.defaultSinkFor(provider)`,
      chosen once `shell.opened` resolves and before `startViewer`;
    - `undefined` with a host **source** means none (F4);
    - `DcmnormViewer.sink()` returns the sink in effect, and `DcmnormViewer.identity()` the identity.
  - `viewer/src/viewer/open-shell.js`: `opened` resolves `{source, studyUid, provider}` (`provider` null for a host
    source).
  - `viewer/src/viewer/hooks.js` (F3):
    - `DVHooks.add(name, fn) -> off` and `DVHooks.call(name, ...args)`. `call` runs every registered function, each in its
      own try/catch, and a throw is logged with one `console.error`.
    - Assigning `DVHooks.onMeasurementsChanged = fn` (a setter) still works: it replaces the one "assigned" listener and
      keeps `add`ed ones. A function assigned before the script ran is adopted the same way.
  - `viewer/src/viewer/key-images.js` (line ~218) and `viewer/src/viewer/measurement-save.js` (line ~351): call
    `DVHooks.call("onKeyImagesChanged", ...)` / `DVHooks.call("onMeasurementsChanged", ...)` instead of the slot.
  - `viewer/app/index.html`:
    - `<script src="../src/viewer/identity.js">` after `hooks.js` (F14b);
    - the identity modal markup (`#dv-identity-modal`: one text input `#dv-identity-name`, Save and Cancel).
- Test: `viewer/test/identity.test.js`; additions to `viewer/test/seam.test.js`.

**Interfaces:**
- Produces: the `identity` plugin contract (spec §5.4): `{ current(): {name: string, id?: string} | null |
  Promise<...> }`.
- Produces: `DVIdentity.local(storage) -> {current(), set(name), clear()}`, backed by localStorage key `dv-identity-name`.
- Produces: `DVIdentity.ensure(identity, {doc}) -> Promise<{name, id?, key}>`.
  - It returns the current identity, or else shows `#dv-identity-modal` and resolves after the user saves a non-empty name
    (trimmed, at most 64 characters).
  - It rejects with `AbortError` on Cancel.
  - `key` is `(id || name).toLowerCase()`: the `by` / marker `user`.
- Produces: `DVIdentity.forSession()`, the host's identity plugin when `DcmnormViewer.can("identity")`, else the local one.
- Produces: `DcmnormViewer.sink(): StudySink | null` and `DcmnormViewer.identity(): identity`.
- Produces: `DVHooks.add(name, fn) -> off()`, `DVHooks.call(name, ...args)`, and the assignable
  `DVHooks.onMeasurementsChanged` / `onKeyImagesChanged`.

- [ ] **Step 1: Failing tests:**
  - `identity.test.js`:
    - `local identity` with a fake storage: `current()` is `null`, then after `set("  Ana  ")` it is `{name: "Ana"}`.
    - `ensure` with a fake doc whose modal "Save" is triggered resolves `{name: "Ana", key: "ana"}`.
    - Cancel rejects with `AbortError`.
    - A host identity `{current: () => ({name: "X", id: "U-1"})}` gives key `"u-1"` without opening the modal.
  - `seam.test.js`:
    - `default sink`: a stubbed `DVLocalShell.open` resolving `{provider: {directoryHandle: {}}}` with `createWritable`
      present gives `DcmnormViewer.sink().kind === "directory"`;
    - `start({sink: null})` gives `sink() === null`;
    - a host sink object is returned as is;
    - `a host source without a sink has none`: stubbed `opened` with `provider: null` from `start({source})` gives
      `sink() === null`.
    - `hooks`:
      - with two `add`ed listeners and an assigned one, a throwing first listener doesn't stop the other two, and
        `console.error` gets one call;
      - `off()` removes a listener;
      - assigning `DVHooks.onMeasurementsChanged = fn` twice keeps one assigned listener, and the `add`ed ones survive.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The existing host-provider specs are unchanged.
- [ ] **Step 5: Commit** `feat(viewer): default sink per provider, identity plugin, hooks as isolated listener lists`.

