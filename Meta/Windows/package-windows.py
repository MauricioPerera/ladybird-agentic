"""Stage and package a standalone Windows x64 distribution of Ladybird Agentic."""

from __future__ import annotations

import argparse
import shlex
import shutil
import struct
import subprocess
import sys
import zipfile

from pathlib import Path

from PIL import Image

RUNTIME_EXES = [
    "Ladybird.exe",
    "AudioServer.exe",
    "Compositor.exe",
    "Hub.exe",
    "ImageDecoder.exe",
    "MediaServer.exe",
    "RequestServer.exe",
    "SystemProbe.exe",
    "VideoDecoderServer.exe",
    "WebContent.exe",
    "WebRTCClient.exe",
    "WebDriver.exe",
]

QT_PLUGIN_DIRS = [
    "generic",
    "imageformats",
    "networkinformation",
    "platforms",
    "position",
    "styles",
    "tls",
]

DEFAULT_EDITBIN = Path(
    r"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\editbin.exe"
)
DEFAULT_CRT_DIR = Path(
    r"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Redist\MSVC\14.44.35112\x64\Microsoft.VC143.CRT"
)


def read_pe_subsystem(exe_path: Path) -> int:
    """Read IMAGE_OPTIONAL_HEADER.Subsystem from a PE executable."""
    with exe_path.open("rb") as fh:
        fh.seek(0x3C)
        pe_offset = struct.unpack("<I", fh.read(4))[0]
        fh.seek(pe_offset + 24 + 68)
        return struct.unpack("<H", fh.read(2))[0]


def generate_ico(source_dir: Path, out_ico: Path) -> Path:
    """Create a multi-resolution Windows .ico file from repository artwork."""
    candidates = [
        source_dir / "UI" / "Icons" / "ladybird.png",
        source_dir / "UI" / "Icons" / "macos" / "app_icon.iconset" / "icon_256x256.png",
    ]
    src = next((p for p in candidates if p.is_file()), None)
    if src is None:
        raise FileNotFoundError(f"No icon PNG found in {[str(c) for c in candidates]}")

    out_ico.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(src) as img:
        rgba = img.convert("RGBA")
        rgba.save(
            out_ico,
            format="ICO",
            sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
        )
    return out_ico


def write_readme(readme_path: Path, version: str) -> None:
    """Write end-user Windows instructions for the standalone package."""
    content = f"""Ladybird Agentic {version} — Windows x64 Standalone Package
====================================================================

1. Quick Launch (GUI)
   Open `bin\\Ladybird.exe` by double-clicking it.
   No installer commands, environment variables, or external runtime scripts are required.

2. Windows SmartScreen Note (Unsigned Open-Source Build)
   Unless packaged with `--sign-cmd`, binaries are not Authenticode-signed.
   When downloading the `.zip` from a browser, unblock the archive before extracting:
     PowerShell: `Unblock-File .\\ladybird-{version}-Windows-x86_64-portable.zip`
     Or right-click the `.zip` -> Properties -> check "Unblock" -> Apply.
   If SmartScreen still prompts on first launch ("Windows protected your PC"),
   click "More info" -> "Run anyway" to proceed.

3. Optional Headless / MCP Server Mode (CLI)
   Example:
     bin\\Ladybird.exe --headless=manual --mcp=7331 --mcp-token "change-me" --mcp-redact-screenshot-media

   Security defaults:
     - eval_js and call_page_tool are disabled unless --mcp-allow-eval-js is passed.
     - Agents default to the isolated "agent" container with Egress Taint Guard enabled.
     - Inspect security state and audit history inside the browser at about:agent.

4. Licenses
   See LICENSE and LICENSES.txt in this directory.
"""
    readme_path.write_text(content, encoding="utf-8")


def sign_file(file_path: Path, sign_cmd_template: str) -> None:
    """Invoke a caller-supplied signing command template substituting {file}."""
    tokens = shlex.split(sign_cmd_template, posix=False)
    argv: list[str] = []
    replaced = False
    for token in tokens:
        stripped = token[1:-1] if len(token) >= 2 and token[0] == '"' and token[-1] == '"' else token
        if "{file}" in stripped:
            argv.append(stripped.replace("{file}", str(file_path)))
            replaced = True
        else:
            argv.append(stripped)
    if not replaced:
        argv.append(str(file_path))
    subprocess.run(argv, check=True)


