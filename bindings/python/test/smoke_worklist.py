# Modality Worklist end to end through the extension: start_dicom_server's on_find_dataset answers a
# worklist C-FIND with find_matches over its own items, and find_scu(information_model="worklist")
# reads them back with their sequences. Mirrors bindings/node/test/worklist.js.
import json
import shutil
import tempfile
import time

import dcmnorm

WORKLIST_FIND = "1.2.840.10008.5.1.4.31"


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def pn(name):
    return {"vr": "PN", "Value": [{"Alphabetic": name}]}


def text(vr, value):
    return {"vr": vr, "Value": [value]}


def empty(vr):
    return {"vr": vr}


def item(name, patient_id, modality, station, date):
    return {
        "00080005": text("CS", "ISO_IR 192"),
        "00080050": text("SH", f"ACC-{patient_id}"),
        "00100010": pn(name),
        "00100020": text("LO", patient_id),
        "0020000D": text("UI", f"1.2.826.0.1.3680043.10.9.{len(patient_id)}"),
        "00400100": {
            "vr": "SQ",
            "Value": [
                {
                    "00080060": text("CS", modality),
                    "00400001": text("AE", station),
                    "00400002": text("DA", date),
                    "00400003": text("TM", "093000"),
                    "00400009": text("SH", "SPS-1"),
                }
            ],
        },
    }


def query(modality, date):
    return {
        "00100010": empty("PN"),
        "00100020": empty("LO"),
        "00400100": {
            "vr": "SQ",
            "Value": [
                {
                    "00080060": text("CS", modality),
                    "00400002": text("DA", date) if date else empty("DA"),
                    "00400001": empty("AE"),
                }
            ],
        },
    }


def expect_error(call, pattern, label):
    try:
        call()
    except dcmnorm.DcmnormError as error:
        check(pattern in str(error), f"{label}: expected {pattern!r} in {error}")
        return
    raise AssertionError(f"{label}: expected DcmnormError")


def main():
    items = [
        json.dumps(entry)
        for entry in [
            item("DOE^JANE", "P1", "CT", "CT1", "20261114"),
            item("ROE^RICHARD", "P22", "MR", "MR1", "20261114"),
            item("POE^ÉMILE", "P333", "CT", "CT2", "20261120"),
        ]
    ]

    # find_matches on its own.
    direct = dcmnorm.find_matches(json.dumps(query("CT", "20261114-20261115")), items)
    check(len(direct) == 1, f"one CT item on those days: {direct}")
    first = json.loads(direct[0])
    check(first["00100010"]["Value"][0]["Alphabetic"] == "DOE^JANE")
    check("00080050" not in first, "keys not asked for are pruned")
    check(all(not key.startswith("0002") for key in first), "no file meta group")
    expect_error(
        lambda: dcmnorm.find_matches(json.dumps(query("CT", "2026-11-14")), items),
        "ScheduledProcedureStepStartDate",
        "invalid date",
    )
    # Person names match case-insensitively by default, and that can be turned off.
    by_name = json.dumps({"00100010": pn("doe^jane")})
    check(len(dcmnorm.find_matches(by_name, items)) == 1)
    check(dcmnorm.find_matches(by_name, items, case_insensitive_person_names=False) == [])

    requests = []
    study_calls = []

    def on_find(filter_dict):
        study_calls.append(filter_dict)
        return [{"StudyInstanceUID": "9.9.9", "PatientID": "STUDY-ROOT"}]

    def on_find_dataset(request):
        requests.append(request)
        calling = request["calling_ae_title"]
        if calling == "BLOCKED":
            return {"status": 0xC000, "error_comment": "worklist is not enabled for this station"}
        # Invalid answers: each must fail the query (0xC000), never pass as success.
        if calling == "EMPTY":
            return {}
        if calling == "NO-MATCHES":
            return {"status": 0}
        if calling == "RAISES":
            raise RuntimeError("worklist store is down")
        if calling == "NONE":
            return {"status": 0, "matches": []}
        matches = dcmnorm.find_matches(json.dumps(request["identifier"]), items)
        return {"status": 0, "matches": [json.loads(match) for match in matches]}

    cache = tempfile.mkdtemp(prefix="dcmnorm-python-mwl-")
    server = dcmnorm.start_dicom_server(
        0,
        cache,
        "WL-SCP",
        on_find,
        lambda study_instance_uid, move_destination_ae: False,
        lambda stored_by_study: None,
        on_find_dataset=on_find_dataset,
    )
    try:
        destination = f"127.0.0.1:{server.local_port}"
        matches = dcmnorm.find_scu(
            destination,
            {},
            calling_ae_title="CT-ROOM-1",
            called_ae_title="WL-SCP",
            information_model="worklist",
            identifier_json=json.dumps(query("CT", "")),
        )
        names = sorted(json.loads(m)["00100010"]["Value"][0]["Alphabetic"] for m in matches)
        check(names == ["DOE^JANE", "POE^ÉMILE"], f"CT items: {names}")
        step = json.loads(matches[0])["00400100"]["Value"][0]
        check(step["00080060"]["Value"][0] == "CT")
        check(step["00400001"]["Value"][0].startswith("CT"))

        check(requests[0]["sop_class_uid"] == WORKLIST_FIND)
        check(requests[0]["calling_ae_title"] == "CT-ROOM-1")
        check(requests[0]["called_ae_title"] == "WL-SCP")
        check(requests[0]["identifier"]["00400100"]["Value"][0]["00080060"]["Value"][0] == "CT")

        for calling in ["BLOCKED", "EMPTY", "NO-MATCHES", "RAISES"]:
            started = time.monotonic()
            expect_error(
                lambda: dcmnorm.find_scu(
                    destination,
                    {},
                    calling_ae_title=calling,
                    information_model="worklist",
                    identifier_json=json.dumps(query("CT", "")),
                    timeout_ms=10000,
                ),
                "0xC000",
                calling,
            )
            check(time.monotonic() - started < 5, f"{calling} answered promptly")

        # An explicit zero-match success is still a success.
        none = dcmnorm.find_scu(
            destination,
            {},
            calling_ae_title="NONE",
            information_model="worklist",
            identifier_json=json.dumps(query("CT", "")),
        )
        check(none == [], f"zero matches: {none}")

        # The cancellable form takes the same options.
        handle = dcmnorm.start_find_scu(
            destination,
            {},
            calling_ae_title="MR-ROOM",
            information_model="worklist",
            identifier_json=json.dumps(query("MR", "20261114")),
        )
        check(len(handle.result()) == 1)

        # A worklist query needs its Identifier.
        expect_error(
            lambda: dcmnorm.find_scu(destination, {}, information_model="worklist"),
            "identifier_json",
            "worklist without identifier_json",
        )

        # Study Root still goes to on_find, not on_find_dataset.
        dataset_calls = len(requests)
        studies = dcmnorm.find_scu(destination, {"PatientID": "X"}, calling_ae_title="T")
        check(len(study_calls) == 1)
        check(len(requests) == dataset_calls, "on_find_dataset was not called")
        check(len(studies) == 1 and "9.9.9" in studies[0], f"Study Root answer: {studies}")
    finally:
        server.close()
        shutil.rmtree(cache, ignore_errors=True)

    print("worklist smoke test passed")


if __name__ == "__main__":
    main()
