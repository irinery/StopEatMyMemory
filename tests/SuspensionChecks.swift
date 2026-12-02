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

        let added = "WebProcessProxy::addExistingWebPage:"
        let one = "(pageCount=1, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0)"
        let two = "(pageCount=2, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0)"
        precondition(Suspension.exclusiveEvidence("\(added)\n\(one)"))
        precondition(!Suspension.exclusiveEvidence("\(added)\n\(one)\n\(two)"))
        precondition(!Suspension.exclusiveEvidence("\(added)\n\(added)\n\(one)"))
        precondition(!Suspension.exclusiveEvidence(one))

        let prelaunch = "2026-12-02 14:47:46.262 Df Safari[20756:c9dbec] 0x11b7ba900 - [PID=0] \(added)"
        let launch = "2026-12-02 14:47:46.291 Df Safari[20756:c9dbec] 0x11b7ba900 - [PID=123] WebProcessProxy::didFinishLaunching:"
        let count = "2026-12-02 14:47:46.350 Df Safari[20756:c9dbec] 0x11b7ba900 - [PID=123] WebProcessProxy::canTerminateAuxiliaryProcess: \(one)"
        let trace = [prelaunch, launch, count]
        precondition(Suspension.exclusiveEvidence(trace.joined(separator: "\n"), pid: 123))
        precondition(!Suspension.exclusiveEvidence([prelaunch, prelaunch, launch, count].joined(separator: "\n"), pid: 123))
        let differentProxy = prelaunch.replacingOccurrences(of: "0x11b7ba900", with: "0x22b7ba900")
        precondition(!Suspension.exclusiveEvidence([differentProxy, launch, count].joined(separator: "\n"), pid: 123))
        let earlier = prelaunch.replacingOccurrences(of: "14:47:46.262", with: "14:47:44.262")
        precondition(!Suspension.exclusiveEvidence([earlier, launch, count].joined(separator: "\n"), pid: 123))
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
}
