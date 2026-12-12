const openButton = document.querySelector("#open");
const status = document.querySelector("#status");
const display = document.querySelector("canvas");
const context = display.getContext("2d");
const commands = new Set(["ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight", "Space", "KeyR", "Escape"]);

async function openMosaic() {
    openButton.disabled = true;
    status.textContent = "Starting Linux…";
    let kernel;
    let onKey;
    let animation;
    let displayed = false;
    try {
        if (
            !crossOriginIsolated ||
            typeof WebAssembly.Suspending !== "function" ||
            typeof WebAssembly.promising !== "function"
        )
            throw new Error("This window requires isolated WebAssembly JSPI");

        const { createKernel, domCodeToLinux, MemoryFs } = await import("./runtime/web.mjs");
        const app = await fetch("./mosaic");
        if (!app.ok) throw new Error("The bundled Mosaic program could not be loaded");
        const files = new MemoryFs();
        files.writeFile("/mosaic", new Uint8Array(await app.arrayBuffer()));

        kernel = await createKernel({
            cpus: 1,
            worker: true,
            memoryMiB: 256,
            display: { width: display.width, height: display.height },
            mounts: { "/mnt/launcher": { fs: files, readOnly: true } },
        });
        onKey = event => {
            if (!commands.has(event.code) || !kernel.evdev.keyboardOpen) return;
            event.preventDefault();
            const key = domCodeToLinux(event.code);
            kernel.evdev.key(key, true);
            kernel.evdev.key(key, false);
        };
        const program = kernel.exec(
            "/bin/sh",
            ["-c", "cp /mnt/launcher/mosaic /tmp/mosaic && chmod 700 /tmp/mosaic && exec /tmp/mosaic"],
            { cwd: "/" }
        );
        const image = context.createImageData(display.width, display.height);
        function render() {
            const frame = kernel.frame(image.data);
            if (frame) {
                context.putImageData(image, 0, 0);
                if (!displayed) {
                    displayed = true;
                    status.textContent = "Mosaic is running in Linux";
                    display.addEventListener("keydown", onKey);
                    display.focus();
                }
            }
            animation = requestAnimationFrame(render);
        }
        render();
        const result = await program;
        if (result.exitCode !== 0) throw new Error(`Mosaic exited with status ${result.exitCode ?? result.signal}`);
        status.textContent = "Mosaic closed";
    } catch (error) {
        status.textContent = error.message;
    } finally {
        cancelAnimationFrame(animation);
        context.clearRect(0, 0, display.width, display.height);
        if (onKey) display.removeEventListener("keydown", onKey);
        try {
            await kernel?.stop({ code: 0, reason: "Workspace closed" });
        } finally {
            openButton.disabled = false;
        }
    }
}

openButton.addEventListener("click", openMosaic);
