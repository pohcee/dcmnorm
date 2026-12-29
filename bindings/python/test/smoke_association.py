# start_dicom_server(..., with_association=True) tells on_find, on_move and on_association_complete which
# association each request came on, so an application can log which association a request came from; without it
# the callables are called exactly as before.
import os
import re
import shutil
import tempfile
import time

import dcmnorm

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "..", "test", "files", "sr.dcm")


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def wait_for(poll):
    for _ in range(200):
        value = poll()
        if value is not None:
            return value
        time.sleep(0.01)
    raise AssertionError("timed out waiting for condition")


def check_association(association, calling_ae_title):
    check(isinstance(association, dict), f"association should be a dict, got {association!r}")
    check(sorted(association) == ["called_ae_title", "calling_ae_title", "peer"], f"keys: {sorted(association)}")
    check(association["calling_ae_title"] == calling_ae_title, f"calling AE: {association!r}")
    # The title that was called, not the server's own ("CTX-SCP").
    check(association["called_ae_title"] == "CALLED-AE", f"called AE: {association!r}")
    check(re.fullmatch(r"127\.0\.0\.1:\d+", association["peer"]) is not None, f"peer: {association!r}")


def with_association():
    seen = {}
    cache = tempfile.mkdtemp(prefix="dcmnorm-python-association-")

    def on_find(filter_dict, association):
        seen["find"] = (filter_dict, association)
        return [{"StudyInstanceUID": "1.2.3.4.5", "PatientID": "MRN123"}]

    def on_move(study_instance_uid, move_destination_ae, association):
        seen["move"] = (study_instance_uid, move_destination_ae, association)
        return True

    def on_association_complete(stored_by_study, association):
        seen["complete"] = (stored_by_study, association)

    server = dcmnorm.start_dicom_server(
        0, cache, "CTX-SCP", on_find, on_move, on_association_complete, with_association=True
    )
    try:
        destination = f"127.0.0.1:{server.local_port}"
        matches = dcmnorm.find_scu(
            destination, {"PatientID": "MRN123"}, calling_ae_title="FIND-SCU", called_ae_title="CALLED-AE"
        )
        check(len(matches) == 1, f"find_scu matches: {matches!r}")
        check(seen["find"][0].get("PatientID") == "MRN123")
        check_association(seen["find"][1], "FIND-SCU")

        moved = dcmnorm.move_scu(
            destination, "MOVE-DEST", "1.2.3.4.5", calling_ae_title="MOVE-SCU", called_ae_title="CALLED-AE"
        ).result()
        check(moved.status == 0, f"move status {moved.status}")
        check(seen["move"][:2] == ("1.2.3.4.5", "MOVE-DEST"))
        check_association(seen["move"][2], "MOVE-SCU")

        results = dcmnorm.store_scu(
            destination, [FIXTURE], calling_ae_title="STORE-SCU", called_ae_title="CALLED-AE", never_transcode=True
        )
        check(results[0].status == 0, f"store status {results[0].status}")
        stored, association = wait_for(lambda: seen.get("complete"))
        check(sum(len(paths) for paths in stored.values()) == 1)
        check_association(association, "STORE-SCU")
    finally:
        server.close()
        shutil.rmtree(cache, ignore_errors=True)


def without_association():
    seen = {}
    cache = tempfile.mkdtemp(prefix="dcmnorm-python-association-")

    def on_find(filter_dict):
        seen["find"] = filter_dict
        return [{"StudyInstanceUID": "9.9.9"}]

    def on_move(study_instance_uid, move_destination_ae):
        seen["move"] = (study_instance_uid, move_destination_ae)
        return True

    def on_association_complete(stored_by_study):
        seen["complete"] = stored_by_study

    server = dcmnorm.start_dicom_server(0, cache, "CTX-SCP", on_find, on_move, on_association_complete)
    try:
        destination = f"127.0.0.1:{server.local_port}"
        check(len(dcmnorm.find_scu(destination, {"PatientID": "OLD"})) == 1)
        check(seen["find"].get("PatientID") == "OLD")
        check(dcmnorm.move_scu(destination, "D", "9.9.9").result().status == 0)
        check(seen["move"] == ("9.9.9", "D"))
        check(dcmnorm.store_scu(destination, [FIXTURE], never_transcode=True)[0].status == 0)
        stored = wait_for(lambda: seen.get("complete"))
        check(sum(len(paths) for paths in stored.values()) == 1)
    finally:
        server.close()
        shutil.rmtree(cache, ignore_errors=True)


def main():
    with_association()
    without_association()
    print("association smoke test passed")


if __name__ == "__main__":
    main()
