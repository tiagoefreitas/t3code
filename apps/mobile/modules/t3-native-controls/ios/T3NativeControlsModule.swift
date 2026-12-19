import AVFoundation
import CryptoKit
import ExpoModulesCore
import Photos
import Security
import UIKit
import UniformTypeIdentifiers
import WidgetKit

@ExpoModule("T3NativeControls")
public final class T3NativeControlsModule: Module {
  private let voiceChannels = T3VoiceChannels()
  private let presentationSources = T3PresentationSources()
  private var videoPresentation: T3NativeVideoPresentation?
  private var filePresentation: T3NativeFilePresentation?
  private var imageViewer: T3NativeImageViewer?
  /// The last file preview that closed. Written on main, read synchronously from JS.
  private let filePreviewActivity = NSLock()
  private var finishedFilePreview: String?

  public func definition() -> ModuleDefinition {
    Events("videoPlaybackChange")
    Constants {
      if #available(iOS 26.0, *) {
        return [
          "supportsWorkspaceColumns": NSClassFromString("RNSSplitHostComponentView") != nil,
        ]
      }
      return ["supportsWorkspaceColumns": false]
    }
    View(T3SegmentedControlView.self) {
      ViewName("SegmentedControl")
      Events("onSelectionChange")
      Prop("labels") { (view: T3SegmentedControlView, value: [String]) in view.labels = value }
      Prop("selectedIndex") { (view: T3SegmentedControlView, value: Int) in view.selectedIndex = value }
      Prop("trackColor") { (view: T3SegmentedControlView, value: UIColor) in view.trackColor = value }
      Prop("selectedColor") { (view: T3SegmentedControlView, value: UIColor) in view.selectedColor = value }
      Prop("textColor") { (view: T3SegmentedControlView, value: UIColor) in view.textColor = value }
      Prop("mutedColor") { (view: T3SegmentedControlView, value: UIColor) in view.mutedColor = value }
      Prop("appearance") { (view: T3SegmentedControlView, value: String) in view.appearance = value }
    }

    View(T3SidebarTabBarView.self) {
      ViewName("SidebarTabBar")
      Events("onSelectionChange", "onCompose")
      Prop("tabs") { (view: T3SidebarTabBarView, value: [String]) in view.tabs = value }
      Prop("selectedTab") { (view: T3SidebarTabBarView, value: String) in view.selectedTab = value }
      Prop("selectedColor") { (view: T3SidebarTabBarView, value: UIColor) in view.selectedColor = value }
      Prop("showsCompose") { (view: T3SidebarTabBarView, value: Bool) in view.showsCompose = value }
      Prop("composeLabel") { (view: T3SidebarTabBarView, value: String) in view.composeLabel = value }
      Prop("compact") { (view: T3SidebarTabBarView, value: Bool) in view.compact = value }
      Prop("appearance") { (view: T3SidebarTabBarView, value: String) in view.appearance = value }
    }

    View(T3LayoutMetricsView.self) {
      ViewName("LayoutMetrics")
      Events("onMetricsChange")
    }

    View(T3ScrollEdgeBleedView.self) {
      ViewName("ScrollEdgeBleed")
    }

    // The local build pins one Mac and its public signing key. Never open a helper on a
    // newly paired or remote environment based only on its name or capabilities.
    Function("macVoiceEnvironment") { () -> String? in
      guard self.voiceChannels.identity != nil else { return nil }
      return Bundle.main.object(forInfoDictionaryKey: "T3VoiceHelperEnvironment") as? String
    }
    Function("beginMacVoice") { (challenge: String, key: String, proof: String) -> String? in
      self.voiceChannels.begin(challenge, key, proof)
    }
    Function("sealMacVoice") { (challenge: String, data: Data) -> String? in
      self.voiceChannels.seal(challenge, data)
    }
    Function("openMacVoice") { (challenge: String, packet: String) -> String? in
      self.voiceChannels.open(challenge, packet)
    }
    Function("endMacVoice") { (challenge: String) in
      self.voiceChannels.end(challenge)
    }

    AsyncFunction("generateDpopKey") { T3DpopKeys.generate() }

    AsyncFunction("dpopKeyMatches") { (privateKey: Data, publicKey: Data) in
      try T3DpopKeys.matches(privateKey: privateKey, publicKey: publicKey)
    }

