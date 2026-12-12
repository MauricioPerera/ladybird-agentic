/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";
import { isReferenceType, signatureOf } from "./android-dex.js";
import { fromDouble, fromFloat, toDouble, toFloat } from "./android-graphics.js";

const MAX_INSTRUCTIONS = 20000;
const MAX_STARTUP_INSTRUCTIONS = 500000;
const MAX_WORKER_INSTRUCTIONS = 100000;
const MAX_CALL_DEPTH = 32;
const STATIC = 0x8;
const PRIVATE = 0x2;
const ABSTRACT_OR_INTERFACE = 0x600;
const MAX_GUEST_OBJECTS = 8192;
const MAX_ARRAY_ELEMENTS = 65536;
const MAX_ARRAYS = 4096;
const MAX_TYPE_DEPTH = 64;
const FIELD_TYPES = ["I", "J", "reference", "Z", "B", "C", "S"];
const WIDE_TAIL = Symbol("DEX wide register tail");
const isWideType = type => type === "J" || type === "D";

class SuspendedWorker extends Error {
    constructor() {
        super("Android worker suspended.");
        this.frames = [];
    }
}

class GuestException extends Error {
    constructor(throwable) {
        super("Uncaught DEX exception: " + throwable.type + ".");
        this.throwable = throwable;
    }
}
const INITIALIZER = "<clinit>()V";

const widths = new Uint8Array(256);
for (const [width, ranges] of [
    [1, [[0x00], [0x01], [0x04], [0x07], [0x0a, 0x12], [0x1d, 0x1e], [0x21], [0x27, 0x28], [0x7b, 0x8f], [0xb0, 0xcf]]],
    [
        2,
        [
            [0x02],
            [0x05],
            [0x08],
            [0x13],
            [0x15, 0x16],
            [0x19, 0x1a],
            [0x1c],
            [0x1f, 0x20],
            [0x22, 0x23],
            [0x29],
            [0x2d, 0x3d],
            [0x44, 0x6d],
            [0x90, 0xaf],
            [0xd0, 0xe2],
            [0xfe, 0xff],
        ],
    ],
    [
        3,
        [
            [0x03],
            [0x06],
            [0x09],
            [0x14],
            [0x17],
            [0x1b],
            [0x24, 0x26],
            [0x2a, 0x2c],
            [0x6e, 0x72],
            [0x74, 0x78],
            [0xfc, 0xfd],
        ],
    ],
    [4, [[0xfa, 0xfb]]],
    [5, [[0x18]]],
]) {
    for (const [first, last = first] of ranges) widths.fill(width, first, last + 1);
}

function payloadWidth(code, start, kind) {
    requireFormat(start % 2 === 0, "Invalid DEX payload alignment.");
    const size = code.u16(2 * start + 2);
    if (kind === 1) return 4 + 2 * size;
    if (kind === 2) return 2 + 4 * size;
    requireFormat(kind === 3 && [1, 2, 4, 8].includes(size), "Invalid DEX data payload.");
    return 4 + Math.ceil((size * code.u32(2 * start + 4)) / 2);
}

function isInteger(value) {
    return Number.isInteger(value) && (value | 0) === value;
}

function reference(value) {
    return value === 0 ? null : value;
}

function isObjectValue(value) {
    return value === 0 || value === null || typeof value === "object" || typeof value === "string";
}

function compare(condition, left, right) {
    if (condition <= 1) {
        requireFormat(
            typeof left !== "string" || typeof right !== "string",
            "DEX string identity comparison is unsupported."
        );
        const equal = left === right || (reference(left) === null && reference(right) === null);
        return condition === 0 ? equal : !equal;
    }
    requireFormat(isInteger(left) && isInteger(right), "DEX ordered branch requires integer operands.");
    switch (condition) {
        case 2:
            return left < right;
        case 3:
            return left >= right;
        case 4:
            return left > right;
        case 5:
            return left <= right;
    }
}

function arithmetic(operation, left, right) {
    requireFormat(isInteger(left) && isInteger(right), "DEX arithmetic requires integer operands.");
    switch (operation) {
        case 0:
            return (left + right) | 0;
        case 1:
            return (left - right) | 0;
        case 2:
            return Math.imul(left, right);
        case 3:
        case 4:
            requireFormat(right !== 0, "DEX integer division by zero.");
            return (operation === 3 ? left / right : left % right) | 0;
        case 5:
            return left & right;
        case 6:
            return left | right;
        case 7:
            return left ^ right;
        case 8:
            return left << right;
        case 9:
            return left >> right;
        case 10:
            return (left >>> right) | 0;
    }
}

function longArithmetic(operation, left, right) {
    requireFormat(
        typeof left === "bigint" && (operation < 8 ? typeof right === "bigint" : isInteger(right)),
        "Invalid DEX long operands."
    );
    if (operation === 3 || operation === 4) requireFormat(right !== 0n, "DEX long division by zero.");
    switch (operation) {
        case 0:
            return BigInt.asIntN(64, left + right);
        case 1:
            return BigInt.asIntN(64, left - right);
        case 2:
            return BigInt.asIntN(64, left * right);
        case 3:
            return BigInt.asIntN(64, left / right);
        case 4:
            return BigInt.asIntN(64, left % right);
        case 5:
            return left & right;
        case 6:
            return left | right;
        case 7:
            return left ^ right;
        case 8:
            return BigInt.asIntN(64, left << BigInt(right & 63));
        case 9:
            return left >> BigInt(right & 63);
        case 10:
            return BigInt.asIntN(64, BigInt.asUintN(64, left) >> BigInt(right & 63));
    }
}

