// macOS Vision フレームワークを使ったローカル画像認識ツール
// 使い方:
//   vision recognize <画像パス>   → JSON（バーコード・文字・画像分類）を標準出力
//   vision cutout <画像> <x> <y> <w> <h> <出力png>  → 切り抜き＋背景除去（素材作成用）
import Foundation
import Vision
import CoreImage
import AppKit

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(1)
}

func loadCG(_ path: String) -> CGImage {
  guard let img = NSImage(contentsOfFile: path),
        let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("画像を読み込めません: \(path)") }
  return cg
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: vision recognize <image> | cutout <image> x y w h out") }

if args[1] == "recognize" {
  let cg = loadCG(args[2])
  let W = Double(cg.width), H = Double(cg.height)

  // 1枚の画像を「全体」＋「重なりのある4分割」で認識し、結果をまとめる。
  // （複数の食材が写った写真で、小さいラベルの取りこぼしを減らすため）
  var regions: [CGRect] = [CGRect(x: 0, y: 0, width: 1, height: 1)]
  if cg.width >= 800 || cg.height >= 800 {
    for (x, y) in [(0.0, 0.0), (0.4, 0.0), (0.0, 0.4), (0.4, 0.4)] { regions.append(CGRect(x: x, y: y, width: 0.6, height: 0.6)) }
  }

  var barcodes: [[String: Any]] = []
  var seen = Set<String>()
  var texts: [(text: String, conf: Double, box: CGRect)] = []
  var labels: [[String: Any]] = []

  for (ri, r) in regions.enumerated() {
    // r は左上原点の正規化座標
    let px = CGRect(x: r.minX * W, y: r.minY * H, width: r.width * W, height: r.height * H).integral
    guard let part = cg.cropping(to: px) else { continue }
    let handler = VNImageRequestHandler(cgImage: part, options: [:])
    let barcodeReq = VNDetectBarcodesRequest()
    barcodeReq.symbologies = [.ean13, .ean8, .upce, .code128, .qr]
    let textReq = VNRecognizeTextRequest()
    textReq.recognitionLevel = .accurate
    textReq.recognitionLanguages = ["ja-JP", "en-US"]
    textReq.usesLanguageCorrection = false
    var reqs: [VNRequest] = [barcodeReq, textReq]
    let classReq = VNClassifyImageRequest()
    if ri == 0 { reqs.append(classReq) }
    do { try handler.perform(reqs) } catch { fail("認識に失敗: \(error)") }

    // 部分画像内の座標（左下原点）→ 全体の左上原点座標
    func toGlobal(_ b: CGRect) -> CGRect {
      return CGRect(x: r.minX + b.minX * r.width, y: r.minY + (1 - b.maxY) * r.height, width: b.width * r.width, height: b.height * r.height)
    }
    for o in barcodeReq.results ?? [] {
      guard let v = o.payloadStringValue, !seen.contains(v) else { continue }
      seen.insert(v)
      let g = toGlobal(o.boundingBox)
      barcodes.append(["value": v, "symbology": o.symbology.rawValue, "box": ["x": g.minX, "y": g.minY, "w": g.width, "h": g.height]])
    }
    for o in textReq.results ?? [] {
      guard let c = o.topCandidates(1).first else { continue }
      let g = toGlobal(o.boundingBox)
      // 同じ文字がほぼ同じ場所で既に見つかっていれば追加しない
      let dup = texts.contains { t in
        let inter = t.box.intersection(g)
        return !inter.isNull && (t.text.contains(c.string) || c.string.contains(t.text)) && inter.width * inter.height > 0.3 * min(g.width * g.height, t.box.width * t.box.height)
      }
      if !dup { texts.append((c.string, Double(c.confidence), g)) }
    }
    if ri == 0 {
      for o in (classReq.results ?? []) where o.confidence >= 0.1 {
        labels.append(["label": o.identifier, "confidence": Double(o.confidence)])
      }
    }
  }
  labels.sort { ($0["confidence"] as! Double) > ($1["confidence"] as! Double) }
  let textOut = texts.map { ["text": $0.text, "confidence": $0.conf, "box": ["x": $0.box.minX, "y": $0.box.minY, "w": $0.box.width, "h": $0.box.height]] as [String: Any] }
  let out: [String: Any] = ["width": cg.width, "height": cg.height, "barcodes": barcodes, "texts": textOut, "labels": Array(labels.prefix(15))]
  let data = try! JSONSerialization.data(withJSONObject: out, options: [])
  FileHandle.standardOutput.write(data)
} else if args[1] == "cutout" && args.count >= 8 {
  let cg = loadCG(args[2])
  let x = Int(args[3])!, y = Int(args[4])!, w = Int(args[5])!, h = Int(args[6])!
  guard let crop = cg.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else { fail("crop failed") }
  let req = VNGenerateForegroundInstanceMaskRequest()
  let handler = VNImageRequestHandler(cgImage: crop, options: [:])
  try! handler.perform([req])
  let ci: CIImage
  if let res = req.results?.first, let buf = try? res.generateMaskedImage(ofInstances: res.allInstances, from: handler, croppedToInstancesExtent: false) {
    ci = CIImage(cvPixelBuffer: buf)
  } else {
    ci = CIImage(cgImage: crop)
  }
  let ctx = CIContext()
  let rep = NSBitmapImageRep(cgImage: ctx.createCGImage(ci, from: ci.extent)!)
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[7]))
} else { fail("unknown command") }
