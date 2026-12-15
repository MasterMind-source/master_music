"""Process-safe PCM cache. The OS releases leases when a worker dies."""
import contextlib
import errno
import hashlib
import os
from pathlib import Path
import shutil
import stat

QUOTA = 640 * 1024 * 1024
WINDOWS = os.name == "nt"


class CacheFull(ValueError):
    pass


def is_reparse_point(info):
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def is_cache_directory(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(info.st_mode) and not is_reparse_point(info)


@contextlib.contextmanager
def windows_lock(fd, shared, wait):
    import ctypes
    from ctypes import wintypes
    import msvcrt

    class Overlapped(ctypes.Structure):
        _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
                    ("Offset", wintypes.DWORD), ("OffsetHigh", wintypes.DWORD), ("hEvent", wintypes.HANDLE)]

    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.LockFileEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
                               wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(Overlapped)]
    api.LockFileEx.restype = wintypes.BOOL
    api.UnlockFileEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
                                 wintypes.DWORD, ctypes.POINTER(Overlapped)]
    api.UnlockFileEx.restype = wintypes.BOOL
    handle = msvcrt.get_osfhandle(fd)
    position = Overlapped()
    # Lock one byte at offset zero. Shared leases let multiple auditions coexist.
    flags = (0 if shared else 2) | (0 if wait else 1)
    if not api.LockFileEx(handle, flags, 0, 1, 0, ctypes.byref(position)):
        error = ctypes.get_last_error()
        if not wait and error == 33:  # ERROR_LOCK_VIOLATION
            raise BlockingIOError(errno.EAGAIN, "amt_cache_lock_busy")
        raise ctypes.WinError(error)
    try:
        yield
    finally:
        api.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(position))


@contextlib.contextmanager
def lock(path, shared=False, wait=True):
    flags = os.O_CREAT | os.O_RDWR
    if WINDOWS:
        try:
            if is_reparse_point(path.lstat()):
                raise ValueError("amt_cache_invalid")
        except FileNotFoundError:
            pass
    else:
        flags |= os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("amt_cache_invalid")
        if WINDOWS:
            current = path.lstat()
            if is_reparse_point(current) or not os.path.samestat(info, current):
                raise ValueError("amt_cache_invalid")
            with windows_lock(fd, shared, wait):
                yield
        else:
            import fcntl

            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError("amt_cache_invalid")
            fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | (0 if wait else fcntl.LOCK_NB))
            yield
    finally:
        os.close(fd)


def private_root(path):
    # Windows uses the ACL inherited from the user's local app-data directory.
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or is_reparse_point(info)
            or (not WINDOWS and (info.st_uid != os.getuid() or info.st_mode & 0o077))):
        raise ValueError("amt_cache_invalid")
    return path


def shared_root():
    # Do not use TMPDIR: each worker has its own temporary directory.
    if WINDOWS:
        local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        return private_root(local / "hme-amt")
    return private_root(Path("/tmp") / f"hme-amt-{os.getuid()}")


def gpu_lock():
    return lock(shared_root() / "gpu.lock")


def stem_cache_root():
    root = Path(os.environ.get("HME_AMT_CACHE_DIR") or shared_root() / "stems")
    if not root.is_absolute():
        raise ValueError("amt_cache_invalid")
    return private_root(root)


def entry_lock(root, key):
    # Fixed stripes bound lock metadata even when audio keys churn indefinitely.
    return root / ("entry-" + key[:3] + ".lock")


@contextlib.contextmanager
def audition_lease(root, key):
    if len(key) != 64 or any(char not in "0123456789abcdef" for char in key):
        raise ValueError("amt_cache_invalid_key")
    with lock(entry_lock(root, key), shared=True):
        entry = root / key
        if not is_cache_directory(entry):
            raise FileNotFoundError("amt_stem_cache_entry_unavailable")
        os.utime(entry)
        yield entry


@contextlib.contextmanager
def stems(input_path, digest, device, expected_files, reservation, build):
    root = stem_cache_root()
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
            if (is_cache_directory(entry) and
                    {item.name for item in entry.iterdir()} == expected_files and
                    all(stat.S_ISREG(item.lstat().st_mode) and item.stat().st_nlink == 1 for item in entry.iterdir())):
                os.utime(entry)
                hit = True
            else:
                hit = False
                if entry.exists():
                    shutil.rmtree(entry)
                entries = [item for item in root.iterdir() if is_cache_directory(item) and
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
