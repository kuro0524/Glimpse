import CoreGraphics
import CoreML
import Foundation
import ImageIO

// SFace（OpenCV Zoo、Apache License 2.0）を Core ML に変換したモデル。
// 入力は 112×112 の画像、出力は 128 個の数字。画素値の正規化はモデルの中で行う
final class FaceModel {
  private static let embeddingSize = 128
  // モデルを差し替えたら必ず変える（コンパイル済みのものを作り直すため）
  private static let cacheName = "SFace-1.mlmodelc"

  private var model: MLModel?

  func load() throws {
    if model != nil { return }

    let configuration = MLModelConfiguration()
    #if targetEnvironment(simulator)
    configuration.computeUnits = .cpuOnly
    #endif

    let files = FileManager.default
    let folder = try files
      .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("glimpse-face-print", isDirectory: true)
    let compiled = folder.appendingPathComponent(Self.cacheName, isDirectory: true)

    if files.fileExists(atPath: compiled.path) {
      if let cached = try? MLModel(contentsOf: compiled, configuration: configuration) {
        model = cached
        return
      }
      // 途中で壊れたものは捨てて作り直す
      try? files.removeItem(at: compiled)
    }

    let package = try Self.resource("SFace.mlpackage")
    let temporary = try MLModel.compileModel(at: package)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    try files.moveItem(at: temporary, to: compiled)
    model = try MLModel(contentsOf: compiled, configuration: configuration)
  }

  // 長さ1に正規化した 128 個の数字
  func embedding(of pixels: CVPixelBuffer) throws -> [Float] {
    try load()
    guard let model else { throw FacePrintFailedException("モデルを読み込めません") }
    let input = try MLDictionaryFeatureProvider(dictionary: ["face": MLFeatureValue(pixelBuffer: pixels)])
    let output = try model.prediction(from: input)
    guard let values = output.featureValue(for: "embedding")?.multiArrayValue, values.count == Self.embeddingSize else {
      throw FacePrintFailedException("モデルの出力の形が違います")
    }
    let raw = (0..<values.count).map { values[$0].floatValue }
    let length = raw.reduce(Float(0)) { $0 + $1 * $1 }.squareRoot()
    guard length.isFinite, length > 0 else { throw FacePrintFailedException("モデルの出力が正しくありません") }
    return raw.map { $0 / length }
  }

  // 決まった画像の結果が、変換元のモデルの結果とどれだけ同じか（コサイン類似度）
  func selfTest() throws -> Double {
    struct Expected: Decodable { let normalizedEmbedding: [Float] }
    let json = try Data(contentsOf: Self.resource("selftest_expected.json"))
    let expected = try JSONDecoder().decode(Expected.self, from: json).normalizedEmbedding

    guard let source = CGImageSourceCreateWithURL(try Self.resource("selftest_112.png") as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
      image.width == FaceImage.alignedSize, image.height == FaceImage.alignedSize
    else {
      throw FacePrintFailedException("自己診断の画像を開けません")
    }
    // 本番と同じ道（切り出しの描画）を通す。位置は動かさない
    let actual = try embedding(of: FaceImage.aligned(image, transform: .identity))
    guard actual.count == expected.count else { throw FacePrintFailedException("自己診断の期待値の長さが違います") }
    let expectedLength = expected.reduce(Float(0)) { $0 + $1 * $1 }.squareRoot()
    let dot = zip(actual, expected).reduce(Float(0)) { $0 + $1.0 * $1.1 }
    return Double(dot / expectedLength)
  }

  private static func resource(_ name: String) throws -> URL {
    for bundle in [Bundle.main, Bundle(for: FaceModel.self)] {
      guard let base = bundle.resourceURL else { continue }
      let url = base.appendingPathComponent("FacePrintResources", isDirectory: true).appendingPathComponent(name)
      if FileManager.default.fileExists(atPath: url.path) { return url }
    }
    throw FacePrintFailedException("アプリの中に \(name) がありません")
  }
}
