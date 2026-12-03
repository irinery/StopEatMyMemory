import Foundation

@main
struct SuspensionChecks {
    static func main() {
        let url = "https://example.com/"
        let safe = Suspension.Tab(url: url, title: "Example [WP 123]", selected: false)
        let selected = Suspension.Tab(url: url, title: safe.title, selected: true)
        let shared = Suspension.Tab(url: "https://example.org/", title: "Outra aba [WP 123]", selected: false)
        precondition(Suspension.target(in: [safe], url: url, name: "Example") == 123)
        precondition(Suspension.target(in: [selected], url: url, name: "Example") == nil)
        precondition(Suspension.target(in: [safe, shared], url: url, name: "Example") == nil)
        precondition(Suspension.target(in: [safe, safe], url: url, name: "Example") == nil)
        precondition(Suspension.target(in: [safe], url: url, name: "Título mudou") == nil)

        let path = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent"
        let process = Suspension.processInfo("  501   7536 Wed Dec  2 14:47:46 2026     \(path)")
        precondition(process?.uid == 501 && process?.rss == 7536 && process?.path == path)

        checkLiveEvidence()
        let key = Suspension.tabKey(url: url, name: "Example")
        let inventory = Suspension.inventory(["keys": [key]], tabs: [safe, shared], memory: [123: 1024])
        let matches = inventory["matches"] as! [String: [String: Any]]
        precondition(inventory["totalKiB"] as? Int == 1024)
        precondition(inventory["measuredTabs"] as? Int == 2)
        precondition(matches[key]?["canSuspend"] as? Bool == false)
        let only = Suspension.Tab(url: url, title: safe.title, selected: true)
        let urlKey = Suspension.measurementKey(url)
        let fallback = Suspension.inventory(["keys": [urlKey]], tabs: [only], memory: [123: 1024])
        let measuredByURL = (fallback["matches"] as! [String: [String: Any]])[urlKey]
        precondition(measuredByURL?["pid"] as? Int32 == 123)
        precondition(measuredByURL?["manualEligible"] as? Bool == true)
        precondition(measuredByURL?["canSuspend"] as? Bool == false)
        print("Validação nativa de título, seleção, PID compartilhado e logs passou.")
    }

    static func checkLiveEvidence() {
        let onePage = "(pageCount=1, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0"
        let proxy = "0x11b7ba900"
        func event(_ time: String, _ pid: Int, _ action: String, address: String = proxy, safariPID: Int = 20756) -> Data {
            try! JSONSerialization.data(withJSONObject: [
                "eventType": "logEvent",
                "processID": safariPID,
                "processImagePath": "/System/Applications/Safari.app/Contents/MacOS/Safari",
                "timestamp": "2026-12-02 14:47:" + time,
                "eventMessage": "\(address) - [PID=\(pid)] WebProcessProxy::\(action)",
            ])
        }

        let launch = event("46.291400-0300", 123, "didFinishLaunching:")
        let early = event("46.262100-0300", 0, "addExistingWebPage: webPage=0x911")
        let add = event("46.312800-0300", 123, "addExistingWebPage: webPage=0x911")
        let count = event("46.350000-0300", 123, "canTerminateAuxiliaryProcess: returns false \(onePage), m_isInProcessCache=0)")
        let lost = Data(#"{"eventType":"lossEvent"}"#.utf8)
        let birth = ISO8601DateFormatter().date(from: "2026-12-02T17:47:46Z")!

        for initialEvents in [[launch, add, count], [early, launch, count]] {
            var evidence = WebKitProcessEvidence()
            initialEvents.forEach { evidence.consume($0) }
            precondition(evidence.isExclusive(123, started: birth))
            precondition(!evidence.isExclusive(123, started: birth.addingTimeInterval(2)))
            evidence.consume(lost)
            evidence.consume(count)
            precondition(!evidence.isExclusive(123, started: birth))
        }

        let extraPage = event("46.420100-0300", 123, "addExistingWebPage: webPage=0x912")
        let remove = event("46.421000-0300", 123, "removeWebPage: webPage=0x911")
        let frames = event("46.430000-0300", 123, "canTerminateAuxiliaryProcess: returns false \(onePage), frameProcessCount=2)")
        let sharedCount = event("46.440000-0300", 123, "canTerminateAuxiliaryProcess: returns false (pageCount=2, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0)")
        let wrongProxy = event("46.262100-0300", 0, "addExistingWebPage: webPage=0x911", address: "0x99")
        let otherSafari = event("46.262100-0300", 0, "addExistingWebPage: webPage=0x911", safariPID: 42)
        for invalid in [[add, count], [launch, count], [wrongProxy, launch, count], [otherSafari, launch, count],
                        [early, early, launch, count], [launch, add, count, extraPage], [launch, add, count, remove],
                        [launch, add, count, frames], [launch, add, sharedCount, count], [launch, add, count, launch]] {
            var evidence = WebKitProcessEvidence()
            invalid.forEach { evidence.consume($0) }
            precondition(!evidence.isExclusive(123, started: birth))
        }
    }
}
