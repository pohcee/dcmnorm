/**
 * The measurement report that a save of measurements writes beside the presentation states (measurement-part.js, which
 * calls this one; src/core/objects/measurement-report.js builds it): one for a user and a study, with all that they have saved
 * on images. It is made from the measurements and never read back into them, so nothing but them decides when it is due:
 *   - with a save of measurements that changes what it says;
 *   - alone, when the one in force says something else than the saved measurements do: storing it failed, or a viewer
 *     that writes none saved them since.
 * A study whose measurements were saved without one isn't due for that alone. One that has a measurement which isn't known here
 * (another computer's, still to come) is left in force beside the new one; the next save replaces both.
 * None is written where the host has its own reporting, or its sink takes no SR (host.writesMeasurementReport).
 *
 * Global `DVMeasurementReportPart` (classic script, after record-versions.js, before measurement-part.js; module.exports in node):
 *   create(host) -> { isDue(), build(c, isKnown), onStored(user, object, stored), isIts(marker), sent(item) }
 */
(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("./record-versions.js") : root.DVRecordVersions);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVMeasurementReportPart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Versions) {
  "use strict";

  const SET = "measurement-report";
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const rootOf = (id) => Versions.rootOf(id);

  function create(host) {
    const MS = () => host.measurementSave();
    const session = new Map(); // user -> Map(sop -> {sop, marker, records}): what this session stored, listed or not
    const failed = new Set(); // the users whose last one wasn't stored
    const sessionOf = (user) => {
      if (!session.has(user)) session.set(user, new Map());
      return session.get(user);
    };

    // The user's reports in force: [{sop, versions: [[id, token]], images, sum}].
    function inForce(metadata, user) {
      if (!metadata || !user) return [];
      const mine = [...sessionOf(user).values()];
      const replaced = new Set(mine.flatMap((o) => listOf(o.marker.supersedes)));
      const named = host.replacedIn(metadata, user);
      const all = new Map();
      for (const o of host.inForce(metadata, user, SET)) all.set(o.sop, o);
      for (const o of mine) if (!o.marker.empty && !named.has(o.sop)) all.set(o.sop, o);
      return [...all.values()]
        .filter((o) => !replaced.has(o.sop))
        .map(({ sop, records }) => ({
          sop,
          versions: listOf(records && records.versions).filter(Array.isArray),
          images: listOf(records && records.images),
          sum: records && records.sum,
        }));
    }

    function isDue() {
      const user = host.ctx().me;
      if (!user || !host.writesMeasurementReport()) return false;
      if (failed.has(user)) return true;
      const found = inForce(host.currentMetadata(), user);
      if (!found.length) return false;
      if (found.some((o) => host.mustBuildAgain(o.sop))) return true;
      const said = new Set(found.flatMap((o) => o.versions.map(([id, token]) => `${rootOf(id)}\n${token}`)));
      return MS()
        .ownRecords()
        .some((r) => r.gsps && r.sopClass && MS().isReported(r) && !said.has(`${rootOf(r.id)}\n${MS().tokenOf(r)}`));
    }

    /** isKnown(root id): whether the page or the study's saved measurements have this one, or did. -> the object, or null */
    function build(c, isKnown) {
      if (!host.writesMeasurementReport()) return null;
      const O = host.objectsApi();
      const index = MS().sopIndex(c.metadata);
      const list = MS()
        .reportedMeasurements(MS().ownRecords(), { metadataFor: (sop) => index.get(sop) || null, skip: O.measurementGspsSkip })
        .filter(O.hasReportValue);
      const old = inForce(c.metadata, c.user).filter((o) => o.versions.every(([id]) => isKnown(rootOf(id))));
      const versions = list.map((m) => [String(m.id), Versions.markToken(m)]);
      const sum = Versions.hashOf(JSON.stringify(list.map((m, i) => [...versions[i], m.label, m.stats || null, m.sopClass, m.modality])));
      const isSame = old.length === 1 && old[0].sum === sum && !failed.has(c.user) && !host.mustBuildAgain(old[0].sop);
      if (isSame || (!list.length && !old.length)) return null;
      const sent = host.sentSet(c.user, SET).map((item) => item.sop);
      return O.buildMeasurementReport({
        facts: c.facts,
        metadata: c.metadata,
        measurements: list,
        emptyImages: old.flatMap((o) => o.images),
        by: c.by,
        user: c.user,
        supersedes: host.withHidden([...new Set([...old.map((o) => o.sop), ...sent])]),
        versions,
        sum,
        now: c.now,
      });
    }

    const keep = (user, sop, marker, records) => sessionOf(user).set(sop, { sop, marker, records });
    return {
      isDue,
      build,
      onStored(user, object, stored) {
        if (!stored) return void failed.add(user);
        failed.delete(user);
        keep(user, object.sopInstanceUid, host.markerJson(object) || {}, host.recordsJson(object));
      },
      isIts: (marker) => !!marker && marker.set === SET,
      // One of an earlier session that is on its way.
      sent: (item) => keep(item.user, item.sop, { ...item.marker, supersedes: item.supersedes }, item.records),
    };
  }

  return { create };
});
