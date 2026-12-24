import AppKit
import Darwin
import Foundation
import SwiftUI

@main
enum SafariBrowseEntryPoint {
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        if let relayIdx = args.firstIndex(of: "--relay") {
            let status = RelayHost.run(args: Array(args[(relayIdx + 1)...]))
            exit(status)
        }
        SafariBrowseApp.main()
    }
}

private enum RelayHost {
    private static let forwardedFlags: [String: String] = [
        "--port": "SAFARI_BROWSE_PORT",
        "--socket": "SAFARI_BROWSE_SOCKET",
        "--app-group": "SAFARI_BROWSE_APP_GROUP",
        "--token-file": "SAFARI_BROWSE_TOKEN_FILE",
        "--files-dir": "SAFARI_BROWSE_FILES_DIR",
        "--allow-visible-capture": "SAFARI_BROWSE_ALLOW_VISIBLE_CAPTURE",
    ]

    private static func resolveRealHome() -> String {
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir {
            let path = String(cString: dir)
            if !path.isEmpty {
                return path
            }
        }
        if let envHome = ProcessInfo.processInfo.environment["HOME"], !envHome.isEmpty {
            return envHome
        }
        return NSHomeDirectory()
    }

    static func run(args: [String]) -> Int32 {
        let helpersDir = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers")
        let relayHelperURL = helpersDir.appendingPathComponent("safari-browse-relay")
        let fallbackHelperURL = helpersDir.appendingPathComponent("safari-browse")
        let helperURL = FileManager.default.isExecutableFile(atPath: relayHelperURL.path)
            ? relayHelperURL
            : fallbackHelperURL
        guard FileManager.default.isExecutableFile(atPath: helperURL.path) else {
            fputs("safari-browse relay host: missing helper at \(helperURL.path)\n", stderr)
            return 1
        }

        // Override sandbox container HOME/state defaults before applying forwarded CLI flags.
        let realHome = resolveRealHome()
        var env = ProcessInfo.processInfo.environment
        env["HOME"] = realHome
        env["SAFARI_BROWSE_SOCKET"] = UnixSocketBridge().resolvedSocket().path
        env["SAFARI_BROWSE_TOKEN_FILE"] = "\(realHome)/.local/state/safari-browse/relay.token"
        env["SAFARI_BROWSE_FILES_DIR"] = "\(realHome)/.local/state/safari-browse/files"
        var i = 0
        while i < args.count {
            let flag = args[i]
            guard let envKey = forwardedFlags[flag] else {
                fputs("safari-browse relay host: unknown flag '\(flag)'\n", stderr)
                return 1
            }
            guard i + 1 < args.count else {
                fputs("safari-browse relay host: missing value for '\(flag)'\n", stderr)
                return 1
            }
            let value = args[i + 1]
            if flag == "--port" {
                guard let port = UInt16(value), port > 0 else {
                    fputs("safari-browse relay host: invalid --port '\(value)'\n", stderr)
                    return 1
                }
            }
            env[envKey] = value
            i += 2
        }

        let proc = Process()
        proc.executableURL = helperURL
        proc.arguments = ["serve"]
        proc.environment = env
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice

        do {
            try proc.run()
        } catch {
            fputs("safari-browse relay host: failed to start helper: \(error.localizedDescription)\n", stderr)
            return 1
        }

        let signalQueue = DispatchQueue(label: "com.ncwade.safari-browse.relay-host.signals")
        var sources: [DispatchSourceSignal] = []
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
            source.setEventHandler {
                if proc.isRunning {
                    kill(proc.processIdentifier, sig)
                }
            }
            source.resume()
            sources.append(source)
        }

        proc.waitUntilExit()
        for source in sources {
            source.cancel()
        }
        return proc.terminationStatus
    }
}

struct SafariBrowseApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup("SafariBrowse") {
            ContentView()
                .frame(minWidth: 500, idealWidth: 540, minHeight: 430, idealHeight: 460)
        }
        .windowResizability(.contentSize)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}
