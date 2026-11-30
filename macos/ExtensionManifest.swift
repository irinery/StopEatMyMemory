import Foundation

let file = URL(fileURLWithPath: CommandLine.arguments[1])
var manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
manifest["icons"] = Dictionary(uniqueKeysWithValues: [16, 32, 48, 128].map { (String($0), "icon-\($0).png") })
try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys]).write(to: file)
