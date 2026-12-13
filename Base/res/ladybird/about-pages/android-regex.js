/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";

const digit = character => character >= "0" && character <= "9";
const whitespace = character => " \t\n\v\f\r".includes(character);
const word = character => digit(character) || /^[A-Za-z_]$/.test(character);
const escapes = new Map([
    ["d", digit],
    ["s", whitespace],
    ["w", word],
]);
const control = new Map([
    ["t", "\t"],
    ["n", "\n"],
    ["r", "\r"],
    ["f", "\f"],
    ["a", "\x07"],
    ["e", "\x1b"],
]);

// Compile a subset of Java patterns to a finite graph. Paths are visited in
// pattern order, with no backreferences or capture-dependent transitions.
export function compilePattern(source) {
    requireFormat(
        typeof source === "string" && source.length <= 512,
        "Android regular expression exceeds its size limit."
    );
    const graph = [{ kind: "accept" }];
    let offset = 0;
    const emit = state => graph.push(state) - 1;
    const literal = character => ({ literal: character, test: value => value === character });

    function escape() {
        const character = source[offset++];
        requireFormat(character !== undefined, "Incomplete Android regular expression escape.");
        const category = escapes.get(character.toLowerCase());
        if (category) return { test: character === character.toLowerCase() ? category : value => !category(value) };
        if (control.has(character)) return literal(control.get(character));
        if (character === "x" || character === "u") {
            const count = character === "x" ? 2 : 4;
            const digits = source.slice(offset, offset + count);
            requireFormat(
                digits.length === count && /^[\da-f]+$/i.test(digits),
                "Invalid Android regular expression escape."
            );
            offset += count;
            return literal(String.fromCharCode(Number.parseInt(digits, 16)));
        }
        requireFormat(!/^[A-Za-z0-9]$/.test(character), "Unsupported Android regular expression escape.");
        return literal(character);
    }

    function characterClass() {
        const inverted = source[offset] === "^";
        if (inverted) ++offset;
        const tests = [];
        const member = () => {
            const character = source[offset++];
            requireFormat(
                character !== undefined && character !== "[",
                "Unsupported Android regular expression class."
            );
            return character === "\\" ? escape() : literal(character);
        };
        while (offset < source.length && (source[offset] !== "]" || !tests.length)) {
            requireFormat(
                source.slice(offset, offset + 2) !== "&&",
                "Android regular expression class intersections are unsupported."
            );
            const first = member();
            if (source[offset] === "-" && source[offset + 1] && source[offset + 1] !== "]") {
                ++offset;
                const last = member();
                requireFormat(
                    first.literal !== undefined && last.literal !== undefined && first.literal <= last.literal,
                    "Invalid Android regular expression range."
                );
                tests.push(value => value >= first.literal && value <= last.literal);
            } else {
                tests.push(first.test);
            }
        }
        requireFormat(source[offset++] === "]", "Unclosed Android regular expression class.");
        return value => tests.some(test => test(value)) !== inverted;
    }

    function expression(level) {
        requireFormat(level <= 24, "Android regular expression nesting exceeds its limit.");
        const branches = [];
        do {
            if (branches.length) ++offset;
            const elements = [];
            while (offset < source.length && source[offset] !== ")" && source[offset] !== "|") {
                const character = source[offset++];
                let build;
                if (character === "(") {
                    if (source.slice(offset, offset + 2) === "?:") offset += 2;
                    build = expression(level + 1);
                    requireFormat(source[offset++] === ")", "Unclosed Android regular expression group.");
                } else if (character === "^" || character === "$") {
                    build = next => emit({ kind: "anchor", atStart: character === "^", next });
                } else {
                    requireFormat(!"*+?{}".includes(character), "Unsupported Android regular expression quantifier.");
                    const test =
                        character === "["
                            ? characterClass()
                            : character === "\\"
                              ? escape().test
                              : character === "."
                                ? value => !"\n\r\u0085\u2028\u2029".includes(value)
                                : literal(character).test;
                    build = next => emit({ kind: "character", test, next });
                }
                const token = source[offset];
                if (token === "*" || token === "+" || token === "?") {
                    ++offset;
                    const lazy = source[offset] === "?";
                    if (lazy) ++offset;
                    const repeated = build;
                    build = next => {
                        const split = emit({ kind: "split", targets: [] });
                        const match = repeated(token === "?" ? next : split);
                        graph[split].targets = lazy ? [next, match] : [match, next];
                        return token === "+" ? match : split;
                    };
                }
                elements.push(build);
            }
            branches.push(next => elements.reduceRight((target, build) => build(target), next));
        } while (source[offset] === "|");
        return next =>
            branches.length === 1
                ? branches[0](next)
                : emit({ kind: "split", targets: branches.map(branch => branch(next)) });
    }

    const first = expression(0)(0);
    requireFormat(offset === source.length, "Invalid Android regular expression.");
    return { source, graph, first };
}

export function matchPattern(pattern, input, offset, entire) {
    requireFormat(
        input.length <= 16384 && Number.isInteger(offset) && offset >= 0 && offset <= input.length + 1,
        "Invalid or excessive Android regular expression input."
    );
    const { graph, first } = pattern;
    const visited = new Set();
    for (let start = offset; start <= input.length; ++start) {
        const stack = [[first, start]];
        while (stack.length) {
            const [id, position] = stack.pop();
            const key = position * graph.length + id;
            if (visited.has(key)) continue;
            requireFormat(visited.size < 200000, "The APK exceeded the Android regular expression work limit.");
            visited.add(key);
            const state = graph[id];
            if (state.kind === "accept") {
                if (!entire || position === input.length) return { start, end: position };
            } else if (state.kind === "split") {
                for (let index = state.targets.length - 1; index >= 0; --index)
                    stack.push([state.targets[index], position]);
            } else if (state.kind === "character") {
                if (position < input.length && state.test(input[position])) stack.push([state.next, position + 1]);
            } else if (state.atStart ? position === 0 : position === input.length) {
                stack.push([state.next, position]);
            }
        }
        if (entire) break;
    }
    return null;
}
