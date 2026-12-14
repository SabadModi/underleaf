"""Launch a remote build under Landlock and seccomp. No elevated privileges."""
import ctypes as c
import errno
import json
import os
from pathlib import Path
import resource
import stat
import struct
import sys


def check(result):
    if result < 0:
        error = c.get_errno() if result == -1 else -result
        raise OSError(error, os.strerror(error))
    return result


def restrict_files(root, build, program, files):
    # Linux landlock.h. Require ABI 3 so TRUNCATE is controlled too.
    libc = c.CDLL(None, use_errno=True)
    create, add, restrict = 444, 445, 446
    if check(libc.syscall(create, None, 0, 1)) < 3:
        raise RuntimeError("requires Landlock ABI 3 or newer")
    execute, write, read, list_dir = 1, 2, 4, 8
    remove, create_file, truncate = 1 << 5, 1 << 8, 1 << 14
    handled = struct.pack("Q", (1 << 15) - 1)
    rules = check(libc.syscall(create, handled, len(handled), 0))

    def grant(path, rights, project=False):
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            if project:
                # Check the opened inode, including intermediate directories.
                info = os.fstat(fd)
                if os.readlink(f"/proc/self/fd/{fd}") != str(path):
                    raise ValueError("linked paths cannot be shared")
                if path == build:
                    if not stat.S_ISDIR(info.st_mode):
                        raise ValueError("invalid build directory")
                elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError("only regular, unlinked files can be shared")
            check(libc.syscall(add, rules, 1, struct.pack("Qi", rights, fd), 0))
        finally:
            os.close(fd)

    if build.parent.parent != root or build.parent.name != ".underleaf":
        raise ValueError("expected a dedicated build directory beneath .underleaf")
    grant(build, read | list_dir | write | remove | create_file | truncate, project=True)
    for name in files:
        path = Path(name)
        if path.is_absolute() or any(part.startswith(".") for part in path.parts):
            raise ValueError("invalid shared path")
        grant(root / path, read, project=True)

    # Only the compiler and its dynamic linker may execute. Project inputs
    # and the pre-populated TeX bundle stay read-only.
    grant(program, read | execute)
    for linker in ("/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1"):
        if os.path.exists(linker):
            grant(linker, read | execute)
    resources = ["/lib", "/lib64", "/etc/ld.so.cache", "/etc/localtime", "/etc/fonts",
                 "/usr/share/fontconfig", "/usr/share/fonts", "/usr/share/pandoc",
                 "/var/cache/fontconfig", "/dev/urandom", Path.home() / ".cache/tectonic"]
    prefix = program.parent.parent
    if (prefix / "conda-meta").is_dir():
        resources.extend(prefix / p for p in ("lib", "etc/fonts", "share/fontconfig", "fonts"))
    for item in resources:
        if os.path.exists(item):
            grant(item, read | list_dir if os.path.isdir(item) else read)

    check(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    check(libc.syscall(restrict, rules, 0))
    os.close(rules)


def restrict_syscalls():
    # No sockets, io_uring or child processes. Pandoc needs threads.
    sec = c.CDLL("libseccomp.so.2", use_errno=True)
    sec.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(sec.seccomp_init(0x00050000 | errno.ENOSYS))
    if not ctx:
        raise RuntimeError("could not create seccomp filter")
    allow = 0x7fff0000
    calls = """
        access arch_prctl brk clock_gettime clock_nanosleep close dup dup2 dup3
        epoll_create1 epoll_ctl epoll_pwait epoll_wait eventfd2 execve exit exit_group
        faccessat faccessat2 fcntl fstat fstatfs ftruncate futex getcwd getdents64
        getegid geteuid getgid getpid getrandom gettid gettimeofday getuid ioctl
        lseek lstat madvise mkdir mkdirat mmap mprotect mremap munmap nanosleep
        newfstatat open openat pipe pipe2 poll ppoll prctl pread64 prlimit64
        pwrite64 read readlink readlinkat readv rseq rt_sigaction rt_sigprocmask
        rt_sigreturn sched_getaffinity sched_yield set_robust_list set_tid_address
        sigaltstack stat statfs statx sysinfo timerfd_create timerfd_settime
        uname unlink unlinkat write writev
    """
    for name in calls.split():
        nr = sec.seccomp_syscall_resolve_name(name.encode())
        if nr >= 0:
            check(sec.seccomp_rule_add(ctx, allow, nr, 0))
    # SCMP_CMP_MASKED_EQ on clone's flags argument requires CLONE_THREAD.
    thread = struct.pack("IIQQ", 0, 7, 0x10000, 0x10000)
    clone = sec.seccomp_syscall_resolve_name(b"clone")
    check(sec.seccomp_rule_add_array(ctx, allow, clone, 1, thread))
    check(sec.seccomp_load(ctx))


def main():
    if sys.platform != "linux" or os.uname().machine not in ("x86_64", "aarch64"):
        raise RuntimeError("remote builds require Linux x86_64 or aarch64")
    root, build, program = map(Path, sys.argv[1:4])
    if not program.is_absolute():
        raise ValueError("compiler must be an absolute path")
    program = program.resolve(strict=True)
    with os.fdopen(3) as manifest:
        files = json.load(manifest)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    resource.setrlimit(resource.RLIMIT_FSIZE, (128 << 20,) * 2)
    resource.setrlimit(resource.RLIMIT_AS, (2 << 30,) * 2)
    restrict_files(root, build, program, files)
    restrict_syscalls()
    os.execv(program, [str(program), *sys.argv[4:]])


try:
    main()
except Exception as error:
    sys.exit(f"error: remote build isolation failed: {error}")
