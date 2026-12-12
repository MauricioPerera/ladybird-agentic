# Ladybird

[Ladybird](https://ladybird.org) is a truly independent web browser, using a novel engine based on web standards.

> [!IMPORTANT]
> Ladybird is in a pre-alpha state, and only suitable for use by developers
>

## Features

We aim to build a complete, usable browser for the modern web.

Ladybird uses a [multi-process architecture](Documentation/ProcessArchitecture.md) with a main UI process,
WebContent renderer processes, and helper processes for tasks such as networking, image decoding, compositing and media.

Documents from different sites run in separate renderer processes, each sandboxed from the rest of the system on supported platforms (Linux via seccomp/Landlock and macOS via Seatbelt; native Windows builds do not yet enable a renderer sandbox — see [ProcessArchitecture.md](Documentation/ProcessArchitecture.md#sandboxing), while WSL2 uses the Linux sandbox).
Image decoding and network connections are done out of process, separately for each site, to be more robust against
malicious content.

At the moment, many core library support components are inherited from SerenityOS:

- LibWeb: Web rendering engine
- LibJS: JavaScript engine
- LibWasm: WebAssembly implementation
- LibCrypto/LibTLS: Cryptography primitives and Transport Layer Security
- LibHTTP: HTTP/1.1 client
- LibGfx: 2D Graphics Library, Image Decoding and Rendering
- LibUnicode: Unicode and locale support
- LibMedia: Audio and video playback
- LibCore: Event loop, OS abstraction layer
- LibIPC: Inter-process communication

## How do I build and run this?

See [build instructions](Documentation/BuildInstructionsLadybird.md) for information on how to build Ladybird.

Ladybird runs on Linux, macOS, Windows (native builds without renderer sandbox yet, or WSL2), and many other \*Nixes.

### Ladybird Agentic for Ubuntu 24.04 x64

- [Download the AppImage for `cf475bc95834`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/linux-ubuntu-2404-v0.1.0-agentic.cf475bc95834-cf475bc9583437782208d5b212552203b21f0f14-appimage-and-deb/ladybird-0.1.0-agentic.cf475bc95834-Linux-x86_64.AppImage)

  SHA-256 `b6a0236c3d5bf7cb071901491a90becd56884829139c4cf549f1a6b229a515eb`
- [Download the DEB for `cf475bc95834`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/linux-ubuntu-2404-v0.1.0-agentic.cf475bc95834-cf475bc9583437782208d5b212552203b21f0f14-appimage-and-deb/ladybird_0.1.0-agentic.cf475bc95834-1.ubuntu24.04_amd64.deb)

  SHA-256 `adbd33aced5c6e89a45ad5e6fb26654b988836cecd6db44e50fd15c3db34df2f`

Both packages passed headless loopback tests with synthetic data on Ubuntu 24.04.5 LTS. The AppImage used extract-and-run mode, and the DEB was installed with `apt`.

- **Helpers.** Compositor, ImageDecoder, RequestServer, and WebContent started.
- **IPC.** MCP initialized, opened the loopback page, and returned a page snapshot confirming that the HTML rendered and the test PNG decoded.
- **Vault.** The Vault stayed locked without a passphrase. With the test passphrase, MCP returned only the synthetic credential metadata.

[Ubuntu release notes](https://github.com/MauricioPerera/ladybird-agentic/releases/tag/linux-ubuntu-2404-v0.1.0-agentic.cf475bc95834-cf475bc9583437782208d5b212552203b21f0f14-appimage-and-deb) · [SHA-256 manifest](https://github.com/MauricioPerera/ladybird-agentic/releases/download/linux-ubuntu-2404-v0.1.0-agentic.cf475bc95834-cf475bc9583437782208d5b212552203b21f0f14-appimage-and-deb/SHA256SUMS-linux-ubuntu-2404.txt)

### Ladybird Agentic for Windows x64

- [Download the Windows x64 portable ZIP for `a5ce1def6aa5`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-a5ce1de-Windows-x86_64-portable.zip) · [ZIP SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-a5ce1de-Windows-x86_64-portable.zip.sha256)

  SHA-256 `85750546269dc2947ba4da5947d5127e021d1202444b88667e3c5c59f87cd249`
- [Download the Windows x64 installer for `a5ce1def6aa5`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-a5ce1de-Windows-x86_64-setup.exe) · [Installer SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-a5ce1de-Windows-x86_64-setup.exe.sha256)

  SHA-256 `ff9b2044a9194fc944b0dbcdf4766389caa7b130012ce05e7cecb22b647c4209`

The in-place upgrade from `26fbc311310e` to `a5ce1def6aa5` on Windows 11 x64 preserved all 12 files in a synthetic profile, including its history, bookmark, settings, cookie, and `localStorage` value.
All 344 installed files matched the portable ZIP. The first run failed when closing the browser after a second launch. Two full reruns passed with the same packages.

Compositor, ImageDecoder, RequestServer, and WebContent started from the extracted ZIP. The IPC checks verified that Ladybird rendered a loopback test page and that a second launch with a long named profile reached the existing process. All four native helper environment tests passed.
The Vault opened with the synthetic passphrase and stayed locked when the browser started without it.

For the earlier `26fbc311310e` build, all 14 native App Mode tests passed, along with a loopback test from the extracted ZIP. At 128 MiB, `HEAD` returned `200` and a byte-range request returned `206`. For a file over the limit, `GET`, `HEAD`, and a byte-range request returned `413`.
Reopening the same App Mode profile offline preserved its run history and local file and key-value access. The test recorded zero new trigger runs and zero requests to the fixture service.

The earlier `e9c4204` portable build booted Unkernel in a Worker inside a visible Ladybird tab over loopback. All 4,096 pixels in the 64 × 64 framebuffer matched, and both the guest command and Ladybird exited with code `0`. Experimental JSPI is disabled by default.
[Release notes and verification](https://github.com/MauricioPerera/ladybird-agentic/releases/tag/windows-x86_64-latest) · [JSPI setup and test procedure](Documentation/ExperimentalWasmJspi.es.md)

### BareUI Native CPU Frontend

`LadybirdBareUI` is an optional, zero-Qt native desktop shell built with [BareUI](https://github.com/MauricioPerera/bareui) (`#![deny(unsafe_code)]` Rust UI + C ABI bridge to `Hub::ApplicationHost`) that presents `BGRA8888`/`BGRx8888` CPU backing stores directly with no GPU readback or Qt dependency. Enable `-DLADYBIRD_ENABLE_BAREUI=ON` to build `ladybird-bareui` alongside Ladybird's helper processes, and see [`UI/BareUI/README.md`](UI/BareUI/README.md) and the [BareUI Engineering Guide](Documentation/BareUI.md) for architecture, build, shortcut, MCP, and testing details.

## How do I read the documentation?

Code-related documentation can be found in the [documentation](Documentation/) folder. For this fork's MCP, security shield, container, and extension capabilities, see [FORK.md](FORK.md) and the [Fork Architecture Manual](Documentation/ForkArchitectureAndCapabilities.md).

For a Spanish overview of browser capabilities, platform support, and verification results, see [Capacidades de Ladybird Agentic (español)](Documentation/Capabilities.es.md).

## Get in touch and participate!

Join [our Discord server](https://discord.gg/nvfjVJ4Svh) to participate in issue and development discussions.

Please read [Getting involved with Ladybird](Documentation/GettingStartedContributing.md) if you're new to Ladybird and want to help.

Before opening an issue, please see the [issue policy](CONTRIBUTING.md#issue-policy) and the [detailed issue-reporting guidelines](ISSUES.md).

The project participation guidelines can be found in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

Ladybird is licensed under a 2-clause BSD license.
