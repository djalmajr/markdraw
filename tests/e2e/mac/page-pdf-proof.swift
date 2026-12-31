// page-pdf-proof.swift — MRK-390 proof program (macOS only, no dependencies).
//
// Proves, on a Mac, how an `.html` page prints from a hidden WKWebView of its
// own (the route recommended by the macpdf-res research): a page served by a
// WKURLSchemeHandler, printed with the public `printOperation(with:)` /
// `createPDF(configuration:completionHandler:)` APIs. B1: windowless web view,
// B2: web view in an off-screen ordered window, B3: web view in a window that
// is not visible; plus C: the page in an iframe of a bigger page.
// No app code. Run by hand from native-checks.yml (workflow_dispatch,
// `mac_page_pdf`); keeps one JSON line per attempt on stdout and in the log,
// and writes one PDF per attempt into the --out-dir.
//
// Usage: page-pdf-proof [--only <id>] [--out-dir <dir>] [--timeout <s>] [--overall-timeout <s>]
// Defaults: --out-dir .tmp/mac-page-pdf --timeout 30 --overall-timeout 600.

import AppKit
import Foundation
import PDFKit
import WebKit

let proofScheme = "proof"
let proofBackgroundRGB: (Int, Int, Int) = (242, 179, 61) // #F2B33D
let proofImageRGB: (Int, Int, Int) = (214, 51, 108) // #D6336C

// MARK: - Page fixtures

func makePageHTML(fontFormat: String = "truetype") -> String {
    var html = ""
    html += "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Proof page</title><style>"
    html += "@font-face { font-family: \"ProofWebFont\"; src: url(\"\(proofScheme)://page/font.ttf\") format(\"\(fontFormat)\"); }"
    html += "html, body { margin: 0; padding: 0; background: #F2B33D; font-family: \"ProofWebFont\", \"Helvetica Neue\", Arial, sans-serif; }"
    html += "body { padding: 20px; }"
    html += ".para { margin: 6px 0; }"
    html += ".scrollbox { height: 120px; overflow: auto; border: 2px solid #222; background: #FFF3CD; padding: 6px; margin: 12px 0; }"
    html += ".line { margin: 2px 0; }"
    html += ".screen-only { display: block; }"
    html += ".print-only { display: none; }"
    html += "@media print { * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } html, body { background: #F2B33D; overflow: visible; } .scrollbox { height: auto; overflow: visible; } .screen-only { display: none; } .print-only { display: block; } }"
    html += "</style></head><body>"
    html += "<h1>Proof page</h1>"
    html += "<div class=\"print-only\">PRINT-ONLY-MARKER-1234</div>"
    html += "<div class=\"screen-only\">SCREEN-ONLY-MARKER-5678</div>"
    for n in 1...200 {
        html += "<p class=\"para\">Paragraph \(n) of the proof page, with enough text to take a line of its own.</p>"
    }
    html += "<div class=\"scrollbox\">"
    for n in 1...50 {
        html += "<div class=\"line\">Line \(n) inside the scroll box.</div>"
    }
    html += "</div>"
    html += "<img class=\"lazy\" src=\"\(proofScheme)://page/image.png\" loading=\"lazy\" width=\"200\" height=\"200\" alt=\"proof image\">"
    html += "<p><a class=\"blank-link\" href=\"https://example.com/blank\" target=\"_blank\">open elsewhere</a></p>"
    html += "<form id=\"external-form\" action=\"https://example.com/submit\" method=\"get\"><button type=\"submit\">submit elsewhere</button></form>"
    html += "</body></html>"
    return html
}

func makeOuterHTML() -> String {
    return """
    <!DOCTYPE html><html><head><meta charset="utf-8"><title>Outer page</title><style>
    body { margin: 0; padding: 0; }
    iframe { display: block; width: 800px; height: 600px; border: 0; }
    @media print { body > *:not(iframe) { display: none !important; } iframe { width: 100%; height: 3000px; } }
    </style></head><body>
    <div>OUTER-OUTSIDE-FRAME-MARKER-9999</div>
    <iframe src="\(proofScheme)://page/index.html"></iframe>
    </body></html>
    """
}

