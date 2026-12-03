import Foundation

/// Retains only process identities and page counts seen during uninterrupted live capture.
struct WebKitProcessEvidence {
    private struct Event: Decodable {
        let eventType: String
        let processID: Int32?
        let processImagePath: String?
        let timestamp: String?
        let eventMessage: String?
    }

    private struct Proxy: Equatable, Hashable {
        let safariPID: Int32
        let address: String
    }

    private struct Process {
        let proxy: Proxy
        let launched: Date
        var lastEvent: Date
        var attachments: Int
        var onePage = false
    }

    private static let message = try! NSRegularExpression(
        pattern: #"^(0x[0-9a-fA-F]+) - \[PID=(\d+)\] WebProcessProxy::([A-Za-z]+):(?: (.*))?$"#
    )
    private static let pageCounts = try! NSRegularExpression(
        pattern: #"\(pageCount=1, remotePageCount=0, provisionalPageCount=0, suspendedPageCount=0(?:, frameProcessCount=0)?(?=, m_|\))"#
    )

    private let clock: DateFormatter = {
        let result = DateFormatter()
        result.locale = Locale(identifier: "en_US_POSIX")
        result.dateFormat = "yyyy-MM-dd HH:mm:ss.SSSSSSZ"
        return result
    }()

    private let capacity = 512
    private var prelaunch: [Proxy: (time: Date, count: Int)] = [:]
    private var processes: [Int32: Process] = [:]

    mutating func consume(_ line: Data) {
        if line.isEmpty || line.starts(with: "Filtering the log data using ".utf8) { return }
        // A dropped-message notification, unknown frame, or invalid event breaks continuity.
        guard let event = try? JSONDecoder().decode(Event.self, from: line), event.eventType == "logEvent",
              let safariPID = event.processID, safariPID > 0,
              event.processImagePath?.hasSuffix("/Safari.app/Contents/MacOS/Safari") == true,
              let timestamp = event.timestamp.flatMap(clock.date(from:)),
              let message = event.eventMessage else {
            reset()
            return
        }

        let fields = message as NSString
        guard let match = Self.message.firstMatch(in: message, range: NSRange(location: 0, length: fields.length)),
              let pid = Int32(fields.substring(with: match.range(at: 2))) else {
            reset()
            return
        }
        let proxy = Proxy(safariPID: safariPID, address: fields.substring(with: match.range(at: 1)))
        let action = fields.substring(with: match.range(at: 3))
        if pid == 0 {
            if action == "addExistingWebPage" {
                prelaunch = prelaunch.filter { timestamp.timeIntervalSince($0.value.time) <= 1 }
                if prelaunch.count >= capacity { prelaunch.removeAll() }
                let count = (prelaunch[proxy]?.count ?? 0) + 1
                prelaunch[proxy] = (timestamp, count)
            }
            return
        }

        if action == "didFinishLaunching" {
            let initial = prelaunch.removeValue(forKey: proxy)
            let attachments = initial.map { (0...1).contains(timestamp.timeIntervalSince($0.time)) ? $0.count : 0 } ?? 0
            // A proxy and a child PID can each be reused. Bind both to this launch.
            processes = processes.filter { $0.value.proxy != proxy }
            if processes.count >= capacity, let oldest = processes.min(by: { $0.value.launched < $1.value.launched }) {
                processes.removeValue(forKey: oldest.key)
            }
            processes[pid] = Process(proxy: proxy, launched: timestamp, lastEvent: timestamp, attachments: attachments)
            return
        }

        guard var process = processes[pid] else { return }
        guard process.proxy == proxy, timestamp >= process.lastEvent else {
            processes.removeValue(forKey: pid)
            return
        }
        process.lastEvent = timestamp
        switch action {
        case "addExistingWebPage":
            process.attachments += 1
            process.onePage = false
        case "removeWebPage":
            processes.removeValue(forKey: pid)
            return
        case "canTerminateAuxiliaryProcess":
            process.onePage = Self.pageCounts.firstMatch(
                in: message, range: NSRange(location: 0, length: fields.length)
            ) != nil
        default:
            return
        }
        processes[pid] = process
    }

    func isExclusive(_ pid: Int32, started: Date) -> Bool {
        guard let process = processes[pid] else { return false }
        // ps reports the start to whole seconds. Ignore events from another lifetime of this PID.
        return (0..<3).contains(process.launched.timeIntervalSince(started)) &&
            process.attachments == 1 && process.onePage
    }

    mutating func reset() {
        prelaunch.removeAll(keepingCapacity: true)
        processes.removeAll(keepingCapacity: true)
    }
}

final class WebKitProcessMonitor {
    private let queue = DispatchQueue(label: "com.irinery.StopEatMyMemory.webkit")
    private var evidence = WebKitProcessEvidence()
    private var pending = Data()
    private var process: Process?
    private var source: DispatchSourceRead?
    private var enabled = false

    func start() {
        queue.async {
            guard !self.enabled else { return }
            self.enabled = true
            self.launch()
        }
    }

    func stop() {
        queue.sync {
            enabled = false
            if let process { end(process) }
        }
    }

    func isExclusive(_ pid: Int32, _ started: Date) -> Bool {
        queue.sync {
            process?.isRunning == true && evidence.isExclusive(pid, started: started)
        }
    }

    private func launch() {
        let process = Process()
        let pipe = Pipe()
        let output = pipe.fileHandleForReading
        process.executableURL = URL(fileURLWithPath: "/usr/bin/log")
        process.arguments = [
            "stream", "--style", "ndjson", "--level", "default", "--color", "none", "--no-backtrace",
            "--predicate", #"process == "Safari" AND subsystem == "com.apple.WebKit" AND category == "Process" AND (eventMessage CONTAINS "WebProcessProxy::didFinishLaunching:" OR eventMessage CONTAINS "WebProcessProxy::addExistingWebPage:" OR eventMessage CONTAINS "WebProcessProxy::removeWebPage:" OR eventMessage CONTAINS "WebProcessProxy::canTerminateAuxiliaryProcess:")"#,
        ]
        process.standardOutput = pipe
        process.standardError = pipe
        self.process = process
        let source = DispatchSource.makeReadSource(fileDescriptor: output.fileDescriptor, queue: queue)
        source.setEventHandler { [weak self, weak process] in
            guard let self, let process, self.process === process else { return }
            let data = output.availableData
            if data.isEmpty { self.end(process) }
            else { self.read(data, from: process) }
        }
        source.setCancelHandler { try? output.close() }
        self.source = source
        process.terminationHandler = { [weak self] finished in
            self?.queue.async { [weak self] in self?.end(finished) }
        }
        source.activate()
        do { try process.run() }
        catch { end(process) }
    }

    private func read(_ data: Data, from process: Process) {
        let maximumLine = 32 * 1024
        pending.append(data)
        while let newline = pending.firstIndex(of: 10) {
            let line = pending.prefix(upTo: newline)
            guard line.count <= maximumLine else { end(process); return }
            evidence.consume(line)
            pending.removeSubrange(...newline)
        }
        if pending.count > maximumLine { end(process) }
    }

    private func end(_ process: Process) {
        guard self.process === process else { return }
        self.process = nil
        source?.cancel()
        source = nil
        if process.isRunning { process.terminate() }
        evidence.reset()
        pending.removeAll(keepingCapacity: true)
        if enabled {
            queue.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard let self, self.enabled, self.process == nil else { return }
                self.launch()
            }
        }
    }
}
