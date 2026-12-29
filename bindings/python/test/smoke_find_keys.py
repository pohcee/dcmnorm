# The keys of a study search: each one reaches the handler, taken apart by type of matching, and one the handler does
# not match on is reported to the requestor. Mirrors bindings/node/test/find-keys.js.
import json
import tempfile
import time

import dcmnorm


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def start(on_find, on_find_page=None, find_negotiation=None):
    return dcmnorm.start_dicom_server(
        0,
        tempfile.gettempdir(),
        "KEY-SCP",
        on_find,
        lambda _study, _destination: False,
        lambda _stored: None,
        idle_timeout_ms=5000,
        on_find_page=on_find_page,
        find_negotiation=find_negotiation,
    )


def unused(_filter):
    raise AssertionError("on_find must not be called when there is an on_find_page")


QUERY = {
    "PatientName": "SMI*",
    "PatientBirthDate": "19700101",
    "AccessionNumber": "A1",
    "StudyDate": "20261201-",
    "StudyTime": "-1200",
    "ModalitiesInStudy": "CT\\PT",
    "StudyID": "7",
    "PatientSex": "",
}


def wait_for(log, text):
    end = time.monotonic() + 5
    while not any(text in line for line in log) and time.monotonic() < end:
        time.sleep(0.01)
    check(any(text in line for line in log), f"no {text!r} in {log!r}")


def every_key_with_a_value():
    seen = []

    def on_find(request):
        seen.append(request)
        return [{"StudyInstanceUID": "1.2.3"}]

    server = start(on_find)
    try:
        check(len(dcmnorm.find_scu(f"127.0.0.1:{server.local_port}", QUERY)) == 1)
    finally:
        server.close()
    got = {key: value for key, value in seen[0].items() if key in QUERY}
    check(got == {key: value for key, value in QUERY.items() if value}, repr(seen[0]))


def taken_apart():
    seen = []
    log = []

    def on_find_page(request):
        seen.append(request)
        return {"matches": [{"StudyInstanceUID": "1.2.3", "StudyID": "9"}], "unsupported_keys": ["StudyID"]}

    server = start(unused, on_find_page, ["combined_date_time"])
    try:
        matches = dcmnorm.find_scu(
            f"127.0.0.1:{server.local_port}",
            QUERY,
            on_log=log.append,
            negotiation=["combined_date_time", "fuzzy_names"],
        )
        check(len(matches) == 1)
        wait_for(log, "0xFF01")
    finally:
        server.close()
    page = seen[0]
    key = {k["keyword"]: k for k in page["keys"]}
    check(key["PatientName"]["match"] == "wildcard")
    check(key["AccessionNumber"]["match"] == "single")
    check(key["PatientSex"]["match"] == "universal")
    check(key["StudyDate"]["match"] == "range" and key["StudyDate"]["from"] == "20261201", repr(key["StudyDate"]))
    check(key["StudyDate"].get("to") is None)
    check(key["StudyTime"]["to"].startswith("1200"))
    check(key["ModalitiesInStudy"]["match"] == "list" and key["ModalitiesInStudy"]["values"] == ["CT", "PT"])
    check(page["negotiated"]["combined_date_time"] is True and page["negotiated"]["fuzzy_names"] is False)


def refused():
    server = start(unused, lambda _request: {"status": 0xA900, "error_comment": "no such key"})
    try:
        dcmnorm.find_scu(f"127.0.0.1:{server.local_port}", QUERY)
    except Exception as error:
        check("A900" in str(error).upper(), str(error))
    else:
        raise AssertionError("a refused search should raise")
    finally:
        server.close()


def helpers():
    identifier = {"00080020": {"vr": "DA", "Value": ["-20261203"]}}
    keys = dcmnorm.find_keys(json.dumps(identifier))
    keys = json.loads(keys) if isinstance(keys, str) else keys
    check(keys[0]["keyword"] == "StudyDate" and keys[0]["to"] == "20261203", repr(keys))


check(dcmnorm.supports_find_keys() is True)
every_key_with_a_value()
taken_apart()
refused()
helpers()
print("find keys smoke test passed")
