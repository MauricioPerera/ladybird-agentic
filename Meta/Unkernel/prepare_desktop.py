#!/usr/bin/env python3
"""Configure a checkout of the pinned Unkernel desktop for local App Mode."""

import argparse
import shutil

from pathlib import Path


def replace_once(file, old, new):
    text = file.read_text(encoding="utf-8")
    if new in text:
        return
    if text.count(old) != 1:
        raise ValueError(f"Unexpected upstream source at {file}")
    file.write_text(text.replace(old, new, 1), encoding="utf-8")


def prepare(source):
    src = source / "web" / "src"
    config = src / "config.ts"
    settings = "\tfor (const k of SETTING_NAMES) if (url.has(k)) params.set(k, url.get(k)!);"
    replace_once(
        config,
        settings,
        settings
        + '\n\tfor (const [key, value] of Object.entries({ net: "0", data: "0", gl: "0", vk: "0", cpus: "1", mem: "256", worker: "1" }))'
        + "\n\t\tparams.set(key, value);",
    )
    replace_once(config, 'routes: url.get("routes") === "0" ? null : { ...DEFAULT_ROUTES },', "routes: null,")
    wallpaper = src / "desktop.ts"
    replace_once(
        wallpaper, 'wallpaper: { kind: "random" }, dim: DIM_DEFAULT', 'wallpaper: { kind: "default" }, dim: DIM_DEFAULT'
    )
    replace_once(
        wallpaper, 'let wallpaper: Wallpaper = { kind: "random" };', 'let wallpaper: Wallpaper = { kind: "default" };'
    )
    replace_once(
        src / "kw.ts",
        "\tconfig: Config;\n\tterm?: TermApi;",
        "\tconfig: Config;\n\tvm?: KernelHandle;\n\tterm?: TermApi;",
    )

    apps = src / "apps" / "system"
    system_apps = apps / "index.ts"
    terminal = 'import terminal from "./terminal.ts";'
    replace_once(system_apps, terminal, terminal + '\nimport files from "./files.ts";')
    replace_once(system_apps, "[terminal, browser, settings, system]", "[terminal, files, browser, settings, system]")
    desktop = Path(__file__).resolve().parent / "desktop"
    shutil.copyfile(desktop / "files.ts", apps / "files.ts")
    shutil.copyfile(desktop / "agent-tools.ts", src / "ladybird-agent-tools.ts")
    main = src / "main.tsx"
    store_import = 'import { KW } from "./kw.ts";'
    replace_once(main, store_import, store_import + '\nimport { registerGuestTools } from "./ladybird-agent-tools.ts";')
    replace_once(main, "\ninitDrop();", "\ninitDrop();\nregisterGuestTools();")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    prepare(args.source)
