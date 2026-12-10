import Foundation
import Network

final class BridgeServer {
    private static let parkedPagePath = "/suspended"
    private static let parkedPage = """
        <!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Aba suspensa</title>
        <h1>Aba suspensa</h1><p>O StopEatMyMemory reabre a página ao selecionar esta aba.</p></html>
        """

    private let queue = DispatchQueue(label: "com.irinery.StopEatMyMemory.bridge")
    private let checks = DispatchQueue(label: "com.irinery.StopEatMyMemory.checks")
    private let webKit = WebKitProcessMonitor()
    private var listener: NWListener?
    private var connections = Set<ObjectIdentifier>()

    func start(openSetup: @escaping () -> Void, state: @escaping (String?) -> Void) throws {
        guard let key = BridgeProtocol.key(), !key.isEmpty else { throw CocoaError(.fileNoSuchFile) }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: BridgeProtocol.port)!)
        let listener = try NWListener(using: parameters)
        listener.stateUpdateHandler = { status in
            switch status {
            case .ready: state(nil)
            case let .failed(error): state(error.localizedDescription)
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self, self.connections.count < 8 else { connection.cancel(); return }
            let identifier = ObjectIdentifier(connection)
            self.connections.insert(identifier)
            connection.stateUpdateHandler = { [weak self] state in
                switch state {
                case .failed, .cancelled: self?.connections.remove(identifier)
                default: break
                }
            }
            connection.start(queue: self.queue)
            self.queue.asyncAfter(deadline: .now() + 20) { connection.cancel() }
            self.read(connection, key: key, openSetup: openSetup)
        }
        webKit.start()
        self.listener = listener
        listener.start(queue: queue)
    }

    func stop() { webKit.stop() }

    private func read(_ connection: NWConnection, key: String, openSetup: @escaping () -> Void, buffered: Data = Data()) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, complete, error in
            guard let self, error == nil else { connection.cancel(); return }
            let message = buffered + (data ?? Data())
            guard message.count <= BridgeProtocol.maxMessage else { connection.cancel(); return }
            if let newline = message.firstIndex(of: 10) {
                let line = message.prefix(upTo: newline)
                if line.elementsEqual("GET \(Self.parkedPagePath) HTTP/1.1\r".utf8) {
                    let page = Self.parkedPage
                    let headers = ["HTTP/1.1 200 OK", "Content-Type: text/html; charset=utf-8",
                                   "Content-Length: \(page.utf8.count)", "Cache-Control: no-store",
                                   "Content-Security-Policy: default-src 'none'; frame-ancestors 'none'",
                                   "Referrer-Policy: no-referrer", "Connection: close", "", ""].joined(separator: "\r\n")
                    connection.send(content: Data((headers + page).utf8), completion: .contentProcessed { _ in connection.cancel() })
                    return
                }
                guard let request = try? BridgeProtocol.object(line),
                      let sentKey = request["key"] as? String, self.matches(sentKey, key) else {
                    connection.cancel()
                    return
                }
                self.checks.async {
                    let response: [String: Any]
                    switch request["action"] as? String {
                    case "check":
                        response = Suspension.check()
                    case "openSetup":
                        openSetup()
                        response = ["ok": true]
                    case "inventory":
                        response = (try? Suspension.inventory(request))
                            ?? ["ok": false, "error": "O app não conseguiu medir as abas do Safari."]
                    case "parking":
                        response = ["ok": true, "port": Int(BridgeProtocol.port)]
                    case "suspend":
                        response = (try? Suspension.suspend(request, exclusive: self.webKit.isExclusive))
                            ?? ["suspended": false, "reason": "check-failed"]
                    default:
                        response = ["ok": false, "error": "Pedido inválido."]
                    }
                    let frame = try? BridgeProtocol.frame(response)
                    connection.send(content: frame, completion: .contentProcessed { _ in connection.cancel() })
                }
            } else if complete {
                connection.cancel()
            } else {
                self.read(connection, key: key, openSetup: openSetup, buffered: message)
            }
        }
    }

    private func matches(_ candidate: String, _ expected: String) -> Bool {
        let bytes = Array(candidate.utf8)
        let expected = Array(expected.utf8)
        guard bytes.count == expected.count else { return false }
        return zip(bytes, expected).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}
