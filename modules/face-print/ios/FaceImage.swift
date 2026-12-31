import CoreVideo
import ImageIO
import UIKit

enum FaceImage {
  static let maxPixelSize = 1600  // 小さい顔も拾うため、似た写真（512px）より大きくする
  static let alignedSize = 112    // モデルの入力の大きさ

  static func url(from path: String) -> URL {
    if path.hasPrefix("file://"), let url = URL(string: path) { return url }
    return URL(fileURLWithPath: path)
  }

  // 元画像を丸ごと読まずに縮小画像を作る（写真の向きも反映する）
  static func downsampled(path: String) throws -> CGImage {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url(from: path) as CFURL, sourceOptions) else {
      throw FacePrintFailedException("画像を開けません")
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      throw FacePrintFailedException("縮小画像を作れません")
    }
    return image
  }

  // transform（画像の px → 112×112 の px。どちらも左上原点）で顔を切り出す
  static func aligned(_ image: CGImage, transform: CGAffineTransform) throws -> CVPixelBuffer {
    var created: CVPixelBuffer?
    let attributes = [
      kCVPixelBufferCGImageCompatibilityKey: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey: true,
      kCVPixelBufferIOSurfacePropertiesKey: [String: Any]()
    ] as [CFString: Any] as CFDictionary
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault, alignedSize, alignedSize, kCVPixelFormatType_32BGRA, attributes, &created
    )
    guard status == kCVReturnSuccess, let buffer = created else {
      throw FacePrintFailedException("画像の入れ物を作れません")
    }

    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }

    // BGRA の並び。Core ML がモデルの入力（RGB）に直す
    let bitmapInfo = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(
        data: CVPixelBufferGetBaseAddress(buffer),
        width: alignedSize,
        height: alignedSize,
        bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
        space: space,
        bitmapInfo: bitmapInfo
      )
    else {
      throw FacePrintFailedException("切り出しの準備ができません")
    }

    let side = CGFloat(alignedSize)
    // 画像の外にはみ出した部分は黒（学習時と同じ）
    context.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: side, height: side))
    context.interpolationQuality = .high

    // Core Graphics は左下原点なので、左上原点に直してから transform をかける
    context.translateBy(x: 0, y: side)
    context.scaleBy(x: 1, y: -1)
    context.concatenate(transform)
    // draw は左下原点の向きで描くので、画像の分だけ上下を戻す
    let height = CGFloat(image.height)
    context.translateBy(x: 0, y: height)
    context.scaleBy(x: 1, y: -1)
    context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(image.width), height: height))
    return buffer
  }

  // 顔の周りを少し広めに、正方形で切り抜く。box は 0〜1 の割合（左上原点）
  static func thumbnail(_ image: CGImage, box: CGRect, size: Int) throws -> Data {
    let width = CGFloat(image.width)
    let height = CGFloat(image.height)
    let side = max(box.width * width, box.height * height) * 1.4
    let square = CGRect(
      x: box.midX * width - side / 2, y: box.midY * height - side / 2, width: side, height: side
    )
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    guard let cropped = image.cropping(to: square.intersection(bounds).integral) else {
      throw FacePrintFailedException("顔を切り抜けません")
    }

    let scale = CGFloat(size) / max(CGFloat(cropped.width), CGFloat(cropped.height))
    let target = CGSize(width: CGFloat(cropped.width) * scale, height: CGFloat(cropped.height) * scale)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let data = UIGraphicsImageRenderer(size: target, format: format).jpegData(withCompressionQuality: 0.8) { _ in
      UIImage(cgImage: cropped).draw(in: CGRect(origin: .zero, size: target))
    }
    return data
  }
}
