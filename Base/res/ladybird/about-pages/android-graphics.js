/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";

export const MATRIX = "Landroid/graphics/Matrix;";

const scratch = new DataView(new ArrayBuffer(4));
export function fromFloat(bits) {
    scratch.setInt32(0, bits);
    return scratch.getFloat32(0);
}

export function toFloat(value) {
    scratch.setFloat32(0, value);
    return scratch.getInt32(0);
}

const doubleScratch = new DataView(new ArrayBuffer(8));

export function fromDouble(bits) {
    doubleScratch.setBigInt64(0, bits);
    return doubleScratch.getFloat64(0);
}

export function toDouble(value) {
    doubleScratch.setFloat64(0, value);
    return doubleScratch.getBigInt64(0);
}

const identity = [1, 0, 0, 0, 1, 0];

// Android stores the first two rows of a 3x3 affine transformation in this order.
function product([a, b, c, d, e, f], [g, h, i, j, k, l]) {
    return [a * g + b * j, a * h + b * k, a * i + b * l + c, d * g + e * j, d * h + e * k, d * i + e * l + f];
}

function inverse([a, b, c, d, e, f]) {
    const determinant = a * e - b * d;
    if (!determinant || !Number.isFinite(determinant)) return null;
    return [e, -b, b * f - e * c, -d, a, d * c - a * f].map(value => Math.fround(value / determinant));
}

function translate(x, y) {
    return [1, 0, x, 0, 1, y];
}

function scale(x, y, px = 0, py = 0) {
    return [x, 0, px - x * px, 0, y, py - y * py];
}

function rotate(angle, x = 0, y = 0) {
    const radians = angle * (Math.PI / 180);
    const sin = angle % 180 === 0 ? 0 : Math.sin(radians);
    const cos = Math.abs(angle % 180) === 90 ? 0 : Math.cos(radians);
    return [cos, -sin, x - cos * x + sin * y, sin, cos, y - sin * x - cos * y];
}

export function matrixCall(runtime, signature, args, unhandled) {
    const [receiver, first] = args;
    const set = entries => runtime.slots.set(receiver, entries.map(Math.fround));
    const fromMatrix = value => {
        const entries = runtime.slots.get(value);
        requireFormat(value === null || (value?.type === MATRIX && entries), "Invalid Android Matrix.");
        return entries ?? identity;
    };
    if (signature === "<init>()V" || signature === "reset()V") {
        set(identity);
        return undefined;
    }
    if (signature === "<init>(Landroid/graphics/Matrix;)V" || signature === "set(Landroid/graphics/Matrix;)V") {
        set(fromMatrix(first));
        return undefined;
    }

    const entries = fromMatrix(receiver);
    if (signature === "isIdentity()Z") return Number(entries.every((value, index) => value === identity[index]));
    if (signature === "getValues([F)V" || signature === "mapPoints([F)V" || signature === "mapVectors([F)V") {
        const values = runtime.machine.arraySlots.get(first);
        requireFormat(first?.type === "[F" && values, "Android Matrix requires a float array.");
        if (signature === "getValues([F)V") {
            requireFormat(values.length >= 9, "Android Matrix requires room for nine values.");
            [...entries, 0, 0, 1].forEach((value, index) => {
                values[index] = toFloat(value);
            });
        } else {
            requireFormat(values.length % 2 === 0, "Android Matrix requires pairs of coordinates.");
            const [a, b, c, d, e, f] = entries;
            const translate = signature === "mapPoints([F)V";
            for (let i = 0; i < values.length; i += 2) {
                const x = fromFloat(values[i]);
                const y = fromFloat(values[i + 1]);
                values[i] = toFloat(a * x + b * y + (translate ? c : 0));
                values[i + 1] = toFloat(d * x + e * y + (translate ? f : 0));
            }
        }
        return undefined;
    }
    if (signature === "invert(Landroid/graphics/Matrix;)Z") {
        const result = inverse(entries);
        if (result && first !== null) {
            fromMatrix(first);
            runtime.slots.set(first, result);
        }
        return Number(result !== null);
    }
    if (signature === "preConcat(Landroid/graphics/Matrix;)Z") {
        set(product(entries, fromMatrix(first)));
        return 1;
    }

    const numbers = () => args.slice(1).map(fromFloat);
    switch (signature) {
        case "setTranslate(FF)V":
            set(translate(...numbers()));
            return undefined;
        case "setScale(FFFF)V":
            set(scale(...numbers()));
            return undefined;
        case "preTranslate(FF)Z":
            set(product(entries, translate(...numbers())));
            return 1;
        case "postTranslate(FF)Z":
            set(product(translate(...numbers()), entries));
            return 1;
        case "postScale(FF)Z":
            set(product(scale(...numbers()), entries));
            return 1;
        case "preRotate(F)Z":
            set(product(entries, rotate(...numbers())));
            return 1;
        case "postRotate(FFF)Z":
            set(product(rotate(...numbers()), entries));
            return 1;
    }
    return unhandled;
}

