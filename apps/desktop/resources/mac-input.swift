// hl-mac-input.swift — Electron 主进程 spawn 的键鼠注入器（继承主进程 TCC 辅助功能授权）。
// argv[1] = base64(JSON action)；stdout 输出 JSON {ok,...}。
import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import Carbon

let USER_TAG: Int64 = 0x484C494E5554

/// 拟人化节奏参数：集中放这里，按手感微调即可（调大显慢，调小显机器）。
enum Pace {
  static let stepMs: Double = 10            // 鼠标每步基准间隔（~100fps，连贯但不瞬移）
  static let stepJitterMs: Double = 3       // 每步间隔随机抖动 ±3ms
  static let minDurationMs: Double = 220    // 最短移动时长
  static let maxDurationMs: Double = 680    // 最长移动时长
  static let msPerPixel: Double = 0.7       // 每像素增加的时长
  static let overshootPx: Double = 7        // 收尾过冲像素上限
  static let settleHoldUs: UInt32 = 55_000  // 点击定位后的短停顿（像人先瞄准一下）
  static let mouseHoldUs: UInt32 = 65_000   // 鼠标按下到抬起的按压时长
  static let doubleClickGapUs: UInt32 = 110_000 // 双击两次点击间隔
  static let modifierGapUs: UInt32 = 45_000     // 修饰键与主键之间的间隔
  static let defaultTypeMs: Double = 42         // 未配置时的拟人打字间隔（ms/字）
  static let typingBudgetUs: UInt32 = 2_800_000 // 拟人打字总预算，防止长文本拖过 helper 超时
}

func num(_ v: Any?) -> Int { if let n = v as? NSNumber { return n.intValue }; if let s = v as? String { return Int(s) ?? 0 }; return 0 }
func dbl(_ v: Any?) -> Double { if let n = v as? NSNumber { return n.doubleValue }; if let s = v as? String { return Double(s) ?? 0 }; return 0 }
let keycodes: [String: UInt16] = [
  "a":0,"b":11,"c":8,"d":2,"e":14,"f":3,"g":5,"h":4,"i":34,"j":38,"k":40,"l":37,"m":46,
  "n":45,"o":31,"p":35,"q":12,"r":15,"s":1,"t":17,"u":32,"v":9,"w":13,"x":7,"y":16,"z":6,
  "0":29,"1":18,"2":19,"3":20,"4":21,"5":23,"6":22,"7":26,"8":28,"9":25,
  "return":36,"enter":36,"tab":48,"space":49,"escape":53,"esc":53,"delete":51,
  "command":55,"cmd":55,"shift":56,"control":59,"ctrl":59,"option":61,"alt":61,
  "up":126,"down":125,"left":123,"right":124,"home":115,"end":119,
  "f1":122,"f2":120,"f3":99,"f4":118,"f5":96,"f6":97,"f7":98,"f8":100,"f9":101,"f10":109,"f11":103,"f12":111,
]
let modifierCodes: Set<UInt16> = [55, 56, 59, 61]
let pauseScalars: Set<UInt16> = [10, 13, 33, 44, 46, 58, 59, 63, 0xFF0C, 0xFF0E, 0xFF01, 0xFF1F, 0x3001, 0x3002]

func post(_ e: CGEvent?) { guard let e = e else { return }; e.setIntegerValueField(.eventSourceUserData, value: USER_TAG); e.post(tap: .cghidEventTap) }
func pt(_ x: Int, _ y: Int) -> CGPoint { CGPoint(x: x, y: y) }
func currentMousePoint() -> CGPoint { CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0) }
func usleepMs(_ ms: Double) { usleep(UInt32(max(1, ms) * 1000)) }
func easeInOutCubic(_ t: Double) -> Double { return t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2 }

