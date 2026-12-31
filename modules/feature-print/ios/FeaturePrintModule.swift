import ExpoModulesCore
import Vision
import ImageIO
import Accelerate

// 似た写真の検出用。写真から Vision の特徴量（feature print）を作り、2つの特徴量の距離を返す。
// 通信はしない。すべて端末の中で処理する。
//
// メモリを増やさないための決まり
// - 元画像は丸ごと読み込まない。ImageIO で長辺 maxPixelSize の縮小画像だけを作って判定する
// - 処理は専用の直列キューで1枚ずつ。JS から続けて呼ばれても同時には走らない
// - 1枚ごとに autoreleasepool で一時的なメモリを手放す

internal final class FeaturePrintFailedException: GenericException<String> {
  override var reason: String { "特徴量を作れませんでした: \(param)" }
}

internal final class FeaturePrintLengthMismatchException: GenericException<(Int, Int)> {
  override var reason: String { "特徴量の長さが違うため比べられません (\(param.0) / \(param.1))。リビジョンが違う可能性があります" }
}

public class FeaturePrintModule: Module {
  private let queue = DispatchQueue(label: "glimpse.featureprint", qos: .utility)

  // まとめて比べるために JS から少しずつ受け取る特徴量（float32 を dim 個ずつ並べたもの）。
  // queue の上でだけ触る。比べ終わったらすぐ手放す
  private var indexData = Data()
  private var indexDim = 0

  public func definition() -> ModuleDefinition {
    Name("FeaturePrint")

    // この端末で新しく作る特徴量のリビジョン。保存済みの特徴量とリビジョンが違うものは比べられない。
    // 実際の計算（featurePrint）と必ず同じ値になるよう、どちらも featurePrintRevision を使う
    Function("getCurrentRevision") { () -> Int in
      return Self.featurePrintRevision
    }

    // 画像のパス（file:// でも絶対パスでもよい）から特徴量を作る。
    // 戻り値は float32 の並び（JS では Uint8Array）。リビジョンは getCurrentRevision と同じ
    // （Data は戻り値に直接返した時だけ Uint8Array になることが文書で保証されているので、辞書には入れない）
    AsyncFunction("generate") { (path: String, maxPixelSize: Int) -> Data in
      return try autoreleasepool {
        let observation = try Self.featurePrint(path: path, maxPixelSize: maxPixelSize)
        let floats = try Self.floats(of: observation)
        return floats.withUnsafeBufferPointer { Data(buffer: $0) }
      }
    }.runOnQueue(queue)

    // generate が返した特徴量2つのユークリッド距離（小さいほど似ている）
    AsyncFunction("distance") { (a: Data, b: Data) -> Double in
      return try Self.distance(a, b)
    }

    // ── まとめて比べる ────────────────────────────────────────────────────
    // JS は SQLite から少しずつ読んで indexAppend で渡す（JS 側に全部を一度に持たない）。
    // 最後に indexFindNeighbors で、各写真について距離 maxDistance 以下の近いもの k 個までを返す。
    AsyncFunction("indexReset") { (dim: Int) in
      self.indexData = Data()
      self.indexDim = dim
    }.runOnQueue(queue)

    AsyncFunction("indexAppend") { (chunk: Data) in
      self.indexData.append(chunk)
    }.runOnQueue(queue)

    // 戻り値は [Int32 a, Int32 b, Float32 距離] の並び（a < b は追加した順の番号）
    AsyncFunction("indexFindNeighbors") { (maxDistance: Double, k: Int) -> Data in
      defer { self.indexData = Data() }
      return try autoreleasepool {
        try Self.findNeighbors(self.indexData, dim: self.indexDim, maxDistance: Float(maxDistance), k: max(1, k))
      }
    }.runOnQueue(queue)

    // ── iCloud バックアップからの除外 ─────────────────────────────────────
    // 写真フォルダやデータベースを iPhone のバックアップに入れないようにする。
    // フォルダに付けるとその中身（後から増えたファイルも）まとめて除外される。
    // ファイルを作り直すと消えることがあるので、アプリ起動のたびに付け直す。
    // 戻り値: { パス: 除外されているか }。存在しないパスは false
    AsyncFunction("excludeFromBackup") { (paths: [String]) -> [String: Bool] in
      var results: [String: Bool] = [:]
      for path in paths {
        var url = Self.url(from: path)
        guard FileManager.default.fileExists(atPath: url.path) else {
          results[path] = false
          continue
        }
        do {
          var values = URLResourceValues()
          values.isExcludedFromBackup = true
          try url.setResourceValues(values)
          url.removeAllCachedResourceValues()
          results[path] = try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup ?? false
        } catch {
          results[path] = false
        }
      }
      return results
    }

    // 確認用：除外の設定が付いているかだけを読む（設定は変えない）
    AsyncFunction("isExcludedFromBackup") { (paths: [String]) -> [String: Bool] in
      var results: [String: Bool] = [:]
      for path in paths {
        var url = Self.url(from: path)
        url.removeAllCachedResourceValues()
        results[path] = (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) ?? false
      }
      return results
    }

    // 確認用：2枚の画像について、Vision の computeDistance と上の distance が同じ値になるかを返す
    AsyncFunction("verifyDistance") { (pathA: String, pathB: String, maxPixelSize: Int) -> [String: Double] in
      return try autoreleasepool {
        let oa = try Self.featurePrint(path: pathA, maxPixelSize: maxPixelSize)
        let ob = try Self.featurePrint(path: pathB, maxPixelSize: maxPixelSize)
        var vision: Float = 0
        try oa.computeDistance(&vision, to: ob)
        let da = try Self.floats(of: oa).withUnsafeBufferPointer { Data(buffer: $0) }
        let db = try Self.floats(of: ob).withUnsafeBufferPointer { Data(buffer: $0) }
        return ["vision": Double(vision), "ours": try Self.distance(da, db)] as [String: Double]
      }
    }.runOnQueue(queue)
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  // 特徴量のリビジョン（iOS 17 以降は 2：768次元・正規化済み、iOS 16 以前は 1：2048次元）。
  // 指定しないと、ビルドに使う iOS SDK の最新のものになる。SDK を上げた時に値が変わると、
  // 全部の写真が計算し直しになり、似た写真のしきい値も合わなくなるので固定する
  private static let featurePrintRevision: Int = {
    if #available(iOS 17.0, *) {
      return VNGenerateImageFeaturePrintRequestRevision2
    }
    return VNGenerateImageFeaturePrintRequestRevision1
  }()

