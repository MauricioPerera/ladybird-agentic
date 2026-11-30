/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { MAX_APK_SIZE, readApk } from "./android-apk.js";
import { AndroidActivity } from "./android-runtime.js";

const picker = document.getElementById("apk");
const status = document.getElementById("status");
const surface = document.getElementById("activity");
let selection = 0;

function showStatus(message, error = false) {
    status.textContent = message;
    status.toggleAttribute("data-error", error);
}

function clearActivity() {
    surface.hidden = true;
    surface.replaceChildren();
    surface.style.backgroundColor = "";
}

function syncChildren(element, expected) {
    if (element.children.length !== expected.length
        || expected.some((child, index) => element.children[index] !== child))
        element.replaceChildren(...expected);
}

function cssColor(color) {
    if (color === null)
        return "";
    const rgb = ((color << 8) | (color >>> 24)) >>> 0;
    return "#" + rgb.toString(16).padStart(8, "0");
}

function showActivity(runtime) {
    const elements = new WeakMap();
    const activeSelection = selection;
    let framePending = false;

    function update(view) {
        syncChildren(surface, [render(view)]);
        if (runtime.pendingFocus) {
            elements.get(runtime.pendingFocus)?.focus();
            runtime.pendingFocus = null;
        }
    }

    let timer;
    let timerAt = Infinity;
    function scheduleFrame() {
        if (framePending)
            return;
        const deadline = runtime.animationQueue.length || runtime.pendingInsets
            ? performance.now() : runtime.java.nextWorkerDeadline();
        if (!Number.isFinite(deadline))
            return;
        const delay = deadline - performance.now();
        if (delay > 0) {
            if (deadline >= timerAt)
                return;
            clearTimeout(timer);
            timerAt = deadline;
            timer = setTimeout(() => {
                timerAt = Infinity;
                if (activeSelection === selection && !surface.hidden)
                    scheduleFrame();
            }, delay);
            return;
        }
        clearTimeout(timer);
        timerAt = Infinity;
        framePending = true;
        requestAnimationFrame(() => {
            framePending = false;
            if (activeSelection !== selection || surface.hidden)
                return;
            try {
                update(runtime.animationFrame());
                scheduleFrame();
            } catch (error) {
                clearActivity();
                showStatus(error.message, true);
            }
        });
    }

    function render(view) {
        const tag = view.children ? "div" : view.edit ? "input" : (view.button || runtime.hasClick(view) ? "button" : "p");
        let element = elements.get(view);
        if (element?.localName !== tag) {
            element = document.createElement(tag);
            elements.set(view, element);
            element.addEventListener("contextmenu", event => {
                if (!view.longListener)
                    return;
                event.preventDefault();
                try {
                    update(runtime.click(view, true));
                    scheduleFrame();
                } catch (error) {
                    clearActivity();
                    showStatus(error.message, true);
                }
            });
            if (tag === "input") {
                element.type = "text";
                element.addEventListener("input", () => {
                    try {
                        update(runtime.editText(view, element.value, element.selectionStart, element.selectionEnd));
                        scheduleFrame();
                    } catch (error) {
                        clearActivity();
                        showStatus(error.message, true);
                    }
                });
                element.addEventListener("select", () => {
                    view.selectionStart = element.selectionStart;
                    view.selectionEnd = element.selectionEnd;
                });
                element.addEventListener("focus", () => { runtime.focusedView = view; });
                element.addEventListener("blur", () => {
                    if (runtime.focusedView === view)
                        runtime.focusedView = null;
                });
            }
            if (tag === "button") {
                element.type = "button";
                element.addEventListener("click", () => {
                    if (!runtime.hasClick(view))
                        return;
                    try {
                        update(runtime.click(view));
                        scheduleFrame();
                    } catch (error) {
                        clearActivity();
                        showStatus(error.message, true);
                    }
                });
            }
        }
        const [left, top, right, bottom] = view.padding;
        element.style.padding = view.padding.some(value => value !== 0)
            ? [top, right, bottom, left].map(value => Math.max(0, value) + "px").join(" ") : "";
        element.style.backgroundColor = cssColor(runtime.java.drawableColor(view.background));
        element.style.minWidth = view.minWidth ? "min(100%, " + Math.max(0, view.minWidth) + "px)" : "";
        element.style.minHeight = view.minHeight ? Math.max(0, view.minHeight) + "px" : "";
        element.style.fontSize = view.textSize === undefined ? "" : Math.min(view.textSize, 512) + "px";
        if (view.textColors)
            element.style.color = cssColor(runtime.java.colorStateDefault(view.textColors));
        element.style.display = view.visibility === 8 ? "none" : "";
        element.style.visibility = view.visibility === 4 ? "hidden" : "";
        element.style.overflow = view.scrollContainer ? "auto" : "";
        if (tag !== "button" && tag !== "input")
            view.focusable ? element.setAttribute("tabindex", "0") : element.removeAttribute("tabindex");
        if (view.accessibilityImportance === 4)
            element.setAttribute("aria-hidden", "true");
        else
            element.removeAttribute("aria-hidden");
        if (view.children) {
            element.className = view.vertical ? "android-layout vertical" : "android-layout";
            syncChildren(element, view.children.map(render));
        } else if (tag === "input") {
            if (element.value !== view.text) {
                element.value = view.text;
                const start = view.selectionStart ?? view.text.length;
                element.setSelectionRange(start, view.selectionEnd ?? start);
            }
            element.readOnly = view.keyListener === null;
            element.disabled = view.enabled === false;
            element.inputMode = view.showSoftInput === false ? "none" : "";
            element.style.caretColor = view.cursorVisible === false ? "transparent" : "";
        } else {
            const text = view.allCaps ? view.text.toLocaleUpperCase() : view.text;
            if (element.textContent !== text)
                element.textContent = text;
            if (tag === "button")
                element.disabled = !runtime.hasClick(view) || view.enabled === false;
        }
        view.laidOut = true;
        view.element = element;
        return element;
    }

    const content = runtime.start();
    surface.style.backgroundColor = cssColor(runtime.java.windowBackgroundColor(runtime.activity));
    surface.hidden = false;
    update(content);
    scheduleFrame();
}

picker.addEventListener("change", async () => {
    const file = picker.files[0];
    if (!file)
        return;
    picker.value = "";
    const currentSelection = ++selection;
    clearActivity();
    showStatus("Reading APK…");

    try {
        if (file.size > MAX_APK_SIZE)
            throw new Error("Choose an APK no larger than 32 MiB.");
        const apk = await readApk(await file.arrayBuffer());
        if (selection !== currentSelection)
            return;
        showActivity(new AndroidActivity(apk));
        showStatus(apk.packageName);
    } catch (error) {
        if (selection === currentSelection)
            showStatus(error.message, true);
    }
});
