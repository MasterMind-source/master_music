"""Process-safe PCM cache. Kernel leases are released even on worker SIGKILL."""
import contextlib
import errno
import hashlib
import os
from pathlib import Path
import shutil
import stat

QUOTA = 640 * 1024 * 1024


class CacheFull(ValueError):
    pass


@contextlib.contextmanager
def lock(path, shared=False, wait=True):
    import fcntl

    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077:
            raise ValueError("amt_cache_invalid")
        fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | (0 if wait else fcntl.LOCK_NB))
        yield
    finally:
        os.close(fd)


def private_root(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("amt_cache_invalid")
    return path


def shared_root():
    # Do not use TMPDIR: each worker has its own temporary directory.
    return private_root(Path("/tmp") / f"hme-amt-{os.getuid()}")


def gpu_lock():
    return lock(shared_root() / "gpu.lock")


def entry_lock(root, key):
    # Fixed stripes bound lock metadata even when audio keys churn indefinitely.
    return root / ("entry-" + key[:3] + ".lock")


@contextlib.contextmanager
def audition_lease(root, key):
    if len(key) != 64 or any(char not in "0123456789abcdef" for char in key):
        raise ValueError("amt_cache_invalid_key")
    with lock(entry_lock(root, key), shared=True):
        entry = root / key
        if not entry.is_dir() or entry.is_symlink():
            raise FileNotFoundError("amt_stem_cache_entry_unavailable")
        os.utime(entry)
        yield entry


@contextlib.contextmanager
def stems(input_path, digest, device, expected_files, reservation, build):
    root = Path(os.environ.get("HME_AMT_CACHE_DIR") or shared_root() / "stems")
    if not root.is_absolute():
        raise ValueError("amt_cache_invalid")
    root = private_root(root)
    with open(input_path, "rb") as audio:
        identity = hashlib.sha256()
        for chunk in iter(lambda: audio.read(1024 * 1024), b""):
            identity.update(chunk)
    key = hashlib.sha256(f"pcm-v1:{digest}:{device}:{identity.hexdigest()}".encode()).hexdigest()
    entry = root / key
    # Hold the per-key lease from admission through the last consumer. Audition
    # readers can hold a shared lease on the same key for their whole read.
    with lock(entry_lock(root, key)):
        stage = root / (key + ".staging")
        with lock(root / "quota.lock"):
            if stage.exists():
                shutil.rmtree(stage)
            if (entry.is_dir() and not entry.is_symlink() and
                    {item.name for item in entry.iterdir()} == expected_files and
                    all(stat.S_ISREG(item.lstat().st_mode) and item.stat().st_nlink == 1 for item in entry.iterdir())):
                os.utime(entry)
                hit = True
            else:
                hit = False
                if entry.exists():
                    shutil.rmtree(entry)
                entries = [item for item in root.iterdir() if item.is_dir() and
                           len(item.name.removesuffix(".staging")) == 64]
                sizes = {}
                for item in entries:
                    if item.name.endswith(".staging"):
                        marker = item / ".reserve"
                        sizes[item] = int(marker.read_text()) if marker.exists() else QUOTA
                    else:
                        sizes[item] = sum(file.stat().st_size for file in item.iterdir())
                total = sum(sizes.values())
                for item in sorted(entries, key=lambda value: value.stat().st_mtime_ns):
                    if total + reservation <= QUOTA:
                        break
                    try:
                        with lock(entry_lock(root, item.name), wait=False):
                            shutil.rmtree(item)
                            total -= sizes[item]
                    except OSError as exc:
                        if exc.errno not in (errno.EAGAIN, errno.EACCES):
                            raise
                if total + reservation > QUOTA:
                    raise CacheFull("amt_stem_cache_quota_exceeded")
                stage.mkdir(mode=0o700)
                (stage / ".reserve").write_text(str(reservation))
        if not hit:
            try:
                build(stage)
                with lock(root / "quota.lock"):
                    if sum((stage / name).stat().st_size for name in expected_files) + Path(input_path).stat().st_size > reservation:
                        raise CacheFull("amt_stem_cache_quota_exceeded")
                    stage.rename(entry)
                    (entry / ".reserve").unlink()
            finally:
                with lock(root / "quota.lock"):
                    if stage.exists():
                        shutil.rmtree(stage)
        yield entry