function floatingArithmetic(operation, left, right) {
    switch (operation) {
        case 0:
            return left + right;
        case 1:
            return left - right;
        case 2:
            return left * right;
        case 3:
            return left / right;
        case 4:
            return left % right;
    }
}

function floatArithmetic(operation, a, b) {
    return toFloat(floatingArithmetic(operation, fromFloat(a), fromFloat(b)));
}

function doubleArithmetic(operation, a, b) {
    return toDouble(floatingArithmetic(operation, fromDouble(a), fromDouble(b)));
}

function signed16(value) {
    return (value << 16) >> 16;
}

export class DexMachine {
    constructor(dex, android) {
        this.dex = dex;
        this.android = android;
        this.statics = new Map();
        this.prepared = new Map();
        this.guestObjects = new WeakSet();
        this.guestCount = 0;
        this.arraySlots = new WeakMap();
        this.arrayElements = 0;
        this.arrayCount = 0;
        this.classTokens = new Map();
        this.monitors = new WeakMap();
        this.monitorDepth = 0;
    }

    lineage(type) {
        const lineage = [];
        for (let descriptor = type; descriptor; ) {
            requireFormat(
                !lineage.includes(descriptor) && lineage.length < MAX_TYPE_DEPTH,
                "Invalid or excessive DEX superclass chain."
            );
            lineage.push(descriptor);
            descriptor = this.dex.classDefinition(descriptor)?.parent ?? this.android.nativeParent(descriptor);
        }
        return lineage;
    }

    isSubtype(type, target) {
        while (type.startsWith("[")) {
            if (
                target === "Ljava/lang/Object;" ||
                target === "Ljava/lang/Cloneable;" ||
                target === "Ljava/io/Serializable;"
            )
                return true;
            if (!target.startsWith("[")) return false;
            type = type.slice(1);
            target = target.slice(1);
            if (type === target) return true;
            if (!isReferenceType(type) || !isReferenceType(target)) return false;
        }
        const visited = new Set();
        const pending = [type];
        while (pending.length) {
            const current = pending.pop();
            if (current === target) return true;
            if (visited.has(current)) continue;
            requireFormat(visited.size < 256, "DEX type hierarchy exceeds the supported size.");
            visited.add(current);
            const definition = this.dex.classDefinition(current);
            const parent = definition?.parent ?? this.android.nativeParent(current);
            if (parent) pending.push(parent);
            if (definition) pending.push(...definition.interfaces);
            else pending.push(...this.android.nativeInterfaces(current));
        }
        return false;
    }

    newArray(type, size) {
        requireFormat(type.startsWith("[") && isInteger(size) && size >= 0, "Invalid DEX array allocation.");
        const element = type.slice(1);
        requireFormat(
            isReferenceType(element) || ["I", "F", "J", "D", "Z", "B", "C", "S"].includes(element),
            "Unsupported DEX array type " + type + "."
        );
        requireFormat(
            this.arrayElements + size <= MAX_ARRAY_ELEMENTS && ++this.arrayCount <= MAX_ARRAYS,
            "The APK exceeded the DEX array limit."
        );
        this.arrayElements += size;
        const array = { type };
        this.arraySlots.set(
            array,
            new Array(size).fill(isReferenceType(element) ? null : isWideType(element) ? 0n : 0)
        );
        return array;
    }

    arrayLength(array) {
        const slots = this.arraySlots.get(array);
        requireFormat(slots, "Expected a DEX array reference.");
        return slots.length;
    }

    arrayAccess(array, index, operationType, writeValue) {
        const slots = this.arraySlots.get(array);
        requireFormat(slots && isInteger(index) && index >= 0 && index < slots.length, "Invalid DEX array index.");
        const elementType = array.type.slice(1);
        requireFormat(
            operationType === "reference"
                ? isReferenceType(elementType)
                : elementType === operationType ||
                      (elementType === "F" && operationType === "I") ||
                      (elementType === "D" && operationType === "J"),
            "Invalid DEX array element type."
        );
        if (!writeValue) return slots[index];
        slots[index] = this.valueForType(elementType, writeValue());
    }

    raiseJavaException(type, message) {
        throw new GuestException(this.android.java.make(type, { message }));
    }

    classToken(descriptor) {
        if (!this.classTokens.has(descriptor))
            this.classTokens.set(descriptor, { type: "Ljava/lang/Class;", descriptor });
        return this.classTokens.get(descriptor);
    }

    allocate(type, budget, depth) {
        const definition = this.dex.classDefinition(type);
        if (!definition) return this.android.allocate(type);
        requireFormat(
            (definition.accessFlags & ABSTRACT_OR_INTERFACE) === 0,
            "Cannot instantiate DEX class " + type + "."
        );
        requireFormat(++this.guestCount <= MAX_GUEST_OBJECTS, "The APK exceeded the DEX object limit.");
        this.initialize(type, budget, depth);
        const object = { type, fields: new Map() };
        this.guestObjects.add(object);
        return object;
    }

