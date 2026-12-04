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

### Ladybird Agentic for Windows x64

- [Download the Windows x64 portable ZIP for `e9c4204`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-e9c4204-Windows-x86_64-portable.zip) · [ZIP SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-e9c4204-Windows-x86_64-portable.zip.sha256)

  SHA-256 `4679d144f6d98dc13250bb41715f6c118769d4be24d884477eae3d5fb104572a`
- [Download the Windows x64 installer for `e9c4204`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-e9c4204-Windows-x86_64-setup.exe) · [Installer SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-e9c4204-Windows-x86_64-setup.exe.sha256)

  SHA-256 `060341126ecce54ec3b726d12fd343af5012e763cffeb926d437a3fbef90d5f5`

An in-place upgrade from `4d132d4` to `e9c4204` on Windows 11 x64 preserved all 12 files in a synthetic profile.
Ladybird started successfully and retained its history entry, bookmark, settings, cookie, and `localStorage` value.

The extracted portable build booted Unkernel in a Worker inside a visible Ladybird tab over loopback. All 4,096 pixels in the 64 × 64 framebuffer matched, and both the guest command and Ladybird exited with code `0`. Experimental JSPI is disabled by default.
[Release notes and verification](https://github.com/MauricioPerera/ladybird-agentic/releases/tag/windows-x86_64-latest) · [JSPI setup and test procedure](Documentation/ExperimentalWasmJspi.es.md)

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
