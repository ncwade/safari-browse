import CoreFoundation
import Darwin
import Foundation

/// Structured status returned by `UnixSocketBridge.checkRelayStatus`.
public struct RelayStatus: Sendable, Equatable {
    public let online: Bool
    public let socketPath: String
    public let socketSource: String
    public let detail: String

    public init(online: Bool, socketPath: String, socketSource: String, detail: String) {
        self.online = online
        self.socketPath = socketPath
        self.socketSource = socketSource
        self.detail = detail
    }
}

/// Reusable, thread-safe POSIX AF_UNIX stream socket client using
/// newline-delimited JSON framing (`\n`) and `poll(2)` timeouts.
///
/// Socket lookup order:
///   1. `SAFARI_BROWSE_SOCKET` environment variable
///   2. App Group container `<group>/s.sock` (when configured via Info.plist
///      key `SafariBrowseAppGroup` or passed explicitly)
///   3. `~/.local/state/safari-browse/relay.sock`
public final class UnixSocketBridge: @unchecked Sendable {
    public static let defaultSocketRelativePath = ".local/state/safari-browse/relay.sock"
    public static let appGroupSocketFilename = "s.sock"
    public static let appGroupInfoPlistKey = "SafariBrowseAppGroup"
    public static let socketEnvKey = "SAFARI_BROWSE_SOCKET"

    /// Maximum macOS `sockaddr_un.sun_path` capacity including trailing NUL.
    public static let maxSunPathBytes: Int = MemoryLayout.size(
        ofValue: sockaddr_un().sun_path
    )

    /// Default per-phase timeouts in milliseconds.
    /// Read timeout defaults to 30s so long-poll (`timeoutMs: 25000`) succeeds cleanly.
    public static let defaultConnectTimeoutMs: Int = 2_000
    public static let defaultWriteTimeoutMs: Int = 5_000
    public static let defaultReadTimeoutMs: Int = 30_000
    public static let maxReadTimeoutMs: Int = 120_000

    /// Honors `poll` `timeoutMs` with 5s grace headroom, clamping before addition
    /// so extreme values (e.g. `Int.max`, `Int.min`) never trap on signed overflow.
    public static func pollReadTimeoutMs(for message: [String: Any]) -> Int {
        guard (message["type"] as? String) == "poll",
              let num = message["timeoutMs"] as? NSNumber,
              CFGetTypeID(num) != CFBooleanGetTypeID(),
              num.doubleValue.isFinite else {
            return defaultReadTimeoutMs
        }
        let requested = Int(min(max(0.0, num.doubleValue), Double(maxReadTimeoutMs)))
        return min(max(defaultReadTimeoutMs, requested + 5_000), maxReadTimeoutMs)
    }

    /// Maximum accepted single JSON line length (16 MiB).
    /// Must match Blood `pkg/transport/src/protocol.blood` `MAX_LINE_BYTES`.
    public static let maxLineBytes: Int = 16 * 1024 * 1024

    public let socketPathOverride: String?
    public let appGroupOverride: String?
    public let connectTimeoutMs: Int
    public let writeTimeoutMs: Int
    public let readTimeoutMs: Int

    public init(
        socketPath: String? = nil,
        appGroup: String? = nil,
        connectTimeoutMs: Int = UnixSocketBridge.defaultConnectTimeoutMs,
        writeTimeoutMs: Int = UnixSocketBridge.defaultWriteTimeoutMs,
        readTimeoutMs: Int = UnixSocketBridge.defaultReadTimeoutMs
    ) {
        self.socketPathOverride = socketPath
        self.appGroupOverride = appGroup
        self.connectTimeoutMs = max(1, connectTimeoutMs)
        self.writeTimeoutMs = max(1, writeTimeoutMs)
        self.readTimeoutMs = max(1, readTimeoutMs)
    }

    // MARK: - Socket Path Resolution

    public struct ResolvedSocket: Sendable, Equatable {
        public let path: String
        public let source: String
    }