    initialize(type, budget, depth) {
        const definition = this.dex.classDefinition(type);
        if (!definition) return;
        requireFormat(depth < MAX_CALL_DEPTH, "The APK exceeded the DEX call depth limit.");
        if (this.statics.has(type)) {
            const state = this.statics.get(type);
            requireFormat(!state.error, "DEX class initialization previously failed for " + type + ".");
            return;
        }
        this.lineage(type);
        const state = { values: this.dex.staticValues(definition), error: false };
        this.statics.set(type, state);
        try {
            if (definition.parent) this.initialize(definition.parent, budget, depth + 1);
            const initializer = definition.methods.get(INITIALIZER);
            if (initializer) {
                requireFormat((initializer.accessFlags & STATIC) !== 0, "Invalid DEX class initializer.");
                this.execute(initializer, [], budget, depth);
            }
        } catch (error) {
            state.error = true;
            throw error;
        }
    }

    findMethod(type, signature, isStatic = false) {
        for (const owner of this.lineage(type)) {
            const method = this.dex.classDefinition(owner)?.methods.get(signature);
            if (
                method &&
                Boolean(method.accessFlags & STATIC) === isStatic &&
                (isStatic || !(method.accessFlags & PRIVATE))
            )
                return method;
        }
        return null;
    }

    construct(type, register) {
        const budget = { remaining: MAX_INSTRUCTIONS };
        const instance = this.allocate(type, budget, 0);
        const constructor = this.dex.classDefinition(type)?.methods.get("<init>()V");
        requireFormat(
            constructor && !(constructor.accessFlags & STATIC),
            "The Android component has no default constructor."
        );
        register(instance);
        this.execute(constructor, [instance], budget, 0);
        return instance;
    }

    parkWorker() {
        requireFormat(this.monitorDepth === 0, "An Android worker cannot suspend while holding a monitor.");
        throw new SuspendedWorker();
    }

    runWorker(worker) {
        const budget = { remaining: MAX_WORKER_INSTRUCTIONS };
        try {
            if (worker.frames) {
                const frames = worker.frames;
                worker.frames = null;
                const frame = frames.pop();
                this.executeFrame(frame.method, null, budget, frame.depth, frame, frames);
            } else {
                const task = worker.task;
                const method = this.findMethod(task.type, "run()V");
                requireFormat(method, "The Android worker has no runnable entry point.");
                this.execute(method, [task], budget, 0);
            }
            worker.finished = true;
        } catch (error) {
            if (!(error instanceof SuspendedWorker) || !error.frames.length) throw error;
            worker.frames = error.frames;
        }
    }

    runUiCallback(callback) {
        return callback({ remaining: MAX_INSTRUCTIONS });
    }

    run(signature, args, startup = false) {
        const method = this.findMethod(args[0].type, signature);
        requireFormat(method, "The activity must implement " + signature + ".");
        return this.execute(method, args, { remaining: startup ? MAX_STARTUP_INSTRUCTIONS : MAX_INSTRUCTIONS }, 0);
    }

    prepare(method) {
        if (this.prepared.has(method)) return this.prepared.get(method);
        const { registers, inputs, code, tryRegions } = this.dex.code(method);
        const starts = new Uint8Array(code.bytes.length / 2);
        for (let unit = 0; unit < starts.length; ) {
            const word = code.u16(unit * 2);
            const opcode = word & 0xff;
            const payload = opcode === 0 && word !== 0;
            const width = payload ? payloadWidth(code, unit, word >>> 8) : widths[opcode];
            requireFormat(width !== 0, "Invalid DEX opcode 0x" + opcode.toString(16).padStart(2, "0") + ".");
            requireFormat(unit + width <= starts.length, "Truncated DEX instruction.");
            starts[unit] = payload ? 2 : 1;
            unit += width;
        }
        for (const region of tryRegions) {
            requireFormat(
                starts[region.address] === 1 &&
                    (region.end === starts.length || starts[region.end] !== 0) &&
                    region.handlers.every(handler => starts[handler.address] === 1),
                "DEX exception table is not instruction-aligned."
            );
        }
        const prepared = { registers, inputs, code, starts, tryRegions };
        this.prepared.set(method, prepared);
        return prepared;
    }

    acceptsReference(value, type) {
        return this.guestObjects.has(value) || this.arraySlots.has(value)
            ? this.isSubtype(value.type, type)
            : this.android.isAssignable(value, type);
    }

    valueForType(type, value) {
        if (isReferenceType(type)) {
            value = this.android.java.stringValue(value) ?? reference(value);
            requireFormat(this.acceptsReference(value, type), "DEX object does not match " + type + ".");
            return value;
        }
        if (isWideType(type)) {
            requireFormat(typeof value === "bigint", "Expected a DEX wide value.");
            return value;
        }
        requireFormat(
            ["I", "Z", "B", "S", "C", "F"].includes(type) && isInteger(value),
            "Unsupported DEX scalar value for " + type + "."
        );
        return value;
    }

