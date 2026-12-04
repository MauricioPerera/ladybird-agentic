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

- [Download the Windows x64 installer for `4d132d4`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-4d132d4-Windows-x86_64-setup.exe)
- [Download the installer SHA-256 checksum](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-4d132d4-Windows-x86_64-setup.exe.sha256)

An in-place upgrade from `c09463c` to `4d132d4` on Windows 11 x64 preserved all 12 files in a synthetic profile.
Ladybird started successfully and retained its history entry, bookmark, settings, cookie, and `localStorage` value.
See the [release notes](https://github.com/MauricioPerera/ladybird-agentic/releases/tag/windows-x86_64-latest) for the upgrade verification.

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