def stage_package(
    build_dir: Path,
    source_dir: Path,
    out_dir: Path,
    version: str,
    editbin_path: Path,
    crt_dir: Path,
    sign_cmd: str | None = None,
    sign_dlls: bool = False,
    unkernel_archive: Path | None = None,
    unkernel_desktop: Path | None = None,
) -> tuple[Path, Path]:
    """Copy runtime binaries, DLLs, Qt plugins, CRT redistributables, and resources into staging."""
    bin_src = build_dir / "bin"
    share_src = build_dir / "share" / "Lagom"
    if not bin_src.is_dir():
        raise FileNotFoundError(f"Missing build bin directory: {bin_src}")
    if not share_src.is_dir():
        raise FileNotFoundError(f"Missing build share/Lagom directory: {share_src}")
    if not editbin_path.is_file():
        raise FileNotFoundError(f"Missing editbin.exe: {editbin_path}")
    if not crt_dir.is_dir():
        raise FileNotFoundError(f"Missing MSVC CRT directory: {crt_dir}")

    package_root_name = f"ladybird-{version}-Windows-x86_64"
    stage_dir = out_dir / "stage" / package_root_name
    if stage_dir.exists():
        shutil.rmtree(stage_dir)

    stage_bin = stage_dir / "bin"
    stage_share = stage_dir / "share" / "Lagom"
    stage_bin.mkdir(parents=True, exist_ok=True)
    stage_share.parent.mkdir(parents=True, exist_ok=True)

    icon_path = generate_ico(source_dir, out_dir / "ladybird.ico")

    # Copy strictly the 12 runtime executables (exclude Test* / CLI dev tools).
    for exe_name in RUNTIME_EXES:
        src_exe = bin_src / exe_name
        if not src_exe.is_file():
            raise FileNotFoundError(f"Missing required runtime executable: {src_exe}")
        shutil.copy2(src_exe, stage_bin / exe_name)

    # Copy runtime DLLs built/deployed in Build/release/bin.
    dlls = sorted(dll for dll in bin_src.glob("*.dll") if dll.name != "lagom-test.dll")
    if not dlls:
        raise RuntimeError(f"No DLLs found in {bin_src}")
    for dll in dlls:
        shutil.copy2(dll, stage_bin / dll.name)

    # Copy Qt plugin folders.
    for plugin_dir_name in QT_PLUGIN_DIRS:
        plugin_src = bin_src / plugin_dir_name
        if not plugin_src.is_dir():
            raise FileNotFoundError(f"Missing Qt plugin directory: {plugin_src}")
        shutil.copytree(plugin_src, stage_bin / plugin_dir_name)

    # Bundle app-local MSVC release CRT DLLs.
    crt_dlls = sorted(crt_dir.glob("*.dll"))
    if not crt_dlls:
        raise RuntimeError(f"No CRT DLLs found in {crt_dir}")
    for crt_dll in crt_dlls:
        shutil.copy2(crt_dll, stage_bin / crt_dll.name)

    # Copy runtime assets (share/Lagom).
    shutil.copytree(share_src, stage_share)
    if unkernel_desktop is not None:
        subprocess.run(
            [
                sys.executable,
                str(source_dir / "Meta" / "Unkernel" / "stage_desktop.py"),
                str(unkernel_desktop),
                str(stage_share / "ladybird" / "unkernel"),
            ],
            check=True,
        )
    elif unkernel_archive is not None:
        subprocess.run(
            [
                sys.executable,
                str(source_dir / "Meta" / "Unkernel" / "stage.py"),
                str(unkernel_archive),
                str(stage_share / "ladybird" / "unkernel"),
            ],
            check=True,
        )

    # Copy root license files, icon, and user README.
    for license_src, dest_name in [
        (source_dir / "LICENSE", "LICENSE"),
        (build_dir / "LICENSES.txt", "LICENSES.txt"),
    ]:
        if not license_src.is_file():
            raise FileNotFoundError(f"Missing license file: {license_src}")
        shutil.copy2(license_src, stage_dir / dest_name)

    shutil.copy2(icon_path, stage_dir / "ladybird.ico")
    write_readme(stage_dir / "README-Windows.txt", version)

    # WebDriver is also launched directly from a terminal and needs console I/O
    # and Ctrl+C. The browser and its other helpers should open without a console.
    for exe_name in RUNTIME_EXES:
        staged_exe = stage_bin / exe_name
        subsystem_name, expected_subsystem = ("CONSOLE", 3) if exe_name == "WebDriver.exe" else ("WINDOWS", 2)
        if read_pe_subsystem(staged_exe) != expected_subsystem:
            subprocess.run(
                [str(editbin_path), "/NOLOGO", f"/SUBSYSTEM:{subsystem_name}", str(staged_exe)],
                check=True,
            )
        actual_subsystem = read_pe_subsystem(staged_exe)
        if actual_subsystem != expected_subsystem:
            raise RuntimeError(
                f"Expected staged {exe_name} PE Subsystem={expected_subsystem} ({subsystem_name}), got {actual_subsystem}"
            )

    signed_count = 0
    if sign_cmd:
        for exe_name in RUNTIME_EXES:
            sign_file(stage_bin / exe_name, sign_cmd)
            signed_count += 1
        if sign_dlls:
            for dll_path in sorted(stage_bin.glob("*.dll")):
                sign_file(dll_path, sign_cmd)
                signed_count += 1

    print(f"STAGED_OK: exes={len(RUNTIME_EXES)} dlls={len(dlls)} crt_dlls={len(crt_dlls)} signed={signed_count}")
    return stage_dir, icon_path


