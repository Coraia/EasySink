#!/usr/bin/env python3
"""Bootstrap the EasySink iOS Xcode project & embedded Python 3.13 runtime.

Idempotent and self-contained:
1. Ensures BeeWare Python-3.13-iOS-support (Python.xcframework) is extracted into ios/Vendor/.
2. Installs pure-Python + prebuilt cp313 iOS arm64 binary wheels (pydantic-core from
   pypi.flet.dev, pillow from PyPI) into separate simulator & device site-packages dirs.
3. Generates ios/EasySink.xcodeproj/project.pbxproj ready to open in Xcode (Cmd+R on
   iOS Simulator or a USB-connected iPhone).
"""
from __future__ import annotations

import argparse
import gzip
import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IOS_DIR = ROOT / "ios"
CACHE_DIR = IOS_DIR / ".cache"
VENDOR_DIR = IOS_DIR / "Vendor"

PYTHON_SUPPORT_TAG = "3.13-b20"
PYTHON_SUPPORT_TARBALL = "Python-3.13-iOS-support.b20.tar.gz"
PYTHON_VERSION = "3.13"

# Core packages for embedded iOS EasySink (mirrors Android Chaquopy core, pure-Python + prebuilt iOS arm64 wheels).
PURE_AND_MOBILE_PACKAGES = [
    "pydantic-core==2.50.4",
    "pydantic>=2.9",
    "pydantic-settings>=2.9",
    "fastapi>=0.115",
    "uvicorn>=0.32",
    "httpx>=0.28",
    "python-multipart>=0.0.20",
    "markdown-it-py>=4,<5",
    "pillow==13.0.0",
    "certifi",
    "python-dotenv>=1.0",
]

TARGETS = {
    "iphonesimulator": "ios_13_0_arm64_iphonesimulator",
    "iphoneos": "ios_13_0_arm64_iphoneos",
}


def run(cmd: list[str], **kwargs) -> None:
    print("+", " ".join(str(c) for c in cmd), flush=True)
    subprocess.run([str(c) for c in cmd], check=True, **kwargs)


def ensure_python_xcframework() -> Path:
    xcf = VENDOR_DIR / "Python.xcframework"
    if (xcf / "Info.plist").is_file() and (xcf / "build" / "utils.sh").is_file():
        print(f"[ok] Python.xcframework already present at {xcf}")
        return xcf

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    VENDOR_DIR.mkdir(parents=True, exist_ok=True)
    tarball = CACHE_DIR / PYTHON_SUPPORT_TARBALL
    if not tarball.is_file():
        run([
            "gh", "release", "download", PYTHON_SUPPORT_TAG,
            "--repo", "beeware/Python-Apple-support",
            "--pattern", PYTHON_SUPPORT_TARBALL,
            "--dir", str(CACHE_DIR),
            "--clobber",
        ])
    print(f"[extract] {tarball} -> {VENDOR_DIR}")
    with tarfile.open(tarball, "r:gz") as tf:
        tf.extractall(VENDOR_DIR, filter="data")
    return xcf


