# Storage commitment (PS3.4 J.3) end to end through the extension, both roles: N-ACTION to an archive
# and N-EVENT-REPORT back to the sender. Mirrors bindings/node/test/storage-commitment.js.
import tempfile

import dcmnorm

COMMITMENT = "1.2.840.10008.1.20.1"
INSTANCE = "1.2.840.10008.1.20.1.1"
DATASET = {
    "00081195": {"vr": "UI", "Value": ["1.2.826.0.1.3680043.10.5.2"]},
    "00081199": {
        "vr": "SQ",
        "Value": [
            {
                "00081150": {"vr": "UI", "Value": ["1.2.840.10008.5.1.4.1.1.2"]},
                "00081155": {"vr": "UI", "Value": ["1.2.3.1"]},
            }
        ],
    },
}


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def main():
    check(dcmnorm.supports_storage_commitment() is True)
    requests = []

    def provider(request):
        requests.append(request)
        return {"status": 0}

    def start(classes):
        return dcmnorm.start_dicom_server(
            0,
            tempfile.gettempdir(),
            "ARCHIVE",
            lambda _filter: [],
            lambda _study, _destination: False,
            lambda _stored: None,
            idle_timeout_ms=5000,
            on_normalized_request=provider,
            normalized_sop_classes=classes,
        )

    def send(server, command, **type_id):
        return dcmnorm.normalized_scu(
            f"127.0.0.1:{server.local_port}",
            {
                "command": command,
                "sop_class_uid": COMMITMENT,
                "sop_instance_uid": INSTANCE,
                "dataset": DATASET,
                **type_id,
            },
            timeout_ms=10000,
        )

    server = start([COMMITMENT])
    try:
        for command, key, value in (
            ("N-ACTION", "action_type_id", 1),
            ("N-EVENT-REPORT", "event_type_id", 2),
        ):
            answer = send(server, command, **{key: value})
            check(answer["status"] == 0 and answer["sop_instance_uid"] == INSTANCE, answer)
            check(requests[-1]["command"] == command and requests[-1][key] == value, requests[-1])
            check(requests[-1]["dataset"] == DATASET, requests[-1])
            try:
                send(server, command)
            except dcmnorm.DcmnormError as error:
                check("needs" in str(error), str(error))
            else:
                raise AssertionError(f"{command} without its type must raise")
    finally:
        server.close()

    server = start(None)
    try:
        send(server, "N-ACTION", action_type_id=1)
    except dcmnorm.DcmnormError as error:
        check("presentation context" in str(error).lower(), str(error))
    else:
        raise AssertionError("storage commitment must not be negotiated unless listed")
    finally:
        server.close()
    print("storage commitment smoke test passed")


if __name__ == "__main__":
    main()