func makeImagePNG() -> Data {
    guard let context = CGBitmapContextCreate(
        200, 200, 8, 0, CGColorSpaceCreateDeviceRGB(),
        CGImageAlphaInfo.premultipliedLast.rawValue
    ), let image = {
        CGContextSetRGBFillColor(context, 214.0 / 255.0, 51.0 / 255.0, 108.0 / 255.0, 1.0)
        CGContextFillRect(context, CGRect(x: 0, y: 0, width: 200, height: 200))
        return context.makeImage()
    }() else { return Data() }
    return NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) ?? Data()
}

// A real font file from the running Mac, served by the scheme. Returns
// (path, data) or nil when no candidate exists (the @font-face then falls back).
func findSystemFont() -> (String, Data)? {
    let candidates = [
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Supplemental/Verdana.ttf",
        "/System/Library/Fonts/Supplemental/Georgia.ttf",
        "/System/Library/Fonts/Supplemental/Courier New.ttf",
        "/Library/Fonts/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/Menlo.ttc",
    ]
    for path in candidates {
        if let data = try? Data(contentsOf: URL(fileURLWithPath: path)), !data.isEmpty {
            return (path, data)
        }
    }
    return nil
}

// MARK: - Delegates / handlers

final class ProofSchemeHandler: NSObject, WKURLSchemeHandler {
    let pageData: Data
    let outerData: Data
    let fontData: Data?
    let imageData: Data

    init(pageData: Data, outerData: Data, fontData: Data?, imageData: Data) {
        self.pageData = pageData
        self.outerData = outerData
        self.fontData = fontData
        self.imageData = imageData
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(NSError(domain: "ProofScheme", code: 1))
            return
        }
        let host = url.host ?? ""
        let path = url.path
        let status: Int
        let mime: String
        let data: Data
        if host == "page" && path == "/index.html" {
            status = 200; mime = "text/html"; data = pageData
        } else if host == "page" && path == "/outer.html" {
            status = 200; mime = "text/html"; data = outerData
        } else if host == "page" && path == "/image.png" {
            status = 200; mime = "image/png"; data = imageData
        } else if host == "page" && path == "/font.ttf", let font = fontData {
            status = 200; mime = "application/font-sfnt"; data = font
        } else {
            status = 404; mime = "text/plain"; data = Data("not found".utf8)
        }
        guard let response = HTTPURLResponse(
            url: url, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": mime, "Content-Length": String(data.count)]
        ) else {
            urlSchemeTask.didFailWithError(NSError(domain: "ProofScheme", code: 2))
            return
        }
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

final class ProofMessageHandler: NSObject, WKScriptMessageHandler {
    var messages: [String] = []
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        messages.append(message.body as? String ?? "\(message.body)")
    }
}

final class ProofNavigationDelegate: NSObject, WKNavigationDelegate {
    var didFinishCount = 0
    var didFailCount = 0
    var decisions: [(url: String, decision: String, targetFrameNil: Bool)] = []

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation) {
        didFinishCount += 1
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation, withError error: Error) {
        didFailCount += 1
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let isProof = url?.scheme == proofScheme
        let isNewWindow = navigationAction.targetFrame == nil
        // Only navigations inside the proof scheme, in the current frame, are allowed.
        if isProof && !isNewWindow {
            decisions.append((url: url?.absoluteString ?? "", decision: "allow", targetFrameNil: false))
            decisionHandler(.allow)
        } else {
            decisions.append((url: url?.absoluteString ?? "", decision: "cancel", targetFrameNil: isNewWindow))
            decisionHandler(.cancel)
        }
    }
}

final class PrintRunRecorder: NSObject {
    var called = false
    var success = false
    @objc func printOperationDidRun(_ printOperation: NSPrintOperation, success: Bool, contextInfo: UnsafeMutableRawPointer?) {
        called = true
        self.success = success
    }
}

// MARK: - PDF analysis (PDFKit)

func numbersInText(_ text: String, pattern: String) -> [Int] {
    guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return [] }
    var found = Set<Int>()
    regex.enumerateMatches(in: text, options: [], range: NSRange(location: 0, length: text.utf16.count)) { match, _, _ in
        guard let match, match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text),
              let value = Int(text[range]) else { return }
        found.insert(value)
    }
    return found.sorted()
}

func colorMatches(pixel: [UInt8], target: (Int, Int, Int)) -> Bool {
    // Accept both RGBA (premultipliedLast CGContext) and BGRA byte orders.
    func close(_ a: UInt8, _ b: Int) -> Bool { return abs(Int(a) - b) <= 40 }
    let bgra = pixel.count >= 4 && close(pixel[1], target.0) && close(pixel[2], target.1) && close(pixel[3], target.2)
    let rgba = pixel.count >= 4 && close(pixel[0], target.0) && close(pixel[1], target.1) && close(pixel[2], target.2)
    return bgra || rgba
}

