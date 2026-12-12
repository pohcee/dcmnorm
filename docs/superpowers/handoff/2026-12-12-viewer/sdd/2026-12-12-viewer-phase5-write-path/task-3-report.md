# Task 3 report
Status: DONE_WITH_CONCERNS. One commit: feat(viewer): default sink per provider, identity plugin, hooks as isolated listener lists.
- identity.js (DVIdentity local/ensure/forSession) + modal markup (#dv-identity-modal, -name, -save, -cancel ids) + script tag after hooks.js.
- hooks.js: add/call, accessor properties (assigned listener + added list; reading gives a dispatcher; assigning the dispatcher back clears the assigned one, which keeps the existing test's save/restore from recursing); pre-assigned function adopted. key-images.js and measurement-save.js call DVHooks.call.
- open-shell.js: opened resolves {source, studyUid, provider} (null for host source). start.js: default sink chosen after opened and before startViewer; sink()/identity() added; docs/viewer.md line updated.
- directory.js: `created` flag; cleanup only if created AND file still 0 bytes (re-check, since the flag alone is always true on the write path). New test with a concurrently filled file: RED against old code (1 fail), GREEN now.
Tests: npm test 121 pass; test:ui 15 pass, also on built site. seam tests run start.js in a vm context with a fake window and the real defaultSinkFor.
Concerns: identity/hooks tests were written after the implementation (not RED-first). Identity modal is Bootstrap-shown via jQuery when present, else style.display; not exercised in a real browser (no UI test opens it yet).

## Fix round 1
1. identity.ensure: hidden.bs.modal (Bootstrap) / Escape (no jQuery) is a Cancel; all listeners detached on settle; Enter ignored while isComposing. Unit tests + Playwright spec "identity modal: Esc cancels, a name and Enter resolves".
2. hooks: getter returns the assigned function, else the dispatcher. The assigned function runs through a wrapper that sets a re-entrancy flag, and call() returns at once while it is set, so chained `prev(r)` runs each listener once. Chaining test added (including a second chain level).
3. directory.js: `created` set only in the NotFound branch; cleanup only when created and still 0 bytes. Pre-existing 0-byte file replaced on success, left in place on failure (tests updated/added).
4. docs/viewer.md documents dv-identity-name and host-identity bypass.
Commands: `npm test` -> 125 pass, 0 fail; `npm run test:ui` -> 16 passed.
