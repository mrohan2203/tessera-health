import SwiftUI
import WebKit
import UniformTypeIdentifiers

/// Serves the bundled `web/` folder under `tessera://app/…`.
/// A custom scheme (rather than file://) gives the page a stable origin, so
/// localStorage persists between launches and fetch() of bundled files works.
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    private let root: URL

    init(root: URL) { self.root = root.standardizedFileURL }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
        // Never serve anything outside the bundled web folder.
        guard file.path.hasPrefix(root.path), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let textual = mime.hasPrefix("text/") || mime.contains("javascript") || mime.contains("json")
        let headers = [
            "Content-Type": textual ? "\(mime); charset=utf-8" : mime,
            "Cache-Control": "no-store"
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// Live build: when the build setting TESSERA_LIVE_URL is set (sync-web.sh writes it into
/// web/native-config.json), the app opens the hospital's deployed Tessera (https://app.<domain>)
/// instead of the bundled demo. It is the same site as the API, so the SameSite=Strict session cookie,
/// the content security policy and the identity provider sign-in all work as in a browser.
/// Nothing is kept on the phone: a non-persistent store holds the session only while the app runs.
enum LiveConfig {
    static let url: URL? = {
        guard let root = Bundle.main.url(forResource: "web", withExtension: nil),
              let data = try? Data(contentsOf: root.appendingPathComponent("native-config.json")),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let s = json["liveURL"] as? String, !s.isEmpty, let u = URL(string: s) else { return nil }
        // https only; plain http is accepted for this Mac's own development servers
        if u.scheme == "https" { return u }
        if u.scheme == "http", ["localhost", "127.0.0.1"].contains(u.host ?? "") { return u }
        return nil
    }()
}

struct WebContainer: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator(live: LiveConfig.url) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        if let root = Bundle.main.url(forResource: "web", withExtension: nil) {
            config.setURLSchemeHandler(BundleSchemeHandler(root: root), forURLScheme: "tessera")
        }
        // Demo: keeps its synthetic data between launches. Live: nothing written to disk, and the
        // session ends when the app is closed.
        config.websiteDataStore = LiveConfig.url == nil ? .default() : .nonPersistent()
        config.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        // Behind the page (launch, overscroll): the app's own background for the current appearance,
        // light #eef8f2 / dark #020f09 on the sign-in screen's family of greens.
        webView.backgroundColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.008, green: 0.059, blue: 0.035, alpha: 1)
                : UIColor(red: 0.933, green: 0.973, blue: 0.949, alpha: 1)
        }
        webView.scrollView.backgroundColor = webView.backgroundColor
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }   // Safari › Develop › Simulator
        #endif
        if let live = LiveConfig.url {
            webView.load(URLRequest(url: live))
        } else if let url = URL(string: "tessera://app/index.html") {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate {
        let live: URL?
        init(live: URL?) { self.live = live }

        /// Links to other websites open in Safari; the app's own pages stay in the app. In the live
        /// build, sign-in redirects (to the identity provider and back) are not link taps and stay too.
        func webView(_ webView: WKWebView,
                     decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if let url = action.request.url,
               ["http", "https", "mailto", "tel"].contains(url.scheme ?? ""),
               action.navigationType == .linkActivated,
               !(live != nil && url.host == live?.host && url.scheme == live?.scheme) {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        /// Live build with no connection (or the server down): a plain page with a way to retry.
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard let live, (error as NSError).code != NSURLErrorCancelled else { return }
            let target = live.absoluteString.replacingOccurrences(of: "\"", with: "%22")
            let page = """
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
            <style>:root{color-scheme:light dark}body{font:17px -apple-system,system-ui;margin:0;padding:max(env(safe-area-inset-top),48px) 24px 24px;background:Canvas;color:CanvasText}
            h1{font-size:22px;margin:0 0 8px}p{color:GrayText;line-height:1.5}a{display:inline-block;margin-top:16px;padding:12px 20px;border-radius:10px;background:#0f6f74;color:#fff;text-decoration:none;font-weight:600}</style>
            <h1>Can't reach Tessera</h1><p>Check your connection, then try again. Nothing is stored on this phone, so no patient information is shown offline.</p>
            <a href="\(target)">Try again</a>
            """
            webView.loadHTMLString(page, baseURL: live)
        }
    }
}