/// 带缓动的插值移动：起步慢→中段快→收尾慢，末尾轻微过冲再回拉，模拟真人定位。
/// debug=true 时逐步打印坐标与时间，方便验证轨迹；返回实际耗时(ms)与步数。
func smoothMove(to target: CGPoint, humanized: Bool, debug: Bool = false) -> (ms: Double, steps: Int) {
  let from = currentMousePoint()
  let dx = target.x - from.x, dy = target.y - from.y
  let dist = hypot(dx, dy)
  if dist < 2 {
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left))
    return (0, 0)
  }
  if !humanized {
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left))
    return (0, 1)
  }

  let duration = min(Pace.maxDurationMs, max(Pace.minDurationMs, Pace.minDurationMs + dist * Pace.msPerPixel))
  let steps = max(8, Int(duration / Pace.stepMs))
  let overshoot = min(Pace.overshootPx, dist * 0.03)
  var elapsed: Double = 0

  for i in 1...steps {
    let t = Double(i) / Double(steps)
    let eased = easeInOutCubic(t)
    var px = from.x + dx * eased
    var py = from.y + dy * eased
    // 收尾过冲：78%~100% 段沿移动方向轻微越过目标，末步回正。
    if t > 0.78 {
      let bump = sin((t - 0.78) / 0.22 * .pi) * overshoot
      px += dx / dist * bump
      py += dy / dist * bump
    }
    // 抖动：中段略大、收尾收敛；最后一步精确落点。
    if i < steps {
      let jitter = 1.0 + 2.2 * (1.0 - t)
      px += Double.random(in: -jitter...jitter)
      py += Double.random(in: -jitter...jitter)
    } else {
      px = target.x; py = target.y
    }
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: px, y: py), mouseButton: .left))
    if debug { print(String(format: "DBG_MOVE %d/%d t=%.3f pos=(%.1f,%.1f)", i, steps, t, px, py)) }
    if i < steps {
      let wait = Pace.stepMs + Double.random(in: -Pace.stepJitterMs...Pace.stepJitterMs)
      usleepMs(wait)
      elapsed += wait
    }
  }
  return (elapsed, steps)
}

func out(_ d: [String: Any]) { if let j = try? JSONSerialization.data(withJSONObject: d), let s = String(data: j, encoding: .utf8) { print(s) } else { print("{\"ok\":false}") } }
let src = CGEventSource(stateID: .hidSystemState)
func flags(_ keys: [String]) -> CGEventFlags { var f: CGEventFlags = []; for k in keys { switch k { case "shift": f.insert(.maskShift); case "ctrl","control": f.insert(.maskControl); case "alt","option": f.insert(.maskAlternate); case "cmd","command": f.insert(.maskCommand); default: break } }; return f }
func postKey(_ code: UInt16, _ down: Bool, _ f: CGEventFlags = []) { if let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) { e.flags = f; post(e) } }


// MARK: - 文本输入：中文/输入法激活时剪贴板粘贴（Cmd+V），否则 AX 插入，最后退到 Unicode 逐字键入

func axAttr(_ el: AXUIElement, _ attr: CFString) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, attr, &value) == .success ? value : nil
}

func axValueString(_ el: AXUIElement) -> String? {
  if let v = axAttr(el, kAXValueAttribute as CFString) { return v as? String }
  return nil
}

/// 把文本插入当前聚焦控件：先试 AXSelectedText（像真人打字替换选区/光标插入），再试追加 AXValue。
/// 必须校验 AXValue 真的变化，避免某些控件返回 success 但根本没写入，导致后面重复插入。
func axInsertText(_ text: String) -> Bool {
  guard !text.isEmpty else { return false }
  let system = AXUIElementCreateSystemWide()
  guard let focusedRef = axAttr(system, kAXFocusedUIElementAttribute as CFString) else { return false }
  let el = focusedRef as! AXUIElement
  if let subrole = axAttr(el, kAXSubroleAttribute as CFString) as? String, subrole == "AXSecureTextField" { return false }
  let before = axValueString(el) ?? ""
  func verify(append: Bool) -> Bool {
    for _ in 0..<15 {
      let after = axValueString(el)
      if let after {
        if append {
          let expected = (before == "\n" || before == "\r\n") && !text.hasPrefix("\n") ? text : before + text
          if after == expected || after.hasSuffix(text) { return true }
        } else if after != before && (after.contains(text) || after.utf16.count > before.utf16.count) {
          return true
        }
      }
      usleep(10_000)
    }
    return false
  }
  if AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, text as CFString) == .success {
    if verify(append: false) { return true }
  }
  let next = (before == "\n" || before == "\r\n") && !text.hasPrefix("\n") ? text : before + text
  if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, next as CFString) == .success {
    if verify(append: true) { return true }
  }
  return false
}

/// 当前输入法是否为非键盘布局（中文拼音等输入法会拦截/改写 CGEvent 注入的字符）。
func inputMethodActive() -> Bool {
  guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return false }
  guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return false }
  let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
  let lower = id.lowercased()
  return !(lower.contains("keylayout") || lower.hasSuffix(".abc") || lower.hasSuffix(".us"))
}

