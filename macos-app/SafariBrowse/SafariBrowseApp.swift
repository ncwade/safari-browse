import AppKit
import SwiftUI

@main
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
