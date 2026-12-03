import Foundation
import UserNotifications
import WebKit

// Real iPhone notifications for KashSniper: market entered, trade won, trade lost.
// The web page decides WHEN (and respects the on/off switches in Settings). It sends {title, body} to the "kcNotify" handler,
// and this class shows it as a normal iOS notification (banner + sound), even while the app is open.
// Limit: these are local notifications, so they fire while the app is running (open or recently in the background).
// Alerts for trades that happen while the app is fully closed would need Apple push notifications (APNs) and a server change.
//
// Setup in Xcode:
//  1. Add this file to the app target.
//  2. Where you build the WKWebView, BEFORE loading the page:
//         let notify = KashSniperNotify()
//         notify.install(in: webView.configuration)   // registers the "kcNotify" handler
//     Keep `notify` alive (a property on your view model / app delegate).
//  3. No extra capability is needed for local notifications. iOS asks the user for permission the first time an alert is shown.

final class KashSniperNotify: NSObject, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var asked = false

    func install(in config: WKWebViewConfiguration) {
        config.userContentController.add(self, name: "kcNotify")
        UNUserNotificationCenter.current().delegate = self
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "kcNotify", let body = message.body as? [String: Any] else { return }
        let title = (body["title"] as? String) ?? "KashSniper"
        let text = (body["body"] as? String) ?? ""
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                guard let self, !self.asked else { return }
                self.asked = true
                center.requestAuthorization(options: [.alert, .sound]) { granted, _ in if granted { Self.show(title, text) } }
            case .authorized, .provisional, .ephemeral:
                Self.show(title, text)
            default:
                break
            }
        }
    }

    private static func show(_ title: String, _ body: String) {
        let c = UNMutableNotificationContent()
        c.title = title; c.body = body; c.sound = .default
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: UNTimeIntervalNotificationTrigger(timeInterval: 0.5, repeats: false))
        UNUserNotificationCenter.current().add(req)
    }

    // Show the banner even when the app is in the foreground.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}
