import PhotosUI
import UIKit

// アプリを離れた時に中身を隠す。JS を待たず、iOS の通知を受けてすぐ動く。
//
// - inactive：一番手前に不透明なウィンドウを出すだけ。何も閉じない
//   （許可の確認やコントロールセンターでも inactive になるため、処理を中断しない）
// - background：共有シート・写真やファイルの選択画面・ActionSheet・Alert を閉じる
// - active：inactive だけだった時はすぐ外す。background から戻った時は、
//   JS がロック画面を描き終えて release() を呼ぶまで外さない
//
// React Native の Modal は閉じない（src/utils/appLock.js に任せる）。
@MainActor
final class PrivacyGuardController: NSObject {
  static let shared = PrivacyGuardController()

  private var owner: UUID?
  private var covers: [PrivacyCoverWindow] = []
  // background に入ってから、ロック画面が出たと JS が伝えてくるまで true
  private var isWaitingForRelease = false

  // MARK: - 開始と終了

  func start(owner: UUID) {
    let isFirst = self.owner == nil
    self.owner = owner
    isWaitingForRelease = false
    if UIApplication.shared.applicationState == .active {
      hideCovers()
    }
    guard isFirst else { return }

    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(willEnterForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
    center.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  func stop(owner: UUID) {
    guard self.owner == owner else { return }
    self.owner = nil
    NotificationCenter.default.removeObserver(self)
    isWaitingForRelease = false
    hideCovers()
  }

  // MARK: - iOS の通知

  @objc private func willResignActive() {
    showCovers()
  }

  @objc private func didEnterBackground() {
    isWaitingForRelease = true
    showCovers()
    closeSystemScreens()
  }

  @objc private func willEnterForeground() {
    showCovers()
  }

  @objc private func didBecomeActive() {
    guard isWaitingForRelease else {
      hideCovers()
      return
    }
    showCovers()
    // 開く途中だった画面は background では閉じられないことがあるので、もう一度閉じる
    closeSystemScreens()
  }

  // MARK: - 目隠しを外す

  func release() {
    finishRelease(attemptsLeft: 40)
  }

  private func finishRelease(attemptsLeft: Int) {
    // 待つ間にまた離れた時は外さない。次に active になった時、JS がもう一度 release() を呼ぶ
    guard isWaitingForRelease, UIApplication.shared.applicationState == .active else { return }

    closeSystemScreens()
    if hasSystemScreens() && attemptsLeft > 0 {
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 50_000_000)
        self.finishRelease(attemptsLeft: attemptsLeft - 1)
      }
      return
    }

    isWaitingForRelease = false
    hideCovers()
  }

  // MARK: - 目隠し

  private func appScenes() -> [UIWindowScene] {
    return UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .filter { $0.session.role == .windowApplication && $0.activationState != .unattached }
  }

  private func showCovers() {
    for scene in appScenes() where !covers.contains(where: { $0.windowScene === scene }) {
      let cover = PrivacyCoverWindow(windowScene: scene)
      // makeKeyAndVisible は使わない。入力先のウィンドウを変えると、ロック画面の入力やキーボードの邪魔になる
      cover.isHidden = false
      covers.append(cover)
    }
  }

  private func hideCovers() {
    let old = covers
    covers = []
    for cover in old {
      cover.isHidden = true
      cover.windowScene = nil
    }
    for scene in appScenes() {
      restoreKeyWindow(in: scene)
    }
  }

  // Alert のウィンドウを片付けた後、入力を受け取るウィンドウがなくなっていたら、アプリ本体に戻す
  private func restoreKeyWindow(in scene: UIWindowScene) {
    if let key = scene.keyWindow, !key.isHidden { return }
    scene.windows.first { isMainWindow($0) && !$0.isHidden }?.makeKey()
  }

  // MARK: - 画面を閉じる

  private func isMainWindow(_ window: UIWindow) -> Bool {
    return !(window is PrivacyCoverWindow) && window.windowLevel == .normal && window.rootViewController != nil
  }

  // React Native の内部のクラスは、名前で見分ける（ヘッダーの場所が変わってもビルドできるように）
  private func isReactModal(_ controller: UIViewController) -> Bool {
    let name = NSStringFromClass(type(of: controller))
    return name == "RCTFabricModalHostViewController" || name == "RCTModalHostViewController"
  }