func renderPage(_ page: PDFPage) -> NSBitmapImageRep? {
    let bounds = page.bounds(for: .mediaBox)
    let width = max(1, Int(bounds.width * 0.5))
    let height = max(1, Int(bounds.height * 0.5))
    guard let cgContext = CGBitmapContextCreate(
        width, height, 8, 0, CGColorSpaceCreateDeviceRGB(),
        CGImageAlphaInfo.premultipliedLast.rawValue
    ), let context = NSGraphicsContext(cgContext: cgContext, flipped: true) else { return nil }
    let previous = NSGraphicsContext.current
    NSGraphicsContext.current = context
    page.draw(with: .mediaBox, to: NSRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height)))
    if let previous { NSGraphicsContext.current = previous }
    guard let image = cgContext.makeImage() else { return nil }
    return NSBitmapImageRep(cgImage: image)
}

func analyzePDF(data: Data, id: String, kind: String, method: String, durationMs: Int, pdfPath: String?) -> [String: Any] {
    var base: [String: Any] = [
        "id": id, "kind": kind, "method": method, "status": "error",
        "durationMs": durationMs, "pdfPath": pdfPath as Any? ?? NSNull(),
        "pageCount": 0, "pageSizes": [String](), "paragraphsFound": [Int](),
        "paragraphsMissing": 200, "linesFound": [Int](), "linesMissing": 50,
        "printMark": false, "screenMark": false, "backgroundFound": false,
        "imageFound": false, "fonts": [String](), "error": "no PDF document",
    ]
    guard let document = PDFDocument(data: data), document.pageCount > 0 else { return base }
    base["status"] = "completed"
    base["error"] = NSNull()
    base["pageCount"] = document.pageCount
    var sizes: [String] = []
    var allText = ""
    for index in 0..<document.pageCount {
        guard let page = document.page(at: index) else { continue }
        let bounds = page.bounds(for: .mediaBox)
        sizes.append(String(format: "%.1fx%.1f", bounds.width, bounds.height))
        allText += "\n" + (page.string ?? "")
    }
    base["pageSizes"] = sizes
    let paragraphs = numbersInText(allText, pattern: #"Paragraph\s+(\d+)"#)
    let lines = numbersInText(allText, pattern: #"Line\s+(\d+)"#)
    base["paragraphsFound"] = paragraphs
    base["paragraphsMissing"] = 200 - paragraphs.count
    base["linesFound"] = lines
    base["linesMissing"] = 50 - lines.count
    base["printMark"] = allText.contains("PRINT-ONLY-MARKER-1234")
    base["screenMark"] = allText.contains("SCREEN-ONLY-MARKER-5678")
    // Fonts actually used on the sheets.
    var fonts = Set<String>()
    for index in 0..<document.pageCount {
        guard let attributed = document.page(at: index)?.attributedString else { continue }
        attributed.enumerateAttributes(in: NSRange(location: 0, length: attributed.length)) { attributes, _, _ in
            if let font = attributes[.font] as? NSFont { fonts.insert(font.familyName) }
        }
    }
    base["fonts"] = fonts.sorted()
    // Colours on the drawn sheets: sample a grid of every page.
    var backgroundFound = false
    var imageFound = false
    for index in 0..<document.pageCount {
        guard let page = document.page(at: index), let rep = renderPage(page),
              let bitmap = rep.bitmapData else { continue }
        let bounds = page.bounds(for: .mediaBox)
        var y = 0
        while y < rep.pixelsHigh {
            var x = 0
            while x < rep.pixelsWide {
                let offset = y * rep.bytesPerRow + x * 4
                if offset + 3 < bitmap.count {
                    let pixel = [bitmap[offset], bitmap[offset + 1], bitmap[offset + 2], bitmap[offset + 3]]
                    if !backgroundFound && colorMatches(pixel: pixel, target: proofBackgroundRGB) { backgroundFound = true }
                    if !imageFound && colorMatches(pixel: pixel, target: proofImageRGB) { imageFound = true }
                }
                x += 15
            }
            y += 15
        }
        _ = bounds
    }
    base["backgroundFound"] = backgroundFound
    base["imageFound"] = imageFound
    return base
}

func analyzePDFFile(url: URL, id: String, kind: String, method: String, durationMs: Int) -> [String: Any] {
    guard let data = try? Data(contentsOf: url) else {
        return [
            "id": id, "kind": kind, "method": method, "status": "error",
            "durationMs": durationMs, "pdfPath": url.path, "pageCount": 0,
            "pageSizes": [String](), "paragraphsFound": [Int](), "paragraphsMissing": 200,
            "linesFound": [Int](), "linesMissing": 50, "printMark": false,
            "screenMark": false, "backgroundFound": false, "imageFound": false,
            "fonts": [String](), "error": "PDF file not readable",
        ]
    }
    return analyzePDF(data: data, id: id, kind: kind, method: method, durationMs: durationMs, pdfPath: url.path)
}

func errorResult(id: String, kind: String, method: String, durationMs: Int, pdfPath: String?, error: String) -> [String: Any] {
    return [
        "id": id, "kind": kind, "method": method, "status": "error",
        "durationMs": durationMs, "pdfPath": pdfPath as Any? ?? NSNull(),
        "pageCount": 0, "pageSizes": [String](), "paragraphsFound": [Int](),
        "paragraphsMissing": 200, "linesFound": [Int](), "linesMissing": 50,
        "printMark": false, "screenMark": false, "backgroundFound": false,
        "imageFound": false, "fonts": [String](), "error": error,
    ]
}

// MARK: - Runner

func pumpUntil(timeout: TimeInterval, condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    return condition()
}

final class Runner {
    let outDir: URL
    let perAttemptTimeout: TimeInterval
    let overallTimeout: TimeInterval
    let startTime = Date()
    let logURL: URL
    var attempts: [[String: Any]] = []
    var p6: [[String: Any]] = []
    var fontSource: String?
    var aborted = false
    /// One attempt by its id, `env` or `P6`; nil runs all of them.
    let only: String?

    init(outDir: URL, perAttemptTimeout: TimeInterval, overallTimeout: TimeInterval, only: String?) {
        self.outDir = outDir
        self.only = only
        self.perAttemptTimeout = perAttemptTimeout
        self.overallTimeout = overallTimeout
        self.logURL = outDir.appendingPathComponent("page-pdf-proof.log")
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    }

    func elapsedMs(_ start: Date) -> Int {
        return Int(Date().timeIntervalSince(start) * 1000)
    }

    func overallExpired() -> Bool {
        return Date().timeIntervalSince(startTime) >= overallTimeout
    }

    func appendLog(_ text: String) {
        guard let handle = try? FileHandle(forWritingTo: logURL) else {
            try? text.write(to: logURL, atomically: true, encoding: .utf8)
            return
        }
        defer { handle.close() }
        handle.seekToEndOfFile()
        if let data = (text + "\n").data(using: .utf8) { handle.write(data) }
    }

    func emit(_ dict: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let line = String(data: data, encoding: .utf8) else { return }
        print(line)
        appendLog(line)
    }

    func emitLine(_ text: String) {
        print(text)
        appendLog(text)
    }

    func makeHandler() -> ProofSchemeHandler {
        let found = findSystemFont()
        let fontFormat = found?.0.hasSuffix(".ttc") == true ? "collection" : "truetype"
        return ProofSchemeHandler(
            pageData: Data(makePageHTML(fontFormat: fontFormat).utf8),
            outerData: Data(makeOuterHTML().utf8),
            fontData: found?.1,
            imageData: makeImagePNG()
        )
    }

    func makeWebView(handler: ProofSchemeHandler, messageHandler: ProofMessageHandler?, delegate: ProofNavigationDelegate) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(handler, forURLScheme: proofScheme)
        if let messageHandler {
            configuration.userContentController.add(messageHandler, name: "proof")
        }
        let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
        webView.navigationDelegate = delegate
        return webView
    }

    // Window placement for B1/B2/B3. Returns the window (if any) to close later.
    func attach(webView: WKWebView, mode: String) -> NSWindow? {
        switch mode {
        case "offScreenOrdered":
            let window = NSWindow(
                contentRect: NSRect(x: -10000, y: -10000, width: 800, height: 600),
                styleMask: [.titled], backing: .buffered, defer: false
            )
            window.isReleasedWhenClosed = false
            window.contentView = webView
            window.orderFront(nil)
            return window
        case "hidden":
            let window = NSWindow(
                contentRect: NSRect(x: 100, y: 100, width: 800, height: 600),
                styleMask: [.titled], backing: .buffered, defer: false
            )
            window.isReleasedWhenClosed = false
            window.contentView = webView
            window.orderOut(nil)
            return window
        default: // "none": the web view stays in no window at all.
            return nil
        }
    }

    func loadAndWaitFinish(webView: WKWebView, delegate: ProofNavigationDelegate, urlString: String) -> Bool {
        let before = delegate.didFinishCount
        webView.load(URLRequest(url: URL(string: urlString)!))
        return pumpUntil(timeout: perAttemptTimeout) { delegate.didFinishCount > before }
    }

    func waitForContent(webView: WKWebView) -> Bool {
        let script = """
        (() => { const p = document.querySelectorAll('.para').length; const l = document.querySelectorAll('.line').length;
        const img = document.querySelector('img');
        return JSON.stringify({ paras: p, lines: l, imgLoaded: !!(img && img.complete && img.naturalWidth > 0) }); })()
        """
        var ready = false
        let deadline = Date().addingTimeInterval(perAttemptTimeout)
        while Date() < deadline && !ready {
            webView.evaluateJavaScript(script) { value, _ in
                if let text = value as? String,
                   let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                   (object["paras"] as? Int) == 200, (object["lines"] as? Int) == 50 {
                    ready = true
                }
            }
            if !ready { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        }
        return ready
    }

    func waitForOuterContent(webView: WKWebView) -> Bool {
        let script = """
        (() => { const f = document.querySelector('iframe'); if (!f || !f.contentDocument) return JSON.stringify({ ready: false });
        return JSON.stringify({ ready: f.contentDocument.querySelectorAll('.para').length === 200 }); })()
        """
        var ready = false
        let deadline = Date().addingTimeInterval(perAttemptTimeout)
        while Date() < deadline && !ready {
            webView.evaluateJavaScript(script) { value, _ in
                if let text = value as? String,
                   let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                   (object["ready"] as? Bool) == true {
                    ready = true
                }
            }
            if !ready { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        }
        return ready
    }

    func printOperationAttempt(id: String, kind: String, method: String, webView: WKWebView, docWindow: NSWindow?, outURL: URL) -> [String: Any] {
        let start = Date()
        guard #available(macOS 11.0, *) else {
            return errorResult(id: id, kind: kind, method: method, durationMs: elapsedMs(start), pdfPath: outURL.path, error: "printOperation(with:) needs macOS 11+")
        }
        // `run()` holds this thread, and may never come back: each attempt is a
        // process of its own (`--only`), which the workflow ends after its limit.
        let info = NSPrintInfo()
        info.jobDisposition = .save
        info.jobSavingURL = outURL
        info.paperSize = NSSize(width: 612, height: 792)
        let operation = webView.printOperation(with: info)
        operation.showsPrintPanel = false
        operation.showsProgressPanel = false
        operation.printInfo.jobDisposition = .save
        operation.printInfo.jobSavingURL = outURL
        // The view of a web view has no size of its own until it is given one.
        operation.view?.frame = webView.bounds
        var runOK: Bool?
        if method == "printOperation-run" {
            runOK = operation.run()
        } else {
            let recorder = PrintRunRecorder()
            if let docWindow {
                operation.runModal(
                    for: docWindow, delegate: recorder,
                    didRun: #selector(PrintRunRecorder.printOperationDidRun(_:success:contextInfo:)),
                    contextInfo: nil
                )
                // It comes back at once, and tells the delegate at the end.
                _ = pumpUntil(timeout: perAttemptTimeout) { recorder.called }
                runOK = recorder.called ? recorder.success : false
            } else {
                runOK = false
            }
        }
        let duration = elapsedMs(start)
        guard duration <= Int(perAttemptTimeout * 1000), FileManager.default.fileExists(atPath: outURL.path) else {
            if duration > Int(perAttemptTimeout * 1000) {
                return errorResult(id: id, kind: kind, method: method, durationMs: duration, pdfPath: outURL.path, error: "print operation exceeded \(Int(perAttemptTimeout)) s")
            }
            return errorResult(id: id, kind: kind, method: method, durationMs: duration, pdfPath: outURL.path, error: "no PDF file (run returned \(runOK ?? false))")
        }
        return analyzePDFFile(url: outURL, id: id, kind: kind, method: method, durationMs: duration)
    }

    func createPDFAttempt(id: String, kind: String, webView: WKWebView, outURL: URL) -> [String: Any] {
        let start = Date()
        guard #available(macOS 11.0, *) else {
            return errorResult(id: id, kind: kind, method: "createPDF", durationMs: elapsedMs(start), pdfPath: outURL.path, error: "createPDF needs macOS 11+")
        }
        var finished = false
        var pdfData: Data?
        var failure: String?
        webView.createPDF(configuration: WKPDFConfiguration()) { result in
            finished = true
            switch result {
            case .success(let data): pdfData = data
            case .failure(let error): failure = error.localizedDescription
            }
        }
        let completed = pumpUntil(timeout: perAttemptTimeout) { finished }
        let duration = elapsedMs(start)
        guard completed else {
            return errorResult(id: id, kind: kind, method: "createPDF", durationMs: duration, pdfPath: outURL.path, error: "createPDF timed out after \(Int(perAttemptTimeout)) s")
        }
        guard let data = pdfData, !data.isEmpty else {
            return errorResult(id: id, kind: kind, method: "createPDF", durationMs: duration, pdfPath: outURL.path, error: failure ?? "createPDF returned no data")
        }
        do {
            try data.write(to: outURL)
        } catch {
            return errorResult(id: id, kind: kind, method: "createPDF", durationMs: duration, pdfPath: outURL.path, error: "cannot write PDF: \(error.localizedDescription)")
        }
        return analyzePDF(data: data, id: id, kind: kind, method: "createPDF", durationMs: duration, pdfPath: outURL.path)
    }

    func runBVariant(kind: String, mode: String) {
        for method in ["printOperation-run", "printOperation-runModal", "createPDF"] {
            if overallExpired() { aborted = true; return }
            let id = "\(kind)-\(method)"
            if let only, only != id { continue }
            let outURL = outDir.appendingPathComponent("\(id).pdf")
            try? FileManager.default.removeItem(at: outURL)
            let handler = makeHandler()
            let delegate = ProofNavigationDelegate()
            let webView = makeWebView(handler: handler, messageHandler: nil, delegate: delegate)
            let window = attach(webView: webView, mode: mode)
            var docWindow = window
            if mode == "none" && method == "printOperation-runModal" {
                // runModal(for:) takes an NSWindow; the web view itself stays windowless.
                docWindow = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
                docWindow?.isReleasedWhenClosed = false
            }
            let loaded = loadAndWaitFinish(webView: webView, delegate: delegate, urlString: "\(proofScheme)://page/index.html")
            let ready = loaded && waitForContent(webView: webView)
            let result: [String: Any]
            if !ready {
                result = errorResult(id: id, kind: kind, method: method, durationMs: 0, pdfPath: outURL.path, error: "page did not finish loading / content not ready")
            } else if method == "createPDF" {
                result = createPDFAttempt(id: id, kind: kind, webView: webView, outURL: outURL)
            } else {
                result = printOperationAttempt(id: id, kind: kind, method: method, webView: webView, docWindow: docWindow, outURL: outURL)
            }
            attempts.append(result)
            emit(result)
            if let window { window.close() }
            if let docWindow, let window, docWindow !== window { docWindow.close() }
            else if let docWindow, window == nil { docWindow.close() }
        }
    }

    func runC() {
        for method in ["printOperation-run", "printOperation-runModal"] {
            if overallExpired() { aborted = true; return }
            let id = "C-\(method)"
            if let only, only != id { continue }
            let outURL = outDir.appendingPathComponent("\(id).pdf")
            try? FileManager.default.removeItem(at: outURL)
            let handler = makeHandler()
            let delegate = ProofNavigationDelegate()
            let webView = makeWebView(handler: handler, messageHandler: nil, delegate: delegate)
            // Windowless outer page; printOperation of the outer web view, with
            // only the iframe showing on paper (outer @media print hides the rest).
            let loaded = loadAndWaitFinish(webView: webView, delegate: delegate, urlString: "\(proofScheme)://page/outer.html")
            let ready = loaded && waitForOuterContent(webView: webView)
            var result: [String: Any]
            if !ready {
                result = errorResult(id: id, kind: "C", method: method, durationMs: 0, pdfPath: outURL.path, error: "outer page / iframe did not finish loading")
            } else {
                let docWindow = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
                docWindow.isReleasedWhenClosed = false
                result = printOperationAttempt(id: id, kind: "C", method: method, webView: webView, docWindow: docWindow, outURL: outURL)
                docWindow.close()
            }
            // C-specific check: the outer marker must not be on the paper.
            if var mutable = result as? [String: Any], let data = try? Data(contentsOf: outURL), let document = PDFDocument(data: data) {
                var outerText = ""
                for index in 0..<document.pageCount { outerText += "\n" + (document.page(at: index)?.string ?? "") }
                mutable["outerMarkPresent"] = outerText.contains("OUTER-OUTSIDE-FRAME-MARKER-9999")
                result = mutable
            }
            attempts.append(result)
            emit(result)
        }
    }

    func runP6() {
        // 1) A message handler added only to the first web view.
        let handler = makeHandler()
        let firstHandler = ProofMessageHandler()
        let firstDelegate = ProofNavigationDelegate()
        let firstView = makeWebView(handler: handler, messageHandler: firstHandler, delegate: firstDelegate)
        _ = loadAndWaitFinish(webView: firstView, delegate: firstDelegate, urlString: "\(proofScheme)://page/index.html")
        firstView.evaluateJavaScript("window.webkit.messageHandlers.proof.postMessage('hello-from-first')") { _, _ in }
        _ = pumpUntil(timeout: 5) { !firstHandler.messages.isEmpty }
        let firstReceived = firstHandler.messages.contains("hello-from-first")

        let secondDelegate = ProofNavigationDelegate()
        let secondView = makeWebView(handler: handler, messageHandler: nil, delegate: secondDelegate)
        _ = loadAndWaitFinish(webView: secondView, delegate: secondDelegate, urlString: "\(proofScheme)://page/index.html")
        var secondPresent: Any? = NSNull()
        secondView.evaluateJavaScript("window.webkit.messageHandlers.proof ? 'present' : 'absent'") { value, _ in
            secondPresent = value
        }
        _ = pumpUntil(timeout: 3) { secondPresent != nil && !(secondPresent is NSNull) }
        secondView.evaluateJavaScript("try { window.webkit.messageHandlers.proof.postMessage('from-second'); } catch (e) { }") { _, _ in }
        _ = pumpUntil(timeout: 2) { true }
        let handlerResult: [String: Any] = [
            "kind": "P6", "check": "script-message-handler-isolation",
            "firstReceived": firstReceived,
            "secondHandlerPresent": (secondPresent as? String) ?? "unknown",
            "secondDeliveredToFirstHandler": firstHandler.messages.contains("from-second"),
        ]
        p6.append(handlerResult)
        emit(handlerResult)

        // 2) Navigation refusal on the print web view (fresh, no handler).
        let probeDelegate = ProofNavigationDelegate()
        let probeView = makeWebView(handler: makeHandler(), messageHandler: nil, delegate: probeDelegate)
        _ = loadAndWaitFinish(webView: probeView, delegate: probeDelegate, urlString: "\(proofScheme)://page/index.html")
        let actions: [(String, String)] = [
            ("window.open", "window.open('https://example.com/open', '_blank')"),
            ("link-target-blank", "document.querySelector('a.blank-link').click()"),
            ("form-submit", "document.querySelector('form#external-form').submit()"),
            ("location-assign", "location.href = 'https://example.com/location'"),
        ]
        for (label, script) in actions {
            let before = probeDelegate.decisions.count
            let urlBefore = probeView.url?.absoluteString ?? ""
            probeView.evaluateJavaScript(script) { _, _ in }
            let decided = pumpUntil(timeout: 5) { probeDelegate.decisions.count > before }
            let last = probeDelegate.decisions.last
            let record: [String: Any] = [
                "kind": "P6", "check": "navigation-refusal", "action": label,
                "decided": decided,
                "decision": last?.decision as Any? ?? NSNull(),
                "targetFrameNil": last?.targetFrameNil as Any? ?? NSNull(),
                "url": last?.url as Any? ?? NSNull(),
                "stayedOnProofPage": (probeView.url?.absoluteString ?? "") == urlBefore,
            ]
            p6.append(record)
            emit(record)
        }
    }

    func reportEnvironment() {
        // Environment (P5): macOS version, WebKit bundle version if readable,
        // and the user agent the web view reports (carries WebKit/ and Version/).
        let handler = makeHandler()
        let probeDelegate = ProofNavigationDelegate()
        let probeView = makeWebView(handler: handler, messageHandler: nil, delegate: probeDelegate)
        _ = loadAndWaitFinish(webView: probeView, delegate: probeDelegate, urlString: "\(proofScheme)://page/index.html")
        var userAgent: Any = NSNull()
        probeView.evaluateJavaScript("navigator.userAgent") { value, _ in
            userAgent = value as Any? ?? NSNull()
        }
        _ = pumpUntil(timeout: 5) { !(userAgent is NSNull) }
        let webkitBundleVersion = Bundle(path: "/System/Library/Frameworks/WebKit.framework")?
            .object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        emit([
            "kind": "environment",
            "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
            "webkitBundleVersion": webkitBundleVersion as Any? ?? NSNull(),
            "userAgent": userAgent,
            "fontSource": fontSource as Any? ?? NSNull(),
            "perAttemptTimeoutSeconds": Int(perAttemptTimeout),
            "overallTimeoutSeconds": Int(overallTimeout),
        ])
    }

    func run() -> Int32 {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.finishLaunching()
        if let found = findSystemFont() { fontSource = found.0 }

        if only == nil || only == "env" { reportEnvironment() }

        runBVariant(kind: "B1", mode: "none")
        if !aborted { runBVariant(kind: "B2", mode: "offScreenOrdered") }
        if !aborted { runBVariant(kind: "B3", mode: "hidden") }
        if !aborted { runC() }
        if !aborted && (only == nil || only == "P6") { runP6() }
        if only != nil { return 0 }

        // Final table (human-readable, also in the log).
        emitLine("# page-pdf-proof summary")
        emitLine("| id | method | status | ms | pages | paras | lines | printMark | screenMark | background | image | fonts |")
        emitLine("|---|---|---|---|---|---|---|---|---|---|---|---|")
        for attempt in attempts {
            emitLine("| \(attempt["id"] ?? "") | \(attempt["method"] ?? "") | \(attempt["status"] ?? "") | \(attempt["durationMs"] ?? "") | \(attempt["pageCount"] ?? "") | \(attempt["paragraphsFound"] ?? "") | \(attempt["linesFound"] ?? "") | \(attempt["printMark"] ?? "") | \(attempt["screenMark"] ?? "") | \(attempt["backgroundFound"] ?? "") | \(attempt["imageFound"] ?? "") | \(attempt["fonts"] ?? "") |")
        }
        emitLine("# P6")
        for item in p6 {
            emitLine("\(item)")
        }
        if aborted { emitLine("aborted: overall timeout (\(Int(overallTimeout)) s)") }

        let allAttemptsCompleted = !attempts.isEmpty && attempts.allSatisfy { ($0["status"] as? String) == "completed" }
        var p6OK = true
        for item in p6 {
            if (item["check"] as? String) == "script-message-handler-isolation" {
                if (item["firstReceived"] as? Bool) != true { p6OK = false }
                if (item["secondHandlerPresent"] as? String) != "absent" { p6OK = false }
                if (item["secondDeliveredToFirstHandler"] as? Bool) == true { p6OK = false }
            } else if (item["decision"] as? String) != "cancel" || (item["decided"] as? Bool) != true {
                p6OK = false
            }
        }
        return (!aborted && allAttemptsCompleted && p6OK) ? 0 : 1
    }
}

@main
struct ProofMain {
    static func main() {
        var outDir = URL(fileURLWithPath: ".tmp/mac-page-pdf", isDirectory: true)
        var timeout: TimeInterval = 30
        var overall: TimeInterval = 600
        var only: String?
        let args = Array(CommandLine.arguments.dropFirst())
        var index = 0
        while index < args.count {
            switch args[index] {
            case "--out-dir":
                if index + 1 < args.count { outDir = URL(fileURLWithPath: args[index + 1], isDirectory: true); index += 2 }
                else { index += 1 }
            case "--only":
                if index + 1 < args.count { only = args[index + 1]; index += 2 }
                else { index += 1 }
            case "--timeout":
                if index + 1 < args.count, let value = TimeInterval(args[index + 1]) { timeout = value; index += 2 }
                else { index += 1 }
            case "--overall-timeout":
                if index + 1 < args.count, let value = TimeInterval(args[index + 1]) { overall = value; index += 2 }
                else { index += 1 }
            default:
                index += 1
            }
        }
        let code = Runner(outDir: outDir, perAttemptTimeout: timeout, overallTimeout: overall, only: only).run()
        fflush(stdout)
        exit(code)
    }
}
