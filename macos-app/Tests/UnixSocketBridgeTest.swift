import Darwin
import Foundation
import Testing
import UnixSocketBridge

private struct MockRelayError: Error, CustomStringConvertible {
    let description: String
}

/// Minimal single-process AF_UNIX newline-delimited JSON server for testing.
private final class MockRelayServer: @unchecked Sendable {
    let socketPath: String
    private let listenFD: Int32
    private let queue = DispatchQueue(label: "test.mock-relay", attributes: .concurrent)
    private let lock = NSLock()
    private var stopped = false
    private let handler: @Sendable ([String: Any]) -> (delayMs: Int, reply: [String: Any]?)

    init(
        socketPath: String,
        handler: @escaping @Sendable ([String: Any]) -> (delayMs: Int, reply: [String: Any]?)
    ) throws {
        self.socketPath = socketPath
        self.handler = handler

        unlink(socketPath)
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw MockRelayError(description: "socket() failed: \(String(cString: strerror(errno)))")
        }

        guard let sockAddr = UnixSocketBridge.makeSockaddrUn(path: socketPath) else {
            Darwin.close(fd)
            throw MockRelayError(description: "Test socket path invalid or too long: \(socketPath)")
        }
        var addr = sockAddr.addr
        let len = sockAddr.length

        let bindRC = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, len) }
        }
        guard bindRC == 0 else {
            let err = String(cString: strerror(errno))
            Darwin.close(fd)
            throw MockRelayError(description: "bind() failed: \(err)")
        }
        guard Darwin.listen(fd, 16) == 0 else {
            let err = String(cString: strerror(errno))
            Darwin.close(fd)
            throw MockRelayError(description: "listen() failed: \(err)")
        }
        self.listenFD = fd
    }

    func start() {
        queue.async { [weak self] in self?.acceptLoop() }
    }

    func stop() {
        lock.lock()
        let already = stopped
        stopped = true
        lock.unlock()
        if !already {
            Darwin.shutdown(listenFD, SHUT_RDWR)
            Darwin.close(listenFD)
            unlink(socketPath)
        }
    }

    private func isStopped() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopped
    }

    private func acceptLoop() {
        while !isStopped() {
            var pfd = pollfd(fd: listenFD, events: Int16(POLLIN), revents: 0)
            if Darwin.poll(&pfd, 1, 50) <= 0 { continue }

            let clientFD = Darwin.accept(listenFD, nil, nil)
            if clientFD < 0 {
                if errno == EINTR { continue }
                break
            }

            var noSigPipe: Int32 = 1
            _ = Darwin.setsockopt(
                clientFD,
                SOL_SOCKET,
                SO_NOSIGPIPE,
                &noSigPipe,
                socklen_t(MemoryLayout<Int32>.size)
            )
            queue.async { [weak self] in self?.handleClient(fd: clientFD) }
        }
    }

    private func handleClient(fd: Int32) {
        defer { Darwin.close(fd) }

        var data = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = chunk.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress!, $0.count) }
            if n > 0 {
                if let nl = chunk[0..<n].firstIndex(of: 0x0A) {
                    data.append(contentsOf: chunk[0..<nl])
                    break
                }
                data.append(contentsOf: chunk[0..<n])
            } else {
                break
            }
        }

        guard !data.isEmpty,
              let parsed = try? JSONSerialization.jsonObject(with: data),
              let dict = parsed as? [String: Any] else {
            return
        }

        let (delayMs, reply) = handler(dict)
        if delayMs > 0 {
            usleep(useconds_t(delayMs * 1_000))
        }
        guard let reply, var out = try? JSONSerialization.data(withJSONObject: reply) else {
            return
        }
        out.append(0x0A)
        out.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            var written = 0
            while written < out.count {
                let n = Darwin.write(fd, base.advanced(by: written), out.count - written)
                if n <= 0 { break }
                written += n
            }
        }
    }
}

private func nowMs() -> Int64 {
    var ts = timespec()
    clock_gettime(CLOCK_MONOTONIC, &ts)
    return Int64(ts.tv_sec) * 1_000 + Int64(ts.tv_nsec) / 1_000_000
}

private final class RelayFixture {
    let tempDir: String
    let sockPath: String
    let server: MockRelayServer
    let bridge: UnixSocketBridge

    init() throws {
        tempDir = "/tmp/sb-bridge-\(getpid())-\(UInt32.random(in: 1000...999999))"
        try FileManager.default.createDirectory(atPath: tempDir, withIntermediateDirectories: true)
        sockPath = (tempDir as NSString).appendingPathComponent("relay.sock")
        server = try MockRelayServer(socketPath: sockPath) { msg in
            let type = msg["type"] as? String ?? ""
            switch type {
            case "hello":
                return (0, [
                    "type": "hello_ok",
                    "browserId": msg["profileId"] as? String ?? "unknown",
                    "browserName": msg["profileName"] as? String ?? "Default",
                ])
            case "poll":
                return (200, [
                    "type": "rpc",
                    "id": "req-42",
                    "method": "tabs.list",
                    "params": [:],
                ])
            case "reply", "event":
                return (0, ["type": "ack"])
            case "hang":
                return (900, ["type": "noop"])
            default:
                return (0, ["ok": false, "error": ["code": "unknown", "message": "unexpected \(type)"]])
            }
        }
        server.start()
        bridge = UnixSocketBridge(
            socketPath: sockPath,
            connectTimeoutMs: 1_000,
            writeTimeoutMs: 1_000,
            readTimeoutMs: 5_000
        )
    }

