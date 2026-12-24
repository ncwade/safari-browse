import Dispatch
import Foundation
import os
import SafariServices

/// Native messaging handler bridging Safari Web Extension `sendNativeMessage`
/// requests to the Blood relay over a Unix domain socket (`UnixSocketBridge`).
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private static let logger = Logger(
        subsystem: "com.ncwade.safari-browse.extension",
        category: "NativeMessaging"
    )
    private final class BoundedWorkLane: @unchecked Sendable {
        private let queue: DispatchQueue
        private let maxConcurrent: Int
        private let maxQueued: Int
        private let lock = NSLock()
        private var active = 0
        private var pending: [() -> Void] = []

        init(label: String, maxConcurrent: Int, maxQueued: Int) {
            self.queue = DispatchQueue(
                label: label,
                qos: .userInitiated,
                attributes: .concurrent
            )
            self.maxConcurrent = maxConcurrent
            self.maxQueued = maxQueued
        }

        func enqueue(_ work: @escaping () -> Void) -> Bool {
            lock.lock()
            if active < maxConcurrent {
                active += 1
                lock.unlock()
                dispatchWorker(work)
                return true
            }
            guard pending.count < maxQueued else {
                lock.unlock()
                return false
            }
            pending.append(work)
            lock.unlock()
            return true
        }

        private func dispatchWorker(_ initial: @escaping () -> Void) {
            queue.async {
                var current: (() -> Void)? = initial
                while let task = current {
                    task()
                    self.lock.lock()
                    if self.pending.isEmpty {
                        self.active -= 1
                        current = nil
                    } else {
                        current = self.pending.removeFirst()
                    }
                    self.lock.unlock()
                }
            }
        }
    }

    // Separate long-poll traffic from short-lived hello/reply/event requests into
    // independent bounded lanes so held 25s polls can never starve replies or events.
    private static let pollLane = BoundedWorkLane(
        label: "com.ncwade.safari-browse.extension.socket.poll",
        maxConcurrent: 16,
        maxQueued: 32
    )
    private static let shortRequestLane = BoundedWorkLane(
        label: "com.ncwade.safari-browse.extension.socket.short",
        maxConcurrent: 12,
        maxQueued: 64
    )

    private let bridge = UnixSocketBridge()

    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let userInfo = item?.userInfo

        let rawProfile: Any?
        if #available(macOS 14.0, *) {
            rawProfile = userInfo?[SFExtensionProfileKey]
        } else {
            rawProfile = nil
        }

        let rawMessage = userInfo?[SFExtensionMessageKey]
        guard let messageDict = Self.extractMessageDictionary(from: rawMessage) else {
            Self.logger.error("Rejected native message: payload is not a JSON object")
            let response = Self.makeResponseItem(
                UnixSocketBridge.errorResponse(
                    code: "invalid_request",
                    message: "Expected a JSON object payload for SFExtensionMessageKey."
                )
            )
            context.completeRequest(returningItems: [response], completionHandler: nil)
            return
        }

        let msgType = (messageDict["type"] as? String) ?? "unknown"
        let browserHint = (messageDict["browser"] as? String) ?? "Safari"
        let profileUUID = (rawProfile as? UUID)?.uuidString
        let profileHint = (messageDict["profileId"] as? String) ?? profileUUID ?? "default"

        // Resolve Safari's native per-profile UUID (macOS 14+) locally without
        // requiring the Blood relay socket to be running.
        if msgType == "getProfileKey" {
            let nativeKey: Any = profileUUID ?? NSNull()
            let response = Self.makeResponseItem([
                "ok": true,
                "nativeProfileKey": nativeKey,
            ])
            context.completeRequest(returningItems: [response], completionHandler: nil)
            return
        }

        let readTimeoutMs = Self.computeReadTimeoutMs(for: messageDict)

        Self.logger.debug(
            "Forwarding message type=\(msgType, privacy: .public) browser=\(browserHint, privacy: .public) profile=\(profileHint, privacy: .private(mask: .hash))"
        )

        let bridge = self.bridge
        let lane = (msgType == "poll") ? Self.pollLane : Self.shortRequestLane
        let accepted = lane.enqueue {
            let reply = bridge.send(message: messageDict, readTimeoutMs: readTimeoutMs)
            let response = Self.makeResponseItem(reply)
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
        if !accepted {
            Self.logger.error("Rejected native message: bounded queue full for type=\(msgType, privacy: .public)")
            let response = Self.makeResponseItem(
                UnixSocketBridge.errorResponse(
                    code: "relay_busy",
                    message: "Too many concurrent native messaging requests in flight."
                )
            )
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
    }

    private static func extractMessageDictionary(from raw: Any?) -> [String: Any]? {
        if let dict = raw as? [String: Any] {
            return dict
        }
        if let jsonString = raw as? String,
           let data = jsonString.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
           let dict = parsed as? [String: Any] {
            return dict
        }
        return nil
    }

    /// Honors `poll` `timeoutMs` with headroom so held long-polls complete cleanly
    /// without hitting a premature read timeout or hanging indefinitely.
    private static func computeReadTimeoutMs(for message: [String: Any]) -> Int {
        UnixSocketBridge.pollReadTimeoutMs(for: message)
    }

    private static func makeResponseItem(_ payload: [String: Any]) -> NSExtensionItem {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        return response
    }
}
