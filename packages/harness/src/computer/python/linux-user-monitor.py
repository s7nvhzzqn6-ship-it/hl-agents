import ctypes, glob, json, os, selectors, struct, sys
EVENT_SIZE = 24
EV_KEY, EV_REL, EV_ABS = 1, 2, 3
OUR_DEVICE = "hl-computer"
sel = selectors.DefaultSelector()
registered = set()
libc = ctypes.CDLL(None, use_errno=True)
inotify_fd = -1
try:
    inotify_fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if inotify_fd >= 0:
        libc.inotify_add_watch(inotify_fd, b"/dev/input", 0x100)  # IN_CREATE
        sel.register(inotify_fd, selectors.EVENT_READ, {"inotify": True})
except Exception:
    inotify_fd = -1
def scan():
    for path in sorted(glob.glob("/dev/input/event*")):
        if path in registered:
            continue
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            name_path = "/sys/class/input/" + os.path.basename(path) + "/device/name"
            try:
                name = open(name_path, encoding="utf-8", errors="replace").read().strip()
            except Exception:
                name = ""
            row = {"fd": fd, "name": name, "tagged": OUR_DEVICE in name}
            sel.register(fd, selectors.EVENT_READ, row)
            registered.add(path)
        except Exception:
            pass
while True:
    scan()
    for key, _ in sel.select(timeout=1.0):
        row = key.data
        if row.get("inotify"):
            try: os.read(inotify_fd, 4096)
            except OSError: pass
            continue
        try:
            data = os.read(row["fd"], EVENT_SIZE)
        except OSError:
            continue
        while len(data) >= EVENT_SIZE:
            _tv_sec, _tv_usec, typ, code, value = struct.unpack("llHHI", data[:EVENT_SIZE])
            data = data[EVENT_SIZE:]
            kind = None
            escape = False
            if typ == EV_KEY and value in (0, 1):
                kind = "key_down" if value == 1 else "key_up"
                escape = code == 1
            elif typ == EV_REL and code in (0, 1):
                kind = "mouse_move"
            elif typ == EV_ABS and code in (0, 1):
                kind = "mouse_move"
            if kind:
                print(json.dumps({"kind": kind, "tagged": row["tagged"], "escape": escape, "t": 0}), flush=True)
