// Generated from hl-shot-cache.swift -- resident screenshot cache worker
export const SHOT_CACHE_SWIFT = String.raw`// hl-shot-cache.swift -- 常驻 ScreenCaptureKit 截图缓存器 (macOS 13+).
//
// 职责单一：持续采集屏幕，把最新帧以 PNG/JPEG 原子写入缓存目录，附带元信息。
// 不负责输入注入、不负责视频编码——那些由 computer_* 工具链和 osascript 处理。
//
// argv[1] = 缓存目录
// 输出文件:
//   latest.png / latest.jpg  最新帧（原子替换，reader 永不读到半帧）
//   latest.json              {"width","height","fullWidth","fullHeight","at"}
//     width/height     = 输出图片像素尺寸（缩放后）
//     fullWidth/Height = 虚拟屏原始尺寸（用于坐标换算）
//     at               = Unix 时间戳（秒），用于检测陈旧帧
//
// 退出码: 0 正常 / 2 无屏幕录制权限或无法枚举显示器 / 3 流启动失败

import Foundation
import CoreGraphics
import CoreMedia
import CoreVideo
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit

let cacheDir = CommandLine.arguments.count > 1
  ? CommandLine.arguments[1]
  : NSTemporaryDirectory()
let jpegPath = (cacheDir as NSString).appendingPathComponent("latest.jpg")
let pngPath = (cacheDir as NSString).appendingPathComponent("latest.png")
let metaPath = (cacheDir as NSString).appendingPathComponent("latest.json")

let maxEdge = 1280

func logErr(_ m: String) {
  FileHandle.standardError.write(Data(("hl-shot-cache: " + m + "\n").utf8))
}

/// 把 CGImage 编码为指定格式。
func encode(_ image: CGImage, type: String, quality: Double?) -> Data? {
  let buf = NSMutableData()
  guard let dst = CGImageDestinationCreateWithData(buf, type as CFString, 1, nil) else { return nil }
  var props: [CFString: Any] = [:]
  if let q = quality { props[kCGImageDestinationLossyCompressionQuality] = q }
  CGImageDestinationAddImage(dst, image, props as CFDictionary)
  guard CGImageDestinationFinalize(dst) else { return nil }
  return buf as Data
}

/// 按比例缩放到 maxEdge，返回 (图片, 是否缩放)。
func scaled(_ img: CGImage) -> CGImage {
  let w = img.width, h = img.height
  let longest = max(w, h)
  if longest <= maxEdge { return img }
  let s = Double(maxEdge) / Double(longest)
  let tw = max(2, Int(Double(w) * s))
  let th = max(2, Int(Double(h) * s))
  guard let ctx = CGContext(data: nil, width: tw, height: th, bitsPerComponent: 8,
                            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return img }
  ctx.interpolationQuality = .low
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: tw, height: th))
  return ctx.makeImage() ?? img
}

/// 原子写一份帧 + 元信息（fullW/fullH 为缩放前原始尺寸）。
func writeFrame(_ full: CGImage, fullW: Int, fullH: Int) {
  let out = scaled(full)
  if let data = encode(out, type: UTType.jpeg.identifier, quality: 0.7) {
    let tmp = jpegPath + ".tmp"
    FileManager.default.createFile(atPath: tmp, contents: data)
    try? FileManager.default.removeItem(atPath: jpegPath)
    try? FileManager.default.moveItem(atPath: tmp, toPath: jpegPath)
  }
  if let data = encode(out, type: UTType.png.identifier, quality: nil) {
    let tmp = pngPath + ".tmp"
    FileManager.default.createFile(atPath: tmp, contents: data)
    try? FileManager.default.removeItem(atPath: pngPath)
    try? FileManager.default.moveItem(atPath: tmp, toPath: pngPath)
  }
  let meta = "{\"width\":\(out.width),\"height\":\(out.height),"
    + "\"fullWidth\":\(fullW),\"fullHeight\":\(fullH),"
    + "\"at\":\(Date().timeIntervalSince1970)}"
  try? meta.write(toFile: metaPath, atomically: true, encoding: .utf8)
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

final class ShotOutput: NSObject, SCStreamOutput {
  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer,
              of type: SCStreamOutputType) {
    guard type == .screen, let pb = sb.imageBuffer, let img = pixelToImage(pb) else { return }
    writeFrame(img, fullW: img.width, fullH: img.height)
  }
}

// 顶层强引用必须一直存活：之前 stream 是 start() 闭包里的局部变量，
// 闭包一返回就被释放，ScreenCaptureKit 只推一帧（基线）就静默停更，
// 之后所有截图都读到旧画面，模型会误以为动作没生效。
var retainedStream: SCStream?
var retainedOutput: ShotOutput?

func start() {
  SCShareableContent.getWithCompletionHandler { content, error in
    guard let content = content, error == nil, let display = content.displays.first else {
      logErr("无法枚举显示器（需要屏幕录制权限）: " + (error?.localizedDescription ?? "无"))
      exit(2)
    }
    // 基线帧：SCK 在静止屏幕时不推帧，先抓一帧保证缓存始终可读。
    let fullW = Int(display.width), fullH = Int(display.height)
    if let base = CGDisplayCreateImage(CGMainDisplayID()) {
      writeFrame(base, fullW: fullW, fullH: fullH)
    }
    let config = SCStreamConfiguration()
    config.width = fullW
    config.height = fullH
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
    config.queueDepth = 3
    config.showsCursor = false
    config.captureResolution = .nominal
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    let output = ShotOutput()
    do {
      try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "hl.shot"))
    } catch {
      logErr("添加输出失败: " + error.localizedDescription); exit(3)
    }
    retainedOutput = output
    retainedStream = stream
    stream.startCapture { err in
      if let err = err { logErr("流启动失败: " + err.localizedDescription); exit(3) }
      logErr("采集就绪 " + String(fullW) + "x" + String(fullH))
    }
  }
}

start()
RunLoop.main.run()
`;
