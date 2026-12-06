// SPDX-License-Identifier: BSD-2-Clause
// Installed as web/src/apps/system/files.ts in the pinned Unkernel desktop.
import { KW } from "../../kw.ts";
import type { KernelHandle } from "../../sdk.ts";
import { wm } from "../../wm.ts";
import type { PageApp } from "../types.ts";

const windowId = "app-local-files";
const icon = { svg: '<path d="M3 7h7l2 2h9v10H3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>' };
const meta = { id: "local-files", title: "Files", glyph: icon };
const listEntries = `[ -d "$1/." ] && [ -r "$1/." ] || exit 1
for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    if [ -d "$entry" ]; then
        printf 'd%s\\0' "$entry"
    elif [ -f "$entry" ]; then
        printf 'f%s\\0' "$entry"
    fi
done`;

export async function guestDirectory(vm: KernelHandle, path: string, signal?: AbortSignal) {
	const result = await vm.exec("/bin/sh", ["-c", listEntries, "files", path === "/" ? "" : path], { cwd: "/", maxBuffer: 65536, signal });
	if (result.exitCode !== 0)
		throw new Error("The guest could not read the directory");
	return result.stdout.split("\0").filter(Boolean).sort().map(entry => {
		const path = entry.slice(1);
		return { path, name: path.slice(path.lastIndexOf("/") + 1), directory: entry[0] === "d" };
	});
}

export async function guestPreview(vm: KernelHandle, path: string, limit: number, signal?: AbortSignal) {
	const result = await vm.exec("/bin/sh", ["-c", '[ -f "$1" ] && exec /bin/busybox head -c "$2" "$1"', "files", path, String(limit + 1)], { cwd: "/", maxBuffer: limit + 4096, encoding: "buffer", signal });
	if (result.exitCode !== 0)
		throw new Error("The guest could not read the file");
	const bytes = result.stdout;
	return {
		binary: bytes.includes(0),
		text: new TextDecoder().decode(bytes.subarray(0, limit)),
		truncated: bytes.byteLength > limit,
	};
}

function button(label: string, click: () => void) {
	const element = document.createElement("button");
	element.type = "button";
	element.textContent = label;
	element.className = "btn";
	element.addEventListener("click", click);
	return element;
}

function openFiles() {
	const vm = KW.vm;
	if (!vm)
		return;
	if (wm.get(windowId)) {
		wm.focus(windowId);
		return;
	}

	const panel = document.createElement("section");
	panel.className = "h-full min-h-0 flex flex-col gap-3 p-4";
	const toolbar = document.createElement("nav");
	toolbar.className = "flex items-center gap-2";
	toolbar.setAttribute("aria-label", "File navigation");
	const address = document.createElement("output");
	const list = document.createElement("div");
	list.className = "grid content-start gap-1 flex-1 min-h-0 overflow-auto";
	list.setAttribute("aria-label", "Guest files");
	const preview = document.createElement("pre");
	preview.className = "max-h-1/2 overflow-auto whitespace-pre-wrap rounded border border-line p-2";
	preview.hidden = true;
	const status = document.createElement("output");
	status.setAttribute("role", "status");
	let home = "/";
	let directory = "/";
	let selection = 0;

	async function showFile(path: string) {
		const request = ++selection;
		status.textContent = "Reading " + path;
		try {
			const result = await guestPreview(vm!, path, 8192);
			if (request !== selection)
				return;
			preview.hidden = false;
			preview.textContent = result.binary ? "Binary file" : result.text;
			status.textContent = result.truncated ? path + " · first 8 KiB" : path;
		} catch (error) {
			if (request === selection)
				status.textContent = String(error);
		}
	}

	async function showDirectory(path: string) {
		const request = ++selection;
		directory = path;
		address.textContent = path;
		up.disabled = path === "/";
		preview.hidden = true;
		list.replaceChildren();
		status.textContent = "Reading directory…";
		try {
			const entries = await guestDirectory(vm!, path);
			if (request !== selection)
				return;
			for (const { path: child, name, directory: isDirectory } of entries) {
				const item = button(name + (isDirectory ? "/" : ""), () => {
					if (isDirectory)
						void showDirectory(child);
					else
						void showFile(child);
				});
				item.classList.add("justify-start");
				list.append(item);
			}
			status.textContent = entries.length ? "" : "Empty directory";
		} catch (error) {
			if (request === selection)
				status.textContent = String(error);
		}
	}

	const up = button("Up", () => { void showDirectory(directory.slice(0, directory.lastIndexOf("/")) || "/"); });
	toolbar.append(button("Home", () => { void showDirectory(home); }), up, address);
	panel.append(toolbar, list, preview, status);
	wm.open({ id: windowId, meta, dockId: windowId, w: 560, h: 480, minW: 320, minH: 260, content: panel });
	status.textContent = "Opening the guest filesystem…";
	void vm.exec("/bin/sh", ["-c", "printf '%s' \"$HOME\""], { cwd: "/", maxBuffer: 4096 }).then(result => {
		const guestHome = result.stdout.trim();
		if (guestHome.startsWith("/"))
			home = guestHome;
		if (!selection)
			return showDirectory(home);
	}, () => {
		if (!selection)
			return showDirectory("/");
	});
}

export default {
	kind: "page",
	...meta,
	icon,
	colors: ["#147d75", "#173c45"],
	win: windowId,
	desc: "Browse directories and preview files in the Linux guest",
	open: openFiles,
	unavailable: () => KW.vm ? null : "Linux is still starting",
} satisfies PageApp;