    invoke(opcode, caller, target, args, budget, depth) {
        const signature = signatureOf(target);
        const isStatic = opcode === 0x71;
        const isDirect = opcode === 0x70;
        const isSuper = opcode === 0x6f;
        const receiver = isStatic ? null : this.valueForType(target.owner, args[0]);
        if (!isStatic) {
            requireFormat(receiver !== null, "DEX invocation has a null receiver.");
            args[0] = receiver;
        }
        for (let i = 0; i < target.params.length; ++i) {
            const position = i + (isStatic ? 0 : 1);
            args[position] = this.valueForType(target.params[i], args[position]);
        }

        const isConstructor = target.name === "<init>";
        requireFormat(
            target.name !== "<clinit>" && (!isConstructor || isDirect),
            "Invalid DEX initializer invocation."
        );
        let method;
        if (isDirect) {
            method = this.dex.classDefinition(target.owner)?.methods.get(signature);
            if (method)
                requireFormat(
                    isConstructor || (caller.owner === target.owner && method.accessFlags & PRIVATE),
                    "Invalid DEX direct method."
                );
        } else if (isStatic) {
            method = this.findMethod(target.owner, signature, true);
            if (method) this.initialize(method.owner, budget, depth + 1);
        } else if (isSuper) {
            const parent = this.dex.classDefinition(caller.owner)?.parent;
            requireFormat(parent && this.isSubtype(parent, target.owner), "Invalid DEX invoke-super target.");
            method = this.findMethod(parent, signature);
        } else {
            const receiverType = typeof receiver === "string" ? "Ljava/lang/String;" : receiver.type;
            method = this.findMethod(receiverType, signature);
        }
        if (!method || (method.accessFlags & 0x400 && this.android.java.isAnnotationValue(receiver))) {
            try {
                return this.android.invoke(opcode, target, args, caller, budget, depth);
            } catch (error) {
                if (error instanceof SuspendedWorker)
                    requireFormat(
                        target.owner === "Ljava/util/concurrent/locks/LockSupport;" ||
                            target.owner === "Ljava/lang/Thread;",
                        "An Android worker cannot suspend inside a native callback."
                    );
                throw error;
            }
        }
        requireFormat(Boolean(method.accessFlags & STATIC) === isStatic, "Invalid DEX method dispatch.");
        return this.execute(method, args, budget, depth + 1);
    }

    fieldAccess(opcode, index, receiver, readValue, budget, depth) {
        const isStatic = opcode >= 0x60;
        const group = (opcode - 0x52) % 14;
        const fieldType = FIELD_TYPES[group % 7];
        const isRead = group < 7;
        const referenceField = this.dex.field(index);
        const key = referenceField.name + ":" + referenceField.type;
        let field;
        for (const owner of this.lineage(referenceField.owner)) {
            const definition = this.dex.classDefinition(owner);
            field = (isStatic ? definition?.staticFields : definition?.instanceFields)?.get(key);
            if (field) break;
        }
        const isObject = fieldType === "reference";
        const compatible = type =>
            isObject
                ? isReferenceType(type)
                : fieldType === type || (fieldType === "I" && type === "F") || (fieldType === "J" && type === "D");
        if (!field && compatible(referenceField.type)) {
            if (isStatic && isRead) {
                const nativeValue = this.android.java.readStaticField(referenceField);
                if (nativeValue !== undefined) return nativeValue;
            } else if (!isStatic) {
                const nativeResult = this.android.java.instanceField(referenceField, receiver, isRead, readValue);
                if (nativeResult !== null) return nativeResult.value;
            }
        }
        requireFormat(
            field && compatible(field.type),
            "Unsupported DEX field: " + referenceField.owner + "." + key + "."
        );
        let values;
        if (isStatic) {
            this.initialize(field.owner, budget, depth + 1);
            values = this.statics.get(field.owner).values;
        } else {
            requireFormat(
                this.guestObjects.has(receiver) && this.isSubtype(receiver.type, field.owner),
                "Invalid DEX instance field receiver."
            );
            values = receiver.fields;
        }
        if (isRead)
            return values.has(field.index)
                ? values.get(field.index)
                : isObject
                  ? null
                  : isWideType(field.type)
                    ? 0n
                    : 0;
        values.set(field.index, this.valueForType(field.type, readValue()));
    }

    updateMonitor(monitor, enter) {
        requireFormat(monitor && typeof monitor === "object", "Unsupported DEX monitor target.");
        const count = this.monitors.get(monitor) ?? 0;
        requireFormat(enter || count > 0, "Invalid DEX monitor release.");
        const remaining = count + (enter ? 1 : -1);
        if (remaining) this.monitors.set(monitor, remaining);
        else this.monitors.delete(monitor);
    }

    execute(method, args, budget, depth) {
        requireFormat(depth < MAX_CALL_DEPTH, "The APK exceeded the DEX call depth limit.");
        if (!(method.accessFlags & 0x20020)) return this.executeFrame(method, args, budget, depth);
        const monitor = method.accessFlags & STATIC ? this.classToken(method.owner) : args[0];
        this.updateMonitor(monitor, true);
        try {
            return this.executeFrame(method, args, budget, depth);
        } finally {
            this.updateMonitor(monitor, false);
        }
    }

