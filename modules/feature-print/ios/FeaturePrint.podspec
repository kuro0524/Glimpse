Pod::Spec.new do |s|
  s.name           = 'FeaturePrint'
  s.version        = '0.1.0'
  s.summary        = 'Glimpse: on-device image feature prints (Vision) for similar photo detection'
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.author         = 'Glimpse'
  s.homepage       = 'https://github.com/kuro0524/Glimpse'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'Vision', 'ImageIO', 'Accelerate'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
end
