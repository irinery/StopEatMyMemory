import AppKit
import CoreServices
import SafariServices
import ServiceManagement
import SwiftUI

@main
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let model = SetupModel()
    private var setupWindow: NSWindowController?

    static func main() {
        let application = NSApplication.shared
        let delegate = AppDelegate()
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let event = NSAppleEventManager.shared().currentAppleEvent
        let atLogin = event?.eventID == kAEOpenApplication &&
            event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
        model.start { [weak self] in self?.showSetup() }
        if !atLogin, model.loginStatus != .enabled { showSetup() }
    }

    func applicationWillTerminate(_ notification: Notification) { model.stop() }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showSetup()
        return false
    }

    private func showSetup() {
        if setupWindow == nil {
            let window = NSWindow(contentViewController: NSHostingController(rootView: SetupView(model: model)))
            window.title = "StopEatMyMemory"
            window.styleMask = [.titled, .closable, .miniaturizable]
            window.center()
            setupWindow = NSWindowController(window: window)
        }
        model.checkExtension()
        model.refreshLoginStatus()
        setupWindow?.showWindow(nil)
        NSApp.activate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

@MainActor
final class SetupModel: ObservableObject {
    static let extensionID = "com.irinery.StopEatMyMemory.Extension"

    @Published var bridge = "Iniciando auxiliar…"
    @Published var pid = "Consulta pendente."
    @Published var extensionStatus = "Consulta pendente."
    @Published var pidReady = false
    @Published var extensionReady = false
    @Published private(set) var loginStatus = SMAppService.mainApp.status
    @Published private(set) var loginError: String?
    @Published var busy = false
    private let server = BridgeServer()

    func start(openSetup: @escaping @MainActor () -> Void) {
        do {
            try server.start(openSetup: {
                Task { @MainActor in openSetup() }
            }) { [weak self] error in
                Task { @MainActor in
                    self?.bridge = error.map { "Auxiliar indisponível. \($0)" } ?? "Auxiliar em execução."
                }
            }
        } catch {
            bridge = "Não foi possível iniciar o auxiliar."
        }
        checkExtension()
    }

    func stop() { server.stop() }

    func checkExtension() {
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: Self.extensionID) { [weak self] state, _ in
            Task { @MainActor in
                self?.extensionReady = state?.isEnabled ?? false
                self?.extensionStatus = state?.isEnabled == true ? "Extensão ativa." : "Ative a extensão nos ajustes do Safari."
            }
        }
    }

    func refreshLoginStatus() {
        loginStatus = SMAppService.mainApp.status
        if loginStatus == .enabled { loginError = nil }
    }

    func enableAtLogin() {
        loginError = nil
        do {
            try SMAppService.mainApp.register()
        } catch {
            loginError = error.localizedDescription
        }
        refreshLoginStatus()
    }

    func check() async {
        pid = "Consultando o Safari…"
        let result = await Task.detached { Suspension.check(timeout: 60) }.value
        pidReady = result["ok"] as? Bool == true
        if let count = result["pidCount"] as? Int {
            pid = "\(count) abas com PID visível."
        } else {
            pid = result["error"] as? String ?? "PIDs ainda indisponíveis."
        }
        checkExtension()
    }

    func openExtensionSettings() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: Self.extensionID) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in
                _ = try? await SafariSetup.launch(debug: false)
                self?.extensionStatus = "No Safari, abra Ajustes → Extensões e marque StopEatMyMemory."
            }
        }
    }

    func configure(restart: Bool = false) async -> Bool {
        busy = true
        defer { busy = false }
        if !restart, SafariSetup.running != nil {
            await check()
            if pidReady { return false }
        }
        guard SafariSetup.trusted else {
            SafariSetup.requestAccessibility()
            pid = "Autorize o StopEatMyMemory em Acessibilidade e clique em Configurar PIDs novamente."
            return false
        }
        do {
            if !restart, let running = SafariSetup.running {
                if SafariSetup.enablePIDTitles(running) {
                    await check()
                    return false
                }
                return true
            }

            let previousURLs = restart
                ? await Task.detached { Set(((try? Suspension.tabs()) ?? []).map(\.url).filter { $0.hasPrefix("http") }) }.value
                : []
            let safari = restart ? try await SafariSetup.restart() : try await SafariSetup.launch(debug: true)
            for _ in 0..<20 {
                if SafariSetup.enablePIDTitles(safari) {
                    if !previousURLs.isEmpty {
                        let currentURLs = await Task.detached { Set(((try? Suspension.tabs()) ?? []).map(\.url)) }.value
                        if previousURLs.intersection(currentURLs).count * 2 < previousURLs.count {
                            SafariSetup.restorePreviousSession(safari)
                        }
                    }
                    try await Task.sleep(for: .milliseconds(750))
                    await check()
                    return false
                }
                try await Task.sleep(for: .milliseconds(250))
            }
            pid = "No Safari, abra Debug → Miscellaneous Flags e marque Show Web Process IDs in Page Titles."
        } catch {
            pid = "Não foi possível reabrir o Safari. Confira se ele está pronto para fechar."
        }
        return false
    }
}

struct SetupView: View {
    @ObservedObject var model: SetupModel
    @State private var confirmRestart = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 14) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable()
                    .frame(width: 57, height: 57)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("StopEatMyMemory").font(.title.bold())
                    Text("Libera memória de abas em segundo plano.")
                        .foregroundStyle(.secondary)
                }
            }

            Divider()

            setting("Extensão do Safari", detail: model.extensionStatus, ready: model.extensionReady) {
                model.openExtensionSettings()
            } label: { Text("Abrir ajustes do Safari") }

            setting("Identificação das abas", detail: model.pid, ready: model.pidReady) {
                Task { confirmRestart = await model.configure() }
            } label: { Text("Configurar PIDs") }

            if model.loginStatus == .enabled {
                Label("Auxiliar inicia no login", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(.secondary)
            } else if model.loginStatus == .requiresApproval {
                setting("Início no login", detail: "Autorize o app nos Itens de Início do macOS.", ready: false) {
                    SMAppService.openSystemSettingsLoginItems()
                } label: { Text("Abrir Itens de Início") }
            } else {
                setting("Início no login", detail: model.loginError ?? "Abra o auxiliar ao entrar no macOS.", ready: false) {
                    model.enableAtLogin()
                } label: { Text("Ativar no login") }
            }

            Divider()

            HStack {
                Text(model.bridge).foregroundStyle(.secondary)
                Spacer()
                Button("Verificar configuração") { Task { await model.check() } }
            }
        }
        .padding(25)
        .frame(width: 520)
        .disabled(model.busy)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.checkExtension()
            model.refreshLoginStatus()
        }
        .alert("Reabrir o Safari para configurar os PIDs?", isPresented: $confirmRestart) {
            Button("Reabrir Safari") { Task { _ = await model.configure(restart: true) } }
            Button("Cancelar", role: .cancel) {}
        } message: {
            Text("O Safari será encerrado normalmente e reaberto com o menu Debug. A extensão poderá identificar o processo de cada aba.")
        }
    }

    private func setting<Label: View>(_ title: String, detail: String, ready: Bool,
                                     action: @escaping () -> Void, @ViewBuilder label: () -> Label) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: ready ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(ready ? Color.green : Color.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.headline)
                Text(detail).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            Button(action: action, label: label)
        }
    }
}