func snapshotClipboard() -> [[NSPasteboard.PasteboardType: Data]] {
  let pb = NSPasteboard.general
  return (pb.pasteboardItems ?? []).map { item in
    var dict: [NSPasteboard.PasteboardType: Data] = [:]
    for t in item.types { if let d = item.data(forType: t) { dict[t] = d } }
    return dict
  }
}

func restoreClipboard(_ snapshot: [[NSPasteboard.PasteboardType: Data]]) {
  let pb = NSPasteboard.general
  pb.clearContents()
  let items = snapshot.compactMap { dict -> NSPasteboardItem? in
    let it = NSPasteboardItem()
    for (t, d) in dict { it.setData(d, forType: t) }
    return it
  }
  if !items.isEmpty { pb.writeObjects(items) }
}

/// 剪贴板粘贴（Cmd+V）一次写入整段文本：绕开输入法、比逐字 Unicode 快，写完恢复原剪贴板。
func pasteText(_ text: String) -> Bool {
  let snapshot = snapshotClipboard()
  let pb = NSPasteboard.general
  pb.clearContents()
  guard pb.setString(text, forType: .string) else { return false }
  usleep(20_000)
  postKey(55, true, .maskCommand)
  usleep(35_000)
  postKey(9, true, .maskCommand)
  usleep(35_000)
  postKey(9, false, .maskCommand)
  usleep(35_000)
  postKey(55, false, [])
  usleep(140_000)
  restoreClipboard(snapshot)
  return true
}

/// 执行单条动作，返回可直接放进 batch results 的字典。
func perform(_ obj: [String: Any], _ kind: String) -> [String: Any] {
switch kind {
case "moveMouse":
  let c = obj["coordinate"] as? [Any] ?? []
  let human = obj["human"] as? Bool ?? true
  let mv = smoothMove(to: pt(num(c.first), num(c.count>1 ? c[1] : 0)), humanized: human, debug: obj["debug"] as? Bool ?? false)
  return ["ok": true, "moveMs": mv.ms, "steps": mv.steps]
case "click":
  let c = obj["coordinate"] as? [Any] ?? []; let x = num(c.first), y = num(c.count>1 ? c[1] : 0)
  let human = obj["human"] as? Bool ?? true
  let mv = smoothMove(to: pt(x, y), humanized: human, debug: obj["debug"] as? Bool ?? false)
  usleep(Pace.settleHoldUs)  // 定位后短停顿，像人先瞄准再按
  let a2 = obj["action2"] as? String ?? ""; let right = a2 == "right_click"
  let btn: CGMouseButton = right ? .right : .left
  let dn: CGEventType = right ? .rightMouseDown : .leftMouseDown, up: CGEventType = right ? .rightMouseUp : .leftMouseUp
  let times = a2 == "double_click" ? 2 : 1
  for k in 0..<times {
    if k > 0 { usleep(Pace.doubleClickGapUs) }
    post(CGEvent(mouseEventSource: src, mouseType: dn, mouseCursorPosition: pt(x,y), mouseButton: btn))
    usleep(Pace.mouseHoldUs)
    post(CGEvent(mouseEventSource: src, mouseType: up, mouseCursorPosition: pt(x,y), mouseButton: btn))
  }
  return ["ok": true, "cursor": [x, y], "moveMs": mv.ms, "steps": mv.steps]
case "type":
  let text = obj["text"] as? String ?? ""
  var interval = dbl(obj["typingIntervalMs"])
  if interval <= 0 { interval = Pace.defaultTypeMs }  // 未配置也给拟人打字速度
  let chars = Array(text)
  var via = "unicode"
  let needsPaste = !text.isEmpty && (text.unicodeScalars.contains { $0.value > 0x7f } || inputMethodActive())
  if !text.isEmpty {
    // 中文/输入法激活时优先剪贴板粘贴：AX 直接写值在 Safari 地址栏等控件上可能只改内部值不刷新联想 UI，
    // 而真实 Cmd+V 与用户操作一致；纯 ASCII 且标准键盘布局时才尝试 AX/逐字键入。
    if needsPaste && pasteText(text) {
      via = "paste"
    } else if axInsertText(text) {
      via = "ax"
      usleepMs(30)
    } else {
      var spentUs: UInt32 = 0
      for (idx, ch) in chars.enumerated() {
        // 逐字上屏，肉眼能看到「一个字一个字出现」；长文本超过预算后补完剩余字符，避免超时。
        let units = Array(String(ch).utf16)
        if let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) { e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units); post(e) }
        postKey(0, false)
        if idx < chars.count - 1 && spentUs < Pace.typingBudgetUs {
          let base = idx > 60 ? max(8, interval * 0.4) : interval
          var waitUs = UInt32(base * Double.random(in: 0.75...1.3) * 1000)
          if units.contains(where: { pauseScalars.contains($0) }) { waitUs += 70_000 }
          waitUs = min(waitUs, Pace.typingBudgetUs - spentUs)
          usleep(waitUs)
          spentUs += waitUs
        }
      }
    }
  }
  if obj["sendEnter"] as? Bool == true {
    usleepMs(80)
    postKey(36, true); postKey(36, false)
  }
  return ["ok": true, "chars": chars.count, "intervalMs": interval, "via": via]
