// SPDX-License-Identifier: BSD-2-Clause
// Installed as web/src/ladybird-agent-tools.ts in the pinned desktop.
import files, { guestDirectory, guestPreview } from "./apps/system/files.ts";
import settings from "./apps/system/settings.ts";
import system from "./apps/system/system.ts";
import terminal from "./apps/system/terminal.ts";
import type { PageApp } from "./apps/types.ts";
import { KW } from "./kw.ts";
import type { KernelHandle } from "./sdk.ts";
import { wm } from "./wm.ts";

const apps = { terminal, files, settings, system };
const names = Object.keys(apps) as (keyof typeof apps)[];
const home = "/home/user";
const controlCharacters = /[\x00-\x1f\x7f]/;
const empty = { type: "object", properties: {}, additionalProperties: false };
const pathSchema = { type: "string", description: "Exact path relative to the Linux home directory.", maxLength: 240 };

function failure(code: string, error: string, retryable = false) {
	return { code, error, retryable };
}

async function resolveHomePath(vm: KernelHandle, path: unknown, signal?: AbortSignal) {
	if (typeof path !== "string" || path.length > 240 || controlCharacters.test(path)
		|| path.startsWith("/") || path.split("/").includes(".."))
		return null;
	const result = await vm.exec("/bin/busybox", ["realpath", home + "/" + path], { cwd: "/", maxBuffer: 4096, signal });
	const resolved = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
	return result.exitCode === 0 && (resolved === home || resolved.startsWith(home + "/")) ? resolved : null;
}

type Tool = {
	name: string;
	description: string;
	inputSchema: object;
	annotations?: { readOnlyHint?: true; untrustedContentHint?: true };
	execute(input: Record<string, unknown>, client?: { signal?: AbortSignal }): unknown;
};
type ModelContext = { registerTool(tool: Tool, options: { signal: AbortSignal }): void };

const tools: Tool[] = [
	{
		name: "get_guest_desktop",
		description: "Show the Linux guest's status and open windows. Use it to see what is running and which desktop apps can be opened.",
		inputSchema: empty,
		annotations: { readOnlyHint: true },
		execute: () => ({
			running: Boolean(KW.vm),
			distribution: KW.config?.guest ?? "alpine",
			apps: names,
			openWindows: wm.list().flatMap(window => {
				const app = names.find(name => apps[name].id === window.appId);
				return app ? [{ app, visible: wm.isVisible(window.id) }] : [];
			}).slice(0, 8),
		}),
	},
	{
		name: "open_guest_app",
		description: "Open an available Unkernel app when the user needs its window in the guest desktop.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["app"],
			properties: { app: { type: "string", enum: names, description: "App shown in the desktop launcher." } },
		},
		async execute({ app }) {
			if (typeof app !== "string" || !names.includes(app as typeof names[number]))
				return failure("UNKNOWN_APP", "Choose Terminal, Files, Settings or System.");
			const selected: PageApp = apps[app as keyof typeof apps];
			if ((app === "terminal" || app === "files") && !KW.vm)
				return failure("GUEST_NOT_READY", "Wait for Linux to finish starting.", true);
			const unavailable = selected.unavailable?.();
			if (unavailable)
				return failure("APP_UNAVAILABLE", unavailable);
			try {
				await selected.open();
				return { app, opened: true };
			} catch {
				return failure("OPEN_FAILED", "The app could not be opened.");
			}
		},
	},
	{
		name: "list_guest_directory",
		description: "List files and folders in the Linux user's home. Use it to locate a file or continue browsing a directory.",
		inputSchema: {
			type: "object", additionalProperties: false,
			properties: {
				directory: pathSchema,
				offset: { type: "integer", minimum: 0, description: "Next offset returned by a previous page." },
			},
		},
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		async execute({ directory = "", offset = 0 }, { signal } = {}) {
			if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
				return failure("INVALID_OFFSET", "Use zero or the next offset returned by this tool.");
			const vm = KW.vm;
			if (!vm)
				return failure("GUEST_NOT_READY", "Wait for Linux to finish starting.", true);
			try {
				const path = await resolveHomePath(vm, directory, signal);
				if (!path)
					return failure("INVALID_GUEST_PATH", "Use an existing directory relative to the Linux home.");
				const entries = (await guestDirectory(vm, path, signal)).filter(entry => !controlCharacters.test(entry.name));
				const page: { name: string; directory: boolean }[] = [];
				for (const entry of entries.slice(offset, offset + 8)) {
					const item = { name: entry.name, directory: entry.directory };
					if (JSON.stringify([...page, item]).length > 1180)
						break;
					page.push(item);
				}
				const next = offset + page.length;
				return { entries: page, total: entries.length, nextOffset: next < entries.length ? next : null };
			} catch {
				return failure("READ_FAILED", "The guest could not list this directory.");
			}
		},
	},
	{
		name: "read_guest_text",
		description: "Read a small text preview from the Linux user's home. Use it after locating a file in the guest.",
		inputSchema: { type: "object", additionalProperties: false, required: ["file"], properties: { file: pathSchema } },
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		async execute({ file }, { signal } = {}) {
			const vm = KW.vm;
			if (!vm)
				return failure("GUEST_NOT_READY", "Wait for Linux to finish starting.", true);
			try {
				const path = await resolveHomePath(vm, file, signal);
				if (!path)
					return failure("INVALID_GUEST_PATH", "Use an existing file relative to the Linux home.");
				const preview = await guestPreview(vm, path, 560, signal);
				if (preview.binary)
					return failure("BINARY_FILE", "This file is not text.");
				return {
					text: preview.text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " "),
					truncated: preview.truncated,
				};
			} catch {
				return failure("READ_FAILED", "The guest could not read this file.");
			}
		},
	},
];

export function registerGuestTools() {
	const lifetime = new AbortController();
	const register = () => {
		const context = (document as Document & { modelContext?: ModelContext }).modelContext
			?? (navigator as Navigator & { modelContext?: ModelContext }).modelContext;
		if (!context?.registerTool || lifetime.signal.aborted)
			return;
		window.removeEventListener("ladybird:webmcp-ready", register);
		for (const tool of tools)
			context.registerTool(tool, { signal: lifetime.signal });
	};
	window.addEventListener("ladybird:webmcp-ready", register);
	window.addEventListener("pagehide", () => {
		window.removeEventListener("ladybird:webmcp-ready", register);
		lifetime.abort();
	}, { once: true });
	register();
}