def install_site_packages(slice_name: str, platform_tag: str, force: bool = False) -> Path:
    dest = VENDOR_DIR / f"site-packages-{slice_name}"
    marker = dest / ".easysink-ios-ready"
    if marker.is_file() and not force:
        print(f"[ok] {dest} already installed")
        return dest

    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)

    pip_python = ROOT / ".venv" / "bin" / "python"
    if not pip_python.is_file():
        pip_python = Path(sys.executable)

    # Ensure pip is available in the build python (uv venvs sometimes omit pip; fall back to uv pip or system python3.13).
    has_pip = subprocess.run([str(pip_python), "-m", "pip", "--version"], capture_output=True).returncode == 0
    if not has_pip:
        for candidate in ("/opt/homebrew/bin/python3.13", shutil.which("python3.13"), shutil.which("python3")):
            if candidate and subprocess.run([candidate, "-m", "pip", "--version"], capture_output=True).returncode == 0:
                pip_python = Path(candidate)
                has_pip = True
                break
    if not has_pip:
        raise RuntimeError("pip is required on the build Mac to download iOS wheels.")

    run([
        str(pip_python), "-m", "pip", "install",
        "--only-binary=:all:",
        "--platform", platform_tag,
        "--python-version", PYTHON_VERSION,
        "--implementation", "cp",
        "--abi", "cp313",
        "--extra-index-url", "https://pypi.flet.dev/",
        "--no-compile",
        "--target", str(dest),
        *PURE_AND_MOBILE_PACKAGES,
    ])
    # Clean unneeded bin/ and metadata clutter
    bin_dir = dest / "bin"
    if bin_dir.exists():
        shutil.rmtree(bin_dir)
    for pyc in dest.rglob("*.pyc"):
        pyc.unlink()
    marker.write_text(f"{platform_tag}\n", encoding="utf-8")
    return dest


def ensure_mobile_lexicon() -> Path | None:
    dest = VENDOR_DIR / "stardict.db"
    if dest.is_file() and dest.stat().st_size > 1_000_000:
        print(f"[ok] Compact mobile lexicon already present at {dest} ({dest.stat().st_size / 1048576:.1f} MB)")
        return dest

    gz_asset = ROOT / "android" / "app" / "src" / "main" / "assets" / "data" / "stardict.db.bin"
    if not gz_asset.is_file():
        builder = ROOT / "scripts" / "android" / "build_mobile_lexicon.py"
        if builder.is_file() and (ROOT / "data" / "stardict.db").is_file():
            run([sys.executable, str(builder)])
    if not gz_asset.is_file():
        print("[warn] Compact lexicon not available; skipping stardict.db staging")
        return None

    VENDOR_DIR.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".db.tmp")
    print(f"[extract] {gz_asset} -> {dest}")
    with gzip.open(gz_asset, "rb") as src_f, tmp.open("wb") as out_f:
        shutil.copyfileobj(src_f, out_f, length=1024 * 1024)
    tmp.replace(dest)
    print(f"[ok] Compact mobile lexicon ready ({dest.stat().st_size / 1048576:.1f} MB)")
    return dest