    deinit {
        server.stop()
        try? FileManager.default.removeItem(atPath: tempDir)
    }
}

struct PollTimeoutCase: Sendable, CustomTestStringConvertible {
    let label: String
    let type: String
    let timeoutMs: TimeoutInput
    let expected: Int

    var testDescription: String { label }

    enum TimeoutInput: Sendable {
        case int(Int)
        case double(Double)
        case bool(Bool)

        var value: Any {
            switch self {
            case .int(let v): v
            case .double(let v): v
            case .bool(let v): v
            }
        }
    }
}

@Suite("UnixSocketBridge", .serialized)
final class UnixSocketBridgeTests {
    private let fixture: RelayFixture

    init() throws {
        fixture = try RelayFixture()
    }

    @Test("hello handshake")
    func helloHandshake() {
        let resp = fixture.bridge.send(message: [
            "type": "hello",
            "profileId": "prof-work",
            "profileName": "Work",
            "browser": "Safari",
            "browserVersion": "27.3",
            "capabilities": ["evalMain", "webRequest", "upload", "visibleCapture"],
            "helpersVersion": "safari-webext-v1",
        ])
        #expect(resp["type"] as? String == "hello_ok")
        #expect(resp["browserId"] as? String == "prof-work")
        #expect(resp["browserName"] as? String == "Work")
    }

    @Test("held poll (~200ms)")
    func heldPoll() {
        let start = nowMs()
        let resp = fixture.bridge.send(message: [
            "type": "poll",
            "profileId": "prof-work",
            "timeoutMs": 25_000,
        ], readTimeoutMs: 30_000)
        let elapsed = nowMs() - start
        #expect(resp["type"] as? String == "rpc")
        #expect(resp["id"] as? String == "req-42")
        #expect(resp["method"] as? String == "tabs.list")
        #expect(elapsed >= 170)
    }