    executeFrame(method, args, budget, depth, resume = null, frames = []) {
        const { registers: count, inputs, code, starts, tryRegions } = this.prepare(method);
        const registers = resume?.registers ?? new Array(count);
        if (!resume) {
            const argumentTypes = method.accessFlags & STATIC ? method.params : [method.owner, ...method.params];
            const words = argumentTypes.reduce((total, type) => total + (isWideType(type) ? 2 : 1), 0);
            requireFormat(
                inputs === words && args.length === argumentTypes.length,
                "Invalid DEX argument register count."
            );
            let argumentRegister = count - inputs;
            for (let i = 0; i < args.length; ++i) {
                registers[argumentRegister++] = args[i];
                if (isWideType(argumentTypes[i])) registers[argumentRegister++] = WIDE_TAIL;
            }
        }

        const read = register => {
            requireFormat(
                register < count &&
                    registers[register] !== undefined &&
                    registers[register] !== WIDE_TAIL &&
                    typeof registers[register] !== "bigint",
                "Invalid or uninitialized DEX register."
            );
            return registers[register];
        };
        const write = (register, value) => {
            requireFormat(register < count, "Invalid DEX register.");
            registers[register] = value;
        };

        const readWide = register => {
            requireFormat(
                register + 1 < count &&
                    registers[register + 1] === WIDE_TAIL &&
                    typeof registers[register] === "bigint",
                "Invalid DEX wide register pair."
            );
            return registers[register];
        };
        const writeWide = (register, value) => {
            requireFormat(register + 1 < count && typeof value === "bigint", "Invalid DEX wide destination register.");
            registers[register] = value;
            registers[register + 1] = WIDE_TAIL;
        };

        let pc = resume?.instruction ?? 0;
        let result;
        let pendingThrowable;
        const next = () => code.u16(2 * pc++);
        while (pc < starts.length) {
            requireFormat(--budget.remaining >= 0, "The APK exceeded the DEX instruction limit.");
            const start = pc;
            requireFormat(starts[start] === 1, "DEX execution reached an instruction payload.");
            const word = next();
            const op = word & 0xff;
            const high = word >>> 8;
            const a = high & 0xf;
            const b = high >>> 4;
            const previousResult = result;
            result = undefined;

            function jump(offset) {
                const target = start + offset;
                requireFormat((offset !== 0 || op === 0x2a) && starts[target] === 1, "Invalid DEX branch target.");
                pc = target;
            }

            const caughtThrowable = pendingThrowable;
            pendingThrowable = undefined;
            try {
                switch (op) {
                    case 0x00: // nop
                        break;
                    case 0x01: // move
                    case 0x07: // move-object
                        write(a, read(b));
                        break;
                    case 0x02: // move/from16
                    case 0x08: // move-object/from16
                        write(high, read(next()));
                        break;
                    case 0x04: // move-wide
                        writeWide(a, readWide(b));
                        break;
                    case 0x05: // move-wide/from16
                        writeWide(high, readWide(next()));
                        break;
                    case 0x06: {
                        // move-wide/16
                        const destination = next();
                        writeWide(destination, readWide(next()));
                        break;
                    }
                    case 0x0b: // move-result-wide
                        writeWide(high, previousResult);
                        break;
                    case 0x0a: // move-result
                    case 0x0c: // move-result-object
                        requireFormat(
                            op === 0x0a ? isInteger(previousResult) : isObjectValue(previousResult),
                            "Invalid DEX move-result value."
                        );
                        write(high, previousResult);
                        break;
                    case 0x0d: // move-exception
                        requireFormat(caughtThrowable !== undefined, "DEX move-exception was used outside a handler.");
                        write(high, caughtThrowable);
                        break;
                    case 0x10: // return-wide
                        return this.valueForType(method.returnType, readWide(high));
                    case 0x0e: // return-void
                        requireFormat(high === 0 && method.returnType === "V", "Invalid DEX return-void.");
                        return undefined;
                    case 0x0f: // return
                    case 0x11: // return-object
                        requireFormat(isReferenceType(method.returnType) === (op === 0x11), "Invalid DEX return type.");
                        return this.valueForType(method.returnType, read(high));
                    case 0x12: // const/4
                        write(a, b < 8 ? b : b - 16);
                        break;
                    case 0x13: // const/16
                        write(high, signed16(next()));
                        break;
                    case 0x14: {
                        // const
                        const low = next();
                        write(high, (next() << 16) | low);
                        break;
                    }
                    case 0x15: // const/high16
                        write(high, next() << 16);
                        break;
                    case 0x16: // const-wide/16
                        writeWide(high, BigInt(signed16(next())));
                        break;
                    case 0x17: {
                        // const-wide/32
                        const low = next();
                        writeWide(high, BigInt((next() << 16) | low));
                        break;
                    }
                    case 0x18: {
                        // const-wide
                        let bits = 0n;
                        for (let shift = 0n; shift < 64n; shift += 16n) bits |= BigInt(next()) << shift;
                        writeWide(high, BigInt.asIntN(64, bits));
                        break;
                    }
                    case 0x19: // const-wide/high16
                        writeWide(high, BigInt(signed16(next())) << 48n);
                        break;
                    case 0x1a: // const-string
                        write(high, this.dex.string(next()));
                        break;
                    case 0x1b: {
                        // const-string/jumbo
                        const low = next();
                        write(high, this.dex.string(low + next() * 65536));
                        break;
                    }
                    case 0x1c: // const-class
                        write(high, this.classToken(this.dex.type(next())));
                        break;
                    case 0x1d:
                    case 0x1e: {
                        // monitor-enter and monitor-exit
                        this.updateMonitor(reference(read(high)), op === 0x1d);
                        break;
                    }
                    case 0x1f: {
                        // check-cast
                        const target = this.dex.type(next());
                        requireFormat(isReferenceType(target), "Invalid DEX reference cast.");
                        this.valueForType(target, read(high));
                        break;
                    }
                    case 0x20: {
                        // instance-of
                        const type = this.dex.type(next());
                        const value = reference(read(b));
                        const assignable =
                            value !== null &&
                            (this.guestObjects.has(value) || this.arraySlots.has(value)
                                ? this.isSubtype(value.type, type)
                                : this.android.isAssignable(value, type));
                        write(a, Number(assignable));
                        break;
                    }
                    case 0x21: // array-length
                        write(a, this.arrayLength(read(b)));
                        break;
                    case 0x22: // new-instance
                        write(high, this.allocate(this.dex.type(next()), budget, depth + 1));
                        break;
                    case 0x23: // new-array
                        write(a, this.newArray(this.dex.type(next()), read(b)));
                        break;
                    case 0x24:
                    case 0x25: {
                        // filled-new-array and /range
                        const type = this.dex.type(next());
                        const packed = next();
                        const argc = op === 0x25 ? high : b;
                        requireFormat(op === 0x25 || argc <= 5, "Invalid DEX array initializer.");
                        requireFormat(
                            !isWideType(type.slice(1)),
                            "DEX filled-new-array cannot initialize wide values."
                        );
                        const array = this.newArray(type, argc);
                        const registers =
                            op === 0x25
                                ? Array.from({ length: argc }, (_, index) => packed + index)
                                : [packed & 15, (packed >>> 4) & 15, (packed >>> 8) & 15, packed >>> 12, a].slice(
                                      0,
                                      argc
                                  );
                        const slots = this.arraySlots.get(array);
                        for (let i = 0; i < argc; ++i) slots[i] = this.valueForType(type.slice(1), read(registers[i]));
                        result = array;
                        break;
                    }
                    case 0x26: {
                        // fill-array-data
                        const low = next();
                        const payload = start + ((next() << 16) | low);
                        requireFormat(
                            starts[payload] === 2 && code.u16(payload * 2) === 0x300,
                            "Invalid DEX array payload."
                        );
                        const array = read(high);
                        const slots = this.arraySlots.get(array);
                        const type = array?.type.slice(1);
                        const width = code.u16(payload * 2 + 2);
                        const length = code.u32(payload * 2 + 4);
                        const expectedWidth = { Z: 1, B: 1, C: 2, S: 2, I: 4, F: 4, J: 8, D: 8 };
                        requireFormat(
                            slots && expectedWidth[type] === width && length <= slots.length,
                            "Incompatible DEX array payload."
                        );
                        const data = code.chunk(payload * 2 + 8, length * width);
                        for (let i = 0; i < length; ++i) {
                            if (type === "Z") {
                                const value = data.u8(i);
                                requireFormat(value <= 1, "Invalid DEX boolean array value.");
                                slots[i] = value;
                            } else if (type === "B") {
                                slots[i] = (data.u8(i) << 24) >> 24;
                            } else if (type === "C") {
                                slots[i] = data.u16(i * 2);
                            } else if (type === "S") {
                                slots[i] = signed16(data.u16(i * 2));
                            } else if (isWideType(type)) {
                                slots[i] = BigInt.asIntN(
                                    64,
                                    (BigInt(data.u32(i * 8 + 4)) << 32n) | BigInt(data.u32(i * 8))
                                );
                            } else {
                                slots[i] = data.u32(i * 4) | 0;
                            }
                        }
                        break;
                    }
                    case 0x27: {
                        // throw
                        const throwable = reference(read(high));
                        requireFormat(
                            throwable && this.isSubtype(throwable.type, "Ljava/lang/Throwable;"),
                            "Invalid DEX throwable."
                        );
                        throw new GuestException(throwable);
                    }
                    case 0x28: // goto
                        jump((high << 24) >> 24);
                        break;
                    case 0x29: // goto/16
                        jump(signed16(next()));
                        break;
                    case 0x2a: {
                        // goto/32
                        const low = next();
                        jump((next() << 16) | low);
                        break;
                    }
                    case 0x2b:
                    case 0x2c: {
                        // packed-switch and sparse-switch
                        const low = next();
                        const payload = start + ((next() << 16) | low);
                        const packed = op === 0x2b;
                        requireFormat(
                            starts[payload] === 2 && code.u16(payload * 2) === (packed ? 0x100 : 0x200),
                            "Invalid DEX switch payload."
                        );
                        const size = code.u16(payload * 2 + 2);
                        const value = read(high);
                        requireFormat(isInteger(value), "DEX switch requires an integer.");
                        if (packed) {
                            const index = value - (code.u32(payload * 2 + 4) | 0);
                            if (index >= 0 && index < size) jump(code.u32(payload * 2 + 8 + 4 * index) | 0);
                        } else {
                            for (let i = 0; i < size; ++i) {
                                if ((code.u32(payload * 2 + 4 + 4 * i) | 0) === value) {
                                    jump(code.u32(payload * 2 + 4 + 4 * (size + i)) | 0);
                                    break;
                                }
                            }
                        }
                        break;
                    }
                    case 0x2d:
                    case 0x2e: {
                        // cmpl-float, cmpg-float
                        const operands = next();
                        const left = fromFloat(read(operands & 255));
                        const right = fromFloat(read(operands >>> 8));
                        const unordered = Number.isNaN(left) || Number.isNaN(right);
                        write(high, unordered ? (op === 0x2d ? -1 : 1) : Number(left > right) - Number(left < right));
                        break;
                    }
                    case 0x2f:
                    case 0x30: {
                        // cmpl-double, cmpg-double
                        const operands = next();
                        const left = fromDouble(readWide(operands & 255));
                        const right = fromDouble(readWide(operands >>> 8));
                        const unordered = Number.isNaN(left) || Number.isNaN(right);
                        write(high, unordered ? (op === 0x2f ? -1 : 1) : Number(left > right) - Number(left < right));
                        break;
                    }
                    case 0x31: {
                        // cmp-long
                        const operands = next();
                        const left = readWide(operands & 255);
                        const right = readWide(operands >>> 8);
                        write(high, Number(left > right) - Number(left < right));
                        break;
                    }
                    case 0x32:
                    case 0x33:
                    case 0x34:
                    case 0x35:
                    case 0x36:
                    case 0x37: // if-test
                    case 0x38:
                    case 0x39:
                    case 0x3a:
                    case 0x3b:
                    case 0x3c:
                    case 0x3d: {
                        // if-testz
                        const offset = signed16(next());
                        const zero = op >= 0x38;
                        if (compare(op - (zero ? 0x38 : 0x32), read(zero ? high : a), zero ? 0 : read(b))) jump(offset);
                        break;
                    }
                    case 0x44:
                    case 0x45:
                    case 0x46:
                    case 0x47:
                    case 0x48:
                    case 0x49:
                    case 0x4a:
                    case 0x4b:
                    case 0x4c:
                    case 0x4d:
                    case 0x4e:
                    case 0x4f:
                    case 0x50:
                    case 0x51: {
                        // array element
                        const registers = next();
                        const array = read(registers & 0xff);
                        const index = read(registers >>> 8);
                        const type = FIELD_TYPES[(op - 0x44) % 7];
                        if (op < 0x4b)
                            (type === "J" ? writeWide : write)(high, this.arrayAccess(array, index, type, null));
                        else this.arrayAccess(array, index, type, () => (type === "J" ? readWide(high) : read(high)));
                        break;
                    }
                    case 0x52:
                    case 0x53:
                    case 0x54:
                    case 0x55:
                    case 0x56:
                    case 0x57:
                    case 0x58:
                    case 0x59:
                    case 0x5a:
                    case 0x5b:
                    case 0x5c:
                    case 0x5d:
                    case 0x5e:
                    case 0x5f: {
                        // instance field
                        const value = this.fieldAccess(
                            op,
                            next(),
                            read(b),
                            () => (op === 0x5a ? readWide(a) : read(a)),
                            budget,
                            depth
                        );
                        if (op < 0x59) (op === 0x53 ? writeWide : write)(a, value);
                        break;
                    }
                    case 0x60:
                    case 0x61:
                    case 0x62:
                    case 0x63:
                    case 0x64:
                    case 0x65:
                    case 0x66:
                    case 0x67:
                    case 0x68:
                    case 0x69:
                    case 0x6a:
                    case 0x6b:
                    case 0x6c:
                    case 0x6d: {
                        // static field
                        const value = this.fieldAccess(
                            op,
                            next(),
                            null,
                            () => (op === 0x68 ? readWide(high) : read(high)),
                            budget,
                            depth
                        );
                        if (op < 0x67) (op === 0x61 ? writeWide : write)(high, value);
                        break;
                    }
                    case 0x6e:
                    case 0x6f:
                    case 0x70:
                    case 0x71:
                    case 0x72: // invoke
                    case 0x74:
                    case 0x75:
                    case 0x76:
                    case 0x77:
                    case 0x78: {
                        // invoke/range
                        const target = this.dex.method(next());
                        const packed = next();
                        const range = op >= 0x74;
                        const invoke = range ? op - 6 : op;
                        const argc = range ? high : b;
                        const argumentTypes = invoke === 0x71 ? target.params : [target.owner, ...target.params];
                        const words = argumentTypes.reduce((total, type) => total + (isWideType(type) ? 2 : 1), 0);
                        requireFormat((range || argc <= 5) && argc === words, "Invalid DEX invocation arguments.");
                        const operands = range
                            ? Array.from({ length: argc }, (_, index) => packed + index)
                            : [packed & 15, (packed >>> 4) & 15, (packed >>> 8) & 15, packed >>> 12, a].slice(0, argc);
                        let index = 0;
                        const args = argumentTypes.map(type => {
                            const operand = operands[index++];
                            if (!isWideType(type)) return read(operand);
                            requireFormat(operands[index++] === operand + 1, "Invalid DEX invocation register pair.");
                            return readWide(operand);
                        });
                        if (resume) {
                            resume = null;
                            const child = frames.pop();
                            if (child)
                                result = this.executeFrame(child.method, null, budget, child.depth, child, frames);
                        } else {
                            result = this.invoke(invoke, method, target, args, budget, depth);
                        }
                        break;
                    }
                    case 0x7b:
                    case 0x7c: {
                        // neg-int and not-int
                        const value = read(b);
                        requireFormat(isInteger(value), "Expected a DEX integer.");
                        write(a, op === 0x7b ? -value | 0 : ~value);
                        break;
                    }
                    case 0x81: // int-to-long
                        requireFormat(isInteger(read(b)), "Expected a DEX integer.");
                        writeWide(a, BigInt(read(b)));
                        break;
                    case 0x7f: // neg-float
                        write(a, this.valueForType("F", read(b)) ^ -2147483648);
                        break;
                    case 0x82: // int-to-float
                        requireFormat(isInteger(read(b)), "Expected a DEX integer.");
                        write(a, toFloat(read(b)));
                        break;
                    case 0x87: {
                        // float-to-int
                        const value = fromFloat(read(b));
                        write(
                            a,
                            Number.isNaN(value) ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)))
                        );
                        break;
                    }
                    case 0x80: // neg-double
                        writeWide(a, readWide(b) ^ (-1n << 63n));
                        break;
                    case 0x83: // int-to-double
                        writeWide(a, toDouble(this.valueForType("I", read(b))));
                        break;
                    case 0x86: // long-to-double
                        writeWide(a, toDouble(Number(readWide(b))));
                        break;
                    case 0x89: // float-to-double
                        writeWide(a, toDouble(fromFloat(read(b))));
                        break;
                    case 0x8a: {
                        // double-to-int
                        const value = fromDouble(readWide(b));
                        write(
                            a,
                            Number.isNaN(value) ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)))
                        );
                        break;
                    }
                    case 0x8c: // double-to-float
                        write(a, toFloat(fromDouble(readWide(b))));
                        break;
                    case 0x84: // long-to-int
                        write(a, Number(BigInt.asIntN(32, readWide(b))));
                        break;
                    case 0x9b:
                    case 0x9c:
                    case 0x9d:
                    case 0x9e:
                    case 0x9f:
                    case 0xa0:
                    case 0xa1:
                    case 0xa2:
                    case 0xa3:
                    case 0xa4:
                    case 0xa5: {
                        // long arithmetic
                        const operands = next();
                        const right = operands >>> 8;
                        writeWide(
                            high,
                            longArithmetic(
                                op - 0x9b,
                                readWide(operands & 255),
                                op < 0xa3 ? readWide(right) : read(right)
                            )
                        );
                        break;
                    }
                    case 0xa6:
                    case 0xa7:
                    case 0xa8:
                    case 0xa9:
                    case 0xaa: {
                        // float arithmetic
                        const operands = next();
                        write(high, floatArithmetic(op - 0xa6, read(operands & 255), read(operands >>> 8)));
                        break;
                    }
                    case 0xab:
                    case 0xac:
                    case 0xad:
                    case 0xae:
                    case 0xaf: {
                        // double arithmetic
                        const operands = next();
                        writeWide(
                            high,
                            doubleArithmetic(op - 0xab, readWide(operands & 255), readWide(operands >>> 8))
                        );
                        break;
                    }
                    case 0xcb:
                    case 0xcc:
                    case 0xcd:
                    case 0xce:
                    case 0xcf: // double arithmetic/2addr
                        writeWide(a, doubleArithmetic(op - 0xcb, readWide(a), readWide(b)));
                        break;
                    case 0xc6:
                    case 0xc7:
                    case 0xc8:
                    case 0xc9:
                    case 0xca: // float arithmetic/2addr
                        write(a, floatArithmetic(op - 0xc6, read(a), read(b)));
                        break;
                    case 0xbb:
                    case 0xbc:
                    case 0xbd:
                    case 0xbe:
                    case 0xbf:
                    case 0xc0:
                    case 0xc1:
                    case 0xc2:
                    case 0xc3:
                    case 0xc4:
                    case 0xc5: // long arithmetic/2addr
                        writeWide(a, longArithmetic(op - 0xbb, readWide(a), op < 0xc3 ? readWide(b) : read(b)));
                        break;
                    case 0x90:
                    case 0x91:
                    case 0x92:
                    case 0x93:
                    case 0x94:
                    case 0x95:
                    case 0x96:
                    case 0x97:
                    case 0x98:
                    case 0x99:
                    case 0x9a: {
                        // integer arithmetic
                        const second = next();
                        write(high, arithmetic(op - 0x90, read(second & 0xff), read(second >>> 8)));
                        break;
                    }
                    case 0xb0:
                    case 0xb1:
                    case 0xb2:
                    case 0xb3:
                    case 0xb4:
                    case 0xb5:
                    case 0xb6:
                    case 0xb7:
                    case 0xb8:
                    case 0xb9:
                    case 0xba: // integer arithmetic/2addr
                        write(a, arithmetic(op - 0xb0, read(a), read(b)));
                        break;
                    case 0xd0:
                    case 0xd1:
                    case 0xd2:
                    case 0xd3:
                    case 0xd4:
                    case 0xd5:
                    case 0xd6:
                    case 0xd7: {
                        // integer arithmetic/lit16
                        const literal = signed16(next());
                        const operand = read(b);
                        write(
                            a,
                            op === 0xd1 ? arithmetic(1, literal, operand) : arithmetic(op - 0xd0, operand, literal)
                        );
                        break;
                    }
                    case 0xd8:
                    case 0xd9:
                    case 0xda:
                    case 0xdb:
                    case 0xdc:
                    case 0xdd:
                    case 0xde:
                    case 0xdf:
                    case 0xe0:
                    case 0xe1:
                    case 0xe2: {
                        // integer arithmetic/lit8
                        const second = next();
                        const operand = read(second & 0xff);
                        const literal = (second << 16) >> 24;
                        write(
                            high,
                            op === 0xd9 ? arithmetic(1, literal, operand) : arithmetic(op - 0xd8, operand, literal)
                        );
                        break;
                    }
                    default:
                        throw new Error(
                            "Unsupported DEX opcode 0x" +
                                op.toString(16).padStart(2, "0") +
                                " in " +
                                method.owner +
                                "." +
                                signatureOf(method) +
                                "."
                        );
                }
            } catch (error) {
                if (error instanceof SuspendedWorker) {
                    requireFormat(
                        ((op >= 0x6e && op <= 0x72) || (op >= 0x74 && op <= 0x78)) && !method.name.startsWith("<"),
                        "Invalid Android worker suspension point."
                    );
                    error.frames.push({ method, depth, registers, instruction: start });
                    throw error;
                }
                if (!(error instanceof GuestException)) throw error;
                const region = tryRegions.find(region => start >= region.address && start < region.end);
                const handler = region?.handlers.find(
                    handler => handler.type === null || this.isSubtype(error.throwable.type, handler.type)
                );
                if (!handler) throw error;
                pendingThrowable = error.throwable;
                pc = handler.address;
            }
        }
        throw new Error("A DEX method ended without a return instruction.");
    }
}