    AsyncFunction("signDpop") { (privateKey: Data, signingInput: Data) in
      try T3DpopKeys.sign(privateKey: privateKey, signingInput: signingInput)
    }

    AsyncFunction("presentVideo") { (url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) in
      try self.presentVideo(
        url: url,
        title: title,
        sourceIdentifier: sourceIdentifier,
        identifier: identifier,
        promise: promise
      )
    }.runOnQueue(.main)

    AsyncFunction("presentFile") { (url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) in
      try self.presentFile(url: url, title: title, sourceIdentifier: sourceIdentifier,
                           identifier: identifier, promise: promise)
    }.runOnQueue(.main)

    // A nil URL is still resolving in JS and arrives later through updateFile.
    AsyncFunction("presentFiles") { (urls: [URL?], titles: [String], selectedIndex: Int, sourceIdentifiers: [String], identifier: String, promise: Promise) in
      guard !urls.isEmpty, urls.count == titles.count, urls.count == sourceIdentifiers.count,
        urls.indices.contains(selectedIndex)
      else {
        throw URLError(.badURL)
      }
      // A viewer still animating closed must not block the next one, as Quick Look's error alert did.
      self.imageViewer?.finishImmediately()
      guard self.filePresentation == nil, self.videoPresentation == nil,
        let presenter = self.appContext?.utilities?.currentViewController()
      else { throw URLError(.cannotLoadFromNetwork) }
      let viewer = T3NativeImageViewer(
        identifier: identifier, sources: self.presentationSources, sourceIdentifiers: sourceIdentifiers,
        onFinish: { [weak self] in self?.setFinishedFilePreview(identifier) },
        completion: { [weak self] error in
          if self?.imageViewer?.identifier == identifier { self?.imageViewer = nil }
          if let error { promise.reject(error) } else { promise.resolve(nil) }
        }
      )
      self.imageViewer = viewer
      viewer.present(urls: urls, titles: titles, selectedIndex: selectedIndex, from: presenter)
    }.runOnQueue(.main)

    // A tap can reach JS before the old viewer's close does; this tells it whether that viewer is gone.
    // A presentation main has not started yet reads as still open.
    Function("isFilePreviewFinished") { (identifier: String) -> Bool in
      self.filePreviewActivity.withLock { self.finishedFilePreview == identifier }
    }

    // A nil URL marks the item as one that could not be resolved.
    AsyncFunction("updateFile") { (identifier: String, index: Int, url: URL?) in
      if self.imageViewer?.identifier == identifier { self.imageViewer?.update(index: index, url: url) }
    }.runOnQueue(.main)

    OnDestroy {
      let presentation = self.videoPresentation
      let file = self.filePresentation
      let images = self.imageViewer
      DispatchQueue.main.async {
        presentation?.dismiss()
        file?.dismiss()
        images?.dismiss()
      }
    }

    View(T3PresentationSourceView.self) {
      ViewName("PresentationSource")
      Prop("identifier") { (view: T3PresentationSourceView, identifier: String) in
        view.sources = self.presentationSources
        view.identifier = identifier
      }
    }

    View(T3FrostedCutoutView.self) {
      ViewName("FrostedCutout")
      Prop("cutoutTop") { (view: T3FrostedCutoutView, value: Double) in view.cutoutTop = CGFloat(value) }
      Prop("cutoutWidth") { (view: T3FrostedCutoutView, value: Double) in view.cutoutWidth = CGFloat(value) }
      Prop("cutoutHeight") { (view: T3FrostedCutoutView, value: Double) in view.cutoutHeight = CGFloat(value) }
      Prop("cutoutRadius") { (view: T3FrostedCutoutView, value: Double) in view.cutoutRadius = CGFloat(value) }
      Prop("appearance") { (view: T3FrostedCutoutView, value: String) in view.appearance = value }
    }

    View(T3ContextSheetSizeView.self) {
      ViewName("ContextSheetSize")
      Prop("contentHeight") { (view: T3ContextSheetSizeView, height: Double) in
        view.contentHeight = CGFloat(height)
      }
    }

    AsyncFunction("shareFileFromSource") { (url: URL, title: String, identifier: String, promise: Promise) in
      try self.shareFile(url: url, title: title, sourceIdentifier: identifier, promise: promise)
    }.runOnQueue(.main)