  private func isReactAlert(_ controller: UIViewController) -> Bool {
    return NSStringFromClass(type(of: controller)) == "RCTAlertController"
  }

  // 閉じる対象のうち一番奥のもの。これを閉じると、その上に重なった画面もまとめて閉じる。
  // アプリ本体のウィンドウでは、React Native の Modal 以外をすべて対象にする。
  // それ以外のウィンドウでは Alert だけを対象にする（開発用メニューなどを閉じないため）
  private func systemScreen(in window: UIWindow) -> UIViewController? {
    guard !window.isHidden, !(window is PrivacyCoverWindow) else { return nil }
    let isMain = isMainWindow(window)
    var current = window.rootViewController?.presentedViewController
    while let controller = current {
      if isReactAlert(controller) || (isMain && !isReactModal(controller)) {
        return controller
      }
      current = controller.presentedViewController
    }
    return nil
  }

  private func hasSystemScreens() -> Bool {
    return appScenes().contains { scene in
      scene.windows.contains { systemScreen(in: $0) != nil }
    }
  }

  private func closeSystemScreens() {
    for scene in appScenes() {
      for window in scene.windows {
        guard let screen = systemScreen(in: window) else { continue }
        close(screen, in: window)
      }
    }
  }

  private func close(_ screen: UIViewController, in window: UIWindow) {
    var screens: [UIViewController] = []
    var current: UIViewController? = screen
    while let controller = current {
      screens.append(controller)
      current = controller.presentedViewController
    }

    let cancellations = screens.compactMap { cancellation(for: $0) }
    let alerts = screens.filter { isReactAlert($0) }
    if !alerts.isEmpty && !isMainWindow(window) {
      // Alert は専用のウィンドウに出ている。中身だけ閉じると、空のウィンドウが残って操作できなくなる
      window.isHidden = true
    }

    (screen.presentingViewController ?? screen).dismiss(animated: false)
    cancellations.forEach { $0() }

    if !alerts.isEmpty {
      // 閉じ終わってから、React Native の片付け（ウィンドウを手放す）を呼ぶ
      Task { @MainActor in
        let hide = NSSelectorFromString("hide")
        for alert in alerts where alert.responds(to: hide) {
          _ = alert.perform(hide)
        }
      }
    }
  }

  // 外から閉じると、iOS は「閉じた」ことを呼び出し元に伝えないことがある。
  // そのままだと JS の処理が終わらず、次に開けなくなる（ファイルの選択画面は「選択中」のエラーになる）ので、
  // 利用者がキャンセルした時と同じことを伝える。戻り値は、閉じた後に呼ぶ処理
  private func cancellation(for controller: UIViewController) -> (() -> Void)? {
    if let share = controller as? UIActivityViewController {
      guard let handler = share.completionWithItemsHandler else { return nil }
      // iOS からも呼ばれて二重にならないよう、先に外しておく
      share.completionWithItemsHandler = nil
      return { handler(nil, false, nil, nil) }
    }
    if let picker = controller as? PHPickerViewController {
      let delegate = picker.delegate
      return { delegate?.picker(picker, didFinishPicking: []) }
    }
    if let picker = controller as? UIDocumentPickerViewController {
      let delegate = picker.delegate
      return { delegate?.documentPickerWasCancelled?(picker) }
    }
    return nil
  }
}

// 一番手前に出す不透明なウィンドウ
final class PrivacyCoverWindow: UIWindow {
  override init(windowScene: UIWindowScene) {
    super.init(windowScene: windowScene)
    frame = windowScene.coordinateSpace.bounds
    // React Native の Alert（alert + 1）と、キーボードのウィンドウ（10000000）より手前にする
    windowLevel = UIWindow.Level(rawValue: 10_000_001)
    let color = UIColor(red: 0x1C / 255.0, green: 0x1C / 255.0, blue: 0x1E / 255.0, alpha: 1)
    backgroundColor = color
    let controller = PrivacyCoverViewController()
    controller.view.backgroundColor = color
    rootViewController = controller
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) は使わない")
  }

  // 入力先（キーウィンドウ）にはならない
  override var canBecomeKey: Bool { return false }
}

private final class PrivacyCoverViewController: UIViewController {
  override var preferredStatusBarStyle: UIStatusBarStyle { return .lightContent }
}
