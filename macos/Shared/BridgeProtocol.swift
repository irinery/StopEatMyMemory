import Foundation

enum BridgeProtocol {
    static let port: UInt16 = 39432
    static let maxMessage = 24_576

    static func key(in bundle: Bundle = .main) -> String? {
        guard let url = bundle.url(forResource: "BridgeKey", withExtension: "txt") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func frame(_ object: [String: Any]) throws -> Data {
        var data = try JSONSerialization.data(withJSONObject: object)
        guard data.count < maxMessage else { throw CocoaError(.fileWriteOutOfSpace) }
        data.append(10)
        return data
    }

    static func object(_ data: Data) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return object
    }
}
