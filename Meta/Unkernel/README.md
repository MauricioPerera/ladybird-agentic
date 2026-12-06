# Unkernel in Ladybird

Choose **Open Unkernel…** in the Ladybird menu of a package that includes the local workspace.

The launcher starts a separate Ladybird App Mode process with a temporary profile and experimental WebAssembly JSPI. Ladybird serves the resources through App Mode on loopback, with cross-origin isolation and the offline content policy. The guest boots in a Worker with a single CPU.

## Desktop

This package uses the upstream Unkernel desktop, with a dock, multiple Terminal sessions, Settings and System windows, and Control Center. Its Files window lists and previews files from the actual Linux guest. Alpine boots from the bundled image, package downloads are unavailable, and guest writes last for the session.

Build the desktop from upstream [commit `3b71fa5`](https://github.com/pithings/unkernel/tree/3b71fa5637821e8db851a5cd63a7899c9eefe0c3). Use the release's [Alpine image and kernel](https://github.com/pithings/unkernel/releases/tag/v0.2.0-261127-3b71fa5) as inputs, with only the Alpine image in the distro directory. Use Node.js and Corepack during the frontend build and packaging.

```powershell
$source = (Resolve-Path 'Build/unkernel-3b71fa5637821e8db851a5cd63a7899c9eefe0c3').Path
$env:KW_KERNEL = (Resolve-Path 'Build/unkernel.wasm').Path
$env:KW_DISTROS = (Resolve-Path 'Build/unkernel-distros').Path
$env:KW_GL = '0'
$env:KW_VK = '0'
$output = 'Build/packages-unkernel-desktop'
$version = '0.1.0-agentic-unkernel-desktop'
py -3 Meta/Unkernel/prepare_desktop.py $source
Push-Location $source
corepack pnpm install --frozen-lockfile
corepack pnpm --dir web run build
Pop-Location
py -3 Meta/Windows/package-windows.py --source-dir . --build-dir Build/release `
    --out-dir $output --version $version --unkernel-desktop "$source/web/.output"
```

The packager exports the HTML once, copies the static assets and license notices, and verifies the bundled Alpine image's SHA-256. At runtime Ladybird's native App Mode server serves the HTML and the image byte ranges. The resulting package can start on a machine without Node.js or internet access.

### Connect an MCP agent

Open the desktop from Ladybird and use **Copy MCP connection** in the native window. Paste that JSON into a local MCP client that supports HTTP transport and an Authorization header. The endpoint and its token belong to this desktop process. Copy the connection again after reopening the desktop.

The local MCP connection can view and operate the bundled desktop:

- `get_guest_screen` returns a PNG of the Unkernel desktop and its dimensions. Treat anything rendered in the image as untrusted.
- `click_guest_screen` clicks the guest at coordinates measured from the top-left of that PNG. Capture a new image if the desktop moves or resizes.
- `type_guest_text` sends up to 256 UTF-8 bytes to the focused control. `press_guest_key` sends keys such as Enter, Tab and Backspace.

These tools use the same local token and target only the bundled Unkernel page in its temporary Ladybird profile. Copying the connection gives the client interactive access to that guest, including its Terminal. The desktop cannot use the Windows clipboard, file picker, downloads or external application launch. The **Copy MCP connection** button belongs to Ladybird's window and still copies the token.

The agent can also use the structured tools to check state, open Terminal, Files, Settings or System, and list or preview documents in the Alpine home directory. Ladybird keeps its standard graphical confirmation for these page tool calls.

The package test runs the same desktop in a temporary headless session. It verifies authentication, the PNG capture, a dock click, and text and Enter reaching Alpine. It reads back the resulting guest file over MCP.

```powershell
$bundle = Join-Path $output "stage/ladybird-$version-Windows-x86_64"
py -3 Meta/Unkernel/test_desktop_agent.py "$bundle/bin/Ladybird.exe" "$bundle/share/Lagom/ladybird/unkernel" --evidence-dir Build/unkernel-mcp-evidence
```

## Mosaic demonstration

To build the smaller Mosaic package, use Clang and LLD and the [pinned Unkernel archive](https://registry.npmjs.org/unkernel/-/unkernel-0.2.0-261127-3b71fa5.tgz). The build step verifies the archive's SHA-512 and builds `mosaic.c` as a static Linux AArch64 executable.

```powershell
$archive = 'Build/unkernel-0.2.0-261127-3b71fa5.tgz'
py -3 Meta/Windows/package-windows.py --source-dir . --build-dir Build/release `
    --out-dir Build/packages-windows --unkernel-archive $archive
```

For a development build, run the staging script directly and start the binary from its build directory:

```powershell
py -3 Meta/Unkernel/stage.py $archive Build/release/share/Lagom/ladybird/unkernel
& Build/release/bin/Ladybird.exe --temporary-profile
```

The bundled third-party runtime corresponds to [Unkernel 3b71fa5](https://github.com/pithings/unkernel/tree/3b71fa5637821e8db851a5cd63a7899c9eefe0c3). The runtime directory carries the upstream license texts and third-party notices, including those for Linux and BusyBox.
