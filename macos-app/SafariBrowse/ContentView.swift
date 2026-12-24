import SafariServices
import SwiftUI

struct ContentView: View {
    private let extensionIdentifier: String = {
        let hostID = Bundle.main.bundleIdentifier ?? "com.ncwade.safari-browse"
        return "\(hostID).extension"
    }()

    private let bridge = UnixSocketBridge()

    @State private var extensionEnabled: Bool?
    @State private var extensionError: String?
    @State private var relayStatus: RelayStatus?
    @State private var isChecking = false
    @State private var lastChecked: Date?

    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            header

            Divider()

            statusCard(
                title: "Safari Web Extension",
                badgeText: extensionBadgeText,
                badgeColor: extensionBadgeColor,
                detail: extensionDetailText
            ) {
                Button("Open Safari Extensions Settings…") {
                    openSafariPreferences()
                }
                .controlSize(.regular)
            }

            statusCard(
                title: "Blood Relay Socket",
                badgeText: relayBadgeText,
                badgeColor: relayBadgeColor,
                detail: relayDetailText,
                monospacePath: relayStatus?.socketPath ?? bridge.resolvedSocket().path
            ) {
                Button(isChecking ? "Checking…" : "Refresh Status") {
                    refreshAll()
                }
                .disabled(isChecking)
            }

            reminderBox

            Spacer(minLength: 0)

            footer
        }
        .padding(22)
        .onAppear {
            refreshAll()
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                refreshAll()
            }
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Image(nsImage: NSApp.applicationIconImage)
                .resizable()
                .interpolation(.high)
                .frame(width: 44, height: 44)

            VStack(alignment: .leading, spacing: 2) {
                Text("SafariBrowse")
                    .font(.title2.weight(.semibold))
                Text("Local Safari Web Extension host for the safari-browse Blood relay")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func statusCard<Actions: View>(
        title: String,
        badgeText: String,
        badgeColor: Color,
        detail: String,
        monospacePath: String? = nil,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(title)
                    .font(.headline)
                Spacer()
                HStack(spacing: 6) {
                    Circle()
                        .fill(badgeColor)
                        .frame(width: 8, height: 8)
                    Text(badgeText)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(badgeColor)
                }
            }

            Text(detail)
                .font(.callout)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if let monospacePath {
                Text(monospacePath)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .padding(.vertical, 2)
            }

            HStack {
                actions()
                Spacer()
            }
            .padding(.top, 2)
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color(nsColor: .separatorColor), lineWidth: 1)
        )
    }

    private var reminderBox: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Multi-Profile & Per-Site Permissions", systemImage: "person.2.badge.key")
                .font(.subheadline.weight(.semibold))

            Text(
                "Safari isolates extensions and website access per profile. For each Safari profile you want to automate, enable Safari Browse under Safari → Settings → Extensions and allow access to your target websites (or \"Always Allow on Every Website\"). Choose a distinct profile name inside the extension popup so `--browser <profile>` routes cleanly."
            )
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.accentColor.opacity(0.08))
        )
    }

    private var footer: some View {
        HStack {
            Text(extensionIdentifier)
                .font(.system(.caption2, design: .monospaced))
                .foregroundStyle(.tertiary)
            Spacer()
            if let lastChecked {
                Text("Checked \(lastChecked.formatted(date: .omitted, time: .standard))")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
    }

    // MARK: - Derived State

    private var extensionBadgeText: String {
        if let error = extensionError, !error.isEmpty { return "Unknown" }
        guard let enabled = extensionEnabled else { return "Checking" }
        return enabled ? "Enabled" : "Disabled"
    }

    private var extensionBadgeColor: Color {
        if extensionError != nil { return .orange }
        guard let enabled = extensionEnabled else { return .secondary }
        return enabled ? .green : .orange
    }

    private var extensionDetailText: String {
        if let error = extensionError {
            return "Could not query Safari extension state: \(error)"
        }
        guard let enabled = extensionEnabled else {
            return "Querying Safari extension registration…"
        }
        if enabled {
            return "Safari Browse is enabled in Safari."
        }
        return "Enable Safari Browse under Safari → Settings → Extensions to connect Safari tabs to the relay."
    }

    private var relayBadgeText: String {
        guard let status = relayStatus else { return "Checking" }
        return status.online ? "Online" : "Offline"
    }

    private var relayBadgeColor: Color {
        guard let status = relayStatus else { return .secondary }
        return status.online ? .green : .red
    }

    private var relayDetailText: String {
        guard let status = relayStatus else {
            return "Checking Unix domain socket reachability…"
        }
        if status.online {
            return "Blood relay is listening (\(status.socketSource))."
        }
        return status.detail
    }

    // MARK: - Actions

    private func refreshAll() {
        isChecking = true
        extensionError = nil

        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionIdentifier) { state, error in
            DispatchQueue.main.async {
                if let error {
                    self.extensionEnabled = nil
                    self.extensionError = error.localizedDescription
                } else {
                    self.extensionEnabled = state?.isEnabled ?? false
                    self.extensionError = nil
                }
            }
        }

        let bridge = self.bridge
        DispatchQueue.global(qos: .utility).async {
            let status = bridge.checkRelayStatus(timeoutMs: 1_000)
            DispatchQueue.main.async {
                self.relayStatus = status
                self.lastChecked = Date()
                self.isChecking = false
            }
        }
    }

    private func openSafariPreferences() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionIdentifier) { error in
            if let error {
                DispatchQueue.main.async {
                    self.extensionError = error.localizedDescription
                }
            }
        }
    }
}
