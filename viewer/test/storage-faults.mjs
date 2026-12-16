// Storages that break the host contract, each in one way, to test the conformance suite with (test/conformance-kit.test.js,
// test/ui/conformance.spec.js): `break_` changes a fakeHost() (and the suite's options) so. `fails` are the cases that have to
// fail, and no other; `error` is in what is said. `only`: where other cases fail for the same reason, or wait long for the
// viewer to ask again, these are run. And right storages of other habits, RIGHT. Runs in a page and in Node.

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
  "headers come only with the first bytes of a study": {
    fails: [1],
    error: /three series are laid out/,
    break_(host) {
      const started = new Set();
      const { arrive } = host;
      host.list = (uid, objects, more) => void studyOf(host, uid).list(objects, { ...more, header: started.has(uid) });
      host.arrive = (object, available) => {
        const study = studyOf(host, object.study);
        if (!started.has(object.study)) for (const [sop, item] of study.items) if (item.state.header === "none") study.header(sop);
        started.add(object.study);
        return arrive(object, available);
      };
    },
  },
  "changes() only knows what it told a listener": {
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
  "a study that was taken back isn't told": { fails: [7], error: /the element is empty/, break_: (host) => (host.revoke = () => {}) },
  "a study can be opened only once": {
    fails: [9],
    error: /in use/,
    break_(host) {
      const { open } = host.storage;
      const had = new Set();
      host.storage.open = async (uid, more) => {
        if (had.has(uid)) throw Object.assign(new Error("the study is in use"), { code: "DV_STORAGE_FAILED" });
        const handle = await open(uid, more);
        had.add(uid);
        return handle;
      };
    },
  },

  "the revision doesn't rise for a part of an object": {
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
        study._bytes = (item, available) => {
          if (available < item.object.bytes.length) of(study.studyUid).push(study.revision + 1);
          _bytes.call(study, item, available);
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
  "there is no content": { fails: ["content"], only: ["content"], error: /no `content`, before and after/, break_: (host) => told(host, { state: (s) => without(s, "content") }) },
  "a replaced object keeps its old bytes": { fails: ["content"], only: ["content"], error: /gives the new bytes of an object that was replaced/, break_: (host) => (host.replace = () => {}) },
  "a header is corrected under the same headerContent": {
    fails: ["correction"],
    error: /the same `headerContent` as before/,
    contract: /fingerprint of the header as given/,
    break_: (host) => told(host, { state: (s) => (s.headerContent ? { ...s, headerContent: "h" } : s) }),
  },
  "a correction leaves the summary as it was": {
    fails: ["correction"],
    error: /the summary has the corrected name and ID/,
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

export const RIGHT = {
  "as the kit brings it": () => {},
  "every answer takes a while": (host) => studies(host, (study) => (study.before = () => later(120))),
  "few events come": (host) =>
    studies(host, (study) => {
      let n = 0;
      study.deliver = (event, send) => (event.type === "revoked" || (n += 1) % 3 === 0) && send(event);
    }),
  "no event comes but that a study is taken back": (host) => studies(host, (study) => (study.deliver = (event, send) => event.type === "revoked" && send(event))),
  "events come late, twice and in another order": (host) =>
    studies(host, (study) => {
      let n = 0;
      study.deliver = (event, send) => {
        if (event.type === "revoked") return send(event);
        n += 1;
        setTimeout(() => send(event), n % 2 ? 90 : 10);
        setTimeout(() => send(event), 130);
      };
    }),
  "changes() always gives all there is": (host) =>
    handles(host, (handle, study) => ({ changes: async () => ({ revision: study.revision, full: study.snapshot() }) })),
};
