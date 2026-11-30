/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";

const MAX_SCALE = 2048;
const MAX_DIGITS = 4096;
const abs = value => value < 0n ? -value : value;

function decimal(unscaled, scale) {
    requireFormat(Number.isInteger(scale) && Math.abs(scale) <= MAX_SCALE && abs(unscaled).toString().length <= MAX_DIGITS,
        "Android decimal exceeds its supported precision.");
    return { unscaled, scale };
}

function power10(exponent) {
    requireFormat(Number.isInteger(exponent) && exponent >= 0 && exponent <= 2 * MAX_SCALE, "Invalid Android decimal scale.");
    return 10n ** BigInt(exponent);
}

export function parseDecimal(input) {
    if (typeof input !== "string" || input.length > MAX_DIGITS)
        return null;
    const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(input);
    if (!match)
        return null;
    const fraction = match[3] ?? match[4] ?? "";
    return decimal(BigInt(match[1] + (match[2] ?? "0") + fraction), fraction.length - Number(match[5] ?? 0));
}

export function doubleDecimal(bits) {
    const word = BigInt.asUintN(64, bits);
    const field = Number((word >> 52n) & 0x7ffn);
    if (field === 0x7ff)
        return null;
    let value = word & ((1n << 52n) - 1n);
    if (field)
        value |= 1n << 52n;
    if (!value)
        return decimal(0n, 0);
    let exponent = (field || 1) - 1023 - 52;
    while (exponent < 0 && (value & 1n) === 0n) {
        value >>= 1n;
        ++exponent;
    }
    if (bits < 0n)
        value = -value;
    return exponent >= 0 ? decimal(value << BigInt(exponent), 0)
        : decimal(value * 5n ** BigInt(-exponent), -exponent);
}

export function decimalText(value, plain = false) {
    const digits = abs(value.unscaled).toString();
    const sign = value.unscaled < 0n ? "-" : "";
    const adjusted = digits.length - value.scale - 1;
    if (!plain && (value.scale < 0 || adjusted < -6)) {
        const significand = digits.length === 1 ? digits : digits[0] + "." + digits.slice(1);
        return sign + significand + "E" + (adjusted >= 0 ? "+" : "") + adjusted;
    }
    if (value.scale <= 0)
        return sign + digits + (value.unscaled ? "0".repeat(-value.scale) : "");
    const padded = digits.padStart(value.scale + 1, "0");
    return sign + padded.slice(0, -value.scale) + "." + padded.slice(-value.scale);
}

function quotient(numerator, denominator, mode, fail) {
    if (!denominator)
        fail("Division by zero.");
    const result = numerator / denominator;
    const rest = abs(numerator % denominator);
    if (!rest || mode === "DOWN")
        return result;
    if (mode === "UNNECESSARY")
        fail("Rounding necessary.");
    const sign = (numerator < 0n) === (denominator < 0n) ? 1n : -1n;
    const midpoint = 2n * rest - abs(denominator);
    const roundTieUp = mode === "HALF_UP" || (mode === "HALF_EVEN" && (result & 1n) !== 0n);
    if (mode === "UP" || (mode === "CEILING" && sign > 0n) || (mode === "FLOOR" && sign < 0n))
        return result + sign;
    if (mode.startsWith("HALF_") && (midpoint > 0n || (midpoint === 0n && roundTieUp)))
        return result + sign;
    return result;
}

function align(left, right) {
    const scale = Math.max(left.scale, right.scale);
    return [left.unscaled * power10(scale - left.scale), right.unscaled * power10(scale - right.scale), scale];
}

function atScale(value, scale, mode, fail) {
    const difference = scale - value.scale;
    return decimal(difference >= 0 ? value.unscaled * power10(difference)
        : quotient(value.unscaled, power10(-difference), mode, fail), scale);
}

function round(value, precision, mode, fail) {
    const digits = abs(value.unscaled).toString().length;
    if (!precision || digits <= precision)
        return value;
    const scaled = atScale(value, value.scale + precision - digits, mode, fail);
    return abs(scaled.unscaled).toString().length > precision
        ? decimal(scaled.unscaled / 10n, scaled.scale - 1) : scaled;
}

export function decimalOperation(name, value, peer, options, fail) {
    if (name === "setScale")
        return atScale(value, options.scale, options.mode, fail);
    if (name === "negate" || name === "abs")
        return decimal(name === "negate" ? -value.unscaled : abs(value.unscaled), value.scale);
    if (name === "longValue" || name === "intValue") {
        const unscaled = atScale(value, 0, "DOWN", fail).unscaled;
        return name === "longValue" ? BigInt.asIntN(64, unscaled) : Number(BigInt.asIntN(32, unscaled));
    }
    if (name === "multiply")
        return decimal(value.unscaled * peer.unscaled, value.scale + peer.scale);
    if (name === "divide") {
        if (!peer.unscaled)
            fail("Division by zero.");
        if (options.scale !== undefined) {
            const exponent = options.scale + peer.scale - value.scale;
            const dividend = value.unscaled * power10(Math.max(0, exponent));
            const divisor = peer.unscaled * power10(Math.max(0, -exponent));
            return decimal(quotient(dividend, divisor, options.mode, fail), options.scale);
        }
        if (options.precision) {
            const numerator = abs(value.unscaled);
            const denominator = abs(peer.unscaled);
            const relativeDigits = numerator.toString().length - denominator.toString().length;
            let exponent = relativeDigits;
            if (relativeDigits >= 0 ? numerator < denominator * power10(relativeDigits)
                : numerator * power10(-relativeDigits) < denominator) {
                --exponent;
            }
            const scale = options.precision - 1 - exponent + value.scale - peer.scale;
            const result = decimalOperation(name, value, peer, { scale, mode: options.mode }, fail);
            return round(result, options.precision, options.mode, fail);
        }
        let numerator = value.unscaled;
        let denominator = peer.unscaled;
        if (denominator < 0n) {
            numerator = -numerator;
            denominator = -denominator;
        }
        let left = abs(numerator);
        let right = denominator;
        while (right)
            [left, right] = [right, left % right];
        numerator /= left;
        denominator /= left;
        let twos = 0;
        let fives = 0;
        while (denominator % 2n === 0n) {
            denominator /= 2n;
            ++twos;
        }
        while (denominator % 5n === 0n) {
            denominator /= 5n;
            ++fives;
        }
        if (denominator !== 1n)
            fail("Non-terminating decimal expansion.");
        const digits = Math.max(twos, fives);
        return decimal(numerator * 2n ** BigInt(digits - twos) * 5n ** BigInt(digits - fives), value.scale - peer.scale + digits);
    }

    const [left, right, scale] = align(value, peer);
    if (name === "compareTo")
        return Number(left > right) - Number(left < right);
    if (name === "add" || name === "subtract")
        return decimal(name === "add" ? left + right : left - right, scale);
    if (name === "remainder") {
        if (!right)
            fail("Division by zero.");
        return decimal(left % right, scale);
    }
    throw new Error("Unsupported Android decimal operation.");
}

export function roundDecimal(value, context, fail) {
    return round(value, context.precision, context.mode, fail);
}
