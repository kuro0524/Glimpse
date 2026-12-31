import ExpoModulesCore

public class PrivacyGuardModule: Module {
  // 開発中の再読み込みでは、新しいモジュールができた後に古いモジュールが消えることがある。
  // 古い方の後始末で新しい方を止めないよう、どのモジュールが動かしているかを区別する
  private let owner = UUID()

  public func definition() -> ModuleDefinition {
    Name("PrivacyGuard")

    OnCreate {
      let owner = self.owner
      DispatchQueue.main.async {
        PrivacyGuardController.shared.start(owner: owner)
      }
    }

    OnDestroy {
      let owner = self.owner
      DispatchQueue.main.async {
        PrivacyGuardController.shared.stop(owner: owner)
      }
    }

    // JS がロック画面を描き終えたら呼ぶ
    AsyncFunction("release") { () -> Void in
      MainActor.assumeIsolated {
        PrivacyGuardController.shared.release()
      }
    }.runOnQueue(.main)
  }
}
