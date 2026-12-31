import CoreGraphics
import Vision

struct DetectedFace {
  let box: CGRect        // 0〜1 の割合、左上原点
  let width: Double      // 縮小画像の上での顔の幅（px）
  let quality: Double?   // 写りの良さ（0〜1）
  let transform: CGAffineTransform  // 画像の px → 112×112（どちらも左上原点）
}

enum FaceDetector {
  // これより小さい顔は、数字があてにならないので使わない
  static let minFaceWidth = 40.0

  // 顔の5つの点を合わせる先（SFace の決まり。112×112、左上原点）
  // 左の目、右の目、鼻先、左の口の端、右の口の端。左右は「画像で左に写るか右に写るか」
  static let template: [CGPoint] = [
    CGPoint(x: 38.2946, y: 51.6963),
    CGPoint(x: 73.5318, y: 51.5014),
    CGPoint(x: 56.0252, y: 71.7366),
    CGPoint(x: 41.5493, y: 92.3655),
    CGPoint(x: 70.7299, y: 92.2041)
  ]

  // skipped: 見つかったが使わなかった顔の数（小さすぎる・目印が取れない）
  static func detect(in image: CGImage) throws -> (faces: [DetectedFace], skipped: Int) {
    let handler = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])

    let landmarks = VNDetectFaceLandmarksRequest()
    prepare(landmarks, revision: 3)
    try handler.perform([landmarks])
    let observations = landmarks.results ?? []
    if observations.isEmpty { return ([], 0) }

    // 写りの良さは、上で見つけた顔についてだけ調べる
    let qualityRequest = VNDetectFaceCaptureQualityRequest()
    prepare(qualityRequest, revision: 2)
    qualityRequest.inputFaceObservations = observations
    // 写りの良さが取れなくても、顔そのものは使う
    try? handler.perform([qualityRequest])
    let qualities = qualityRequest.results ?? []

    let size = CGSize(width: image.width, height: image.height)
    var faces: [DetectedFace] = []
    for observation in observations {
      let bounds = observation.boundingBox
      let width = Double(bounds.width * size.width)
      guard width >= minFaceWidth,
        let points = fivePoints(of: observation, imageSize: size),
        let transform = similarityTransform(from: points, to: template)
      else { continue }

      faces.append(DetectedFace(
        // Vision は左下原点なので、左上原点に直す
        box: CGRect(x: bounds.minX, y: 1 - bounds.maxY, width: bounds.width, height: bounds.height),
        width: width,
        quality: quality(for: observation, in: qualities),
        transform: transform
      ))
    }
    return (faces, observations.count - faces.count)
  }

  // リビジョンを固定する。指定しないと、ビルドに使う iOS SDK によって結果が変わるため
  private static func prepare(_ request: VNRequest, revision: Int) {
    if type(of: request).supportedRevisions.contains(revision) {
      request.revision = revision
    }
    #if targetEnvironment(simulator)
    request.usesCPUOnly = true
    #endif
  }

  private static func quality(for face: VNFaceObservation, in results: [VNFaceObservation]) -> Double? {
    let match = results.first { $0.uuid == face.uuid }
      ?? results.max { overlap($0.boundingBox, face.boundingBox) < overlap($1.boundingBox, face.boundingBox) }
    guard let match, overlap(match.boundingBox, face.boundingBox) > 0.5, let value = match.faceCaptureQuality else {
      return nil
    }
    return Double(value)
  }

  private static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
    let common = a.intersection(b)
    if common.isNull { return 0 }
    let shared = common.width * common.height
    let total = a.width * a.height + b.width * b.height - shared
    return total > 0 ? shared / total : 0
  }

  // 目の中心・鼻先・口の端（左上原点の px）。順番は template と同じ
  private static func fivePoints(of face: VNFaceObservation, imageSize: CGSize) -> [CGPoint]? {
    guard let marks = face.landmarks else { return nil }
    func points(_ region: VNFaceLandmarkRegion2D?) -> [CGPoint] {
      guard let region else { return [] }
      return region.pointsInImage(imageSize: imageSize).map { CGPoint(x: $0.x, y: imageSize.height - $0.y) }
    }

    let nose = points(marks.noseCrest).isEmpty ? points(marks.nose) : points(marks.noseCrest)
    let lips = points(marks.outerLips)
    guard let eyeA = center(points(marks.leftEye)),
      let eyeB = center(points(marks.rightEye)),
      let mouth = center(lips),
      !nose.isEmpty
    else { return nil }

    // 顔の「下」は、両目の中心から口へ向かう向き。それを基準にした「右」で左右を決める。
    // 傾いた顔や逆さの顔でも、起こした時の左右になる（Vision の left / right の名前は使わない）
    let eyes = CGPoint(x: (eyeA.x + eyeB.x) / 2, y: (eyeA.y + eyeB.y) / 2)
    let down = CGPoint(x: mouth.x - eyes.x, y: mouth.y - eyes.y)
    guard hypot(down.x, down.y) > 1 else { return nil }
    func rightness(_ p: CGPoint) -> CGFloat { return p.x * down.y - p.y * down.x }
    func lowness(_ p: CGPoint) -> CGFloat { return p.x * down.x + p.y * down.y }

    guard let noseTip = nose.max(by: { lowness($0) < lowness($1) }),
      let mouthLeft = lips.min(by: { rightness($0) < rightness($1) }),
      let mouthRight = lips.max(by: { rightness($0) < rightness($1) })
    else { return nil }

    let isALeft = rightness(eyeA) <= rightness(eyeB)
    return [isALeft ? eyeA : eyeB, isALeft ? eyeB : eyeA, noseTip, mouthLeft, mouthRight]
  }

  private static func center(_ points: [CGPoint]) -> CGPoint? {
    guard !points.isEmpty else { return nil }
    let n = CGFloat(points.count)
    return CGPoint(x: points.reduce(0) { $0 + $1.x } / n, y: points.reduce(0) { $0 + $1.y } / n)
  }

  // 相似変換（回転・拡大縮小・移動）を最小二乗で求める。
  // 2次元で反転を許さない場合、Umeyama の方法はこの式と同じになる
  static func similarityTransform(from source: [CGPoint], to target: [CGPoint]) -> CGAffineTransform? {
    guard source.count == target.count, let ms = center(source), let mt = center(target) else { return nil }
    var a: CGFloat = 0
    var b: CGFloat = 0
    var variance: CGFloat = 0
    for (s, t) in zip(source, target) {
      let sx = s.x - ms.x
      let sy = s.y - ms.y
      let tx = t.x - mt.x
      let ty = t.y - mt.y
      a += sx * tx + sy * ty
      b += sx * ty - sy * tx
      variance += sx * sx + sy * sy
    }
    guard variance > 0 else { return nil }
    a /= variance
    b /= variance
    guard a * a + b * b > 0 else { return nil }
    return CGAffineTransform(
      a: a, b: b, c: -b, d: a,
      tx: mt.x - (a * ms.x - b * ms.y),
      ty: mt.y - (b * ms.x + a * ms.y)
    )
  }
}
