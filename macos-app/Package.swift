// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SafariBrowseBridge",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "UnixSocketBridge", targets: ["UnixSocketBridge"]),
    ],
    targets: [
        .target(
            name: "UnixSocketBridge",
            path: "Shared"
        ),
        .testTarget(
            name: "UnixSocketBridgeTests",
            dependencies: ["UnixSocketBridge"],
            path: "Tests"
        ),
    ]
)
