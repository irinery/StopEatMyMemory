import Foundation
import Darwin
import CryptoKit

enum Suspension {
    static let limitKiB = 2 * 1024 * 1024
    static let webContent = #"^/System/Library/Frameworks/WebKit\.framework/(?:Versions/[^/]+/)?XPCServices/com\.apple\.WebKit\.WebContent\.xpc/Contents/MacOS/com\.apple\.WebKit\.WebContent$"#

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
        return processInfo(String(decoding: data, as: UTF8.self))
    }

    static func processInfo(_ row: String) -> ProcessInfo? {
        let fields = row.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(maxSplits: 7, whereSeparator: \.isWhitespace)
        guard fields.count == 8, let uid = uid_t(fields[0]), let rss = Int(fields[1]) else { return nil }
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.dateFormat = "EEE MMM d HH:mm:ss yyyy"
        guard let started = date.date(from: fields[2...6].joined(separator: " ")) else { return nil }
        return ProcessInfo(uid: uid, rss: rss, started: started,
                           path: fields[7].trimmingCharacters(in: .whitespaces))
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

    static func exclusiveEvidence(_ log: String, pid: Int32) -> Bool {
        let lines = log.split(separator: "\n")
        let pidMarker = "[PID=\(pid)]"
        let processLines = lines.filter { $0.contains(pidMarker) }
        let launches = processLines.filter { $0.contains("WebProcessProxy::didFinishLaunching:") }
        let prefix = try! NSRegularExpression(pattern: #"^(.{23})\s+\S+\s+(Safari\[\d+:)[^\]]+\].* (0x[0-9a-fA-F]+) - \[PID="#)

        // WebKit can attach the initial page before the OS assigns the child PID.
        // Match that event to the same Safari process and proxy right before launch.
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        clock.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        func identity(_ line: Substring) -> (time: Date, proxy: String)? {
            let event = String(line)
            let fields = event as NSString
            guard let match = prefix.firstMatch(in: event, range: NSRange(location: 0, length: fields.length)),
                  let time = clock.date(from: fields.substring(with: match.range(at: 1))) else { return nil }
            let proxy = fields.substring(with: match.range(at: 2)) + fields.substring(with: match.range(at: 3))
            return (time, proxy)
        }
        var evidence = processLines
        if launches.count == 1, let launch = identity(launches[0]) {
            evidence += lines.filter { line in
                guard line.contains("[PID=0] WebProcessProxy::addExistingWebPage:"),
                      let added = identity(line), added.proxy == launch.proxy else { return false }
                let elapsed = launch.time.timeIntervalSince(added.time)
                return elapsed >= 0 && elapsed <= 1
            }
        }
        return exclusiveEvidence(evidence.joined(separator: "\n"))
    }

    static func exclusive(_ pid: Int32, since: Date) throws -> Bool {
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let source = #"process == "Safari" AND subsystem == "com.apple.WebKit" AND category == "Process""#
        let predicate = source + #" AND eventMessage CONTAINS "[PID="# + String(pid)
            + #"]" AND (eventMessage CONTAINS "pageCount=" OR eventMessage CONTAINS "addExistingWebPage:" OR eventMessage CONTAINS "didFinishLaunching:")"#
        let start = date.string(from: since.addingTimeInterval(-1))
        let options = ["show", "--start", start, "--style", "compact"]
        let data = try command("/usr/bin/log", options + ["--predicate", predicate], timeout: 8)
        let history = String(decoding: data, as: UTF8.self)
        guard history.contains("WebProcessProxy::didFinishLaunching:") else { return exclusiveEvidence(history) }

        let end = date.string(from: since.addingTimeInterval(2))
        let prelaunch = source + #" AND eventMessage CONTAINS "[PID=0] WebProcessProxy::addExistingWebPage:""#
        let early = try command("/usr/bin/log", options + ["--end", end, "--predicate", prelaunch], timeout: 5)
        return exclusiveEvidence(history + "\n" + String(decoding: early, as: UTF8.self), pid: pid)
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

    static func tabKey(url: String, name: String) -> String {
        measurementKey(url + "\n" + name)
    }

    static func measurementKey(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func residentMemory(for pids: Set<Int32>) throws -> [Int32: Int] {
        guard !pids.isEmpty else { return [:] }
        let data = try command("/bin/ps", ["-axo", "pid=,uid=,rss=,comm="], timeout: 2)
        let executable = try! NSRegularExpression(pattern: webContent)
        return String(decoding: data, as: UTF8.self).split(separator: "\n").reduce(into: [:]) { result, row in
            let fields = row.split(maxSplits: 3, whereSeparator: \.isWhitespace)
            guard fields.count == 4, let pid = Int32(fields[0]), pids.contains(pid),
                  uid_t(fields[1]) == getuid(), let rss = Int(fields[2]) else { return }
            let path = String(fields[3])
            if executable.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil {
                result[pid] = rss
            }
        }
    }

    static func inventory(_ request: [String: Any], tabs: [Tab], memory: [Int32: Int]) -> [String: Any] {
        let keys = Set(request["keys"] as? [String] ?? [])
        let titled = tabs.map { (tab: $0, process: title($0.title)) }
        let pidCounts = Dictionary(grouping: titled.compactMap { $0.process.pid }, by: { $0 }).mapValues(\.count)
        let urlCounts = Dictionary(grouping: tabs, by: \.url).mapValues(\.count)
        var matches: [String: [String: Any]] = [:]
        var measured = 0
        var webTabs = 0
        for (tab, process) in titled {
            guard let scheme = URLComponents(string: tab.url)?.scheme, ["http", "https"].contains(scheme) else { continue }
            webTabs += 1
            guard let pid = process.pid, let rss = memory[pid] else { continue }
            measured += 1
            let unique = pidCounts[pid] == 1 && urlCounts[tab.url] == 1
            let data: [String: Any] = ["rssKiB": rss, "pid": pid,
                                       "manualEligible": unique, "canSuspend": !tab.selected && unique]
            let titleKey = tabKey(url: tab.url, name: process.name)
            if keys.contains(titleKey) { matches[titleKey] = data }
            if urlCounts[tab.url] == 1 {
                let urlKey = measurementKey(tab.url)
                if keys.contains(urlKey) { matches[urlKey] = data }
            }
        }
        return ["totalKiB": memory.values.reduce(0, +), "largestKiB": memory.values.max() ?? 0,
                "measuredTabs": measured, "webTabs": webTabs, "matches": matches]
    }

    static func inventory(_ request: [String: Any]) throws -> [String: Any] {
        let tabs = try tabs()
        let memory = try residentMemory(for: Set(tabs.compactMap { title($0.title).pid }))
        return inventory(request, tabs: tabs, memory: memory)
    }

    static func suspend(_ request: [String: Any]) throws -> [String: Any] {
        func skip(_ reason: String) -> [String: Any] { ["suspended": false, "reason": reason] }

        guard let url = request["url"] as? String, let name = request["title"] as? String,
              let minimum = request["minimumMiB"] as? Int, (0...1_048_576).contains(minimum),
              let address = URLComponents(string: url), let scheme = address.scheme,
              ["http", "https"].contains(scheme), address.host != nil else { return skip("invalid-request") }

        let snapshot = try tabs()
        guard let pid = target(in: snapshot, url: url, name: name) else { return skip("tab-not-confirmed") }
        if let expected = request["expectedPID"] as? Int32, expected != pid { return skip("process-changed") }
        guard let before = process(pid), before.uid == getuid(), before.path.range(of: webContent, options: .regularExpression) != nil
        else { return skip("not-webcontent") }
        guard before.rss >= minimum * 1024 else { return skip("below-threshold") }
        guard try exclusive(pid, since: before.started), target(in: try tabs(), url: url, name: name) == pid
        else { return skip("page-not-exclusive") }

        guard let current = process(pid), current.started == before.started, current.uid == before.uid,
              current.path == before.path, current.rss >= minimum * 1024 else { return skip("process-changed") }
        if request["pressure"] as? Bool == true {
            let memory = try residentMemory(for: Set(snapshot.compactMap { title($0.title).pid }))
            guard memory.values.reduce(0, +) > limitKiB else { return skip("budget-recovered") }
        }
        guard Darwin.kill(pid, SIGKILL) == 0 else { return skip("signal-failed") }
        return ["suspended": true, "releasedKiB": current.rss]
    }
}
