#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

import argparse
import base64
import hashlib
import http.client
import json
import socket
import subprocess
import tempfile
import time

from pathlib import Path
from zipfile import ZipFile


def wait_for(condition, description):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(f"Timed out waiting for {description}")


def test_about_android(webdriver, apk, output, arithmetic=None, open_calc=None):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]

    def request(method, path, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            connection.request(
                method, path, json.dumps(body) if body is not None else None, {"Content-Type": "application/json"}
            )
            response = connection.getresponse()
            data = json.loads(response.read())
            if response.status != 200:
                raise RuntimeError(f"{method} {path} HTTP {response.status} {data}")
            return data["value"]
        finally:
            connection.close()

    with tempfile.TemporaryDirectory(prefix="ladybird-android-", dir=output, ignore_cleanup_errors=True) as temporary:
        temporary = Path(temporary)
        malformed = temporary / "invalid.apk"
        malformed.write_bytes(b"This is not an Android package.")
        multidex = temporary / "multidex.apk"
        with ZipFile(apk) as source, ZipFile(multidex, "w") as target:
            for name in ("AndroidManifest.xml", "classes.dex"):
                target.writestr(name, source.read(name))
            target.writestr("classes2.dex", source.read("classes.dex"))
        with (output / "webdriver.log").open("wb") as logs:
            process = subprocess.Popen(
                [
                    str(webdriver),
                    "--headless",
                    "--listen-address",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--profile-path",
                    str(temporary / "profile"),
                ],
                stdout=logs,
                stderr=subprocess.STDOUT,
            )
            session = None
            try:

                def running():
                    if process.poll() is not None:
                        raise RuntimeError("Ladybird WebDriver exited. See webdriver.log.")
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                            return True
                    except OSError:
                        return False

                wait_for(running, "WebDriver")
                session_id = request(
                    "POST",
                    "/session",
                    {
                        "capabilities": {"alwaysMatch": {"ladybird:headless": True}},
                    },
                )["sessionId"]
                session = "/session/" + session_id

                def command(method, path, body=None):
                    return request(method, session + path, body)

                def find(selector):
                    element = command("POST", "/element", {"using": "css selector", "value": selector})
                    return element["element-6066-11e4-a52e-4f735466cecf"]

                def evaluate(script):
                    return command("POST", "/execute/sync", {"script": script, "args": []})

                def attach(file):
                    command("POST", "/element/" + find("#apk") + "/value", {"text": str(file)})

                command("POST", "/url", {"url": "about:android"})
                assert command("GET", "/url") == "about:android"
                assert command("GET", "/title") == "Android Apps"
                for file, message in (
                    (malformed, "The selected file is missing an APK ZIP directory."),
                    (multidex, "APKs with multiple DEX files are unsupported."),
                ):
                    attach(file)
                    wait_for(
                        lambda: evaluate("return document.querySelector('#status').hasAttribute('data-error');"),
                        "the APK error",
                    )
                    actual = evaluate("return document.querySelector('#status').textContent;")
                    assert actual == message, actual
                    assert evaluate("return document.querySelector('#activity').hidden;")
                    print(message, flush=True)

                attach(apk)

                def visible_button():
                    state = evaluate("""return {
                        message: document.querySelector('#status').textContent,
                        error: document.querySelector('#status').hasAttribute('data-error'),
                        label: document.querySelector('#activity button')?.textContent,
                    };""")
                    if state["error"]:
                        raise RuntimeError(state["message"])
                    return state if state.get("label") else None

                state = wait_for(visible_button, "the APK activity")
                assert state["label"] == "Count taps", state
                assert state["message"] == "work.automators.apkcounter", state

                for label in ["1", "2"]:
                    command("POST", "/element/" + find("#activity button") + "/click", {})
                    state = wait_for(visible_button, "the updated Android button")
                    assert state["label"] == label, state
                screenshot = base64.b64decode(command("GET", "/screenshot"))
                assert screenshot.startswith(b"\x89PNG\r\n\x1a\n")
                (output / "about-android-counter.png").write_bytes(screenshot)
                print("about:android opened the Counter APK and processed two clicks", flush=True)

                if arithmetic is not None:
                    attach(arithmetic)

                    def layout_result(label):
                        state = evaluate("""return {
                            message: document.querySelector('#status').textContent,
                            error: document.querySelector('#status').hasAttribute('data-error'),
                            label: document.querySelector('#activity .android-layout > p')?.textContent,
                            vertical: getComputedStyle(document.querySelector('#activity .android-layout') ?? document.body)
                                .flexDirection === 'column',
                        };""")
                        if state["error"]:
                            raise RuntimeError(state["message"])
                        return state if state.get("label") == label else None

                    state = wait_for(lambda: layout_result("Ready"), "the arithmetic APK layout")
                    assert state["vertical"], state
                    button = find("#activity .android-layout > button")
                    for label in ("21", "42"):
                        command("POST", "/element/" + button + "/click", {})
                        wait_for(lambda label=label: layout_result(label), "calculated result " + label)
                        assert evaluate("return document.activeElement === document.querySelector('#activity button');")
                        assert find("#activity .android-layout > button") == button
                    screenshot = base64.b64decode(command("GET", "/screenshot"))
                    assert screenshot.startswith(b"\x89PNG\r\n\x1a\n")
                    (output / "about-android-arithmetic.png").write_bytes(screenshot)

                    for selector, message in (
                        ("button:nth-of-type(2)", "The APK exceeded the DEX instruction limit."),
                        ("button:nth-of-type(3)", "The APK exceeded the DEX call depth limit."),
                    ):
                        stress_button = find("#activity .android-layout > " + selector)
                        command("POST", "/element/" + stress_button + "/click", {})
                        wait_for(
                            lambda: evaluate("return document.querySelector('#status').hasAttribute('data-error');"),
                            message,
                        )
                        assert evaluate("return document.querySelector('#status').textContent;") == message
                        assert evaluate("return document.querySelector('#activity').hidden;")
                        attach(arithmetic)
                        wait_for(lambda: layout_result("Ready"), "the restarted arithmetic APK")
                    print(
                        "Arithmetic APK showed 21 and 42, retained focus, and recovered after both DEX limits",
                        flush=True,
                    )

                if open_calc is not None:
                    print("Opening the original OpenCalc 3.2.0 APK", flush=True)
                    attach(open_calc)

                    def calculator():
                        state = evaluate("""return {
                            message: document.querySelector('#status').textContent,
                            error: document.querySelector('#status').hasAttribute('data-error'),
                            keys: Array.from(document.querySelectorAll('#activity button'), button =>
                                ({label: button.textContent.trim(), enabled: !button.disabled && button.getClientRects().length > 0})),
                            display: document.querySelector('#activity input')?.value ?? null,
                        };""")
                        if state["error"]:
                            raise RuntimeError("OpenCalc 3.2.0 stopped: " + state["message"])
                        return state

                    def find_calc_key(label):
                        for index, key in enumerate(calculator()["keys"]):
                            if key["label"] == label and key["enabled"]:
                                return index
                        return None

                    for label, expected in (("6", "6"), ("\u00d7", "6\u00d7"), ("7", "6\u00d77"), ("=", "42")):
                        index = wait_for(
                            lambda label=label: (index + 1) if (index := find_calc_key(label)) is not None else None,
                            "enabled OpenCalc key " + label,
                        )
                        keys = command("POST", "/elements", {"using": "css selector", "value": "#activity button"})
                        button = keys[index - 1]["element-6066-11e4-a52e-4f735466cecf"]
                        command("POST", "/element/" + button + "/click", {})
                        wait_for(
                            lambda expected=expected: calculator()["display"] == expected,
                            "OpenCalc display " + expected,
                        )
                        print("OpenCalc key " + label + " produced " + expected, flush=True)
                    evaluate("document.querySelector('#activity input').scrollIntoView({block: 'center'});")
                    screenshot = base64.b64decode(command("GET", "/screenshot"))
                    (output / "about-android-opencalc.png").write_bytes(screenshot)
                    print("OpenCalc 3.2.0 showed 42", flush=True)
            finally:
                try:
                    if session is not None:
                        request("DELETE", session)
                finally:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--webdriver", type=lambda item: Path(item).resolve(), required=True)
    parser.add_argument("--apk", type=lambda item: Path(item).resolve(), required=True)
    parser.add_argument("--output", type=lambda item: Path(item).resolve(), required=True)
    parser.add_argument("--arithmetic", type=lambda item: Path(item).resolve())
    parser.add_argument("--open-calc", type=lambda item: Path(item).resolve())
    args = parser.parse_args()
    if args.open_calc is not None:
        with args.open_calc.open("rb") as apk:
            expected = "2642613868a8a80f0ce963a4863bc153e7281b97b3bbdf36ca92a99dded7134a"
            hasher = hashlib.sha256()
            for chunk in iter(lambda: apk.read(1024 * 1024), b""):
                hasher.update(chunk)
            if hasher.hexdigest() != expected:
                parser.error("--open-calc requires the original F-Droid OpenCalc 3.2.0 APK")
    args.output.mkdir(parents=True, exist_ok=True)
    test_about_android(args.webdriver, args.apk, args.output, args.arithmetic, args.open_calc)


if __name__ == "__main__":
    main()
