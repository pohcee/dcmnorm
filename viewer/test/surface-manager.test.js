// The report window of a reading station (src/viewer/surface-manager.js) and a study whose patient's details are corrected while
// it is open.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { SurfaceManager } = require("../src/viewer/surface-manager.js");

test("the report window's patient line follows a correction of its study, and of no other", () => {
  const entry = { studyInstanceUID: "1.2", metadata: { PatientName: "SYNTHETIC^ALPHA", PatientID: "SYN-90" } };
  const told = [];
  const manager = Object.assign(Object.create(SurfaceManager.prototype), {
    _stopped: false, currentEntry: entry, report: { state: "ready", window: { closed: false }, api: { setOwnerStudy: (uid, patient) => told.push([uid, patient.name, patient.id]) } },
  });
  entry.metadata = { PatientName: "SYNTHETIC^BETA", PatientID: "SYN-91" };
  manager.patientChanged(entry);
  manager.patientChanged({ studyInstanceUID: "1.3", metadata: { PatientName: "ANOTHER" } });
  manager.report.window.closed = true;
  manager.patientChanged(entry);
  assert.deepEqual(told, [["1.2", "SYNTHETIC^BETA", "SYN-91"]]);
});
