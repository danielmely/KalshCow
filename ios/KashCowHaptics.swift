import Foundation
import UIKit
import WebKit

// Haptic feedback for KashCow. The web page decides WHEN (arming, kill switch, slide to confirm, switches, admin messages)
// and sends {kind} to the "kcHaptic" handler; this class plays the matching iPhone haptic.
// kinds: "light" (switch taps), "ok" (success), "warn" (careful action), "heavy" (kill switch / delete).
//
// Setup in Xcode:
//  1. Add this file to the app target.
//  2. Where you build the WKWebView, BEFORE loading the page:
//         let haptics = KashCowHaptics()
//         haptics.install(in: webView.configuration)   // registers the "kcHaptic" handler
//     Keep `haptics` alive (a property on your view model / app delegate), like the notify helper.
//  3. No capability is needed. If the page is opened in a normal browser, haptics are simply skipped.

final class KashCowHaptics: NSObject, WKScriptMessageHandler {
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let heavy = UIImpactFeedbackGenerator(style: .heavy)
    private let notify = UINotificationFeedbackGenerator()

    func install(in config: WKWebViewConfiguration) {
        config.userContentController.add(self, name: "kcHaptic")
        light.prepare(); heavy.prepare(); notify.prepare()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "kcHaptic", let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
        DispatchQueue.main.async { [self] in
            switch kind {
            case "heavy": heavy.impactOccurred()
            case "ok": notify.notificationOccurred(.success)
            case "warn": notify.notificationOccurred(.warning)
            default: light.impactOccurred()
            }
        }
    }
}
