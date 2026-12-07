// テスト用の「食品ラベル画像」を作るスクリプト（実在のEAN-13規格どおりのバーコードを描画）
// 使い方: swift test/fixtures/make-label.swift <出力.png> <商品名> <期限行> <13桁JAN> [<商品名2> <期限行2> <JAN2>]
import AppKit

let L = ["0001101","0011001","0010011","0111101","0100011","0110001","0101111","0111011","0110111","0001011"]
let G = ["0100111","0110011","0011011","0100001","0011101","0111001","0000101","0010001","0001001","0010111"]
let R = ["1110010","1100110","1101100","1000010","1011100","1001110","1010000","1000100","1001000","1110100"]
let P = ["LLLLLL","LLGLGG","LLGGLG","LLGGGL","LGLLGG","LGGLLG","LGGGLL","LGLGLG","LGLGGL","LGGLGL"]
func ean13(_ s: String) -> String {
  let d = s.compactMap { Int(String($0)) }
  var bits = "101"
  let par = Array(P[d[0]])
  for i in 1...6 { bits += par[i-1] == "L" ? L[d[i]] : G[d[i]] }
  bits += "01010"
  for i in 7...12 { bits += R[d[i]] }
  return bits + "101"
}

let a = CommandLine.arguments
let W = 1400, H = 900
let img = NSImage(size: NSSize(width: W, height: H))
img.lockFocus()
NSColor(calibratedRed: 0.93, green: 0.88, blue: 0.80, alpha: 1).setFill()
NSRect(x: 0, y: 0, width: W, height: H).fill()
func label(x: CGFloat, name: String, date: String, code: String) {
  NSColor.white.setFill()
  NSBezierPath(roundedRect: NSRect(x: x, y: 120, width: 600, height: 660), xRadius: 24, yRadius: 24).fill()
  let big: [NSAttributedString.Key: Any] = [.font: NSFont(name: "HiraginoSans-W7", size: 84)!, .foregroundColor: NSColor.black]
  let mid: [NSAttributedString.Key: Any] = [.font: NSFont(name: "HiraginoSans-W6", size: 44)!, .foregroundColor: NSColor.black]
  name.draw(at: NSPoint(x: x + 40, y: 640), withAttributes: big)
  date.draw(at: NSPoint(x: x + 40, y: 540), withAttributes: mid)
  let bits = Array(ean13(code))
  let m: CGFloat = 4.5
  NSColor.black.setFill()
  for (i, b) in bits.enumerated() where b == "1" {
    NSRect(x: x + 60 + CGFloat(i) * m, y: 220, width: m, height: 260).fill()
  }
  code.draw(at: NSPoint(x: x + 110, y: 160), withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 40, weight: .regular)])
}
label(x: 60, name: a[2], date: a[3], code: a[4])
if a.count >= 8 { label(x: 740, name: a[5], date: a[6], code: a[7]) }
img.unlockFocus()
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: a[1]))