    // Photos names the asset itself, so iOS ignores the Android display name.
    AsyncFunction("saveToMediaLibrary") { (url: URL, mimeType: String, name: String, promise: Promise) in
      Self.saveToMediaLibrary(url: url, mimeType: mimeType, name: name, promise: promise)
    }

    AsyncFunction("hasInstalledWidget") { (kind: String, promise: Promise) in
      WidgetCenter.shared.getCurrentConfigurations { result in
        switch result {
        case .success(let infos):
          promise.resolve(infos.contains { $0.kind == kind || $0.kind.hasSuffix(".\(kind)") })
        case .failure:
          promise.resolve(true)
        }
      }
    }
  }

  // UIKit presenters are main-actor isolated rather than run on the JS thread
  // the macro would otherwise pick.
  @JS
  @MainActor
  func dismissVideo(identifier: String) async {
    dismissVideoPresentation(identifier: identifier)
  }

  // expo-video activates the session for inline playback but never deactivates
  // it. Any other category or mode means another feature (recording) owns it.
  @JS
  @MainActor
  func releaseVideoAudioSession() async {
    // The fullscreen presentation releases the session in its own teardown.
    guard videoPresentation == nil else { return }
    let session = AVAudioSession.sharedInstance()
    guard session.category == .playback, session.mode == .moviePlayback else { return }
    try? session.setActive(false, options: [.notifyOthersOnDeactivation])
  }

  @JS
  @MainActor
  func dismissFile(identifier: String) async {
    dismissFilePresentation(identifier: identifier)
  }

  // Rotates the interface without Simulator menu UI scripting, which CI
  // runners cannot perform (osascript is denied Accessibility access there).
  @JS
  @MainActor
  func applyShowcaseOrientation(orientation: String) async {
    let mask: UIInterfaceOrientationMask = orientation == "landscape" ? .landscapeRight : .portrait
    for case let windowScene as UIWindowScene in UIApplication.shared.connectedScenes {
      windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { error in
        NSLog("T3NativeControls applyShowcaseOrientation(\(orientation)) failed: \(error)")
      }
      for window in windowScene.windows {
        window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
      }
    }
  }

  // Geometry requests can fail before foreground activation; callers retry until bounds match.
  // Use screen bounds because iPadOS floating-window orientation can differ from the captured framebuffer.
  @JS
  @MainActor
  func getInterfaceOrientation() async -> String {
    guard
      let windowScene = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .first
    else {
      return "unknown"
    }
    let bounds = windowScene.screen.coordinateSpace.bounds
    return bounds.width > bounds.height ? "landscape" : "portrait"
  }

  @JS
  @MainActor
  func isProtectedDataAvailable() async -> Bool {
    UIApplication.shared.isProtectedDataAvailable
  }

  private func launchArgument(_ flag: String) -> String? {
    let arguments = ProcessInfo.processInfo.arguments
    guard
      let flagIndex = arguments.firstIndex(of: flag),
      arguments.indices.contains(flagIndex + 1)
    else {
      return nil
    }
    return arguments[flagIndex + 1]
  }

  // For a signed local install, CoreDevice passes a single-use pairing link in memory.
  @JS
  func takeLocalVoicePairing() -> [String: String]? {
    let environment = ProcessInfo.processInfo.environment
    defer {
      unsetenv("CODEVOICE_PAIR_URL")
      unsetenv("CODEVOICE_ENVIRONMENT_ID")
    }
    guard
      let raw = environment["CODEVOICE_PAIR_URL"],
      let url = URLComponents(string: raw),
      (url.scheme == "https" || url.scheme == "http"),
      let host = url.host,
      !host.isEmpty,
      url.percentEncodedPath == "/pair",
      url.user == nil, url.password == nil, url.query == nil,
      let fragment = url.fragment,
      fragment.hasPrefix("token="), fragment.count > 6, !fragment.contains("&"),
      let target = environment["CODEVOICE_ENVIRONMENT_ID"],
      UUID(uuidString: target) != nil
    else { return nil }
    return ["pairingUrl": raw, "environmentId": target]
  }

  // Only a local developer launch can supply a preferences patch. Never accept
  // preferences from a URL, a QR code or a connected server.
  @JS
  func takeLocalVoicePreferences() -> String? {
    defer { unsetenv("CODEVOICE_PREFERENCES") }
    guard let value = getenv("CODEVOICE_PREFERENCES"), strlen(value) <= 65536 else { return nil }
    return String(validatingUTF8: value)
  }

  @JS
  func getShowcasePairingUrl() -> String? {
    launchArgument("--showcasePairingUrl")
  }

  @JS
  func getShowcaseScene() -> String? {
    let scenePath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseScene"
    if let storedScene = try? String(contentsOfFile: scenePath, encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines), !storedScene.isEmpty {
      return storedScene
    }
    return launchArgument("--showcaseScene")
  }

  // The palette is fixed for the whole capture, so it only ever arrives as a
  // launch argument — unlike the scene, which the runner rewrites in place.
  @JS
  func getShowcaseTheme() -> String? {
    launchArgument("--showcaseTheme")
  }

  @JS
  func getShowcaseOrientation() -> String? {
    launchArgument("--showcaseOrientation")
  }

  @JS
  func prepareShowcaseCapture() {
    for itemClass in [kSecClassGenericPassword, kSecClassInternetPassword] {
      SecItemDelete([kSecClass as String: itemClass] as CFDictionary)
    }
  }

  @JS(.concurrent)
  func markShowcaseReady(scene: String) async {
    let readyPath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseReadyScene"
    try? scene.write(toFile: readyPath, atomically: true, encoding: .utf8)
  }

  private func presentVideo(url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) throws {
    let isPlayableURL = url.isFileURL
      ? FileManager.default.isReadableFile(atPath: url.path)
      : (["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil)
    guard videoPresentation == nil, filePresentation == nil, imageViewer == nil,
      let presenter = appContext?.utilities?.currentViewController(),
      isPlayableURL
    else {
      throw NSError(
        domain: "T3NativeVideo",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The video preview is no longer available."]
      )
    }
    let presentation = T3NativeVideoPresentation(
      identifier: identifier, url: url, title: title,
      onPlaybackChange: { [weak self] isPlaying in
        self?.sendEvent("videoPlaybackChange", ["identifier": identifier, "isPlaying": isPlaying])
      },
      completion: { [weak self] error in
        self?.videoPresentation = nil
        if let error { promise.reject(error) } else { promise.resolve(nil) }
      }
    )
    videoPresentation = presentation
    presentation.present(from: presenter, sources: presentationSources, sourceIdentifier: sourceIdentifier)
  }

  private func dismissVideoPresentation(identifier: String) {
    if videoPresentation?.identifier == identifier { videoPresentation?.dismiss() }
  }

  private func makeFilePresentation(sourceIdentifier: String, identifier: String,
                                    promise: Promise) throws -> T3NativeFilePresentation {
    guard filePresentation == nil, videoPresentation == nil, imageViewer == nil,
      appContext?.utilities?.currentViewController() != nil
    else { throw URLError(.cannotLoadFromNetwork) }
    let file = T3NativeFilePresentation(
      identifier: identifier, sources: presentationSources, sourceIdentifier: sourceIdentifier,
      onFinish: { [weak self] in self?.setFinishedFilePreview(identifier) },
      completion: { [weak self] error in
        self?.filePresentation = nil
        if let error { promise.reject(error) } else { promise.resolve(nil) }
      }
    )
    filePresentation = file
    return file
  }

  private func setFinishedFilePreview(_ identifier: String) {
    filePreviewActivity.withLock { finishedFilePreview = identifier }
  }

  private func presentFile(url: URL, title: String, sourceIdentifier: String,
                           identifier: String, promise: Promise) throws {
    let file = try makeFilePresentation(sourceIdentifier: sourceIdentifier, identifier: identifier, promise: promise)
    guard let presenter = appContext?.utilities?.currentViewController() else { file.dismiss(); return }
    file.present(url: url, title: title, from: presenter)
  }

  private func dismissFilePresentation(identifier: String) {
    if filePresentation?.identifier == identifier { filePresentation?.dismiss() }
    if imageViewer?.identifier == identifier { imageViewer?.dismiss() }
  }

  private static func saveToMediaLibrary(url: URL, mimeType: String, name: String, promise: Promise) {
    let isVideo = mimeType.hasPrefix("video/")
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      guard status == .authorized || status == .limited else {
        promise.reject(NSError(
          domain: "T3NativePhotos",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "Allow T3 Code to add photos in Settings."]
        ))
        return
      }
      PHPhotoLibrary.shared().performChanges({
        let options = PHAssetResourceCreationOptions()
        options.uniformTypeIdentifier = UTType(mimeType: mimeType)?.identifier
        options.originalFilename = name
        PHAssetCreationRequest.forAsset().addResource(
          with: isVideo ? .video : .photo, fileURL: url, options: options)
      }, completionHandler: { saved, error in
        if saved {
          promise.resolve(nil)
        } else {
          promise.reject(error ?? NSError(
            domain: "T3NativePhotos",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: isVideo ? "Photos could not save this video." : "Photos could not save this image."]
          ))
        }
      })
    }
  }

  private func shareFile(url: URL, title: String, sourceIdentifier: String, promise: Promise) throws {
    guard let presenter = appContext?.utilities?.currentViewController() else {
      throw NSError(
        domain: "T3NativePresentation",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The presenting screen is no longer open."]
      )
    }
    try presentFileShare(
      url: url,
      title: title,
      source: presentationSources.view(for: sourceIdentifier),
      presenter: presenter,
      promise: promise
    )
  }
}


