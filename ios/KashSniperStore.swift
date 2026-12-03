import Foundation
import StoreKit
import WebKit

// KashSniper Live subscription ($4.99 / month) using StoreKit 2.
// The web app (inside WKWebView) asks for a purchase through the "kcStore" message handler. This class buys it, then sends Apple's
// SIGNED transaction to our server (POST /api/sub/apple). The server verifies Apple's signature itself, so nothing here is trusted.
//
// Setup in Xcode:
//  1. Target > Signing & Capabilities > + Capability > In-App Purchase.
//  2. Where you build the WKWebView, BEFORE loading the page:
//         let store = KashSniperStore(server: URL(string: "https://YOUR-APP.up.railway.app")!)
//         store.install(in: webView.configuration)   // registers the "kcStore" handler
//         store.attach(webView)
//     Keep `store` alive (a property on your view model / app delegate).
//  3. App Store Connect: create an auto-renewable subscription with product ID == productID below, price $4.99 monthly.
//     Put the same product ID and your bundle ID in Railway as APPLE_PRODUCT_ID and APPLE_BUNDLE_ID.
//     Set App Store Server Notifications V2 URL (production AND sandbox) to https://YOUR-APP.up.railway.app/api/apple/notify

@MainActor
final class KashSniperStore: NSObject, WKScriptMessageHandler {
    /// Must match the product ID in App Store Connect and the APPLE_PRODUCT_ID variable on Railway.
    static let productID = "kashsniper.live.monthly"

    private let server: URL
    private weak var webView: WKWebView?
    private var session = ""            // the user's KashSniper session token, handed over by the web page
    private var updatesTask: Task<Void, Never>?

    init(server: URL) {
        self.server = server
        super.init()
        // Renewals, Family Sharing changes, purchases made on another device and Ask-to-Buy approvals arrive here.
        updatesTask = Task { [weak self] in
            for await result in Transaction.updates {
                guard let self else { return }
                if case .verified(let t) = result {
                    _ = await self.send(result.jwsRepresentation)
                    await t.finish()
                }
            }
        }
    }

    deinit { updatesTask?.cancel() }

    func install(in config: WKWebViewConfiguration) {
        config.userContentController.add(self, name: "kcStore")
    }

    func attach(_ webView: WKWebView) { self.webView = webView }

    // MARK: messages from the web page

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "kcStore", let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        if let s = body["session"] as? String, !s.isEmpty { session = s }
        switch action {
        case "subscribe": Task { await subscribe(appToken: body["appToken"] as? String ?? "") }
        case "restore":   Task { await restore() }
        case "session":   Task { await syncCurrentEntitlement() }   // page just told us who is signed in
        default: break
        }
    }

    // MARK: purchase / restore

    private func subscribe(appToken: String) async {
        guard let uuid = UUID(uuidString: appToken) else { return done(false, "Could not start the purchase. Reopen the LIVE page and try again.") }
        do {
            guard let product = try await Product.products(for: [Self.productID]).first else { return done(false, "The subscription is not available yet.") }
            // appAccountToken ties this purchase to the signed-in KashSniper account, so a receipt cannot be reused on another account.
            switch try await product.purchase(options: [.appAccountToken(uuid)]) {
            case .success(let verification):
                guard case .verified(let t) = verification else { return done(false, "Apple could not verify the purchase.") }
                let ok = await send(verification.jwsRepresentation)
                await t.finish()
                done(ok, ok ? nil : "Your purchase went through but our server could not confirm it yet. Tap Restore purchase.")
            case .userCancelled: done(false, "Purchase cancelled.")
            case .pending:       done(false, "Waiting for approval. It will unlock when approved.")
            @unknown default:    done(false, "The purchase did not complete.")
            }
        } catch { done(false, "The purchase did not complete.") }
    }

    private func restore() async {
        do { try await AppStore.sync() } catch { return done(false, "Could not reach the App Store.") }
        done(await syncCurrentEntitlement(), "No active subscription was found for this Apple ID.")
    }

    @discardableResult
    private func syncCurrentEntitlement() async -> Bool {
        var sent = false
        for await result in Transaction.currentEntitlements {
            if case .verified(let t) = result, t.productID == Self.productID { sent = await send(result.jwsRepresentation) || sent }
        }
        return sent
    }

    // MARK: server

    private func send(_ jws: String) async -> Bool {
        guard !session.isEmpty else { return false }
        var req = URLRequest(url: server.appendingPathComponent("api/sub/apple"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(session)", forHTTPHeaderField: "Authorization")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["signedTransaction": jws])
        guard let (_, resp) = try? await URLSession.shared.data(for: req), (resp as? HTTPURLResponse)?.statusCode == 200 else { return false }
        return true
    }

    private func done(_ ok: Bool, _ message: String?) {
        let msg = (message ?? "").replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        webView?.evaluateJavaScript("window.kcStoreDone && window.kcStoreDone(\(ok), '\(msg)')")
    }
}
