import json, os, signal, subprocess, sys, threading

LIMIT = 1024 * 1024
lock = threading.Lock()
procs = {}

def send(obj):
    data = json.dumps(obj, ensure_ascii=False)
    with lock:
        sys.stdout.write(data + "\n")
        sys.stdout.flush()

def kill_proc(p):
    try:
        os.killpg(os.getpgid(p.pid), signal.SIGKILL)
    except Exception:
        try:
            p.kill()
        except Exception:
            pass

def pump(pipe, box, on_overflow):
    chunks = []
    total = 0
    try:
        while True:
            chunk = pipe.read(65536)
            if not chunk:
                break
            if total < LIMIT + 1:
                take = chunk[: LIMIT + 1 - total]
                chunks.append(take)
                total += len(take)
            if total > LIMIT:
                box["overflow"] = True
                on_overflow()
                break
    except Exception:
        pass
    box["data"] = b"".join(chunks)
    try:
        pipe.close()
    except Exception:
        pass

def run(req):
    rid = req.get("id")
    cmd = req.get("command") or ""
    cwd = req.get("cwd") or None
    env = dict(os.environ)
    for key, value in (req.get("env") or {}).items():
        env[str(key)] = str(value)
    timeout = max(0.05, float(req.get("timeoutMs", 30000)) / 1000.0)
    try:
        p = subprocess.Popen(
            ["/bin/bash", "--noprofile", "--norc", "-c", cmd],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except Exception as error:
        send({"id": rid, "error": str(error)})
        return
    with lock:
        procs[rid] = p
    out_box = {}
    err_box = {}
    killer = lambda: kill_proc(p)
    t_out = threading.Thread(target=pump, args=(p.stdout, out_box, killer), daemon=True)
    t_err = threading.Thread(target=pump, args=(p.stderr, err_box, killer), daemon=True)
    t_out.start()
    t_err.start()
    timed_out = False
    try:
        code = p.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        kill_proc(p)
        try:
            code = p.wait(timeout=2)
        except Exception:
            code = -1
    t_out.join(timeout=1)
    t_err.join(timeout=1)
    with lock:
        procs.pop(rid, None)
    out = out_box.get("data") or b""
    err = err_box.get("data") or b""
    overflow = bool(out_box.get("overflow") or err_box.get("overflow"))
    send({
        "id": rid,
        "stdout": out[:LIMIT].decode("utf-8", "replace"),
        "stderr": err[:LIMIT].decode("utf-8", "replace"),
        "code": code,
        "timedOut": timed_out,
        "overflow": overflow,
    })

send({"ready": True})
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    if req.get("action") == "cancel":
        rid = req.get("id")
        with lock:
            proc = procs.get(rid)
        if proc is not None:
            kill_proc(proc)
        continue
    threading.Thread(target=run, args=(req,), daemon=True).start()

with lock:
    remaining = list(procs.values())
for _p in remaining:
    kill_proc(_p)