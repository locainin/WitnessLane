# Stage an isolated KVM worker for verified activation

import argparse
import signal
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def main():
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from tools.worker import candidate, common

    parser = argparse.ArgumentParser(description="Stage an isolated worker for verified activation")
    parser.add_argument("--stage", action="store_true", required=True)
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--profile", choices=("auto", "observe", "observe-tsan"), default="observe")
    parser.add_argument("--languages", choices=("auto", "c", "mixed"), default="auto")
    options = parser.parse_args()
    if not common.valid_job_id(options.job_id):
        parser.error("--job-id must be a lowercase version-4 UUID")
    signal.signal(signal.SIGTERM, candidate.termination_signal)
    try:
        candidate.main(options.job_id, options.profile, options.languages)
    except candidate.WorkerBusyError as error:
        print("WITNESS_STAGE_ERROR CAPACITY_BUSY", flush=True)
        parser.exit(status=1, message=f"{error}\n")
    except candidate.WorkerDiskLowError as error:
        print("WITNESS_STAGE_ERROR DISK_LOW", flush=True)
        parser.exit(status=1, message=f"{error}\n")


if __name__ == "__main__":
    main()
