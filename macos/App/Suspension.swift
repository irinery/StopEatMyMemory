import Foundation
import Darwin

enum Suspension {
    struct Tab: Decodable {
        let url: String
        let title: String
        let selected: Bool
    }

    struct ProcessInfo {
        let uid: uid_t
        let rss: Int
        let started: Date
        let path: String
    }

    enum CommandError: LocalizedError {
        case failed(String)

        var errorDescription: String? {
            if case let .failed(message) = self { return message }
            return nil
        }
    }

    static func command(_ path: String, _ arguments: [String], timeout: Double) throws -> Data {
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        process.environment = Foundation.ProcessInfo.processInfo.environment.merging(["LC_ALL": "C"]) { _, value in value }
        process.standardOutput = output
        process.standardError = output
        try process.run()
        let deadline = DispatchWorkItem {
            if process.isRunning { process.terminate() }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline)
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        deadline.cancel()
        guard process.terminationStatus == 0 else {
            throw CommandError.failed(String(decoding: data, as: UTF8.self))
        }
        return data
    }

    static func tabs(timeout: Double = 3) throws -> [Tab] {
        guard let script = Bundle.main.url(forResource: "safari-tabs", withExtension: "js") else {
            throw CommandError.failed("O script de consulta do Safari não está no app.")
        }
        let data = try command("/usr/bin/osascript", ["-l", "JavaScript", script.path], timeout: timeout)
        return try JSONDecoder().decode([Tab].self, from: data)
    }

    static func title(_ value: String) -> (pid: Int32?, name: String) {
        for (pattern, pidIndex, nameIndex) in [
            (#"^\[WP ([1-9][0-9]*)\]\s+(.*)$"#, 1, 2),
            (#"^(.*?)\s+\[WP ([1-9][0-9]*)\]$"#, 2, 1),
        ] {
            let regex = try! NSRegularExpression(pattern: pattern)
            if let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)),
               let pidRange = Range(match.range(at: pidIndex), in: value),
               let nameRange = Range(match.range(at: nameIndex), in: value) {
                return (Int32(value[pidRange]), String(value[nameRange]))
            }
        }
        return (nil, value)
    }

    static func target(in tabs: [Tab], url: String, name: String) -> Int32? {
        let matches = tabs.filter { $0.url == url }
        guard matches.count == 1, let tab = matches.first, !tab.selected else { return nil }
        let found = title(tab.title)
        guard let pid = found.pid, found.name == name,
              tabs.filter({ title($0.title).pid == pid }).count == 1 else { return nil }
        return pid
    }

    static func process(_ pid: Int32) -> ProcessInfo? {
        guard let data = try? command("/bin/ps", ["-p", String(pid), "-o", "uid=", "-o", "rss=", "-o", "lstart=", "-o", "comm="], timeout: 2) else { return nil }
        let fields = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            .split(maxSplits: 7, whereSeparator: \.isWhitespace)
        guard fields.count == 8, let uid = uid_t(fields[0]), let rss = Int(fields[1]) else { return nil }
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.dateFormat = "EEE MMM d HH:mm:ss yyyy"
        guard let started = date.date(from: fields[2...6].joined(separator: " ")) else { return nil }
        return ProcessInfo(uid: uid, rss: rss, started: started, path: String(fields[7]))
    }

    static func exclusiveEvidence(_ log: String) -> Bool {
        guard log.components(separatedBy: "WebProcessProxy::addExistingWebPage:").count == 2 else { return false }
        let regex = try! NSRegularExpression(
            pattern: #"\(pageCount=(\d+), remotePageCount=(\d+), provisionalPageCount=(\d+), suspendedPageCount=(\d+)"#
        )
        guard let match = regex.matches(in: log, range: NSRange(log.startIndex..., in: log)).last else { return false }
        return (1...4).compactMap { index in Range(match.range(at: index), in: log).map { String(log[$0]) } }
            == ["1", "0", "0", "0"]
    }

    static func exclusive(_ pid: Int32, since: Date) throws -> Bool {
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let predicate = #"process == "Safari" AND subsystem == "com.apple.WebKit" AND eventMessage CONTAINS "[PID="#
            + String(pid) + #"]" AND (eventMessage CONTAINS "pageCount=" OR eventMessage CONTAINS "addExistingWebPage:")"#
        let data = try command("/usr/bin/log", ["show", "--start", date.string(from: since), "--style", "compact", "--predicate", predicate], timeout: 5)
        return exclusiveEvidence(String(decoding: data, as: UTF8.self))
    }

    static func check(timeout: Double = 3) -> [String: Any] {
        do {
            let count = try tabs(timeout: timeout).filter { title($0.title).pid != nil }.count
            if count > 0 { return ["ok": true, "pidCount": count] }
            return ["ok": false, "error": "Abra uma página no Safari e habilite a exibição dos PIDs."]
        } catch {
            return ["ok": false, "error": "Autorize o StopEatMyMemory a controlar o Safari em Privacidade e Segurança → Automação."]
        }
    }

    static func suspend(_ request: [String: Any]) throws -> [String: Any] {
        func skip(_ reason: String) -> [String: Any] { ["suspended": false, "reason": reason] }

        guard let url = request["url"] as? String, let name = request["title"] as? String,
              let minimum = request["minimumMiB"] as? Int, (0...1_048_576).contains(minimum),
              let address = URLComponents(string: url), let scheme = address.scheme,
              ["http", "https"].contains(scheme), address.host != nil else { return skip("invalid-request") }

        guard let pid = target(in: try tabs(), url: url, name: name) else { return skip("tab-not-confirmed") }
        let webContent = #"^/System/Library/Frameworks/WebKit\.framework/(?:Versions/[^/]+/)?XPCServices/com\.apple\.WebKit\.WebContent\.xpc/Contents/MacOS/com\.apple\.WebKit\.WebContent$"#
        guard let before = process(pid), before.uid == getuid(), before.path.range(of: webContent, options: .regularExpression) != nil
        else { return skip("not-webcontent") }
        guard before.rss >= minimum * 1024 else { return skip("below-threshold") }
        guard try exclusive(pid, since: before.started), target(in: try tabs(), url: url, name: name) == pid
        else { return skip("page-not-exclusive") }

        guard let current = process(pid), current.started == before.started, current.uid == before.uid,
              current.path == before.path, current.rss >= minimum * 1024 else { return skip("process-changed") }
        guard Darwin.kill(pid, SIGKILL) == 0 else { return skip("signal-failed") }
        return ["suspended": true]
    }
}
