{
  description = "Safari browser automation MCP/CLI powered by Blood and a Safari Web Extension";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      system = "aarch64-darwin";
      pkgs = import nixpkgs { inherit system; };
      lib = pkgs.lib;

      version = "0.1.0";
      bloodVersion = "0.0.22";

      blood = pkgs.stdenvNoCC.mkDerivation {
        pname = "blood";
        version = bloodVersion;

        src = pkgs.fetchurl {
          url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-macos-arm64.tar.gz";
          # From SHA256SUMS.txt in anomalyco/blood v0.0.22 release
          hash = "sha256-wlmQ7/F4ffChvgSmYXP19Gwy0MnJB2bsOyinDW8X1cQ=";
        };

        dontUnpack = true;
        dontFixup = true;

        installPhase = ''
          runHook preInstall

          mkdir -p "$out/libexec/blood" "$out/bin"
          tar -xzf "$src" -C "$out/libexec/blood"

          # Handle either flat archives (matching install.sh) or a single top-level directory.
          if [ -x "$out/libexec/blood/blood" ]; then
            prefix="$out/libexec/blood"
          else
            prefix="$(find "$out/libexec/blood" -maxdepth 2 -type f -name blood | head -n 1 | xargs dirname)"
          fi

          ln -s "$prefix/blood" "$out/bin/blood"
          if [ -x "$prefix/blood-dev" ]; then
            ln -s "$prefix/blood-dev" "$out/bin/blood-dev"
          fi

          runHook postInstall
        '';

        meta = {
          description = "Blood compiler toolchain (${bloodVersion}) for macOS arm64";
          homepage = "https://github.com/anomalyco/blood";
          license = lib.licenses.mit;
          platforms = [ "aarch64-darwin" ];
          mainProgram = "blood";
        };
      };

      bundleExtensionCmd = dst: ''
        rm -rf "${dst}"
        mkdir -p "${dst}/icons"
        esbuild \
          content-bundle=safari-ext/src/content/main.mjs \
          background-bundle=safari-ext/src/background/main.mjs \
          ui-bundle=safari-ext/src/ui/ui.mjs \
          --bundle --format=iife --target=safari17 \
          --outdir="${dst}"
        cp safari-ext/manifest.json safari-ext/popup.html safari-ext/options.html safari-ext/ui.css "${dst}/"
        cp safari-ext/icons/icon-{16,32,48,128}.png "${dst}/icons/"
      '';

      # Pure Nix build for the Safari Web Extension JS bundle using esbuild.
      safari-browse-extension = pkgs.stdenvNoCC.mkDerivation {
        pname = "safari-browse-extension";
        inherit version;

        src = self;

        nativeBuildInputs = [ pkgs.esbuild ];

        buildPhase = ''
          runHook preBuild
          ${bundleExtensionCmd "dist-safari/extension"}
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p "$out/share/safari-browse/extension"
          cp -r dist-safari/extension/. "$out/share/safari-browse/extension/"
          runHook postInstall
        '';

        meta = {
          description = "Safari Web Extension bundle for safari-browse";
          homepage = "https://github.com/ncwade/safari-browse";
          license = lib.licenses.mit;
          platforms = [ "aarch64-darwin" ];
        };
      };

      # Builds the single pure-Blood safari-browse binary and extension assets purely inside
      # the Nix sandbox (zero external Blood dependencies, zero unsafe/FFI).
      safari-browse = pkgs.stdenv.mkDerivation {
        pname = "safari-browse";
        inherit version;

        src = self;

        nativeBuildInputs = [
          blood
        ];

        dontConfigure = true;

        buildPhase = ''
          runHook preBuild

          export HOME="$TMPDIR/home"
          mkdir -p "$HOME"

          # Zero external Blood dependencies; keep cache dir writable inside sandbox.
          export BLOOD_PKG_CACHE="$TMPDIR/blood-pkgs"
          mkdir -p "$BLOOD_PKG_CACHE"

          # Match the pinned release toolchain bundled by this flake.
          export BLOOD_TOOLCHAIN=local
          export BLOOD_TOOLCHAIN_AUTO=0

          # Build native Blood binary (`safari-browse`).
          blood build --release -o "$TMPDIR/safari-browse" app

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall

          mkdir -p "$out/bin" "$out/share/safari-browse/extension"
          install -m 0755 "$TMPDIR/safari-browse" "$out/bin/safari-browse"

          cp -r "${safari-browse-extension}/share/safari-browse/extension/." "$out/share/safari-browse/extension/"

          runHook postInstall
        '';

        passthru = {
          inherit blood;
          extension = safari-browse-extension;
        };

        meta = {
          description = "Safari browser automation MCP server and CLI powered by Blood";
          homepage = "https://github.com/ncwade/safari-browse";
          license = lib.licenses.mit;
          platforms = [ "aarch64-darwin" ];
          mainProgram = "safari-browse";
        };
      };

      mkApp =
        {
          name,
          description,
          runtimeInputs ? [ ],
          text,
        }:
        let
          drv = pkgs.writeShellApplication {
            inherit name runtimeInputs text;
          };
        in
        {
          type = "app";
          program = "${drv}/bin/${name}";
          meta.description = description;
        };

      appsSet = rec {
        build-ext = mkApp {
          name = "build-ext";
          description = "Build the Safari Web Extension bundle into dist-safari/extension";
          runtimeInputs = [ pkgs.esbuild ];
          text = ''
            ${bundleExtensionCmd "dist-safari/extension"}
            printf '%s\n' "$PWD/dist-safari/extension"
          '';
        };

        test-ext = mkApp {
          name = "test-ext";
          description = "Build and test the Safari Web Extension";
          runtimeInputs = [
            pkgs.nodejs
            pkgs.esbuild
          ];
          text = ''
            ${bundleExtensionCmd "dist-safari/extension"}
            node --test tests/extension/*.test.mjs
          '';
        };

        test-blood = mkApp {
          name = "test-blood";
          description = "Run blood check, blood lint, and blood test";
          runtimeInputs = [ blood ];
          text = ''
            export BLOOD_TOOLCHAIN=local
            export BLOOD_TOOLCHAIN_AUTO=0
            blood check
            blood lint
            blood test
          '';
        };

        test-swift = mkApp {
          name = "test-swift";
          description = "Run Swift unit tests for macos-app";
          text = ''
            export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
            swift test --package-path macos-app
          '';
        };

        test-webkit = mkApp {
          name = "test-webkit";
          description = "Build the extension and run the macOS WKWebView smoke test";
          runtimeInputs = [ pkgs.esbuild ];
          text = ''
            export PATH="$PATH:/usr/bin:/bin:/usr/sbin:/sbin"
            ${bundleExtensionCmd "dist-safari/extension"}
            swift tests/webkit/smoke.swift
          '';
        };

        test-e2e = mkApp {
          name = "test-e2e";
          description = "Run the end-to-end relay/CLI/MCP test suite";
          runtimeInputs = [ pkgs.nodejs ];
          text = ''
            export SAFARI_BROWSE_BIN="''${SAFARI_BROWSE_BIN:-${safari-browse}/bin/safari-browse}"
            node tests/e2e/run.mjs
          '';
        };

        test = mkApp {
          name = "test";
          description = "Run all safari-browse verification suites";
          text = ''
            "${test-blood.program}"
            "${test-ext.program}"
            "${test-webkit.program}"
            "${test-swift.program}"
            "${test-e2e.program}"
          '';
        };

        build-safari-app = mkApp {
          name = "build-safari-app";
          description = "Build and install SafariBrowse.app into ~/Applications using system Xcode";
          text = ''
            # Run with system Xcode tools outside the Nix sandbox.
            export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

            WORK_DIR="$(mktemp -d "''${TMPDIR:-/tmp}/safari-browse-app.XXXXXX")"
            trap 'chmod -R u+w "$WORK_DIR" 2>/dev/null || true; rm -rf "$WORK_DIR"' EXIT

            XCODEPROJ="${self}/macos-app/SafariBrowse.xcodeproj"
            EXT_DIR="${safari-browse-extension}/share/safari-browse/extension"
            DERIVED_DATA="$WORK_DIR/derived"
            OUTPUT_APP="$WORK_DIR/SafariBrowse.app"
            ARCHIVE_PATH="$WORK_DIR/SafariBrowse.xcarchive"
            EXPORT_DIR="$WORK_DIR/export"
            EXPORT_OPTIONS="${self}/macos-app/Config/ExportOptions-DeveloperID.plist"
            BUNDLE_ID="com.ncwade.safari-browse"
            APP_NAME="SafariBrowse"
            CONFIGURATION="Release"
            DEVELOPMENT_TEAM="''${DEVELOPMENT_TEAM:-}"
            APP_GROUP=""
            AD_HOC=0
            DEVELOPER_ID=0
            INSTALL_APP=1
            EXPLICIT_OUTPUT=0
            HELPER_BIN="${safari-browse}/bin/safari-browse"
            NO_HELPER=0

            abspath() {
              if [[ "$1" = /* ]]; then
                printf '%s\n' "$1"
              else
                printf '%s/%s\n' "$PWD" "$1"
              fi
            }

            usage() {
              cat <<'EOF'
            Usage: nix run .#build-safari-app -- [options]

            Options:
              --ad-hoc                 Sign ad-hoc (CODE_SIGN_IDENTITY=-, CODE_SIGNING_REQUIRED=NO)
              --team <TEAM_ID>         Apple Development team ID (or set DEVELOPMENT_TEAM env var)
              --developer-id           Archive and export a Hardened Runtime, timestamped Developer ID .app
              --archive-path <path>    .xcarchive output path for --developer-id
              --export-dir <path>      Export directory for --developer-id
              --export-options <path>  ExportOptions plist (default: macos-app/Config/ExportOptions-DeveloperID.plist)
              --app-group <GROUP_ID>   Build sandboxed with App Group container socket (<group>/s.sock)
              --helper <path>          Embed safari-browse CLI binary at Contents/Helpers/safari-browse
              --no-helper              Skip embedding safari-browse under Contents/Helpers/
              --install                Copy built SafariBrowse.app to ~/Applications/SafariBrowse.app (default)
              --no-install             Do not copy to ~/Applications/SafariBrowse.app
              --ext-dir <path>         Path to built Web Extension directory
              --bundle-id <id>         Host app bundle identifier (default: com.ncwade.safari-browse)
              --configuration <cfg>    Debug or Release (default: Release)
              --derived-data <path>    xcodebuild DerivedData path
              --output <path>          Final copied .app destination
              -h, --help               Show this help text
            EOF
            }

            if [[ "$#" -eq 0 && -z "$DEVELOPMENT_TEAM" ]]; then
              AD_HOC=1
            fi

            while [[ $# -gt 0 ]]; do
              case "$1" in
                --ad-hoc) AD_HOC=1; shift ;;
                --team) DEVELOPMENT_TEAM="''${2:?missing value for --team}"; shift 2 ;;
                --developer-id) DEVELOPER_ID=1; shift ;;
                --archive-path) ARCHIVE_PATH="''${2:?missing value for --archive-path}"; shift 2 ;;
                --export-dir) EXPORT_DIR="''${2:?missing value for --export-dir}"; shift 2 ;;
                --export-options) EXPORT_OPTIONS="''${2:?missing value for --export-options}"; shift 2 ;;
                --app-group) APP_GROUP="''${2:?missing value for --app-group}"; shift 2 ;;
                --helper) HELPER_BIN="''${2:?missing value for --helper}"; NO_HELPER=0; shift 2 ;;
                --no-helper) NO_HELPER=1; HELPER_BIN=""; shift ;;
                --install) INSTALL_APP=1; shift ;;
                --no-install) INSTALL_APP=0; shift ;;
                --ext-dir) EXT_DIR="''${2:?missing value for --ext-dir}"; shift 2 ;;
                --bundle-id) BUNDLE_ID="''${2:?missing value for --bundle-id}"; shift 2 ;;
                --configuration) CONFIGURATION="''${2:?missing value for --configuration}"; shift 2 ;;
                --derived-data) DERIVED_DATA="''${2:?missing value for --derived-data}"; shift 2 ;;
                --output) OUTPUT_APP="''${2:?missing value for --output}"; EXPLICIT_OUTPUT=1; shift 2 ;;
                -h|--help) usage; exit 0 ;;
                *) echo "error: unknown option: $1" >&2; usage >&2; exit 1 ;;
              esac
            done

            EXT_DIR="$(abspath "$EXT_DIR")"
            DERIVED_DATA="$(abspath "$DERIVED_DATA")"
            OUTPUT_APP="$(abspath "$OUTPUT_APP")"
            ARCHIVE_PATH="$(abspath "$ARCHIVE_PATH")"
            EXPORT_DIR="$(abspath "$EXPORT_DIR")"
            EXPORT_OPTIONS="$(abspath "$EXPORT_OPTIONS")"

            [[ "$DEVELOPER_ID" -eq 1 && "$AD_HOC" -eq 1 ]] && { echo "error: --developer-id and --ad-hoc are mutually exclusive." >&2; exit 1; }
            [[ "$DEVELOPER_ID" -eq 1 && -z "$DEVELOPMENT_TEAM" ]] && { echo "error: --developer-id requires --team <TEAM_ID> or DEVELOPMENT_TEAM=<TEAM_ID>." >&2; exit 1; }
            [[ "$DEVELOPER_ID" -eq 1 && ! -f "$EXPORT_OPTIONS" ]] && { echo "error: missing ExportOptions plist at $EXPORT_OPTIONS" >&2; exit 1; }
            [[ ! -d "$XCODEPROJ" ]] && { echo "error: missing Xcode project at $XCODEPROJ" >&2; exit 1; }
            [[ ! -f "$EXT_DIR/manifest.json" ]] && { echo "error: missing $EXT_DIR/manifest.json" >&2; exit 1; }

            if [[ "$NO_HELPER" -eq 0 ]]; then
              HELPER_BIN="$(abspath "$HELPER_BIN")"
              [[ -x "$HELPER_BIN" ]] || { echo "error: --helper binary is missing or not executable: $HELPER_BIN" >&2; exit 1; }
            fi

            command -v xcodebuild >/dev/null 2>&1 || { echo "error: xcodebuild not found. Install Xcode and run 'xcode-select --install'." >&2; exit 1; }

            if [[ -z "$APP_GROUP" && -n "$DEVELOPMENT_TEAM" && "$AD_HOC" -eq 0 ]]; then
              APP_GROUP="''${DEVELOPMENT_TEAM}.com.ncwade.safari-browse"
            fi

            if [[ "$AD_HOC" -eq 1 && -z "$APP_GROUP" ]]; then
              echo "warning: --ad-hoc builds are sandboxed without an App Group entitlement." >&2
              echo "         Safari Web Extensions in an ad-hoc sandbox cannot reach ~/.local/state/safari-browse/relay.sock" >&2
              echo "         or ~/Library/Group Containers/<TEAM_ID>.com.ncwade.safari-browse/s.sock." >&2
              echo "         Use --team <TEAM_ID> (or DEVELOPMENT_TEAM=<TEAM_ID>) for live relay IPC." >&2
            fi

            if [[ -n "$APP_GROUP" ]]; then
              echo "==> Using App Group entitlements ($APP_GROUP)"
              APP_ENTITLEMENTS="Config/HostSandboxedAppGroup.entitlements"
              EXT_ENTITLEMENTS="Config/SandboxedAppGroup.entitlements"
            else
              echo "==> Using sandboxed entitlements (no App Group)"
              APP_ENTITLEMENTS="Config/Sandboxed.entitlements"
              EXT_ENTITLEMENTS="Config/Sandboxed.entitlements"
            fi

            COMMON_XCODEBUILD_ARGS=(
              -project "$XCODEPROJ"
              -scheme "$APP_NAME"
              -configuration "$CONFIGURATION"
              -derivedDataPath "$DERIVED_DATA"
              -destination "platform=macOS"
              "SAFARI_BROWSE_BUNDLE_ID=$BUNDLE_ID"
              "SAFARI_BROWSE_EXT_DIR=$EXT_DIR"
              "SAFARI_BROWSE_APP_GROUP=$APP_GROUP"
              "SAFARI_BROWSE_HELPER_BIN=$HELPER_BIN"
              "SAFARI_BROWSE_APP_ENTITLEMENTS=$APP_ENTITLEMENTS"
              "SAFARI_BROWSE_EXT_ENTITLEMENTS=$EXT_ENTITLEMENTS"
            )

            LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

            if [[ "$DEVELOPER_ID" -eq 1 ]]; then
              command -v python3 >/dev/null 2>&1 || { echo "error: python3 not found." >&2; exit 1; }
              echo "==> Archiving Developer ID signed $APP_NAME (team=$DEVELOPMENT_TEAM, $CONFIGURATION)"
              rm -rf "$ARCHIVE_PATH" "$EXPORT_DIR"
              mkdir -p "$(dirname "$ARCHIVE_PATH")" "$EXPORT_DIR"

              xcodebuild archive "''${COMMON_XCODEBUILD_ARGS[@]}" \
                -archivePath "$ARCHIVE_PATH" \
                DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" CODE_SIGN_STYLE=Automatic \
                ENABLE_HARDENED_RUNTIME=YES OTHER_CODE_SIGN_FLAGS="--timestamp"

              TEMP_EXPORT_PLIST="$WORK_DIR/export-options.plist"
              python3 -c '
            import plistlib, sys
            with open(sys.argv[1], "rb") as f: data = plistlib.load(f)
            data["teamID"] = sys.argv[3]
            with open(sys.argv[2], "wb") as f: plistlib.dump(data, f)
            ' "$EXPORT_OPTIONS" "$TEMP_EXPORT_PLIST" "$DEVELOPMENT_TEAM"

              echo "==> Exporting Developer ID .app to $EXPORT_DIR"
              xcodebuild -exportArchive \
                -archivePath "$ARCHIVE_PATH" -exportOptionsPlist "$TEMP_EXPORT_PLIST" -exportPath "$EXPORT_DIR"
              BUILT_APP="$EXPORT_DIR/$APP_NAME.app"
            else
              XCODEBUILD_ARGS=("''${COMMON_XCODEBUILD_ARGS[@]}")
              if [[ "$AD_HOC" -eq 1 ]]; then
                echo "==> Building ad-hoc signed $APP_NAME ($CONFIGURATION)"
                XCODEBUILD_ARGS+=(
                  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGN_STYLE=Manual
                  DEVELOPMENT_TEAM="" PROVISIONING_PROFILE_SPECIFIER="" ENABLE_HARDENED_RUNTIME=NO
                )
              elif [[ -n "$DEVELOPMENT_TEAM" ]]; then
                echo "==> Building Apple Development signed $APP_NAME (team=$DEVELOPMENT_TEAM, $CONFIGURATION)"
                XCODEBUILD_ARGS+=(DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" CODE_SIGN_STYLE=Automatic ENABLE_HARDENED_RUNTIME=YES)
              else
                echo "==> Building $APP_NAME ($CONFIGURATION) with default Xcode signing settings"
              fi
              xcodebuild "''${XCODEBUILD_ARGS[@]}" build
              BUILT_APP="$DERIVED_DATA/Build/Products/$CONFIGURATION/$APP_NAME.app"
            fi

            [[ -d "$BUILT_APP" ]] || { echo "error: expected built app at $BUILT_APP" >&2; exit 1; }

            rm -rf "$OUTPUT_APP"
            mkdir -p "$(dirname "$OUTPUT_APP")"
            ditto "$BUILT_APP" "$OUTPUT_APP"

            EMBEDDED_APPEX="$OUTPUT_APP/Contents/PlugIns/SafariBrowseExtension.appex"
            [[ -d "$EMBEDDED_APPEX" ]] || { echo "error: missing embedded extension at $EMBEDDED_APPEX" >&2; exit 1; }
            [[ -f "$EMBEDDED_APPEX/Contents/Resources/manifest.json" ]] || { echo "error: missing extension resources in $EMBEDDED_APPEX" >&2; exit 1; }

            EMBEDDED_HELPER="$OUTPUT_APP/Contents/Helpers/safari-browse"
            if [[ "$NO_HELPER" -eq 0 ]]; then
              [[ -x "$EMBEDDED_HELPER" ]] || { echo "error: missing embedded helper binary at $EMBEDDED_HELPER" >&2; exit 1; }
            fi
            codesign --verify --deep --strict "$OUTPUT_APP"

            unregister_app() {
              pluginkit -r "$1/Contents/PlugIns/SafariBrowseExtension.appex" 2>/dev/null || true
              [[ -x "$LSREGISTER" ]] && "$LSREGISTER" -u "$1" 2>/dev/null || true
            }

            register_app() {
              [[ -x "$LSREGISTER" ]] && "$LSREGISTER" -f "$1" 2>/dev/null || true
              pluginkit -a "$1/Contents/PlugIns/SafariBrowseExtension.appex" 2>/dev/null || true
            }

            # Prevent duplicate Safari extension entries caused by xcodebuild registering DerivedData/export.
            unregister_app "$BUILT_APP"
            [[ "$DEVELOPER_ID" -eq 0 ]] && rm -rf "$BUILT_APP"

            if [[ "$INSTALL_APP" -eq 1 ]]; then
              INSTALL_DST="$HOME/Applications/$APP_NAME.app"
              unregister_app "$OUTPUT_APP"
              mkdir -p "$HOME/Applications"
              rm -rf "$INSTALL_DST"
              ditto "$OUTPUT_APP" "$INSTALL_DST"
              register_app "$INSTALL_DST"
              echo "==> Built and installed successfully:"
              echo "    App:       $INSTALL_DST"
              echo "    Extension: $INSTALL_DST/Contents/PlugIns/SafariBrowseExtension.appex"
              if [[ -x "$INSTALL_DST/Contents/Helpers/safari-browse" ]]; then
                echo "    Helper:    $INSTALL_DST/Contents/Helpers/safari-browse"
              fi
            elif [[ "$EXPLICIT_OUTPUT" -eq 0 ]]; then
              echo "==> Temporary verification bundle passed build and codesign checks."
              echo "    Not registering temporary bundle with LaunchServices/pluginkit (will be cleaned up on exit)."
              echo "    Pass --output <path> to keep the built .app bundle."
            else
              if [[ ! -d "$HOME/Applications/$APP_NAME.app" ]]; then
                register_app "$OUTPUT_APP"
              fi
              echo "==> Built successfully:"
              echo "    App:       $OUTPUT_APP"
              echo "    Extension: $EMBEDDED_APPEX"
              if [[ -x "$EMBEDDED_HELPER" ]]; then
                echo "    Helper:    $EMBEDDED_HELPER"
              fi
            fi

            if [[ -n "$APP_GROUP" ]]; then
              echo "    App Group: $APP_GROUP"
              echo "    Socket:    $HOME/Library/Group Containers/$APP_GROUP/s.sock"
            fi
          '';
        };

        install-cli = mkApp {
          name = "install-cli";
          description = "Symlink the SafariBrowse.app bundled safari-browse CLI into ~/.local/bin";
          text = ''
            APP_PATH="$HOME/Applications/SafariBrowse.app"
            BIN_DIR="$HOME/.local/bin"

            abspath() {
              local p="$1"
              case "$p" in
                /*) ;;
                .) p="$PWD" ;;
                ./*) p="$PWD/''${p#./}" ;;
                *) p="$PWD/$p" ;;
              esac
              while [[ "$p" != "/" && "$p" == */ ]]; do
                p="''${p%/}"
              done
              printf '%s\n' "$p"
            }

            usage() {
              cat <<'EOF'
            Usage: nix run .#install-cli -- [options]

            Options:
              --app <path>       Path to SafariBrowse.app (default: ~/Applications/SafariBrowse.app)
              --bin-dir <dir>    Target directory for the symlink (default: ~/.local/bin)
              -h, --help         Show this help text
            EOF
            }

            while [[ $# -gt 0 ]]; do
              case "$1" in
                --app) APP_PATH="''${2:?missing value for --app}"; shift 2 ;;
                --bin-dir) BIN_DIR="''${2:?missing value for --bin-dir}"; shift 2 ;;
                -h|--help) usage; exit 0 ;;
                *) echo "error: unknown option: $1" >&2; usage >&2; exit 1 ;;
              esac
            done

            APP_PATH="$(abspath "$APP_PATH")"
            BIN_DIR="$(abspath "$BIN_DIR")"

            HELPER="$APP_PATH/Contents/Helpers/safari-browse"
            if [[ ! -x "$HELPER" ]]; then
              echo "error: bundled helper not found or not executable: $HELPER" >&2
              echo "Run 'nix run .#build-safari-app' first (or pass --app <path>)." >&2
              exit 1
            fi

            mkdir -p "$BIN_DIR"
            ln -sf "$HELPER" "$BIN_DIR/safari-browse"
            "$BIN_DIR/safari-browse" version

            case ":''${PATH:-}:" in
              *":$BIN_DIR:"*) ;;
              *) echo "note: add $BIN_DIR to your PATH to invoke 'safari-browse' directly." >&2 ;;
            esac
          '';
        };

        release = mkApp {
          name = "release";
          description = "Build, notarize, staple, and optionally publish a Developer ID SafariBrowse DMG release";
          runtimeInputs = [
            pkgs.gh
            pkgs.jq
          ];
          text = ''
            # Prefer macOS Apple signing/notarization tools while keeping Nix-provided gh and jq on PATH.
            export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

            DEVELOPMENT_TEAM="''${DEVELOPMENT_TEAM:-}"
            NOTARY_PROFILE="''${NOTARY_PROFILE:-}"
            VERSION="${version}"
            BUNDLE_ID="com.ncwade.safari-browse"
            APP_GROUP=""
            OUT_DIR="$PWD/dist/release"
            PUBLISH=0
            DRAFT=0
            SKIP_NOTARIZE=0

            abspath() {
              if [[ "$1" = /* ]]; then
                printf '%s\n' "$1"
              else
                printf '%s/%s\n' "$PWD" "$1"
              fi
            }

            usage() {
              cat <<'EOF'
            Usage: nix run .#release -- [options]

            Options:
              --team <TEAM_ID>          Apple Development team ID (or set DEVELOPMENT_TEAM env var)
              --notary-profile <NAME>   notarytool keychain profile (or set NOTARY_PROFILE env var)
              --version <VER>           Release version string (default: ${version})
              --bundle-id <ID>          Host app bundle identifier (default: com.ncwade.safari-browse)
              --app-group <GROUP_ID>    Custom App Group identifier passed to build-safari-app
              --out-dir <DIR>           Output directory for DMG and SHA256SUMS.txt (default: ./dist/release)
              --publish                 Create GitHub Release v<VER> via gh release create
              --draft                   Implies --publish and creates a draft GitHub Release
              --skip-notarize           Skip notarytool, stapler, and spctl assessment
              -h, --help                Show this help text
            EOF
            }

            while [[ $# -gt 0 ]]; do
              case "$1" in
                --team) DEVELOPMENT_TEAM="''${2:?missing value for --team}"; shift 2 ;;
                --notary-profile) NOTARY_PROFILE="''${2:?missing value for --notary-profile}"; shift 2 ;;
                --version) VERSION="''${2:?missing value for --version}"; shift 2 ;;
                --bundle-id) BUNDLE_ID="''${2:?missing value for --bundle-id}"; shift 2 ;;
                --app-group) APP_GROUP="''${2:?missing value for --app-group}"; shift 2 ;;
                --out-dir) OUT_DIR="''${2:?missing value for --out-dir}"; shift 2 ;;
                --publish) PUBLISH=1; shift ;;
                --draft) PUBLISH=1; DRAFT=1; shift ;;
                --skip-notarize) SKIP_NOTARIZE=1; shift ;;
                -h|--help) usage; exit 0 ;;
                *) echo "error: unknown option: $1" >&2; usage >&2; exit 1 ;;
              esac
            done

            VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.]+)?$'
            if [[ ! "$VERSION" =~ $VERSION_RE ]]; then
              echo "error: invalid --version '$VERSION' (expected semver-like format, e.g. 0.1.0 or 0.1.0-rc.1)." >&2
              exit 1
            fi

            FLAKE_VERSION="${version}"
            XCCONFIG_VERSION="$(
              sed -nE 's/^[[:space:]]*MARKETING_VERSION[[:space:]]*=[[:space:]]*([^[:space:]]+)[[:space:]]*$/\1/p' \
                "${self}/macos-app/Config/Base.xcconfig" | head -n 1
            )"
            MANIFEST_VERSION="$(jq -r '.version // empty' "${self}/safari-ext/manifest.json")"
            CORE_VERSION="$(
              sed -nE 's/^[[:space:]]*pub[[:space:]]+const[[:space:]]+VERSION[[:space:]]*:[[:space:]]*str[[:space:]]*=[[:space:]]*"([^"]+)"[[:space:]]*$/\1/p' \
                "${self}/pkg/core/src/core.blood" | head -n 1
            )"

            VERSION_MISMATCHES=()
            [[ "$FLAKE_VERSION" == "$VERSION" ]] || VERSION_MISMATCHES+=("flake.nix (version=$FLAKE_VERSION)")
            [[ "$XCCONFIG_VERSION" == "$VERSION" ]] || VERSION_MISMATCHES+=("macos-app/Config/Base.xcconfig (MARKETING_VERSION=''${XCCONFIG_VERSION:-<missing>})")
            [[ "$MANIFEST_VERSION" == "$VERSION" ]] || VERSION_MISMATCHES+=("safari-ext/manifest.json (version=''${MANIFEST_VERSION:-<missing>})")
            [[ "$CORE_VERSION" == "$VERSION" ]] || VERSION_MISMATCHES+=("pkg/core/src/core.blood (VERSION=''${CORE_VERSION:-<missing>})")

            if [[ "''${#VERSION_MISMATCHES[@]}" -gt 0 ]]; then
              echo "error: release version '$VERSION' does not match repository version constants:" >&2
              for item in "''${VERSION_MISMATCHES[@]}"; do
                echo "  - $item" >&2
              done
              echo "Update all version constants (flake.nix, macos-app/Config/Base.xcconfig, safari-ext/manifest.json, pkg/core/src/core.blood) to '$VERSION' before cutting a release." >&2
              exit 1
            fi

            [[ -n "$DEVELOPMENT_TEAM" ]] || { echo "error: --team <TEAM_ID> or DEVELOPMENT_TEAM=<TEAM_ID> is required." >&2; exit 1; }
            if [[ "$SKIP_NOTARIZE" -eq 0 && -z "$NOTARY_PROFILE" ]]; then
              echo "error: --notary-profile <NAME> or NOTARY_PROFILE=<NAME> is required (or pass --skip-notarize)." >&2
              exit 1
            fi

            OUT_DIR="$(abspath "$OUT_DIR")"
            WORK_DIR="$(mktemp -d "''${TMPDIR:-/tmp}/safari-browse-release.XXXXXX")"
            trap 'chmod -R u+w "$WORK_DIR" 2>/dev/null || true; rm -rf "$WORK_DIR"' EXIT

            DMG_ROOT="$WORK_DIR/dmg-root"
            mkdir -p "$DMG_ROOT" "$OUT_DIR"

            BUILD_ARGS=(
              --developer-id
              --team "$DEVELOPMENT_TEAM"
              --bundle-id "$BUNDLE_ID"
              --no-install
              --output "$DMG_ROOT/SafariBrowse.app"
            )
            if [[ -n "$APP_GROUP" ]]; then
              BUILD_ARGS+=(--app-group "$APP_GROUP")
            fi

            echo "==> Building Developer ID SafariBrowse.app (version=$VERSION, team=$DEVELOPMENT_TEAM)"
            "${build-safari-app.program}" "''${BUILD_ARGS[@]}"

            echo "==> Verifying app signature"
            codesign --verify --deep --strict --verbose=2 "$DMG_ROOT/SafariBrowse.app"

            SIGN_IDENTITY="$(
              codesign -dvvv "$DMG_ROOT/SafariBrowse.app" 2>&1 \
                | sed -n 's/^Authority=\(Developer ID Application:.*\)$/\1/p' \
                | head -n 1
            )"
            [[ -n "$SIGN_IDENTITY" ]] || { echo "error: could not find 'Developer ID Application:' authority on $DMG_ROOT/SafariBrowse.app" >&2; exit 1; }

            ln -s /Applications "$DMG_ROOT/Applications"
            DMG_PATH="$OUT_DIR/SafariBrowse-''${VERSION}-arm64.dmg"

            echo "==> Creating DMG at $DMG_PATH"
            hdiutil create -volname "SafariBrowse ''${VERSION}" -srcfolder "$DMG_ROOT" -ov -format UDZO "$DMG_PATH"

            echo "==> Signing DMG with $SIGN_IDENTITY"
            codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_PATH"

            if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
              echo "==> Submitting DMG for notarization (profile=$NOTARY_PROFILE)"
              xcrun notarytool submit "$DMG_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
              echo "==> Stapling and validating notarization ticket"
              xcrun stapler staple "$DMG_PATH"
              xcrun stapler validate "$DMG_PATH"
              spctl --assess --type open --context context:primary-signature -vv "$DMG_PATH"
            fi

            (
              cd "$OUT_DIR"
              shasum -a 256 "$(basename "$DMG_PATH")" > SHA256SUMS.txt
            )

            echo "==> Release artifacts ready:"
            echo "    DMG:       $DMG_PATH"
            echo "    Checksums: $OUT_DIR/SHA256SUMS.txt"

            if [[ "$PUBLISH" -eq 1 ]]; then
              RELEASE_ARGS=(
                "v''${VERSION}"
                "$DMG_PATH"
                "$OUT_DIR/SHA256SUMS.txt"
                --title "safari-browse v''${VERSION}"
                --generate-notes
              )
              if [[ "$DRAFT" -eq 1 ]]; then
                RELEASE_ARGS+=(--draft)
              fi
              echo "==> Publishing GitHub Release v''${VERSION}"
              gh release create "''${RELEASE_ARGS[@]}"
            fi
          '';
        };
      };
    in
    {
      packages.${system} = {
        default = safari-browse;
        extension = safari-browse-extension;
        inherit safari-browse blood safari-browse-extension;
      };

      checks.${system} = {
        extension = pkgs.runCommand "safari-browse-extension-check" {
          nativeBuildInputs = [
            pkgs.nodejs
            pkgs.esbuild
          ];
        } ''
          cp -r "${self}/." work
          chmod -R u+w work
          cd work
          ${bundleExtensionCmd "dist-safari/extension"}
          node --test tests/extension/*.test.mjs
          touch "$out"
        '';

        blood = pkgs.stdenv.mkDerivation {
          name = "safari-browse-blood-check";
          src = self;
          nativeBuildInputs = [ blood ];
          dontConfigure = true;
          buildPhase = ''
            export HOME="$TMPDIR/home"
            export BLOOD_PKG_CACHE="$TMPDIR/blood-pkgs"
            export BLOOD_TOOLCHAIN=local
            export BLOOD_TOOLCHAIN_AUTO=0
            mkdir -p "$HOME" "$BLOOD_PKG_CACHE"
            blood check
            blood lint
            blood test
          '';
          installPhase = ''
            touch "$out"
          '';
        };
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [
          blood
          pkgs.esbuild
          pkgs.nodejs
          pkgs.jq
          pkgs.git
          pkgs.curl
        ];

        shellHook = ''
          echo "safari-browse devShell (aarch64-darwin)"
          echo "  blood:   $(command -v blood) ($(blood --version 2>/dev/null || echo unknown))"
          echo "  esbuild: $(command -v esbuild) ($(esbuild --version 2>/dev/null || echo unknown))"
          echo "  node:    $(command -v node) ($(node --version 2>/dev/null || echo unknown))"
          echo "  Xcode:   use system /usr/bin/xcodebuild for SafariBrowse.app"
          echo "  Deps:    zero external Blood or npm dependencies, zero unsafe/FFI (pure Nix sandbox builds)"
        '';
      };

      apps.${system} = appsSet;
    };
}