    @Test("reply and event ack", arguments: [
        #"{"type":"reply","profileId":"prof-work","id":"req-42","ok":true,"result":{"tabs":[]}}"#,
        #"{"type":"event","profileId":"prof-work","seq":1,"event":"tab.created","params":{"tabId":7}}"#,
    ])
    func messageAck(json: String) throws {
        let message = try #require(
            try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
        )
        let resp = fixture.bridge.send(message: message)
        #expect(resp["type"] as? String == "ack")
    }

    @Test("relay_offline when socket missing")
    func relayOfflineMissing() throws {
        let missing = (fixture.tempDir as NSString).appendingPathComponent("does-not-exist.sock")
        let offlineBridge = UnixSocketBridge(socketPath: missing, connectTimeoutMs: 500, readTimeoutMs: 500)
        let resp = offlineBridge.send(message: ["type": "hello"])
        #expect(resp["ok"] as? Bool == false)
        let err = resp["error"] as? [String: Any]
        #expect(err?["code"] as? String == "relay_offline")
        let message = try #require(err?["message"] as? String)
        #expect(message.contains(missing))
        #expect(offlineBridge.checkRelayStatus(timeoutMs: 300).online == false)
    }

    @Test("relay_offline on ECONNREFUSED stale socket")
    func relayOfflineStale() throws {
        let stale = (fixture.tempDir as NSString).appendingPathComponent("stale.sock")
        let staleFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        let sockAddr = try #require(UnixSocketBridge.makeSockaddrUn(path: stale))
        var addr = sockAddr.addr
        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(staleFD, $0, sockAddr.length) }
        }
        Darwin.close(staleFD)
        #expect(rc == 0)

        let staleBridge = UnixSocketBridge(socketPath: stale, connectTimeoutMs: 500, readTimeoutMs: 500)
        let resp = staleBridge.send(message: ["type": "hello"])
        #expect(resp["ok"] as? Bool == false)
        #expect((resp["error"] as? [String: Any])?["code"] as? String == "relay_offline")
    }

    @Test("read timeout returns relay_offline promptly")
    func readTimeout() {
        let start = nowMs()
        let resp = fixture.bridge.send(message: ["type": "hang"], readTimeoutMs: 180)
        let elapsed = nowMs() - start
        #expect(resp["ok"] as? Bool == false)
        #expect((resp["error"] as? [String: Any])?["code"] as? String == "relay_offline")
        #expect(elapsed < 800)
    }

    @Test("sun_path length limit enforced")
    func sunPathLimit() {
        let longPath = "/tmp/" + String(repeating: "a", count: 120) + ".sock"
        let resp = UnixSocketBridge(socketPath: longPath).send(message: ["type": "hello"])
        #expect(resp["ok"] as? Bool == false)
        #expect((resp["error"] as? [String: Any])?["code"] as? String == "invalid_socket_path")
    }

    @Test("socket lookup order honors SAFARI_BROWSE_SOCKET and default")
    func socketLookupOrder() {
        let fromEnv = UnixSocketBridge.resolveSocket(
            environment: ["SAFARI_BROWSE_SOCKET": "/tmp/custom.sock", "HOME": "/Users/tester"]
        )
        #expect(fromEnv.path == "/tmp/custom.sock")
        #expect(fromEnv.source == "env:SAFARI_BROWSE_SOCKET")

        let fallback = UnixSocketBridge.resolveSocket(environment: ["HOME": "/Users/tester"])
        #expect(fallback.path == "/Users/tester/.local/state/safari-browse/relay.sock")
        #expect(fallback.source == "default")
    }

    @Test("maxLineBytes matches shared 16 MiB cap")
    func maxLineBytes() {
        #expect(UnixSocketBridge.maxLineBytes == 16 * 1024 * 1024)
    }

    @Test("pollReadTimeoutMs clamps safely", arguments: [
        PollTimeoutCase(label: "Int.max", type: "poll", timeoutMs: .int(Int.max), expected: UnixSocketBridge.maxReadTimeoutMs),
        PollTimeoutCase(label: "Int.max - 100", type: "poll", timeoutMs: .int(Int.max - 100), expected: UnixSocketBridge.maxReadTimeoutMs),
        PollTimeoutCase(label: "Int.min", type: "poll", timeoutMs: .int(Int.min), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "negative", type: "poll", timeoutMs: .int(-5_000), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "normal +5s grace", type: "poll", timeoutMs: .int(50_000), expected: 55_000),
        PollTimeoutCase(label: "non-poll ignores timeoutMs", type: "hello", timeoutMs: .int(Int.max), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "bool true", type: "poll", timeoutMs: .bool(true), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "bool false", type: "poll", timeoutMs: .bool(false), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "NaN", type: "poll", timeoutMs: .double(.nan), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "+Infinity", type: "poll", timeoutMs: .double(.infinity), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "-Infinity", type: "poll", timeoutMs: .double(-.infinity), expected: UnixSocketBridge.defaultReadTimeoutMs),
        PollTimeoutCase(label: "1e30 clamps to max", type: "poll", timeoutMs: .double(1e30), expected: UnixSocketBridge.maxReadTimeoutMs),
        PollTimeoutCase(label: "-1e30 clamps to default", type: "poll", timeoutMs: .double(-1e30), expected: UnixSocketBridge.defaultReadTimeoutMs),
    ])
    func pollReadTimeoutMs(testCase: PollTimeoutCase) {
        let actual = UnixSocketBridge.pollReadTimeoutMs(for: [
            "type": testCase.type,
            "timeoutMs": testCase.timeoutMs.value,
        ])
        #expect(actual == testCase.expected)
    }

    @Test("checkRelayStatus reports online for live server")
    func checkRelayStatusOnline() {
        let status = fixture.bridge.checkRelayStatus(timeoutMs: 500)
        #expect(status.online == true)
        #expect(status.socketPath == fixture.sockPath)
    }

    @Test("peer UID verification accepts same-UID server and rejects mismatched or invalid peer")
    func peerUIDVerification() {
        // Same-UID connection to live mock relay succeeds cleanly via both checkRelayStatus and send.
        let status = fixture.bridge.checkRelayStatus(timeoutMs: 500)
        #expect(status.online == true)
        let resp = fixture.bridge.send(message: [
            "type": "hello",
            "profileId": "prof-uid",
            "profileName": "SameUID",
        ])
        #expect(resp["type"] as? String == "hello_ok")

        // Direct verifyPeerUID coverage via AF_UNIX socketpair.
        var fds: [Int32] = [-1, -1]
        let rc = Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &fds)
        #expect(rc == 0)
        defer {
            if fds[0] >= 0 { Darwin.close(fds[0]) }
            if fds[1] >= 0 { Darwin.close(fds[1]) }
        }

        let currentUID = Darwin.geteuid()
        #expect(UnixSocketBridge.verifyPeerUID(fd: fds[0], expectedUID: currentUID) == nil)

        let mismatchedUID: uid_t = currentUID == 0 ? 1 : 0
        let mismatchReason = UnixSocketBridge.verifyPeerUID(fd: fds[0], expectedUID: mismatchedUID)
        #expect(mismatchReason != nil)
        #expect(mismatchReason?.contains("does not match") == true)

        let invalidReason = UnixSocketBridge.verifyPeerUID(fd: -1, expectedUID: currentUID)
        #expect(invalidReason != nil)
        #expect(invalidReason?.contains("failed to verify peer UID") == true)
    }
}