    /// Resolves the Unix domain socket path according to the shared lookup order.
    public static func resolveSocket(
        explicitPath: String? = nil,
        appGroup: String? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        bundle: Bundle = .main
    ) -> ResolvedSocket {
        if let explicit = normalizePath(explicitPath) {
            return ResolvedSocket(path: explicit, source: "explicit")
        }

        if let envPath = normalizePath(environment[socketEnvKey]) {
            return ResolvedSocket(path: envPath, source: "env:\(socketEnvKey)")
        }

        let configuredGroup = normalizeAppGroup(
            appGroup ?? (bundle.object(forInfoDictionaryKey: appGroupInfoPlistKey) as? String)
        )
        if let group = configuredGroup,
           let containerURL = FileManager.default.containerURL(
               forSecurityApplicationGroupIdentifier: group
           ) {
            let path = containerURL.appendingPathComponent(appGroupSocketFilename).path
            return ResolvedSocket(path: path, source: "app-group:\(group)")
        }

        let home = realHomeDirectory(environment: environment)
        let defaultPath = (home as NSString).appendingPathComponent(defaultSocketRelativePath)
        return ResolvedSocket(path: defaultPath, source: "default")
    }

    public func resolvedSocket() -> ResolvedSocket {
        Self.resolveSocket(explicitPath: socketPathOverride, appGroup: appGroupOverride)
    }

    // MARK: - Public Messaging API

    /// Checks whether the relay Unix socket is reachable without sending protocol traffic.
    public func checkRelayStatus(timeoutMs: Int = 1_000) -> RelayStatus {
        let resolved = resolvedSocket()
        let path = resolved.path

        if let pathError = validateSunPath(path) {
            return RelayStatus(
                online: false,
                socketPath: path,
                socketSource: resolved.source,
                detail: pathError
            )
        }

        switch connectSocket(path: path, timeoutMs: max(1, timeoutMs)) {
        case .success(let fd):
            Darwin.close(fd)
            return RelayStatus(
                online: true,
                socketPath: path,
                socketSource: resolved.source,
                detail: "Connected to relay socket."
            )
        case .failure(let err):
            return RelayStatus(
                online: false,
                socketPath: path,
                socketSource: resolved.source,
                detail: err.message
            )
        }
    }

    /// Sends a JSON object message as a single newline-delimited line and returns
    /// the decoded JSON object reply. On socket/transport failures returns a
    /// structured `relay_offline` dictionary instead of throwing or crashing.
    public func send(
        message: [String: Any],
        readTimeoutMs: Int? = nil
    ) -> [String: Any] {
        let resolved = resolvedSocket()
        let path = resolved.path

        if let pathError = validateSunPath(path) {
            return Self.errorResponse(code: "invalid_socket_path", message: pathError)
        }

        guard JSONSerialization.isValidJSONObject(message) else {
            return Self.errorResponse(
                code: "invalid_request",
                message: "Message contains values that are not valid JSON."
            )
        }

        var payload: Data
        do {
            payload = try JSONSerialization.data(withJSONObject: message, options: [])
        } catch {
            return Self.errorResponse(
                code: "invalid_request",
                message: "Failed to encode message JSON: \(error.localizedDescription)"
            )
        }
        payload.append(0x0A) // '\n'

        if payload.count > Self.maxLineBytes {
            return Self.errorResponse(
                code: "invalid_request",
                message: "Serialized message exceeds max line size of \(Self.maxLineBytes) bytes."
            )
        }

        let effectiveReadTimeout = max(1, readTimeoutMs ?? self.readTimeoutMs)

        let fd: Int32
        switch connectSocket(path: path, timeoutMs: connectTimeoutMs) {
        case .success(let connectedFD):
            fd = connectedFD
        case .failure(let err):
            if err.code == "refused" || err.code == "invalid_socket_path" {
                return Self.errorResponse(code: err.code, message: err.message)
            }
            return Self.relayOfflineResponse(socketPath: path)
        }
        defer { Darwin.close(fd) }

        if case .failure = writeAll(fd: fd, data: payload, timeoutMs: writeTimeoutMs, socketPath: path) {
            return Self.relayOfflineResponse(socketPath: path)
        }

        let lineData: Data
        switch readLine(fd: fd, timeoutMs: effectiveReadTimeout, socketPath: path) {
        case .success(let data):
            lineData = data
        case .failure(let err):
            if err.code == "protocol_error" {
                return Self.errorResponse(code: err.code, message: err.message)
            }
            return Self.relayOfflineResponse(socketPath: path, detail: err.detail)
        }

        let trimmed = trimLineEndings(lineData)
        guard !trimmed.isEmpty else {
            return Self.relayOfflineResponse(socketPath: path, detail: "relay closed connection without replying")
        }

        do {
            let parsed = try JSONSerialization.jsonObject(with: trimmed, options: [])
            if let dict = parsed as? [String: Any] {
                return dict
            }
            return Self.errorResponse(
                code: "protocol_error",
                message: "Relay replied with a non-object JSON value."
            )
        } catch {
            return Self.errorResponse(
                code: "protocol_error",
                message: "Relay replied with invalid JSON: \(error.localizedDescription)"
            )
        }
    }