export const RECT = "Landroid/graphics/Rect;";
export const RECT_F = "Landroid/graphics/RectF;";
const edges = ["left", "top", "right", "bottom"];

export function rectField(runtime, field, receiver, isRead, readValue) {
    if (receiver?.type !== field.owner || (field.owner !== RECT && field.owner !== RECT_F)) return null;
    const rect = runtime.slots.get(receiver);
    const index = edges.indexOf(field.name);
    const isFloat = field.owner === RECT_F;
    if (!rect || index < 0 || field.type !== (isFloat ? "F" : "I")) return null;
    if (isRead) return { value: isFloat ? toFloat(rect[index]) : rect[index] | 0 };
    const value = runtime.machine.valueForType(field.type, readValue());
    rect[index] = isFloat ? fromFloat(value) : value;
    return {};
}

export function rectCall(runtime, signature, args, unhandled) {
    const [receiver, first, second] = args;
    const rect = runtime.slots.get(receiver);
    const isFloat = receiver.type === RECT_F;
    const decode = isFloat ? fromFloat : value => value;
    const encode = isFloat ? toFloat : value => value | 0;
    const set = values => {
        if (rect) rect.splice(0, 4, ...values);
        else runtime.slots.set(receiver, [...values]);
    };
    const numbers = () => args.slice(1).map(decode);

    if (signature === "<init>()V" || signature === "setEmpty()V") {
        set([0, 0, 0, 0]);
        return undefined;
    }
    if (
        signature === "<init>(IIII)V" ||
        signature === "<init>(FFFF)V" ||
        signature === "set(IIII)V" ||
        signature === "set(FFFF)V"
    ) {
        set(numbers());
        return undefined;
    }
    if (
        signature === "<init>(Landroid/graphics/Rect;)V" ||
        signature === "<init>(Landroid/graphics/RectF;)V" ||
        signature === "set(Landroid/graphics/Rect;)V" ||
        signature === "set(Landroid/graphics/RectF;)V"
    ) {
        const source = runtime.slots.get(first);
        requireFormat((first?.type === RECT || first?.type === RECT_F) && source, "Invalid Android rectangle.");
        set(source);
        return undefined;
    }
    requireFormat(rect, "Uninitialized Android rectangle.");
    const [left, top, right, bottom] = rect;
    switch (signature) {
        case "isEmpty()Z":
            return Number(left >= right || top >= bottom);
        case "width()I":
        case "width()F":
            return encode(right - left);
        case "height()I":
        case "height()F":
            return encode(bottom - top);
        case "centerX()I":
            return (left + right) >> 1;
        case "centerY()I":
            return (top + bottom) >> 1;
        case "centerX()F":
        case "exactCenterX()F":
            return toFloat((left + right) / 2);
        case "centerY()F":
        case "exactCenterY()F":
            return toFloat((top + bottom) / 2);
        case "contains(II)Z":
        case "contains(FF)Z": {
            const x = decode(first);
            const y = decode(second);
            return Number(x >= left && x < right && y >= top && y < bottom);
        }
        case "offset(II)V":
        case "offset(FF)V": {
            const [x, y] = numbers();
            set([left + x, top + y, right + x, bottom + y]);
            return undefined;
        }
        case "offsetTo(II)V":
            set([first, second, first + right - left, second + bottom - top]);
            return undefined;
        case "inset(II)V":
        case "inset(FF)V": {
            const [x, y] = numbers();
            set([left + x, top + y, right - x, bottom - y]);
            return undefined;
        }
    }
    return unhandled;
}