def create_portable_zip(stage_dir: Path, out_dir: Path, version: str) -> Path:
    """Create and verify the portable zip archive with top-level package folder."""
    zip_path = out_dir / f"ladybird-{version}-Windows-x86_64-portable.zip"
    if zip_path.exists():
        zip_path.unlink()

    stage_parent = stage_dir.parent
    files = sorted(p for p in stage_dir.rglob("*") if p.is_file())
    with zipfile.ZipFile(
        zip_path,
        mode="w",
        compression=zipfile.ZIP_DEFLATED,
        compresslevel=6,
        allowZip64=True,
    ) as zf:
        for file_path in files:
            zf.write(file_path, arcname=file_path.relative_to(stage_parent).as_posix())

    with zipfile.ZipFile(zip_path, mode="r") as zf:
        bad_member = zf.testzip()
        if bad_member is not None:
            raise RuntimeError(f"Zip integrity verification failed on member: {bad_member}")

    size_bytes = zip_path.stat().st_size
    print(f"ZIP_OK: {zip_path} ({size_bytes} bytes, {len(files)} files)")
    return zip_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Package Ladybird Agentic for Windows x64")
    parser.add_argument("--build-dir", type=Path, default=Path(r"D:\ladybird\Build\release"))
    parser.add_argument("--source-dir", type=Path, default=Path(r"D:\ladybird"))
    parser.add_argument("--out-dir", type=Path, default=Path(r"D:\ladybird\Build\packages-windows"))
    parser.add_argument("--version", default="0.1.0-agentic")
    parser.add_argument("--editbin", type=Path, default=DEFAULT_EDITBIN)
    parser.add_argument("--crt-dir", type=Path, default=DEFAULT_CRT_DIR)
    parser.add_argument(
        "--sign-cmd",
        default=None,
        help='Optional Authenticode command template with {file}, e.g. signtool sign /fd SHA256 "{file}"',
    )
    parser.add_argument("--sign-dlls", action="store_true", help="Also sign staged DLLs when --sign-cmd is set")
    unkernel = parser.add_mutually_exclusive_group()
    unkernel.add_argument(
        "--unkernel-desktop", type=Path, help="Bundle the static desktop from the upstream web/.output directory"
    )
    unkernel.add_argument("--unkernel-archive", type=Path, help="Bundle the pinned Unkernel npm archive and Mosaic")
    parser.add_argument("--skip-installer", action="store_true", help="Reserved flag; portable zip is built")
    args = parser.parse_args()

    stage_dir, _ = stage_package(
        build_dir=args.build_dir,
        source_dir=args.source_dir,
        out_dir=args.out_dir,
        version=args.version,
        editbin_path=args.editbin,
        crt_dir=args.crt_dir,
        sign_cmd=args.sign_cmd,
        sign_dlls=args.sign_dlls,
        unkernel_archive=args.unkernel_archive,
        unkernel_desktop=args.unkernel_desktop,
    )
    create_portable_zip(stage_dir=stage_dir, out_dir=args.out_dir, version=args.version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