// The terminal may retain scrollback. Only public handshake data and authenticated
// ciphertext cross it. Live audio uses the existing direct WebRTC connection.
private final class T3VoiceChannels {
  private struct Channel {
    let key: SymmetricKey
    var sent: UInt64 = 0
    var received: UInt64 = 0
  }

  private let lock = NSLock()
  private var channels: [String: Channel] = [:]
  let identity: Curve25519.Signing.PublicKey?

  init(publicKey: String? = Bundle.main.object(forInfoDictionaryKey: "T3VoiceHelperIdentity") as? String) {
    identity = publicKey.flatMap { Data(base64Encoded: $0) }.flatMap {
      try? Curve25519.Signing.PublicKey(rawRepresentation: $0)
    }
  }

  func begin(_ challenge: String, _ key: String, _ proof: String) -> String? {
    guard
      let identity, UUID(uuidString: challenge) != nil,
      let peer = Data(base64Encoded: key), peer.count == 32,
      let signature = Data(base64Encoded: proof), signature.count == 64,
      identity.isValidSignature(signature, for: Data(("T3Voice/1/" + challenge + "/").utf8) + peer),
      let remote = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
    else { return nil }
    let local = Curve25519.KeyAgreement.PrivateKey()
    guard let shared = try? local.sharedSecretFromKeyAgreement(with: remote) else { return nil }
    let symmetric = shared.hkdfDerivedSymmetricKey(
      using: SHA256.self, salt: Data(challenge.utf8), sharedInfo: Data("T3 Code Voice v1".utf8),
      outputByteCount: 32)
    lock.lock()
    defer { lock.unlock() }
    guard channels.count < 4, channels[challenge] == nil else { return nil }
    channels[challenge] = Channel(key: symmetric)
    return local.publicKey.rawRepresentation.base64EncodedString()
  }

  func seal(_ challenge: String, _ data: Data) -> String? {
    lock.lock()
    defer { lock.unlock() }
    guard var channel = channels[challenge], !data.isEmpty, data.count <= 48_000,
      let sealed = try? AES.GCM.seal(
        data, using: channel.key, authenticating: Data("phone/\(channel.sent)".utf8)
      ).combined
    else { return nil }
    channel.sent += 1
    channels[challenge] = channel
    return sealed.base64EncodedString()
  }

  func open(_ challenge: String, _ packet: String) -> String? {
    lock.lock()
    defer { lock.unlock() }
    guard var channel = channels[challenge], packet.utf8.count <= 131_072,
      let data = Data(base64Encoded: packet),
      let sealed = try? AES.GCM.SealedBox(combined: data),
      let clear = try? AES.GCM.open(
        sealed, using: channel.key, authenticating: Data("mac/\(channel.received)".utf8)
      ),
      let text = String(data: clear, encoding: .utf8)
    else { return nil }
    channel.received += 1
    channels[challenge] = channel
    return text
  }

  func end(_ challenge: String) {
    lock.lock()
    defer { lock.unlock() }
    channels.removeValue(forKey: challenge)
  }
}
