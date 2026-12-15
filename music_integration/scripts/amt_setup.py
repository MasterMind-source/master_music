#!/usr/bin/env python3
"""Verify an offline model source and publish a readonly version via a current pointer."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import tempfile

MANIFEST = json.loads(Path(__file__).with_name("amt-models.json").read_text())["models"]


class ModelWeightIdentityError(ValueError):
    pass


def read_verified(root, relative, identity=None, readonly=True):
    name = relative.as_posix()
    # Older installations used this filename for the same signed 4-stem release.
    spec = MANIFEST.get("hub/checkpoints/955717e8-8726e21a.th" if name == "htdemucs/demucs.th" else name)
    mismatch = ModelWeightIdentityError("amt_model_weight_identity_mismatch")
    if not spec or not spec["sha256"] or not root.is_absolute():
        raise mismatch
    try:
        with contextlib.ExitStack() as cleanup:
            directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            fd = os.open(root, directory_flags)
            cleanup.callback(os.close, fd)
            for part in (*relative.parts[:-1], None):
                if readonly and os.fstat(fd).st_mode & 0o222:
                    raise mismatch
                if part is not None:
                    fd = os.open(part, directory_flags, dir_fd=fd)
                    cleanup.callback(os.close, fd)
            file_fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(file_fd, "rb") as handle:
                opened = os.fstat(handle.fileno())
                actual = [str(opened.st_dev), str(opened.st_ino), str(opened.st_size)]
                if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or
                        (readonly and opened.st_mode & 0o222) or
                        (identity is not None and identity != actual) or
                        not 0 < opened.st_size <= spec["max_bytes"]):
                    raise mismatch
                data = handle.read(opened.st_size + 1)
                if len(data) != opened.st_size:
                    raise mismatch
    except OSError:
        raise mismatch from None
    digest = hashlib.sha256(data).hexdigest()
    if digest != spec["sha256"]:
        raise ModelWeightIdentityError("amt_model_weight_hash_mismatch")
    return data, digest


def install(source, destination):
    destination.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".staging-", dir=destination))
    try:
        digests = {}
        for name, spec in MANIFEST.items():
            relative = Path(name)
            if name != "basic_pitch/nmp.onnx" and not os.path.lexists(source / relative):
                continue
            if spec["sha256"] is None and spec.get("optional"):
                continue
            if spec["sha256"] is None:
                raise ValueError("amt_model_checkpoint_unpinned")
            data, digest = read_verified(source, relative, readonly=False)
            output = staging / relative
            output.parent.mkdir(parents=True, exist_ok=True)
            with output.open("xb") as handle:
                handle.write(data)
                handle.flush()
                os.fchmod(handle.fileno(), 0o444)
                os.fsync(handle.fileno())
            digests[name] = digest
        if not any(name.endswith(".th") for name in digests):
            raise ValueError("amt_model_weights_missing")
        version = "models-v1-" + hashlib.sha256(json.dumps(digests, sort_keys=True).encode()).hexdigest()
        for directory, _, _ in os.walk(staging, topdown=False):
            os.chmod(directory, 0o555)
            with contextlib.ExitStack() as cleanup:
                fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                cleanup.callback(os.close, fd)
                os.fsync(fd)
        target = destination / version
        try:
            staging.rename(target)
        except OSError:
            if not target.is_dir() or target.is_symlink():
                raise
            for name in digests:
                read_verified(target, Path(name))
        pointer_dir = Path(tempfile.mkdtemp(prefix=".publish-", dir=destination))
        try:
            (pointer_dir / "current").symlink_to(version, target_is_directory=True)
            os.replace(pointer_dir / "current", destination / "current")
            fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            shutil.rmtree(pointer_dir)
        return target
    finally:
        if staging.exists():
            for directory, dirs, _ in os.walk(staging):
                os.chmod(directory, 0o700)
            shutil.rmtree(staging)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path, help="model store; configure HME_AMT_MODEL_DIR to store/current")
    args = parser.parse_args()
    def cancel(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, cancel)
    try:
        print(install(args.source.absolute(), args.destination.absolute()))
    except (OSError, ValueError, KeyboardInterrupt):
        parser.exit(1, "AMT model installation failed\n")