    /// Standard error payload for unavailable relay socket.
    public static func relayOfflineResponse(
        socketPath: String,
        detail: String? = nil
    ) -> [String: Any] {
        let message: String
        if let detail, !detail.isEmpty {
            message = "safari-browse relay is not running at \(socketPath) (\(detail))"
        } else {
            message = "safari-browse relay is not running at \(socketPath)"
        }
        return errorResponse(code: "relay_offline", message: message)
    }

    public static func errorResponse(code: String, message: String) -> [String: Any] {
        return [
            "ok": false,
            "error": [
                "code": code,
                "message": message,
            ],
        ]
    }

    // MARK: - Internal POSIX Socket Operations

    private struct BridgeFailure: Error {
        let code: String
        let message: String
        let detail: String?

        init(code: String, message: String, detail: String? = nil) {
            self.code = code
            self.message = message
            self.detail = detail
        }

        static func offline(_ message: String, detail: String) -> BridgeFailure {
            BridgeFailure(code: "relay_offline", message: message, detail: detail)
        }

        static func offline(_ message: String, errno err: Int32) -> BridgeFailure {
            let errStr = UnixSocketBridge.errnoString(err)
            return offline("\(message) (\(errStr))", detail: errStr)
        }
    }

    private func validateSunPath(_ path: String) -> String? {
        if path.isEmpty {
            return "Resolved Unix socket path is empty."
        }
        let byteCount = path.utf8.count
        if byteCount >= Self.maxSunPathBytes {
            return "Unix socket path exceeds macOS sun_path limit (\(byteCount) >= \(Self.maxSunPathBytes) bytes): \(path)"
        }
        return nil
    }

    /// Builds a macOS `sockaddr_un` for `path`, returning `nil` if it exceeds `sun_path` bounds.
    public static func makeSockaddrUn(path: String) -> (addr: sockaddr_un, length: socklen_t)? {
        let pathBytes = Array(path.utf8)
        guard !pathBytes.isEmpty, pathBytes.count < maxSunPathBytes else {
            return nil
        }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { rawBuffer in
            rawBuffer.initializeMemory(as: UInt8.self, repeating: 0)
            for (index, byte) in pathBytes.enumerated() {
                rawBuffer[index] = byte
            }
        }
        let addrLen = socklen_t(MemoryLayout<sockaddr_un>.offset(of: \.sun_path)! + pathBytes.count + 1)
        addr.sun_len = UInt8(min(Int(addrLen), Int(UInt8.max)))
        return (addr, addrLen)
    }

    /// Verifies that the connected AF_UNIX peer belongs to `expectedUID` (defaulting
    /// to the current process's effective UID). Returns `nil` when valid, or an error
    /// description explaining why the peer was rejected.
    public static func verifyPeerUID(
        fd: Int32,
        expectedUID: uid_t = Darwin.geteuid()
    ) -> String? {
        var peerUID: uid_t = 0
        var peerGID: gid_t = 0
        let rc = Darwin.getpeereid(fd, &peerUID, &peerGID)
        if rc != 0 {
            return "failed to verify peer UID (\(errnoString(errno)))"
        }
        if peerUID != expectedUID {
            return "peer UID \(peerUID) does not match expected UID \(expectedUID)"
        }
        return nil
    }

