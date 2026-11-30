import AppKit
import ApplicationServices

@MainActor
enum SafariSetup {
    static let bundleID = "com.apple.Safari"

    static var running: NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first
    }

    static var trusted: Bool { AXIsProcessTrusted() }

    static func requestAccessibility() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        AXIsProcessTrustedWithOptions(options as CFDictionary)
    }

    static func element(_ parent: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(parent, attribute as CFString, &value) == .success ? value : nil
    }

    private static func children(_ parent: AXUIElement) -> [AXUIElement] {
        element(parent, kAXChildrenAttribute) as? [AXUIElement] ?? []
    }

    private static func menu(_ names: [String], under parent: AXUIElement) -> AXUIElement? {
        children(parent).first {
            guard let title = element($0, kAXTitleAttribute) as? String else { return false }
            return names.contains(title)
        }
    }

    private static func submenu(_ item: AXUIElement) -> AXUIElement? {
        children(item).first
    }

    private static func menuBar(for safari: NSRunningApplication) -> AXUIElement? {
        let app = AXUIElementCreateApplication(safari.processIdentifier)
        guard let value = element(app, kAXMenuBarAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            return nil
        }
        return (value as! AXUIElement)
    }

    static func enablePIDTitles(_ safari: NSRunningApplication) -> Bool {
        guard let bar = menuBar(for: safari), let debug = menu(["Debug"], under: bar),
              let debugMenu = submenu(debug), let flags = menu(["Miscellaneous Flags"], under: debugMenu),
              let flagsMenu = submenu(flags), let item = menu(["Show Web Process IDs in Page Titles"], under: flagsMenu)
        else { return false }
        if let mark = element(item, kAXMenuItemMarkCharAttribute) as? String, !mark.isEmpty { return true }
        safari.activate()
        return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
    }

    static func launch(debug: Bool) async throws -> NSRunningApplication {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let configuration = NSWorkspace.OpenConfiguration()
        if debug { configuration.arguments = ["-IncludeInternalDebugMenu", "YES"] }
        return try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    }

    static func restart() async throws -> NSRunningApplication {
        if let safari = running {
            guard safari.terminate() else { throw CocoaError(.userCancelled) }
            for _ in 0..<40 {
                if safari.isTerminated { break }
                try await Task.sleep(for: .milliseconds(250))
            }
            guard safari.isTerminated else { throw CocoaError(.userCancelled) }
        }
        return try await launch(debug: true)
    }

    static func restorePreviousSession(_ safari: NSRunningApplication) {
        guard let bar = menuBar(for: safari), let history = menu(["History", "Histórico"], under: bar),
              let historyMenu = submenu(history),
              let item = menu(["Reopen All Windows from Last Session", "Reabrir Todas as Janelas da Última Sessão"], under: historyMenu)
        else { return }
        AXUIElementPerformAction(item, kAXPressAction as CFString)
    }
}
