import Foundation
import AuthenticationServices
import CryptoKit
import WebKit

// Sign in with Apple for KashCow. The page sends {nonce} to the "kcApple" handler; we run Apple's sheet with sha256(nonce)
// and hand the identity token back via window.kcAppleDone(token, nonce). The server verifies Apple's signature itself.
// Setup: Target > Signing & Capabilities > + Capability > Sign in with Apple. Set APPLE_BUNDLE_ID on Railway.
//   let apple = KashCowApple(); apple.install(in: webView.configuration); apple.attach(webView)   // keep `apple` alive

@MainActor
final class KashCowApple: NSObject, WKScriptMessageHandler, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private weak var webView: WKWebView?
    private var nonce = ""

    func install(in config: WKWebViewConfiguration) { config.userContentController.add(self, name: "kcApple") }
    func attach(_ w: WKWebView) { webView = w }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard m.name == "kcApple", let b = m.body as? [String: Any], let n = b["nonce"] as? String else { return }
        nonce = n
        let req = ASAuthorizationAppleIDProvider().createRequest()
        req.requestedScopes = [.email]
        req.nonce = SHA256.hash(data: Data(n.utf8)).map { String(format: "%02x", $0) }.joined()
        let ctl = ASAuthorizationController(authorizationRequests: [req])
        ctl.delegate = self; ctl.presentationContextProvider = self
        ctl.performRequests()
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization a: ASAuthorization) {
        guard let cred = a.credential as? ASAuthorizationAppleIDCredential, let d = cred.identityToken, let t = String(data: d, encoding: .utf8) else { return js("kcAppleFail('Apple sign-in failed.')") }
        js("kcAppleDone('\(t)','\(nonce)')")
    }
    func authorizationController(controller: ASAuthorizationController, didCompleteWithError e: Error) { js("kcAppleFail('Apple sign-in was cancelled.')") }
    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { webView?.window ?? ASPresentationAnchor() }
    private func js(_ s: String) { webView?.evaluateJavaScript(s) }
}