case "keypress", "keyDown", "keyUp":
  let keys = (obj["keys"] as? [String] ?? []).map { $0.lowercased() }; let codes = keys.compactMap { keycodes[$0] }
  let f = flags(keys)
  if kind == "keypress" {
    // 真人顺序：修饰键先按下 → 停顿 → 主键按下抬起 → 停顿 → 修饰键抬起。
    let mods = codes.filter { modifierCodes.contains($0) }
    let mains = codes.filter { !modifierCodes.contains($0) }
    for c in mods { postKey(c, true, f) }
    if !mods.isEmpty { usleep(Pace.modifierGapUs) }
    for c in mains { postKey(c, true, f) }
    if !mains.isEmpty { usleep(Pace.modifierGapUs) }
    for c in mains.reversed() { postKey(c, false, f) }
    for c in mods.reversed() { postKey(c, false) }
  } else {
    for c in codes { postKey(c, kind != "keyUp", f) }
  }
  return ["ok": true, "keys": codes.map(String.init).joined(separator: "+")]
case "mouseDown", "mouseUp":
  let c = obj["coordinate"] as? [Any] ?? []; let b = obj["button"] as? String ?? "left"
  let btn: CGMouseButton = b == "right" ? .right : (b == "middle" ? .center : .left)
  let type: CGEventType = kind == "mouseDown" ? (b == "right" ? .rightMouseDown : (b == "middle" ? .otherMouseDown : .leftMouseDown)) : (b == "right" ? .rightMouseUp : (b == "middle" ? .otherMouseUp : .leftMouseUp))
  post(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt(num(c.first), num(c.count>1 ? c[1] : 0)), mouseButton: btn)); return ["ok": true]
case "scroll":
  let c = obj["coordinate"] as? [Any] ?? []; let dir = obj["direction"] as? String ?? "down"
  let delta = (dir == "up" || dir == "left") ? -1 : 1; let horiz = (dir == "left" || dir == "right")
  let amt = 120 * max(1, num(obj["clicks"])); let totalX = horiz ? delta*amt : 0, totalY = horiz ? 0 : delta*amt
  let pos = pt(num(c.first), num(c.count>1 ? c[1] : 0))
  _ = smoothMove(to: pos, humanized: obj["human"] as? Bool ?? true)
  let chunks = max(1, min(8, num(obj["clicks"])))  // 分多小步滚，像真人拨滚轮
  let stepX = totalX / chunks, stepY = totalY / chunks
  for _ in 0..<chunks {
    if let w = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: Int32(stepY), wheel2: Int32(stepX), wheel3: 0) { w.location = pos; post(w) }
    usleep(45_000)
  }
  return ["ok": true]
case "wait":
  let ms = min(600000, max(0, num(obj["ms"])))
  usleepMs(Double(ms))
  return ["ok": true, "waitedMs": ms]
case "foreground":
  let app = NSWorkspace.shared.frontmostApplication
  return ["ok": true, "foreground": ["handle": 0, "title": app?.localizedName ?? ""]]
default: return ["ok": false, "error": "unsupported " + kind]
}
}

// 入口：单条直接执行并输出；batch 在单次进程内顺序执行多条，省去多次 spawn/IPC。
guard CommandLine.arguments.count > 1,
      let data = Data(base64Encoded: CommandLine.arguments[1]),
      let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let rootKind = root["kind"] as? String else { out(["ok": false, "error": "bad args"]); exit(1) }
if root["kind"] as? String == "batch" {
  let actions = root["actions"] as? [[String: Any]] ?? []
  var results: [[String: Any]] = []
  for a in actions {
    let k = a["kind"] as? String ?? ""
    results.append(perform(a, k))
  }
  out(["ok": true, "batch": true, "results": results])
} else {
  out(perform(root, rootKind))
}
