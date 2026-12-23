# Modality Performed Procedure Step (DIMSE-N N-CREATE / N-SET) end to end through the extension:
# start_dicom_server's on_normalized_request keeps the steps it is told about, normalized_scu creates
# one IN PROGRESS and completes it on another association. Mirrors bindings/node/test/mpps.js.
import shutil
import tempfile

import dcmnorm

MPPS = "1.2.840.10008.3.1.2.3.3"


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def text(vr, value):
    return {"vr": vr, "Value": [value]}


IN_PROGRESS = {
    "00080060": text("CS", "CT"),
    "00100010": {"vr": "PN", "Value": [{"Alphabetic": "DOE^JANE"}]},
    "00400252": text("CS", "IN PROGRESS"),
    "00400270": {"vr": "SQ", "Value": [{"00080050": text("SH", "ACC-1")}]},
}
COMPLETED = {"00400252": text("CS", "COMPLETED")}


def start(on_normalized_request):
    cache = tempfile.mkdtemp(prefix="dcmnorm-py-mpps-")
    server = dcmnorm.start_dicom_server(
        0,
        cache,
        "MPPS-SCP",
        lambda _filter: [],
        lambda _study, _destination: False,
        lambda _stored: None,
        idle_timeout_ms=5000,
        on_normalized_request=on_normalized_request,
    )
    return server, cache, f"127.0.0.1:{server.local_port}"


def main():
    check(dcmnorm.supports_normalized_services() is True)
    steps = {}
    requests = []

    def provider(request):
        requests.append(request)
        if request["calling_ae_title"] == "THROWS":
            raise RuntimeError("database unavailable")
        if request["command"] == "N-CREATE":
            steps[request["sop_instance_uid"]] = request["dataset"]
            return {"status": 0, "dataset": {"00400252": request["dataset"]["00400252"]}}
        step = steps.get(request["sop_instance_uid"])
        if step is None:
            return {"status": 0x0112, "error_comment": "no such step"}
        step.update(request["dataset"])
        return {"status": 0}

    server, cache, destination = start(provider)
    try:
        created = dcmnorm.normalized_scu(
            destination,
            {"command": "N-CREATE", "sop_class_uid": MPPS, "dataset": IN_PROGRESS},
            calling_ae_title="CT1",
            timeout_ms=10000,
        )
        check(created["status"] == 0, created)
        uid = created["sop_instance_uid"]
        check(uid.startswith("2.25."), uid)
        check(created["dataset"]["00400252"]["Value"] == ["IN PROGRESS"], created)
        check(requests[0]["sop_instance_uid"] == uid, requests[0])
        check(requests[0]["calling_ae_title"] == "CT1", requests[0])
        check(requests[0]["dataset"]["00400270"]["Value"][0]["00080050"]["Value"] == ["ACC-1"])

        done = dcmnorm.normalized_scu(
            destination,
            {"command": "N-SET", "sop_class_uid": MPPS, "sop_instance_uid": uid, "dataset": COMPLETED},
            timeout_ms=10000,
        )
        check(done == {"status": 0, "sop_instance_uid": uid, "dataset": {}, "error_comment": None}, done)
        check(steps[uid]["00400252"]["Value"] == ["COMPLETED"], steps[uid])

        missing = dcmnorm.normalized_scu(
            destination,
            {"command": "N-SET", "sop_class_uid": MPPS, "sop_instance_uid": "1.2.3", "dataset": COMPLETED},
        )
        check(missing["status"] == 0x0112 and missing["error_comment"] == "no such step", missing)

        failed = dcmnorm.normalized_scu(
            destination,
            {"command": "N-CREATE", "sop_class_uid": MPPS, "dataset": IN_PROGRESS},
            calling_ae_title="THROWS",
        )
        check(failed["status"] == 0x0110, failed)

        try:
            dcmnorm.normalized_scu(destination, {"command": "N-SET", "sop_class_uid": MPPS})
        except dcmnorm.DcmnormError as error:
            check("Requested SOP Instance UID" in str(error), str(error))
        else:
            raise AssertionError("an N-SET without its instance UID must raise")
    finally:
        server.close()
        shutil.rmtree(cache, ignore_errors=True)

    # Without on_normalized_request, MPPS is not negotiated.
    server, cache, destination = start(None)
    try:
        try:
            dcmnorm.normalized_scu(destination, {"command": "N-CREATE", "sop_class_uid": MPPS, "dataset": {}})
        except dcmnorm.DcmnormError as error:
            check("presentation context" in str(error).lower(), str(error))
        else:
            raise AssertionError("MPPS must not be negotiated without on_normalized_request")
    finally:
        server.close()
        shutil.rmtree(cache, ignore_errors=True)
    print("mpps smoke test passed")


if __name__ == "__main__":
    main()