    private func verifyConnectedPeer(fd: Int32, path: String) -> Result<Int32, BridgeFailure> {
        if let reason = Self.verifyPeerUID(fd: fd, expectedUID: Darwin.geteuid()) {
            Darwin.close(fd)
            return .failure(BridgeFailure(
                code: "refused",
                message: "Refused relay socket at \(path): \(reason).",
                detail: reason
            ))
        }
        return .success(fd)
    }

    private func connectSocket(path: String, timeoutMs: Int) -> Result<Int32, BridgeFailure> {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            return .failure(.offline("Failed to create Unix socket", errno: errno))
        }

        // Prevent SIGPIPE from terminating the host or Safari extension process.
        var noSigPipe: Int32 = 1
        _ = Darwin.setsockopt(
            fd,
            SOL_SOCKET,
            SO_NOSIGPIPE,
            &noSigPipe,
            socklen_t(MemoryLayout<Int32>.size)
        )

        // Set non-blocking mode so connect/read/write honor poll(2) timeouts.
        let flags = Darwin.fcntl(fd, F_GETFL, 0)
        if flags < 0 || Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0 {
            let err = errno
            Darwin.close(fd)
            return .failure(.offline("Failed to configure non-blocking socket", errno: err))
        }

        guard let sockAddr = Self.makeSockaddrUn(path: path) else {
            Darwin.close(fd)
            return .failure(BridgeFailure(
                code: "invalid_socket_path",
                message: "Unix socket path exceeds \(Self.maxSunPathBytes - 1) bytes."
            ))
        }
        var addr = sockAddr.addr
        let addrLen = sockAddr.length