export const PATH = "Landroid/graphics/Path;";
const pathCommands = new Map([
    ["moveTo(FF)V", "M"],
    ["rMoveTo(FF)V", "m"],
    ["lineTo(FF)V", "L"],
    ["rLineTo(FF)V", "l"],
    ["quadTo(FFFF)V", "Q"],
    ["rQuadTo(FFFF)V", "q"],
    ["cubicTo(FFFFFF)V", "C"],
    ["rCubicTo(FFFFFF)V", "c"],
    ["close()V", "Z"],
]);

export function pathCall(runtime, signature, args, unhandled) {
    const [receiver, first] = args;
    const current = runtime.slots.get(receiver);
    if (signature === "<init>()V" || signature === "<init>(Landroid/graphics/Path;)V") {
        const source = first == null ? null : runtime.slots.get(first);
        requireFormat(first == null || (first.type === PATH && source), "Invalid Android Path.");
        runtime.slots.set(receiver, {
            commands: source ? source.commands.slice() : [],
            fillType: source?.fillType ?? null,
        });
        return undefined;
    }
    requireFormat(current, "Uninitialized Android Path.");
    if (signature === "reset()V" || signature === "rewind()V") {
        current.commands.length = 0;
        return undefined;
    }
    if (signature === "isEmpty()Z") return Number(current.commands.length === 0);
    if (signature === "setFillType(Landroid/graphics/Path$FillType;)V") {
        requireFormat(first !== null, "Android Path requires a fill type.");
        current.fillType = first;
        return undefined;
    }
    const command = pathCommands.get(signature);
    if (command) {
        if (!current.commands.length && command === "Z") return undefined;
        requireFormat(current.commands.length < 4096, "The APK exceeded the Android path limit.");
        current.commands.push([command, ...args.slice(1).map(fromFloat)]);
        return undefined;
    }
    return unhandled;
}

export const TEXT_PAINT = "Landroid/text/TextPaint;";
export const PAINT = "Landroid/graphics/Paint;";

function textMetrics(runtime, properties, value) {
    const size = properties.textSize === undefined ? (properties.view?.textSize ?? 14) : fromFloat(properties.textSize);
    const font = runtime.slots.get(properties.typeface ?? properties.view?.typeface);
    const family = font?.family.startsWith("mono") ? "monospace" : font?.family === "serif" ? "serif" : "sans-serif";
    if (!runtime.measureContext) runtime.measureContext = globalThis.document?.createElement("canvas").getContext("2d");
    if (!runtime.measureContext)
        return {
            width: [...value].length * size * 0.55,
            actualBoundingBoxAscent: size * 0.8,
            actualBoundingBoxDescent: size * 0.2,
        };
    runtime.measureContext.font =
        (font?.style & 2 ? "italic " : "") + (font?.style & 1 ? "bold " : "") + size + "px " + family;
    return runtime.measureContext.measureText(value);
}

