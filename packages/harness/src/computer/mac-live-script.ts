// Generated from hl-mac-live.swift -- resident macOS live desktop worker
export const MAC_LIVE_SWIFT = String.raw`// HL Agents / hl-mac-live.swift — persistent macOS local live desktop worker.
// stdout frame: "HLFR" | uint32LE(headerLen) | header JSON | uint32LE(jpegLen) | jpeg (len 0 = cursor heartbeat)
// stdin line commands: config <scale> <fps> <quality> [codec] / move / down / up / wheel /
//                      keydown / keyup / text <base64> / clipboard <base64> / stop
// argv[1] = base64(json {scale,fps,quality})

import Foundation
import CoreGraphics
import CoreMedia
import CoreVideo
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit
import AppKit
import Carbon

let USER_TAG: Int64 = 0x484C494E5554
var cfgScale = 1.0
var cfgFps = 15.0
var cfgQuality = 0.72
var screenW = 1440
var screenH = 900
var frameSeq = 0
var lastEmitAt = 0.0
var hasSentFrame = false
var heldModifiers = Set<String>()
let stdoutHandle = FileHandle.standardOutput
let emitLock = NSLock()
let inputQueue = DispatchQueue(label: "hl.mac.live.input")
let src = CGEventSource(stateID: .hidSystemState)

func logErr(_ m: String) { FileHandle.standardError.write(Data(("hl-mac-live: " + m + "\n").utf8)) }

func applyConfig(_ dict: [String: Any]) {
  if let v = dict["scale"] as? NSNumber { cfgScale = max(0.1, min(1.0, v.doubleValue)) }
  if let v = dict["fps"] as? NSNumber { cfgFps = max(1.0, min(60.0, v.doubleValue)) }
  if let v = dict["quality"] as? NSNumber { cfgQuality = normalizeQuality(v.doubleValue) }
}

func normalizeQuality(_ raw: Double) -> Double {
  let q = raw > 1.0 ? raw / 100.0 : raw
  return max(0.3, min(0.95, q))
}

func loadInitialConfig() {
  guard CommandLine.arguments.count > 1,
        let data = Data(base64Encoded: CommandLine.arguments[1]),
        let obj = try? JSONSerialization.jsonObject(with: data),
        let dict = obj as? [String: Any] else { return }
  applyConfig(dict)
}

func encodeJpeg(_ image: CGImage, quality: Double) -> Data? {
  let mutable = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(mutable, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
  CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
  guard CGImageDestinationFinalize(dest) else { return nil }
  return mutable as Data
}

func scaledImage(_ full: CGImage, targetW: Int, targetH: Int) -> CGImage? {
  if full.width == targetW && full.height == targetH { return full }
  guard let ctx = CGContext(data: nil, width: targetW, height: targetH, bitsPerComponent: 8,
                            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
  ctx.interpolationQuality = .medium
  ctx.draw(full, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
  return ctx.makeImage()
}

func pixelToImage(_ pb: CVPixelBuffer) -> CGImage? {
  CVPixelBufferLockBaseAddress(pb, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
  let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
  let ctx = CGContext(data: base, width: w, height: h, bitsPerComponent: 8,
                      bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: CGColorSpaceCreateDeviceRGB(),
                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
  return ctx?.makeImage()
}

/// 发一帧 HLFR。jpeg=nil 时发空数据元信息帧，只更新光标（静止屏幕下指针仍能流畅移动）。
func emitFrame(jpeg: Data?) {
  let outW = max(2, Int((Double(screenW) * cfgScale).rounded()))
  let outH = max(2, Int((Double(screenH) * cfgScale).rounded()))
  let scale = Double(outW) / Double(max(1, screenW))
  let loc = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)
  let header: [String: Any] = [
    "seq": frameSeq,
    "width": outW,
    "height": outH,
    "virtualOffset": [0, 0],
    "scale": scale,
    "mime": "image/jpeg",
    "cursor": [Int(loc.x.rounded()), Int(loc.y.rounded())],
    "capturedAt": ISO8601DateFormatter().string(from: Date()),
  ]
  frameSeq += 1
  let headerData = (try? JSONSerialization.data(withJSONObject: header)) ?? Data("{}".utf8)
  var out = Data()
  out.append(contentsOf: Array("HLFR".utf8))
  var hl = UInt32(headerData.count).littleEndian
  withUnsafeBytes(of: &hl) { out.append(contentsOf: $0) }
  out.append(headerData)
  let jlen = jpeg?.count ?? 0
  var jl = UInt32(jlen).littleEndian
  withUnsafeBytes(of: &jl) { out.append(contentsOf: $0) }
  if let jpeg, jlen > 0 { out.append(jpeg) }
  emitLock.lock()
  stdoutHandle.write(out)
  emitLock.unlock()
}

final class LiveOutput: NSObject, SCStreamOutput {
  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, let pb = sb.imageBuffer, let img = pixelToImage(pb) else { return }
    let now = Date().timeIntervalSince1970
    let interval = 1.0 / max(1.0, cfgFps)
    if lastEmitAt > 0 && now - lastEmitAt < interval * 0.85 { return }
    let targetW = max(2, Int((Double(screenW) * cfgScale).rounded()))
    let targetH = max(2, Int((Double(screenH) * cfgScale).rounded()))
    guard let scaled = scaledImage(img, targetW: targetW, targetH: targetH) else { return }
    guard let jpeg = encodeJpeg(scaled, quality: cfgQuality) else { return }
    emitFrame(jpeg: jpeg)
    lastEmitAt = now
    hasSentFrame = true
  }
}

// 顶层强引用必须一直存活，否则 SCStream 会被提前释放，画面停在基线帧。
var retainedStream: SCStream?
var retainedOutput: LiveOutput?

func startCapture() {
  SCShareableContent.getWithCompletionHandler { content, error in
    guard let content, error == nil, let display = content.displays.first else {
      logErr("无法枚举显示器（需要屏幕录制权限）: " + (error?.localizedDescription ?? "无")); exit(2)
    }
    screenW = max(1, Int(display.width))
    screenH = max(1, Int(display.height))
    let config = SCStreamConfiguration()
    config.width = screenW
    config.height = screenH
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    config.queueDepth = 3
    config.showsCursor = false
    config.captureResolution = .nominal
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    let output = LiveOutput()
    do {
      try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "hl.mac.live.cap"))
    } catch {
      logErr("添加输出失败: " + error.localizedDescription); exit(3)
    }
    retainedOutput = output
    retainedStream = stream
    // 基线帧：ScreenCaptureKit 在静止屏幕时不一定马上推帧，先抓一张保证面板立刻有画面。
    if let base = CGDisplayCreateImage(CGMainDisplayID()) {
      let targetW = max(2, Int((Double(screenW) * cfgScale).rounded()))
      let targetH = max(2, Int((Double(screenH) * cfgScale).rounded()))
      if let scaled = scaledImage(base, targetW: targetW, targetH: targetH),
         let jpeg = encodeJpeg(scaled, quality: cfgQuality) {
        emitFrame(jpeg: jpeg)
        lastEmitAt = Date().timeIntervalSince1970
        hasSentFrame = true
      }
    }
    stream.startCapture { err in
      if let err { logErr("流启动失败: " + err.localizedDescription); exit(3) }
      logErr("采集就绪 " + String(screenW) + "x" + String(screenH))
    }
    // 60Hz 心跳：静止屏幕时按目标 fps 推空数据元信息帧更新光标。
    DispatchQueue.main.async {
      Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { _ in
        guard hasSentFrame else { return }
        let now = Date().timeIntervalSince1970
        let interval = 1.0 / max(1.0, cfgFps)
        if now - lastEmitAt >= interval * 0.9 {
          emitFrame(jpeg: nil)
          lastEmitAt = now
        }
      }
    }
  }
}

// MARK: - 输入（stdin 行协议）

func postEvent(_ ev: CGEvent?) {
  guard let ev else { return }
  ev.setIntegerValueField(.eventSourceUserData, value: USER_TAG)
  ev.post(tap: .cghidEventTap)
}

let keycodes: [String: UInt16] = [
  "a":0,"b":11,"c":8,"d":2,"e":14,"f":3,"g":5,"h":4,"i":34,"j":38,"k":40,"l":37,"m":46,
  "n":45,"o":31,"p":35,"q":12,"r":15,"s":1,"t":17,"u":32,"v":9,"w":13,"x":7,"y":16,"z":6,
  "0":29,"1":18,"2":19,"3":20,"4":21,"5":23,"6":22,"7":26,"8":28,"9":25,
  "minus":27,"equal":24,"bracketleft":33,"bracketright":30,"backslash":42,
  "semicolon":41,"quote":39,"comma":43,"period":47,"slash":44,"backquote":50,
  "enter":36,"return":36,"tab":48,"space":49,"delete":51,"backspace":51,
  "esc":53,"escape":53,"capslock":57,"insert":114,"contextmenu":110,
  "cmd":55,"command":55,"meta":55,"super":55,"win":55,"shift":56,"alt":58,"option":58,"ctrl":59,"control":59,
  "rightshift":60,"rightalt":61,"rightoption":61,"rightcmd":54,
  "up":126,"down":125,"left":123,"right":124,"home":115,"end":119,"pageup":116,"pagedown":121,
  "f1":122,"f2":120,"f3":99,"f4":118,"f5":96,"f6":97,"f7":98,"f8":100,"f9":101,"f10":109,"f11":103,"f12":111,
  "f13":105,"f14":107,"f15":113,"f16":106,"f17":64,"f18":79,"f19":80,"f20":90,
  "numpad0":82,"numpad1":83,"numpad2":84,"numpad3":85,"numpad4":86,"numpad5":87,"numpad6":88,"numpad7":89,"numpad8":91,"numpad9":92,
  "numpadenter":76,"multiply":67,"add":69,"subtract":78,"decimal":65,"divide":75,
  "printscreen":105,"pause":113,"numlock":71,"scrolllock":107,
]

func normMod(_ name: String) -> String {
  switch name {
  case "super", "command", "meta", "win", "rightcmd": return "cmd"
  case "control", "rightctrl": return "ctrl"
  case "option", "rightoption", "rightalt": return "alt"
  case "rightshift", "shift": return "shift"
  default: return name
  }
}
func isModifier(_ name: String) -> Bool {
  ["cmd", "command", "meta", "super", "win", "rightcmd", "shift", "rightshift", "ctrl", "control", "alt", "option", "rightalt", "rightoption"].contains(name)
}
func flagFor(_ mod: String) -> CGEventFlags {
  switch normMod(mod) {
  case "cmd": return .maskCommand
  case "ctrl": return .maskControl
  case "alt": return .maskAlternate
  case "shift": return .maskShift
  default: return []
  }
}
func heldFlags() -> CGEventFlags {
  var f: CGEventFlags = []
  for m in heldModifiers { f.formUnion(flagFor(m)) }
  return f
}
func postKeyCode(_ kc: UInt16, down: Bool, flags: CGEventFlags = []) {
  guard let ev = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: down) else { return }
  ev.flags = flags.isEmpty ? heldFlags() : flags
  postEvent(ev)
}
func handleKey(_ name: String, down: Bool) {
  let lower = name.lowercased()
  guard let kc = keycodes[lower] else { return }
  if isModifier(lower) {
    let mod = normMod(lower)
    if down { heldModifiers.insert(mod) } else { heldModifiers.remove(mod) }
    postKeyCode(kc, down: down, flags: flagFor(mod))
    return
  }
  postKeyCode(kc, down: down)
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
func inputMethodActive() -> Bool {
  guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return false }
  guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return false }
  let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
  let lower = id.lowercased()
  return !(lower.contains("keylayout") || lower.hasSuffix(".abc") || lower.hasSuffix(".us"))
}
func pasteText(_ text: String) {
  let snapshot = snapshotClipboard()
  let pb = NSPasteboard.general
  pb.clearContents()
  guard pb.setString(text, forType: .string) else { return }
  usleep(20_000)
  postKeyCode(55, down: true, flags: .maskCommand)
  usleep(35_000)
  postKeyCode(9, down: true, flags: .maskCommand)
  usleep(35_000)
  postKeyCode(9, down: false, flags: .maskCommand)
  usleep(35_000)
  postKeyCode(55, down: false, flags: [])
  usleep(180_000)
  restoreClipboard(snapshot)
}
func unicodeType(_ text: String) {
  let units = Array(text.utf16)
  var offset = 0
  while offset < units.count {
    let chunk = Array(units[offset..<min(offset + 20, units.count)])
    if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
      ev.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
      postEvent(ev)
    }
    if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) { postEvent(ev) }
    offset += chunk.count
  }
}
func handleText(_ text: String) {
  guard !text.isEmpty else { return }
  let needsPaste = text.unicodeScalars.contains { $0.value > 0x7f } || inputMethodActive()
  if needsPaste { pasteText(text) } else { unicodeType(text) }
}

func mouseButton(_ name: String) -> CGMouseButton {
  switch name { case "right": return .right; case "middle": return .center; default: return .left }
}
func postMouseMove(_ x: Int, _ y: Int) {
  postEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved,
                    mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
}
func postMouse(_ action: String, _ button: String, _ x: Int, _ y: Int) {
  let btn = mouseButton(button)
  let down = action == "down"
  let type: CGEventType = down
    ? (btn == .left ? .leftMouseDown : (btn == .right ? .rightMouseDown : .otherMouseDown))
    : (btn == .left ? .leftMouseUp : (btn == .right ? .rightMouseUp : .otherMouseUp))
  let ev = CGEvent(mouseEventSource: src, mouseType: type,
                   mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: btn)
  ev?.setIntegerValueField(.mouseEventClickState, value: 1)
  postEvent(ev)
}
func postWheel(_ x: Int, _ y: Int, _ dx: Int, _ dy: Int) {
  let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
                   wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
  ev?.location = CGPoint(x: x, y: y)
  postEvent(ev)
}

func handleLine(_ line: String) {
  let parts = line.split(separator: " ").map(String.init)
  guard let cmd = parts.first else { return }
  switch cmd {
  case "config":
    if parts.count >= 4 {
      if let s = Double(parts[1]) { cfgScale = max(0.1, min(1.0, s)) }
      if let f = Double(parts[2]) { cfgFps = max(1.0, min(60.0, f)) }
      if let q = Double(parts[3]) { cfgQuality = normalizeQuality(q) }
    }
  case "stop":
    exit(0)
  case "move":
    if parts.count >= 3, let x = Int(parts[1]), let y = Int(parts[2]) { postMouseMove(x, y) }
  case "down", "up":
    if parts.count >= 4, let x = Int(parts[2]), let y = Int(parts[3]) { postMouse(cmd, parts[1], x, y) }
  case "wheel":
    if parts.count >= 5, let x = Int(parts[1]), let y = Int(parts[2]),
       let dx = Int(parts[3]), let dy = Int(parts[4]) { postWheel(x, y, dx, dy) }
  case "keydown":
    if parts.count >= 2 { handleKey(parts[1], down: true) }
  case "keyup":
    if parts.count >= 2 { handleKey(parts[1], down: false) }
  case "text":
    if parts.count >= 2, let data = Data(base64Encoded: parts[1]),
       let text = String(data: data, encoding: .utf8) { handleText(text) }
  case "clipboard":
    if parts.count >= 2, let data = Data(base64Encoded: parts[1]),
       let text = String(data: data, encoding: .utf8) {
      let pb = NSPasteboard.general
      pb.clearContents()
      pb.setString(text, forType: .string)
    }
  default: break
  }
}

loadInitialConfig()
DispatchQueue.global(qos: .userInteractive).async {
  while let line = readLine(strippingNewline: true) {
    if line == "stop" { exit(0) }
    inputQueue.sync { handleLine(line) }
  }
}
startCapture()
RunLoop.main.run()
`;
