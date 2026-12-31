Pod::Spec.new do |s|
  s.name           = 'FacePrint'
  s.version        = '0.1.0'
  s.summary        = 'Glimpse: on-device face embeddings (Vision + Core ML SFace) for grouping photos by person'
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.author         = 'Glimpse'
  s.homepage       = 'https://github.com/kuro0524/Glimpse'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'Vision', 'CoreML', 'CoreVideo', 'ImageIO', 'UIKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "*.{h,m,swift}"

  # フォルダごと、中身に手を加えずにアプリへ入れる。
  # .mlpackage を直接指定すると、Xcode がモデルとして処理しようとしてビルドが不安定になるため。
  # モデルは最初に使う時に、端末の中でコンパイルする（FaceModel.swift）
  s.resources = 'FacePrintResources'
end
