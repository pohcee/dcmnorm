# start_dicom_server refuses a C-STORE without a Study, Series or SOP Instance UID and tells on_store_refused;
# required_store_attributes says what is asked for.
import os
import shutil
import struct
import tempfile
import time

import dcmnorm

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "..", "test", "files", "sr.dcm")


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def without_study_uid(data):
    """The Implicit VR Little Endian file without its Study Instance UID."""
    start = data.index(b"\x20\x00\x0d\x00")
    (length,) = struct.unpack_from("<I", data, start + 4)
    return data[:start] + data[start + 8 + length :]


def send(folder, file, raises=False, required=None):
    events = []

    def on_store_refused(refusal):
        events.append(refusal)
        if raises:
            raise ValueError("raised")

    server = dcmnorm.start_dicom_server(
        0,
        os.path.join(folder, "cache"),
        "REF-SCP",
        lambda filter_dict: [],
        lambda study, destination: False,
        lambda stored: events.append("complete"),
        on_log=events.append,
        on_store_refused=on_store_refused,
        required_store_attributes=required,
    )
    try:
        results = dcmnorm.store_scu(
            f"127.0.0.1:{server.local_port}",
            [file, file],
            calling_ae_title="REF-SCU",
            called_ae_title="REF-SCP",
            never_transcode=True,
        )
        for _ in range(200):
            if any(isinstance(e, str) and ("ended with no" in e or "before ending" in e) for e in events):
                break
            time.sleep(0.01)
        return [result.status for result in results], events
    finally:
        server.close()


def main():
    check(dcmnorm.supports_store_refusals() is True)
    folder = tempfile.mkdtemp(prefix="dcmnorm-python-refused-")
    try:
        file = os.path.join(folder, "no-study.dcm")
        with open(FIXTURE, "rb") as source, open(file, "wb") as target:
            target.write(without_study_uid(source.read()))

        for raises in (False, True):
            statuses, events = send(folder, file, raises)
            check(statuses == [0xC000, 0xC000], statuses)
            refusals = [event for event in events if isinstance(event, dict)]
            check(len(refusals) == 2, events)
            first = refusals[0]
            check(first["status"] == 0xC000)
            check(first["error"] == "missing attribute: StudyInstanceUID", first)
            check(first["missing_attributes"] == ["StudyInstanceUID"], first)
            check(first["study_instance_uid"] is None and first["series_instance_uid"], first)
            check(first["sop_class_uid"] and first["sop_instance_uid"], first)
            check((first["calling_ae_title"], first["called_ae_title"]) == ("REF-SCU", "REF-SCP"), first)
            released = events.index(f"association with {first['peer']} released")
            check(released > max(events.index(refusal) for refusal in refusals), "refusals come first")
            check("complete" not in events)

        statuses, events = send(folder, file, required=[])
        check(statuses == [0, 0] and not any(isinstance(event, dict) for event in events), events)
        check(send(folder, FIXTURE)[0] == [0, 0])
        try:
            send(folder, file, required=["NoSuchAttribute"])
        except Exception as error:
            check("NoSuchAttribute" in str(error), error)
        else:
            raise AssertionError("an unknown attribute should fail")
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    print("store refused smoke test passed")


if __name__ == "__main__":
    main()
