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

        let added = "WebProcessProxy::addExistingWebPage:"
        let one = "(pageCount=1, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0)"
        let two = "(pageCount=2, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0)"
        precondition(Suspension.exclusiveEvidence("\(added)\n\(one)"))
        precondition(!Suspension.exclusiveEvidence("\(added)\n\(one)\n\(two)"))
        precondition(!Suspension.exclusiveEvidence("\(added)\n\(added)\n\(one)"))
        precondition(!Suspension.exclusiveEvidence(one))
        print("Validação nativa de título, seleção, PID compartilhado e logs passou.")
    }
}