def generate_xcodeproj() -> Path:
    proj_dir = IOS_DIR / "EasySink.xcodeproj"
    proj_dir.mkdir(parents=True, exist_ok=True)
    pbx_path = proj_dir / "project.pbxproj"

    # Fixed 24-hex deterministic IDs for clean, minimal diffs.
    pbx = r"""// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 56;
	objects = {

/* Begin PBXBuildFile section */
		AA0000010000000000000001 /* AppDelegate.swift in Sources */ = {isa = PBXBuildFile; fileRef = BB0000010000000000000001 /* AppDelegate.swift */; };
		AA0000020000000000000001 /* EasySinkViewController.swift in Sources */ = {isa = PBXBuildFile; fileRef = BB0000020000000000000001 /* EasySinkViewController.swift */; };
		AA0000030000000000000001 /* PythonBridge.m in Sources */ = {isa = PBXBuildFile; fileRef = BB0000030000000000000001 /* PythonBridge.m */; };
		AA0000040000000000000001 /* Python.xcframework in Frameworks */ = {isa = PBXBuildFile; fileRef = BB0000060000000000000001 /* Python.xcframework */; };
		AA0000050000000000000001 /* Python.xcframework in Embed Frameworks */ = {isa = PBXBuildFile; fileRef = BB0000060000000000000001 /* Python.xcframework */; settings = {ATTRIBUTES = (CodeSignOnCopy, RemoveHeadersOnCopy, ); }; };
		AA0000060000000000000001 /* Assets.xcassets in Resources */ = {isa = PBXBuildFile; fileRef = BB0000090000000000000001 /* Assets.xcassets */; };
/* End PBXBuildFile section */

/* Begin PBXCopyFilesBuildPhase section */
		CC0000050000000000000001 /* Embed Frameworks */ = {
			isa = PBXCopyFilesBuildPhase;
			buildActionMask = 2147483647;
			dstPath = "";
			dstSubfolderSpec = 10;
			files = (
				AA0000050000000000000001 /* Python.xcframework in Embed Frameworks */,
			);
			name = "Embed Frameworks";
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXCopyFilesBuildPhase section */

/* Begin PBXFileReference section */
		BB0000010000000000000001 /* AppDelegate.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = AppDelegate.swift; sourceTree = "<group>"; };
		BB0000020000000000000001 /* EasySinkViewController.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = EasySinkViewController.swift; sourceTree = "<group>"; };
		BB0000030000000000000001 /* PythonBridge.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = PythonBridge.m; sourceTree = "<group>"; };
		BB0000040000000000000001 /* PythonBridge.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = PythonBridge.h; sourceTree = "<group>"; };
		BB0000050000000000000001 /* EasySink-Bridging-Header.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = "EasySink-Bridging-Header.h"; sourceTree = "<group>"; };
		BB0000060000000000000001 /* Python.xcframework */ = {isa = PBXFileReference; lastKnownFileType = wrapper.xcframework; name = Python.xcframework; path = Vendor/Python.xcframework; sourceTree = "<group>"; };
		BB0000070000000000000001 /* Info.plist */ = {isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; };
		BB0000080000000000000001 /* ios_backend.py */ = {isa = PBXFileReference; lastKnownFileType = text.script.python; path = Python/ios_backend.py; sourceTree = "<group>"; };
		BB0000090000000000000001 /* Assets.xcassets */ = {isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = Assets.xcassets; sourceTree = "<group>"; };
		BB0000990000000000000001 /* EasySink.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = EasySink.app; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
		CC0000020000000000000001 /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
				AA0000040000000000000001 /* Python.xcframework in Frameworks */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		DD0000010000000000000001 = {
			isa = PBXGroup;
			children = (
				DD0000020000000000000001 /* EasySink */,
				DD0000030000000000000001 /* Frameworks */,
				DD0000040000000000000001 /* Products */,
			);
			sourceTree = "<group>";
		};
		DD0000020000000000000001 /* EasySink */ = {
			isa = PBXGroup;
			children = (
				BB0000010000000000000001 /* AppDelegate.swift */,
				BB0000020000000000000001 /* EasySinkViewController.swift */,
				BB0000040000000000000001 /* PythonBridge.h */,
				BB0000030000000000000001 /* PythonBridge.m */,
				BB0000050000000000000001 /* EasySink-Bridging-Header.h */,
				BB0000070000000000000001 /* Info.plist */,
				BB0000090000000000000001 /* Assets.xcassets */,
				BB0000080000000000000001 /* ios_backend.py */,
			);
			path = EasySink;
			sourceTree = "<group>";
		};
		DD0000030000000000000001 /* Frameworks */ = {
			isa = PBXGroup;
			children = (
				BB0000060000000000000001 /* Python.xcframework */,
			);
			name = Frameworks;
			sourceTree = "<group>";
		};
		DD0000040000000000000001 /* Products */ = {
			isa = PBXGroup;
			children = (
				BB0000990000000000000001 /* EasySink.app */,
			);
			name = Products;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		EE0000010000000000000001 /* EasySink */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = FF0000020000000000000001 /* Build configuration list for PBXNativeTarget "EasySink" */;
			buildPhases = (
				CC0000010000000000000001 /* Sources */,
				CC0000020000000000000001 /* Frameworks */,
				CC0000030000000000000001 /* Resources */,
				CC0000040000000000000001 /* Bundle EasySink Python & Web */,
				CC0000050000000000000001 /* Embed Frameworks */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = EasySink;
			productName = EasySink;
			productReference = BB0000990000000000000001 /* EasySink.app */;
			productType = "com.apple.product-type.application";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		EE0000990000000000000001 /* Project object */ = {
			isa = PBXProject;
			attributes = {
				BuildIndependentTargetsInParallel = 1;
				LastSwiftUpdateCheck = 1600;
				LastUpgradeCheck = 1600;
				TargetAttributes = {
					EE0000010000000000000001 = {
						CreatedOnToolsVersion = 16.0;
					};
				};
			};
			buildConfigurationList = FF0000010000000000000001 /* Build configuration list for PBXProject "EasySink" */;
			compatibilityVersion = "Xcode 14.0";
			developmentRegion = zh_CN;
			hasScannedForEncodings = 0;
			knownRegions = (
				zh_CN,
				en,
				Base,
			);
			mainGroup = DD0000010000000000000001;
			productRefGroup = DD0000040000000000000001 /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				EE0000010000000000000001 /* EasySink */,
			);
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		CC0000030000000000000001 /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				AA0000060000000000000001 /* Assets.xcassets in Resources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXResourcesBuildPhase section */

/* Begin PBXShellScriptBuildPhase section */
		CC0000040000000000000001 /* Bundle EasySink Python & Web */ = {
			isa = PBXShellScriptBuildPhase;
			alwaysOutOfDate = 1;
			buildActionMask = 2147483647;
			files = (
			);
			inputPaths = (
			);
			name = "Bundle EasySink Python & Web";
			outputPaths = (
				"$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/app/.bundle-stamp",
			);
			runOnlyForDeploymentPostprocessing = 0;
			shellPath = /bin/sh;
			shellScript = "\"$PROJECT_DIR/../scripts/ios/bundle_resources.sh\"\n";
		};
/* End PBXShellScriptBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		CC0000010000000000000001 /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				AA0000010000000000000001 /* AppDelegate.swift in Sources */,
				AA0000020000000000000001 /* EasySinkViewController.swift in Sources */,
				AA0000030000000000000001 /* PythonBridge.m in Sources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		FF0000110000000000000001 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ALWAYS_SEARCH_USER_PATHS = NO;
				CLANG_ENABLE_MODULES = YES;
				CLANG_ENABLE_OBJC_ARC = YES;
				COPY_PHASE_STRIP = NO;
				DEBUG_INFORMATION_FORMAT = dwarf;
				ENABLE_STRICT_OBJC_MSGSEND = YES;
				IPHONEOS_DEPLOYMENT_TARGET = 15.0;
				MTL_ENABLE_DEBUG_INFO = INCLUDE_SOURCE;
				ONLY_ACTIVE_ARCH = YES;
				SDKROOT = iphoneos;
				SWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG;
				SWIFT_OPTIMIZATION_LEVEL = "-Onone";
				SWIFT_VERSION = 5.0;
			};
			name = Debug;
		};
		FF0000120000000000000001 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ALWAYS_SEARCH_USER_PATHS = NO;
				CLANG_ENABLE_MODULES = YES;
				CLANG_ENABLE_OBJC_ARC = YES;
				COPY_PHASE_STRIP = NO;
				DEBUG_INFORMATION_FORMAT = "dwarf-with-dsym";
				ENABLE_NS_ASSERTIONS = NO;
				ENABLE_STRICT_OBJC_MSGSEND = YES;
				IPHONEOS_DEPLOYMENT_TARGET = 15.0;
				SDKROOT = iphoneos;
				SWIFT_COMPILATION_MODE = wholemodule;
				SWIFT_OPTIMIZATION_LEVEL = "-O";
				SWIFT_VERSION = 5.0;
				VALIDATE_PRODUCT = YES;
			};
			name = Release;
		};
		FF0000210000000000000001 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1554;
				ENABLE_USER_SCRIPT_SANDBOXING = NO;
				FRAMEWORK_SEARCH_PATHS = (
					"$(inherited)",
					"$(PROJECT_DIR)/Vendor",
				);
				GENERATE_INFOPLIST_FILE = NO;
				INFOPLIST_FILE = EasySink/Info.plist;
				LD_RUNPATH_SEARCH_PATHS = (
					"$(inherited)",
					"@executable_path/Frameworks",
				);
				MARKETING_VERSION = 1.5.3;
				PRODUCT_BUNDLE_IDENTIFIER = com.coraia.easysink.ios;
				PRODUCT_NAME = "$(TARGET_NAME)";
				SWIFT_OBJC_BRIDGING_HEADER = "EasySink/EasySink-Bridging-Header.h";
				TARGETED_DEVICE_FAMILY = "1,2";
			};
			name = Debug;
		};
		FF0000220000000000000001 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1554;
				ENABLE_USER_SCRIPT_SANDBOXING = NO;
				FRAMEWORK_SEARCH_PATHS = (
					"$(inherited)",
					"$(PROJECT_DIR)/Vendor",
				);
				GENERATE_INFOPLIST_FILE = NO;
				INFOPLIST_FILE = EasySink/Info.plist;
				LD_RUNPATH_SEARCH_PATHS = (
					"$(inherited)",
					"@executable_path/Frameworks",
				);
				MARKETING_VERSION = 1.5.3;
				PRODUCT_BUNDLE_IDENTIFIER = com.coraia.easysink.ios;
				PRODUCT_NAME = "$(TARGET_NAME)";
				SWIFT_OBJC_BRIDGING_HEADER = "EasySink/EasySink-Bridging-Header.h";
				TARGETED_DEVICE_FAMILY = "1,2";
			};
			name = Release;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		FF0000010000000000000001 /* Build configuration list for PBXProject "EasySink" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				FF0000110000000000000001 /* Debug */,
				FF0000120000000000000001 /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
		FF0000020000000000000001 /* Build configuration list for PBXNativeTarget "EasySink" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				FF0000210000000000000001 /* Debug */,
				FF0000220000000000000001 /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
/* End XCConfigurationList section */
	};
	rootObject = EE0000990000000000000001 /* Project object */;
}
"""
    pbx_path.write_text(pbx, encoding="utf-8")
    scheme_dir = proj_dir / "xcshareddata" / "xcschemes"
    scheme_dir.mkdir(parents=True, exist_ok=True)
    scheme_path = scheme_dir / "EasySink.xcscheme"
    scheme_path.write_text(
        """<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1600"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "EE0000010000000000000001"
               BuildableName = "EasySink.app"
               BlueprintName = "EasySink"
               ReferencedContainer = "container:EasySink.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         <BuildableReference
            BuildableIdentifier = "primary"
            BlueprintIdentifier = "EE0000010000000000000001"
            BuildableName = "EasySink.app"
            BlueprintName = "EasySink"
            ReferencedContainer = "container:EasySink.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
</Scheme>
""",
        encoding="utf-8",
    )
    print(f"[ok] Generated {pbx_path} and {scheme_path}")
    return proj_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", action="store_true", help="Reinstall iOS site-packages wheels")
    parser.add_argument(
        "--slice",
        choices=("all", "iphonesimulator", "iphoneos"),
        default="all",
        help="Which iOS slice wheels to install",
    )
    args = parser.parse_args()

    ensure_python_xcframework()
    ensure_mobile_lexicon()
    slices = list(TARGETS.items()) if args.slice == "all" else [(args.slice, TARGETS[args.slice])]
    for name, tag in slices:
        install_site_packages(name, tag, force=args.force)

    bundle_script = ROOT / "scripts" / "ios" / "bundle_resources.sh"
    if bundle_script.is_file():
        os.chmod(bundle_script, 0o755)

    proj = generate_xcodeproj()
    print(f"\nREADY: open {proj} in Xcode and press Cmd+R!")


if __name__ == "__main__":
    main()
