// Storages that break the host contract, each in one way, to test the conformance suite with (test/conformance-kit.test.js,
// test/ui/conformance.spec.js): `break_` changes a fakeHost() (and the suite's options) so. `fails` are the cases that have to
// fail, and no other; `error` is in what is said. `also`: cases with a viewer that fail for the same reason when every case is
// run (DV_CONFORMANCE=all). `only`: where other cases fail for the same reason, or wait long for the viewer to ask again, these
// are run. `asks`: it is about events or changes(), so case 2 (10 s long) is run with it too. And right storages, RIGHT. Runs in
// a page and in Node.

const studyOf = (host, uid) => host.storage.study(uid);

// Each handle that the storage gives is changed: change(handle, study) -> the methods to put in their place.
function handles(host, change) {
  const { open } = host.storage;
  host.storage.open = async (uid, ...more) => {
    const handle = await open(uid, ...more);
    return Object.assign(handle, change(handle, studyOf(host, uid)));
  };
}

// Each state, snapshot and answer of changes() is changed on its way out.
function told(host, { state = (s) => s, level = (l) => l }) {
  const all = (answer, study) => {
    if (!answer) return answer;
    const out = level({ ...answer }, study);
    if (out.instances) out.instances = out.instances.map((s) => state({ ...s }, study)).filter(Boolean);
    if (out.full) out.full = all(out.full, study);
    return out;
  };
  handles(host, (handle, study) => {
    const { snapshot, changes } = handle;
    return { snapshot: async () => all(await snapshot.call(handle), study), changes: async (since) => all(await changes.call(handle, since), study) };
  });
}

const without = (object, ...names) => Object.fromEntries(Object.entries(object).filter(([name]) => !names.includes(name)));

