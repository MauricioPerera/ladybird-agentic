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

- [Download the Windows x64 portable ZIP for `26fbc311310e`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-26fbc31-Windows-x86_64-portable.zip) · [ZIP SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-26fbc31-Windows-x86_64-portable.zip.sha256)

  SHA-256 `5f41c603c5c1922848b2fc5f76a4e165faca00d5327501854eea3da43725087e`
- [Download the Windows x64 installer for `26fbc311310e`](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-26fbc31-Windows-x86_64-setup.exe) · [Installer SHA-256](https://github.com/MauricioPerera/ladybird-agentic/releases/download/windows-x86_64-latest/ladybird-0.1.0-agentic-26fbc31-Windows-x86_64-setup.exe.sha256)

  SHA-256 `16cc2a2af32e1708189783e0b56687318162879d1162749bcd57cf15749dd5f2`

The in-place upgrade from `087078f` to `26fbc311310e` on Windows 11 x64 preserved all 12 files in a synthetic profile, including its history, bookmark, settings, cookie, and `localStorage` value.
All 344 installed files matched the portable ZIP. The first run failed when closing the browser after a second launch. Two full reruns passed with the same packages.

All 14 native App Mode tests passed, along with a loopback test from the extracted ZIP. At 128 MiB, `HEAD` returned `200` and a byte-range request returned `206`. For a file over the limit, `GET`, `HEAD`, and a byte-range request returned `413`.
Reopening the same App Mode profile offline preserved its run history and local file and key-value access. The test recorded zero new trigger runs and zero requests to the fixture service.

The earlier `e9c4204` portable build booted Unkernel in a Worker inside a visible Ladybird tab over loopback. All 4,096 pixels in the 64 × 64 framebuffer matched, and both the guest command and Ladybird exited with code `0`. Experimental JSPI is disabled by default.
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
