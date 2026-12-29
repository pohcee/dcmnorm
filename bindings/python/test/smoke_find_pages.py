# start_dicom_server's on_find_page: a study search answered a page at a time, and one response per
# patient at PATIENT level. Mirrors bindings/node/test/find-pages.js.
import json
import tempfile
import time

import dcmnorm


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def start(on_find, on_find_page=None, log=None):
    return dcmnorm.start_dicom_server(
        0,
        tempfile.gettempdir(),
        "PAGE-SCP",
        on_find,
        lambda _study, _destination: False,
        lambda _stored: None,
        idle_timeout_ms=5000,
        on_log=log.append if log is not None else None,
        on_find_page=on_find_page,
    )


def unused(_filter):
    raise AssertionError("on_find must not be called when there is an on_find_page")


def pages():
    calls = []

    def on_find_page(request):
        check(request["filter"]["PatientID"] == "A*")
        check(request["level"] == "STUDY")
        check(request["sop_class_uid"] == "1.2.840.10008.5.1.4.1.2.2.1")
        check(request["calling_ae_title"] == "PAGE-SCU")
        check(request["peer"].startswith("127.0.0.1:"))
        calls.append(request["cursor"])
        page = int(request["cursor"] or 0)
        matches = [{"StudyInstanceUID": f"1.2.{page * 500 + i + 1}"} for i in range(500)]
        return {"matches": matches, "next": str(page + 1) if page < 2 else None}

    log = []
    server = start(unused, on_find_page, log)
    try:
        matches = dcmnorm.find_scu(
            f"127.0.0.1:{server.local_port}", {"PatientID": "A*"}, calling_ae_title="PAGE-SCU"
        )
        check(len(matches) == 1500, f"{len(matches)} matches")
        check(json.loads(matches[-1])["0020000D"] == "1.2.1500", matches[-1])
        check(calls == [None, "1", "2"], repr(calls))
    finally:
        server.close()


def failures():
    def raises(_request):
        raise RuntimeError("index unavailable")

    for answer in [
        raises,
        lambda _request: [{"StudyInstanceUID": "1.2.3"}],
        lambda _request: {"next": None},
        lambda _request: {"matches": [], "next": 7},
        lambda _request: {"matches": [], "as_given": 7},
        lambda _request: {"matches": [], "next": "same"},
    ]:
        log = []
        server = start(unused, answer, log)
        try:
            try:
                dcmnorm.find_scu(f"127.0.0.1:{server.local_port}", {"PatientID": "A*"})
            except Exception:
                pass
            # The log comes from the connection's own thread.
            end = time.monotonic() + 5
            while not any(line.endswith("final status=0xC000") for line in log):
                check(time.monotonic() < end, "\n".join(log))
                time.sleep(0.01)
        finally:
            server.close()


def patients():
    studies = [
        {"StudyInstanceUID": "1.2.1", "PatientID": "P1", "PatientName": "TEST^ONE"},
        {"StudyInstanceUID": "1.2.2", "PatientID": "P1", "PatientName": "Test^One"},
        {"StudyInstanceUID": "1.2.3", "PatientID": "P2", "PatientName": "TEST^TWO"},
        {"StudyInstanceUID": "1.2.4", "PatientID": "P1", "IssuerOfPatientID": "SITE-B"},
    ]
    identifier = json.dumps(
        {
            "00080052": {"vr": "CS", "Value": ["PATIENT"]},
            "00100020": {"vr": "LO", "Value": ["P*"]},
        }
    )

    def search(on_find, on_find_page=None):
        server = start(on_find, on_find_page)
        try:
            found = dcmnorm.find_scu(
                f"127.0.0.1:{server.local_port}",
                {},
                information_model="patient",
                identifier_json=identifier,
            )
            return [json.dumps(json.loads(match)) for match in found]
        finally:
            server.close()

    # Whichever callable gives the studies, each patient comes once.
    for found in [
        search(lambda _filter: studies),
        search(unused, lambda _request: {"matches": studies}),
    ]:
        check(len(found) == 3, repr(found))
        check(all('"PATIENT"' in match and "1.2." not in match for match in found), repr(found))

    # Unless the page says it is to be sent as given, its own level included.
    given = [{**study, "QueryRetrieveLevel": "PATIENT"} for study in studies]
    found = search(unused, lambda _request: {"matches": given, "as_given": True})
    check(len(found) == 4, repr(found))
    check(all('"PATIENT"' in match and "1.2." in match for match in found), repr(found))


def main():
    check(dcmnorm.supports_find_pages() is True)
    pages()
    failures()
    patients()
    print("find pages test passed")


if __name__ == "__main__":
    main()
