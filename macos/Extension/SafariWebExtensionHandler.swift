import Network
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        guard var request = item?.userInfo?[SFExtensionMessageKey] as? [String: Any],
              let action = request["action"] as? String, ["check", "inventory", "suspend", "openSetup"].contains(action),
              let key = BridgeProtocol.key(in: Bundle(for: Self.self)) else {
            complete(context, with: ["ok": false, "error": "Mensagem nativa inválida."])
            return
        }

        request["key"] = key
        guard let frame = try? BridgeProtocol.frame(request) else {
            complete(context, with: ["ok": false, "error": "Mensagem nativa muito grande."])
            return
        }

        let queue = DispatchQueue(label: "com.irinery.StopEatMyMemory.extension")
        let connection = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: BridgeProtocol.port)!, using: .tcp)
        var onFinish: (([String: Any]) -> Void)? = { [weak self] result in
            self?.complete(context, with: result)
        }
        let unavailable: [String: Any] = ["ok": false, "error": "Abra o StopEatMyMemory no Mac para conectar a extensão."]
        let finish: ([String: Any]) -> Void = { result in
            guard let callback = onFinish else { return }
            onFinish = nil
            connection.stateUpdateHandler = nil
            connection.cancel()
            callback(result)
        }
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                connection.send(content: frame, completion: .contentProcessed { error in
                    guard error == nil else { finish(unavailable); return }
                    self.receive(connection, finish: finish, unavailable: unavailable)
                })
            case .failed, .cancelled:
                finish(unavailable)
            default: break
            }
        }
        queue.asyncAfter(deadline: .now() + 18) { finish(unavailable) }
        connection.start(queue: queue)
    }

    private func receive(_ connection: NWConnection, buffered: Data = Data(),
                         finish: @escaping ([String: Any]) -> Void, unavailable: [String: Any]) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { bytes, _, complete, error in
            let data = buffered + (bytes ?? Data())
            if error != nil || data.count > BridgeProtocol.maxMessage { finish(unavailable); return }
            if let newline = data.firstIndex(of: 10) {
                finish((try? BridgeProtocol.object(data.prefix(upTo: newline))) ?? unavailable)
            } else if complete {
                finish(unavailable)
            } else {
                self.receive(connection, buffered: data, finish: finish, unavailable: unavailable)
            }
        }
    }

    private func complete(_ context: NSExtensionContext, with result: [String: Any]) {
        let item = NSExtensionItem()
        item.userInfo = [SFExtensionMessageKey: result]
        context.completeRequest(returningItems: [item], completionHandler: nil)
    }
}