        let connectResult = withUnsafePointer(to: &addr) { addrPtr in
            addrPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(fd, sockPtr, addrLen)
            }
        }

        if connectResult == 0 {
            return verifyConnectedPeer(fd: fd, path: path)
        }

        let connectErr = errno
        if connectErr != EINPROGRESS && connectErr != EINTR {
            Darwin.close(fd)
            if connectErr == ENOENT {
                return .failure(.offline(
                    "Socket file does not exist. Start the relay with `safari-browse serve`.",
                    detail: Self.errnoString(connectErr)
                ))
            }
            return .failure(.offline("safari-browse relay is not running at \(path)", errno: connectErr))
        }

        switch waitForFD(fd: fd, events: Int16(POLLOUT), deadlineMs: Self.nowMs() + Int64(timeoutMs)) {
        case .success:
            var soError: Int32 = 0
            var soErrorLen = socklen_t(MemoryLayout<Int32>.size)
            let gs = Darwin.getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &soErrorLen)
            if gs != 0 || soError != 0 {
                let effective = gs != 0 ? errno : soError
                Darwin.close(fd)
                return .failure(.offline("safari-browse relay is not running at \(path)", errno: effective))
            }
            return verifyConnectedPeer(fd: fd, path: path)
        case .failure(let err):
            Darwin.close(fd)
            return .failure(err)
        }
    }

    private func writeAll(
        fd: Int32,
        data: Data,
        timeoutMs: Int,
        socketPath: String
    ) -> Result<Void, BridgeFailure> {
        let deadline = Self.nowMs() + Int64(timeoutMs)
        let total = data.count
        var written = 0

        return data.withUnsafeBytes { rawBuffer in
            guard let basePtr = rawBuffer.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                return .success(())
            }
            while written < total {
                let n = Darwin.write(fd, basePtr.advanced(by: written), total - written)
                if n > 0 {
                    written += n
                    continue
                }
                if n < 0 {
                    let err = errno
                    if err == EINTR { continue }
                    if err == EAGAIN || err == EWOULDBLOCK {
                        switch waitForFD(fd: fd, events: Int16(POLLOUT), deadlineMs: deadline) {
                        case .success:
                            continue
                        case .failure(let waitErr):
                            return .failure(waitErr)
                        }
                    }
                    return .failure(.offline("Write failed at \(socketPath)", errno: err))
                }
                return .failure(.offline("Socket closed while writing to \(socketPath)", detail: "write returned 0"))
            }
            return .success(())
        }
    }

    private func readLine(
        fd: Int32,
        timeoutMs: Int,
        socketPath: String
    ) -> Result<Data, BridgeFailure> {
        let deadline = Self.nowMs() + Int64(timeoutMs)
        var buffer = Data()
        buffer.reserveCapacity(1024)

        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let n = chunk.withUnsafeMutableBytes { rawBuffer -> Int in
                guard let ptr = rawBuffer.baseAddress else { return -1 }
                return Darwin.read(fd, ptr, rawBuffer.count)
            }

            if n > 0 {
                if let newlineIndex = chunk[0..<n].firstIndex(of: 0x0A) {
                    if buffer.count + newlineIndex > Self.maxLineBytes {
                        return .failure(BridgeFailure(
                            code: "protocol_error",
                            message: "Relay reply exceeds max line size of \(Self.maxLineBytes) bytes."
                        ))
                    }
                    buffer.append(contentsOf: chunk[0..<newlineIndex])
                    return .success(buffer)
                }
                if buffer.count + n > Self.maxLineBytes {
                    return .failure(BridgeFailure(
                        code: "protocol_error",
                        message: "Relay reply exceeds max line size of \(Self.maxLineBytes) bytes."
                    ))
                }
                buffer.append(contentsOf: chunk[0..<n])
                continue
            }

            if n == 0 {
                // Peer closed cleanly; return any partial line accumulated before EOF.
                return .success(buffer)
            }

            let err = errno
            if err == EINTR { continue }
            if err == EAGAIN || err == EWOULDBLOCK {
                switch waitForFD(fd: fd, events: Int16(POLLIN), deadlineMs: deadline) {
                case .success:
                    continue
                case .failure(let waitErr):
                    return .failure(waitErr)
                }
            }
            return .failure(.offline("Read failed at \(socketPath)", errno: err))
        }
    }

    private func waitForFD(
        fd: Int32,
        events: Int16,
        deadlineMs: Int64
    ) -> Result<Void, BridgeFailure> {
        while true {
            let remaining = deadlineMs - Self.nowMs()
            if remaining <= 0 {
                return .failure(.offline("Timed out waiting for relay socket.", detail: "timed out"))
            }

            var pfd = pollfd(fd: fd, events: events, revents: 0)
            let pollTimeout = Int32(min(remaining, Int64(Int32.max)))
            let rc = Darwin.poll(&pfd, 1, pollTimeout)
            if rc > 0 {
                if (pfd.revents & Int16(POLLNVAL)) != 0 {
                    return .failure(.offline("Invalid socket file descriptor.", detail: "POLLNVAL"))
                }
                // For POLLIN with POLLHUP, let caller call read(2) to drain remaining bytes/EOF.
                if (pfd.revents & Int16(POLLERR)) != 0 && (pfd.revents & events) == 0 {
                    return .failure(.offline("Socket poll error.", detail: "POLLERR"))
                }
                return .success(())
            }
            if rc == 0 {
                return .failure(.offline("Timed out waiting for relay socket.", detail: "timed out"))
            }
            let err = errno
            if err == EINTR { continue }
            return .failure(.offline("poll(2) failed", errno: err))
        }
    }

    // MARK: - Helpers

    private func trimLineEndings(_ data: Data) -> Data {
        var end = data.count
        while end > 0 {
            let b = data[data.index(data.startIndex, offsetBy: end - 1)]
            if b == 0x0A || b == 0x0D {
                end -= 1
            } else {
                break
            }
        }
        return end == data.count ? data : data.prefix(end)
    }

    private static func normalizePath(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return (trimmed as NSString).expandingTildeInPath
    }

    private static func normalizeAppGroup(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("$(") else { return nil }
        return trimmed
    }

    private static func realHomeDirectory(environment: [String: String]) -> String {
        if let envHome = environment["HOME"], !envHome.isEmpty {
            return envHome
        }
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir {
            return String(cString: dir)
        }
        return NSHomeDirectory()
    }

    private static func nowMs() -> Int64 {
        var ts = timespec()
        clock_gettime(CLOCK_MONOTONIC, &ts)
        return Int64(ts.tv_sec) * 1_000 + Int64(ts.tv_nsec) / 1_000_000
    }

    private static func errnoString(_ err: Int32) -> String {
        String(cString: strerror(err))
    }
}
