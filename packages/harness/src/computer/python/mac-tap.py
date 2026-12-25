
import json, os, sys
import Quartz as Q
TAG = int(os.environ.get("TAG", "0"))
kinds = {
    Q.kCGEventKeyDown: "key_down", Q.kCGEventKeyUp: "key_up",
    Q.kCGEventLeftMouseDown: "mouse_down", Q.kCGEventRightMouseDown: "mouse_down", Q.kCGEventOtherMouseDown: "mouse_down",
    Q.kCGEventLeftMouseUp: "mouse_up", Q.kCGEventRightMouseUp: "mouse_up", Q.kCGEventOtherMouseUp: "mouse_up",
    Q.kCGEventMouseMoved: "mouse_move", Q.kCGEventLeftMouseDragged: "mouse_move", Q.kCGEventRightMouseDragged: "mouse_move",
    Q.kCGEventScrollWheel: "scroll",
}
mask = 0
for t in kinds:
    mask |= Q.CGEventMaskBit(t)
holder = {}
def cb(proxy, etype, event, refcon):
    if etype in (Q.kCGEventTapDisabledByTimeout, Q.kCGEventTapDisabledByUserInput):
        if holder.get("tap") is not None: Q.CGEventTapEnable(holder["tap"], True)
        return event
    kind = kinds.get(etype)
    if kind:
        tagged = Q.CGEventGetIntegerValueField(event, Q.kCGEventSourceUserData) == TAG
        code = Q.CGEventGetIntegerValueField(event, Q.kCGKeyboardEventKeycode) if kind.startswith("key_") else None
        row = {"kind": kind, "tagged": tagged, "escape": bool(code == 53), "t": 0}
        sys.stdout.write(json.dumps(row) + "\n"); sys.stdout.flush()
    return event
tap = Q.CGEventTapCreate(Q.kCGSessionEventTap, Q.kCGHeadInsertEventTap, Q.kCGEventTapOptionListenOnly, mask, cb, None)
if tap is None:
    sys.stdout.write(json.dumps({"kind": "error", "tagged": False}) + "\n"); sys.stdout.flush(); sys.exit(1)
holder["tap"] = tap
src = Q.CFMachPortCreateRunLoopSource(None, tap, 0)
Q.CFRunLoopAddSource(Q.CFRunLoopGetCurrent(), src, Q.kCFRunLoopCommonModes)
Q.CGEventTapEnable(tap, True)
Q.CFRunLoopRun()