  private static func url(from path: String) -> URL {
    if path.hasPrefix("file://"), let u = URL(string: path) { return u }
    return URL(fileURLWithPath: path)
  }

  // 元画像を丸ごと読まずに、長辺 maxPixelSize の縮小画像を作る（写真の向きも反映する）
  private static func downsampledImage(path: String, maxPixelSize: Int) throws -> CGImage {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url(from: path) as CFURL, sourceOptions) else {
      throw FeaturePrintFailedException("画像を開けません: \(path)")
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: max(64, maxPixelSize),
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      throw FeaturePrintFailedException("縮小画像を作れません: \(path)")
    }
    return image
  }

  private static func featurePrint(path: String, maxPixelSize: Int) throws -> VNFeaturePrintObservation {
    let image = try downsampledImage(path: path, maxPixelSize: maxPixelSize)
    let request = VNGenerateImageFeaturePrintRequest()
    request.revision = featurePrintRevision
    #if targetEnvironment(simulator)
    // シミュレーターでは Neural Engine / GPU が使えず失敗するため CPU に限定する
    request.usesCPUOnly = true
    #endif
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try handler.perform([request])
    guard let observation = request.results?.first as? VNFeaturePrintObservation else {
      throw FeaturePrintFailedException("結果が空です: \(path)")
    }
    return observation
  }

  // 保存・比較しやすいよう、常に float32 の並びにそろえる
  private static func floats(of observation: VNFeaturePrintObservation) throws -> [Float] {
    let data = observation.data
    switch observation.elementType {
    case .float:
      return data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    case .double:
      return data.withUnsafeBytes { $0.bindMemory(to: Double.self).map { Float($0) } }
    default:
      throw FeaturePrintFailedException("未対応の要素の型です")
    }
  }

  // すべての組み合わせの距離を、行列の掛け算（BLAS）でまとめて計算する。
  //   |a - b|^2 = |a|^2 + |b|^2 - 2 a·b
  // 組み合わせは n^2/2 あるが、
  // - 行を blockRows 行ずつに分けて計算するので、一時的なメモリは n に比例する分（最大約8MB）で済む
  // - 結果は各写真の近い k 個だけ残すので、似た写真が多いアルバムでも返す量は n×k 組まで
  private static func findNeighbors(_ data: Data, dim: Int, maxDistance: Float, k: Int) throws -> Data {
    guard dim > 0, data.count % (dim * MemoryLayout<Float>.size) == 0 else {
      throw FeaturePrintFailedException("まとめて比べる特徴量の大きさが合いません")
    }
    let n = data.count / (dim * MemoryLayout<Float>.size)
    if n < 2 { return Data() }
    let maxSq = maxDistance * maxDistance

    // 各写真の近い k 個（距離と相手の番号）。いっぱいになったら一番遠いものと入れ替える
    var topD = [Float](repeating: .infinity, count: n * k)
    var topJ = [Int32](repeating: -1, count: n * k)
    var topCount = [Int](repeating: 0, count: n)
    var topMaxPos = [Int](repeating: 0, count: n)

    func recomputeMax(_ i: Int) {
      let base = i * k
      var pos = 0
      for t in 1..<k where topD[base + t] > topD[base + pos] { pos = t }
      topMaxPos[i] = pos
    }

    func offer(_ i: Int, _ j: Int, _ d: Float) {
      let base = i * k
      if topCount[i] < k {
        topD[base + topCount[i]] = d
        topJ[base + topCount[i]] = Int32(j)
        topCount[i] += 1
        if topCount[i] == k && k > 1 { recomputeMax(i) }
      } else if d < topD[base + topMaxPos[i]] {
        topD[base + topMaxPos[i]] = d
        topJ[base + topMaxPos[i]] = Int32(j)
        if k > 1 { recomputeMax(i) }
      }
    }

    data.withUnsafeBytes { raw in
      let a = raw.bindMemory(to: Float.self).baseAddress!
      var norms = [Float](repeating: 0, count: n)
      for i in 0..<n {
        vDSP_svesq(a + i * dim, 1, &norms[i], vDSP_Length(dim))
      }
      let blockRows = max(1, min(256, 2_000_000 / n))
      var block = [Float](repeating: 0, count: blockRows * n)
      var i0 = 0
      while i0 < n {
        let bm = min(blockRows, n - i0)
        let cols = n - i0  // 自分より後ろ（j >= i0）とだけ比べる
        block.withUnsafeMutableBufferPointer { out in
          cblas_sgemm(
            CblasRowMajor, CblasNoTrans, CblasTrans,
            Int32(bm), Int32(cols), Int32(dim),
            1.0, a + i0 * dim, Int32(dim),
            a + i0 * dim, Int32(dim),
            0.0, out.baseAddress!, Int32(cols)
          )
        }
        for r in 0..<bm {
          let i = i0 + r
          let rowBase = r * cols
          for c in (r + 1)..<cols {
            let j = i0 + c
            let dsq = norms[i] + norms[j] - 2 * block[rowBase + c]
            if dsq <= maxSq {
              let d = max(0, dsq).squareRoot()
              offer(i, j, d)
              offer(j, i, d)
            }
          }
        }
        i0 += bm
      }
    }

    // 重なった組をまとめて、[a, b, 距離] の並びで返す
    var seen = Set<Int64>()
    var words: [UInt32] = []
    words.reserveCapacity(n * k * 3)
    for i in 0..<n {
      for t in 0..<topCount[i] {
        let j = Int(topJ[i * k + t])
        let lo = min(i, j), hi = max(i, j)
        if seen.insert(Int64(lo) * Int64(n) + Int64(hi)).inserted {
          words.append(UInt32(lo))
          words.append(UInt32(hi))
          words.append(topD[i * k + t].bitPattern)
        }
      }
    }
    return words.withUnsafeBufferPointer { Data(buffer: $0) }
  }

  private static func distance(_ a: Data, _ b: Data) throws -> Double {
    let n = a.count / MemoryLayout<Float>.size
    let m = b.count / MemoryLayout<Float>.size
    guard n == m, n > 0 else { throw FeaturePrintLengthMismatchException((n, m)) }
    var sq: Float = 0
    a.withUnsafeBytes { pa in
      b.withUnsafeBytes { pb in
        vDSP_distancesq(
          pa.bindMemory(to: Float.self).baseAddress!, 1,
          pb.bindMemory(to: Float.self).baseAddress!, 1,
          &sq, vDSP_Length(n)
        )
      }
    }
    return Double(sq).squareRoot()
  }
}
