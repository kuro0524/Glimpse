import ExpoModulesCore

// 人物ごとの検出用。写真から顔を見つけ、顔ごとに 128 個の数字（埋め込み）を作る。
// 通信はしない。すべて端末の中で処理する。
//
// メモリを増やさないための決まり（modules/feature-print と同じ）
// - 元画像は丸ごと読み込まず、ImageIO で縮小画像だけを作る
// - 処理は専用の直列キューで1枚ずつ。1枚ごとに autoreleasepool で一時的なメモリを手放す

internal final class FacePrintFailedException: GenericException<String> {
  override var reason: String { "顔を調べられませんでした: \(param)" }
}

public class FacePrintModule: Module {
  private let queue = DispatchQueue(label: "glimpse.faceprint", qos: .utility)

  // queue の上でだけ触る。モデルの読み込みは最初の1回だけ
  private let model = FaceModel()

  public func definition() -> ModuleDefinition {
    Name("FacePrint")

    AsyncFunction("selfTest") { () -> [String: Double] in
      return try autoreleasepool {
        let start = Date()
        try self.model.load()
        let loadMs = Date().timeIntervalSince(start) * 1000
        return ["similarity": try self.model.selfTest(), "modelLoadMs": loadMs]
      }
    }.runOnQueue(queue)

    AsyncFunction("detectFaces") { (path: String) -> [String: Any] in
      return try autoreleasepool {
        let start = Date()
        let image = try FaceImage.downsampled(path: path)
        let found = try FaceDetector.detect(in: image)
        var faces: [[String: Any]] = []
        for face in found.faces {
          let pixels = try FaceImage.aligned(image, transform: face.transform)
          let embedding = try self.model.embedding(of: pixels)
          var item: [String: Any] = [
            "box": [Double(face.box.minX), Double(face.box.minY), Double(face.box.width), Double(face.box.height)],
            "faceWidth": face.width,
            "embedding": embedding.map { Double($0) }
          ]
          if let quality = face.quality {
            item["quality"] = quality
          }
          faces.append(item)
        }
        return [
          "faces": faces,
          "skipped": found.skipped,
          "ms": Date().timeIntervalSince(start) * 1000
        ]
      }
    }.runOnQueue(queue)

    // 確認用の画面に出す顔の切り抜き（JPEG の base64）
    AsyncFunction("cropFace") { (path: String, box: [Double], size: Int) -> String in
      return try autoreleasepool {
        guard box.count == 4 else { throw FacePrintFailedException("枠の指定が正しくありません") }
        let image = try FaceImage.downsampled(path: path)
        let rect = CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
        return try FaceImage.thumbnail(image, box: rect, size: max(32, min(size, 512))).base64EncodedString()
      }
    }.runOnQueue(queue)
  }
}