export const FAULTS = {
  "headers are said to be ready and come only with the first bytes of a study": {
    fails: [1],
    error: /three series are laid out/,
    break_: (host) =>
      handles(host, (handle, study) => {
        const { headers } = handle;
        return {
          async *headers(sops) {
            if ([...study.items.values()].some((item) => item.parts.length)) yield* headers.call(handle, sops);
          },
        };
      }),
  },
  "changes() only knows what it told a listener": {
    asks: true,
    fails: [2],
    error: /the first image, without an event/,
    break_: (host) =>
      handles(host, (handle) => {
        const { subscribe, changes } = handle;
        let heard = false;
        return { subscribe: (fn) => ((heard = true), subscribe.call(handle, fn)), changes: async (since) => (heard ? changes.call(handle, since) : { revision: since }) };
      }),
  },
  "a large object is said to have more than is stored": {
    fails: [3],
    error: /says \d+ bytes are available, and \d+ are there/,
    contract: /available/,
    break_: (host) => told(host, { state: (s) => (s.frames > 1 && s.bytes === "partial" ? { ...s, available: s.size - 1 } : s) }),
  },
  "its prepared frames differ from the images by one grey level": {
    fails: [4],
    error: /looks the same, prepared and not|gave other bytes than were prepared/, // the second where the store was slow
    contract: /bytes are whole|draw identical pixels/, // as the error
    break_(host) {
      const { prepare } = host;
      const brighter = (a) => ({ ...a, bytes: new Uint8Array(a.bytes).map((b, i) => (i % 2 ? b : b ^ 1)).buffer });
      host.prepare = (uid, assets) => prepare(uid, assets.map((a) => (a.key.kind === "frames" ? brighter(a) : a)));
    },
  },
  "its prepared store keeps nothing": {
    fails: [4],
    error: /comes from the prepared store/,
    break_: (host) => (host.prepare = () => {}),
  },
  "its prepared store keeps nothing, and takes 1.5 s to say so": {
    fails: [4],
    error: /comes from the prepared store/,
    break_(host) {
      host.prepare = () => {};
      studies(host, (study) => (study.prepared.before = (call) => (call === "get" ? later(1500) : undefined)));
    },
  },
  // The viewer can't use them, and for a while it doesn't ask for them: that alone looks like a slow store.
  "its prepared frames name another content, and a thumbnail comes after 1.5 s": {
    fails: [4],
    error: /comes from the prepared store.*`from`/,
    break_: (host) =>
      studies(host, (study) => {
        const { prepared } = study;
        const { get } = prepared.store;
        prepared.before = (call, key) => (call === "get" && key.kind === "thumb" ? later(1500) : undefined);
        prepared.store.get = async (key, formats) => {
          const given = await get(key, formats);
          return given && key.kind === "frames" ? { ...given, from: given.from.map((f) => ({ ...f, content: `${f.content}-other` })) } : given;
        };
      }),
  },
  "its prepared frames have other bytes, and come after 1.5 s": {
    fails: [4],
    error: /comes from the prepared store.*bytes/,
    break_(host) {
      const { prepare } = host;
      const other = (a) => ({ ...a, bytes: new Uint8Array(a.bytes).map((b, i) => (i % 2 ? b : b ^ 1)).buffer });
      host.prepare = (uid, assets) => prepare(uid, assets.map((a) => (a.key.kind === "frames" ? other(a) : a)));
      studies(host, (study) => (study.prepared.before = (call, key) => (call === "get" && key.kind === "frames" ? later(1500) : undefined)));
    },
  },
  "its prepared store gives what it has, whatever it is made of": {
    fails: [5],
    error: /the store doesn't give the \w+ asset with another/,
    contract: /only if its format is in the list/,
    break_: (host) => studies(host, (study) => (study.prepared.careless = true)),
  },
  "a study that grows is taken back, to be opened again": {
    fails: [6],
    error: /"revoked"/,
    break_(host) {
      const { list } = host;
      host.list = (uid, objects, more) => {
        const grows = studyOf(host, uid).items.size > 0;
        list(uid, objects, more);
        if (grows) host.revoke(uid, "storage-cleared");
      };
    },
  },
  "a study is taken back for another reason than the host's": {
    fails: [7],
    error: /the reason "access", not "signed-out"/,
    break_(host) {
      const { revoke } = host;
      host.revoke = (uid) => revoke(uid, "signed-out");
    },
  },
  "a study that was taken back keeps a file in use": {
    fails: [7],
    only: [7],
    error: /every file can be deleted: not within/,
    contract: /can't be deleted/,
    break_(host) {
      const { revoke } = host;
      host.revoke = async (uid, reason) => {
        const [{ parts: [{ handle }] }] = studyOf(host, uid).items.values();
        revoke(uid, reason);
        // As soon as the viewer's worker has let it go.
        for (let i = 0; i < 100 && !host.writing; i += 1) {
          host.writing = await handle.createWritable().catch(() => null);
          if (!host.writing) await later(10);
        }
      };
    },
  },
  "a study that was taken back isn't told": {
    fails: [7, "revocation"],
    only: [7, "revocation"],
    contract: /every open handle of that study has been told/,
    break_: (host) => (host.revoke = (uid, reason) => void (studyOf(host, uid).revoked = reason)),
  },
  "only the first handle is told that a study was taken back": {
    fails: ["revocation"],
    error: /told 1 of 2 open handles/,
    contract: /every open handle of that study has been told/,
    break_(host) {
      host.revoke = (uid, reason) => {
        studyOf(host, uid).revoked = reason;
        [...host.storage.opened].find((handle) => handle.studyUid === uid).tell({ type: "revoked", reason });
      };
    },
  },
  "a study that was taken back can be opened again": {
    fails: ["revocation"],
    error: /open\(\) gives it again/,
    contract: /DV_ACCESS_DENIED/,
    break_(host) {
      const { revoke } = host;
      host.revoke = (uid, reason) => {
        revoke(uid, reason);
        studyOf(host, uid).revoked = null;
      };
    },
  },
  "a study that was taken back is refused as a fault of the storage": {
    fails: ["revocation"],
    error: /rejects with the code "DV_STORAGE_FAILED"/,
    contract: /DV_ACCESS_DENIED.*DV_STUDY_NOT_FOUND/,
    break_(host) {
      const { open } = host.storage;
      host.storage.open = (uid, more) => open(uid, more).catch((error) => {
        throw error.code === "DV_ACCESS_DENIED" ? Object.assign(new Error("no"), { code: "DV_STORAGE_FAILED" }) : error;
      });
    },
  },
  "a handle that is closed ends the events of the study's other handles": {
    fails: ["revocation"],
    error: /told 0 of 2 open handles/,
    contract: /every open handle of that study has been told/,
    break_: (host) =>
      handles(host, (handle) => {
        const { close } = handle;
        return {
          close() {
            close.call(handle);
            for (const other of host.storage.opened) if (other.studyUid === handle.studyUid) other._listeners.clear();
          },
        };
      }),
  },
  "a header has the name and ID of the patient whose study is open too": {
    fails: ["studies"],
    error: /two studies were open at once, and the header of .* has "SYNTHETIC\^GAMMA" as \(0010,0010\), the object "SYNTHETIC\^ALPHA"/,
    contract: /Opening a prior is `open`/,
    break_: (host) =>
      handles(host, (handle) => {
        const { headers } = handle;
        return {
          async *headers(sops) {
            const other = [...host.storage.opened].find((h) => h.studyUid !== handle.studyUid);
            const [item] = other ? studyOf(host, other.studyUid).items.values() : [];
            const { "00100010": name, "00100020": id } = item ? item.given : {};
            for await (const { sop, dicom } of headers.call(handle, sops)) yield { sop, dicom: item ? { ...dicom, "00100010": name, "00100020": id } : dicom };
          },
        };
      }),
  },
  "every handle answers for the study that was opened last": {
    fails: ["studies"],
    error: /the handle of the study \S+ \(SYNTHETIC\^ALPHA\) gives .* of SYNTHETIC\^GAMMA/,
    contract: /Opening a prior is `open`/,
    break_(host) {
      const { open } = host.storage;
      let last = null;
      host.storage.open = async (uid, more) => {
        const handle = await open(uid, more);
        last = handle;
        return {
          studyUid: uid, prepared: handle.prepared, snapshot: () => last.snapshot(), changes: (since) => last.changes(since), headers: (sops) => last.headers(sops),
          readable: (sop) => last.readable(sop), subscribe: (fn) => handle.subscribe(fn), demand: (items) => handle.demand(items), close: () => handle.close(),
        };
      };
    },
  },
  "related() goes by the patient's name alone": {
    fails: ["other-patient"],
    error: /names the study \S+ of SYNTHETIC\^ALPHA \(ID SYN-78, born 1981/,
    contract: /same patient only/,
    break_: (host) => relatedBy(host, (one, other) => one.patientName === other.patientName),
  },
  "related() names every study there is": {
    fails: ["other-patient"],
    also: [8], // the next study's related() names the study before, which is opened again as its prior
    error: /related\(\) of the study of SYNTHETIC\^ALPHA .* names the study \S+ of SYNTHETIC\^GAMMA \(ID SYN-77, born .*\), another patient: a reader would see/,
    contract: /same patient only/,
    break_: (host) => relatedBy(host, () => true),
  },
  "the study before keeps a file in use once the next one is opened": {
    fails: [8],
    error: /every file of the study before can be deleted: not within/,
    contract: /release the previous study's handles/,
    break_(host) {
      const { open } = host.storage;
      const studies = new Set();
      host.storage.open = async (uid, more) => {
        for (const other of studies) {
          if (other === uid || [...host.storage.opened].some((h) => h.studyUid === other)) continue;
          const item = [...studyOf(host, other).items.values()].find((i) => i.parts.length);
          if (!item) continue;
          const { handle } = item.parts[0];
          host.writing = await (handle.createWritable ? handle.createWritable() : handle.createSyncAccessHandle()).catch(() => null);
        }
        studies.add(uid);
        return open(uid, more);
      };
    },
  },
  "a study that was closed can't be opened again": {
    fails: [9],
    also: [4, 5], // they open their study more than once
    error: /in use/,
    break_(host) {
      const { open } = host.storage;
      const had = new Set();
      host.storage.open = async (uid, more) => {
        if (had.has(uid)) throw Object.assign(new Error("the study is in use"), { code: "DV_STORAGE_FAILED" });
        const handle = await open(uid, more);
        const { close } = handle;
        return Object.assign(handle, {
          close() {
            close.call(handle);
            if (![...host.storage.opened].some((h) => h.studyUid === uid)) had.add(uid);
          },
        });
      };
    },
  },

  "the revision doesn't rise for a part of an object": {
    asks: true,
    fails: ["revision"],
    error: /the revision was \d+ and is \d+ after half of/,
    contract: /only ever goes up/,
    break_(host) {
      const quiet = new Map(); // study -> the revisions that aren't counted
      const of = (uid) => quiet.get(uid) || quiet.set(uid, []).get(uid);
      const { clear } = host;
      const shown = (uid, revision) => revision - of(uid).filter((r) => r <= revision).length;
      studies(host, (study) => {
        const { _bytes } = study;
        study._bytes = (item) => {
          const held = item.parts.reduce((n, part) => n + part.length, 0);
          if (held < item.object.bytes.length) of(study.studyUid).push(study.revision + 1);
          _bytes.call(study, item);
        };
      });
      host.clear = (uid) => Promise.resolve(clear(uid)).then(() => quiet.delete(uid));
      handles(host, (handle, study) => {
        const { changes, snapshot, subscribe } = handle;
        const uid = handle.studyUid;
        const known = (answer) => ({ ...answer, revision: shown(uid, answer.revision) });
        return {
          snapshot: async () => known(await snapshot.call(handle)),
          changes: async (since) => {
            let real = since;
            while (shown(uid, real) < since) real += 1;
            return known(await changes.call(handle, Math.min(real, study.revision)));
          },
          subscribe: (fn) => subscribe.call(handle, (event) => fn(event.revision ? { ...event, revision: shown(uid, event.revision) } : event)),
        };
      });
    },
  },
  "the revision never rises": {
    fails: ["revision"],
    only: ["revision"],
    error: /the revision was 1 and is 1/,
    break_(host) {
      handles(host, (handle) => {
        const { changes, snapshot } = handle;
        return { snapshot: async () => ({ ...(await snapshot.call(handle)), revision: 1 }), changes: async () => ({ ...(await changes.call(handle, 0)), revision: 1 }) };
      });
    },
  },
  "changes() goes back ten revisions and doesn't say that it can't go further": {
    asks: true,
    fails: ["changes"],
    error: /leaves out that the instance \S+ changed/,
    contract: /current state of each one that changed/,
    break_: (host) =>
      handles(host, (handle, study) => {
        const { changes } = handle;
        return { changes: async (since) => changes.call(handle, Math.max(since, study.revision - 10)) };
      }),
  },
  "changes() doesn't tell that the list is complete now": {
    fails: ["changes"],
    only: ["changes"],
    error: /doesn't say that the listing is "complete"/,
    break_: (host) =>
      handles(host, (handle) => {
        const { changes } = handle;
        return { changes: async (since) => without(await changes.call(handle, since), "listing", "summary") };
      }),
  },
  "changes() never answers with anything": {
    fails: [2, "changes"],
    only: [2, "changes"],
    break_: (host) => handles(host, () => ({ changes: async (since) => ({ revision: since }) })),
  },
  "an event is told before its change is stored": {
    asks: true,
    fails: ["events"],
    error: /the event came before the change was stored/,
    contract: /an event is a hint/,
    break_(host) {
      const { arrive } = host;
      host.arrive = async (object, available) => {
        const study = studyOf(host, object.study);
        for (const handle of host.storage.opened) if (handle.studyUid === object.study) handle.tell({ type: "changed", revision: study.revision + 1 });
        await later(20);
        return arrive(object, available);
      };
    },
  },
  "an event names the revision before its change": {
    fails: ["events"],
    only: ["events"],
    error: /none names the last revision/,
    break_: (host) =>
      handles(host, (handle) => {
        const { subscribe } = handle;
        return { subscribe: (fn) => subscribe.call(handle, (event) => fn({ ...event, revision: event.revision - 1 })) };
      }),
  },
  "an event has no revision": {
    fails: ["events"],
    only: ["events"],
    error: /has the revision undefined/,
    break_: (host) =>
      handles(host, (handle) => {
        const { subscribe } = handle;
        return { subscribe: (fn) => subscribe.call(handle, ({ type }) => fn({ type })) };
      }),
  },
  "an object's size is that of its pixels": {
    fails: ["bytes"],
    error: /says size \d+, the file \d+/,
    contract: /size: of the whole Part 10 file/,
    break_: (host) => told(host, { state: (s) => ({ ...s, size: s.size - (s.size % 8192) }) }),
  },
  "parts are read from the start of their file": {
    fails: ["bytes"],
    only: ["bytes"],
    error: /are not those of its file, from byte/,
    break_: (host) =>
      handles(host, (handle) => {
        const { readable } = handle;
        return { readable: async (sop) => {
          const given = await readable.call(handle, sop);
          return { ...given, parts: given.parts.map((p) => ({ ...p, offset: 0 })) };
        } };
      }),
  },
  "parts leave a hole": {
    fails: ["bytes"],
    only: ["bytes"],
    error: /leave a hole/,
    break_: (host) =>
      handles(host, (handle) => {
        const { readable } = handle;
        return { readable: async (sop) => {
          const given = await readable.call(handle, sop);
          return { ...given, parts: given.parts.map((p) => ({ ...p, length: p.length - 2 })) };
        } };
      }),
  },
  "a header lacks the birth date without a mark": {
    fails: ["headers"],
    error: /lacks \(0010,0030\)/,
    contract: /A header is complete/,
    break_: (host) => header(host, (dicom) => without(dicom, "00100030")),
  },
  "a header marks a short text as left out": { fails: ["headers"], only: ["headers"], error: /marks \(0020,0010\).* as left out/, break_: (host) => header(host, (dicom) => ({ ...dicom, "00200010": { vr: "SH" } })) },
  "a header has other pixel attributes": { fails: ["headers"], only: ["headers"], error: /\(0028,1052\)/, contract: /MUST NOT alter/, break_: (host) => header(host, (dicom) => ({ ...dicom, "00281052": { vr: "DS", Value: ["-1024"] } })) },
  "a header is another object's": {
    fails: ["headers"],
    only: ["headers"],
    error: /the header of another object/,
    break_: (host) =>
      handles(host, (handle) => ({
        async *headers(sops) {
          for (const [i, sop] of sops.entries()) yield { sop, dicom: studyOf(host, handle.studyUid).items.get(sops[(i + 1) % sops.length]).given };
        },
      })),
  },
  "the summary has its dates as they are displayed": {
    fails: ["summary"],
    error: /says patientBirthDate "1960-01-01", the headers say PatientBirthDate "19600101"/,
    break_: (host) => summary(host, (s) => ({ ...s, patientBirthDate: "1960-01-01" })),
  },
  "the summary is another patient's": { fails: ["summary"], only: ["summary"], error: /says patientName "OTHER\^PERSON"/, break_: (host) => summary(host, (s) => ({ ...s, patientName: "OTHER^PERSON" })) },

  "bytes are replaced under the same content": {
    fails: ["content"],
    also: [4], // assets are made of what is told, and the storage, which knows what it has, doesn't give them
    error: /the same `content` \("c"\) as before/,
    contract: /fingerprint of the file; changes if its bytes do/,
    break_: (host) => told(host, { state: (s) => (s.content ? { ...s, content: "c" } : s) }),
  },
  "bytes are replaced in one step, under the same content": {
    fails: ["content"],
    only: ["content"],
    error: /the same `content`/,
    break_(host) {
      const waiting = new Map();
      const { arrive } = host;
      host.replace = (object) => void waiting.set(object.sop, object);
      host.arrive = async (object) => {
        if (!waiting.delete(object.sop)) return arrive(object);
        const item = studyOf(host, object.study).items.get(object.sop);
        const handle = await host.storage.disk.write(`${object.sop}-other`, object.bytes);
        studyOf(host, object.study).written.add(`${object.sop}-other`);
        item.object = object;
        item.parts = [{ at: 0, handle, offset: 0, length: object.bytes.length }];
        studyOf(host, object.study)._change([item]);
      };
    },
  },
  "other bytes are written over the old ones, in the part that was handed out": {
    fails: ["content"],
    only: ["content"],
    error: /what readable\(\) gave before .* gives other bytes now/,
    contract: /A published part never changes/,
    break_(host) {
      const { arrive } = host;
      const over = new Map();
      host.replace = (object) => {
        const study = studyOf(host, object.study);
        const item = study.items.get(object.sop);
        over.set(object.sop, item.parts[0].name);
        study.replace(object, { header: false });
      };
      host.arrive = async (object, available) => {
        const name = over.get(object.sop);
        if (!name) return arrive(object, available);
        over.delete(object.sop);
        const study = studyOf(host, object.study);
        const item = study.items.get(object.sop);
        item.parts = [{ at: 0, handle: await host.storage.disk.write(name, object.bytes), offset: 0, length: object.bytes.length, name }];
        study._bytes(item, object.bytes.length);
      };
    },
  },
  "there is no content": { fails: ["content"], only: ["content"], error: /no `content`, before and after/, break_: (host) => told(host, { state: (s) => without(s, "content") }) },
  "a replaced object keeps its old bytes": { fails: ["content"], only: ["content"], error: /gives the new bytes of an object that was replaced/, break_: (host) => (host.replace = () => {}) },
  "a header is corrected under the same headerContent": {
    fails: ["correction"],
    also: [4], // assets are made of what is told, and the storage, which knows what it has, doesn't give them
    error: /the same `headerContent` as before/,
    contract: /fingerprint of the header as given/,
    break_: (host) => told(host, { state: (s) => (s.headerContent ? { ...s, headerContent: "h" } : s) }),
  },
  "headerContent is made of the name alone": {
    fails: ["correction"],
    also: [4], // assets are made of what is told, and the storage, which knows what it has, doesn't give them
    error: /the Patient ID was corrected.*the same `headerContent` as before/,
    contract: /changes when an attribute is corrected/,
    break_: (host) => told(host, { state: (s, study) => (s.headerContent ? { ...s, headerContent: study.items.get(s.sop).given["00100010"].Value[0].Alphabetic } : s) }),
  },
  "a correction leaves the summary as it was": {
    fails: ["correction"],
    error: /the Patient ID was corrected, and the summary says so/,
    break_(host) {
      const { correct } = host;
      host.correct = (uid, objects) => correct(uid, objects, { summary: {} });
    },
  },
  "an attribute that was removed is given as left out": {
    fails: ["correction"],
    only: ["correction"],
    error: /the Accession Number was removed/,
    contract: /has been removed/,
    break_: (host) => header(host, (dicom) => ({ "00080050": { vr: "SH" }, ...dicom })),
  },
  "bytes that were taken back are still said to be there": {
    fails: ["withdrawal"],
    error: /its state isn't "complete" any more/,
    contract: /withdrawn and replaced/,
    break_: (host) => (host.withdraw = (object) => void studyOf(host, object.study).items.get(object.sop).parts.pop()),
  },
  "an object that can't be fetched is only waited for": { fails: ["failure"], error: /its state is "failed"/, contract: /or by `failed`/, break_: (host) => (host.fail = () => {}) },
  "a failure has no message": { fails: ["failure"], error: /with the error undefined/, break_: (host) => told(host, { state: (s) => without(s, "error") }) },
  "a removed object is dropped from the list": {
    fails: ["removal"],
    error: /the snapshot doesn't list it any more/,
    contract: /A `removed` instance stays in the list/,
    break_(host) {
      host.remove = (object) => {
        const study = studyOf(host, object.study);
        study.items.delete(object.sop);
        study._change([]);
      };
    },
  },
  "related() rejects for a study without others": {
    fails: ["related"],
    error: /related\(\) failed: no such patient/,
    break_(host) {
      const { related } = host.storage;
      host.storage.related = async (uid, opts) => {
        const named = await related(uid, opts);
        if (!named.length) throw new Error("no such patient");
        return named;
      };
    },
  },
  "related() names a study that isn't there": {
    fails: ["priors"],
    error: /names the study 1\.2\.3, and it can't be opened/,
    contract: /Opening a prior is `open`/,
    break_(host) {
      const { relate } = host;
      host.relate = (uid, summaries) => relate(uid, [...summaries, { studyInstanceUID: "1.2.3", modalities: ["CT"] }]);
    },
  },
  "related() names only studies that are stored": {
    fails: ["priors"],
    error: /doesn't name the study \S+ of the same patient/,
    break_(host) {
      const { relate } = host;
      host.relate = (uid, summaries) => relate(uid, summaries.filter((s) => studyOf(host, s.studyInstanceUID).items.size));
    },
  },
  "demand() throws for a series": {
    fails: ["demand"],
    error: /demand\(.*\) failed: no sop/,
    break_: (host) =>
      handles(host, () => ({
        demand(items) {
          if (items.some((i) => !i.sop)) throw new Error("no sop");
        },
      })),
  },
  "close() throws": {
    fails: ["close"],
    error: /close\(\) failed: nothing to close/,
    break_: (host) =>
      handles(host, (handle) => {
        const { close } = handle;
        return { close() {
          close.call(handle);
          throw new Error("nothing to close");
        } };
      }),
  },
  "a handle is told of events after close()": {
    fails: ["close"],
    error: /its listener was told of \d+ more events/,
    break_: (host) => handles(host, () => ({ close() {} })),
  },
  "clear() does nothing": { fails: ["clear"], error: /clear\(\) resolved, and \d+ of \d+ files|clear\(\) resolved while/, break_: (host) => (host.clear = () => {}) },
  "clear() doesn't say that it failed": {
    fails: ["clear"],
    error: /clear\(\) resolved while a file of the study was open/,
    break_(host) {
      const { clear } = host;
      host.clear = (uid) => clear(uid).catch(() => {});
    },
  },
  "clear() leaves the files that were replaced or taken back": {
    fails: ["clear"],
    error: /clear\(\) resolved, and \d+ of \d+ files of the study are still there/,
    break_(host) {
      const { clear } = host;
      host.clear = (uid) => {
        const study = studyOf(host, uid);
        study.written = new Set([...study.items.values()].flatMap((item) => item.parts.map((p) => p.name)));
        return clear(uid);
      };
    },
  },
  "the file of a part is forgotten when a whole file takes its place": {
    fails: ["clear"],
    error: /clear\(\) resolved, and 1 of \d+ files of the study are still there/,
    break_(host) {
      const { arrive } = host;
      host.arrive = async (object, available) => {
        const study = studyOf(host, object.study);
        const item = study.items.get(object.sop);
        const { parts } = item;
        if (available !== undefined || !parts.length || item.state.bytes === "complete") return arrive(object, available);
        const name = `${object.sop}-whole`;
        const handle = await study._write(name, object.bytes);
        parts.forEach((p) => study.written.delete(p.name));
        item.parts = [{ at: 0, handle, offset: 0, length: object.bytes.length, name }];
        study._bytes(item, object.bytes.length);
      };
    },
  },
  "clear() leaves the files of a removed object": {
    fails: ["clear"],
    error: /clear\(\) resolved, and 1 of \d+ files of the study are still there/,
    break_(host) {
      const { remove } = host;
      host.remove = (object) => {
        const study = studyOf(host, object.study);
        for (const { name } of study.items.get(object.sop).parts) study.written.delete(name);
        remove(object);
      };
    },
  },
  "clear() deletes the files and leaves the study": {
    fails: ["clear"],
    error: /clear\(\) resolved, and the study can still be opened, as SYNTHETIC\^ALPHA's/,
    break_(host) {
      host.clear = async (uid) => {
        const study = studyOf(host, uid);
        for (const name of [...study.written]) {
          await host.storage.disk.remove(name);
          study.written.delete(name);
        }
        for (const item of study.items.values()) study.withdraw(item.state.sop);
      };
    },
  },
  "a header lacks a large element without a mark": {
    fails: ["headers"],
    error: /lacks \(0028,2000\) and doesn't mark it as left out/,
    break_: (host) => header(host, (dicom) => without(dicom, "00282000")),
  },
  "a study that isn't there opens as nothing": {
    fails: ["unknown"],
    error: /gives null/,
    break_(host) {
      const { open } = host.storage;
      host.storage.open = (uid, more) => open(uid, more).catch((error) => {
        if (error.code === "DV_STUDY_NOT_FOUND") return null;
        throw error;
      });
    },
  },
  "a study that isn't there is refused without a code": {
    fails: ["unknown"],
    only: ["unknown"],
    error: /rejects with the code undefined/,
    break_(host) {
      const { open } = host.storage;
      host.storage.open = (uid, more) => open(uid, more).catch((error) => {
        throw new Error(error.message);
      });
    },
  },
};

// related() names each other study of which same(summary, the asked one's) is true.
function relatedBy(host, same) {
  const all = new Map();
  const { list, clear } = host;
  host.list = (uid, objects, more) => (all.set(uid, more.summary), list(uid, objects, more));
  host.clear = async (uid) => {
    await clear(uid);
    all.delete(uid);
  };
  host.storage.related = async (uid) => [...all].filter(([other, summary]) => other !== uid && same(summary, all.get(uid))).map(([, summary]) => summary);
}

function header(host, change) {
  handles(host, (handle) => {
    const { headers } = handle;
    return {
      async *headers(sops) {
        for await (const { sop, dicom } of headers.call(handle, sops)) yield { sop, dicom: change(dicom) };
      },
    };
  });
}

function summary(host, change) {
  told(host, { level: (answer) => (answer.summary ? { ...answer, summary: change(answer.summary) } : answer) });
}

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Each study of the host, before anything is done with it.
function studies(host, change) {
  const { study } = host.storage;
  const had = new WeakSet();
  host.storage.study = (uid) => {
    const one = study.call(host.storage, uid);
    if (!had.has(one)) {
      had.add(one);
      change(one);
    }
    return one;
  };
}

// What the storage says and gives of an object that is still arriving: `most(available)` of its bytes.
function announces(host, most) {
  told(host, {
    state: (s) => {
      if (s.bytes !== "partial") return s;
      const available = most(s.available);
      return available ? { ...s, available } : { ...without(s, "available", "content"), bytes: "none" };
    },
  });
  handles(host, (handle, study) => {
    const { readable } = handle;
    return {
      async readable(sop) {
        const given = await readable.call(handle, sop);
        if (study.items.get(sop).state.bytes === "complete") return given;
        const end = most(study.items.get(sop).state.available);
        const parts = given.parts.filter((p) => p.at < end).map((p) => ({ ...p, length: Math.min(p.length, end - p.at) }));
        if (!parts.length) throw Object.assign(new Error("nothing of it is here"), { code: "DV_STORAGE_FAILED" });
        return { ...given, parts };
      },
    };
  });
}

/**
 * Storages that keep to the contract, each with a habit of its own. `untried`: the cases that can't be tried over it (ok is null).
 * `about`: the viewer's cases that the habit can make a difference to; without it, all. Only these are run in a page by default.
 */
export const RIGHT = {
  "as the kit brings it": { make() {} },
  "every answer takes a while": { asks: true, make: (host) => studies(host, (study) => (study.before = () => later(60))) },
  "few events come": {
    asks: true,
    make: (host) =>
      studies(host, (study) => {
        let n = 0;
        study.deliver = (event, send) => (event.type === "revoked" || (n += 1) % 3 === 0) && send(event);
      }),
  },
  "no event comes but that a study is taken back": {
    asks: true,
    untried: ["events"],
    make: (host) => studies(host, (study) => (study.deliver = (event, send) => event.type === "revoked" && send(event))),
  },
  "events come late, twice and in another order": {
    asks: true,
    make: (host) =>
      studies(host, (study) => {
        let n = 0;
        study.deliver = (event, send) => {
          if (event.type === "revoked") return send(event);
          n += 1;
          setTimeout(() => send(event), n % 2 ? 90 : 10);
          setTimeout(() => send(event), 130);
        };
      }),
  },
  "changes() always gives all there is": {
    asks: true,
    make: (host) => handles(host, (handle, study) => ({ changes: async () => ({ revision: study.revision, full: study.snapshot() }) })),
  },
  "its handles are frozen": {
    about: [1, 5, 7, "content"],
    make(host) {
      const { open } = host.storage;
      host.storage.open = async (uid, more) => {
        const handle = await open(uid, more);
        return Object.freeze({
          studyUid: uid, prepared: handle.prepared, snapshot: async () => Object.freeze(await handle.snapshot()), changes: (since) => handle.changes(since), headers: (sops) => handle.headers(sops),
          readable: (sop) => handle.readable(sop), subscribe: (fn) => handle.subscribe(fn), demand: (items) => handle.demand(items), close: () => handle.close(),
        });
      };
    },
  },
  "its prepared store answers after 1.5 s": {
    about: [4],
    make: (host) => studies(host, (study) => (study.prepared.before = (call) => (call === "get" ? later(1500) : undefined))),
  },
  // The viewer asks it for nothing for some seconds then, so for some images' frames never.
  "its prepared store gives a thumbnail after 1.5 s": {
    about: [4],
    make: (host) => studies(host, (study) => (study.prepared.before = (call, key) => (call === "get" && key.kind === "thumb" ? later(1500) : undefined))),
  },
  "its prepared store gives the first frames after 1.5 s": {
    about: [4],
    make: (host) =>
      studies(host, (study) => {
        let asked = 0;
        study.prepared.before = (call, key) => (call === "get" && key.kind === "frames" && (asked += 1) === 1 ? later(1500) : undefined);
      }),
  },
  "the host object is frozen": { about: [1, 7, "content"], make: (host) => void Object.freeze(host) },
  "an object is announced when all of it is there": { about: [1, 3, "withdrawal"], untried: [3], make: (host) => announces(host, () => 0) },
  "parts are announced in blocks of 64 KB": { about: [3, "withdrawal"], make: (host) => announces(host, (n) => n - (n % 65536)) },
  "parts are announced in blocks of 4 KB": { about: [3, "withdrawal"], make: (host) => announces(host, (n) => n - (n % 4096)) },
  "revoked comes after 700 ms": {
    about: [7, "revocation"],
    make: (host) => studies(host, (study) => (study.deliver = (event, send) => (event.type === "revoked" ? void setTimeout(() => send(event), 700) : send(event)))),
  },
  "a study that is taken back is deleted at once": {
    about: [7],
    make(host) {
      const { revoke, clear } = host;
      const gone = (uid) => clear(uid).catch(() => void setTimeout(() => gone(uid), 50)); // once the viewer has let its files go
      host.revoke = (uid, reason) => {
        revoke(uid, reason);
        return gone(uid);
      };
    },
  },
  "the summary follows a correction 1.5 s later": {
    about: ["correction"],
    make(host) {
      const { correct } = host;
      host.correct = (uid, objects, { summary: next }) => {
        setTimeout(() => studyOf(host, uid).describe(next), 1500);
        return correct(uid, objects, { summary: {} });
      };
    },
  },
  "it has no headers": {
    about: [1, 3, 6, "failure", "correction"],
    untried: [1, 4, 5, "headers"],
    make: (host) => (host.list = (uid, objects, more) => void studyOf(host, uid).list(objects, { ...more, header: false })),
  },
};
