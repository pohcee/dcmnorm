# Task 8 report
Spec `files picked without a folder save as a download and re-open together` added to viewer/test/ui/write-path.spec.js (covers sink kind, zip name regex, 2 zip entries, PR/KO thumbs, state().downloaded + note, reopen without zip -> badge >0, reopen with zip -> own editable length, stored key image, badge empty, note gone).
Gate result: NOT first-run green. Exposed bug: reconcile in study-save.js cleared c.downloaded but never refreshed the UI, so the "Downloaded" note stayed visible. Fix: notify() there. Node test "the Downloaded note goes when the downloaded files turn up in the study" (RED without fix, GREEN with). test/study-save.test.js viewer() helper now accepts opts.doc.
npm test 192 pass; test:ui 30 pass.