export function paintCall(runtime, signature, args, unhandled) {
    const [receiver, first] = args;
    const properties = runtime.slots.get(receiver);
    if (signature === "<init>()V" || signature === "<init>(I)V" || signature === "reset()V") {
        runtime.slots.set(receiver, {
            color: 0xff000000 | 0,
            flags: (first ?? 0) | 0x500,
            strokeWidth: 0,
            strokeMiter: toFloat(4),
            style: runtime.nativeEnums.get("Landroid/graphics/Paint$Style;").get("FILL"),
        });
        return undefined;
    }
    if (signature === "<init>(Landroid/graphics/Paint;)V" || signature === "set(Landroid/graphics/Paint;)V") {
        requireFormat(first?.type === PAINT && runtime.slots.get(first), "Invalid Android Paint.");
        runtime.slots.set(receiver, { ...runtime.slots.get(first) });
        return undefined;
    }
    requireFormat(properties, "Uninitialized Android Paint.");
    switch (signature) {
        case "getTextSize()F":
            return properties.textSize ?? toFloat(properties.view?.textSize ?? 14);
        case "setTextSize(F)V":
            if (fromFloat(first) >= 0) properties.textSize = first;
            return undefined;
        case "getTypeface()Landroid/graphics/Typeface;":
            return properties.typeface ?? properties.view?.typeface ?? null;
        case "setTypeface(Landroid/graphics/Typeface;)Landroid/graphics/Typeface;":
            properties.typeface = first;
            return first;
        case "measureText(Ljava/lang/String;)F":
            return toFloat(textMetrics(runtime, properties, runtime.textValue(first)).width);
        case "measureText(Ljava/lang/String;II)F":
        case "measureText(Ljava/lang/CharSequence;II)F": {
            const value = runtime.textValue(first);
            requireFormat(
                args[2] >= 0 && args[3] >= args[2] && args[3] <= value.length,
                "Invalid Android text measurement range."
            );
            return toFloat(textMetrics(runtime, properties, value.slice(args[2], args[3])).width);
        }
        case "getTextBounds(Ljava/lang/String;IILandroid/graphics/Rect;)V": {
            const value = runtime.textValue(first);
            const bounds = runtime.slots.get(args[4]);
            requireFormat(
                args[4]?.type === RECT && bounds && args[2] >= 0 && args[3] >= args[2] && args[3] <= value.length,
                "Invalid Android text bounds arguments."
            );
            const metrics = textMetrics(runtime, properties, value.slice(args[2], args[3]));
            bounds.splice(
                0,
                4,
                Math.floor(-metrics.actualBoundingBoxLeft || 0),
                Math.floor(-metrics.actualBoundingBoxAscent || 0),
                Math.ceil(metrics.actualBoundingBoxRight ?? metrics.width),
                Math.ceil(metrics.actualBoundingBoxDescent || 0)
            );
            return undefined;
        }
        case "setColor(I)V":
            properties.color = first;
            return undefined;
        case "getColor()I":
            return properties.color;
        case "setAlpha(I)V":
            properties.color = (properties.color & 0xffffff) | ((first & 255) << 24);
            return undefined;
        case "getAlpha()I":
            return properties.color >>> 24;
        case "getFlags()I":
            return properties.flags;
        case "setAntiAlias(Z)V":
            properties.flags = (properties.flags & ~1) | Number(!!first);
            return undefined;
        case "setFilterBitmap(Z)V":
            properties.flags = (properties.flags & ~2) | (first ? 2 : 0);
            return undefined;
        case "setStrokeWidth(F)V":
            if (fromFloat(first) >= 0) properties.strokeWidth = first;
            return undefined;
        case "getStrokeWidth()F":
            return properties.strokeWidth;
        case "setStrokeMiter(F)V":
            if (fromFloat(first) >= 0) properties.strokeMiter = first;
            return undefined;
        case "setStrokeCap(Landroid/graphics/Paint$Cap;)V":
            properties.strokeCap = first;
            return undefined;
        case "setStrokeJoin(Landroid/graphics/Paint$Join;)V":
            properties.strokeJoin = first;
            return undefined;
        case "setStyle(Landroid/graphics/Paint$Style;)V":
            properties.style = first;
            return undefined;
        case "getStyle()Landroid/graphics/Paint$Style;":
            return properties.style;
        case "setColorFilter(Landroid/graphics/ColorFilter;)Landroid/graphics/ColorFilter;":
            properties.colorFilter = first;
            return first;
        case "getColorFilter()Landroid/graphics/ColorFilter;":
            return properties.colorFilter ?? null;
        case "setShader(Landroid/graphics/Shader;)Landroid/graphics/Shader;":
            properties.shader = first;
            return first;
    }
    return unhandled;
}
