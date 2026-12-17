/**
 * 远端 Linux 桌面 helper（Python 3）。
 *
 * 由宿主通过 SSH exec 上传到远端 /tmp/hl-computer/hl-computer.py 后调用；
 * 截图走 gnome-screenshot，键鼠注入走 /dev/uinput，控件树走 AT-SPI（pyatspi），
 * 无原生模块、不依赖常驻 daemon。
 *
 * 本文件由 pnpm helper:sync 从同目录的 linux-helper.py 生成，请勿手工编辑。
 * 要改 Python 代码请直接改 linux-helper.py，改完重新生成；
 * tests/unit/computer-remote-input.test.ts 会校验两者一致。
 */
export const LINUX_HELPER_PY = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HL Agents 远端 Linux 桌面操作 helper。

由宿主通过 SSH exec 调用；自身不常驻：
  run <capture.ps1|input.ps1|observe.ps1> <base64(json)>
  state | stop <reason> | clear-stop
  guard-start <base64(json)> | guard-stop <0|1> | guard-state
  probe
  _atspi <base64(json)>   # 以桌面用户身份查询/操作 AT-SPI 控件树
  _guard <base64(json)>   # 以桌面用户身份显示接管提示条（tkinter / XWayland）
"""
import base64
import fcntl
import glob
import json
import os
import pwd
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

HELPER_VERSION = "1"
STATE_DIR = Path(os.environ.get("HL_COMPUTER_REMOTE_DIR", "/tmp/hl-computer"))
SHOTS_DIR = STATE_DIR / "shots"
AGENT_FRAME = SHOTS_DIR / "agent-latest.jpg"
AGENT_PID = STATE_DIR / "agent-capture.pid"
HELPER_PATH = os.path.abspath(__file__)

# ---- 通用 ---------------------------------------------------------------

def out(obj):
    print(json.dumps(obj, ensure_ascii=False))


def fail(message):
    out({"ok": False, "error": str(message)})
    return 0


def ensure_state_dir():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(STATE_DIR, 0o777)
    except OSError:
        pass
    SHOTS_DIR.mkdir(parents=True, exist_ok=True)


def stop_flag_path():
    return STATE_DIR / "stop.flag"


def read_stop():
    path = stop_flag_path()
    if not path.exists():
        return False, None
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return True, "unknown"
    m = re.search(r"reason=(\\S+)", raw)
    return True, (m.group(1) if m else "unknown")


def write_stop(reason="agent"):
    ensure_state_dir()
    try:
        stop_flag_path().write_text(
            "reason=%s at=%s\\n" % (reason, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())),
            encoding="utf-8",
        )
        os.chmod(stop_flag_path(), 0o666)
    except OSError:
        pass


def clear_stop():
    try:
        stop_flag_path().unlink()
    except OSError:
        pass


# ---- 会话与环境 ---------------------------------------------------------

def _loginctl(*args):
    try:
        return subprocess.run(
            ["loginctl", *args], capture_output=True, text=True, timeout=8
        )
    except Exception:
        return None


def _parse_props(text):
    props = {}
    for line in text.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            props[k.strip()] = v.strip()
    return props


def find_graphical_session():
    """找到当前活动的图形会话（优先 seat0 的 X11/Wayland 会话）。

    一次 show-session 查询所有会话属性（多 ID 批量查询约 30ms），
    避免逐会话启动 loginctl（6 个会话会拖到 300ms+）拖慢面板检测与输入前自检。
    """
    res = _loginctl("list-sessions", "--no-legend")
    if not res or res.returncode != 0:
        return None
    rows = []
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        rows.append((parts[0], parts[2]))
    if not rows:
        return None
    wanted = ("Id", "Name", "Type", "Active", "State", "Seat", "Display", "LockedHint")
    props_by_id = {}
    ids = [row[0] for row in rows]
    bulk = _loginctl(
        "show-session", *ids,
        "-p", "Id", "-p", "Name", "-p", "Type", "-p", "Active",
        "-p", "State", "-p", "Seat", "-p", "Display", "-p", "LockedHint",
    )
    if bulk and bulk.returncode == 0:
        current = {}
        for line in (bulk.stdout or "").splitlines():
            line = line.strip()
            if not line:
                if current.get("Id"):
                    props_by_id[current["Id"]] = current
                current = {}
                continue
            if "=" in line:
                k, v = line.split("=", 1)
                k = k.strip()
                if k == "Id" and current.get("Id"):
                    props_by_id[current["Id"]] = current
                    current = {}
                if k in wanted:
                    current[k] = v.strip()
        if current.get("Id"):
            props_by_id[current["Id"]] = current
    candidates = []
    for sid, fallback_user in rows:
        props = props_by_id.get(sid)
        if not props:
            info = _loginctl("show-session", sid, "-p", "Id", "-p", "Name", "-p", "Type",
                             "-p", "Active", "-p", "State", "-p", "Seat", "-p", "Display",
                             "-p", "LockedHint")
            if not info or info.returncode != 0:
                continue
            props = _parse_props(info.stdout)
        stype = props.get("Type", "")
        if stype not in ("wayland", "x11"):
            continue
        if props.get("Active", "") != "yes":
            continue
        if props.get("State", "") not in ("active", "online", ""):
            continue
        user = props.get("Name") or fallback_user
        try:
            pw = pwd.getpwnam(user)
            uid = pw.pw_uid
            home = pw.pw_dir
        except KeyError:
            continue
        candidates.append({
            "sessionId": props.get("Id", sid),
            "user": user,
            "uid": uid,
            "home": home,
            "type": stype,
            "seat": props.get("Seat", ""),
            "display": props.get("Display", ""),
            "locked": props.get("LockedHint", "no") == "yes",
            "runtimeDir": "/run/user/%d" % uid,
        })
    if not candidates:
        return None
    # seat0 优先，其次按会话号
    candidates.sort(key=lambda c: (0 if c["seat"] == "seat0" else 1, c["sessionId"]))
    sess = candidates[0]
    env = {
        "HOME": sess["home"],
        "USER": sess["user"],
        "LOGNAME": sess["user"],
        "SHELL": "/bin/bash",
        "XDG_RUNTIME_DIR": sess["runtimeDir"],
        "DBUS_SESSION_BUS_ADDRESS": "unix:path=%s/bus" % sess["runtimeDir"],
        "XDG_SESSION_TYPE": sess["type"],
        "PATH": os.environ.get(
            "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
        ),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
    }
    if sess["type"] == "wayland":
        env["XDG_CURRENT_DESKTOP"] = "ubuntu:GNOME"
        for sock in sorted(glob.glob(sess["runtimeDir"] + "/wayland-*")):
            if not sock.endswith(".lock"):
                env["WAYLAND_DISPLAY"] = os.path.basename(sock)
                break
        for auth in sorted(glob.glob(sess["runtimeDir"] + "/.mutter-Xwaylandauth.*")):
            env["XAUTHORITY"] = auth
            break
        if "XAUTHORITY" not in env:
            default_xauth = os.path.join(sess["home"], ".Xauthority")
            if os.path.exists(default_xauth):
                env["XAUTHORITY"] = default_xauth
        for xpath in sorted(glob.glob("/tmp/.X11-unix/X*")):
            try:
                if os.stat(xpath).st_uid == sess["uid"]:
                    env["DISPLAY"] = ":" + os.path.basename(xpath)[1:]
                    break
            except OSError:
                continue
    elif sess["display"]:
        env["DISPLAY"] = sess["display"]
        default_xauth = os.path.join(sess["home"], ".Xauthority")
        if os.path.exists(default_xauth):
            env["XAUTHORITY"] = default_xauth
    sess["env"] = env
    return sess


def refresh_locked(sess):
    info = _loginctl("show-session", sess["sessionId"], "-p", "LockedHint")
    if info and info.returncode == 0:
        props = _parse_props(info.stdout)
        sess["locked"] = props.get("LockedHint", "no") == "yes"
    return sess["locked"]


def run_as_user(sess, cmd, stdin_data=None, timeout=20, binary=False, env_extra=None):
    env = dict(sess["env"])
    if env_extra:
        env.update(env_extra)
    if os.geteuid() != sess["uid"]:
        runuser = shutil.which("runuser") or "/usr/sbin/runuser"
        full = [runuser, "-u", sess["user"], "--", "env"]
        full += ["%s=%s" % (k, v) for k, v in env.items()]
        full += list(cmd)
    else:
        full = list(cmd)
    return subprocess.run(
        full,
        input=stdin_data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        text=not binary,
        cwd=sess["home"],
        env=env,
    )


def require_session(need_unlocked=False):
    sess = find_graphical_session()
    if not sess:
        raise RuntimeError("远端未找到活动的图形桌面会话（GNOME/X11）：请确认桌面用户已登录")
    if need_unlocked and refresh_locked(sess):
        raise RuntimeError("远端桌面处于锁屏状态，无法操作：请先在远端解锁屏幕")
    return sess


def call_atspi(sess, payload, timeout=25):
    b64 = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode("utf-8")).decode("ascii")
    try:
        res = run_as_user(
            sess, ["python3", HELPER_PATH, "_atspi", b64], timeout=timeout
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("AT-SPI 操作超时")
    lines = [ln.strip() for ln in (res.stdout or "").splitlines() if ln.strip()]
    for line in reversed(lines):
        try:
            parsed = json.loads(line)
        except ValueError:
            continue
        if isinstance(parsed, dict) and "ok" in parsed:
            if parsed.get("ok"):
                return parsed
            raise RuntimeError(parsed.get("error") or "AT-SPI 操作失败")
    detail = (res.stderr or "").strip()[:300]
    raise RuntimeError("AT-SPI helper 失败（退出码 %s）%s" % (res.returncode, ("：" + detail) if detail else ""))


# ---- uinput 虚拟设备 ----------------------------------------------------

UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_SET_ABSBIT = 0x40045567
UI_SET_PROPBIT = 0x4004556E
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
EV_SYN = 0
EV_KEY = 1
EV_REL = 2
SYN_REPORT = 0

BTN_LEFT = 272
BTN_RIGHT = 273
BTN_MIDDLE = 274
REL_X = 0
REL_Y = 1
REL_HWHEEL = 6
REL_WHEEL = 8
EV_ABS = 3
ABS_X = 0
ABS_Y = 1


class UInput:
    def __init__(self, name, keys=None, rels=None, abs_axes=None):
        keys = list(keys or [])
        rels = list(rels or [])
        abs_axes = list(abs_axes or [])
        self.fd = None
        self.keys = keys
        try:
            self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        except PermissionError:
            raise RuntimeError("无法访问 /dev/uinput：需要 root 权限或 udev 规则")
        except FileNotFoundError:
            raise RuntimeError("远端没有 /dev/uinput：无法注入键鼠（请加载 uinput 内核模块）")
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_SYN)
        if keys:
            fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
            for code in sorted(set(keys)):
                fcntl.ioctl(self.fd, UI_SET_KEYBIT, code)
        if rels:
            fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_REL)
            for code in sorted(set(rels)):
                fcntl.ioctl(self.fd, UI_SET_RELBIT, code)
        if abs_axes:
            fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_ABS)
            for code in sorted(set(abs_axes)):
                fcntl.ioctl(self.fd, UI_SET_ABSBIT, code)
        absmax = [0] * 64
        absmin = [0] * 64
        for code in abs_axes:
            absmax[code] = 32767
        raw = name.encode("utf-8")[:79] + b"\\x00" * (80 - len(name.encode("utf-8")[:79]))
        dev = raw + struct.pack("HHHH", 0x03, 0x1234, 0x5678, 1)
        dev += struct.pack("i", 0)
        dev += struct.pack("64i", *absmax)
        dev += struct.pack("64i", *absmin)
        dev += struct.pack("64i", *([0] * 64)) * 2
        assert len(dev) == 1116, len(dev)
        os.write(self.fd, dev)
        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        time.sleep(1.8)

    def emit(self, etype, code, value):
        os.write(self.fd, struct.pack("llHHi", 0, 0, etype, code, value))

    def syn(self):
        self.emit(EV_SYN, SYN_REPORT, 0)

    def key_event(self, code, down, repeat=False):
        value = 2 if repeat else (1 if down else 0)
        self.emit(EV_KEY, code, value)
        self.syn()

    def tap(self, code, hold=0.04, gap=0.04):
        self.key_event(code, True)
        time.sleep(hold)
        self.key_event(code, False)
        time.sleep(gap)

    def close(self):
        if self.fd is not None:
            try:
                fcntl.ioctl(self.fd, UI_DEV_DESTROY)
            except OSError:
                pass
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


KEY_CODES = {
    "a": 30, "b": 48, "c": 46, "d": 32, "e": 18, "f": 33, "g": 34, "h": 35,
    "i": 23, "j": 36, "k": 37, "l": 38, "m": 50, "n": 49, "o": 24, "p": 25,
    "q": 16, "r": 19, "s": 31, "t": 20, "u": 22, "v": 47, "w": 17, "x": 45,
    "y": 21, "z": 44,
    "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10,
    "0": 11,
    " ": 57, "\\n": 28, "\\t": 15, "-": 12, "=": 13, "[": 26, "]": 27,
    "\\\\": 43, ";": 39, "'": 40, "\`": 41, ",": 51, ".": 52, "/": 53,
}
SHIFTED_CHARS = {
    "!": 2, "@": 3, "#": 4, "$": 5, "%": 6, "^": 7, "&": 8, "*": 9, "(": 10,
    ")": 11, "_": 12, "+": 13, "{": 26, "}": 27, "|": 43, ":": 39, '"': 40,
    "~": 41, "<": 51, ">": 52, "?": 53,
}
SHIFT = 42
CTRL = 29
ALT = 56
SUPER = 125

NAMED_KEYS = {
    "ctrl": CTRL, "control": CTRL, "shift": SHIFT, "alt": ALT, "altgr": 100,
    "super": SUPER, "win": SUPER, "cmd": SUPER, "meta": SUPER,
    "enter": 28, "return": 28, "tab": 15, "esc": 1, "escape": 1, "space": 57,
    "backspace": 14, "delete": 111, "del": 111, "insert": 110,
    "home": 102, "end": 107, "pageup": 104, "pagedown": 109,
    "up": 103, "down": 108, "left": 105, "right": 106,
    "capslock": 58, "printscreen": 99, "prtsc": 99, "pause": 119,
    "f1": 59, "f2": 60, "f3": 61, "f4": 62, "f5": 63, "f6": 64,
    "f7": 65, "f8": 66, "f9": 67, "f10": 68, "f11": 87, "f12": 88,
    "minus": 12, "equal": 13, "comma": 51, "period": 52, "slash": 53,
    "backslash": 43, "semicolon": 39, "apostrophe": 40, "grave": 41, "quote": 40, "backquote": 41,
    "bracketleft": 26, "bracketright": 27,
    "numpad0": 82, "numpad1": 79, "numpad2": 80, "numpad3": 81, "numpad4": 75,
    "numpad5": 76, "numpad6": 77, "numpad7": 71, "numpad8": 72, "numpad9": 73,
    "multiply": 55, "add": 78, "subtract": 74, "decimal": 83, "divide": 98, "numpadenter": 96, "numpadadd": 78, "numpadsubtract": 74, "numpadmultiply": 55, "numpaddecimal": 83, "numpaddivide": 98,
    "contextmenu": 127, "capslock": 58, "numlock": 69, "scrolllock": 70,
}


def resolve_key(name):
    raw = str(name).strip()
    if not raw:
        raise RuntimeError("按键名不能为空")
    low = raw.lower()
    if low in NAMED_KEYS:
        return NAMED_KEYS[low]
    if len(raw) == 1:
        ch = raw
        if ch in KEY_CODES:
            return KEY_CODES[ch]
        if ch.isalpha():
            return KEY_CODES[ch.lower()]
        if ch in SHIFTED_CHARS:
            return SHIFTED_CHARS[ch]
    if raw in SHIFTED_CHARS:
        return SHIFTED_CHARS[raw]
    raise RuntimeError("无法识别的按键：%s" % name)


def char_to_events(ch):
    """返回 [(use_shift, keycode)] 或 None 表示需要走剪贴板。"""
    if ch in KEY_CODES:
        return False, KEY_CODES[ch]
    if ch.isalpha() and ch.lower() in KEY_CODES:
        return (True, KEY_CODES[ch.lower()]) if ch.isupper() else (False, KEY_CODES[ch.lower()])
    if ch in SHIFTED_CHARS:
        return True, SHIFTED_CHARS[ch]
    return None


# ---- 常驻输入服务：跨进程保持按键/鼠标状态，避免每次动作重建 uinput ----

INPUT_SOCK = STATE_DIR / "input.sock"
INPUT_PID = STATE_DIR / "input.pid"
INPUT_LOG = STATE_DIR / "input-server.log"
LIVE_LOG = STATE_DIR / "live.log"
# 输入服务协议版本：_live 重连时若常驻输入服务版本一致就直接复用，
# 不再每次重建 uinput 设备（设备初始化要等 1.8 秒，重连/切面板会明显卡顿）。
INPUT_PROTOCOL = 7
# 相对移动的单步像素：保持与旧实现一致的 2px 粒度（落点精度已实测接近 1:1），
# 区别只是不再 sleep 逐格爬行——一次性写完，一次移动从秒级降到亚毫秒级。
POINTER_STEP = 2
# 单次移动的像素上限，避免异常坐标把指针甩出屏幕
POINTER_MAX_DELTA = 8192
# 敲击的按下保持时间与字符间隔（毫秒）。
# 每个 key_event 都带 SYN，内核/X11 无需长 hold 即可识别；过长会让整串输入
# 在持锁状态下耗时数百毫秒，边打字边移动鼠标时明显卡顿。压缩到够用的最小值。
# 实测 4ms 保持 + 3ms 修饰键间隔在 GNOME Wayland + IBus 下会偶发丢修饰键
# （冒号变分号、大写变小写）；8ms 保持 + 10ms 修饰键间隔在批量测试中稳定。
KEY_HOLD_MS = 8
KEY_GAP_MS = 8
KEY_MOD_MS = 0.010
# 采集占空比上限：截图再慢也不能把 CPU 抢光，否则输入延迟会被拖垮
CAPTURE_DUTY = 0.55


def _append_log(path, message):
    """把诊断信息落到远端日志文件。

    输入服务此前把 stderr 丢进 /dev/null，绝对定位设备建不起来这类降级完全看不到原因。
    """
    try:
        with open(str(path), "a", encoding="utf-8") as handle:
            handle.write("%s %s\\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), message))
    except OSError:
        pass


def _tail(path, limit=6):
    try:
        raw = Path(str(path)).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    return [line for line in raw.splitlines() if line.strip()][-limit:]


_CURSOR_SAVE = {"at": 0.0}


def _save_cursor_throttled(x, y):
    """光标落盘限流：接管时每秒可能有上百次移动，逐次写文件只会放大 I/O 压力。"""
    now = time.time()
    if now - _CURSOR_SAVE["at"] < 0.05:
        return
    _CURSOR_SAVE["at"] = now
    save_cursor(x, y)


def _input_pid_alive():
    try:
        pid = int(INPUT_PID.read_text(encoding="utf-8").strip())
        os.kill(pid, 0)
        return pid
    except Exception:
        return None


_INPUT_START_LOCK = threading.Lock()
# 同一 helper 进程内短时间内已确认存活的输入服务 PID（避免每条输入指令都 ping 一次）
_INPUT_VERIFIED = {"pid": 0, "at": 0.0}


def input_server_start():
    with _INPUT_START_LOCK:
        return _input_server_start_locked()


def _input_call_raw(command, timeout=0.8):
    """不触发自启动的原始输入服务调用（用于启动前探活 / ping）。"""
    payload = json.dumps(command, ensure_ascii=False).encode("utf-8")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(INPUT_SOCK))
        sock.sendall(payload + b"\\n")
        data = sock.recv(4096)
    finally:
        sock.close()
    return json.loads(data.decode("utf-8"))


def _input_server_start_locked():
    ensure_state_dir()
    pid = _input_pid_alive()
    if pid and INPUT_SOCK.exists():
        if _INPUT_VERIFIED["pid"] == pid and (time.time() - _INPUT_VERIFIED["at"]) < 5.0:
            return pid
        try:
            reply = _input_call_raw({"type": "ping", "protocol": INPUT_PROTOCOL}, timeout=0.6)
            if reply.get("ok") and int(reply.get("protocol") or 0) == INPUT_PROTOCOL:
                _INPUT_VERIFIED["pid"] = pid
                _INPUT_VERIFIED["at"] = time.time()
                return pid
        except Exception:
            pass
        _INPUT_VERIFIED["pid"] = 0
        # 旧版本或卡死的输入服务：结束它再重建
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        deadline = time.time() + 1.2
        while time.time() < deadline and _input_pid_alive():
            time.sleep(0.05)
    if not os.path.exists("/dev/uinput") or not os.access("/dev/uinput", os.W_OK):
        raise RuntimeError("无法访问 /dev/uinput：需要 root 权限或 udev 规则，无法接管键鼠")
    try:
        if INPUT_SOCK.exists():
            INPUT_SOCK.unlink()
    except OSError:
        pass
    try:
        subprocess.Popen(
            ["python3", HELPER_PATH, "_inputserver"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as exc:
        raise RuntimeError("启动输入服务失败：%s" % exc)
    deadline = time.time() + 4.0
    while time.time() < deadline:
        if INPUT_SOCK.exists() and _input_pid_alive():
            return _input_pid_alive()
        time.sleep(0.05)
    raise RuntimeError("输入服务启动超时")


def _input_send(command, timeout=2.0):
    """向常驻输入服务发一条指令并等回复。

    超时收紧到 2 秒：输入服务卡住时，输入循环必须尽快失败并继续，
    不能让一个事件把整条接管通道堵死。
    """
    input_server_start()
    payload = json.dumps(command, ensure_ascii=False).encode("utf-8")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(INPUT_SOCK))
        sock.sendall(payload + b"\\n")
        data = sock.recv(4096)
    finally:
        sock.close()
    try:
        reply = json.loads(data.decode("utf-8"))
    except Exception:
        raise RuntimeError("输入服务响应无效")
    if not reply.get("ok"):
        raise RuntimeError(reply.get("error") or "输入服务失败")
    return reply


def _rel_move_events(dx, dy):
    """生成一次相对移动的事件字节流（纯函数，便于单独自测）。

    事件粒度与旧实现完全一致（2px 一步，落点精度不变），去掉的只有每步之间的 sleep：
    旧实现 2px/12ms 爬完全屏要十几秒，这正是接管「点了半天才回应」的根因。
    """
    rx = int(dx)
    ry = int(dy)
    if rx == 0 and ry == 0:
        return b""
    buf = bytearray()
    while rx or ry:
        sx = max(-POINTER_STEP, min(POINTER_STEP, rx))
        sy = max(-POINTER_STEP, min(POINTER_STEP, ry))
        buf += struct.pack("llHHi", 0, 0, EV_REL, REL_X, sx)
        buf += struct.pack("llHHi", 0, 0, EV_REL, REL_Y, sy)
        rx -= sx
        ry -= sy
    buf += struct.pack("llHHi", 0, 0, EV_SYN, SYN_REPORT, 0)
    return bytes(buf)


def _inputserver_main():
    """常驻输入服务。

    接管卡顿的根因都在这里，修法也集中在这里：
    - 每条指令一个线程：accept 循环不再被单条慢指令堵住；
    - 定位与按键合并为一次往返：点击不必先「爬」到目标位置；
    - 相对移动改成一次性的小步事件突发，不再 2px/12ms 逐格爬行；
    - 整串文本、组合键也都变成一次往返。
    """
    ensure_state_dir()
    codes = set(KEY_CODES.values()) | set(SHIFTED_CHARS.values()) | set(NAMED_KEYS.values())
    codes.update([BTN_LEFT, BTN_RIGHT, BTN_MIDDLE])
    devices = {"mouse": None, "kbd": None, "abs": None}
    screen = {"size": None}
    pointer = {"pos": [0, 0], "known": False, "mode": "rel"}
    # 必须用可重入锁：serve() 持锁执行 handle_command，handle_command 里的 position()
    # 会再次取锁读取/更新指针状态。用普通 Lock 会在第一条指令上直接死锁。
    exec_lock = threading.RLock()

    def build(name, factory):
        try:
            devices[name] = factory()
        except Exception as exc:
            _append_log(INPUT_LOG, "device %s failed: %s" % (name, exc))

    def make_abs():
        return UInput(
            "hl-computer-abs",
            keys=[BTN_LEFT, BTN_RIGHT, BTN_MIDDLE],
            rels=[REL_WHEEL, REL_HWHEEL],
            abs_axes=[ABS_X, ABS_Y],
        )

    def make_mouse():
        return UInput(
            "hl-computer-mouse",
            keys=[BTN_LEFT, BTN_RIGHT, BTN_MIDDLE],
            rels=[REL_X, REL_Y, REL_WHEEL, REL_HWHEEL],
        )

    def make_kbd():
        return UInput("hl-computer-kbd", keys=sorted(codes))

    # 三个设备并行创建：UInput 创建后内核要花时间识别，串行会把启动拖到 5 秒以上
    builders = [
        threading.Thread(target=build, args=("abs", make_abs), daemon=True),
        threading.Thread(target=build, args=("mouse", make_mouse), daemon=True),
        threading.Thread(target=build, args=("kbd", make_kbd), daemon=True),
    ]
    for worker in builders:
        worker.start()
    for worker in builders:
        worker.join()

    mouse = devices["mouse"]
    kbd = devices["kbd"]
    if mouse is None or kbd is None:
        _append_log(INPUT_LOG, "input server aborted: uinput device unavailable")
        raise RuntimeError("无法创建 /dev/uinput 键鼠设备：需要 root 权限或 udev 规则")
    if devices["abs"] is None:
        _append_log(INPUT_LOG, "absolute pointer unavailable, falling back to relative burst")

    known = load_cursor()
    pointer["pos"] = list(known) if known else [0, 0]
    pointer["known"] = known is not None
    if INPUT_SOCK.exists():
        try:
            INPUT_SOCK.unlink()
        except OSError:
            pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(INPUT_SOCK))
    os.chmod(str(INPUT_SOCK), 0o666)
    server.listen(16)
    try:
        INPUT_PID.write_text(str(os.getpid()), encoding="utf-8")
        os.chmod(str(INPUT_PID), 0o666)
    except OSError:
        pass
    _append_log(INPUT_LOG, "input server started pid=%s abs=%s cursor_known=%s" % (
        os.getpid(), devices["abs"] is not None, pointer["known"]))

    def reply(ok=True, **kw):
        return json.dumps({"ok": ok, **kw}).encode("utf-8")

    def button_code(name):
        table = {"left": BTN_LEFT, "right": BTN_RIGHT, "middle": BTN_MIDDLE}
        return table.get(str(name or "left").lower(), BTN_LEFT)

    def rel_move(dx, dy):
        payload = _rel_move_events(dx, dy)
        if payload:
            os.write(mouse.fd, payload)

    def position(x, y):
        """把指针定位到 (x, y)：优先绝对定位设备，否则相对小步突发。返回使用的模式。"""
        x = int(x)
        y = int(y)
        with exec_lock:
            cur = list(pointer["pos"])
            known_now = pointer["known"]
        size = screen["size"]
        abs_dev = devices["abs"]
        mode = "rel"
        if abs_dev is not None and size and size[0] > 1 and size[1] > 1:
            try:
                ax = max(0, min(32767, int(round(x * 32767.0 / max(1, size[0] - 1)))))
                ay = max(0, min(32767, int(round(y * 32767.0 / max(1, size[1] - 1)))))
                abs_dev.emit(EV_ABS, ABS_X, ax)
                abs_dev.emit(EV_ABS, ABS_Y, ay)
                abs_dev.syn()
                mode = "abs"
            except OSError as exc:
                _append_log(INPUT_LOG, "abs pointer failed: %s" % exc)
                devices["abs"] = None
        if mode == "rel":
            if not known_now:
                # 起点未知：先把指针顶到左上角建立基准，之后的增量才是精确的
                rel_move(-POINTER_MAX_DELTA, -POINTER_MAX_DELTA)
                cur = [0, 0]
            rel_move(
                max(-POINTER_MAX_DELTA, min(POINTER_MAX_DELTA, x - cur[0])),
                max(-POINTER_MAX_DELTA, min(POINTER_MAX_DELTA, y - cur[1])),
            )
        with exec_lock:
            pointer["pos"] = [x, y]
            pointer["known"] = True
            pointer["mode"] = mode
        _save_cursor_throttled(x, y)
        return mode

    def position_fast(x, y):
        """无锁快速定位，专供高频 move 使用。

        move 是无状态的（只把指针放到绝对坐标，不依赖上一次位置），因此不与键盘
        序列保序，也不需要 exec_lock。这样即便 text/keys 等慢命令持锁 sleep，
        鼠标移动依然畅通——这是接管手感不再卡顿的关键。
        """
        x = int(x)
        y = int(y)
        abs_dev = devices["abs"]
        size = screen["size"]
        if abs_dev is not None and size and size[0] > 1 and size[1] > 1:
            try:
                ax = max(0, min(32767, int(round(x * 32767.0 / max(1, size[0] - 1)))))
                ay = max(0, min(32767, int(round(y * 32767.0 / max(1, size[1] - 1)))))
                abs_dev.emit(EV_ABS, ABS_X, ax)
                abs_dev.emit(EV_ABS, ABS_Y, ay)
                abs_dev.syn()
            except OSError as exc:
                _append_log(INPUT_LOG, "abs pointer failed (fast): %s" % exc)
                devices["abs"] = None
                return
        # GIL 下字典的单次赋值是原子的；move 之间覆盖写无需加锁
        pointer["pos"] = [x, y]
        pointer["known"] = True
        pointer["mode"] = "abs" if devices["abs"] is not None else pointer.get("mode", "rel")
        _save_cursor_throttled(x, y)

    down_keys = set()
    down_at = {}
    mouse_down_at = {}

    def handle_command(cmd):
        typ = cmd.get("type")
        if typ == "ping":
            return {"ok": True, "protocol": INPUT_PROTOCOL}
        if typ == "screen":
            width = int(cmd.get("w") or 0)
            height = int(cmd.get("h") or 0)
            if width > 1 and height > 1:
                screen["size"] = [width, height]
                _append_log(INPUT_LOG, "screen geometry %sx%s" % (width, height))
            return {"ok": True, "screen": screen["size"]}
        if typ in ("move", "absmove"):
            position_fast(cmd.get("x", 0), cmd.get("y", 0))
            return {"ok": True, "cursor": list(pointer["pos"]), "mode": pointer.get("mode", "rel")}
        if typ in ("down", "up", "button"):
            button = cmd.get("button") or "left"
            action = cmd.get("action") or ("down" if typ == "down" else "up")
            if cmd.get("x") is not None and cmd.get("y") is not None:
                # 定位与按键在同一次往返里完成，点击不用先等指针爬过去
                position(cmd.get("x"), cmd.get("y"))
            bcode = button_code(button)
            if action == "down":
                mouse.key_event(bcode, True)
                mouse_down_at[bcode] = time.monotonic()
            else:
                started = mouse_down_at.pop(bcode, None)
                if started is not None:
                    remain = (KEY_HOLD_MS / 1000.0) - (time.monotonic() - started)
                    if remain > 0:
                        time.sleep(min(remain, 0.05))
                mouse.key_event(bcode, False)
            return {"ok": True, "button": button, "cursor": list(pointer["pos"])}
        if typ == "click":
            button = cmd.get("button") or "left"
            if cmd.get("x") is not None and cmd.get("y") is not None:
                position(cmd.get("x"), cmd.get("y"))
            mouse.key_event(button_code(button), True)
            time.sleep(0.02)
            mouse.key_event(button_code(button), False)
            return {"ok": True, "button": button, "cursor": list(pointer["pos"])}
        if typ == "scroll":
            direction = str(cmd.get("direction") or "down")
            clicks = max(1, min(20, int(cmd.get("clicks") or 1)))
            if cmd.get("x") is not None and cmd.get("y") is not None:
                position(cmd.get("x"), cmd.get("y"))
            axis = REL_HWHEEL if direction in ("left", "right") else REL_WHEEL
            sign = 1 if direction in ("up", "right") else -1
            for _ in range(clicks):
                mouse.emit(EV_REL, axis, sign)
                mouse.syn()
                time.sleep(0.005)
            return {"ok": True, "cursor": list(pointer["pos"])}
        if typ in ("keydown", "keyup"):
            codes_in = [int(value) for value in cmd.get("codes") or []]
            ordered = codes_in if typ == "keydown" else list(reversed(codes_in))
            for code in ordered:
                if typ == "keydown":
                    if code in down_keys:
                        # 浏览器自动重复（event.repeat）：GNOME Wayland/libinput 会忽略
                        # uinput 的 value=2，所以改成一松一按的连发（退格/方向键可用）。
                        kbd.key_event(code, False)
                        time.sleep(0.006)
                        kbd.key_event(code, True)
                    else:
                        down_keys.add(code)
                        down_at[code] = time.monotonic()
                        kbd.key_event(code, True)
                        if code in (CTRL, SHIFT, ALT, SUPER, 100):
                            # 修饰键按下后留一点间隔再处理下一个键：客户端极快连发
                            #（或测试脚本零延迟按键）时合成器会丢掉修饰键。
                            time.sleep(KEY_MOD_MS)
                else:
                    down_keys.discard(code)
                    started = down_at.pop(code, None)
                    if started is not None:
                        # 保证按下时长 >= KEY_HOLD_MS：自动化/极快点按的 down→up
                        # 只隔 1~2ms 时，合成器会吞键或丢修饰键；人工按键本来就 >30ms。
                        remain = (KEY_HOLD_MS / 1000.0) - (time.monotonic() - started)
                        if remain > 0:
                            time.sleep(min(remain, 0.05))
                    kbd.key_event(code, False)
            return {"ok": True, "keys": ordered}
        if typ == "keys":
            # 组合键一次往返完成（按下全部 → 保持 → 逆序松开）
            codes_in = [int(value) for value in cmd.get("codes") or []]
            for code in codes_in:
                kbd.key_event(code, True)
                time.sleep(KEY_MOD_MS)
            time.sleep(KEY_HOLD_MS / 1000.0)
            for code in reversed(codes_in):
                kbd.key_event(code, False)
                time.sleep(KEY_MOD_MS)
            return {"ok": True, "keys": codes_in}
        if typ == "text":
            # 整串文本一次往返完成，敲字不再逐字符往返。
            # Shift 保持到连续大写/符号段结束再松开：逐个字符切换 Shift 在
            # 合成器里会偶发丢修饰键（大写变小写、冒号变分号）。
            text = str(cmd.get("text") or "")
            interval_ms = float(cmd.get("interval") or 0)
            gap = (interval_ms / 1000.0) if interval_ms > 0 else (KEY_GAP_MS / 1000.0)
            gap = max(0.008, gap)
            typed = 0
            shift_down = False
            for ch in text:
                event = char_to_events(ch)
                if event is None:
                    continue
                shift, code = event
                if shift and not shift_down:
                    kbd.key_event(SHIFT, True)
                    shift_down = True
                    time.sleep(KEY_MOD_MS)
                elif not shift and shift_down:
                    kbd.key_event(SHIFT, False)
                    shift_down = False
                    time.sleep(KEY_MOD_MS)
                kbd.key_event(code, True)
                time.sleep(KEY_HOLD_MS / 1000.0)
                kbd.key_event(code, False)
                typed += 1
                time.sleep(gap)
            if shift_down:
                kbd.key_event(SHIFT, False)
                time.sleep(KEY_MOD_MS)
            return {"ok": True, "chars": typed}
        return {"ok": False, "error": "unknown input command"}

    def serve(conn):
        try:
            raw = b""
            while b"\\n" not in raw:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                raw += chunk
            if not raw.strip():
                return
            cmd = json.loads(raw.split(b"\\n", 1)[0].decode("utf-8"))
            # move 是无状态高频操作，走无锁快速路径：即便 text/keys 等慢命令正持锁
            # sleep，鼠标移动也不会被阻塞（接管卡顿的根因就在这里）。
            if cmd.get("type") in ("move", "absmove"):
                position_fast(cmd.get("x", 0), cmd.get("y", 0))
                response = {"ok": True, "cursor": list(pointer["pos"]), "mode": pointer.get("mode", "rel")}
            else:
                # 其它命令（按键序列 / 点击 / 滚动）需串行保序，持锁执行
                with exec_lock:
                    response = handle_command(cmd)
        except Exception as exc:
            response = {"ok": False, "error": str(exc)}
        try:
            conn.sendall(json.dumps(response, ensure_ascii=False).encode("utf-8"))
        except OSError:
            pass
        finally:
            conn.close()

    try:
        while True:
            conn, _ = server.accept()
            # 每条指令一个线程：accept 循环立刻回到监听，不存在队头阻塞
            threading.Thread(target=serve, args=(conn,), daemon=True).start()
    finally:
        server.close()
        for path in (INPUT_SOCK, INPUT_PID):
            try:
                path.unlink()
            except OSError:
                pass
        for name in ("abs", "mouse", "kbd"):
            device = devices.get(name)
            if device is not None:
                try:
                    device.close()
                except Exception:
                    pass


# ---- 鼠标与键盘 ---------------------------------------------------------

def _cursor_path():
    return STATE_DIR / "cursor.json"


def save_cursor(x, y):
    ensure_state_dir()
    try:
        _cursor_path().write_text(json.dumps([int(x), int(y)]), encoding="utf-8")
    except OSError:
        pass


def load_cursor():
    try:
        data = json.loads(_cursor_path().read_text(encoding="utf-8"))
        if isinstance(data, list) and len(data) == 2:
            return [int(data[0]), int(data[1])]
    except Exception:
        pass
    return None


def _clamp_top_left(dev):
    for _ in range(3):
        dev.emit(EV_REL, REL_X, -6000)
        dev.emit(EV_REL, REL_Y, -6000)
        dev.syn()
        time.sleep(0.12)
    time.sleep(0.25)


def _slow_move(dev, dx, dy):
    """小步相对移动，规避 libinput 指针加速导致的落点偏移；实测接近 1:1。"""
    remaining_x, remaining_y = int(round(dx)), int(round(dy))
    while remaining_x > 0 or remaining_y > 0:
        sx = min(2, remaining_x) if remaining_x > 0 else 0
        sy = min(2, remaining_y) if remaining_y > 0 else 0
        if sx:
            dev.emit(EV_REL, REL_X, sx)
            remaining_x -= sx
        if sy:
            dev.emit(EV_REL, REL_Y, sy)
            remaining_y -= sy
        dev.syn()
        time.sleep(0.012)
    # 负方向（一般用不到，避免目标在原点左侧）
    while remaining_x < 0 or remaining_y < 0:
        sx = max(-2, remaining_x) if remaining_x < 0 else 0
        sy = max(-2, remaining_y) if remaining_y < 0 else 0
        if sx:
            dev.emit(EV_REL, REL_X, sx)
            remaining_x -= sx
        if sy:
            dev.emit(EV_REL, REL_Y, sy)
            remaining_y -= sy
        dev.syn()
        time.sleep(0.012)


def move_absolute(dev, x, y, step_delay=0.0):
    _clamp_top_left(dev)
    _slow_move(dev, int(round(x)), int(round(y)))
    time.sleep(0.25 if step_delay <= 0 else step_delay)
    save_cursor(x, y)


def _keyboard_for_text(text):
    keys = set()
    for ch in text:
        ev = char_to_events(ch)
        if ev is None:
            return None
        shift, code = ev
        keys.add(code)
        if shift:
            keys.add(SHIFT)
    return keys


def _set_clipboard(sess, text):
    xclip = shutil.which("xclip")
    if not xclip:
        raise RuntimeError("输入非 ASCII 文本需要远端安装 xclip（apt install xclip）")
    try:
        subprocess.run(
            [xclip, "-selection", "clipboard"],
            input=text.encode("utf-8"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=sess["env"],
            timeout=5,
        )
    except Exception as exc:
        raise RuntimeError("写入剪贴板失败：%s" % exc)


def _type_text(text, interval_ms):
    if not text:
        return 0
    events = []
    need_clipboard = False
    for ch in text:
        ev = char_to_events(ch)
        if ev is None:
            need_clipboard = True
            break
        events.append(ev)
    if need_clipboard:
        raise RuntimeError("_CLIPBOARD_")
    kb = UInput("hl-computer-kbd", keys=_keyboard_for_text(text))
    try:
        gap = max(0.0, float(interval_ms or 0) / 1000.0)
        for shift, code in events:
            if shift:
                kb.key_event(SHIFT, True)
            kb.tap(code, hold=0.04, gap=max(0.03, gap))
            if shift:
                kb.key_event(SHIFT, False)
    finally:
        kb.close()
    return len(text)


def _paste_with_clipboard(sess, text, interval_ms):
    _set_clipboard(sess, text)
    time.sleep(0.18)
    kb = UInput("hl-computer-kbd", keys=[CTRL, 47, 28, SHIFT])
    try:
        kb.key_event(CTRL, True)
        kb.tap(47)
        kb.key_event(CTRL, False)
    finally:
        kb.close()
    return len(text)


FOCUS_SOCK = STATE_DIR / "focus.sock"
FOCUS_PID = STATE_DIR / "focus.pid"
FOCUS_PROTOCOL = 2
TERMINAL_APP_TOKENS = (
    "terminal", "xterm", "konsole", "alacritty", "kitty", "tilix", "terminator",
    "wezterm", "rxvt", "kgx", "guake", "tilda", "sakura", "xfce4-term",
)
TERMINAL_APPS_EXACT = ("st", "foot", "gnome-console", "org.gnome.console", "kgx")


def _focus_pid_alive():
    try:
        pid = int(FOCUS_PID.read_text(encoding="utf-8").strip())
        os.kill(pid, 0)
        return pid
    except Exception:
        return None


def _focus_daemon_main():
    """常驻前台窗口查询服务（以桌面用户身份运行）。

    粘贴文本时需要知道目标是不是终端：终端用 Ctrl+Shift+V，其它应用用 Ctrl+V。
    每次临时起 python + pyatspi 要 0.5 秒以上，所以像输入服务一样常驻，
    查询一次只做一次轻量 AT-SPI 遍历。
    """
    import pyatspi
    ensure_state_dir()
    try:
        if FOCUS_SOCK.exists():
            FOCUS_SOCK.unlink()
    except OSError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(FOCUS_SOCK))
    os.chmod(str(FOCUS_SOCK), 0o666)
    server.listen(8)
    try:
        FOCUS_PID.write_text(str(os.getpid()), encoding="utf-8")
        os.chmod(str(FOCUS_PID), 0o666)
    except OSError:
        pass

    xclip_bin = shutil.which("xclip")

    def active_app():
        try:
            desktop = pyatspi.Registry.getDesktop(0)
            count = desktop.childCount
        except Exception:
            return ""
        for i in range(count):
            try:
                app = desktop.getChildAtIndex(i)
                if app is None:
                    continue
                name = str(app.name or "")
                if name in ("gnome-shell", "gjs"):
                    continue
                for j in range(app.childCount):
                    try:
                        win = app.getChildAtIndex(j)
                        if win is None:
                            continue
                        st = win.getState()
                        if st.contains(pyatspi.STATE_ACTIVE) or st.contains(pyatspi.STATE_FOCUSED):
                            role = win.getRoleName()
                            if role in ("frame", "dialog", "alert", "window"):
                                return name
                    except Exception:
                        continue
            except Exception:
                continue
        return ""

    def clipboard_text():
        if not xclip_bin:
            return ""
        try:
            res = subprocess.run(
                [xclip_bin, "-o", "-selection", "clipboard"],
                capture_output=True, timeout=0.6,
            )
            if res.returncode != 0:
                return ""
            return res.stdout[:200000].decode("utf-8", "replace")
        except Exception:
            return ""

    while True:
        try:
            conn, _ = server.accept()
        except Exception:
            time.sleep(0.1)
            continue
        try:
            conn.settimeout(1.5)
            req = conn.recv(256).decode("utf-8", "replace").strip()
            if req == "version":
                conn.sendall(json.dumps({"ok": True, "version": FOCUS_PROTOCOL}).encode())
            elif req == "clipboard":
                conn.sendall(json.dumps({"ok": True, "text": clipboard_text()}).encode())
            elif req == "app":
                conn.sendall(json.dumps({"ok": True, "app": active_app()}).encode())
            else:
                conn.sendall(json.dumps({"ok": True, "app": active_app()}).encode())
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass


def _focus_query(action, timeout=0.8):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(FOCUS_SOCK))
        sock.sendall((action + "\\n").encode())
        chunks = []
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            chunks.append(chunk)
        return json.loads(b"".join(chunks).decode("utf-8"))
    finally:
        sock.close()


def focus_server_start():
    ensure_state_dir()
    pid = _focus_pid_alive()
    if pid and FOCUS_SOCK.exists():
        # 旧版焦点服务没有 clipboard/version 命令：不兼容时结束重建
        try:
            reply = _focus_query("version", timeout=0.5)
            if int(reply.get("version") or 0) == FOCUS_PROTOCOL:
                return pid
        except Exception:
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        deadline = time.time() + 1.0
        while time.time() < deadline and _focus_pid_alive():
            time.sleep(0.05)
    for stale in (FOCUS_SOCK, FOCUS_PID):
        try:
            if stale.exists():
                stale.unlink()
        except OSError:
            pass
    sess = require_session()
    env = dict(sess["env"])
    cmd = ["python3", HELPER_PATH, "_focus"]
    if os.geteuid() != sess["uid"]:
        runuser = shutil.which("runuser") or "/usr/sbin/runuser"
        full = [runuser, "-u", sess["user"], "--", "env"]
        full += ["%s=%s" % (k, v) for k, v in env.items()]
        full += cmd
    else:
        full = cmd
    subprocess.Popen(
        full,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
        env=env,
        cwd=sess["home"],
    )
    deadline = time.time() + 4.0
    while time.time() < deadline:
        if FOCUS_SOCK.exists() and _focus_pid_alive():
            return _focus_pid_alive()
        time.sleep(0.05)
    return None


def _foreground_is_terminal(timeout=0.8):
    try:
        app = str(_focus_query("app", timeout=timeout).get("app") or "").lower()
        if not app:
            return False
        if app in TERMINAL_APPS_EXACT:
            return True
        return any(token in app for token in TERMINAL_APP_TOKENS)
    except Exception:
        return False


def _remote_clipboard_get(timeout=0.8):
    """读取远端桌面剪贴板文本；焦点服务不可用/为空时返回 None 或空串。"""
    try:
        reply = _focus_query("clipboard", timeout=timeout)
        text = reply.get("text")
        return text if isinstance(text, str) else None
    except Exception:
        return None


def _paste_text(sess, text, wait=0.12):
    """把整段文本放到远端剪切板再粘贴到前台应用（比逐键输入快且不丢修饰键）。

    终端（VTE 等）粘贴是 Ctrl+Shift+V，普通应用是 Ctrl+V；通过常驻焦点查询判断。
    """
    _set_clipboard(sess, text)
    time.sleep(wait)
    codes = [CTRL, SHIFT, 47] if _foreground_is_terminal() else [CTRL, 47]
    _input_send({"type": "keys", "codes": codes})
    return len(text)


def input_action(payload, sess):
    action = payload.get("action")
    refresh_locked(sess)
    if action != "getpos" and sess["locked"]:
        raise RuntimeError("远端桌面处于锁屏状态，无法操作：请先在远端解锁屏幕")
    if action == "getpos":
        cur = load_cursor()
        return {"ok": True, "cursor": cur or [0, 0], "known": cur is not None}

    # 鼠标按键与修饰键必须跨 helper 进程保持状态，统一走常驻输入服务。
    if action in ("move", "mousedown", "mouseup", "click", "scroll", "drag", "keydown", "keyup", "keypress"):
        def point(value, label):
            if not isinstance(value, (list, tuple)) or len(value) < 2:
                raise RuntimeError(label + " 需要 [x,y]")
            return int(value[0]), int(value[1])

        if action == "move":
            x, y = point(payload.get("coordinate"), "coordinate")
            _input_send({"type": "move", "x": x, "y": y})
            return {"ok": True, "cursor": [x, y]}
        if action in ("mousedown", "mouseup"):
            button = str(payload.get("button") or "left")
            x, y = point(payload.get("coordinate") or [0, 0], "coordinate")
            # 定位 + 按键一次往返完成
            _input_send({
                "type": "button",
                "action": "down" if action == "mousedown" else "up",
                "button": button,
                "x": x,
                "y": y,
            })
            return {"ok": True, "cursor": [x, y], "button": button}
        if action == "click":
            x, y = point(payload.get("coordinate"), "coordinate")
            kind = payload.get("action2") or "click"
            button = "right" if kind == "right_click" else "left"
            for _ in range(2 if kind == "double_click" else 1):
                # 定位 + 按键 + 抬起一次往返完成
                _input_send({"type": "click", "button": button, "x": x, "y": y})
                if kind == "double_click":
                    time.sleep(0.08)
            return {"ok": True, "cursor": [x, y]}
        if action == "scroll":
            x, y = point(payload.get("coordinate"), "coordinate")
            # 定位 + 滚动一次往返完成
            _input_send({
                "type": "scroll",
                "direction": payload.get("direction") or "down",
                "clicks": int(payload.get("clicks") or 1),
                "x": x,
                "y": y,
            })
            return {"ok": True, "cursor": [x, y]}
        if action == "drag":
            start = point(payload.get("from"), "from")
            end = point(payload.get("to"), "to")
            hold_codes = [resolve_key(k) for k in (payload.get("holdKeys") or [])]
            _input_send({"type": "move", "x": start[0], "y": start[1]})
            if hold_codes:
                _input_send({"type": "keydown", "codes": hold_codes})
            _input_send({"type": "down", "button": "left"})
            steps = max(2, min(16, int((abs(end[0] - start[0]) + abs(end[1] - start[1])) / 80) or 2))
            for idx in range(1, steps + 1):
                px = int(start[0] + (end[0] - start[0]) * idx / steps)
                py = int(start[1] + (end[1] - start[1]) * idx / steps)
                _input_send({"type": "move", "x": px, "y": py})
            _input_send({"type": "up", "button": "left"})
            if hold_codes:
                _input_send({"type": "keyup", "codes": hold_codes})
            return {"ok": True, "from": start, "to": end, "cursor": list(end)}
        codes = [resolve_key(k) for k in (payload.get("keys") or [])]
        if not codes:
            raise RuntimeError("keys 不能为空")
        if action == "keydown":
            _input_send({"type": "keydown", "codes": codes})
        elif action == "keyup":
            _input_send({"type": "keyup", "codes": codes})
        else:
            # 组合键一次往返完成（按下全部 → 保持 → 逆序松开）
            _input_send({"type": "keys", "codes": codes})
        return {"ok": True, "keys": "+".join(str(k) for k in (payload.get("keys") or []))}
    if action == "move":
        x, y = payload.get("coordinate") or [0, 0]
        dev = UInput("hl-computer-mouse", keys=[], rels=[REL_X, REL_Y])
        try:
            move_absolute(dev, x, y)
        finally:
            dev.close()
        return {"ok": True, "cursor": [int(x), int(y)]}
    if action == "click":
        x, y = payload.get("coordinate") or [0, 0]
        kind = payload.get("action2") or "click"
        button = BTN_RIGHT if kind == "right_click" else BTN_LEFT
        dev = UInput("hl-computer-mouse", keys=[BTN_LEFT, BTN_RIGHT, BTN_MIDDLE], rels=[REL_X, REL_Y])
        try:
            move_absolute(dev, x, y)
            repeats = 2 if kind == "double_click" else 1
            for idx in range(repeats):
                dev.key_event(button, True)
                time.sleep(0.06)
                dev.key_event(button, False)
                if idx + 1 < repeats:
                    time.sleep(0.08)
            time.sleep(0.2)
        finally:
            dev.close()
        return {"ok": True, "cursor": [int(x), int(y)]}
    if action == "scroll":
        x, y = payload.get("coordinate") or [0, 0]
        direction = payload.get("direction") or "down"
        clicks = int(payload.get("clicks") or 1)
        axis = REL_HWHEEL if direction in ("left", "right") else REL_WHEEL
        sign = 1 if direction in ("up", "right") else -1
        dev = UInput("hl-computer-mouse", keys=[], rels=[REL_X, REL_Y, REL_WHEEL, REL_HWHEEL])
        try:
            move_absolute(dev, x, y)
            for _ in range(max(1, clicks)):
                dev.emit(EV_REL, axis, sign)
                dev.syn()
                time.sleep(0.05)
        finally:
            dev.close()
        return {"ok": True, "cursor": [int(x), int(y)]}
    if action == "drag":
        start = payload.get("from") or [0, 0]
        end = payload.get("to") or [0, 0]
        hold_keys = payload.get("holdKeys") or []
        hold_codes = [resolve_key(k) for k in hold_keys]
        mouse = UInput(
            "hl-computer-mouse",
            keys=[BTN_LEFT, BTN_RIGHT, BTN_MIDDLE],
            rels=[REL_X, REL_Y],
        )
        kbd = None
        try:
            if hold_codes:
                kbd = UInput("hl-computer-kbd", keys=hold_codes + [1])
                for code in hold_codes:
                    kbd.key_event(code, True)
                    time.sleep(0.03)
            move_absolute(mouse, start[0], start[1])
            mouse.key_event(BTN_LEFT, True)
            time.sleep(0.1)
            _slow_move(mouse, int(round(float(end[0]) - float(start[0]))), int(round(float(end[1]) - float(start[1]))))
            time.sleep(0.25)
            mouse.key_event(BTN_LEFT, False)
            time.sleep(0.15)
            if kbd:
                for code in reversed(hold_codes):
                    kbd.key_event(code, False)
                    time.sleep(0.03)
        finally:
            if kbd:
                kbd.close()
            mouse.close()
        save_cursor(end[0], end[1])
        return {"ok": True, "from": start, "to": end, "cursor": [int(end[0]), int(end[1])]}
    if action == "type":
        text = str(payload.get("text") or "")
        send_enter = bool(payload.get("sendEnter"))
        ascii_only = all(char_to_events(ch) is not None for ch in text) if text else True
        typing_interval = int(payload.get("typingIntervalMs") or 0)
        if text and (not ascii_only or (len(text) > 1 and typing_interval <= 0)):
            # 多字符或非 ASCII：整段剪贴板粘贴（终端自动用 Ctrl+Shift+V）
            try:
                _paste_text(sess, text)
                if send_enter:
                    time.sleep(0.08)
                    _input_send({"type": "keys", "codes": [28]})
                return {"ok": True, "chars": len(text), "sendEnter": send_enter, "via": "clipboard"}
            except Exception as exc:
                if not ascii_only:
                    raise
                _append_log(LIVE_LOG, "paste fallback to typing: %s" % exc)
        # ASCII 交给常驻输入服务：不再每次新建 uinput 设备（那会多等 1.8 秒 settle）
        if text:
            _input_send({
                "type": "text",
                "text": text,
                "interval": typing_interval,
            })
        if send_enter:
            _input_send({"type": "keys", "codes": [28]})
        return {"ok": True, "chars": len(text), "sendEnter": send_enter}
    if action == "keypress":
        keys = payload.get("keys") or []
        if not keys:
            raise RuntimeError("keys 不能为空")
        codes = [resolve_key(k) for k in keys]
        modifiers = [c for c in codes if c in (CTRL, SHIFT, ALT, SUPER, 100)]
        normal = [c for c in codes if c not in (CTRL, SHIFT, ALT, SUPER, 100)]
        target = normal or modifiers
        kb = UInput("hl-computer-kbd", keys=codes)
        try:
            for code in modifiers:
                kb.key_event(code, True)
                time.sleep(0.03)
            for code in target:
                kb.tap(code, hold=0.05, gap=0.05)
            for code in reversed(modifiers):
                kb.key_event(code, False)
                time.sleep(0.03)
        finally:
            kb.close()
        return {"ok": True, "keys": "+".join(str(k) for k in keys)}
    raise RuntimeError("未知的 input 动作：%s" % action)


# ---- 实时画面流（右侧远程桌面） -----------------------------------------

def _live_main(config):
    # 常驻实时流：stdin 行协议接收输入，stdout 二进制帧输出 JPEG 画面。
    import io
    from datetime import datetime, timezone

    def now_iso():
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + ".%03dZ" % (int(time.time() * 1000) % 1000)

    cfg_lock = threading.Lock()
    state = {
        "scale": 1.0,
        "fps": 15.0,
        "quality": 80,
        "codec": "jpeg",
        "running": True,
        "last_input": 0.0,
        "cursor": [0, 0],
        "screen": None,
        "frame": None,
        "locked": False,
        "screen_sent": False,
        "input_ms": 0.0,
        "input_events": 0,
    }
    clip_state = {"last": None, "suppress_until": 0.0}
    try:
        if isinstance(config, dict):
            if config.get("scale") is not None:
                state["scale"] = max(0.1, min(1.0, float(config.get("scale"))))
            if config.get("fps") is not None:
                state["fps"] = max(1.0, min(60.0, float(config.get("fps"))))
            if config.get("quality") is not None:
                state["quality"] = max(30, min(95, int(config.get("quality"))))
            raw_codec = str(config.get("codec") or "").strip().lower()
            if raw_codec in ("jpeg", "h264", "vp8"):
                state["codec"] = raw_codec
    except Exception:
        pass
    sess = require_session()
    initial_cursor = load_cursor()
    if initial_cursor is not None:
        state["cursor"] = initial_cursor
    out_stream = sys.stdout.buffer
    out_lock = threading.Lock()
    seq_box = [0]

    def emit(width, height, scale, cursor, data, captured_at, extra=None):
        payload = {
            "seq": 0,
            "width": width,
            "height": height,
            "virtualOffset": [0, 0],
            "scale": scale,
            "capturedAt": captured_at,
        }
        if cursor is not None:
            payload["cursor"] = [int(cursor[0]), int(cursor[1])]
        if extra:
            payload.update(extra)
        with out_lock:
            seq_box[0] += 1
            payload["seq"] = seq_box[0]
            header = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            out_stream.write(b"HLFR")
            out_stream.write(struct.pack("<I", len(header)))
            out_stream.write(header)
            out_stream.write(struct.pack("<I", len(data)))
            if data:
                out_stream.write(data)
            out_stream.flush()

    last_cursor_sent = [None]

    def emit_cursor_now(pos):
        frame = state.get("frame")
        if not frame:
            return
        try:
            key = (int(pos[0]), int(pos[1]))
        except Exception:
            return
        if last_cursor_sent[0] == key:
            return
        last_cursor_sent[0] = key
        state["cursor"] = [key[0], key[1]]
        try:
            emit(frame[0], frame[1], frame[2], key, b"", now_iso())
        except Exception:
            pass

    def cursor_loop():
        # 光标独立于画面刷新：即使画面静止，观察方也能看到指针移动
        while state["running"]:
            time.sleep(0.033)
            try:
                known = load_cursor()
                if known is None:
                    continue
                emit_cursor_now(known)
            except Exception:
                pass

    def push_screen_geometry(full_w, full_h):
        # 异步下发屏幕几何：首次连接可能正在重建输入服务（uinput 初始化 ~2s），
        # 不能阻塞采集线程把首帧发给浏览器。
        geo = [int(full_w), int(full_h)]
        if state.get("screen") == geo:
            return
        state["screen"] = geo

        def work():
            try:
                _input_send({"type": "screen", "w": geo[0], "h": geo[1]})
            except Exception as exc:
                _append_log(LIVE_LOG, "push screen geometry failed: %s" % exc)

        threading.Thread(target=work, daemon=True).start()

    def emit_clipboard(text):
        frame = state.get("frame")
        if not frame:
            return
        try:
            emit(frame[0], frame[1], frame[2], state.get("cursor"), b"", now_iso(),
                 {"clipboard": text})
        except Exception:
            pass

    def clipboard_watch():
        # 远端剪贴板变化自动同步到本机（仅接管期间由客户端采纳）
        if not shutil.which("xclip"):
            return
        while state["running"]:
            time.sleep(0.45)
            try:
                now = time.time()
                if now < clip_state["suppress_until"]:
                    # 本机→远端写入或粘贴期间不读，等 xclip 落定后重新建立基线
                    clip_state["last"] = None
                    continue
                text = _remote_clipboard_get()
                if text is None:
                    continue
                if clip_state["last"] is None:
                    clip_state["last"] = text
                    continue
                if text == clip_state["last"]:
                    continue
                clip_state["last"] = text
                if text and len(text) <= 65536:
                    emit_clipboard(text)
            except Exception:
                pass

    def video_bitrate_kbps(scale, quality):
        pixels = max(0.05, float(scale) * float(scale))
        qf = max(0.5, min(2.0, (float(quality) / 72.0) ** 1.5))
        return int(max(250, min(12000, (1500.0 / 0.5625) * pixels * qf)))

    def capture_loop():
        """采集主循环：优先常驻 screencast（GStreamer 内缩放+JPEG 编码，直接转发），
        不可用时回退到逐帧 gnome-screenshot + Pillow。"""
        from PIL import Image

        def now_ts():
            return time.time()

        tool = shutil.which("gnome-screenshot")
        nice = shutil.which("nice")
        tmp = str(SHOTS_DIR / ("live-%d.png" % os.getpid()))
        prev = None
        last_capture = 0.0
        bucket_tokens = 2.0
        bucket_at = 0.0
        errors = 0
        cost = 0.0
        screencast = None
        screencast_sig = None
        screencast_disabled = os.environ.get("HL_CAPTURE_BACKEND", "") == "gnome-screenshot"
        screencast_failed_at = 0.0

        _kill_stale_screencast_workers()

        def close_screencast(reason):
            nonlocal screencast, screencast_sig
            if screencast is not None:
                try:
                    detail = screencast.error_text(wait=0.15) if not screencast.alive() else ""
                except Exception:
                    detail = ""
                if reason:
                    _append_log(LIVE_LOG, "screencast stop: %s%s" % (
                        reason, (" (" + detail + ")") if detail else ""))
                try:
                    screencast.close()
                except Exception:
                    pass
            screencast = None
            screencast_sig = None
            state["screencast_proc"] = None

        def start_screencast(scale, quality, fps, codec):
            """启动 screencast worker 并等首帧；失败返回 (None, 原因)。"""
            started = now_ts()
            candidate = None
            bitrate = video_bitrate_kbps(scale, quality) if codec in ("h264", "vp8") else 1500
            try:
                if not ScreencastCapture.available(sess):
                    return None, "gst plugins unavailable"
                candidate = ScreencastCapture(
                    sess, quality=quality, scale=scale, codec=codec, fps=fps, bitrate=bitrate,
                )
                candidate.start()
                first = candidate.next_frame(timeout=2.5)
                if first is not None:
                    candidate.unread(first)
                    _append_log(LIVE_LOG, "capture backend=mutter-screencast (pipewire, %.0fms startup, %dx%d@%.2f codec=%s q%d bitrate=%dk)" % (
                        (now_ts() - started) * 1000.0, first[0], first[1], scale, codec, quality, bitrate))
                    return candidate, ""
                detail = candidate.error_text()
                candidate.close()
                return None, detail or "no first frame"
            except Exception as exc:
                try:
                    if candidate is not None:
                        candidate.close()
                except Exception:
                    pass
                return None, str(exc)

        while state["running"]:
            with cfg_lock:
                scale = state["scale"]
                fps = state["fps"]
                quality = int(state["quality"])
                codec = state.get("codec") or "jpeg"
            if codec not in ("jpeg", "h264", "vp8"):
                codec = "jpeg"

            # ---- 常驻 screencast 优先：缩放/编码都在 GStreamer 里完成，直接转发 ----
            if not screencast_disabled:
                sig = (round(scale, 3), quality, int(round(fps)), codec)
                if screencast is not None and not screencast.alive():
                    close_screencast("worker died; fallback to gnome-screenshot")
                    screencast_disabled = True
                    state["captureBackend"] = "gnome-screenshot"
                elif screencast is not None and screencast_sig != sig:
                    close_screencast("config changed -> restart")
                if screencast is None and not screencast_disabled and (now_ts() - screencast_failed_at) > 1.0:
                    candidate, detail = start_screencast(scale, quality, fps, codec)
                    actual_codec = codec
                    if candidate is None and codec != "jpeg":
                        _append_log(LIVE_LOG, "video codec %s unavailable (%s); fallback to JPEG" % (
                            codec, detail))
                        candidate, detail = start_screencast(scale, quality, fps, "jpeg")
                        actual_codec = "jpeg"
                    if candidate is not None:
                        screencast = candidate
                        screencast_sig = sig
                        state["captureBackend"] = candidate.name
                        state["captureCodec"] = actual_codec
                        state["screencast_proc"] = candidate
                        prev = None
                    else:
                        screencast_failed_at = now_ts()
                        screencast_disabled = True
                        state["captureBackend"] = "gnome-screenshot"
                        _append_log(LIVE_LOG, "screencast unavailable: %s; fallback to gnome-screenshot" % detail)
                        if not tool:
                            _append_log(LIVE_LOG, "no gnome-screenshot backend available")
                            state["running"] = False
                            break

            if screencast is not None:
                try:
                    frame = screencast.next_frame(timeout=0.05)
                except Exception as exc:
                    _append_log(LIVE_LOG, "screencast read error: %s" % exc)
                    close_screencast("read error; fallback to gnome-screenshot")
                    screencast_disabled = True
                    state["captureBackend"] = "gnome-screenshot"
                    continue
                if frame is None:
                    continue
                video_meta = None
                if len(frame) == 4:
                    w, h, payload, video_meta = frame
                else:
                    w, h, payload = frame
                if not screencast.alive():
                    close_screencast("worker died; fallback to gnome-screenshot")
                    screencast_disabled = True
                    state["captureBackend"] = "gnome-screenshot"
                    if not tool:
                        state["running"] = False
                        break
                    continue
                full_w = int(round(w / max(0.01, scale)))
                full_h = int(round(h / max(0.01, scale)))
                push_screen_geometry(full_w, full_h)
                state["frame"] = (w, h, scale)
                cur = state.get("cursor")
                cur_key = (int(cur[0]), int(cur[1])) if cur else None
                if video_meta is not None:
                    # 视频编码帧：worker 内 videorate 已按目标帧率降载，直接转发
                    last_cursor_sent[0] = cur_key
                    vcodec = video_meta.get("codec") or "h264"
                    extra = {
                        "mime": "video/h264" if vcodec == "h264" else "video/vp8",
                        "codec": vcodec,
                        "keyframe": bool(video_meta.get("keyframe")),
                    }
                    if video_meta.get("description"):
                        extra["description"] = video_meta["description"]
                    emit(w, h, scale, cur_key, payload, now_iso(), extra)
                    errors = 0
                    continue
                now = now_ts()
                if bucket_at <= 0:
                    bucket_at = now
                # 令牌桶限速：源帧率略高于目标时平滑丢帧（硬阈值会让 36fps 源
                # 掉成 18fps），长时间空闲后最多突发 2 帧，不额外增加延迟。
                bucket_tokens = min(2.0, bucket_tokens + (now - bucket_at) * max(1.0, fps))
                bucket_at = now
                if bucket_tokens < 1.0:
                    continue
                bucket_tokens -= 1.0
                last_capture = now
                if payload != prev:
                    last_cursor_sent[0] = cur_key
                    emit(w, h, scale, cur_key, payload, now_iso())
                    prev = payload
                errors = 0
                continue

            # ---- gnome-screenshot 兜底：逐帧截图 + Pillow 缩放/编码，带占空比钳制 ----
            active = (now_ts() - state["last_input"]) < 1.5
            interval = (1.0 / max(1.0, fps)) if active else 0.25
            if cost > 0:
                interval = max(interval, cost / CAPTURE_DUTY)
            now = now_ts()
            if now - last_capture < interval:
                time.sleep(0.02)
                continue
            last_capture = now
            try:
                if not tool:
                    raise RuntimeError("远端缺少 gnome-screenshot，无法采集画面")
                prefix = [nice, "-n", "10"] if nice else []
                try:
                    res = _capture_file(
                        sess, tool, tmp, timeout=15, prefix=prefix, lock_timeout=0.15
                    )
                except RuntimeError as exc:
                    if "截图通道忙" in str(exc):
                        continue
                    raise
                if res.returncode != 0 or not os.path.exists(tmp):
                    raise RuntimeError((res.stderr or res.stdout or "gnome-screenshot 失败").strip()[:200])
                started = now_ts()
                im = Image.open(tmp)
                im.load()
                cost = max(0.0, now_ts() - started)
                full_w, full_h = im.size
                push_screen_geometry(full_w, full_h)
                w = max(2, int(round(full_w * scale)))
                h = max(2, int(round(full_h * scale)))
                if (w, h) != im.size:
                    im = im.resize((w, h), Image.BILINEAR)
                if im.mode != "RGB":
                    im = im.convert("RGB")
                state["frame"] = (w, h, scale)
                buf = io.BytesIO()
                im.save(buf, format="JPEG", quality=quality)
                jpeg = buf.getvalue()
                cur = load_cursor()
                if cur is not None:
                    state["cursor"] = cur
                    cur = [int(cur[0]), int(cur[1])]
                if prev is None or jpeg != prev:
                    last_cursor_sent[0] = (cur[0], cur[1]) if cur else None
                    emit(w, h, scale, cur, jpeg, now_iso())
                    prev = jpeg
                errors = 0
            except Exception as exc:
                errors += 1
                _append_log(LIVE_LOG, "capture error (%s): %s" % (
                    state.get("captureBackend"), exc))
                if errors >= 8:
                    state["running"] = False
                    break
                time.sleep(0.25)
        close_screencast("")
        state["screencast_proc"] = None
        try:
            os.unlink(tmp)
        except OSError:
            pass

    def reset_input_server():
        try:
            pid = _input_pid_alive()
            if pid:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
                deadline = time.time() + 1.5
                while time.time() < deadline and _input_pid_alive():
                    time.sleep(0.05)
        except Exception:
            pass
        for path in (INPUT_SOCK, INPUT_PID):
            try:
                if path.exists():
                    path.unlink()
            except OSError:
                pass

    def prewarm():
        try:
            # 输入服务带协议版本 ping：版本一致直接复用，旧版本/卡死时自动重建
            if not refresh_locked(sess):
                input_server_start()
        except Exception:
            pass
        try:
            focus_server_start()
        except Exception:
            pass
        _append_log(LIVE_LOG, "live stream started pid=%s" % os.getpid())

    def lock_watch():
        # 锁屏状态放到后台刷新：此前每 1.5 秒在输入线程里同步跑一次 loginctl，
        # 子进程一卡，整条接管通道就跟着停住。
        while state["running"]:
            try:
                state["locked"] = bool(refresh_locked(sess))
            except Exception:
                pass
            time.sleep(1.0)

    threading.Thread(target=prewarm, daemon=True).start()
    threading.Thread(target=lock_watch, daemon=True).start()
    threading.Thread(target=cursor_loop, daemon=True).start()
    threading.Thread(target=clipboard_watch, daemon=True).start()
    threading.Thread(target=capture_loop, daemon=True).start()

    def send_move(x, y):
        # 定位方式交给输入服务决定（绝对定位设备优先，否则相对小步突发）：
        # 这里不再依赖截图是否成功，也不再自己换算坐标。
        _input_send({"type": "move", "x": int(x), "y": int(y)})
        state["cursor"] = [int(x), int(y)]

    def handle_line(line):
        parts = line.strip().split()
        if not parts:
            return
        cmd = parts[0]
        if cmd == "config" and len(parts) >= 4:
            with cfg_lock:
                try:
                    state["scale"] = max(0.1, min(1.0, float(parts[1])))
                    state["fps"] = max(1.0, min(60.0, float(parts[2])))
                    state["quality"] = max(30, min(95, int(parts[3])))
                    if len(parts) >= 5 and parts[4].lower() in ("jpeg", "h264", "vp8"):
                        state["codec"] = parts[4].lower()
                except Exception:
                    pass
            return
        if cmd == "stop":
            state["running"] = False
            return
        if cmd == "clipboard" and len(parts) >= 2:
            try:
                text = base64.b64decode(parts[1]).decode("utf-8")
                if len(text) > 65536:
                    return
                clip_state["suppress_until"] = time.time() + 0.8
                clip_state["last"] = None
                _set_clipboard(sess, text)
            except Exception as exc:
                _append_log(LIVE_LOG, "set clipboard failed: %s" % exc)
            return
        state["last_input"] = time.time()
        if state.get("locked"):
            return
        if read_stop()[0]:
            return
        try:
            if cmd == "move" and len(parts) >= 3:
                send_move(int(float(parts[1])), int(float(parts[2])))
                emit_cursor_now((int(float(parts[1])), int(float(parts[2]))))
            elif cmd in ("down", "up") and len(parts) >= 4:
                x, y = int(float(parts[2])), int(float(parts[3]))
                # 定位与按键合并为一次往返：点击不再等指针先爬过去
                _input_send({
                    "type": "button",
                    "action": cmd,
                    "button": parts[1],
                    "x": x,
                    "y": y,
                })
                state["cursor"] = [x, y]
                emit_cursor_now((x, y))
            elif cmd == "wheel" and len(parts) >= 5:
                x, y = int(float(parts[1])), int(float(parts[2]))
                dx, dy = int(parts[3]), int(parts[4])
                scrolls = []
                if dy > 0:
                    scrolls.append(("down", min(abs(dy), 12)))
                elif dy < 0:
                    scrolls.append(("up", min(abs(dy), 12)))
                if dx > 0:
                    scrolls.append(("right", min(abs(dx), 12)))
                elif dx < 0:
                    scrolls.append(("left", min(abs(dx), 12)))
                # 定位与滚动合并为一次往返
                for direction, clicks in scrolls:
                    _input_send({
                        "type": "scroll",
                        "direction": direction,
                        "clicks": clicks,
                        "x": x,
                        "y": y,
                    })
                state["cursor"] = [x, y]
                emit_cursor_now((x, y))
            elif cmd in ("keydown", "keyup") and len(parts) >= 2:
                code = resolve_key(parts[1])
                _input_send({"type": cmd, "codes": [code]})
            elif cmd == "text" and len(parts) >= 2:
                text = base64.b64decode(parts[1]).decode("utf-8")
                if not text:
                    return
                ascii_ok = all(char_to_events(ch) is not None for ch in text)
                if len(text) == 1 and ascii_ok:
                    _input_send({"type": "text", "text": text})
                else:
                    # 粘贴/输入法组合/长文本：走剪贴板，终端用 Ctrl+Shift+V，其它用 Ctrl+V
                    clip_state["suppress_until"] = time.time() + 1.0
                    clip_state["last"] = None
                    try:
                        _paste_text(sess, text)
                    except Exception as exc:
                        _append_log(LIVE_LOG, "live paste failed (%s); typing instead" % exc)
                        if ascii_ok:
                            _input_send({"type": "text", "text": text})
        except Exception as exc:
            _append_log(LIVE_LOG, "input failed: %s" % exc)

    try:
        for raw in iter(sys.stdin.readline, ""):
            line = raw.strip()
            if not line:
                continue
            started = time.time()
            try:
                handle_line(line)
            except Exception as exc:
                _append_log(LIVE_LOG, "input failed: %s" % exc)
            # 输入延迟记账：处理耗时 + 一次往返等待，落到日志便于核对
            elapsed = (time.time() - started) * 1000.0
            state["input_ms"] = elapsed
            state["input_events"] += 1
            if state["input_events"] % 50 == 0:
                _append_log(LIVE_LOG, "input latency %.1f ms (last of %d)" % (
                    elapsed, state["input_events"]))
            if not state["running"]:
                break
    finally:
        state["running"] = False
        proc = state.get("screencast_proc")
        if proc is not None:
            try:
                proc.close()
            except Exception:
                pass
            state["screencast_proc"] = None
    return 0


# ---- 持续采集后端：Mutter ScreenCast + PipeWire + GStreamer -------------
#
# 为什么需要它：gnome-screenshot 41 每次截图都要起进程 / 唤醒常驻 GApplication
# 实例，实测只有 1–3fps，且卡死时会拖垮整条接管通道。GNOME 自带的录屏接口
# org.gnome.Mutter.ScreenCast 由合成器直接推帧（无授权弹窗、能抓 Wayland 原生
# 窗口），经 PipeWire + GStreamer 持续编码 JPEG，可达 20–60fps。
#
# 该后端以「桌面用户」身份运行（父 helper 是 root，需 runuser 降权并注入会话
# 环境变量），常驻子进程把每帧以 [uint32 长度][JPEG] 写到 stdout；_live 进程
# 从管道读帧后走原有 resize / 去重 / emit 流程。任何环节失败都会回退到旧的
# gnome-screenshot 逐帧截图，保证功能不退化。

def _pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        # 进程存在但属于其它用户（worker 降权为桌面用户，_live 仍是 root）
        return True
    except Exception:
        return False


def _kill_stale_screencast_workers():
    """清理父进程已退出的孤儿 _screencast-worker（上次实时流异常断开会遗留）。"""
    me = os.getpid()
    killed = 0
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            if pid == me:
                continue
            try:
                raw = open("/proc/%s/cmdline" % entry, "rb").read()
            except OSError:
                continue
            args = [a.decode("utf-8", "replace") for a in raw.split(b"\\0") if a]
            if "_screencast-worker" not in args:
                continue
            ppid = None
            try:
                stat = open("/proc/%s/stat" % entry, "r").read()
                ppid = int(stat.rsplit(")", 1)[1].split()[1])
            except Exception:
                pass
            if ppid and ppid > 1 and _pid_alive(ppid):
                continue
            try:
                os.kill(pid, signal.SIGTERM)
                killed += 1
            except OSError:
                pass
    except Exception:
        pass
    return killed


def _screencast_worker(sess):
    """以桌面用户身份常驻运行：建立 Mutter ScreenCast 流，持续输出 JPEG 帧。

    stdout 帧格式：[uint32 w][uint32 h][uint32 len][JPEG]（小端）。stderr 仅写诊断。
    分辨率缩放与 JPEG 编码都在 GStreamer 内一次完成，_live 直接转发帧字节，
    不再每帧用 Pillow 解码再重编码（CPU 与编码延迟都明显下降）。
    """
    import gi
    gi.require_version("Gio", "2.0")
    gi.require_version("Gst", "1.0")
    from gi.repository import Gio, GLib, Gst

    scale = 1.0
    quality = 70
    try:
        scale = max(0.1, min(1.0, float(os.environ.get("HL_SCREENCAST_SCALE", "1"))))
    except Exception:
        scale = 1.0
    try:
        quality = max(30, min(95, int(os.environ.get("HL_SCREENCAST_QUALITY", "70"))))
    except Exception:
        quality = 70
    live_pid = 0
    try:
        live_pid = int(os.environ.get("HL_LIVE_PID", "0") or 0)
    except Exception:
        live_pid = 0
    mode = (os.environ.get("HL_SCREENCAST_MODE") or "jpeg").strip().lower()
    if mode not in ("jpeg", "video"):
        mode = "jpeg"
    codec = (os.environ.get("HL_SCREENCAST_CODEC") or "h264").strip().lower()
    if codec not in ("h264", "vp8"):
        codec = "h264"
    fps_target = 30
    try:
        fps_target = max(1, min(60, int(float(os.environ.get("HL_SCREENCAST_FPS", "30")))))
    except Exception:
        fps_target = 30
    bitrate = 1500
    try:
        bitrate = max(200, min(20000, int(float(os.environ.get("HL_SCREENCAST_BITRATE", "1500")))))
    except Exception:
        bitrate = 1500

    # 通过 XWayland 的 xrandr 取物理像素分辨率（毫秒级），用于算缩放后的目标尺寸
    screen_w = screen_h = None
    try:
        xr = subprocess.run(["xrandr", "--current"], capture_output=True, text=True, timeout=3)
        text = xr.stdout or ""
        # 优先取 connected 输出的当前分辨率：多显示器时 RecordMonitor 只录主屏，
        # 若用整块虚拟屏尺寸（xrandr current）缩放会把画面压扁。
        pm = re.search(r"^\\S+\\s+connected(?:\\s+primary)?\\s+(\\d+)x(\\d+)\\+", text, re.M)
        if pm:
            screen_w, screen_h = int(pm.group(1)), int(pm.group(2))
        else:
            m = re.search(r"current\\s+(\\d+)\\s*x\\s*(\\d+)", text)
            if m:
                screen_w, screen_h = int(m.group(1)), int(m.group(2))
    except Exception:
        pass
    if scale < 0.999 and (not screen_w or not screen_h):
        sys.stderr.write("screencast: cannot determine screen size (xrandr) for scaling\\n")
        sys.stderr.flush()
        return 2
    target_w = max(2, int(round(screen_w * scale))) if screen_w and screen_h else None
    target_h = max(2, int(round(screen_h * scale))) if screen_w and screen_h else None

    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    dest = "org.gnome.Mutter.ScreenCast"
    iface = "org.gnome.Mutter.ScreenCast"

    def call(path, iface_name, method, params):
        return bus.call_sync(
            dest, path, iface_name, method, params, None,
            Gio.DBusCallFlags.NONE, 15000, None,
        )

    # 找主显示器 connector：GetCurrentState 的 monitors 每项是
    # (connector, vendor, product, serial) 结构，connector 是字符串（如 "Virtual-1"）。
    connector = None
    monitor_count = 0
    state = call(
        "/org/gnome/Mutter/DisplayConfig",
        "org.gnome.Mutter.DisplayConfig", "GetCurrentState", GLib.Variant("()", ()),
    )
    try:
        monitors = state[1]
        monitor_count = len(monitors or [])
        for monitor in monitors or []:
            name = monitor[0] if isinstance(monitor, (tuple, list)) and monitor else monitor
            if isinstance(name, (tuple, list)) and name:
                name = name[0]
            if isinstance(name, str) and name:
                connector = name
                break
    except Exception:
        connector = None

    session = call("/org/gnome/Mutter/ScreenCast", iface, "CreateSession",
                   GLib.Variant("(a{sv})", ({},)))[0]

    # PipeWire node id 通过 Stream 的 PipeWireStreamAdded 信号给出
    node_box = {"id": None}

    def on_stream_added(conn, sender, path, iface_name, signal, params):
        try:
            for value in params:
                v = value.unpack() if isinstance(value, GLib.Variant) else value
                if isinstance(v, int) and v > 0:
                    node_box["id"] = v
                    break
        except Exception:
            pass

    stream = None
    try:
        # cursor-mode=0(hidden)：光标不烧进画面，由 _live 的 cursor 元信息 + 前端叠加
        # 绘制，指针移动不依赖画面帧，也不会出现双光标。
        prop = {"cursor-mode": GLib.Variant("u", 0)}
        # GNOME 42: RecordMonitor(sa{sv}) 需要 connector 名；
        # GNOME 43+: RecordMonitor(ia{sv}) 改用 monitor 索引。按顺序尝试。
        candidates = []
        if connector:
            candidates.append(("s", connector))
        candidates.append(("i", 0))
        last_error = None
        for kind, value in candidates:
            try:
                if kind == "s":
                    stream = call(session, iface + ".Session", "RecordMonitor",
                                  GLib.Variant("(sa{sv})", (value, prop)))[0]
                else:
                    stream = call(session, iface + ".Session", "RecordMonitor",
                                  GLib.Variant("(ia{sv})", (value, prop)))[0]
                break
            except Exception as exc:
                last_error = exc
                stream = None
        if stream is None:
            raise RuntimeError("RecordMonitor failed for connector=%r monitors=%d: %s" % (
                connector, monitor_count, last_error))
        bus.signal_subscribe(dest, iface + ".Stream", "PipeWireStreamAdded", stream,
                             None, Gio.DBusSignalFlags.NONE, on_stream_added)
        call(session, iface + ".Session", "Start", GLib.Variant("()", ()))
        deadline = time.time() + 5
        while node_box["id"] is None and time.time() < deadline:
            GLib.MainContext.default().iteration(False)
            time.sleep(0.02)
    except Exception as exc:
        sys.stderr.write("screencast setup: %s\\n" % exc)
        sys.stderr.flush()
        return 2

    node = node_box["id"]
    if not node:
        sys.stderr.write("screencast: no PipeWire node id\\n")
        sys.stderr.flush()
        return 2

    Gst.init(None)
    video_mode = mode == "video"
    if video_mode:
        need = ("x264enc", "h264parse") if codec == "h264" else ("vp8enc",)
        missing = [p for p in need if Gst.ElementFactory.find(p) is None]
        if missing:
            sys.stderr.write("screencast: video codec %s plugins missing: %s\\n" % (
                codec, ",".join(missing)))
            sys.stderr.flush()
            return 2
    # 输入统一为 I420：x264enc 在 RGB 输入下会选 high-4:4:4，浏览器 / WebCodecs 不兼容
    if scale < 0.999 and target_w and target_h and (target_w, target_h) != (screen_w, screen_h):
        base = (
            "pipewiresrc path=%s ! videoconvert ! videoscale ! "
            "video/x-raw,format=I420,width=%d,height=%d"
            % (node, target_w, target_h)
        )
    else:
        base = "pipewiresrc path=%s ! videoconvert ! video/x-raw,format=I420" % node
    if video_mode:
        # 注意：pipewiresrc + videorate 在 GNOME 42 上会协商卡死/无帧；视频帧率
        # 天然由桌面损伤驱动（通常 24–60fps），目标码率由编码器控制，不丢编码帧
        # （丢帧会破坏 H.264/VP8 帧间预测参考）。
        if codec == "h264":
            desc = (
                base + " ! x264enc tune=zerolatency speed-preset=ultrafast "
                "bitrate=%d key-int-max=%d bframes=0 rc-lookahead=0 sync-lookahead=0 "
                "threads=4 sliced-threads=true ! h264parse config-interval=-1 ! "
                "video/x-h264,stream-format=avc,alignment=au ! "
                "appsink name=hl_sink max-buffers=2 drop=true sync=false"
                % (bitrate, max(1, fps_target * 2))
            )
        else:
            desc = (
                base + " ! vp8enc deadline=1 cpu-used=6 threads=4 end-usage=vbr "
                "target-bitrate=%d keyframe-max-dist=%d ! "
                "appsink name=hl_sink max-buffers=2 drop=true sync=false"
                % (bitrate * 1000, max(1, fps_target * 2))
            )
    else:
        desc = (
            base + " ! jpegenc quality=%d ! "
            "appsink name=hl_sink max-buffers=2 drop=true sync=false" % quality
        )
    try:
        pipeline = Gst.parse_launch(desc)
    except Exception as exc:
        sys.stderr.write("screencast: pipeline parse failed: %s\\n" % exc)
        sys.stderr.flush()
        return 2
    sink = pipeline.get_by_name("hl_sink")
    if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
        sys.stderr.write("screencast: pipeline failed to start\\n")
        sys.stderr.flush()
        return 2

    out = sys.stdout.buffer
    try:
        while True:
            sample = sink.emit("try_pull_sample", 200000000)  # 200ms
            if sample is not None:
                buf = sample.get_buffer()
                caps = sample.get_caps()
                st = None
                try:
                    st = caps.get_structure(0) if caps is not None else None
                    w = int(st.get_value("width"))
                    h = int(st.get_value("height"))
                except Exception:
                    w = target_w or screen_w or 0
                    h = target_h or screen_h or 0
                description = None
                if video_mode and codec == "h264" and st is not None:
                    try:
                        cd = st.get_value("codec_data")
                        if cd is not None:
                            okcd, infocd = cd.map(Gst.MapFlags.READ)
                            if okcd:
                                try:
                                    description = base64.b64encode(bytes(infocd.data)).decode("ascii")
                                finally:
                                    cd.unmap(infocd)
                    except Exception:
                        description = None
                keyframe = True
                if video_mode:
                    try:
                        keyframe = not buf.has_flags(Gst.BufferFlags.DELTA_UNIT)
                    except Exception:
                        keyframe = True
                ok, info = buf.map(Gst.MapFlags.READ)
                if ok:
                    try:
                        data = bytes(info.data)
                        if w > 0 and h > 0 and data:
                            if video_mode:
                                header = {
                                    "codec": codec,
                                    "width": w,
                                    "height": h,
                                    "keyframe": bool(keyframe),
                                }
                                if description:
                                    header["description"] = description
                                hb = json.dumps(header, separators=(",", ":")).encode("utf-8")
                                out.write(b"HLVF")
                                out.write(struct.pack("<I", len(hb)))
                                out.write(hb)
                                out.write(struct.pack("<I", len(data)))
                                out.write(data)
                                out.flush()
                            else:
                                out.write(struct.pack("<III", w, h, len(data)))
                                out.write(data)
                                out.flush()
                    finally:
                        buf.unmap(info)
            GLib.MainContext.default().iteration(False)
            if live_pid and not _pid_alive(live_pid):
                break
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    except Exception as exc:
        sys.stderr.write("screencast loop: %s\\n" % exc)
        sys.stderr.flush()
    finally:
        pipeline.set_state(Gst.State.NULL)
    return 0


class ScreencastCapture:
    """常驻 screencast 子进程的客户端：从 stdout 读 [w][h][len][JPEG] 帧。"""

    name = "mutter-screencast"

    def __init__(self, sess, quality=70, scale=1.0, codec="jpeg", fps=30, bitrate=1500):
        self.sess = sess
        self.quality = int(quality)
        self.scale = float(scale)
        self.codec = codec if codec in ("h264", "vp8") else "jpeg"
        self.fps = max(1, min(60, int(fps)))
        self.bitrate = max(200, min(20000, int(bitrate)))
        self.proc = None
        self._buf = b""
        self._pending = None
        self._err = b""

    def unread(self, frame):
        """把启动探测时读出的首帧放回流里，避免静止画面首帧丢弃后一直空白。"""
        if frame:
            self._pending = frame

    @staticmethod
    def available(sess=None):
        """静态能力判断：python3-gi + GStreamer 插件是否齐备。"""
        try:
            import gi
            gi.require_version("Gst", "1.0")
            from gi.repository import Gst
            Gst.init(None)
            return all(
                Gst.ElementFactory.find(p) is not None
                for p in ("pipewiresrc", "jpegenc", "videoconvert")
            )
        except Exception:
            return False

    def start(self):
        env = dict(self.sess["env"])
        env["HL_SCREENCAST_QUALITY"] = str(self.quality)
        env["HL_SCREENCAST_SCALE"] = "%.3f" % self.scale
        env["HL_SCREENCAST_MODE"] = "video" if self.codec in ("h264", "vp8") else "jpeg"
        env["HL_SCREENCAST_CODEC"] = self.codec
        env["HL_SCREENCAST_FPS"] = str(self.fps)
        env["HL_SCREENCAST_BITRATE"] = str(self.bitrate)
        env["HL_LIVE_PID"] = str(os.getpid())
        cmd = ["python3", HELPER_PATH, "_screencast-worker"]
        if os.geteuid() != self.sess["uid"]:
            runuser = shutil.which("runuser") or "/usr/sbin/runuser"
            full = [runuser, "-u", self.sess["user"], "--", "env"]
            full += ["%s=%s" % (k, v) for k, v in env.items()]
            full += cmd
        else:
            full = cmd
        self.proc = subprocess.Popen(
            full,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, cwd=self.sess["home"],
        )
        self._err = b""
        return self

    def alive(self):
        """常驻 worker 是否仍在运行。用于中途崩溃时回退到 gnome-screenshot。"""
        return self.proc is not None and self.proc.poll() is None

    def error_text(self, wait=0.3):
        """读取并返回 worker stderr（失败原因），供 live.log 诊断用。"""
        if not self.proc or not self.proc.stderr:
            return ""
        try:
            import selectors
            sel = selectors.DefaultSelector()
            sel.register(self.proc.stderr, selectors.EVENT_READ)
            deadline = time.time() + wait
            while time.time() < deadline:
                events = sel.select(timeout=max(0, deadline - time.time()))
                if not events:
                    break
                chunk = os.read(self.proc.stderr.fileno(), 8192)
                if not chunk:
                    break
                self._err += chunk
            sel.close()
        except Exception:
            pass
        try:
            text = self._err.decode("utf-8", "replace").strip()
        except Exception:
            text = ""
        return text[-800:]

    def _parse_frame(self):
        """解析 stdout 缓冲里的下一帧。

        JPEG 帧：<III w,h,len + JPEG → (w, h, jpeg)；
        视频帧：HLVF + <I header_len + header JSON + <I data_len + data
        → (w, h, data, {"codec","keyframe","description"})。
        """
        if len(self._buf) >= 4 and self._buf[:4] == b"HLVF":
            if len(self._buf) < 8:
                return False, None
            hlen = struct.unpack("<I", self._buf[4:8])[0]
            if hlen <= 0 or hlen > 65536:
                self._buf = b""
                return True, None
            if len(self._buf) < 8 + hlen + 4:
                return False, None
            dlen = struct.unpack("<I", self._buf[8 + hlen:12 + hlen])[0]
            if dlen <= 0 or dlen > 16 * 1024 * 1024:
                self._buf = b""
                return True, None
            total = 12 + hlen + dlen
            if len(self._buf) < total:
                return False, None
            try:
                meta = json.loads(self._buf[8:8 + hlen].decode("utf-8"))
            except Exception:
                self._buf = self._buf[total:]
                return True, None
            data = self._buf[12 + hlen:total]
            self._buf = self._buf[total:]
            try:
                w = int(meta.get("width") or 0)
                h = int(meta.get("height") or 0)
            except Exception:
                w = h = 0
            if w <= 0 or h <= 0 or w > 20000 or h > 20000:
                return True, None
            codec = meta.get("codec") or self.codec
            video = {"codec": "h264" if codec == "h264" else "vp8", "keyframe": bool(meta.get("keyframe"))}
            if isinstance(meta.get("description"), str) and meta.get("description"):
                video["description"] = meta["description"]
            return True, (w, h, data, video)
        if len(self._buf) >= 12:
            w, h, size = struct.unpack("<III", self._buf[:12])
            if w <= 0 or h <= 0 or w > 20000 or h > 20000 or size <= 0 or size > 8 * 1024 * 1024:
                self._buf = b""
                return True, None
            if len(self._buf) < 12 + size:
                return False, None
            jpeg = self._buf[12:12 + size]
            self._buf = self._buf[12 + size:]
            return True, (w, h, jpeg)
        return False, None

    def next_frame(self, timeout=1.0):
        """返回 JPEG 三元组或视频四元组；无帧返回 None。"""
        if not self.alive():
            return None
        if self._pending is not None:
            frame = self._pending
            self._pending = None
            return frame
        deadline = time.time() + timeout
        while time.time() < deadline:
            done, frame = self._parse_frame()
            if done:
                return frame
            import selectors
            sel = selectors.DefaultSelector()
            sel.register(self.proc.stdout, selectors.EVENT_READ)
            ready = sel.select(timeout=max(0, deadline - time.time()))
            sel.close()
            if ready:
                chunk = os.read(self.proc.stdout.fileno(), 512 * 1024)
                if chunk:
                    self._buf += chunk
                else:
                    return None
            else:
                return None
        return None

    def close(self):
        if not self.proc:
            return
        try:
            self.proc.terminate()
            self.proc.wait(timeout=3)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        try:
            if self.proc.stdout:
                self.proc.stdout.close()
            if self.proc.stderr:
                self.proc.stderr.close()
        except Exception:
            pass
        self.proc = None


# ---- 截图 ---------------------------------------------------------------

def _kill_stuck_screenshots(sess):
    """清理卡死的 gnome-screenshot 常驻实例，返回清理个数。

    gnome-screenshot 41 是 GApplication：首次调用后会常驻一个
    \`\`gnome-screenshot --gapplication-service\`\` 实例，后续截图请求都转发给它。
    该实例一旦卡死（实测占 90%+ CPU、久不返回），所有后续调用都会排队超时，
    表现为「第一次超时，后面全部超时」。

    只精确按进程名匹配（pkill -x），不能用 -f 匹配整条命令行——后者会连执行
    pkill 的 shell 一起匹配到，把自己 SIGTERM（排查时踩过这个坑）。
    失败一律吞掉：清理是尽力而为，绝不能因为清理失败让截图更糟。
    """
    pkill = shutil.which("pkill")
    if not pkill:
        return 0
    try:
        if os.geteuid() == sess["uid"]:
            res = subprocess.run(
                [pkill, "-x", "gnome-screenshot"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5,
            )
        else:
            res = run_as_user(
                sess, [pkill, "-x", "gnome-screenshot"], timeout=5
            )
        # pkill: 0=清掉至少一个, 1=没有匹配进程, 其它=出错
        return 1 if res.returncode == 0 else 0
    except Exception:
        return 0


def _acquire_screenshot_lock(timeout=5.0):
    """序列化所有 gnome-screenshot 调用，返回持锁的文件对象；超时返回 None。

    gnome-screenshot 41 是单实例 GApplication：实时画面流和单次截图同时调用时，
    请求会在常驻实例里互相干扰，目标文件可能还没写完（或写了一半）就被读取，
    表现为 PIL 报 \`\`image file is truncated\`\`。用一个跨进程文件锁把调用排队。
    """
    try:
        ensure_state_dir()
        fh = open(STATE_DIR / "screenshot.lock", "w")
    except OSError:
        return None
    deadline = time.time() + max(0.0, timeout)
    while True:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fh
        except OSError:
            if time.time() >= deadline:
                try:
                    fh.close()
                except OSError:
                    pass
                return None
            time.sleep(0.03)


def _release_screenshot_lock(fh):
    if not fh:
        return
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        fh.close()
    except OSError:
        pass


def _image_file_complete(path):
    """轻量校验截图文件已完整落盘：非空、魔数正确、结尾标记齐全。"""
    try:
        size = os.path.getsize(path)
        if size <= 0:
            return False
        with open(path, "rb") as handle:
            head = handle.read(8)
            if head.startswith(b"\\x89PNG"):
                handle.seek(max(0, size - 16))
                return b"IEND" in handle.read(16)
            if head.startswith(b"\\xff\\xd8"):
                handle.seek(max(0, size - 2))
                return handle.read(2) == b"\\xff\\xd9"
    except OSError:
        return False
    return False


def _wait_screenshot_complete(path, timeout=2.0):
    """等待截图写完。GApplication 服务可能在 CLI 返回 0 后仍在异步写盘。"""
    deadline = time.time() + max(0.0, timeout)
    while True:
        if _image_file_complete(path):
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.04)


def _capture_problem(res, target):
    """返回截图问题描述；None 表示退出码为 0 且文件已完整写完。"""
    if res.returncode != 0:
        return "远端截图失败（退出码 %s）" % res.returncode
    if not os.path.exists(target):
        return "远端截图失败（退出码 0，未生成文件）"
    if not _wait_screenshot_complete(target):
        return "远端截图文件不完整（可能未写完）"
    return None


def _capture_file(sess, tool, target, timeout, allow_recover=True, prefix=None, lock_timeout=5.0):
    """执行一次 gnome-screenshot；超时/失败/文件不完整时清理卡死实例并重试一次。

    prefix 用于实时流给截图进程加 nice 降优先级；lock_timeout 控制等待其他
    采集进程释放 gnome-screenshot 文件锁的时间（实时流传小值避免阻塞）。
    """
    base = list(prefix or []) + [tool, "-f", target]
    lock = _acquire_screenshot_lock(lock_timeout)
    if lock is None:
        raise RuntimeError("远端截图通道忙，请稍后重试")
    try:
        last_problem = ""
        for attempt in range(2):
            try:
                res = run_as_user(sess, base, timeout=timeout)
            except subprocess.TimeoutExpired:
                last_problem = "远端截图超时"
                if not allow_recover:
                    raise RuntimeError(last_problem)
                if attempt == 1:
                    raise RuntimeError("远端截图超时（已清理卡死的 gnome-screenshot 实例并重试，仍超时）")
                cleaned = _kill_stuck_screenshots(sess)
                _append_log(
                    LIVE_LOG,
                    "capture timeout -> killed stuck gnome-screenshot=%s, retry once" % cleaned,
                )
                continue
            problem = _capture_problem(res, target)
            if problem is None:
                return res
            last_problem = problem
            if not allow_recover or attempt == 1:
                detail = (res.stderr or res.stdout or "").strip()[:200]
                raise RuntimeError(problem + (("：" + detail) if detail else ""))
            try:
                os.unlink(target)
            except OSError:
                pass
            cleaned = _kill_stuck_screenshots(sess)
            _append_log(
                LIVE_LOG,
                "capture %s -> killed stuck gnome-screenshot=%s, retry once" % (problem, cleaned),
            )
        raise RuntimeError(last_problem or "远端截图失败")
    finally:
        _release_screenshot_lock(lock)



# ---- Agent 截图最新帧缓存 ------------------------------------------------

def _agent_capture_worker():
    """常驻采集：把 screencast 最新帧写到 agent-latest.jpg，供 capture_action 零延迟读取。"""
    sess = require_session()
    if not ScreencastCapture.available(sess):
        return 0
    cap = ScreencastCapture(sess, quality=82, scale=1.0, codec="jpeg", fps=12, bitrate=1800)
    cap.start()
    try:
        while True:
            frame = cap.next_frame(timeout=1.0)
            if frame:
                try:
                    tmp = str(AGENT_FRAME) + ".tmp"
                    with open(tmp, "wb") as handle:
                        handle.write(frame[2])
                        handle.flush()
                        os.fsync(handle.fileno())
                    os.replace(tmp, str(AGENT_FRAME))
                except OSError:
                    pass
            else:
                time.sleep(0.05)
    finally:
        try:
            cap.close()
        except Exception:
            pass
    return 0


def ensure_agent_capture(sess):
    """确保 agent 截图采集器在跑，且缓存帧新鲜；失败时由调用方回退 gnome-screenshot。"""
    ensure_state_dir()
    try:
        pid = int(AGENT_PID.read_text(encoding="utf-8").strip())
        if _pid_alive(pid) and AGENT_FRAME.exists() and (time.time() - AGENT_FRAME.stat().st_mtime) < 3.0:
            return True
    except Exception:
        pass
    env = dict(sess["env"])
    cmd = ["python3", HELPER_PATH, "_agent-capture"]
    if os.geteuid() != sess["uid"]:
        runuser = shutil.which("runuser") or "/usr/sbin/runuser"
        full = [runuser, "-u", sess["user"], "--", "env"]
        full += ["%s=%s" % (k, v) for k, v in env.items()]
        full += cmd
    else:
        full = cmd
    try:
        proc = subprocess.Popen(
            full, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True, close_fds=True, env=env, cwd=sess["home"],
        )
        AGENT_PID.write_text(str(proc.pid), encoding="utf-8")
    except Exception:
        return False
    deadline = time.time() + 3.0
    while time.time() < deadline:
        if AGENT_FRAME.exists() and (time.time() - AGENT_FRAME.stat().st_mtime) < 3.0:
            return True
        time.sleep(0.05)
    return False

def capture_action(payload, sess):
    ensure_state_dir()
    target = str(payload.get("outPath") or "")
    if not target:
        raise RuntimeError("capture 缺少 outPath")
    if not os.path.isabs(target):
        target = str(SHOTS_DIR / target)
    Path(target).parent.mkdir(parents=True, exist_ok=True)
    from PIL import Image
    fast = False
    try:
        fast = ensure_agent_capture(sess)
    except Exception:
        fast = False
    if fast and AGENT_FRAME.exists():
        im = Image.open(str(AGENT_FRAME)).convert("RGB")
    else:
        tool = shutil.which("gnome-screenshot")
        if not tool:
            raise RuntimeError("远端缺少 gnome-screenshot（apt install gnome-screenshot）")
        _capture_file(sess, tool, target, timeout=20)
        im = Image.open(target)
    full_w, full_h = im.size
    virtual_offset = [0, 0]
    region = payload.get("region")
    if isinstance(region, list) and len(region) == 4:
        x0 = int(round(float(region[0]) * full_w))
        y0 = int(round(float(region[1]) * full_h))
        x1 = int(round(float(region[2]) * full_w))
        y1 = int(round(float(region[3]) * full_h))
        x0, x1 = max(0, min(full_w, x0)), max(0, min(full_w, x1))
        y0, y1 = max(0, min(full_h, y0)), max(0, min(full_h, y1))
        if x1 <= x0 or y1 <= y0:
            raise RuntimeError("region 裁剪范围为空")
        im = im.crop((x0, y0, x1, y1))
        virtual_offset = [x0, y0]
    scale = float(payload.get("scale") or 1)
    if scale <= 0:
        scale = 1.0
    scale = min(1.0, max(0.1, scale))
    if scale < 0.999:
        new_w = max(1, int(round(im.size[0] * scale)))
        new_h = max(1, int(round(im.size[1] * scale)))
        im = im.resize((new_w, new_h))
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGB")
    if im.mode == "RGBA":
        im = im.convert("RGB")
    ext = os.path.splitext(target)[1].lower()
    tmp = target + ".tmp" + (ext or ".png")
    if ext in (".jpg", ".jpeg"):
        im.save(tmp, format="JPEG", quality=85)
    else:
        im.save(tmp, format="PNG")
    os.replace(tmp, target)
    result = {
        "ok": True,
        "path": target,
        "width": im.size[0],
        "height": im.size[1],
        "virtual_offset": virtual_offset,
        "scale": scale,
    }
    # 内联回传：宿主直接拿图片字节，省掉一次 SFTP readFile + unlink 往返。
    if payload.get("inlineBase64"):
        try:
            import io as _io, base64 as _b64
            _buf = _io.BytesIO()
            im.save(_buf, format="JPEG" if ext in (".jpg", ".jpeg") else "PNG", quality=85)
            result["imageBase64"] = _b64.b64encode(_buf.getvalue()).decode("ascii")
            result["imageMime"] = "image/jpeg" if ext in (".jpg", ".jpeg") else "image/png"
        except Exception:
            pass
    return result


# ---- AT-SPI（以桌面用户身份执行） ---------------------------------------

def _atspi_main(payload):
    import pyatspi

    action = payload.get("action")

    def state_has(st, name):
        try:
            return st.contains(getattr(pyatspi, "STATE_" + name))
        except Exception:
            return False

    def window_handle(pid, app_index, win_index):
        base = (pid if pid else (app_index + 1)) % 900000
        return base * 100 + win_index + 1

    def collect_windows():
        desktop = pyatspi.Registry.getDesktop(0)
        windows = []
        handles = {}
        app_count = 0
        try:
            app_count = desktop.childCount
        except Exception:
            app_count = 0
        for ai in range(app_count):
            try:
                app = desktop.getChildAtIndex(ai)
            except Exception:
                continue
            if app is None:
                continue
            try:
                app_name = str(app.name or "")
            except Exception:
                app_name = ""
            if app_name in ("gnome-shell", "gjs"):
                continue
            try:
                pid = int(app.get_process_id())
            except Exception:
                pid = 0
            try:
                win_count = app.childCount
            except Exception:
                win_count = 0
            for wi in range(win_count):
                try:
                    win = app.getChildAtIndex(wi)
                except Exception:
                    continue
                if win is None:
                    continue
                try:
                    role = win.getRoleName()
                except Exception:
                    continue
                if role not in ("frame", "dialog", "alert", "window"):
                    continue
                try:
                    title = str(win.name or "")
                except Exception:
                    title = ""
                handle = window_handle(pid, ai, wi)
                if handle in handles:
                    handle += 100000000
                handles[handle] = (win, role)
                focused = False
                try:
                    st = win.getState()
                    focused = state_has(st, "ACTIVE") or state_has(st, "FOCUSED")
                except Exception:
                    pass
                windows.append({
                    "handle": handle,
                    "app": app_name,
                    "process": app_name,
                    "pid": pid,
                    "title": title,
                    "role": role,
                    "rect": None,
                    "focused": focused,
                    "_acc": win,
                })
        return windows, handles

    def find_foreground(windows):
        focused = [w for w in windows if w.get("focused")]
        if focused:
            # 多个 active 时取最后一个（通常是刚打开的对话框）？优先有非空标题
            named = [w for w in focused if w.get("title")]
            return (named or focused)[-1]
        return None

    def window_by_handle(handle):
        windows, handles = collect_windows()
        if handle in handles:
            win = [w for w in windows if w["handle"] == handle]
            if win:
                return win[0], windows
        return None, windows

    def resolve_locator(locator):
        text = str(locator or "").strip()
        m_h = re.search(r"(?:^|\\|)(?:h|hwnd)=(\\d+)", text)
        m_a = re.search(r"(?:^|\\|)(?:a|auto)=([0-9.]+)\\s*$", text)
        handle = int(m_h.group(1)) if m_h else None
        path = m_a.group(1) if m_a else None
        win_entry = None
        windows = []
        if handle is not None:
            win_entry, windows = window_by_handle(handle)
        if win_entry is None:
            win_entry = find_foreground(windows)
        if win_entry is None:
            raise RuntimeError("找不到目标窗口（可能已关闭）")
        acc = win_entry["_acc"]
        if path:
            for part in path.split("."):
                try:
                    idx = int(part)
                    acc = acc.getChildAtIndex(idx)
                except Exception:
                    acc = None
                    break
                if acc is None:
                    break
            if acc is not None:
                return acc, win_entry
            raise RuntimeError("控件已不存在（界面可能已变化，请重新 computer_snapshot）")
        # 回退：按 role/name/nth 遍历
        fields = {}
        for piece in text.split("|"):
            if "=" in piece:
                k, v = piece.split("=", 1)
                fields[k.strip().lower()] = v
        want_role = fields.get("r") or fields.get("role")
        want_name = fields.get("n") or fields.get("name")
        want_nth = int(fields.get("i") or fields.get("nth") or 0)
        matches = []

        def dfs(node, depth):
            if depth > 12 or len(matches) > 200:
                return
            try:
                role = node.getRoleName()
                name = str(node.name or "")
            except Exception:
                return
            role_ok = want_role is None or role.lower() == str(want_role).lower()
            name_ok = want_name is None or name == want_name
            if role_ok and name_ok and depth > 0:
                matches.append(node)
            try:
                count = node.childCount
            except Exception:
                count = 0
            for i in range(count):
                try:
                    child = node.getChildAtIndex(i)
                except Exception:
                    continue
                if child is not None:
                    dfs(child, depth + 1)

        dfs(acc, 0)
        if len(matches) <= want_nth:
            raise RuntimeError("控件已不存在（界面可能已变化，请重新 computer_snapshot）")
        return matches[want_nth], win_entry

    if action == "state":
        windows, _ = collect_windows()
        fg = find_foreground(windows)
        if not fg:
            return {"ok": True, "state": {"window": None, "focus": None}}
        focus_box = [None]
        budget = [300]

        def value_of(acc):
            val = None
            try:
                if "Value" in (acc.get_interfaces() or []):
                    raw = acc.queryValue().currentValue
                    if isinstance(raw, float):
                        raw = int(raw) if raw.is_integer() else round(raw, 2)
                    if raw not in (None, ""):
                        val = str(raw)[:160]
            except Exception:
                pass
            if val is None:
                try:
                    if "Text" in (acc.get_interfaces() or []):
                        raw = acc.queryText().getText(0, 160)
                        if raw:
                            val = str(raw)[:160]
                except Exception:
                    pass
            return val

        def find_focus(acc, depth):
            if focus_box[0] is not None or budget[0] <= 0:
                return
            budget[0] -= 1
            try:
                st = acc.getState()
                if state_has(st, "FOCUSED"):
                    try:
                        role = acc.getRoleName()
                    except Exception:
                        role = "Unknown"
                    try:
                        name = str(acc.name or "")
                    except Exception:
                        name = ""
                    focus_box[0] = {"role": role, "name": name, "value": value_of(acc)}
                    return
            except Exception:
                pass
            if depth >= 8:
                return
            try:
                count = acc.childCount
            except Exception:
                count = 0
            for idx in range(count):
                if focus_box[0] is not None or budget[0] <= 0:
                    break
                try:
                    child = acc.getChildAtIndex(idx)
                except Exception:
                    continue
                if child is not None:
                    find_focus(child, depth + 1)

        find_focus(fg["_acc"], 0)
        return {
            "ok": True,
            "state": {
                "window": {"handle": fg["handle"], "title": fg["title"]},
                "focus": focus_box[0],
            },
        }

    if action == "ping":
        return {"ok": True, "apps": pyatspi.Registry.getDesktop(0).childCount}

    if action == "foreground":
        windows, _ = collect_windows()
        fg = find_foreground(windows)
        if not fg:
            return {"ok": True}
        return {
            "ok": True,
            "foreground": {
                "handle": fg["handle"],
                "title": fg["title"],
                **({"pid": fg["pid"]} if fg["pid"] else {}),
            },
        }

    if action == "windows":
        windows, _ = collect_windows()
        result = []
        for w in windows:
            result.append({
                "handle": w["handle"],
                "process": w["process"],
                "title": w["title"],
                "rect": w["rect"],
                "focused": w["focused"],
            })
        return {"ok": True, "windows": result}

    if action == "snapshot":
        handle = payload.get("handle")
        windows, _ = collect_windows()
        win_entry = None
        if handle is not None:
            match = [w for w in windows if w["handle"] == int(handle)]
            if match:
                win_entry = match[0]
        if win_entry is None:
            win_entry = find_foreground(windows)
        if win_entry is None and windows:
            win_entry = windows[0]
        if win_entry is None:
            raise RuntimeError("没有可快照的窗口")
        max_depth = min(10, max(1, int(payload.get("maxDepth") or 6)))
        max_nodes = min(400, max(10, int(payload.get("maxNodes") or 80)))
        elements = []
        nth_map = {}
        truncated = False
        handle_str = win_entry["handle"]

        def walk(acc, depth, path):
            nonlocal truncated
            if len(elements) >= max_nodes:
                truncated = True
                return
            try:
                role = acc.getRoleName()
                name = str(acc.name or "")
            except Exception:
                return
            try:
                st = acc.getState()
                showing = state_has(st, "SHOWING") or state_has(st, "VISIBLE")
                enabled = state_has(st, "ENABLED") and state_has(st, "SENSITIVE")
            except Exception:
                showing = True
                enabled = True
            if depth > 0 and not showing:
                return
            value = None
            try:
                if "Value" in (acc.get_interfaces() or []):
                    val = acc.queryValue()
                    raw = val.currentValue
                    if isinstance(raw, float):
                        raw = int(raw) if raw.is_integer() else round(raw, 2)
                    if raw not in (None, ""):
                        value = str(raw)[:160]
            except Exception:
                pass
            rect = None
            if depth > 0:
                key = (role, name)
                nth = nth_map.get(key, 0)
                nth_map[key] = nth + 1
                elements.append({
                    "id": "h=%s|r=%s|n=%s|i=%d|a=%s" % (handle_str, role, name, nth, path),
                    "role": role,
                    "name": name,
                    "value": value,
                    "rect": rect,
                    "enabled": enabled,
                    "autoId": path,
                })
            if depth >= max_depth:
                return
            try:
                count = acc.childCount
            except Exception:
                count = 0
            for idx in range(count):
                if len(elements) >= max_nodes:
                    truncated = True
                    break
                try:
                    child = acc.getChildAtIndex(idx)
                except Exception:
                    continue
                if child is None:
                    continue
                walk(child, depth + 1, "%s.%d" % (path, idx) if path else str(idx))

        root = win_entry["_acc"]
        try:
            root_count = root.childCount
        except Exception:
            root_count = 0
        for idx in range(root_count):
            if len(elements) >= max_nodes:
                truncated = True
                break
            try:
                child = root.getChildAtIndex(idx)
            except Exception:
                continue
            if child is not None:
                walk(child, 1, str(idx))
        return {
            "ok": True,
            "observation": {
                "window": {
                    "handle": win_entry["handle"],
                    "title": win_entry["title"],
                    "process": win_entry["process"],
                },
                "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime()),
                "truncated": truncated,
            },
            "elements": elements,
        }

    if action == "act":
        kind = payload.get("kind")
        require_fg = payload.get("requireForeground", True)
        acc, win_entry = resolve_locator(payload.get("locator"))
        if require_fg:
            windows, _ = collect_windows()
            fg = find_foreground(windows)
            if fg is not None and fg["handle"] != win_entry["handle"]:
                raise RuntimeError(
                    "目标窗口不是前台窗口（目标：%s，前台：%s）；请先 computer_activate_window 或传 require_foreground=false"
                    % (win_entry["title"] or win_entry["handle"], fg["title"] or fg["handle"])
                )
        if kind == "invoke":
            try:
                act = acc.queryAction()
            except Exception:
                raise RuntimeError("控件不支持触发动作（无 Action 接口），请改用 computer_click")
            if not act or act.nActions <= 0:
                raise RuntimeError("控件没有可执行动作，请改用 computer_click")
            names = []
            for i in range(act.nActions):
                try:
                    names.append(act.getName(i))
                except Exception:
                    names.append("")
            chosen = 0
            for i, nm in enumerate(names):
                if nm.lower() in ("click", "press", "activate", "toggle"):
                    chosen = i
                    break
            act.doAction(chosen)
        elif kind == "focus":
            try:
                acc.queryComponent().grabFocus()
            except Exception as exc:
                raise RuntimeError("控件不支持聚焦：%s" % exc)
        elif kind == "set_value":
            value = str(payload.get("value") or "")
            try:
                acc.queryEditableText().setTextContents(value)
            except Exception as exc:
                raise RuntimeError("控件不支持直接设置文本（无 EditableText）：%s" % exc)
        else:
            raise RuntimeError("未知的 act 类型：%s" % kind)
        time.sleep(0.15)
        return {
            "ok": True,
            "action": kind,
            "window": {"handle": win_entry["handle"], "title": win_entry["title"]},
        }

    if action == "window":
        kind = payload.get("kind")
        handle = int(payload.get("handle"))
        win_entry, _ = window_by_handle(handle)
        if win_entry is None:
            raise RuntimeError("找不到窗口（handle=%s）" % handle)
        acc = win_entry["_acc"]
        action_names = []
        act = None
        try:
            act = acc.queryAction()
            action_names = [act.getName(i) for i in range(act.nActions)]
        except Exception:
            pass
        if kind == "activate":
            done = False
            for i, nm in enumerate(action_names):
                if "activate" in nm.lower() or nm.lower() in ("click", "default.activate"):
                    try:
                        act.doAction(i)
                        done = True
                        break
                    except Exception:
                        pass
            if not done:
                try:
                    acc.queryComponent().grabFocus()
                    done = True
                except Exception:
                    pass
            if not done:
                raise RuntimeError("当前 Linux 桌面无法激活该窗口；可尝试 computer_keypress 发送 alt+tab 切换")
            time.sleep(0.2)
            return {"ok": True, "action": "activate", "handle": handle}
        if kind == "close":
            for i, nm in enumerate(action_names):
                if "close" in nm.lower():
                    act.doAction(i)
                    time.sleep(0.2)
                    return {"ok": True, "action": "close", "handle": handle}
            raise RuntimeError("该窗口没有可用的关闭动作；可用 computer_keypress 发送 alt+f4")
        if kind == "move":
            raise RuntimeError("当前 Linux Wayland 桌面不支持移动/缩放窗口")
        raise RuntimeError("未知的 window 动作：%s" % kind)

    if action == "wait":
        deadline = time.time() + max(0.5, float(payload.get("timeoutMs") or 15000) / 1000.0)
        while True:
            windows, _ = collect_windows()
            ok = True
            if payload.get("handle") is not None:
                if not any(w["handle"] == int(payload["handle"]) for w in windows):
                    ok = False
            if ok and payload.get("titleContains"):
                needle = str(payload["titleContains"])
                if not any(needle in str(w["title"]) for w in windows):
                    ok = False
            if ok and payload.get("locator"):
                try:
                    resolve_locator(payload["locator"])
                except Exception:
                    ok = False
            if ok:
                return {"ok": True, "found": True}
            if time.time() >= deadline:
                return {"ok": True, "found": False}
            time.sleep(0.25)

    raise RuntimeError("未知的 AT-SPI 动作：%s" % action)


# ---- 接管提示条 ---------------------------------------------------------

def _guard_pid_file():
    return STATE_DIR / "guard.pid"


def _guard_info_file():
    return STATE_DIR / "guard.json"


def _guess_display_geometry(sess):
    env = sess["env"]
    try:
        res = run_as_user(
            sess,
            ["bash", "-c", "xrandr --current 2>/dev/null | grep -m1 ' current '"],
            timeout=5,
            env_extra=env,
        )
        m = re.search(r"current\\s+(\\d+)\\s*x\\s*(\\d+)", res.stdout or "")
        if m:
            return int(m.group(1)), int(m.group(2))
    except Exception:
        pass
    return None


def _guard_main(payload):
    try:
        import tkinter as tk
    except Exception as exc:
        sys.stderr.write("tkinter unavailable: %s\\n" % exc)
        return 1
    ensure_state_dir()
    message = str(payload.get("message") or "HL Agents 正在操控你的电脑")
    hint = str(payload.get("hint") or "请勿操作鼠标 · 点击「停止」急停")
    timeout_ms = int(payload.get("timeoutMs") or 0)
    pid_file = _guard_pid_file()
    info_file = _guard_info_file()
    try:
        root = tk.Tk()
    except Exception as exc:
        sys.stderr.write("tk connect failed: %s\\n" % exc)
        return 1
    root.title("HL Agents - computer use")
    try:
        root.overrideredirect(True)
    except Exception:
        pass
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    root.configure(bg="#1B66F0")
    width, height = 560, 78
    screen_w = root.winfo_screenwidth()
    x = max(0, (screen_w - width) // 2)
    root.geometry("%dx%d+%d+0" % (width, height, x))
    frame = tk.Frame(root, bg="#1B66F0")
    frame.pack(fill="both", expand=True)
    left = tk.Frame(frame, bg="#1B66F0")
    left.pack(side="left", fill="both", expand=True, padx=(16, 8), pady=8)
    tk.Label(left, text=message, fg="#FFFFFF", bg="#1B66F0", font=("Sans", 13, "bold"), anchor="w").pack(fill="x")
    tk.Label(left, text=hint, fg="#CFE0FF", bg="#1B66F0", font=("Sans", 10), anchor="w").pack(fill="x", pady=(2, 0))
    finished = {"done": False}

    def cleanup_files():
        for f in (pid_file, info_file):
            try:
                f.unlink()
            except OSError:
                pass

    def finish(reason=None):
        if finished["done"]:
            return
        finished["done"] = True
        if reason:
            write_stop(reason)
        cleanup_files()
        try:
            root.destroy()
        except Exception:
            pass

    btn = tk.Button(
        frame, text="停止", command=lambda: finish("button"),
        bg="#FFFFFF", fg="#1B66F0", activebackground="#E6F0FF", activeforeground="#1B66F0",
        relief="flat", padx=14, pady=6, font=("Microsoft YaHei UI", 11, "bold"), cursor="hand2",
    )
    btn.pack(side="right", padx=(6, 16), pady=18)
    try:
        pid_file.write_text(str(os.getpid()), encoding="utf-8")
        os.chmod(pid_file, 0o666)
        info_file.write_text(json.dumps({"pid": os.getpid(), "message": message, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S")}, ensure_ascii=False), encoding="utf-8")
        os.chmod(info_file, 0o666)
    except OSError:
        pass
    if timeout_ms > 0:
        root.after(timeout_ms, lambda: finish("timeout"))
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, lambda *_: finish(None))
        except Exception:
            pass
    try:
        root.mainloop()
    finally:
        cleanup_files()
    return 0


def guard_pid_alive():
    try:
        raw = _guard_pid_file().read_text(encoding="utf-8").strip()
        pid = int(raw)
    except Exception:
        return None
    if pid <= 0:
        return None
    try:
        os.kill(pid, 0)
        return pid
    except OSError:
        return None


def guard_start(payload):
    ensure_state_dir()
    stopped, _ = read_stop()
    if stopped:
        return {"ok": True, "running": False, "skipped": "stopped"}
    pid = guard_pid_alive()
    if pid:
        return {"ok": True, "running": True, "pid": pid}
    sess = require_session()
    if refresh_locked(sess):
        return {"ok": True, "running": False, "skipped": "locked"}
    b64 = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode("utf-8")).decode("ascii")
    env = sess["env"]
    if os.geteuid() != sess["uid"]:
        runuser = shutil.which("runuser") or "/usr/sbin/runuser"
        cmd = [runuser, "-u", sess["user"], "--", "env"]
        cmd += ["%s=%s" % (k, v) for k, v in env.items()]
        cmd += ["python3", HELPER_PATH, "_guard", b64]
    else:
        cmd = ["python3", HELPER_PATH, "_guard", b64]
    try:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as exc:
        return {"ok": True, "running": False, "error": str(exc)}
    # 等提示条进程写 pid（最多 1.2s）
    deadline = time.time() + 1.2
    while time.time() < deadline:
        if guard_pid_alive():
            break
        time.sleep(0.08)
    pid = guard_pid_alive()
    return {"ok": True, "running": bool(pid), **({"pid": pid} if pid else {})}


def guard_stop(hard):
    pid = guard_pid_alive()
    input_pid = _input_pid_alive()
    if input_pid:
        try:
            os.kill(input_pid, signal.SIGTERM)
        except OSError:
            pass
        for path in (INPUT_SOCK, INPUT_PID):
            try:
                path.unlink()
            except OSError:
                pass
    killed = False
    if pid:
        try:
            os.kill(pid, signal.SIGTERM)
            killed = True
            deadline = time.time() + 1.0
            while time.time() < deadline and guard_pid_alive():
                time.sleep(0.05)
            if guard_pid_alive():
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        except OSError:
            pass
    for f in (_guard_pid_file(), _guard_info_file(), STATE_DIR / "guard.lock"):
        try:
            f.unlink()
        except OSError:
            pass
    if hard:
        write_stop("tool")
    else:
        clear_stop()
    return {"ok": True, "killed": killed, "hard": bool(hard)}


def guard_state():
    pid = guard_pid_alive()
    stopped, reason = read_stop()
    locked = None
    try:
        sess = find_graphical_session()
        if sess:
            locked = bool(refresh_locked(sess))
    except Exception:
        locked = None
    return {
        "ok": True,
        "running": bool(pid),
        **({"pid": pid} if pid else {}),
        "stopped": stopped,
        "stateDir": str(STATE_DIR),
        **({"stopReason": reason} if stopped and reason else {}),
        **({"sessionLocked": locked} if locked is not None else {}),
    }


# ---- 自检 ---------------------------------------------------------------

def probe(lightweight=False):
    ensure_state_dir()
    try:
        import importlib.util
        pillow = importlib.util.find_spec("PIL") is not None
    except Exception:
        pillow = False
    # 常驻 screencast 后端静态能力：python3-gi + GStreamer 插件
    screencast_ready = False
    video_h264 = False
    video_vp8 = False
    try:
        import importlib.util as _ilu
        if _ilu.find_spec("gi") is not None:
            import gi
            gi.require_version("Gst", "1.0")
            from gi.repository import Gst
            Gst.init(None)
            screencast_ready = all(
                Gst.ElementFactory.find(p)
                for p in ("pipewiresrc", "jpegenc", "videoconvert")
            )
            video_h264 = all(
                Gst.ElementFactory.find(p) is not None
                for p in ("x264enc", "h264parse")
            )
            video_vp8 = Gst.ElementFactory.find("vp8enc") is not None
    except Exception:
        screencast_ready = False
    result = {
        "ok": True,
        "platform": "linux",
        "helperVersion": HELPER_VERSION,
        "tempDir": str(STATE_DIR),
        "tempWritable": os.access(str(STATE_DIR), os.W_OK),
        "uinput": os.path.exists("/dev/uinput") and os.access("/dev/uinput", os.W_OK),
        "tools": {
            "gnomeScreenshot": bool(shutil.which("gnome-screenshot")),
            "pillow": pillow,
            "xclip": bool(shutil.which("xclip")),
            "xdotool": bool(shutil.which("xdotool")),
            "wmctrl": bool(shutil.which("wmctrl")),
            "screencast": bool(screencast_ready),
            "videoH264": bool(video_h264),
            "videoVp8": bool(video_vp8),
        },
    }
    if lightweight:
        # 面板能力检测只需要采集/输入/会话是否可用；跳过 AT-SPI ping/前台窗口等慢探测
        sess = find_graphical_session()
        if not sess:
            result["session"] = None
            return result
        result["session"] = {
            "sessionId": sess["sessionId"],
            "user": sess["user"],
            "uid": sess["uid"],
            "type": sess["type"],
            "locked": bool(sess["locked"]),
            "display": sess["display"] or sess["env"].get("DISPLAY") or "",
        }
        return result
    try:
        pretty = ""
        try:
            for line in Path("/etc/os-release").read_text(encoding="utf-8").splitlines():
                if line.startswith("PRETTY_NAME="):
                    pretty = line.split("=", 1)[1].strip().strip('"')
                    break
        except OSError:
            pass
        res = subprocess.run(["uname", "-sr"], capture_output=True, text=True, timeout=5)
        kernel = (res.stdout or "").strip()
        result["os"] = (pretty + (" / " + kernel if kernel else "")).strip()
    except Exception:
        pass
    sess = find_graphical_session()
    if not sess:
        result["session"] = None
        return result
    refresh_locked(sess)
    result["session"] = {
        "sessionId": sess["sessionId"],
        "user": sess["user"],
        "uid": sess["uid"],
        "type": sess["type"],
        "locked": bool(sess["locked"]),
        "display": sess["display"] or sess["env"].get("DISPLAY") or "",
    }
    try:
        ping = call_atspi(sess, {"action": "ping"}, timeout=10)
        result["atspi"] = bool(ping.get("ok"))
    except Exception as exc:
        result["atspi"] = False
        result["atspiError"] = str(exc)[:200]
    try:
        fg = call_atspi(sess, {"action": "foreground"}, timeout=10)
        if fg.get("foreground"):
            f = fg["foreground"]
            result["foreground"] = {"handle": int(f["handle"]), "title": str(f.get("title") or "")}
    except Exception:
        pass
    # 指针注入诊断：定位方式、输入服务状态与最近日志，
    # 便于确认接管卡顿到底卡在定位、加速还是采集。
    geometry = _guess_display_geometry(sess)
    result["pointer"] = {
        "uinput": result["uinput"],
        "inputServerAlive": _input_pid_alive() is not None,
        "cursorKnown": load_cursor() is not None,
        "screen": list(geometry) if geometry else None,
        "log": _tail(INPUT_LOG, 4) + _tail(LIVE_LOG, 4),
    }
    return result


# ---- 入口 ---------------------------------------------------------------

def decode_payload(b64):
    return json.loads(base64.b64decode(b64 or "").decode("utf-8"))


def handle_observe(payload, sess):
    if payload.get("action") == "wait":
        timeout = max(30.0, float(payload.get("timeoutMs") or 15000) / 1000.0 + 8.0)
    else:
        timeout = 30.0
    return call_atspi(sess, payload, timeout=timeout)


def _capture_ui_state(sess):
    try:
        reply = call_atspi(sess, {"action": "state"}, timeout=8)
        state = reply.get("state")
        return state if isinstance(state, dict) else None
    except Exception:
        return None


def _apply_action_state(sess, before, result):
    try:
        if not isinstance(result, dict) or not result.get("ok"):
            return result
        time.sleep(0.15)
        after = _capture_ui_state(sess)
        if before or after:
            result = dict(result)
            result["state"] = {"before": before, "after": after}
    except Exception:
        pass
    return result


def _dispatch_action(script, payload, capture_state=True):
    """单条动作分发，供 run 与 batch 共用。"""
    if script == "capture.ps1":
        sess = require_session()
        return capture_action(payload, sess)
    if script == "input.ps1":
        sess = require_session()
        action = payload.get("action")
        if capture_state and action in ("click", "type", "keypress"):
            before = _capture_ui_state(sess)
            result = input_action(payload, sess)
            return _apply_action_state(sess, before, result)
        return input_action(payload, sess)
    if script == "observe.ps1":
        act = payload.get("action")
        if act == "probe":
            return probe(bool(payload.get("lightweight")))
        sess = require_session()
        if capture_state and act == "act":
            before = _capture_ui_state(sess)
            result = handle_observe(payload, sess)
            return _apply_action_state(sess, before, result)
        return handle_observe(payload, sess)
    raise RuntimeError("未知脚本：%s" % script)


def _batch_main(encoded):
    """一次 exec 顺序执行多条动作，减少 SSH 往返。"""
    items = decode_payload(encoded)
    if not isinstance(items, list) or len(items) == 0:
        return fail("batch 需要非空动作数组")
    results = []
    for item in items:
        if not isinstance(item, dict) or "script" not in item:
            results.append({"ok": False, "error": "batch 条目缺少 script"})
            continue
        try:
            payload = item.get("payload")
            if isinstance(payload, str):
                payload = decode_payload(payload)
            if not isinstance(payload, dict):
                payload = {}
            results.append(_dispatch_action(str(item["script"]), payload, capture_state=False))
        except Exception as exc:
            results.append({"ok": False, "error": str(exc)})
    out({"ok": True, "batch": True, "results": results})
    return 0


def main(argv):
    if len(argv) < 2:
        return fail("缺少子命令")
    cmd = argv[1]
    args = argv[2:]
    try:
        ensure_state_dir()
        if cmd == "_atspi":
            payload = decode_payload(args[0] if args else "")
            out(_atspi_main(payload))
            return 0
        if cmd == "_guard":
            return _guard_main(decode_payload(args[0] if args else ""))
        if cmd == "_inputserver":
            return _inputserver_main()
        if cmd == "_focus":
            return _focus_daemon_main()
        if cmd == "_screencast-worker":
            sess = find_graphical_session()
            if not sess:
                return 2
            return _screencast_worker(sess)
        if cmd == "_live":
            try:
                return _live_main(decode_payload(args[0] if args else "") or {})
            except Exception as exc:
                sys.stderr.write("live: %s\\n" % exc)
                sys.stderr.flush()
                return 1
        if cmd == "state":
            stopped, reason = read_stop()
            out({"ok": True, "stopped": stopped, **({"reason": reason} if stopped and reason else {})})
            return 0
        if cmd == "stop":
            write_stop(args[0] if args else "agent")
            out({"ok": True})
            return 0
        if cmd == "clear-stop":
            clear_stop()
            out({"ok": True})
            return 0
        if cmd == "guard-start":
            out(guard_start(decode_payload(args[0] if args else "")))
            return 0
        if cmd == "guard-stop":
            out(guard_stop(bool(int(args[0] if args else "0"))))
            return 0
        if cmd == "guard-state":
            out(guard_state())
            return 0
        if cmd == "probe":
            out(probe())
            return 0
        if cmd == "_agent-capture":
            _agent_capture_worker()
            return 0
        if cmd == "batch":
            return _batch_main(args[0] if args else "")
        if cmd == "run":
            if len(args) < 2:
                return fail("run 需要脚本名和 payload")
            script = args[0]
            payload = decode_payload(args[1])
            if script not in ("capture.ps1", "input.ps1", "observe.ps1"):
                return fail("未知脚本：%s" % script)
            out(_dispatch_action(script, payload))
            return 0
        return fail("未知子命令：%s" % cmd)
    except Exception as exc:
        return fail(str(exc))


if __name__ == "__main__":
    sys.exit(main(sys.argv))
`;
