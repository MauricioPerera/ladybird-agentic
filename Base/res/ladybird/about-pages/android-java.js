/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";
import { parseDecimal, doubleDecimal, decimalText, decimalOperation, roundDecimal } from "./android-decimal.js";
import { compilePattern, matchPattern } from "./android-regex.js";
import { isReferenceType, signatureOf } from "./android-dex.js";
import { ANDROID_SDK, AndroidXml, ResourceType } from "./android-resources.js";
import {
    MATRIX,
    PAINT,
    PATH,
    RECT,
    RECT_F,
    TEXT_PAINT,
    matrixCall,
    paintCall,
    pathCall,
    rectCall,
    rectField,
    fromDouble,
    fromFloat,
    toDouble,
    toFloat,
} from "./android-graphics.js";

export const UNHANDLED = Symbol("unhandled Java call");
const OBJECT = "Ljava/lang/Object;";
const CLASS_LOADER = "Ljava/lang/ClassLoader;";
const CLASS = "Ljava/lang/Class;";
const STRING = "Ljava/lang/String;";
const EDITABLE_TEXT = "Landroid/text/SpannableStringBuilder;";
const KEY_LISTENER = "Landroid/text/method/KeyListener;";
const TEXT_KEY_LISTENER = "Landroid/text/method/TextKeyListener;";
const EDITABLE_FACTORY = "Landroid/text/Editable$Factory;";
const EDITABLE = "Landroid/text/Editable;";
const STRING_BUILDER = "Ljava/lang/StringBuilder;";
const ABSTRACT_STRING_BUILDER = "Ljava/lang/AbstractStringBuilder;";
const ENUM = "Ljava/lang/Enum;";
const PORTER_DUFF_FILTER = "Landroid/graphics/PorterDuffColorFilter;";
const COLOR_FILTER = "Landroid/graphics/ColorFilter;";
const PORTER_DUFF_MODE = "Landroid/graphics/PorterDuff$Mode;";
const TIME_UNIT = "Ljava/util/concurrent/TimeUnit;";
const ROUNDING_MODE = "Ljava/math/RoundingMode;";
const NATIVE_ENUMS = new Map([
    [ROUNDING_MODE, ["UP", "DOWN", "CEILING", "FLOOR", "HALF_UP", "HALF_DOWN", "HALF_EVEN", "UNNECESSARY"]],
    [TIME_UNIT, ["NANOSECONDS", "MICROSECONDS", "MILLISECONDS", "SECONDS", "MINUTES", "HOURS", "DAYS"]],
    ["Landroid/graphics/Paint$Cap;", ["BUTT", "ROUND", "SQUARE"]],
    ["Landroid/graphics/Paint$Join;", ["MITER", "ROUND", "BEVEL"]],
    ["Landroid/graphics/Paint$Style;", ["FILL", "STROKE", "FILL_AND_STROKE"]],
    ["Landroid/graphics/Paint$Align;", ["LEFT", "CENTER", "RIGHT"]],
    ["Landroid/graphics/Path$FillType;", ["WINDING", "EVEN_ODD", "INVERSE_WINDING", "INVERSE_EVEN_ODD"]],
    ["Landroid/graphics/Path$Direction;", ["CW", "CCW"]],
]);
const ABSTRACT_COLLECTION = "Ljava/util/AbstractCollection;";
const ABSTRACT_LIST = "Ljava/util/AbstractList;";
const ABSTRACT_MAP = "Ljava/util/AbstractMap;";
const ABSTRACT_SET = "Ljava/util/AbstractSet;";
const ARRAY_DEQUE = "Ljava/util/ArrayDeque;";
const ARRAY_VIEW = "Ljava/util/Arrays$ArrayList;";
const ARRAY_LIST = "Ljava/util/ArrayList;";
const LIST_ITERATOR = "Ljava/util/ArrayList$Itr;";
const SET_ITERATOR = "Ljava/util/HashMap$KeyIterator;";
const SNAPSHOT_ITERATOR = "Ljava/util/concurrent/CopyOnWriteArrayList$COWIterator;";
const COPY_ON_WRITE_LIST = "Ljava/util/concurrent/CopyOnWriteArrayList;";
const MAP_VALUES = "Ljava/util/HashMap$Values;";
const MAP_ENTRIES = "Ljava/util/HashMap$EntrySet;";
const MAP_ENTRY = "Ljava/util/HashMap$Node;";
const LINKED_HASH_MAP = "Ljava/util/LinkedHashMap;";
const IDENTITY_MAP = "Ljava/util/IdentityHashMap;";
const HASH_MAP = "Ljava/util/HashMap;";
const COPY_ON_WRITE_SET = "Ljava/util/concurrent/CopyOnWriteArraySet;";
const LINKED_HASH_SET = "Ljava/util/LinkedHashSet;";
const SET_FROM_MAP = "Ljava/util/Collections$SetFromMap;";
const SINGLETON_SET = "Ljava/util/Collections$SingletonSet;";
const HASH_SET = "Ljava/util/HashSet;";
const CONCURRENT_MAP = "Ljava/util/concurrent/ConcurrentHashMap;";
const WEAK_MAP_KEYS = "Ljava/util/WeakHashMap$KeySet;";
const WEAK_HASH_MAP = "Ljava/util/WeakHashMap;";
const ATOMIC_REFERENCE_ARRAY = "Ljava/util/concurrent/atomic/AtomicReferenceArray;";
const ATOMIC_REFERENCE = "Ljava/util/concurrent/atomic/AtomicReference;";
const ATOMIC_INTEGER = "Ljava/util/concurrent/atomic/AtomicInteger;";
const ATOMIC_LONG_UPDATER = "Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;";
const ATOMIC_INT_UPDATER = "Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;";
const ATOMIC_UPDATER = "Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;";
const WEAK_REFERENCE = "Ljava/lang/ref/WeakReference;";
const REFERENCE = "Ljava/lang/ref/Reference;";
const UUID = "Ljava/util/UUID;";
const READER = "Ljava/io/Reader;";
const STRING_READER = "Ljava/io/StringReader;";
const WRITER = "Ljava/io/Writer;";
const STRING_WRITER = "Ljava/io/StringWriter;";
const PRINT_STREAM = "Ljava/io/PrintStream;";
const PATTERN = "Ljava/util/regex/Pattern;";
const MATCHER = "Ljava/util/regex/Matcher;";
const DECIMAL_SYMBOLS = "Ljava/text/DecimalFormatSymbols;";
const THREAD_LOCAL = "Ljava/lang/ThreadLocal;";
const LOCK_SUPPORT = "Ljava/util/concurrent/locks/LockSupport;";
const THREAD = "Ljava/lang/Thread;";
const RANDOM = "Ljava/util/Random;";
const THREAD_RANDOM = "Ljava/util/concurrent/ThreadLocalRandom;";
const PREFERENCES = "Landroid/app/SharedPreferencesImpl;";
const PREFERENCES_EDITOR = "Landroid/app/SharedPreferencesImpl$EditorImpl;";
const REMOVE_PREFERENCE = Symbol("remove Android preference");
const LOOPER = "Landroid/os/Looper;";
const INTENT = "Landroid/content/Intent;";
const COMPONENT = "Landroid/content/ComponentName;";
const OBSERVABLE = "Landroid/database/Observable;";
const PACKAGE_MANAGER = "Landroid/content/pm/PackageManager;";
const ACTIVITY_INFO = "Landroid/content/pm/ActivityInfo;";
const PACKAGE_ITEM_INFO = "Landroid/content/pm/PackageItemInfo;";
const COMPONENT_INFO = "Landroid/content/pm/ComponentInfo;";
const PACKAGE_NOT_FOUND = "Landroid/content/pm/PackageManager$NameNotFoundException;";
const RESOURCES = "Landroid/content/res/Resources;";
const THEME = "Landroid/content/res/Resources$Theme;";
const COLOR_STATE_LIST = "Landroid/content/res/ColorStateList;";
const TYPEFACE = "Landroid/graphics/Typeface;";
const DISPLAY_METRICS = "Landroid/util/DisplayMetrics;";
const SCROLLER = "Landroid/widget/OverScroller;";
const INTERPOLATOR = "Landroid/view/animation/Interpolator;";
const TIME_INTERPOLATOR = "Landroid/animation/TimeInterpolator;";
const ACCESSIBILITY_MANAGER = "Landroid/view/accessibility/AccessibilityManager;";
const ACCESSIBILITY_DELEGATE = "Landroid/view/View$AccessibilityDelegate;";
const GESTURE_DETECTOR = "Landroid/view/GestureDetector;";
const SIMPLE_GESTURE_LISTENER = "Landroid/view/GestureDetector$SimpleOnGestureListener;";
const VIEW_CONFIGURATION = "Landroid/view/ViewConfiguration;";
const TYPED_VALUE = "Landroid/util/TypedValue;";
const XML_PARSER = "Landroid/content/res/XmlResourceParser;";
const PULL_PARSER = "Lorg/xmlpull/v1/XmlPullParser;";
const ATTRIBUTE_SET = "Landroid/util/AttributeSet;";
const TYPED_ARRAY = "Landroid/content/res/TypedArray;";
const DRAWABLE_STATE = "Landroid/graphics/drawable/Drawable$ConstantState;";
const DRAWABLE = "Landroid/graphics/drawable/Drawable;";
const COLOR_DRAWABLE = "Landroid/graphics/drawable/ColorDrawable;";
const RESOURCE_NOT_FOUND = "Landroid/content/res/Resources$NotFoundException;";
const CONFIGURATION = "Landroid/content/res/Configuration;";
const SPARSE_ARRAYS = new Map([
    ["Landroid/util/SparseArray;", "Ljava/lang/Object;"],
    ["Landroid/util/SparseIntArray;", "I"],
    ["Landroid/util/SparseBooleanArray;", "Z"],
]);
const LOCALE = "Ljava/util/Locale;";
const configurationFields = new Map([
    ["fontScale", "F"],
    ["uiMode", "I"],
    ["orientation", "I"],
    ["densityDpi", "I"],
    ["locale", LOCALE],
    ["screenLayout", "I"],
    ["screenWidthDp", "I"],
    ["screenHeightDp", "I"],
    ["smallestScreenWidthDp", "I"],
]);
const INFLATER = "Landroid/view/LayoutInflater;";
const FRAGMENT = "Landroid/app/Fragment;";
const FRAGMENT_MANAGER = "Landroid/app/FragmentManager;";
const FRAGMENT_TRANSACTION = "Landroid/app/FragmentTransaction;";
const LAYOUT_TRANSITION = "Landroid/animation/LayoutTransition;";
const WINDOW_INSETS = "Landroid/view/WindowInsets;";
const WINDOW = "Landroid/view/Window;";
const INFLATER_FACTORY = "Landroid/view/LayoutInflater$Factory;";
const INFLATER_FACTORY2 = "Landroid/view/LayoutInflater$Factory2;";
const BUNDLE = "Landroid/os/Bundle;";
const HANDLER = "Landroid/os/Handler;";
const THROWABLE = "Ljava/lang/Throwable;";
const EXCEPTION = "Ljava/lang/Exception;";
const REFLECTIVE_EXCEPTION = "Ljava/lang/ReflectiveOperationException;";
const JAVA_CONSTRUCTOR = "Ljava/lang/reflect/Constructor;";
const ACCESSIBLE_OBJECT = "Ljava/lang/reflect/AccessibleObject;";
const GUEST_ALLOCATOR = "Lsun/misc/Unsafe;";
const JAVA_METHOD = "Ljava/lang/reflect/Method;";
const JAVA_FIELD = "Ljava/lang/reflect/Field;";
const NO_SUCH_FIELD = "Ljava/lang/NoSuchFieldException;";
const NO_SUCH_METHOD = "Ljava/lang/NoSuchMethodException;";
const CLASS_NOT_FOUND = "Ljava/lang/ClassNotFoundException;";
const INSTANTIATION_EXCEPTION = "Ljava/lang/InstantiationException;";
const ILLEGAL_ACCESS = "Ljava/lang/IllegalAccessException;";
const JAVA_RUNTIME = "Ljava/lang/Runtime;";
const RUNTIME_EXCEPTION = "Ljava/lang/RuntimeException;";
const NUMBER_FORMAT_EXCEPTION = "Ljava/lang/NumberFormatException;";
const NULL_POINTER_EXCEPTION = "Ljava/lang/NullPointerException;";
const ILLEGAL_STATE_EXCEPTION = "Ljava/lang/IllegalStateException;";
const BASE_BUNDLE = "Landroid/os/BaseBundle;";
const UNMODIFIABLE_LIST = "Ljava/util/Collections$UnmodifiableList;";
const UNMODIFIABLE_MAP = "Ljava/util/Collections$UnmodifiableMap;";
const SYNCHRONIZED_MAP = "Ljava/util/Collections$SynchronizedMap;";
const BIG_INTEGER = "Ljava/math/BigInteger;";
const MATH_CONTEXT = "Ljava/math/MathContext;";
const DECIMAL = "Ljava/math/BigDecimal;";
const BOOLEAN = "Ljava/lang/Boolean;";
const FLOAT = "Ljava/lang/Float;";
const DOUBLE = "Ljava/lang/Double;";
const LONG = "Ljava/lang/Long;";
const INTEGER = "Ljava/lang/Integer;";
const EXECUTOR_SERVICE = "Ljava/util/concurrent/ExecutorService;";
const THREAD_POOL = "Ljava/util/concurrent/ThreadPoolExecutor;";
const MAX_COLLECTION_SIZE = 4096;
const primitiveNames = {
    I: "int",
    Z: "boolean",
    B: "byte",
    C: "char",
    S: "short",
    J: "long",
    V: "void",
    F: "float",
    D: "double",
};

const allocatable = [
    OBJECT,
    STRING,
    STRING_READER,
    STRING_WRITER,
    DECIMAL,
    BIG_INTEGER,
    MATH_CONTEXT,
    TEXT_PAINT,
    THREAD,
    ATOMIC_REFERENCE_ARRAY,
    GESTURE_DETECTOR,
    IDENTITY_MAP,
    LAYOUT_TRANSITION,
    WINDOW_INSETS,
    ACCESSIBILITY_DELEGATE,
    PORTER_DUFF_FILTER,
    COLOR_STATE_LIST,
    ...SPARSE_ARRAYS.keys(),
    SCROLLER,
    MATRIX,
    PAINT,
    THREAD_LOCAL,
    PATH,
    RECT,
    RECT_F,
    TYPED_VALUE,
    CONFIGURATION,
    LOCALE,
    COMPONENT,
    STRING_BUILDER,
    BUNDLE,
    HANDLER,
    ARRAY_DEQUE,
    ILLEGAL_STATE_EXCEPTION,
    RUNTIME_EXCEPTION,
    EXCEPTION,
    THROWABLE,
    ARRAY_LIST,
    COPY_ON_WRITE_LIST,
    HASH_MAP,
    LINKED_HASH_MAP,
    HASH_SET,
    LINKED_HASH_SET,
    COPY_ON_WRITE_SET,
    CONCURRENT_MAP,
    WEAK_HASH_MAP,
    ATOMIC_REFERENCE,
    ATOMIC_INTEGER,
    WEAK_REFERENCE,
];
const parents = new Map([
    ...[
        CLASS,
        ENUM,
        ARRAY_DEQUE,
        ARRAY_LIST,
        COPY_ON_WRITE_LIST,
        HASH_MAP,
        LINKED_HASH_MAP,
        HASH_SET,
        LINKED_HASH_SET,
        COPY_ON_WRITE_SET,
        CONCURRENT_MAP,
        WEAK_HASH_MAP,
        ATOMIC_REFERENCE,
        ATOMIC_REFERENCE_ARRAY,
        ATOMIC_UPDATER,
        ATOMIC_LONG_UPDATER,
        ATOMIC_INT_UPDATER,
        REFERENCE,
        DECIMAL_SYMBOLS,
        THREAD,
        THREAD_LOCAL,
        LOOPER,
        BASE_BUNDLE,
        THREAD_POOL,
        BOOLEAN,
        HANDLER,
        THROWABLE,
        SYNCHRONIZED_MAP,
        UNMODIFIABLE_MAP,
        SNAPSHOT_ITERATOR,
        SET_ITERATOR,
        PREFERENCES,
        PREFERENCES_EDITOR,
        LIST_ITERATOR,
    ].map(type => [type, OBJECT]),
    [ABSTRACT_STRING_BUILDER, OBJECT],
    [EDITABLE_TEXT, OBJECT],
    [EDITABLE_FACTORY, OBJECT],
    [TEXT_KEY_LISTENER, OBJECT],
    [INFLATER, OBJECT],
    [WINDOW, OBJECT],
    [LAYOUT_TRANSITION, OBJECT],
    [WINDOW_INSETS, OBJECT],
    [ACCESSIBLE_OBJECT, OBJECT],
    [JAVA_FIELD, ACCESSIBLE_OBJECT],
    [JAVA_METHOD, ACCESSIBLE_OBJECT],
    [GUEST_ALLOCATOR, OBJECT],
    [NO_SUCH_FIELD, REFLECTIVE_EXCEPTION],
    [FRAGMENT, OBJECT],
    [FRAGMENT_MANAGER, OBJECT],
    [FRAGMENT_TRANSACTION, OBJECT],
    [RESOURCES, OBJECT],
    [THEME, OBJECT],
    [TYPED_ARRAY, OBJECT],
    [TYPED_VALUE, OBJECT],
    [DISPLAY_METRICS, OBJECT],
    [TYPEFACE, OBJECT],
    [COLOR_STATE_LIST, OBJECT],
    [VIEW_CONFIGURATION, OBJECT],
    [GESTURE_DETECTOR, OBJECT],
    [SIMPLE_GESTURE_LISTENER, OBJECT],
    [ACCESSIBILITY_MANAGER, OBJECT],
    [ACCESSIBILITY_DELEGATE, OBJECT],
    [SCROLLER, OBJECT],
    [MATRIX, OBJECT],
    [PAINT, OBJECT],
    [TEXT_PAINT, PAINT],
    ...[...SPARSE_ARRAYS.keys()].map(type => [type, OBJECT]),
    [CLASS_LOADER, OBJECT],
    [PATTERN, OBJECT],
    [PRINT_STREAM, OBJECT],
    [WRITER, OBJECT],
    [READER, OBJECT],
    [STRING_READER, READER],
    [STRING_WRITER, WRITER],
    [UUID, OBJECT],
    [MATCHER, OBJECT],
    [PATH, OBJECT],
    [RECT, OBJECT],
    [RECT_F, OBJECT],
    [XML_PARSER, OBJECT],
    [RESOURCE_NOT_FOUND, RUNTIME_EXCEPTION],
    [DRAWABLE, OBJECT],
    [DRAWABLE_STATE, OBJECT],
    [COLOR_DRAWABLE, DRAWABLE],
    [COMPONENT, OBJECT],
    [INTENT, OBJECT],
    [PACKAGE_MANAGER, OBJECT],
    [OBSERVABLE, OBJECT],
    [PACKAGE_ITEM_INFO, OBJECT],
    [COMPONENT_INFO, PACKAGE_ITEM_INFO],
    [ACTIVITY_INFO, COMPONENT_INFO],
    [PACKAGE_NOT_FOUND, "Landroid/util/AndroidException;"],
    ["Landroid/util/AndroidException;", EXCEPTION],
    [CONFIGURATION, OBJECT],
    [LOCALE, OBJECT],
    [STRING_BUILDER, ABSTRACT_STRING_BUILDER],
    [ABSTRACT_COLLECTION, OBJECT],
    [RANDOM, OBJECT],
    [THREAD_RANDOM, RANDOM],
    [ABSTRACT_LIST, ABSTRACT_COLLECTION],
    [ABSTRACT_MAP, OBJECT],
    [ABSTRACT_SET, ABSTRACT_COLLECTION],
    [ARRAY_LIST, ABSTRACT_LIST],
    [UNMODIFIABLE_LIST, ABSTRACT_LIST],
    [ARRAY_VIEW, ABSTRACT_LIST],
    [ARRAY_DEQUE, ABSTRACT_COLLECTION],
    [HASH_MAP, ABSTRACT_MAP],
    [WEAK_MAP_KEYS, ABSTRACT_SET],
    [IDENTITY_MAP, ABSTRACT_MAP],
    [CONCURRENT_MAP, ABSTRACT_MAP],
    [LINKED_HASH_MAP, HASH_MAP],
    [MAP_VALUES, ABSTRACT_COLLECTION],
    [MAP_ENTRIES, ABSTRACT_SET],
    [MAP_ENTRY, OBJECT],
    [WEAK_HASH_MAP, ABSTRACT_MAP],
    [HASH_SET, ABSTRACT_SET],
    [SINGLETON_SET, ABSTRACT_SET],
    [SET_FROM_MAP, ABSTRACT_SET],
    [LINKED_HASH_SET, HASH_SET],
    [COPY_ON_WRITE_SET, ABSTRACT_SET],
    [BUNDLE, BASE_BUNDLE],
    [EXCEPTION, THROWABLE],
    [REFLECTIVE_EXCEPTION, EXCEPTION],
    [CLASS_NOT_FOUND, REFLECTIVE_EXCEPTION],
    [JAVA_CONSTRUCTOR, OBJECT],
    [NO_SUCH_METHOD, REFLECTIVE_EXCEPTION],
    [INSTANTIATION_EXCEPTION, REFLECTIVE_EXCEPTION],
    [ILLEGAL_ACCESS, REFLECTIVE_EXCEPTION],
    [RUNTIME_EXCEPTION, EXCEPTION],
    [JAVA_RUNTIME, OBJECT],
    [LONG, "Ljava/lang/Number;"],
    [DECIMAL, "Ljava/lang/Number;"],
    [BIG_INTEGER, "Ljava/lang/Number;"],
    [MATH_CONTEXT, OBJECT],
    ["Ljava/lang/ArithmeticException;", RUNTIME_EXCEPTION],
    [FLOAT, "Ljava/lang/Number;"],
    [DOUBLE, "Ljava/lang/Number;"],
    ["Ljava/lang/IllegalArgumentException;", RUNTIME_EXCEPTION],
    [NUMBER_FORMAT_EXCEPTION, "Ljava/lang/IllegalArgumentException;"],
    [NULL_POINTER_EXCEPTION, RUNTIME_EXCEPTION],
    ["Ljava/lang/ClassCastException;", RUNTIME_EXCEPTION],
    [ILLEGAL_STATE_EXCEPTION, RUNTIME_EXCEPTION],
    [ATOMIC_INTEGER, "Ljava/lang/Number;"],
    [DECIMAL, "Ljava/lang/Number;"],
    [PORTER_DUFF_MODE, ENUM],
    [COLOR_FILTER, OBJECT],
    [PORTER_DUFF_FILTER, COLOR_FILTER],
    ...[...NATIVE_ENUMS.keys()].map(type => [type, ENUM]),
    [WEAK_REFERENCE, REFERENCE],
    ["Ljava/util/concurrent/ConcurrentHashMap;", OBJECT],
]);
const interfaces = new Map([
    [READER, ["Ljava/io/Closeable;", "Ljava/lang/Readable;"]],
    [
        CLASS,
        [
            "Ljava/lang/reflect/Type;",
            "Ljava/lang/reflect/GenericDeclaration;",
            "Ljava/lang/reflect/AnnotatedElement;",
            "Ljava/io/Serializable;",
        ],
    ],
    ["Ljava/lang/reflect/GenericDeclaration;", ["Ljava/lang/reflect/AnnotatedElement;"]],
    ["Ljava/lang/reflect/ParameterizedType;", ["Ljava/lang/reflect/Type;"]],
    ["Ljava/lang/reflect/GenericArrayType;", ["Ljava/lang/reflect/Type;"]],
    ["Ljava/lang/reflect/TypeVariable;", ["Ljava/lang/reflect/Type;", "Ljava/lang/reflect/AnnotatedElement;"]],
    ["Ljava/lang/reflect/WildcardType;", ["Ljava/lang/reflect/Type;"]],
    [JAVA_FIELD, ["Ljava/lang/reflect/Member;"]],
    [JAVA_METHOD, ["Ljava/lang/reflect/Member;"]],
    [ACCESSIBLE_OBJECT, ["Ljava/lang/reflect/AnnotatedElement;"]],
    [WRITER, ["Ljava/lang/Appendable;", "Ljava/io/Closeable;", "Ljava/io/Flushable;"]],
    [DECIMAL, ["Ljava/lang/Comparable;"]],
    [BIG_INTEGER, ["Ljava/lang/Comparable;"]],
    [STRING_BUILDER, ["Ljava/lang/CharSequence;", "Ljava/lang/Appendable;"]],
    ["Ljava/util/ListIterator;", ["Ljava/util/Iterator;"]],
    ["Ljava/util/Set;", ["Ljava/util/Collection;"]],
    ["Ljava/util/List;", ["Ljava/util/Collection;"]],
    ["Ljava/util/Collection;", ["Ljava/lang/Iterable;"]],
    [THREAD, ["Ljava/lang/Runnable;"]],
    [
        SIMPLE_GESTURE_LISTENER,
        ["Landroid/view/GestureDetector$OnGestureListener;", "Landroid/view/GestureDetector$OnDoubleTapListener;"],
    ],
    [TEXT_KEY_LISTENER, [KEY_LISTENER]],
    [
        EDITABLE_TEXT,
        [
            EDITABLE,
            "Landroid/text/Spannable;",
            "Landroid/text/Spanned;",
            "Ljava/lang/CharSequence;",
            "Ljava/lang/Appendable;",
        ],
    ],
    [XML_PARSER, [PULL_PARSER, ATTRIBUTE_SET]],
    [INFLATER_FACTORY2, [INFLATER_FACTORY]],
    [BUNDLE, ["Landroid/os/Parcelable;"]],
    [MAP_ENTRY, ["Ljava/util/Map$Entry;"]],
    [ABSTRACT_STRING_BUILDER, ["Ljava/lang/CharSequence;"]],
    [PREFERENCES, ["Landroid/content/SharedPreferences;"]],
    [PREFERENCES_EDITOR, ["Landroid/content/SharedPreferences$Editor;"]],
    [SYNCHRONIZED_MAP, ["Ljava/util/Map;"]],
    [UNMODIFIABLE_MAP, ["Ljava/util/Map;"]],
    [SNAPSHOT_ITERATOR, ["Ljava/util/Iterator;"]],
    [SET_ITERATOR, ["Ljava/util/Iterator;"]],
    [INTERPOLATOR, [TIME_INTERPOLATOR]],
    [LIST_ITERATOR, ["Ljava/util/Iterator;"]],
    [THREAD_POOL, [EXECUTOR_SERVICE]],
    [EXECUTOR_SERVICE, ["Ljava/util/concurrent/Executor;"]],
    [ENUM, ["Ljava/lang/Comparable;"]],
    [DECIMAL, ["Ljava/lang/Comparable;"]],
    [ARRAY_LIST, ["Ljava/util/List;"]],
    [UNMODIFIABLE_LIST, ["Ljava/util/List;"]],
    [ABSTRACT_LIST, ["Ljava/util/List;"]],
    [ABSTRACT_COLLECTION, ["Ljava/util/Collection;"]],
    [ABSTRACT_MAP, ["Ljava/util/Map;"]],
    [ABSTRACT_SET, ["Ljava/util/Set;"]],
    [ARRAY_DEQUE, ["Ljava/util/Deque;"]],
    ["Ljava/util/Deque;", ["Ljava/util/Queue;"]],
    ["Ljava/util/Queue;", ["Ljava/util/Collection;"]],
    [COPY_ON_WRITE_LIST, ["Ljava/util/List;"]],
    [HASH_MAP, ["Ljava/util/Map;"]],
    [WEAK_MAP_KEYS, ["Ljava/util/Set;"]],
    [IDENTITY_MAP, ["Ljava/util/Map;"]],
    [CONCURRENT_MAP, ["Ljava/util/concurrent/ConcurrentMap;", "Ljava/util/Map;"]],
    [WEAK_HASH_MAP, ["Ljava/util/Map;"]],
    [HASH_SET, ["Ljava/util/Set;"]],
    [SINGLETON_SET, ["Ljava/util/Set;"]],
    [SET_FROM_MAP, ["Ljava/util/Set;"]],
    [COPY_ON_WRITE_SET, ["Ljava/util/Set;"]],
    ["Ljava/util/List;", ["Ljava/util/Collection;"]],
    ["Ljava/util/Set;", ["Ljava/util/Collection;"]],
    ["Ljava/util/Collection;", ["Ljava/lang/Iterable;"]],
]);

function javaTrim(text) {
    return text.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
}

function parseJavaFloat(text) {
    const input = javaTrim(text);
    if (/^[+-]?(NaN|Infinity)$/.test(input)) return { value: Number(input) };
    if (/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?[fFdD]?$/.test(input))
        return { value: Number(input.replace(/[fFdD]$/, "")) };
    const hex = /^([+-]?)0[xX]([0-9a-fA-F]*)\.?([0-9a-fA-F]*)[pP]([+-]?[0-9]+)[fFdD]?$/.exec(input);
    if (!hex || !(hex[2] || hex[3])) return null;
    const digits = (hex[2] + hex[3]).replace(/^0+/, "");
    if (!digits) return { value: hex[1] === "-" ? -0 : 0 };
    const prefix = digits.slice(0, 16);
    const exponent = Number(hex[4]) + 4 * (digits.length - prefix.length - hex[3].length);
    return { value: (hex[1] === "-" ? -1 : 1) * Number.parseInt(prefix, 16) * 2 ** exponent };
}

function complexValue(data) {
    const divisors = [1, 128, 32768, 8388608];
    return (data >> 8) / divisors[(data >>> 4) & 3];
}

export function dimensionPixels(data) {
    const unit = data & 0xf;
    const factors = [1, 1, 1, 160 / 72, 160, 160 / 25.4];
    requireFormat(unit < factors.length, "Unsupported Android dimension unit.");
    return complexValue(data) * factors[unit];
}

function dimensionPixelSize(pixels) {
    const size = Math.trunc(pixels + (pixels < 0 ? -0.5 : 0.5));
    return (size || Math.sign(pixels)) | 0;
}

function sameReference(left, right) {
    requireFormat(
        typeof left !== "string" || typeof right !== "string",
        "Java non-interned string identity is unsupported."
    );
    return left === right;
}

export class JavaRuntime {
    constructor(machine) {
        this.machine = machine;
        this.slots = new WeakMap();
        this.classLoader = this.make(CLASS_LOADER, null);
        this.typefaces = new Map();
        this.editableFactory = this.make(EDITABLE_FACTORY, null);
        this.emptyList = this.make(UNMODIFIABLE_LIST, []);
        this.emptyMap = this.make(UNMODIFIABLE_MAP, new Map());
        this.thread = this.make(THREAD, { name: "main", started: true, finished: false, interrupted: false });
        this.currentThread = this.thread;
        this.workers = new Set();
        this.workerTurns = 0;
        this.runtime = this.make(JAVA_RUNTIME, null);
        this.random = this.make(THREAD_RANDOM, null);
        this.looper = this.make(LOOPER, null);
        this.symbols = this.make(DECIMAL_SYMBOLS, null);
        this.trueValue = this.make(BOOLEAN, 1);
        this.falseValue = this.make(BOOLEAN, 0);
        this.integerCache = new Map();
        this.preferenceFiles = new Map();
        this.inflaters = new WeakMap();
        this.windows = new WeakMap();
        this.viewportInsets = this.make(WINDOW_INSETS, { edges: [0, 0, 0, 0], consumed: false });
        this.consumedInsets = this.make(WINDOW_INSETS, { edges: [0, 0, 0, 0], consumed: true });
        this.uiQueue = [];
        this.logs = [];
        this.stdout = this.make(PRINT_STREAM, "stdout");
        this.stderr = this.make(PRINT_STREAM, "stderr");
        this.drawableStates = new WeakMap();
        this.annotationValues = new WeakMap();
        this.guestAllocator = this.make(GUEST_ALLOCATOR, null);
        this.drawableLevels = new WeakMap();
        this.themes = new WeakMap();
        this.resourceXml = new Map();
        this.locales = new Map();
        this.defaultLocale = this.locale(globalThis.navigator?.language ?? "en-US");
        this.packageManager = this.make(PACKAGE_MANAGER, null);
        const dark = typeof globalThis.matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
        const width = globalThis.innerWidth ?? 800;
        const height = globalThis.innerHeight ?? 600;
        this.resourceConfiguration = {
            orientation: width > height ? 2 : 1,
            night: dark ? 0x20 : 0x10,
            width,
            height,
            smallestWidth: Math.min(width, height),
        };
        this.displayMetrics = this.make(
            DISPLAY_METRICS,
            new Map([
                ["widthPixels", width | 0],
                ["heightPixels", height | 0],
                ["densityDpi", 160],
                ["density", toFloat(1)],
                ["scaledDensity", toFloat(1)],
                ["xdpi", toFloat(160)],
                ["ydpi", toFloat(160)],
            ])
        );
        this.accessibilityManager = this.make(ACCESSIBILITY_MANAGER, null);
        this.viewConfiguration = this.make(VIEW_CONFIGURATION, null);
        this.resources = this.make(
            RESOURCES,
            this.make(
                CONFIGURATION,
                new Map([
                    ["fontScale", 0x3f800000],
                    ["locale", this.defaultLocale],
                    ["uiMode", (dark ? 0x20 : 0x10) | 1],
                    ["orientation", width > height ? 2 : 1],
                    ["densityDpi", 160],
                    ["screenWidthDp", width],
                    ["screenHeightDp", height],
                    ["smallestScreenWidthDp", Math.min(width, height)],
                    ["screenLayout", 0x42],
                ])
            )
        );
        this.identityHashes = new WeakMap();
        this.accessOrderedMaps = new WeakSet();
        this.nextIdentityHash = 1;
        this.blendModes = new Map();
        for (const [ordinal, name] of [
            "CLEAR",
            "SRC",
            "DST",
            "SRC_OVER",
            "DST_OVER",
            "SRC_IN",
            "DST_IN",
            "SRC_OUT",
            "DST_OUT",
            "SRC_ATOP",
            "DST_ATOP",
            "XOR",
            "DARKEN",
            "LIGHTEN",
            "MULTIPLY",
            "SCREEN",
            "ADD",
            "OVERLAY",
        ].entries()) {
            this.blendModes.set(name, this.make(PORTER_DUFF_MODE, { name, ordinal }));
        }
        this.nativeEnums = new Map();
        for (const [type, names] of NATIVE_ENUMS)
            this.nativeEnums.set(
                type,
                new Map(names.map((name, ordinal) => [name, this.make(type, { name, ordinal })]))
            );
        this.decimalZero = this.make(DECIMAL, { unscaled: 0n, scale: 0 });
    }

    equals(left, right, budget, depth) {
        if (left === right) return true;
        if (left === null) return false;
        if ((left.type === INTEGER || left.type === BOOLEAN) && left.type === right?.type)
            return this.slots.get(left) === this.slots.get(right);
        const method = left.type && this.machine.findMethod(left.type, "equals(Ljava/lang/Object;)Z");
        return method ? !!this.machine.execute(method, [left, right], budget, depth + 1) : false;
    }

    typeface(family, style) {
        family ||= "sans-serif";
        style &= 3;
        const key = family + ":" + style;
        if (!this.typefaces.has(key)) {
            requireFormat(this.typefaces.size < 256, "The APK exceeded the Android typeface limit.");
            this.typefaces.set(key, this.make(TYPEFACE, { family, style }));
        }
        return this.typefaces.get(key);
    }

    loadClass(name, initialize, budget, depth) {
        requireFormat(typeof name === "string", "Java class loading requires a name.");
        const internal = name.replaceAll(".", "/");
        const descriptor = internal.startsWith("[") ? internal : "L" + internal + ";";
        if (this.machine.dex.classDefinition(descriptor)) {
            if (initialize) this.machine.initialize(descriptor, budget, depth + 1);
        } else if (descriptor !== OBJECT && !this.machine.android.nativeParent(descriptor)) {
            this.machine.raiseJavaException(CLASS_NOT_FOUND, name);
        }
        return this.machine.classToken(descriptor);
    }

    textPaint(view) {
        const paint = this.make(TEXT_PAINT, undefined);
        paintCall(this, "<init>()V", [paint], UNHANDLED);
        this.slots.get(paint).view = view;
        return paint;
    }

    textKeyListener(inputType) {
        return this.make(TEXT_KEY_LISTENER, inputType);
    }

    editable(view) {
        return this.make(EDITABLE_TEXT, { view });
    }

    bindEditable(editable, view) {
        requireFormat(
            editable?.type === EDITABLE_TEXT && this.slots.has(editable),
            "Unsupported Android editable factory result."
        );
        view.text = this.textValue(editable);
        this.slots.get(editable).view = view;
        view.editable = editable;
    }

    textValue(value) {
        if (value === null) return "";
        if (typeof value === "string") return value;
        if (value?.type === STRING_BUILDER) return this.slots.get(value);
        requireFormat(value?.type === EDITABLE_TEXT && this.slots.has(value), "Unsupported Android CharSequence.");
        return this.slots.get(value).view.text;
    }

    collectionValues(collection, caller, budget, depth) {
        const contents = this.slots.get(collection);
        if (Array.isArray(contents) && [ARRAY_LIST, COPY_ON_WRITE_LIST, UNMODIFIABLE_LIST].includes(collection?.type))
            return contents.slice();
        const target = {
            owner: "Ljava/util/Collection;",
            name: "toArray",
            params: [],
            returnType: "[Ljava/lang/Object;",
        };
        const array = this.machine.invoke(0x72, caller, target, [collection], budget, depth + 1);
        const values = this.machine.arraySlots.get(array);
        requireFormat(values && values.length <= MAX_COLLECTION_SIZE, "Invalid Java input collection.");
        return values.slice();
    }

    isAnnotationValue(value) {
        return this.annotationValues.has(value);
    }

    annotation(owner, requested, field = null) {
        requireFormat(requested?.type === CLASS, "Android annotation lookup requires a class.");
        const attributes = this.machine.dex.runtimeAnnotation(owner, requested.descriptor, field);
        if (attributes === null) return null;
        const annotation = this.make(requested.descriptor, null);
        this.annotationValues.set(annotation, attributes);
        return annotation;
    }

    boxPrimitive(type, value) {
        if (type === "Z") return value ? this.trueValue : this.falseValue;
        if (type === "J" || type === "F" || type === "D")
            return this.make(type === "J" ? LONG : type === "F" ? FLOAT : DOUBLE, value);
        return this.make(INTEGER, value);
    }

    formatString(format, array, caller, budget, depth) {
        const params = this.machine.arraySlots.get(array) ?? [];
        const field = /%(?:(\d+)\$)?([-+ 0#]*)(\d*)(?:\.(\d+))?([%nsSdxXobc])/gy;
        let result = "";
        let index = 0;
        let next = 0;
        while (index < format.length) {
            const start = format.indexOf("%", index);
            if (start < 0) {
                result += format.slice(index);
                break;
            }
            result += format.slice(index, start);
            field.lastIndex = start;
            const match = field.exec(format);
            requireFormat(match, "Unsupported Java format specifier.");
            index = field.lastIndex;
            const [, position, flags, pad, digits, conversion] = match;
            const width = Number(pad) || 0;
            const precision = digits === undefined ? Infinity : Number(digits);
            requireFormat(
                width <= 4096 && (precision === Infinity || precision <= 4096),
                "Java format exceeds its field limits."
            );
            if (conversion === "%" || conversion === "n") {
                result += conversion === "%" ? "%" : "\n";
                continue;
            }
            const value = params[position ? Number(position) - 1 : next++];
            requireFormat(value !== undefined, "Missing Java format argument.");
            let text;
            let sign = "";
            if (conversion === "s" || conversion === "S") {
                if (value === null || typeof value === "string") text = value ?? "null";
                else {
                    const target = { owner: OBJECT, name: "toString", params: [], returnType: STRING };
                    text = this.machine.invoke(0x6e, caller, target, [value], budget, depth + 1) ?? "null";
                }
                text = text.slice(0, precision);
                if (conversion === "S") text = text.toLocaleUpperCase();
            } else if (conversion === "b") {
                text = value === null || (value.type === BOOLEAN && !this.slots.get(value)) ? "false" : "true";
            } else {
                requireFormat(
                    value?.type === INTEGER || value?.type === LONG,
                    "Java numeric format requires an integer."
                );
                const stored = this.slots.get(value);
                const number = BigInt(stored);
                if (conversion === "c") {
                    requireFormat(number >= 0n && number <= 0x10ffffn, "Invalid Java format code point.");
                    text = String.fromCodePoint(Number(number));
                } else if (conversion === "d") {
                    sign = number < 0n ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
                    text = (number < 0n ? -number : number).toString();
                } else {
                    const radix = conversion === "o" ? 8 : 16;
                    text = BigInt.asUintN(value.type === INTEGER ? 32 : 64, number).toString(radix);
                    if (flags.includes("#")) sign = conversion === "o" ? "0" : conversion === "x" ? "0x" : "0X";
                    if (conversion === "X") text = text.toUpperCase();
                }
            }
            const full = sign + text;
            if (flags.includes("-")) result += full.padEnd(width);
            else if (flags.includes("0")) result += sign + text.padStart(Math.max(0, width - sign.length), "0");
            else result += full.padStart(width);
            requireFormat(result.length <= 65536, "Java formatted string exceeds its size limit.");
        }
        requireFormat(result.length <= 65536, "Java formatted string exceeds its size limit.");
        return result;
    }

    className(type) {
        return primitiveNames[type] ?? (type.startsWith("L") ? type.slice(1, -1) : type).replaceAll("/", ".");
    }

    canonicalName(type, depth = 0) {
        requireFormat(depth < 64, "Invalid Java class enclosure chain.");
        if (type.startsWith("[")) {
            const component = this.canonicalName(type.slice(1), depth + 1);
            return component === null ? null : component + "[]";
        }
        const metadata = this.machine.dex.enclosure(type);
        if (metadata.name === null || metadata.local) return null;
        if (metadata.parent && metadata.name !== undefined) {
            const parent = this.canonicalName(metadata.parent, depth + 1);
            return parent === null ? null : parent + "." + metadata.name;
        }
        return this.className(type);
    }

    parent(type) {
        return parents.get(type) ?? null;
    }

    interfaces(type) {
        return interfaces.get(type) ?? [];
    }

    make(type, state) {
        const value = { type };
        this.slots.set(value, state);
        return value;
    }

    instanceField(field, receiver, isRead, readValue) {
        if (
            isRead &&
            field.owner === OBSERVABLE &&
            field.name === "mObservers" &&
            field.type === ARRAY_LIST &&
            receiver &&
            this.machine.isSubtype(receiver.type, OBSERVABLE)
        )
            return { value: this.slots.get(receiver) };
        if (field.owner === RECT || field.owner === RECT_F) return rectField(this, field, receiver, isRead, readValue);
        if ((field.owner === TYPED_VALUE || field.owner === DISPLAY_METRICS) && receiver?.type === field.owner) {
            const fields = this.slots.get(receiver);
            if (!fields?.has(field.name)) return null;
            if (isRead) return { value: fields.get(field.name) };
            fields.set(field.name, this.machine.valueForType(field.type, readValue()));
            return {};
        }
        if (isRead && receiver?.type === ACTIVITY_INFO) {
            const activity = this.slots.get(receiver);
            if (field.owner === ACTIVITY_INFO && field.name === "configChanges" && field.type === "I")
                return { value: activity.configChanges };
            if (field.owner === ACTIVITY_INFO && field.name === "parentActivityName" && field.type === STRING)
                return { value: activity.parentActivityName };
            if (
                this.machine.isSubtype(ACTIVITY_INFO, field.owner) &&
                field.name === "metaData" &&
                field.type === BUNDLE
            )
                return { value: activity.metadata };
        }
        if (field.owner !== CONFIGURATION || configurationFields.get(field.name) !== field.type) return null;
        const state = this.slots.get(receiver);
        requireFormat(
            receiver?.type === CONFIGURATION && state instanceof Map,
            "Invalid Android configuration field receiver."
        );
        if (isRead)
            return {
                value:
                    state.get(field.name) ??
                    (field.name === "fontScale" ? 0x3f800000 : field.type === LOCALE ? null : 0),
            };
        state.set(field.name, this.machine.valueForType(field.type, readValue()));
        return {};
    }

    locale(tag) {
        let canonical;
        try {
            canonical = Intl.getCanonicalLocales(tag)[0];
        } catch {
            canonical = "und";
        }
        if (!this.locales.has(canonical)) {
            requireFormat(this.locales.size < 256, "Too many Android locales.");
            this.locales.set(canonical, this.make(LOCALE, canonical));
        }
        return this.locales.get(canonical);
    }

    nextWorkerDeadline() {
        let deadline = Infinity;
        for (const worker of this.workers) deadline = Math.min(deadline, worker.readyAt);
        return deadline;
    }

    runReadyWorkers() {
        const currentTime = performance.now();
        for (const worker of [...this.workers]) {
            if (worker.readyAt > currentTime) continue;
            requireFormat(++this.workerTurns <= 1024, "The APK exceeded the Android worker scheduling limit.");
            this.currentThread = worker.thread;
            worker.readyAt = Infinity;
            try {
                this.machine.runWorker(worker);
            } finally {
                this.currentThread = this.thread;
            }
            if (worker.finished) this.workers.delete(worker);
        }
    }

    parkCurrentThread(nanos) {
        const worker = this.slots.get(this.currentThread);
        requireFormat(
            this.currentThread !== this.thread && this.workers.has(worker),
            "Only an Android worker may park."
        );
        if (worker.interrupted || worker.permit || (nanos !== null && nanos <= 0n)) {
            worker.permit = false;
            return;
        }
        worker.readyAt = nanos === null ? Infinity : performance.now() + Math.min(60000, Number(nanos) / 1000000);
        this.machine.parkWorker();
    }

    threadCall(opcode, receiver, signature, args) {
        if (
            opcode === 0x70 &&
            ["<init>()V", "<init>(Ljava/lang/Runnable;)V", "<init>(Ljava/lang/Runnable;Ljava/lang/String;)V"].includes(
                signature
            )
        ) {
            this.slots.set(receiver, {
                thread: receiver,
                runnable: args[1] ?? null,
                name: args[2] ?? "Android worker",
                priority: 5,
                daemon: false,
                started: false,
                finished: false,
                interrupted: false,
                readyAt: Infinity,
            });
            return undefined;
        }
        const info = this.slots.get(receiver);
        if (!info) return UNHANDLED;
        if (signature === "start()V") {
            const task = this.machine.findMethod(receiver.type, "run()V") ? receiver : info.runnable;
            requireFormat(
                !info.started && task && this.workers.size < 32,
                "Invalid or excessive Android worker start."
            );
            info.started = true;
            info.task = task;
            info.readyAt = performance.now();
            this.workers.add(info);
            return undefined;
        }
        if (signature === "isAlive()Z") return Number(info.started && !info.finished);
        if (signature === "setName(Ljava/lang/String;)V") {
            requireFormat(typeof args[1] === "string", "Android Thread requires a name.");
            info.name = args[1];
            return undefined;
        }
        if (signature === "getName()Ljava/lang/String;") return info.name;
        if (signature === "setDaemon(Z)V") {
            requireFormat(!info.started, "Cannot change a running Android thread's daemon status.");
            info.daemon = !!args[1];
            return undefined;
        }
        if (signature === "setPriority(I)V") {
            requireFormat(args[1] >= 1 && args[1] <= 10, "Invalid Android thread priority.");
            info.priority = args[1];
            return undefined;
        }
        if (signature === "interrupt()V") {
            info.interrupted = true;
            if (this.workers.has(info)) info.readyAt = performance.now();
            return undefined;
        }
        if (signature === "isInterrupted()Z") return Number(info.interrupted);
        return UNHANDLED;
    }

    postUi(runnable, handler = null) {
        requireFormat(
            runnable && this.machine.findMethod(runnable.type, "run()V") && this.uiQueue.length < 128,
            "Invalid or excessive Android UI callback."
        );
        this.uiQueue.push({ handler, runnable });
    }

    drainUiQueue() {
        for (let count = 0; this.uiQueue.length; ++count) {
            requireFormat(count < 128, "The APK exceeded the Android UI callback limit.");
            const { runnable } = this.uiQueue.shift();
            this.machine.run("run()V", [runnable]);
        }
    }

    fragmentManager(activity) {
        if (!this.activityFragments)
            this.activityFragments = this.make(FRAGMENT_MANAGER, { activity, fragments: new Map(), pending: [] });
        return this.activityFragments;
    }

    fragmentActivityCreated() {
        if (!this.activityFragments) return;
        for (const fragment of this.slots.get(this.activityFragments).fragments.values()) {
            const callback = "onActivityCreated(Landroid/os/Bundle;)V";
            if (this.machine.findMethod(fragment.type, callback)) this.machine.run(callback, [fragment, null]);
        }
    }

    log(tag, value, priority) {
        const message = value.slice(0, 1024);
        if (this.logs.length === 32) this.logs.shift();
        this.logs.push({ tag: tag.slice(0, 128), message, priority });
        return message.length;
    }

    launcherIntent() {
        return (this.intent ??= this.make(INTENT, {
            action: "android.intent.action.MAIN",
            component: this.activityComponent(),
            categories: new Set(["android.intent.category.LAUNCHER"]),
            extras: null,
        }));
    }

    activityComponent() {
        const android = this.machine.android;
        return this.make(COMPONENT, { packageName: android.packageName, type: android.descriptor });
    }

    activityWindow(activity) {
        if (!this.windows.has(activity))
            this.windows.set(activity, this.make(WINDOW, { callback: activity, flags: 0 }));
        return this.windows.get(activity);
    }

    layoutInflater(context) {
        requireFormat(context && typeof context === "object", "Android LayoutInflater requires a context.");
        if (!this.inflaters.has(context)) this.inflaters.set(context, this.make(INFLATER, { context, factory: null }));
        return this.inflaters.get(context);
    }

    theme(context) {
        if (!this.themes.has(context)) {
            const android = this.machine.android;
            const base = android.baseContexts.get(context);
            const id = base
                ? android.contextThemes.get(context)
                : context === android.activity
                  ? android.activityTheme
                  : android.applicationTheme;
            const values = base ? new Map(this.slots.get(this.theme(base))) : new Map();
            this.themes.set(context, this.make(THEME, android.resources.style(id, this.resourceConfiguration, values)));
        }
        return this.themes.get(context);
    }

    applyStyle(theme, id, force) {
        const selected = this.machine.android.resources.style(id >>> 0, this.resourceConfiguration);
        const attributes = this.slots.get(theme);
        for (const [attribute, value] of selected) {
            if (force || !attributes.has(attribute)) attributes.set(attribute, value);
        }
    }

    obtainStyledAttributes(theme, attributes, style = 0, element = null, defaultAttribute = 0) {
        const requested = this.machine.arraySlots.get(attributes);
        requireFormat(attributes?.type === "[I" && requested?.length <= 4096, "Invalid Android style attribute list.");
        const table = this.machine.android.resources;
        const values = new Map(this.slots.get(theme));
        const styleId = value => table.resolve(value, this.resourceConfiguration, values)?.resourceId ?? 0;
        const defaultStyle = styleId(values.get(defaultAttribute >>> 0)) || style >>> 0;
        if (defaultStyle) table.style(defaultStyle, this.resourceConfiguration, values);
        const elementStyle = styleId(element?.style);
        if (elementStyle) table.style(elementStyle, this.resourceConfiguration, values);
        for (const attribute of element?.attributes ?? []) {
            if (attribute.id) values.set(attribute.id, attribute.value);
        }
        const selected = requested.map(id => table.resolve(values.get(id >>> 0), this.resourceConfiguration, values));
        return this.make(TYPED_ARRAY, selected);
    }

    resourceValue(id, theme, resolveReferences = true) {
        const table = this.machine.android.resources;
        const value = resolveReferences
            ? table.resolve(
                  { type: ResourceType.reference, data: id >>> 0 },
                  this.resourceConfiguration,
                  this.slots.get(theme) ?? new Map()
              )
            : table.entry(id >>> 0, this.resourceConfiguration);
        if (!value || value.values || (resolveReferences && value.type === ResourceType.reference))
            this.machine.raiseJavaException(RESOURCE_NOT_FOUND, "0x" + (id >>> 0).toString(16));
        return { ...value, resourceId: value.resourceId ?? id >>> 0 };
    }

    writeTypedValue(output, value, density = 0) {
        requireFormat(output?.type === TYPED_VALUE, "Android resource lookup requires a TypedValue.");
        const fields = this.slots.get(output);
        fields.set("type", value.type);
        fields.set("data", value.data | 0);
        fields.set("density", density);
        fields.set("resourceId", value.resourceId | 0);
        fields.set("assetCookie", 1);
        const text = this.machine.android.resources.text;
        fields.set(
            "string",
            value.type === ResourceType.string ? ("text" in value ? value.text : text(value.data)) : null
        );
    }

    xmlAttributeSet(document, index) {
        return this.make(XML_PARSER, { document, index, closed: false });
    }

    inflate(resourceId, context, root, attach, budget, depth) {
        const factory = this.slots.get(this.layoutInflater(context)).factory;
        return this.machine.android.inflateLayout(resourceId, context, root, attach, factory, budget, depth);
    }

    attributeElement(parser) {
        if (parser === null) return null;
        const state = this.slots.get(parser);
        requireFormat(parser?.type === XML_PARSER && state && !state.closed, "Invalid Android AttributeSet.");
        return state.document.events[state.index].element ?? null;
    }

    xmlResource(id) {
        const android = this.machine.android;
        const value = this.resourceValue(id);
        const name = value.type === ResourceType.string ? android.resources.text(value.data) : null;
        const bytes = android.resourceFiles.get(name);
        if (!bytes) this.machine.raiseJavaException(RESOURCE_NOT_FOUND, "0x" + (id >>> 0).toString(16));
        if (!this.resourceXml.has(name)) {
            requireFormat(this.resourceXml.size < 256, "The APK opened too many compiled Android XML files.");
            this.resourceXml.set(name, new AndroidXml(bytes));
        }
        return this.resourceXml.get(name);
    }

    defaultTextColors() {
        const text = this.resourceConfiguration.night === 0x20 ? 0xffffffff : 0xff000000;
        return this.colorStateList({ type: 0x1c, data: text });
    }

    colorStateDefault(list) {
        const { states, colors } = this.slots.get(list);
        const empty = states.findIndex(item => !item.length || item[0] === 0);
        return colors[empty < 0 ? 0 : empty];
    }

    windowBackgroundColor(activity) {
        const background = this.slots.get(this.activityWindow(activity)).background;
        return this.drawableColor(background);
    }

    drawableColor(drawable) {
        return drawable?.type === COLOR_DRAWABLE ? this.slots.get(drawable) : null;
    }

    colorStateList(value, theme = null, seen = new Set()) {
        if (value && value.type >= 0x1c && value.type <= 0x1f)
            return this.make(COLOR_STATE_LIST, { states: [[]], colors: [value.data | 0] });
        requireFormat(
            value?.resourceId && seen.size < 16 && !seen.has(value.resourceId),
            "Invalid Android color resource."
        );
        seen.add(value.resourceId);
        const xml = this.xmlResource(value.resourceId).root;
        requireFormat(
            xml.name === "selector" && xml.children.length > 0 && xml.children.length <= 256,
            "Unsupported Android color selector."
        );
        const table = this.machine.android.resources;
        const attributes = this.slots.get(theme) ?? new Map();
        const states = [];
        const colors = [];
        for (const element of xml.children) {
            requireFormat(element.name === "item", "Invalid Android color selector entry.");
            const color = element.attributes.find(attribute => attribute.id === 0x010101a5); // android.R.attr.color
            const alpha = element.attributes.find(attribute => attribute.id === 0x0101031f); // android.R.attr.alpha
            const item = table.resolve(color?.value, this.resourceConfiguration, attributes);
            const base = this.colorStateDefault(this.colorStateList(item, theme, seen));
            const amount = table.resolve(alpha?.value, this.resourceConfiguration, attributes);
            const opacity = amount?.type === ResourceType.float ? fromFloat(amount.data | 0) : 1;
            const channel = Math.round(Math.min(1, Math.max(0, opacity)) * (base >>> 24));
            colors.push(((channel & 255) << 24) | (base & 0xffffff));
            states.push(
                element.attributes
                    .filter(attribute => attribute.id && attribute.value.type === ResourceType.boolean)
                    .map(attribute => (attribute.value.data ? attribute.id | 0 : -(attribute.id | 0)))
            );
        }
        seen.delete(value.resourceId);
        return this.make(COLOR_STATE_LIST, { states, colors });
    }

    drawable(value) {
        requireFormat(value && value.type >= 0x1c && value.type <= 0x1f, "Unsupported Android drawable resource.");
        return this.make(COLOR_DRAWABLE, value.data | 0);
    }

    preferences(name) {
        if (!this.preferenceFiles.has(name)) {
            requireFormat(this.preferenceFiles.size < 128, "Too many Android preference files.");
            this.preferenceFiles.set(name, this.make(PREFERENCES, new Map()));
        }
        return this.preferenceFiles.get(name);
    }

    invokePreferences(receiver, state, signature, key, value) {
        const getType = new Map([
            ["getInt(Ljava/lang/String;I)I", "I"],
            ["getBoolean(Ljava/lang/String;Z)Z", "Z"],
            ["getLong(Ljava/lang/String;J)J", "J"],
            ["getString(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;", "Ljava/lang/String;"],
        ]);
        if (receiver.type === PREFERENCES) {
            if (signature === "edit()Landroid/content/SharedPreferences$Editor;")
                return this.make(PREFERENCES_EDITOR, { target: state, changes: new Map(), clear: false });
            if (signature === "contains(Ljava/lang/String;)Z") return Number(state.has(key));
            const requestedType = getType.get(signature);
            if (requestedType) {
                const entry = state.get(key);
                requireFormat(!entry || entry.type === requestedType, "Android preference value has a different type.");
                return entry ? entry.value : value;
            }
            return UNHANDLED;
        }

        const putType = new Map([
            ["putInt(Ljava/lang/String;I)Landroid/content/SharedPreferences$Editor;", "I"],
            ["putBoolean(Ljava/lang/String;Z)Landroid/content/SharedPreferences$Editor;", "Z"],
            ["putLong(Ljava/lang/String;J)Landroid/content/SharedPreferences$Editor;", "J"],
            [
                "putString(Ljava/lang/String;Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;",
                "Ljava/lang/String;",
            ],
        ]);
        const type = putType.get(signature);
        if (type || signature === "remove(Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;") {
            requireFormat(
                state.changes.has(key) || state.changes.size < MAX_COLLECTION_SIZE,
                "Too many pending Android preferences."
            );
            state.changes.set(key, type && value !== null ? { type, value } : REMOVE_PREFERENCE);
            return receiver;
        }
        if (signature === "clear()Landroid/content/SharedPreferences$Editor;") {
            state.clear = true;
            return receiver;
        }
        if (signature === "apply()V" || signature === "commit()Z") {
            const updated = state.clear ? new Map() : new Map(state.target);
            for (const [name, entry] of state.changes) {
                if (entry === REMOVE_PREFERENCE) updated.delete(name);
                else updated.set(name, entry);
            }
            requireFormat(updated.size <= MAX_COLLECTION_SIZE, "Too many saved Android preferences.");
            state.target.clear();
            for (const [name, entry] of updated) state.target.set(name, entry);
            state.clear = false;
            state.changes.clear();
            return signature === "commit()Z" ? 1 : undefined;
        }
        return UNHANDLED;
    }

    readStaticField(field) {
        if (field.owner === PORTER_DUFF_MODE && field.type === PORTER_DUFF_MODE) return this.blendModes.get(field.name);
        if (field.owner === field.type && this.nativeEnums.has(field.owner))
            return this.nativeEnums.get(field.owner).get(field.name);
        if (field.owner === "Ljava/lang/System;" && field.type === PRINT_STREAM) {
            if (field.name === "out") return this.stdout;
            if (field.name === "err") return this.stderr;
        }
        if (field.name === "TYPE" && field.type === CLASS) {
            const wrappers = {
                "Ljava/lang/Boolean;": "Z",
                "Ljava/lang/Byte;": "B",
                "Ljava/lang/Character;": "C",
                "Ljava/lang/Short;": "S",
                "Ljava/lang/Integer;": "I",
                "Ljava/lang/Long;": "J",
                "Ljava/lang/Float;": "F",
                "Ljava/lang/Double;": "D",
                "Ljava/lang/Void;": "V",
            };
            if (Object.hasOwn(wrappers, field.owner)) return this.machine.classToken(wrappers[field.owner]);
        }
        if (field.owner === TYPEFACE && field.type === TYPEFACE) {
            const system = {
                DEFAULT: ["sans-serif", 0],
                DEFAULT_BOLD: ["sans-serif", 1],
                SANS_SERIF: ["sans-serif", 0],
                SERIF: ["serif", 0],
                MONOSPACE: ["monospace", 0],
            };
            if (Object.hasOwn(system, field.name)) return this.typeface(...system[field.name]);
        }
        if (field.owner === "Landroid/os/Build;" && field.name === "FINGERPRINT" && field.type === STRING)
            return "ladybird/about-android/browser:5.0/1/1:user/test-keys";
        if (field.owner === DECIMAL && field.type === DECIMAL) {
            if (field.name === "ZERO") return this.decimalZero;
            if (field.name === "ONE" || field.name === "TEN")
                return this.make(DECIMAL, { unscaled: field.name === "ONE" ? 1n : 10n, scale: 0 });
        }
        if (field.owner === BOOLEAN && field.type === BOOLEAN) {
            if (field.name === "TRUE") return this.trueValue;
            if (field.name === "FALSE") return this.falseValue;
        }
        if (field.owner === "Landroid/os/Build$VERSION;" && field.name === "SDK_INT" && field.type === "I")
            return ANDROID_SDK;
        return undefined;
    }

    allocate(type) {
        return allocatable.includes(type) ? this.make(type, undefined) : null;
    }

    stringValue(value) {
        return value?.type === STRING ? this.slots.get(value) : undefined;
    }

    accepts(value, type) {
        return (this.slots.has(value) || value?.type === CLASS) && this.machine.isSubtype(value.type, type);
    }

    updateField(opcode, method, signature, args, caller) {
        const { owner, name } = method;
        const reference = owner === ATOMIC_UPDATER;
        const [receiver, value, expected, update] = args;
        const dataType = owner === ATOMIC_LONG_UPDATER ? "J" : "I";
        if (opcode === 0x71 && name === "newUpdater") {
            const definition = this.machine.dex.classDefinition(receiver?.descriptor);
            const fieldType = reference ? value?.descriptor : dataType;
            const fieldName = reference ? expected : value;
            const field = definition?.instanceFields.get(fieldName + ":" + fieldType);
            requireFormat(
                field &&
                    Boolean(field.accessFlags & 0x40) &&
                    (reference ? isReferenceType(field.type) : field.type === dataType) &&
                    (field.accessFlags & 1 || caller?.owner === field.owner),
                "Invalid or inaccessible Java atomic field."
            );
            return this.make(owner, field);
        }
        const field = this.slots.get(receiver);
        if (!field) return UNHANDLED;
        requireFormat(
            this.machine.guestObjects.has(value) && this.machine.isSubtype(value.type, field.owner),
            "Invalid Java atomic field receiver."
        );
        const previous = value.fields.get(field.index) ?? (reference ? null : dataType === "J" ? 0n : 0);
        const parameter = reference ? "Ljava/lang/Object;" : dataType;
        const set = next => {
            value.fields.set(field.index, this.machine.valueForType(field.type, next));
        };
        if (signature === "get(Ljava/lang/Object;)" + parameter) return previous;
        if (
            signature === "set(Ljava/lang/Object;" + parameter + ")V" ||
            signature === "lazySet(Ljava/lang/Object;" + parameter + ")V"
        ) {
            set(expected);
            return undefined;
        }
        if (signature === "compareAndSet(Ljava/lang/Object;" + parameter + parameter + ")Z") {
            if (!(reference ? sameReference(previous, expected) : previous === expected)) return 0;
            set(update);
            return 1;
        }
        if (reference) return UNHANDLED;
        const one = dataType === "J" ? 1n : 1;
        const increments = {
            addAndGet: expected,
            getAndAdd: expected,
            incrementAndGet: one,
            getAndIncrement: one,
            decrementAndGet: -one,
            getAndDecrement: -one,
        };
        if (!Object.hasOwn(increments, name)) return UNHANDLED;
        const delta = increments[name];
        const next = dataType === "J" ? BigInt.asIntN(64, previous + delta) : (previous + delta) | 0;
        set(next);
        return name.startsWith("getAnd") ? previous : next;
    }

    scrollerCall(receiver, signature, args, caller, budget, depth) {
        if (
            signature === "<init>(Landroid/content/Context;)V" ||
            signature === "<init>(Landroid/content/Context;Landroid/view/animation/Interpolator;)V"
        ) {
            requireFormat(args[1] !== null, "An Android OverScroller requires a context.");
            this.slots.set(receiver, {
                interpolator: args[2] ?? null,
                current: [0, 0],
                start: [0, 0],
                target: [0, 0],
                startTime: 0,
                duration: 0,
                finished: true,
            });
            return undefined;
        }
        const scroll = this.slots.get(receiver);
        requireFormat(scroll, "Uninitialized Android OverScroller.");
        switch (signature) {
            case "getCurrX()I":
                return scroll.current[0];
            case "getCurrY()I":
                return scroll.current[1];
            case "getFinalX()I":
                return scroll.target[0];
            case "getFinalY()I":
                return scroll.target[1];
            case "isFinished()Z":
                return Number(scroll.finished);
            case "startScroll(IIIII)V": {
                const [, x, y, dx, dy, duration] = args;
                scroll.current = scroll.start = [x, y];
                scroll.target = [(x + dx) | 0, (y + dy) | 0];
                scroll.startTime = performance.now();
                scroll.duration = duration;
                scroll.finished = false;
                return undefined;
            }
            case "abortAnimation()V":
                scroll.current = scroll.target;
                scroll.finished = true;
                return undefined;
            case "computeScrollOffset()Z": {
                if (scroll.finished) return 0;
                const elapsed = performance.now() - scroll.startTime;
                if (elapsed >= scroll.duration) {
                    scroll.current = scroll.target;
                    scroll.finished = true;
                    return 1;
                }
                const time = elapsed / scroll.duration;
                let position;
                if (scroll.interpolator) {
                    const method = {
                        owner: TIME_INTERPOLATOR,
                        name: "getInterpolation",
                        params: ["F"],
                        returnType: "F",
                    };
                    position = fromFloat(
                        this.machine.invoke(
                            0x72,
                            caller,
                            method,
                            [scroll.interpolator, toFloat(time)],
                            budget,
                            depth + 1
                        )
                    );
                } else {
                    const viscous = progress => {
                        const x = progress * 8;
                        return x < 1 ? x - 1 + Math.exp(-x) : 1 - (1 - Math.exp(-1)) * Math.exp(1 - x);
                    };
                    position = viscous(time) / viscous(1);
                }
                scroll.current = scroll.start.map(
                    (value, axis) => Math.round(value + (scroll.target[axis] - value) * position) | 0
                );
                return 1;
            }
        }
        return UNHANDLED;
    }

    sparseArrayCall(receiver, signature, first, second) {
        const items = this.slots.get(receiver);
        const type = SPARSE_ARRAYS.get(receiver.type);
        if (signature === "<init>()V" || signature === "<init>(I)V") {
            requireFormat(first === undefined || first >= 0, "Invalid Android sparse array capacity.");
            this.slots.set(receiver, new Map());
            return undefined;
        }
        if (signature === "size()I") return items.size;
        if (signature === "clear()V") {
            items.clear();
            return undefined;
        }
        if (signature === "clone()" + receiver.type) return this.make(receiver.type, new Map(items));
        if (signature === "put(I" + type + ")V" || signature === "append(I" + type + ")V") {
            requireFormat(
                items.has(first) || items.size < MAX_COLLECTION_SIZE,
                "Android sparse array exceeds its supported size."
            );
            items.set(first, second);
            return undefined;
        }
        if (signature === "get(I)" + type || signature === "get(I" + type + ")" + type)
            return items.has(first) ? items.get(first) : (second ?? (isReferenceType(type) ? null : 0));
        if (signature === "remove(I)V" || signature === "delete(I)V") {
            items.delete(first);
            return undefined;
        }
        if (
            signature === "keyAt(I)I" ||
            signature === "valueAt(I)" + type ||
            signature === "indexOfKey(I)I" ||
            signature === "removeAt(I)V"
        ) {
            const keys = [...items.keys()].sort((left, right) => left - right);
            if (signature === "indexOfKey(I)I") {
                const position = keys.findIndex(key => key >= first);
                const index = position < 0 ? keys.length : position;
                return keys[index] === first ? index : ~index;
            }
            requireFormat(first >= 0 && first < keys.length, "Invalid Android sparse array index.");
            const key = keys[first];
            if (signature === "removeAt(I)V") {
                items.delete(key);
                return undefined;
            }
            return signature === "keyAt(I)I" ? key : items.get(key);
        }
        return UNHANDLED;
    }

    invoke(opcode, method, args, caller, budget, depth) {
        const signature = signatureOf(method);
        const { owner } = method;
        const [receiver, first, second] = args;
        if (owner === MATRIX && receiver?.type === MATRIX && this.slots.has(receiver))
            return matrixCall(this, signature, args, UNHANDLED);
        if ((owner === RECT || owner === RECT_F) && receiver?.type === owner && this.slots.has(receiver))
            return rectCall(this, signature, args, UNHANDLED);
        if (
            (owner === PAINT || owner === TEXT_PAINT) &&
            receiver?.type &&
            this.machine.isSubtype(receiver.type, PAINT) &&
            this.slots.has(receiver)
        )
            return paintCall(this, signature, args, UNHANDLED);
        if (owner === PATH && receiver?.type === PATH && this.slots.has(receiver))
            return pathCall(this, signature, args, UNHANDLED);
        if (SPARSE_ARRAYS.has(owner) && receiver?.type === owner && this.slots.has(receiver))
            return this.sparseArrayCall(receiver, signature, first, second);
        if (owner === SCROLLER && receiver?.type === SCROLLER && this.slots.has(receiver))
            return this.scrollerCall(receiver, signature, args, caller, budget, depth);
        if (opcode !== 0x71 && this.annotationValues.has(receiver)) {
            const attributes = this.annotationValues.get(receiver);
            if (signature === "annotationType()Ljava/lang/Class;") return this.machine.classToken(receiver.type);
            const entry = attributes.get(signature);
            if (entry) {
                if (entry.type === CLASS) return this.machine.classToken(entry.value);
                if (entry.type.startsWith("[")) {
                    const array = this.machine.newArray(entry.type, entry.value.length);
                    const values = this.machine.arraySlots.get(array);
                    entry.value.forEach((value, index) => {
                        values[index] = value;
                    });
                    return array;
                }
                return entry.value;
            }
            if (!method.params.length && method.returnType.startsWith("["))
                return this.machine.newArray(method.returnType, 0);
        }
        if (opcode !== 0x71 && receiver?.type && this.machine.isSubtype(receiver.type, THREAD)) {
            const result = this.threadCall(opcode, receiver, signature, args);
            if (result !== UNHANDLED) return result;
        }
        if (owner === ATOMIC_UPDATER || owner === ATOMIC_LONG_UPDATER || owner === ATOMIC_INT_UPDATER)
            return this.updateField(opcode, method, signature, args, caller);

        if (opcode === 0x71) {
            if (owner === LOCALE) {
                if (signature === "getDefault()Ljava/util/Locale;") return this.defaultLocale;
                if (signature === "forLanguageTag(Ljava/lang/String;)Ljava/util/Locale;") {
                    requireFormat(typeof receiver === "string", "Java Locale requires a language tag.");
                    return this.locale(receiver);
                }
            }
            if (owner === UUID && signature === "randomUUID()Ljava/util/UUID;") {
                const bytes = new Uint8Array(16);
                crypto.getRandomValues(bytes);
                bytes[6] = (bytes[6] & 0x0f) | 0x40;
                bytes[8] = (bytes[8] & 0x3f) | 0x80;
                const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
                return this.make(
                    UUID,
                    [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
                );
            }
            if (owner === TYPED_VALUE && signature === "applyDimension(IFLandroid/util/DisplayMetrics;)F") {
                const metrics = this.slots.get(second);
                requireFormat(
                    second?.type === DISPLAY_METRICS && metrics,
                    "Android dimension conversion requires display metrics."
                );
                const factors = [
                    1,
                    fromFloat(metrics.get("density")),
                    fromFloat(metrics.get("scaledDensity")),
                    fromFloat(metrics.get("xdpi")) / 72,
                    fromFloat(metrics.get("xdpi")),
                    fromFloat(metrics.get("xdpi")) / 25.4,
                ];
                return toFloat(fromFloat(first) * (factors[receiver] ?? 0));
            }
            if (owner === DECIMAL && signature === "valueOf(J)Ljava/math/BigDecimal;")
                return this.make(DECIMAL, { unscaled: receiver, scale: 0 });
            if (owner === DECIMAL && signature === "valueOf(D)Ljava/math/BigDecimal;") {
                const value = fromDouble(receiver);
                if (!Number.isFinite(value))
                    this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Non-finite decimal.");
                const text = String(value);
                return this.make(DECIMAL, parseDecimal(/[.e]/.test(text) ? text : text + ".0"));
            }
            if (owner === BIG_INTEGER && signature === "valueOf(J)Ljava/math/BigInteger;")
                return this.make(BIG_INTEGER, receiver);
            if (owner === STRING && signature === "format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;")
                return this.formatString(receiver, first, caller, budget, depth);
            if (
                owner === STRING &&
                signature === "format(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;"
            )
                return this.formatString(first, second, caller, budget, depth);
            if (owner === "Ljava/lang/reflect/Array;") {
                if (signature === "newInstance(Ljava/lang/Class;I)Ljava/lang/Object;") {
                    requireFormat(
                        receiver?.type === CLASS && receiver.descriptor !== "V",
                        "Invalid Java array component."
                    );
                    return this.machine.newArray("[" + receiver.descriptor, first);
                }
                if (signature === "getLength(Ljava/lang/Object;)I") return this.machine.arrayLength(receiver);
                if (
                    signature === "get(Ljava/lang/Object;I)Ljava/lang/Object;" ||
                    signature === "set(Ljava/lang/Object;ILjava/lang/Object;)V"
                ) {
                    requireFormat(this.machine.arraySlots.has(receiver), "Invalid Java reflective array.");
                    const type = receiver.type.slice(1);
                    const operation = isReferenceType(type)
                        ? "reference"
                        : type === "F"
                          ? "I"
                          : type === "D"
                            ? "J"
                            : type;
                    if (method.name === "get") {
                        const value = this.machine.arrayAccess(receiver, first, operation, null);
                        return isReferenceType(type) ? value : this.boxPrimitive(type, value);
                    }
                    this.machine.arrayAccess(receiver, first, operation, () =>
                        isReferenceType(type) ? second : this.slots.get(second)
                    );
                    return undefined;
                }
            }
            if (owner === "Ljava/lang/reflect/Modifier;" && method.params[0] === "I" && method.returnType === "Z") {
                const flags = {
                    isPublic: 1,
                    isPrivate: 2,
                    isProtected: 4,
                    isStatic: 8,
                    isFinal: 16,
                    isSynchronized: 32,
                    isVolatile: 64,
                    isTransient: 128,
                    isNative: 256,
                    isInterface: 512,
                    isAbstract: 1024,
                    isStrict: 2048,
                };
                if (Object.hasOwn(flags, method.name)) return Number(!!(receiver & flags[method.name]));
            }
            if (owner === "Ljava/util/Objects;") {
                if (
                    signature === "requireNonNull(Ljava/lang/Object;)Ljava/lang/Object;" ||
                    signature === "requireNonNull(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;"
                ) {
                    if (receiver === null) this.machine.raiseJavaException(NULL_POINTER_EXCEPTION, first ?? null);
                    return receiver;
                }
                if (signature === "equals(Ljava/lang/Object;Ljava/lang/Object;)Z")
                    return Number(this.equals(receiver, first, budget, depth));
            }
            if (owner === PATTERN && signature === "compile(Ljava/lang/String;)Ljava/util/regex/Pattern;")
                return this.make(PATTERN, compilePattern(receiver));
            if (owner === STRING && method.name === "valueOf" && method.returnType === STRING) {
                if (signature === "valueOf(I)Ljava/lang/String;" || signature === "valueOf(J)Ljava/lang/String;")
                    return String(receiver);
                if (signature === "valueOf(C)Ljava/lang/String;") return String.fromCharCode(receiver);
                if (signature === "valueOf(Z)Ljava/lang/String;") return receiver ? "true" : "false";
                if (signature === "valueOf(Ljava/lang/Object;)Ljava/lang/String;") {
                    if (receiver === null) return "null";
                    const target = { owner: OBJECT, name: "toString", params: [], returnType: STRING };
                    return this.machine.invoke(0x6e, caller, target, [receiver], budget, depth + 1);
                }
            }
            if (owner === "Ljava/lang/Math;") {
                if (
                    [
                        "log(D)D",
                        "sqrt(D)D",
                        "sin(D)D",
                        "cos(D)D",
                        "abs(D)D",
                        "ceil(D)D",
                        "floor(D)D",
                        "exp(D)D",
                        "toRadians(D)D",
                        "toDegrees(D)D",
                    ].includes(signature)
                ) {
                    const value = fromDouble(receiver);
                    if (method.name === "toRadians") return toDouble(value * (Math.PI / 180));
                    if (method.name === "toDegrees") return toDouble(value * (180 / Math.PI));
                    return toDouble(Math[method.name](value));
                }
                if (["pow(DD)D", "hypot(DD)D", "atan2(DD)D", "min(DD)D", "max(DD)D"].includes(signature))
                    return toDouble(Math[method.name](fromDouble(receiver), fromDouble(first)));
                if (signature === "min(II)I") return Math.min(receiver, first);
                if (signature === "max(II)I") return Math.max(receiver, first);
                if (signature === "abs(I)I") return Math.abs(receiver) | 0;
                if (signature === "abs(F)F") return toFloat(Math.abs(fromFloat(receiver)));
                if (signature === "min(FF)F") return toFloat(Math.min(fromFloat(receiver), fromFloat(first)));
                if (signature === "max(FF)F") return toFloat(Math.max(fromFloat(receiver), fromFloat(first)));
                if (signature === "round(F)I") {
                    const value = fromFloat(receiver);
                    return Number.isNaN(value)
                        ? 0
                        : Math.max(-2147483648, Math.min(2147483647, Math.floor(value + 0.5)));
                }
            }
            if (
                owner === INTEGER &&
                (signature === "parseInt(Ljava/lang/String;)I" || signature === "parseInt(Ljava/lang/String;I)I")
            ) {
                const radix = first ?? 10;
                const text = typeof receiver === "string" ? /^([+-]?)([0-9a-z]+)$/i.exec(receiver) : null;
                if (!text || radix < 2 || radix > 36)
                    this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java integer.");
                let result = 0;
                const negative = text[1] === "-";
                const limit = negative ? 2147483648 : 2147483647;
                for (const character of text[2]) {
                    const digit = Number.parseInt(character, 36);
                    if (digit >= radix || result > Math.floor((limit - digit) / radix))
                        this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java integer.");
                    result = result * radix + digit;
                }
                return (negative ? -result : result) | 0;
            }
            if (owner === "Ljava/lang/System;") {
                if (
                    signature === "getProperty(Ljava/lang/String;)Ljava/lang/String;" ||
                    signature === "getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;"
                ) {
                    requireFormat(typeof receiver === "string" && receiver.length > 0, "Invalid Java system property.");
                    const properties = new Map([
                        ["os.name", "Linux"],
                        ["java.vm.name", "Dalvik"],
                        ["file.encoding", "UTF-8"],
                        ["file.separator", "/"],
                        ["path.separator", ":"],
                        ["line.separator", "\n"],
                    ]);
                    return properties.get(receiver) ?? first ?? null;
                }
                if (signature === "nanoTime()J") return BigInt(Math.floor(performance.now() * 1000000));
                if (signature === "currentTimeMillis()J") return BigInt(Date.now());
            }
            if (owner === LONG) {
                if (signature === "getLong(Ljava/lang/String;J)Ljava/lang/Long;") return this.make(LONG, first);
                if (signature === "getLong(Ljava/lang/String;)Ljava/lang/Long;") return null; // The modeled system properties have no numeric values.
                if (signature === "valueOf(J)Ljava/lang/Long;") return this.make(LONG, receiver);
                if (signature === "toString(J)Ljava/lang/String;") return String(receiver);
                if (signature === "parseLong(Ljava/lang/String;)J") {
                    if (typeof receiver !== "string" || !/^[+-]?\d+$/.test(receiver))
                        this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java long.");
                    const number = BigInt(receiver);
                    if (number !== BigInt.asIntN(64, number))
                        this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java long.");
                    return number;
                }
            }
            if (owner === JAVA_RUNTIME && signature === "getRuntime()Ljava/lang/Runtime;") return this.runtime;
            if (owner === "Ljava/lang/Character;") {
                const scalar = receiver >= 0 && receiver <= 0x10ffff ? String.fromCodePoint(receiver) : "";
                if (signature === "isDigit(I)Z" || signature === "isDigit(C)Z") return Number(/^\p{Nd}$/u.test(scalar));
                if (signature === "isLetter(I)Z" || signature === "isLetter(C)Z")
                    return Number(/^\p{L}$/u.test(scalar));
                if (signature === "isWhitespace(I)Z" || signature === "isWhitespace(C)Z")
                    return Number(
                        /^[\t-\r\x1c-\x1f]$|^[\p{Zs}\p{Zl}\p{Zp}]$/u.test(scalar) &&
                            !/[\u00a0\u2007\u202f]/.test(scalar)
                    );
                if (signature === "digit(II)I" || signature === "digit(CI)I") {
                    if (first < 2 || first > 36) return -1;
                    let value = -1;
                    if (/^\p{Nd}$/u.test(scalar)) {
                        let start = receiver;
                        while (start > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) --start;
                        value = (receiver - start) % 10;
                    } else if (/^[a-z]$/i.test(scalar)) {
                        value = Number.parseInt(scalar, 36);
                    } else if (receiver >= 0xff21 && receiver <= 0xff3a) {
                        value = receiver - 0xff21 + 10;
                    } else if (receiver >= 0xff41 && receiver <= 0xff5a) {
                        value = receiver - 0xff41 + 10;
                    }
                    return value < first ? value : -1;
                }
            }
            if (owner === FLOAT && signature === "valueOf(F)Ljava/lang/Float;") return this.make(FLOAT, receiver);
            if (owner === DOUBLE && signature === "valueOf(D)Ljava/lang/Double;") return this.make(DOUBLE, receiver);
            if (owner === "Ljava/lang/Float;" && signature === "parseFloat(Ljava/lang/String;)F") {
                if (receiver === null) this.machine.raiseJavaException(NULL_POINTER_EXCEPTION, null);
                const parsed = parseJavaFloat(receiver);
                if (!parsed) this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java float.");
                return toFloat(parsed.value);
            }
            if (
                owner === "Landroid/util/Xml;" &&
                signature === "asAttributeSet(Lorg/xmlpull/v1/XmlPullParser;)Landroid/util/AttributeSet;" &&
                receiver?.type === XML_PARSER
            )
                return receiver;
            if (
                owner === "Landroid/util/Log;" &&
                ["v", "d", "i", "w", "e", "wtf"].includes(method.name) &&
                method.params[0] === STRING &&
                method.params[1] === STRING &&
                method.returnType === "I"
            ) {
                return this.log(receiver ?? "", first ?? "", method.name);
            }
            if (owner === "Landroid/text/TextUtils;") {
                if (signature === "isEmpty(Ljava/lang/CharSequence;)Z")
                    return Number(this.textValue(receiver).length === 0);
                if (signature === "equals(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Z")
                    return Number(
                        receiver === first ||
                            (receiver !== null && first !== null && this.textValue(receiver) === this.textValue(first))
                    );
            }
            if (owner === "Landroid/graphics/Color;") {
                if (signature === "alpha(I)I") return receiver >>> 24;
                if (signature === "red(I)I") return (receiver >>> 16) & 255;
                if (signature === "green(I)I") return (receiver >>> 8) & 255;
                if (signature === "blue(I)I") return receiver & 255;
                if (signature === "argb(IIII)I") return (receiver << 24) | (first << 16) | (second << 8) | args[3];
                if (signature === "rgb(III)I") return (255 << 24) | (receiver << 16) | (first << 8) | second;
            }
            if (owner === "Landroid/util/StateSet;" && signature === "trimStateSet([II)[I") {
                const source = this.machine.arraySlots.get(receiver);
                requireFormat(source && first >= 0 && first <= source.length, "Invalid Android state array size.");
                if (first === source.length) return receiver;
                const result = this.machine.newArray("[I", first);
                const output = this.machine.arraySlots.get(result);
                for (let i = 0; i < first; ++i) output[i] = source[i];
                return result;
            }
            if (owner === EDITABLE_FACTORY && signature === "getInstance()Landroid/text/Editable$Factory;")
                return this.editableFactory;
            if (owner === COLOR_STATE_LIST && signature === "valueOf(I)Landroid/content/res/ColorStateList;")
                return this.make(COLOR_STATE_LIST, { states: [[]], colors: [receiver] });
            if (owner === TYPEFACE) {
                if (signature === "create(Ljava/lang/String;I)Landroid/graphics/Typeface;")
                    return this.typeface(receiver, first);
                if (signature === "create(Landroid/graphics/Typeface;I)Landroid/graphics/Typeface;")
                    return this.typeface(this.slots.get(receiver)?.family, first);
                if (signature === "defaultFromStyle(I)Landroid/graphics/Typeface;")
                    return this.typeface(null, receiver);
            }
            if (
                owner === VIEW_CONFIGURATION &&
                signature === "get(Landroid/content/Context;)Landroid/view/ViewConfiguration;"
            )
                return this.viewConfiguration;
            if (owner === INFLATER && signature === "from(Landroid/content/Context;)Landroid/view/LayoutInflater;")
                return this.layoutInflater(receiver);
            if (owner === "Ljava/util/Collections;" && signature === "newSetFromMap(Ljava/util/Map;)Ljava/util/Set;") {
                const values = this.slots.get(receiver);
                requireFormat(values instanceof Map && values.size === 0, "Java set wrapper requires an empty map.");
                return this.make(SET_FROM_MAP, values);
            }
            if (
                owner === "Ljava/util/Collections;" &&
                signature === "singletonList(Ljava/lang/Object;)Ljava/util/List;"
            )
                return this.make(UNMODIFIABLE_LIST, [receiver]);
            if (owner === "Ljava/util/Collections;" && signature === "emptyList()Ljava/util/List;")
                return this.emptyList;
            if (owner === "Ljava/util/Collections;" && signature === "emptyMap()Ljava/util/Map;") return this.emptyMap;
            if (owner === "Ljava/util/Collections;" && signature === "singleton(Ljava/lang/Object;)Ljava/util/Set;")
                return this.make(SINGLETON_SET, receiver);
            if (
                owner === "Ljava/util/Collections;" &&
                signature === "unmodifiableList(Ljava/util/List;)Ljava/util/List;"
            ) {
                const contents = this.slots.get(receiver);
                requireFormat(Array.isArray(contents), "Unsupported Java list wrapper.");
                return this.make(UNMODIFIABLE_LIST, contents);
            }
            if (
                owner === "Ljava/util/Collections;" &&
                signature === "unmodifiableMap(Ljava/util/Map;)Ljava/util/Map;"
            ) {
                const contents = this.slots.get(receiver);
                requireFormat(contents instanceof Map, "Unsupported Java map wrapper.");
                return this.make(UNMODIFIABLE_MAP, contents);
            }
            if (
                owner === "Ljava/util/Collections;" &&
                signature === "synchronizedMap(Ljava/util/Map;)Ljava/util/Map;"
            ) {
                requireFormat(this.slots.has(receiver), "Unsupported synchronized Java map.");
                return this.make(SYNCHRONIZED_MAP, receiver);
            }
            if (owner === "Ljava/lang/System;" && signature === "arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V") {
                const [source, start, destination, finish, count] = args;
                const before = this.machine.arraySlots.get(source);
                const after = this.machine.arraySlots.get(destination);
                requireFormat(
                    before &&
                        after &&
                        start >= 0 &&
                        finish >= 0 &&
                        count >= 0 &&
                        start + count <= before.length &&
                        finish + count <= after.length,
                    "Invalid Java array copy range."
                );
                const fromType = source.type.slice(1);
                const toType = destination.type.slice(1);
                requireFormat(
                    fromType === toType || (isReferenceType(fromType) && isReferenceType(toType)),
                    "Incompatible Java array copy types."
                );
                for (const [index, value] of before.slice(start, start + count).entries())
                    after[finish + index] = this.machine.valueForType(toType, value);
                return undefined;
            }
            if (
                owner === "Ljava/util/Arrays;" &&
                [
                    "copyOf([II)[I",
                    "copyOf([Ljava/lang/Object;I)[Ljava/lang/Object;",
                    "copyOf([Ljava/lang/Object;ILjava/lang/Class;)[Ljava/lang/Object;",
                ].includes(signature)
            ) {
                const input = this.machine.arraySlots.get(receiver);
                const type = second === undefined ? receiver.type : second?.descriptor;
                requireFormat(input && type?.startsWith("["), "Java Arrays.copyOf requires an array.");
                const copy = this.machine.newArray(type, first);
                const output = this.machine.arraySlots.get(copy);
                const elementType = type.slice(1);
                for (let i = 0; i < Math.min(input.length, output.length); ++i)
                    output[i] = this.machine.valueForType(elementType, input[i]);
                return copy;
            }
            if (owner === "Ljava/util/Arrays;" && signature === "asList([Ljava/lang/Object;)Ljava/util/List;") {
                requireFormat(this.machine.arraySlots.has(receiver), "Java Arrays.asList requires a reference array.");
                return this.make(ARRAY_VIEW, receiver);
            }
            if (owner === CLASS && signature === "forName(Ljava/lang/String;)Ljava/lang/Class;")
                return this.loadClass(receiver, true, budget, depth);
            if (owner === CLASS && signature === "forName(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;")
                return this.loadClass(receiver, first, budget, depth);
            if (owner === BOOLEAN && signature === "valueOf(Z)Ljava/lang/Boolean;")
                return receiver ? this.trueValue : this.falseValue;
            if (owner === INTEGER && signature === "valueOf(I)Ljava/lang/Integer;") {
                if (receiver < -128 || receiver > 127) return this.make(INTEGER, receiver);
                if (!this.integerCache.has(receiver)) this.integerCache.set(receiver, this.make(INTEGER, receiver));
                return this.integerCache.get(receiver);
            }
            if (
                owner === "Ljava/util/concurrent/Executors;" &&
                signature ===
                    "newFixedThreadPool(ILjava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;"
            ) {
                requireFormat(receiver > 0 && first !== null, "Invalid Java executor arguments.");
                return this.make(THREAD_POOL, { size: receiver, threadFactory: first });
            }
            if (owner === "Landroid/os/SystemClock;" && signature === "uptimeMillis()J")
                return BigInt(Math.floor(performance.now()));
            if (owner === THREAD_RANDOM && signature === "current()Ljava/util/concurrent/ThreadLocalRandom;")
                return this.random;
            if (owner === THREAD) {
                if (signature === "currentThread()Ljava/lang/Thread;") return this.currentThread;
                if (signature === "interrupted()Z") {
                    const info = this.slots.get(this.currentThread);
                    const wasInterrupted = info.interrupted;
                    info.interrupted = false;
                    return Number(wasInterrupted);
                }
                if (signature === "yield()V") {
                    if (this.currentThread !== this.thread) {
                        this.slots.get(this.currentThread).readyAt = performance.now();
                        this.machine.parkWorker();
                    }
                    return undefined;
                }
            }
            if (owner === LOCK_SUPPORT) {
                if (signature === "park(Ljava/lang/Object;)V") return this.parkCurrentThread(null);
                if (signature === "parkNanos(J)V" || signature === "parkNanos(Ljava/lang/Object;J)V")
                    return this.parkCurrentThread(first ?? receiver);
                if (signature === "unpark(Ljava/lang/Thread;)V") {
                    const info = this.slots.get(receiver);
                    if (info) {
                        if (info.frames && this.workers.has(info)) info.readyAt = performance.now();
                        else info.permit = true;
                    }
                    return undefined;
                }
            }
            if (owner === LOOPER && signature === "getMainLooper()Landroid/os/Looper;") return this.looper;
            if (owner === LOOPER && signature === "myLooper()Landroid/os/Looper;")
                return this.currentThread === this.thread ? this.looper : null;
            if (owner === DECIMAL_SYMBOLS && signature === "getInstance()Ljava/text/DecimalFormatSymbols;")
                return this.symbols;
            if (owner === "Ljava/lang/String;" && signature === "valueOf(C)Ljava/lang/String;")
                return String.fromCharCode(receiver);
            return UNHANDLED;
        }

        if (owner === CLASS) {
            const type = receiver.descriptor;
            if (signature === "getName()Ljava/lang/String;") return this.className(type);
            if (signature === "getTypeName()Ljava/lang/String;") return this.className(type);
            if (signature === "isPrimitive()Z") return Number(Object.hasOwn(primitiveNames, type));
            if (signature === "isEnum()Z") return Number(this.machine.lineage(type)[1] === ENUM);
            if (signature === "isInterface()Z" || signature === "getModifiers()I") {
                const definition = this.machine.dex.classDefinition(type);
                const modifiers = definition
                    ? definition.accessFlags & 0x7e1f
                    : type.startsWith("[") || Object.hasOwn(primitiveNames, type)
                      ? 0x411
                      : this.parent(type)
                        ? 1
                        : interfaces.has(type)
                          ? 0x601
                          : 1;
                return signature === "getModifiers()I" ? modifiers : Number(!!(modifiers & 0x200));
            }
            if (
                signature === "getSuperclass()Ljava/lang/Class;" ||
                signature === "getGenericSuperclass()Ljava/lang/reflect/Type;"
            ) {
                const parent = type.startsWith("[") ? OBJECT : this.machine.lineage(type)[1];
                return parent ? this.machine.classToken(parent) : null;
            }
            if (
                signature === "getInterfaces()[Ljava/lang/Class;" ||
                signature === "getGenericInterfaces()[Ljava/lang/reflect/Type;"
            ) {
                const types =
                    this.machine.dex.classDefinition(type)?.interfaces ?? this.machine.android.nativeInterfaces(type);
                const array = this.machine.newArray(signature.slice(signature.indexOf(")") + 1), types.length);
                const slots = this.machine.arraySlots.get(array);
                for (let i = 0; i < types.length; ++i) slots[i] = this.machine.classToken(types[i]);
                return array;
            }
            if (signature === "getComponentType()Ljava/lang/Class;")
                return type.startsWith("[") ? this.machine.classToken(type.slice(1)) : null;
            if (signature === "getCanonicalName()Ljava/lang/String;") return this.canonicalName(type);
            if (signature === "isAnonymousClass()Z") return Number(this.machine.dex.enclosure(type).name === null);
            if (signature === "isLocalClass()Z") {
                const metadata = this.machine.dex.enclosure(type);
                return Number(metadata.local && typeof metadata.name === "string");
            }
            if (signature === "isArray()Z") return Number(type.startsWith("["));
            if (signature === "cast(Ljava/lang/Object;)Ljava/lang/Object;") {
                if (!this.machine.acceptsReference(first, type))
                    this.machine.raiseJavaException("Ljava/lang/ClassCastException;", this.className(type));
                return first;
            }
            if (signature === "isInstance(Ljava/lang/Object;)Z")
                return Number(first !== null && this.machine.acceptsReference(first, type));
            if (signature === "getClassLoader()Ljava/lang/ClassLoader;")
                return this.machine.dex.classDefinition(type) ? this.classLoader : null;
            if (signature === "asSubclass(Ljava/lang/Class;)Ljava/lang/Class;") {
                requireFormat(first?.type === CLASS, "Java Class.asSubclass requires a class.");
                if (!this.machine.isSubtype(type, first.descriptor))
                    this.machine.raiseJavaException("Ljava/lang/ClassCastException;", this.className(type));
                return receiver;
            }
            if (signature === "isAssignableFrom(Ljava/lang/Class;)Z") {
                requireFormat(first?.type === CLASS, "Java Class.isAssignableFrom requires a class.");
                return Number(this.machine.isSubtype(first.descriptor, type));
            }
            if (
                signature === "getAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;" ||
                signature === "getDeclaredAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;"
            )
                return this.annotation(type, first);
            if (signature === "isAnnotationPresent(Ljava/lang/Class;)Z")
                return Number(this.annotation(type, first) !== null);
            if (signature === "getDeclaredFields()[Ljava/lang/reflect/Field;") {
                const definition = this.machine.dex.classDefinition(type);
                const fields = definition
                    ? [...definition.staticFields.values(), ...definition.instanceFields.values()]
                    : [];
                const array = this.machine.newArray("[Ljava/lang/reflect/Field;", fields.length);
                const slots = this.machine.arraySlots.get(array);
                fields.forEach((field, index) => {
                    slots[index] = this.make(JAVA_FIELD, { field, accessible: !!(field.accessFlags & 1) });
                });
                return array;
            }
            if (signature === "getDeclaredField(Ljava/lang/String;)Ljava/lang/reflect/Field;") {
                if (type === GUEST_ALLOCATOR && first === "theUnsafe")
                    return this.make(JAVA_FIELD, { value: this.guestAllocator, accessible: false });
                if (type === WINDOW_INSETS && first === "CONSUMED")
                    return this.make(JAVA_FIELD, { value: this.consumedInsets, accessible: true });
                const definition = this.machine.dex.classDefinition(type);
                const field =
                    definition &&
                    [...definition.staticFields.values(), ...definition.instanceFields.values()].find(
                        field => field.name === first
                    );
                if (field) return this.make(JAVA_FIELD, { field, accessible: !!(field.accessFlags & 1) });
                this.machine.raiseJavaException(NO_SUCH_FIELD, first);
            }
            if (
                signature === "getDeclaredMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;" ||
                signature === "getMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;"
            ) {
                const params = this.machine.arraySlots.get(second) ?? [];
                requireFormat(
                    params.every(value => value?.type === CLASS),
                    "Invalid Java method parameter types."
                );
                const requested = first + "(" + params.map(item => item.descriptor).join("") + ")";
                if (type === GUEST_ALLOCATOR && requested === "allocateInstance(Ljava/lang/Class;)")
                    return this.make(JAVA_METHOD, { guestAllocate: true });
                const declared = method.name === "getDeclaredMethod";
                const owners = declared ? [type] : this.machine.lineage(type);
                for (const candidateOwner of owners) {
                    for (const candidate of this.machine.dex.classDefinition(candidateOwner)?.methods.values() ?? []) {
                        if (signatureOf(candidate).startsWith(requested) && (declared || candidate.accessFlags & 1))
                            return this.make(JAVA_METHOD, { method: candidate });
                    }
                }
                this.machine.raiseJavaException(NO_SUCH_METHOD, requested);
            }
            if (
                signature === "getDeclaredConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;" ||
                signature === "getConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;"
            ) {
                const params = this.machine.arraySlots.get(first) ?? [];
                requireFormat(
                    params.every(value => value?.type === CLASS),
                    "Invalid Java constructor parameter types."
                );
                const signatureOfConstructor = "<init>(" + params.map(value => value.descriptor).join("") + ")V";
                const method = this.machine.dex.classDefinition(type)?.methods.get(signatureOfConstructor);
                if (
                    !method ||
                    method.accessFlags & 8 ||
                    (signature.startsWith("getConstructor(") && !(method.accessFlags & 1))
                )
                    this.machine.raiseJavaException(NO_SUCH_METHOD, signatureOfConstructor);
                return this.make(JAVA_CONSTRUCTOR, { method });
            }
            if (signature === "isPrimitive()Z") return Number(Object.hasOwn(primitiveNames, type));
            if (
                signature === "getInterfaces()[Ljava/lang/Class;" ||
                signature === "getGenericInterfaces()[Ljava/lang/reflect/Type;"
            ) {
                const types =
                    this.machine.dex.classDefinition(type)?.interfaces ?? this.machine.android.nativeInterfaces(type);
                const array = this.machine.newArray(signature.slice(signature.indexOf(")") + 1), types.length);
                const slots = this.machine.arraySlots.get(array);
                for (let i = 0; i < types.length; ++i) slots[i] = this.machine.classToken(types[i]);
                return array;
            }
            if (signature === "getComponentType()Ljava/lang/Class;")
                return type.startsWith("[") ? this.machine.classToken(type.slice(1)) : null;
            if (signature === "newInstance()Ljava/lang/Object;") {
                const descriptor = receiver.descriptor;
                const definition = this.machine.dex.classDefinition(descriptor);
                const constructor = definition?.methods.get("<init>()V");
                if (!constructor || definition.accessFlags & 0x600)
                    this.machine.raiseJavaException(INSTANTIATION_EXCEPTION, descriptor);
                if (!(constructor.accessFlags & 1) && caller.owner !== descriptor)
                    this.machine.raiseJavaException(ILLEGAL_ACCESS, descriptor);
                const object = this.machine.allocate(descriptor, budget, depth + 1);
                this.machine.execute(constructor, [object], budget, depth + 1);
                return object;
            }
        }

        if (owner === ENUM && opcode === 0x70 && signature === "<init>(Ljava/lang/String;I)V") {
            requireFormat(!this.slots.has(receiver) && typeof first === "string", "Invalid Java enum constructor.");
            this.slots.set(receiver, { name: first, ordinal: second });
            return undefined;
        }
        if (owner === OBSERVABLE && this.machine.guestObjects.has(receiver)) {
            if (opcode === 0x70 && signature === "<init>()V") {
                this.slots.set(receiver, this.make(ARRAY_LIST, []));
                return undefined;
            }
            const observers = this.slots.get(this.slots.get(receiver));
            if (signature === "registerObserver(Ljava/lang/Object;)V") {
                requireFormat(
                    first && !observers.includes(first) && observers.length < 128,
                    "Invalid Android observer registration."
                );
                observers.push(first);
                return undefined;
            }
            if (signature === "unregisterObserver(Ljava/lang/Object;)V") {
                const index = observers.indexOf(first);
                requireFormat(index >= 0, "Android observer is not registered.");
                observers.splice(index, 1);
                return undefined;
            }
            if (signature === "unregisterAll()V") {
                observers.length = 0;
                return undefined;
            }
        }
        if (owner === EDITABLE_FACTORY) {
            if (opcode === 0x70 && signature === "<init>()V" && this.machine.guestObjects.has(receiver))
                return undefined;
            if (signature === "newEditable(Ljava/lang/CharSequence;)Landroid/text/Editable;")
                return this.editable({ text: this.textValue(first) });
        }
        if (owner === FRAGMENT && this.machine.guestObjects.has(receiver)) {
            if (opcode === 0x70 && signature === "<init>()V") {
                this.slots.set(receiver, { activity: null });
                return undefined;
            }
            if (signature === "getActivity()Landroid/app/Activity;") return this.slots.get(receiver)?.activity ?? null;
            if (
                opcode === 0x6f &&
                (signature === "onAttach(Landroid/app/Activity;)V" ||
                    signature === "onCreate(Landroid/os/Bundle;)V" ||
                    signature === "onActivityCreated(Landroid/os/Bundle;)V")
            )
                return undefined;
        }
        if (
            opcode === 0x70 &&
            owner === DRAWABLE_STATE &&
            signature === "<init>()V" &&
            this.machine.guestObjects.has(receiver)
        )
            return undefined;
        if (
            opcode === 0x70 &&
            owner === DRAWABLE &&
            signature === "<init>()V" &&
            this.machine.guestObjects.has(receiver)
        ) {
            this.slots.set(receiver, { changingConfigurations: 0 });
            return undefined;
        }
        if (owner === DRAWABLE && this.slots.has(receiver)) {
            const drawable = this.slots.get(receiver);
            if (signature === "setChangingConfigurations(I)V" && typeof drawable === "object") {
                drawable.changingConfigurations = first;
                return undefined;
            }
            if (signature === "getChangingConfigurations()I") return drawable?.changingConfigurations ?? 0;
            if (signature === "getLevel()I") return this.drawableLevels.get(receiver) ?? 0;
            if (signature === "setLevel(I)Z") {
                if ((this.drawableLevels.get(receiver) ?? 0) === first) return 0;
                this.drawableLevels.set(receiver, first);
                const callback = this.machine.findMethod(receiver.type, "onLevelChange(I)Z");
                return callback ? this.machine.execute(callback, [receiver, first], budget, depth + 1) : 0;
            }
            if (signature === "getState()[I") {
                if (!this.drawableStates.has(receiver))
                    this.drawableStates.set(receiver, this.machine.newArray("[I", 0));
                return this.drawableStates.get(receiver);
            }
            if (signature === "setState([I)Z") {
                const next = this.machine.arraySlots.get(first);
                requireFormat(next, "An Android drawable state must be an int array.");
                const previous = this.machine.arraySlots.get(this.drawableStates.get(receiver)) ?? [];
                if (next.length === previous.length && next.every((value, index) => value === previous[index]))
                    return 0;
                this.drawableStates.set(receiver, first);
                const callback = this.machine.findMethod(receiver.type, "onStateChange([I)Z");
                return callback ? this.machine.execute(callback, [receiver, first], budget, depth + 1) : 0;
            }
            if (signature === "getConstantState()Landroid/graphics/drawable/Drawable$ConstantState;") return null;
            if (signature === "invalidateSelf()V") return undefined; // The DOM surface updates when the guest callback returns.
            if (signature === "mutate()Landroid/graphics/drawable/Drawable;") return receiver;
        }
        if (
            opcode === 0x70 &&
            [ABSTRACT_COLLECTION, ABSTRACT_LIST, ABSTRACT_MAP, ABSTRACT_SET].includes(owner) &&
            signature === "<init>()V" &&
            this.machine.guestObjects.has(receiver)
        )
            return undefined;
        if (opcode !== 0x71 && signature === "equals(Ljava/lang/Object;)Z" && owner !== LOCALE) {
            if ((receiver.type === INTEGER || receiver.type === BOOLEAN) && receiver.type === first?.type)
                return Number(this.slots.get(receiver) === this.slots.get(first));
            return Number(receiver === first);
        }
        if (opcode !== 0x71 && signature === "hashCode()I") {
            if (typeof receiver === "string") {
                let hash = 0;
                for (let index = 0; index < receiver.length; ++index)
                    hash = (Math.imul(hash, 31) + receiver.charCodeAt(index)) | 0;
                return hash;
            }
            if (receiver.type === INTEGER) return this.slots.get(receiver);
            if (receiver.type === BOOLEAN) return this.slots.get(receiver) ? 1231 : 1237;
            if (!this.identityHashes.has(receiver)) this.identityHashes.set(receiver, this.nextIdentityHash++ | 0);
            return this.identityHashes.get(receiver);
        }
        if (opcode !== 0x71 && signature === "getClass()Ljava/lang/Class;")
            return this.machine.classToken(typeof receiver === "string" ? "Ljava/lang/String;" : receiver.type);
        if (typeof receiver === "string") {
            if (
                [
                    "indexOf(Ljava/lang/String;)I",
                    "indexOf(Ljava/lang/String;I)I",
                    "lastIndexOf(Ljava/lang/String;)I",
                    "lastIndexOf(Ljava/lang/String;I)I",
                ].includes(signature)
            ) {
                if (first === null) this.machine.raiseJavaException(NULL_POINTER_EXCEPTION, null);
                return method.name === "indexOf"
                    ? receiver.indexOf(first, second ?? 0)
                    : receiver.lastIndexOf(first, second ?? receiver.length);
            }
            if (["indexOf(I)I", "indexOf(II)I", "lastIndexOf(I)I", "lastIndexOf(II)I"].includes(signature)) {
                if (first < 0 || first > 0x10ffff) return -1;
                const character = String.fromCodePoint(first);
                return method.name === "indexOf"
                    ? receiver.indexOf(character, second ?? 0)
                    : receiver.lastIndexOf(character, second ?? receiver.length);
            }
            if (signature === "replace(CC)Ljava/lang/String;")
                return receiver.split(String.fromCharCode(first)).join(String.fromCharCode(second));
            if (signature === "replace(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/String;") {
                requireFormat(
                    first !== null && second !== null,
                    "Android Java String.replace requires two text arguments."
                );
                const before = this.textValue(first);
                const after = this.textValue(second);
                const pieces = receiver.split(before);
                requireFormat(
                    receiver.length + (pieces.length + 1) * after.length <= 65536,
                    "The APK exceeded the Android text limit."
                );
                if (!before) return after + pieces.join(after) + (receiver.length ? after : "");
                return pieces.join(after);
            }
            if (
                signature === "subSequence(II)Ljava/lang/CharSequence;" ||
                signature === "substring(II)Ljava/lang/String;" ||
                signature === "substring(I)Ljava/lang/String;"
            ) {
                const end = second ?? receiver.length;
                requireFormat(first >= 0 && end >= first && end <= receiver.length, "Invalid Java string range.");
                return receiver.slice(first, end);
            }
            if (signature === "trim()Ljava/lang/String;") return javaTrim(receiver);
            if (signature === "endsWith(Ljava/lang/String;)Z") return Number(receiver.endsWith(first));
            if (signature === "startsWith(Ljava/lang/String;)Z") return Number(receiver.startsWith(first));
            if (signature === "toString()Ljava/lang/String;") return receiver;
            if (signature === "length()I") return receiver.length;
            if (signature === "isEmpty()Z") return Number(receiver.length === 0);
            if (signature === "charAt(I)C") {
                requireFormat(first >= 0 && first < receiver.length, "Invalid Java string index.");
                return receiver.charCodeAt(first);
            }
            if (signature === "split(Ljava/lang/String;I)[Ljava/lang/String;") {
                requireFormat(
                    typeof first === "string" && first.length > 0 && !/[.*+?^$\{\}()|[\]\\]/.test(first),
                    "Only literal Java string separators are supported."
                );
                const parts = receiver.split(first);
                if (second > 0 && parts.length > second)
                    parts.splice(second - 1, parts.length - second + 1, parts.slice(second - 1).join(first));
                if (second === 0 && parts.length > 1) {
                    while (parts.length && parts.at(-1) === "") parts.pop();
                }
                const array = this.machine.newArray("[Ljava/lang/String;", parts.length);
                const slots = this.machine.arraySlots.get(array);
                for (let index = 0; index < parts.length; ++index) slots[index] = parts[index];
                return array;
            }
            if (signature === "concat(Ljava/lang/String;)Ljava/lang/String;") {
                requireFormat(
                    typeof first === "string" && receiver.length + first.length <= 16384,
                    "Invalid or oversized Java string concatenation."
                );
                return receiver + first;
            }
            if (signature === "substring(I)Ljava/lang/String;" || signature === "substring(II)Ljava/lang/String;") {
                const end = second ?? receiver.length;
                requireFormat(first >= 0 && first <= end && end <= receiver.length, "Invalid Java substring range.");
                return receiver.slice(first, end);
            }
            if (["indexOf(I)I", "indexOf(II)I", "lastIndexOf(I)I", "lastIndexOf(II)I"].includes(signature)) {
                if (first < 0 || first > 0x10ffff) return -1;
                const value = String.fromCodePoint(first);
                if (method.name === "lastIndexOf")
                    return second !== undefined && second < 0 ? -1 : receiver.lastIndexOf(value, second);
                return receiver.indexOf(value, second);
            }
        }
        if (
            opcode === 0x70 &&
            this.machine.isSubtype(owner, THROWABLE) &&
            this.slots.get(receiver) === undefined &&
            (signature === "<init>()V" || signature === "<init>(Ljava/lang/String;)V")
        ) {
            this.slots.set(receiver, { message: first ?? null });
            return undefined;
        }
        const state = this.slots.get(receiver);
        if (
            owner === SIMPLE_GESTURE_LISTENER &&
            opcode === 0x70 &&
            signature === "<init>()V" &&
            this.machine.guestObjects.has(receiver)
        )
            return undefined;
        if (
            owner === GESTURE_DETECTOR &&
            opcode === 0x70 &&
            state === undefined &&
            (signature === "<init>(Landroid/content/Context;Landroid/view/GestureDetector$OnGestureListener;)V" ||
                signature ===
                    "<init>(Landroid/content/Context;Landroid/view/GestureDetector$OnGestureListener;Landroid/os/Handler;)V")
        ) {
            requireFormat(
                first !== null && second !== null,
                "Android GestureDetector requires a context and listener."
            );
            this.slots.set(receiver, { listener: second, handler: args[3] ?? null, longPress: true });
            return undefined;
        }
        if (opcode === 0x70 && state === undefined) {
            if (owner === DECIMAL && method.name === "<init>") {
                let value;
                if (signature === "<init>(Ljava/lang/String;)V") value = parseDecimal(first);
                else if (signature === "<init>(I)V" || signature === "<init>(J)V")
                    value = { unscaled: BigInt(first), scale: 0 };
                else if (signature === "<init>(Ljava/math/BigInteger;)V")
                    value = { unscaled: this.slots.get(first), scale: 0 };
                else if (signature === "<init>(D)V" || signature === "<init>(DLjava/math/MathContext;)V")
                    value = doubleDecimal(first);
                else return UNHANDLED;
                if (!value || typeof value.unscaled !== "bigint")
                    this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java decimal.");
                if (second !== undefined)
                    value = roundDecimal(value, this.slots.get(second), message =>
                        this.machine.raiseJavaException("Ljava/lang/ArithmeticException;", message)
                    );
                this.slots.set(receiver, value);
                return undefined;
            }
            if (owner === BIG_INTEGER && signature === "<init>(Ljava/lang/String;)V") {
                if (typeof first !== "string" || first.length > 4096 || !/^[+-]?\d+$/.test(first))
                    this.machine.raiseJavaException(NUMBER_FORMAT_EXCEPTION, "Invalid Java big integer.");
                this.slots.set(receiver, BigInt(first));
                return undefined;
            }
            if (owner === MATH_CONTEXT && signature === "<init>(ILjava/math/RoundingMode;)V") {
                requireFormat(
                    first >= 0 && first <= 2048 && second?.type === ROUNDING_MODE,
                    "Invalid Android decimal context."
                );
                this.slots.set(receiver, { precision: first, mode: this.slots.get(second).name });
                return undefined;
            }
        }
        if (
            owner === STRING_READER &&
            opcode === 0x70 &&
            state === undefined &&
            signature === "<init>(Ljava/lang/String;)V"
        ) {
            requireFormat(typeof first === "string" && first.length <= 65536, "Invalid Android StringReader input.");
            this.slots.set(receiver, { text: first, position: 0, closed: false });
            return undefined;
        }
        if (
            owner === ATOMIC_REFERENCE_ARRAY &&
            opcode === 0x70 &&
            state === undefined &&
            (signature === "<init>(I)V" || signature === "<init>([Ljava/lang/Object;)V")
        ) {
            let array;
            if (signature === "<init>(I)V") array = this.machine.newArray("[Ljava/lang/Object;", first);
            else {
                const source = this.machine.arraySlots.get(first);
                requireFormat(source, "Android atomic reference array requires an array.");
                array = this.machine.newArray("[Ljava/lang/Object;", source.length);
                const items = this.machine.arraySlots.get(array);
                for (let index = 0; index < items.length; ++index) items[index] = source[index];
            }
            this.slots.set(receiver, array);
            return undefined;
        }
        if (
            owner === WINDOW_INSETS &&
            opcode === 0x70 &&
            state === undefined &&
            signature === "<init>(Landroid/view/WindowInsets;)V"
        ) {
            const insets = this.slots.get(first);
            requireFormat(insets, "Invalid Android window insets.");
            this.slots.set(receiver, insets);
            return undefined;
        }
        if (
            owner === PORTER_DUFF_FILTER &&
            opcode === 0x70 &&
            state === undefined &&
            signature === "<init>(ILandroid/graphics/PorterDuff$Mode;)V"
        ) {
            requireFormat(second?.type === PORTER_DUFF_MODE, "Android color filter requires a Porter-Duff mode.");
            this.slots.set(receiver, { color: first, mode: second });
            return undefined;
        }
        if (owner === COLOR_STATE_LIST && opcode === 0x70 && state === undefined && signature === "<init>([[I[I)V") {
            const states = this.machine.arraySlots.get(first);
            const colors = this.machine.arraySlots.get(second);
            requireFormat(
                states && colors && states.length === colors.length && states.length > 0,
                "Invalid Android color state list."
            );
            const entries = states.map(item => this.machine.arraySlots.get(item));
            requireFormat(entries.every(Boolean), "Invalid Android color state list entries.");
            this.slots.set(receiver, { states: entries.map(item => item.slice()), colors: colors.slice() });
            return undefined;
        }
        if (
            owner === ARRAY_LIST &&
            opcode === 0x70 &&
            state === undefined &&
            signature === "<init>(Ljava/util/Collection;)V"
        ) {
            this.slots.set(receiver, this.collectionValues(first, caller, budget, depth));
            return undefined;
        }
        if (
            owner === LOCALE &&
            opcode === 0x70 &&
            state === undefined &&
            (signature === "<init>(Ljava/lang/String;)V" ||
                signature === "<init>(Ljava/lang/String;Ljava/lang/String;)V")
        ) {
            requireFormat(
                typeof first === "string" && (second === undefined || typeof second === "string"),
                "Invalid Java locale constructor."
            );
            this.slots.set(receiver, this.slots.get(this.locale((first || "und") + (second ? "-" + second : ""))));
            return undefined;
        }
        if (owner === STRING && opcode === 0x70 && state === undefined) {
            if (signature === "<init>([CII)V" || signature === "<init>([C)V") {
                const chars = this.machine.arraySlots.get(first);
                const start = second ?? 0;
                const count = args[3] ?? chars?.length;
                requireFormat(
                    chars &&
                        first?.type === "[C" &&
                        start >= 0 &&
                        count >= 0 &&
                        count <= 16384 &&
                        start + count <= chars.length,
                    "Invalid Android Java string constructor range."
                );
                this.slots.set(receiver, String.fromCharCode(...chars.slice(start, start + count)));
                return undefined;
            }
            if (signature === "<init>()V" || signature === "<init>(Ljava/lang/String;)V") {
                requireFormat(
                    first === undefined || typeof first === "string",
                    "Android Java string constructor requires a string."
                );
                this.slots.set(receiver, first ?? "");
                return undefined;
            }
        }
        if (owner === STRING_BUILDER && opcode === 0x70 && state === undefined) {
            if (
                signature === "<init>()V" ||
                signature === "<init>(I)V" ||
                signature === "<init>(Ljava/lang/String;)V" ||
                signature === "<init>(Ljava/lang/CharSequence;)V"
            ) {
                const empty = signature === "<init>()V" || signature === "<init>(I)V";
                requireFormat(
                    empty ? first === undefined || first >= 0 : first !== null,
                    "Invalid Java StringBuilder initializer."
                );
                this.slots.set(receiver, empty ? "" : this.textValue(first));
                return undefined;
            }
        }
        if (
            opcode === 0x70 &&
            allocatable.includes(owner) &&
            state === undefined &&
            (signature === "<init>()V" ||
                (owner === ATOMIC_REFERENCE && signature === "<init>(Ljava/lang/Object;)V") ||
                ([
                    ATOMIC_INTEGER,
                    ARRAY_LIST,
                    ARRAY_DEQUE,
                    HASH_MAP,
                    CONCURRENT_MAP,
                    LINKED_HASH_MAP,
                    HASH_SET,
                    LINKED_HASH_SET,
                    WEAK_HASH_MAP,
                ].includes(owner) &&
                    signature === "<init>(I)V") ||
                (owner === WEAK_REFERENCE && signature === "<init>(Ljava/lang/Object;)V") ||
                (owner === HANDLER && signature === "<init>(Landroid/os/Looper;)V") ||
                (owner === LINKED_HASH_MAP && signature === "<init>(IFZ)V") ||
                (owner === CONFIGURATION && signature === "<init>(Landroid/content/res/Configuration;)V") ||
                (owner === COMPONENT && signature === "<init>(Landroid/content/Context;Ljava/lang/Class;)V"))
        ) {
            if (owner !== ATOMIC_INTEGER && signature === "<init>(I)V")
                requireFormat(first >= 0, "Invalid Java collection capacity.");
            if (owner === WEAK_REFERENCE)
                requireFormat(
                    first === null || (first && typeof first === "object"),
                    "Unsupported Java weak reference target."
                );
            if (owner === HANDLER)
                requireFormat(first === undefined || first !== null, "Android Handler requires a looper.");
            const initial =
                owner === HANDLER
                    ? (first ?? this.looper)
                    : owner === STRING_WRITER
                      ? ""
                      : owner === LAYOUT_TRANSITION
                        ? 0xf
                        : owner === THREAD_LOCAL
                          ? new WeakMap()
                          : owner === WEAK_HASH_MAP
                            ? { keys: new WeakMap(), records: new Set(), nullKey: {} }
                            : owner === COMPONENT
                              ? { packageName: this.machine.android.packageName, type: second.descriptor }
                              : owner === CONFIGURATION
                                ? new Map(this.slots.get(first))
                                : owner === TYPED_VALUE
                                  ? new Map([
                                        ["type", 0],
                                        ["data", 0],
                                        ["resourceId", 0],
                                        ["assetCookie", 0],
                                        ["string", null],
                                        ["density", 0],
                                        ["changingConfigurations", 0],
                                    ])
                                  : owner === BUNDLE ||
                                      owner === HASH_MAP ||
                                      owner === IDENTITY_MAP ||
                                      owner === CONCURRENT_MAP ||
                                      owner === LINKED_HASH_MAP ||
                                      owner === HASH_SET ||
                                      owner === LINKED_HASH_SET ||
                                      owner === COPY_ON_WRITE_SET
                                    ? new Map()
                                    : owner === ARRAY_LIST || owner === COPY_ON_WRITE_LIST || owner === ARRAY_DEQUE
                                      ? []
                                      : owner === ATOMIC_INTEGER
                                        ? (first ?? 0)
                                        : owner === WEAK_REFERENCE && first
                                          ? new WeakRef(first)
                                          : (first ?? null);
            if (signature === "<init>(IFZ)V") {
                const float = new DataView(new ArrayBuffer(4));
                float.setInt32(0, second);
                requireFormat(first >= 0 && float.getFloat32(0) > 0, "Invalid Java map capacity or load factor.");
                if (args[3]) this.accessOrderedMaps.add(initial);
            }
            this.slots.set(receiver, initial);
            return undefined;
        }
        if (state === undefined) return UNHANDLED;

        if (typeof receiver === "object" && this.machine.isSubtype(receiver.type, ENUM)) {
            if (signature === "ordinal()I") return state.ordinal;
            if (signature === "compareTo(Ljava/lang/Enum;)I") {
                const peer = this.slots.get(first);
                requireFormat(first?.type === receiver.type && peer, "Cannot compare different Java enum types.");
                return state.ordinal - peer.ordinal;
            }
            if (signature === "name()Ljava/lang/String;" || signature === "toString()Ljava/lang/String;")
                return state.name;
        }
        if (
            typeof receiver === "object" &&
            this.machine.isSubtype(receiver.type, THROWABLE) &&
            signature === "getMessage()Ljava/lang/String;"
        )
            return state.message;
        if (
            signature === "iterator()Ljava/util/Iterator;" &&
            (receiver?.type === ARRAY_LIST || receiver?.type === ARRAY_VIEW)
        )
            return this.make(LIST_ITERATOR, {
                source: state,
                index: 0,
                length: receiver.type === ARRAY_LIST ? state.length : this.machine.arrayLength(state),
            });
        if (signature === "iterator()Ljava/util/Iterator;" && receiver?.type === UNMODIFIABLE_LIST)
            return this.make(LIST_ITERATOR, { source: state, index: 0, length: state.length });
        if (signature === "iterator()Ljava/util/Iterator;" && receiver?.type === SINGLETON_SET)
            return this.make(SNAPSHOT_ITERATOR, { values: [state], index: 0 });
        if (
            signature === "iterator()Ljava/util/Iterator;" &&
            [HASH_SET, LINKED_HASH_SET, SET_FROM_MAP].includes(receiver?.type)
        )
            return this.make(SET_ITERATOR, {
                iterator: state.keys(),
                next: null,
                done: false,
                last: null,
                remove: false,
                values: state,
            });
        if (
            signature === "iterator()Ljava/util/Iterator;" &&
            (receiver?.type === COPY_ON_WRITE_LIST || receiver?.type === COPY_ON_WRITE_SET)
        )
            return this.make(SNAPSHOT_ITERATOR, {
                values: receiver.type === COPY_ON_WRITE_LIST ? state.slice() : [...state.keys()],
                index: 0,
            });
        switch (receiver?.type) {
            case JAVA_METHOD:
                if (signature === "invoke(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;") {
                    if (state.guestAllocate) {
                        const parameters = this.machine.arraySlots.get(second);
                        const target = parameters?.[0];
                        requireFormat(
                            first === this.guestAllocator && parameters.length === 1 && target?.type === CLASS,
                            "Invalid Android guest allocation."
                        );
                        const lineage = this.machine.lineage(target.descriptor);
                        requireFormat(
                            lineage.length > 1 &&
                                lineage.at(-1) === OBJECT &&
                                lineage.slice(0, -1).every(type => this.machine.dex.classDefinition(type)),
                            "Reflective allocation only supports guest data classes."
                        );
                        return this.machine.allocate(target.descriptor, budget, depth + 1);
                    }
                    const target = state.method;
                    const isStatic = (target.accessFlags & 8) !== 0;
                    if (!(target.accessFlags & 1) && caller?.owner !== target.owner)
                        this.machine.raiseJavaException(ILLEGAL_ACCESS, target.owner);
                    const parameters = this.machine.arraySlots.get(second) ?? [];
                    requireFormat(
                        parameters.length === target.params.length,
                        "Invalid Java reflection argument count."
                    );
                    const values = parameters.map((value, index) =>
                        this.machine.valueForType(target.params[index], value)
                    );
                    let selected = target;
                    if (isStatic) this.machine.initialize(target.owner, budget, depth + 1);
                    else {
                        requireFormat(
                            first !== null && this.machine.isSubtype(first.type, target.owner),
                            "Invalid Java reflective method receiver."
                        );
                        if (!(target.accessFlags & 2))
                            selected = this.machine.findMethod(first.type, signatureOf(target)) ?? target;
                        values.unshift(first);
                    }
                    const result = this.machine.execute(selected, values, budget, depth + 1);
                    if (target.returnType === "V") return null;
                    requireFormat(
                        isReferenceType(target.returnType),
                        "Primitive reflective return values are unsupported."
                    );
                    return result;
                }
                break;
            case JAVA_FIELD: {
                const field = state.field;
                if (signature === "setAccessible(Z)V") {
                    state.accessible = !!first;
                    return undefined;
                }
                if (signature === "isAccessible()Z") return Number(state.accessible);
                if (signature === "get(Ljava/lang/Object;)Ljava/lang/Object;") {
                    if (!state.accessible && !(field?.accessFlags & 1))
                        this.machine.raiseJavaException(ILLEGAL_ACCESS, "Android field is not accessible.");
                    if (!field) return state.value;
                    const isStatic = !!(field.accessFlags & 8);
                    let values;
                    if (isStatic) {
                        this.machine.initialize(field.owner, budget, depth + 1);
                        values = this.machine.statics.get(field.owner).values;
                    } else {
                        requireFormat(
                            this.machine.guestObjects.has(first) && this.machine.isSubtype(first.type, field.owner),
                            "Invalid Java reflective field receiver."
                        );
                        values = first.fields;
                    }
                    const value = values.get(field.index);
                    return isReferenceType(field.type)
                        ? (value ?? null)
                        : this.boxPrimitive(field.type, value ?? (field.type === "J" || field.type === "D" ? 0n : 0));
                }
                if (!field) break;
                if (signature === "set(Ljava/lang/Object;Ljava/lang/Object;)V") {
                    if (!state.accessible || field.accessFlags & 8)
                        this.machine.raiseJavaException(ILLEGAL_ACCESS, "Android field is not writable.");
                    requireFormat(
                        this.machine.guestObjects.has(first) && this.machine.isSubtype(first.type, field.owner),
                        "Invalid Java reflective field receiver."
                    );
                    const data = isReferenceType(field.type) ? second : this.slots.get(second);
                    first.fields.set(field.index, this.machine.valueForType(field.type, data));
                    return undefined;
                }
                if (signature === "getName()Ljava/lang/String;") return field.name;
                if (signature === "getModifiers()I") return field.accessFlags & 0x50df;
                if (signature === "isSynthetic()Z") return Number(!!(field.accessFlags & 0x1000));
                if (
                    signature === "getType()Ljava/lang/Class;" ||
                    signature === "getGenericType()Ljava/lang/reflect/Type;"
                )
                    return this.machine.classToken(field.type);
                if (signature === "getDeclaringClass()Ljava/lang/Class;") return this.machine.classToken(field.owner);
                if (signature === "getAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;")
                    return this.annotation(field.owner, first, field);
                if (signature === "isAnnotationPresent(Ljava/lang/Class;)Z")
                    return Number(this.annotation(field.owner, first, field) !== null);
                break;
            }
            case JAVA_CONSTRUCTOR:
                if (signature === "newInstance([Ljava/lang/Object;)Ljava/lang/Object;") {
                    const constructor = state.method;
                    const definition = this.machine.dex.classDefinition(constructor.owner);
                    if (definition.accessFlags & 0x600)
                        this.machine.raiseJavaException(INSTANTIATION_EXCEPTION, definition.descriptor);
                    if (!(constructor.accessFlags & 1) && caller.owner !== constructor.owner)
                        this.machine.raiseJavaException(ILLEGAL_ACCESS, definition.descriptor);
                    const params = this.machine.arraySlots.get(first) ?? [];
                    requireFormat(
                        params.length === constructor.params.length,
                        "Invalid Java reflection argument count."
                    );
                    const values = params.map((value, index) =>
                        this.machine.valueForType(constructor.params[index], value)
                    );
                    const instance = this.machine.allocate(definition.descriptor, budget, depth + 1);
                    this.machine.execute(constructor, [instance, ...values], budget, depth + 1);
                    return instance;
                }
                break;
            case TEXT_KEY_LISTENER:
                if (signature === "getInputType()I") return state;
                break;
            case EDITABLE_TEXT: {
                const { view } = state;
                const value = view.text;
                if (signature === "toString()Ljava/lang/String;") return value;
                if (signature === "length()I") return value.length;
                if (signature === "charAt(I)C") {
                    requireFormat(first >= 0 && first < value.length, "Invalid Android editable index.");
                    return value.charCodeAt(first);
                }
                if (signature === "subSequence(II)Ljava/lang/CharSequence;") {
                    requireFormat(
                        first >= 0 && second >= first && second <= value.length,
                        "Invalid Android editable range."
                    );
                    return value.slice(first, second);
                }
                let edit;
                if (method.name === "clear" && method.params.length === 0) edit = [0, value.length, ""];
                else if (method.name === "replace" && method.params.length === 3)
                    edit = [first, second, this.textValue(args[3])];
                else if (method.name === "insert" && method.params.length === 2)
                    edit = [first, first, this.textValue(second)];
                else if (method.name === "delete" && method.params.length === 2) edit = [first, second, ""];
                else if (method.name === "append" && method.params.length === 1) {
                    const text = method.params[0] === "C" ? String.fromCharCode(first) : this.textValue(first);
                    edit = [value.length, value.length, text];
                }
                if (edit) {
                    this.machine.android.replaceText(view, ...edit, caller, budget, depth);
                    return method.returnType === "V" ? undefined : receiver;
                }
                break;
            }
            case STRING_BUILDER: {
                if (method.name === "append" && method.params.join("") === "Ljava/lang/CharSequence;II") {
                    const source = first === null ? "null" : this.textValue(first);
                    const end = args[3];
                    requireFormat(
                        second >= 0 && end >= second && end <= source.length && state.length + end - second <= 16384,
                        "Invalid Java StringBuilder range."
                    );
                    this.slots.set(receiver, state + source.slice(second, end));
                    return receiver;
                }
                if (signature === "reverse()Ljava/lang/StringBuilder;") {
                    this.slots.set(receiver, [...state].reverse().join(""));
                    return receiver;
                }
                if (signature === "charAt(I)C") {
                    requireFormat(first >= 0 && first < state.length, "Invalid Java StringBuilder index.");
                    return state.charCodeAt(first);
                }
                if (
                    signature === "delete(II)Ljava/lang/StringBuilder;" ||
                    signature === "subSequence(II)Ljava/lang/CharSequence;"
                ) {
                    requireFormat(
                        first >= 0 && first <= second && first <= state.length,
                        "Invalid Java StringBuilder range."
                    );
                    if (method.name === "subSequence") {
                        requireFormat(second <= state.length, "Invalid Java StringBuilder end index.");
                        return state.slice(first, second);
                    }
                    this.slots.set(receiver, state.slice(0, first) + state.slice(second));
                    return receiver;
                }
                if (
                    signature === "insert(ILjava/lang/String;)Ljava/lang/StringBuilder;" ||
                    signature === "insert(IC)Ljava/lang/StringBuilder;"
                ) {
                    const inserted = method.params[1] === "C" ? String.fromCharCode(second) : (second ?? "null");
                    requireFormat(
                        first >= 0 && first <= state.length && state.length + inserted.length <= 16384,
                        "Invalid Java StringBuilder insertion."
                    );
                    this.slots.set(receiver, state.slice(0, first) + inserted + state.slice(first));
                    return receiver;
                }
                if (signature === "toString()Ljava/lang/String;") return state;
                if (signature === "length()I") return state.length;
                if (
                    ["I", "J", "C", "Z", STRING, "Ljava/lang/CharSequence;"].includes(method.params[0]) &&
                    method.name === "append" &&
                    method.params.length === 1 &&
                    [STRING_BUILDER, ABSTRACT_STRING_BUILDER, "Ljava/lang/Appendable;"].includes(method.returnType)
                ) {
                    let string;
                    switch (method.params[0]) {
                        case "C":
                            string = String.fromCharCode(first);
                            break;
                        case "Z":
                            string = first ? "true" : "false";
                            break;
                        case "Ljava/lang/CharSequence;":
                            string = first === null ? "null" : this.textValue(first);
                            break;
                        default:
                            requireFormat(
                                first === null || ["number", "bigint", "string"].includes(typeof first),
                                "Unsupported Java string builder value."
                            );
                            string = String(first);
                    }
                    requireFormat(
                        state.length + string.length <= 16384,
                        "Java StringBuilder exceeds its supported size."
                    );
                    this.slots.set(receiver, state + string);
                    return receiver;
                }
                break;
            }
            case HANDLER:
                if (signature === "getLooper()Landroid/os/Looper;") return state;
                if (signature === "post(Ljava/lang/Runnable;)Z") {
                    this.postUi(first, receiver);
                    return 1;
                }
                if (signature === "removeCallbacks(Ljava/lang/Runnable;)V") {
                    this.uiQueue = this.uiQueue.filter(item => item.handler !== receiver || item.runnable !== first);
                    return undefined;
                }
                break;
            case THREAD_LOCAL:
                if (signature === "get()Ljava/lang/Object;") return state.get(this.currentThread) ?? null;
                if (signature === "set(Ljava/lang/Object;)V") {
                    state.set(this.currentThread, first);
                    return undefined;
                }
                if (signature === "remove()V") {
                    state.delete(this.currentThread);
                    return undefined;
                }
                break;
            case TIME_UNIT: {
                const units = [1n, 1000n, 1000000n, 1000000000n, 60000000000n, 3600000000000n, 86400000000000n];
                const outputs = [
                    "toNanos(J)J",
                    "toMicros(J)J",
                    "toMillis(J)J",
                    "toSeconds(J)J",
                    "toMinutes(J)J",
                    "toHours(J)J",
                    "toDays(J)J",
                ];
                const output = outputs.indexOf(signature);
                let value;
                if (output >= 0) value = (first * units[state.ordinal]) / units[output];
                else if (signature === "convert(JLjava/util/concurrent/TimeUnit;)J")
                    value = (first * units[this.slots.get(second).ordinal]) / units[state.ordinal];
                else break;
                if (value > 9223372036854775807n) return 9223372036854775807n;
                if (value < -9223372036854775808n) return -9223372036854775808n;
                return value;
            }
            case BIG_INTEGER:
                if (signature === "multiply(Ljava/math/BigInteger;)Ljava/math/BigInteger;") {
                    const product = state * this.slots.get(first);
                    requireFormat(
                        product.toString().length <= 4096,
                        "Android BigInteger exceeds its supported precision."
                    );
                    return this.make(BIG_INTEGER, product);
                }
                if (signature === "toString()Ljava/lang/String;") return String(state);
                break;
            case DECIMAL: {
                const fail = message => this.machine.raiseJavaException("Ljava/lang/ArithmeticException;", message);
                if (signature === "toString()Ljava/lang/String;" || signature === "toPlainString()Ljava/lang/String;")
                    return decimalText(state, method.name === "toPlainString");
                if (signature === "doubleValue()D" || signature === "floatValue()F") {
                    const value = Number(decimalText(state));
                    return method.name === "doubleValue" ? toDouble(value) : toFloat(value);
                }
                if (signature === "signum()I") return Number(state.unscaled > 0n) - Number(state.unscaled < 0n);
                if (signature === "scale()I") return state.scale;
                if (signature === "plus()Ljava/math/BigDecimal;") return receiver;
                if (signature === "intValue()I" || signature === "longValue()J")
                    return decimalOperation(method.name, state, null, {}, fail);
                if (signature === "negate()Ljava/math/BigDecimal;" || signature === "abs()Ljava/math/BigDecimal;")
                    return this.make(DECIMAL, decimalOperation(method.name, state, null, {}, fail));
                if (signature === "setScale(ILjava/math/RoundingMode;)Ljava/math/BigDecimal;")
                    return this.make(
                        DECIMAL,
                        decimalOperation(
                            method.name,
                            state,
                            null,
                            { scale: first, mode: this.slots.get(second).name },
                            fail
                        )
                    );
                if (
                    ["add", "subtract", "multiply", "divide", "remainder", "compareTo"].includes(method.name) &&
                    (method.params[0] === DECIMAL || (method.name === "compareTo" && method.params[0] === OBJECT))
                ) {
                    requireFormat(first?.type === DECIMAL, "Android decimal operation requires a BigDecimal.");
                    const peer = this.slots.get(first);
                    const options =
                        method.params[1] === MATH_CONTEXT
                            ? this.slots.get(second)
                            : method.params[1] === "I"
                              ? { scale: second, mode: this.slots.get(args[3]).name }
                              : {};
                    const result = decimalOperation(method.name, state, peer, options, fail);
                    return method.name === "compareTo" ? result : this.make(DECIMAL, result);
                }
                break;
            }
            case UUID:
                if (signature === "toString()Ljava/lang/String;") return state;
                break;
            case STRING_READER:
                if (signature === "close()V") {
                    state.closed = true;
                    return undefined;
                }
                requireFormat(!state.closed, "The Android StringReader is closed.");
                if (signature === "read()I")
                    return state.position < state.text.length ? state.text.charCodeAt(state.position++) : -1;
                if (signature === "read([CII)I" || signature === "read([C)I") {
                    const chars = this.machine.arraySlots.get(first);
                    const offset = second ?? 0;
                    const length = args[3] ?? chars?.length;
                    requireFormat(
                        first?.type === "[C" && chars && offset >= 0 && length >= 0 && offset + length <= chars.length,
                        "Invalid Android StringReader range."
                    );
                    if (length === 0) return 0;
                    const size = Math.min(length, state.text.length - state.position);
                    if (!size) return -1;
                    for (let i = 0; i < size; ++i) chars[offset + i] = state.text.charCodeAt(state.position++);
                    return size;
                }
                if (signature === "ready()Z") return 1;
                break;
            case STRING_WRITER: {
                if (signature === "toString()Ljava/lang/String;") return state;
                if (signature === "close()V" || signature === "flush()V") return undefined;
                if ((method.name === "write" || method.name === "append") && method.params.length) {
                    let value =
                        method.params[0] === "C" || method.params[0] === "I"
                            ? String.fromCharCode(first)
                            : first === null && method.name === "append"
                              ? "null"
                              : this.textValue(first);
                    if (method.params.length === 3) {
                        const end = method.name === "write" ? second + args[3] : args[3];
                        requireFormat(
                            second >= 0 && end >= second && end <= value.length,
                            "Invalid Android writer range."
                        );
                        value = value.slice(second, end);
                    }
                    requireFormat(
                        state.length + value.length <= 65536,
                        "Android StringWriter exceeded its supported size."
                    );
                    this.slots.set(receiver, state + value);
                    return method.name === "append" ? receiver : undefined;
                }
                break;
            }
            case PRINT_STREAM:
                if (
                    ["print", "println"].includes(method.name) &&
                    method.returnType === "V" &&
                    method.params.length <= 1
                ) {
                    let message = "";
                    if (method.params[0] === "Ljava/lang/Object;" && first !== null) {
                        const toString = { owner: OBJECT, name: "toString", params: [], returnType: STRING };
                        message = this.machine.invoke(0x6e, caller, toString, [first], budget, depth + 1);
                    } else if (method.params[0] === "C") {
                        message = String.fromCharCode(first);
                    } else if (method.params[0] === "Z") {
                        message = first ? "true" : "false";
                    } else if (first !== undefined) {
                        message = String(first);
                    }
                    this.log(state, message ?? "null", method.name);
                    return undefined;
                }
                break;
            case PATTERN:
                if (signature === "toString()Ljava/lang/String;" || signature === "pattern()Ljava/lang/String;")
                    return state.source;
                if (signature === "matcher(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;")
                    return this.make(MATCHER, {
                        pattern: receiver,
                        text: this.textValue(first),
                        position: 0,
                        matched: null,
                    });
                break;
            case MATCHER:
                if (signature === "pattern()Ljava/util/regex/Pattern;") return state.pattern;
                if (signature === "find(I)Z" || signature === "find()Z" || signature === "matches()Z") {
                    const entire = method.name === "matches";
                    if (signature === "find(I)Z")
                        requireFormat(first >= 0 && first <= state.text.length, "Invalid Android regex start index.");
                    state.matched = matchPattern(
                        this.slots.get(state.pattern),
                        state.text,
                        entire ? 0 : (first ?? state.position),
                        entire
                    );
                    state.position = state.matched
                        ? state.matched.end + Number(state.matched.start === state.matched.end)
                        : state.text.length + 1;
                    return Number(!!state.matched);
                }
                if (signature === "start()I" || signature === "end()I" || signature === "group()Ljava/lang/String;") {
                    if (!state.matched)
                        this.machine.raiseJavaException(ILLEGAL_STATE_EXCEPTION, "No Java regular expression match.");
                    if (method.name === "group") return state.text.slice(state.matched.start, state.matched.end);
                    return state.matched[method.name];
                }
                break;
            case ATOMIC_REFERENCE_ARRAY:
                if (signature === "length()I") return this.machine.arrayLength(state);
                if (signature === "get(I)Ljava/lang/Object;")
                    return this.machine.arrayAccess(state, first, "reference", null);
                if (signature === "set(ILjava/lang/Object;)V" || signature === "lazySet(ILjava/lang/Object;)V") {
                    this.machine.arrayAccess(state, first, "reference", () => second);
                    return undefined;
                }
                if (signature === "getAndSet(ILjava/lang/Object;)Ljava/lang/Object;") {
                    const previous = this.machine.arrayAccess(state, first, "reference", null);
                    this.machine.arrayAccess(state, first, "reference", () => second);
                    return previous;
                }
                if (signature === "compareAndSet(ILjava/lang/Object;Ljava/lang/Object;)Z") {
                    const previous = this.machine.arrayAccess(state, first, "reference", null);
                    if (!sameReference(previous, second)) return 0;
                    this.machine.arrayAccess(state, first, "reference", () => args[3]);
                    return 1;
                }
                break;
            case FLOAT:
            case DOUBLE:
                if (signature === "floatValue()F") return receiver.type === FLOAT ? state : toFloat(fromDouble(state));
                if (signature === "doubleValue()D")
                    return receiver.type === DOUBLE ? state : toDouble(fromFloat(state));
                if (signature === "intValue()I") {
                    const value = receiver.type === FLOAT ? fromFloat(state) : fromDouble(state);
                    return Number.isNaN(value) ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)));
                }
                break;
            case LONG:
                if (signature === "longValue()J") return state;
                if (signature === "intValue()I") return Number(BigInt.asIntN(32, state));
                if (signature === "doubleValue()D") return toDouble(Number(state));
                if (signature === "toString()Ljava/lang/String;") return String(state);
                break;
            case JAVA_RUNTIME:
                if (signature === "availableProcessors()I") return 1;
                break;
            case CLASS_LOADER:
                if (signature === "loadClass(Ljava/lang/String;)Ljava/lang/Class;")
                    return this.loadClass(first, false, budget, depth);
                break;
            case INTENT:
                if (signature === "getAction()Ljava/lang/String;") return state.action;
                if (signature === "getComponent()Landroid/content/ComponentName;") return state.component;
                if (signature === "hasCategory(Ljava/lang/String;)Z") return Number(state.categories.has(first));
                if (signature === "getExtras()Landroid/os/Bundle;") return state.extras;
                break;
            case COMPONENT:
                if (signature === "getPackageName()Ljava/lang/String;") return state.packageName;
                if (signature === "getClassName()Ljava/lang/String;") return this.className(state.type);
                break;
            case PACKAGE_MANAGER:
                if (
                    signature === "getActivityInfo(Landroid/content/ComponentName;I)Landroid/content/pm/ActivityInfo;"
                ) {
                    const component = this.slots.get(first);
                    const app = this.machine.android;
                    if (component?.packageName !== app.packageName || component.type !== app.descriptor)
                        this.machine.raiseJavaException(PACKAGE_NOT_FOUND, component?.type ?? "");
                    return this.make(ACTIVITY_INFO, {
                        configChanges: app.configChanges,
                        parentActivityName: app.parentActivityName,
                        metadata:
                            second & 0x80 && app.activityMetadata.size
                                ? this.make(BUNDLE, new Map(app.activityMetadata))
                                : null,
                    });
                }
                break;
            case COLOR_STATE_LIST:
                if (signature === "getDefaultColor()I") return this.colorStateDefault(receiver);
                if (signature === "isStateful()Z")
                    return Number(state.states[0]?.[0] !== undefined && state.states[0][0] !== 0);
                if (signature === "getColorForState([II)I") {
                    const selected = this.machine.arraySlots.get(first) ?? [];
                    const index = state.states.findIndex(item => {
                        for (const id of item) {
                            if (id === 0) break;
                            if (selected.includes(Math.abs(id)) !== id > 0) return false;
                        }
                        return true;
                    });
                    return state.colors[index] ?? second;
                }
                break;
            case TYPEFACE:
                if (signature === "getStyle()I") return state.style;
                if (signature === "isBold()Z") return state.style & 1;
                if (signature === "isItalic()Z") return (state.style >>> 1) & 1;
                break;
            case ACCESSIBILITY_MANAGER:
                // Android services are absent. The DOM surface exposes accessibility to Ladybird.
                if (signature === "isEnabled()Z" || signature === "isTouchExplorationEnabled()Z") return 0;
                break;
            case GESTURE_DETECTOR:
                if (signature === "isLongpressEnabled()Z") return Number(state.longPress);
                if (signature === "setIsLongpressEnabled(Z)V") {
                    state.longPress = !!first;
                    return undefined;
                }
                break;
            case VIEW_CONFIGURATION:
                if (signature === "getScaledTouchSlop()I") return 8;
                if (signature === "getScaledMinimumFlingVelocity()I") return 50;
                if (signature === "getScaledMaximumFlingVelocity()I") return 8000;
                break;
            case RESOURCES:
                if (signature === "getConfiguration()Landroid/content/res/Configuration;") return state;
                if (signature === "getDisplayMetrics()Landroid/util/DisplayMetrics;") return this.displayMetrics;
                if (signature === "newTheme()Landroid/content/res/Resources$Theme;") return this.make(THEME, new Map());
                if (signature === "obtainAttributes(Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;")
                    return this.obtainStyledAttributes(null, second, 0, this.attributeElement(first));
                if (
                    signature === "getColorStateList(I)Landroid/content/res/ColorStateList;" ||
                    signature ===
                        "getColorStateList(ILandroid/content/res/Resources$Theme;)Landroid/content/res/ColorStateList;"
                )
                    return this.colorStateList(this.resourceValue(first, second), second);
                if (signature === "getXml(I)Landroid/content/res/XmlResourceParser;")
                    return this.xmlAttributeSet(this.xmlResource(first), 0);
                if (signature === "getValue(ILandroid/util/TypedValue;Z)V") {
                    this.writeTypedValue(second, this.resourceValue(first, null, args[3]));
                    return undefined;
                }
                if (
                    signature === "getDimension(I)F" ||
                    signature === "getDimensionPixelSize(I)I" ||
                    signature === "getDimensionPixelOffset(I)I"
                ) {
                    const value = this.resourceValue(first);
                    requireFormat(value.type === ResourceType.dimension, "The Android resource is not a dimension.");
                    const pixels = dimensionPixels(value.data);
                    if (method.name === "getDimension") return toFloat(pixels);
                    if (method.name === "getDimensionPixelOffset") return pixels | 0;
                    return dimensionPixelSize(pixels);
                }
                if (signature === "getColor(I)I" || signature === "getColor(ILandroid/content/res/Resources$Theme;)I")
                    return this.colorStateDefault(this.colorStateList(this.resourceValue(first, second), second));
                if (
                    signature === "getDrawable(I)Landroid/graphics/drawable/Drawable;" ||
                    signature ===
                        "getDrawable(ILandroid/content/res/Resources$Theme;)Landroid/graphics/drawable/Drawable;"
                )
                    return this.drawable(this.resourceValue(first, second));
                if (
                    signature === "getString(I)Ljava/lang/String;" ||
                    signature === "getText(I)Ljava/lang/CharSequence;"
                ) {
                    const value = this.resourceValue(first);
                    requireFormat(value.type === ResourceType.string, "The Android resource is not text.");
                    return this.machine.android.resources.text(value.data);
                }
                break;
            case XML_PARSER: {
                const { events } = state.document;
                if (signature === "close()V") {
                    state.closed = true;
                    return undefined;
                }
                requireFormat(!state.closed, "The Android XML parser is closed.");
                if (signature === "next()I") {
                    state.index = Math.min(state.index + 1, events.length - 1);
                    return events[state.index].type;
                }
                const event = events[state.index];
                if (signature === "getEventType()I") return event.type;
                if (signature === "getDepth()I") return event.depth;
                if (signature === "getName()Ljava/lang/String;") return event.element?.name ?? null;
                if (signature === "getPositionDescription()Ljava/lang/String;")
                    return "Binary XML line " + (event.line ?? 0);
                if (signature === "getAttributeCount()I")
                    return event.type === 2 ? event.element.attributes.length : -1;
                if (
                    signature === "getAttributeNameResource(I)I" ||
                    signature === "getAttributeBooleanValue(IZ)Z" ||
                    signature === "getAttributeName(I)Ljava/lang/String;" ||
                    signature === "getAttributeResourceValue(II)I"
                ) {
                    requireFormat(
                        event.type === 2 && first >= 0 && first < event.element.attributes.length,
                        "Invalid Android XML attribute index."
                    );
                    const attribute = event.element.attributes[first];
                    if (signature === "getAttributeNameResource(I)I") return attribute.id | 0;
                    if (signature === "getAttributeName(I)Ljava/lang/String;") return attribute.name;
                    if (signature === "getAttributeBooleanValue(IZ)Z")
                        return attribute.value.type === ResourceType.boolean
                            ? Number(attribute.value.data !== 0)
                            : second;
                    return attribute.value.type === ResourceType.reference ? attribute.value.data | 0 : second;
                }
                if (signature === "getAttributeValue(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;") {
                    const attribute =
                        event.type === 2
                            ? event.element.attributes.find(item => item.namespace === first && item.name === second)
                            : null;
                    if (!attribute) return null;
                    const { raw, value } = attribute;
                    return (
                        raw ??
                        value.text ??
                        (value.type === ResourceType.reference ? "@" + value.data : String(value.data))
                    );
                }
                break;
            }
            case THEME:
                if (signature === "setTo(Landroid/content/res/Resources$Theme;)V") {
                    this.slots.set(receiver, new Map(this.slots.get(first)));
                    return undefined;
                }
                if (signature === "resolveAttribute(ILandroid/util/TypedValue;Z)Z") {
                    const fromTheme = state.get(first >>> 0);
                    const value = args[3]
                        ? this.machine.android.resources.resolve(fromTheme, this.resourceConfiguration, state)
                        : fromTheme;
                    if (value) this.writeTypedValue(second, value);
                    return Number(!!value);
                }
                if (signature === "obtainStyledAttributes([I)Landroid/content/res/TypedArray;")
                    return this.obtainStyledAttributes(receiver, first);
                if (signature === "obtainStyledAttributes(I[I)Landroid/content/res/TypedArray;")
                    return this.obtainStyledAttributes(receiver, second, first);
                if (
                    signature ===
                    "obtainStyledAttributes(Landroid/util/AttributeSet;[III)Landroid/content/res/TypedArray;"
                )
                    return this.obtainStyledAttributes(
                        receiver,
                        second,
                        args[4],
                        this.attributeElement(first),
                        args[3]
                    );
                if (signature === "applyStyle(IZ)V") {
                    this.applyStyle(receiver, first, second);
                    return undefined;
                }
                break;
            case TYPED_VALUE:
                if (signature === "getFloat()F") return state.get("data");
                if (signature === "getFraction(FF)F") {
                    const data = state.get("data");
                    const unit = data & 0xf;
                    return toFloat(
                        complexValue(data) * (unit === 0 ? fromFloat(first) : unit === 1 ? fromFloat(second) : 0)
                    );
                }
                if (signature === "getDimension(Landroid/util/DisplayMetrics;)F")
                    return toFloat(dimensionPixels(state.get("data")));
                break;
            case TYPED_ARRAY: {
                requireFormat(state !== null, "Android TypedArray has been recycled.");
                if (signature === "recycle()V") {
                    this.slots.set(receiver, null);
                    return undefined;
                }
                if (signature === "length()I") return state.length;
                if (signature === "getResources()Landroid/content/res/Resources;") return this.resources;
                if (signature === "getIndexCount()I") return state.filter(value => value !== null).length;
                if (signature === "getIndex(I)I") {
                    const indices = state.flatMap((value, index) => (value === null ? [] : [index]));
                    requireFormat(first >= 0 && first < indices.length, "Android TypedArray index out of bounds.");
                    return indices[first];
                }
                requireFormat(
                    Number.isInteger(first) && first >= 0 && first < state.length,
                    "Android TypedArray index out of bounds."
                );
                const value = state[first];
                if (signature === "hasValue(I)Z") return Number(value !== null);
                if (signature === "getResourceId(II)I") return value?.resourceId ? value.resourceId | 0 : second;
                if (signature === "getType(I)I") return value?.type ?? ResourceType.null;
                if (signature === "getFloat(IF)F") {
                    if (value?.type === ResourceType.float) return value.data | 0;
                    return value && value.type >= 0x10 && value.type <= 0x1f ? toFloat(value.data | 0) : second;
                }
                if (
                    signature === "getDimension(IF)F" ||
                    signature === "getDimensionPixelSize(II)I" ||
                    signature === "getDimensionPixelOffset(II)I"
                ) {
                    if (value?.type !== ResourceType.dimension) return second;
                    const pixels = dimensionPixels(value.data);
                    if (signature === "getDimension(IF)F") return toFloat(pixels);
                    if (signature === "getDimensionPixelOffset(II)I") return pixels | 0;
                    return dimensionPixelSize(pixels);
                }
                if (signature === "getBoolean(IZ)Z")
                    return value && value.type >= 0x10 && value.type <= 0x1f ? Number(value.data !== 0) : second;
                if (signature === "getInt(II)I" || signature === "getInteger(II)I" || signature === "getColor(II)I")
                    return value && value.type >= 0x10 && value.type <= 0x1f ? value.data | 0 : second;
                if (
                    signature === "getString(I)Ljava/lang/String;" ||
                    signature === "getText(I)Ljava/lang/CharSequence;"
                )
                    return value?.type === ResourceType.string
                        ? (value.text ?? this.machine.android.resources.text(value.data))
                        : null;
                if (signature === "getValue(ILandroid/util/TypedValue;)Z") {
                    if (value) this.writeTypedValue(second, value);
                    return Number(value !== null);
                }
                if (signature === "peekValue(I)Landroid/util/TypedValue;") {
                    if (!value) return null;
                    const output = this.make(TYPED_VALUE, new Map([["changingConfigurations", 0]]));
                    this.writeTypedValue(output, value);
                    return output;
                }
                if (signature === "getDrawable(I)Landroid/graphics/drawable/Drawable;")
                    return value ? this.drawable(value) : null;
                if (signature === "getColorStateList(I)Landroid/content/res/ColorStateList;")
                    return value ? this.colorStateList(value) : null;
                break;
            }
            case COLOR_DRAWABLE:
                if (signature === "getColor()I") return state;
                break;
            case LOCALE:
                if (signature === "clone()Ljava/lang/Object;") return this.make(LOCALE, state);
                if (signature === "toLanguageTag()Ljava/lang/String;") return state;
                if (signature === "getLanguage()Ljava/lang/String;") return state === "und" ? "" : state.split("-")[0];
                if (signature === "getCountry()Ljava/lang/String;")
                    return /^[a-z]{2,8}(?:-[A-Z][a-z]{3})?-([A-Z]{2}|[0-9]{3})(?:-|$)/.exec(state)?.[1] ?? "";
                if (signature === "getScript()Ljava/lang/String;")
                    return /^[a-z]{2,8}-([A-Z][a-z]{3})(?:-|$)/.exec(state)?.[1] ?? "";
                if (signature === "equals(Ljava/lang/Object;)Z") return Number(state === this.slots.get(first));
                break;
            case CONFIGURATION:
                if (signature === "setLocale(Ljava/util/Locale;)V") {
                    requireFormat(first?.type === LOCALE, "Android configuration requires a locale.");
                    state.set("locale", first);
                    return undefined;
                }
                if (signature === "setLayoutDirection(Ljava/util/Locale;)V") {
                    const language = this.slots.get(first)?.split("-")[0];
                    const rtl = ["ar", "fa", "he", "ps", "ur", "yi"].includes(language);
                    state.set("screenLayout", ((state.get("screenLayout") ?? 0) & ~0xc0) | (rtl ? 0x80 : 0x40));
                    return undefined;
                }
                if (signature === "setTo(Landroid/content/res/Configuration;)V") {
                    const source = this.slots.get(first);
                    requireFormat(source instanceof Map, "Invalid Android configuration to copy.");
                    this.slots.set(receiver, new Map(source));
                    return undefined;
                }
                break;
            case FRAGMENT_MANAGER:
                if (signature === "findFragmentByTag(Ljava/lang/String;)Landroid/app/Fragment;")
                    return state.fragments.get(first) ?? null;
                if (signature === "beginTransaction()Landroid/app/FragmentTransaction;")
                    return this.make(FRAGMENT_TRANSACTION, { manager: state, added: [], committed: false });
                if (signature === "executePendingTransactions()Z") {
                    const batch = state.pending.splice(0);
                    for (const [fragment, tag] of batch) {
                        const record = this.slots.get(fragment);
                        requireFormat(
                            record && !record.activity && !state.fragments.has(tag) && state.fragments.size < 32,
                            "Invalid Android fragment attachment."
                        );
                        record.activity = state.activity;
                        state.fragments.set(tag, fragment);
                        for (const [callback, parameter] of [
                            ["onAttach(Landroid/app/Activity;)V", state.activity],
                            ["onCreate(Landroid/os/Bundle;)V", null],
                        ]) {
                            const handler = this.machine.findMethod(fragment.type, callback);
                            if (handler) this.machine.execute(handler, [fragment, parameter], budget, depth + 1);
                        }
                    }
                    return Number(batch.length > 0);
                }
                break;
            case FRAGMENT_TRANSACTION:
                if (signature === "add(Landroid/app/Fragment;Ljava/lang/String;)Landroid/app/FragmentTransaction;") {
                    requireFormat(
                        !state.committed && state.added.length < 32 && first && typeof second === "string",
                        "Invalid Android fragment transaction."
                    );
                    state.added.push([first, second]);
                    return receiver;
                }
                if (signature === "commit()I") {
                    const manager = state.manager;
                    requireFormat(
                        !state.committed && manager.pending.length + state.added.length <= 32,
                        "Invalid Android fragment transaction commit."
                    );
                    state.committed = true;
                    manager.pending.push(...state.added);
                    return -1; // A transaction outside the back stack has no entry ID.
                }
                break;
            case LAYOUT_TRANSITION:
                if (
                    signature === "enableTransitionType(I)V" ||
                    signature === "disableTransitionType(I)V" ||
                    signature === "isTransitionTypeEnabled(I)Z"
                ) {
                    requireFormat(first >= 0 && first <= 4, "Invalid Android layout transition type.");
                    const bit = 1 << first;
                    if (method.name === "isTransitionTypeEnabled") return Number(!!(state & bit));
                    this.slots.set(receiver, method.name === "enableTransitionType" ? state | bit : state & ~bit);
                    return undefined;
                }
                break;
            case WINDOW_INSETS:
                if (signature === "isConsumed()Z") return Number(state.consumed);
                if (signature === "isRound()Z") return 0;
                if (signature === "hasSystemWindowInsets()Z") return Number(state.edges.some(value => value !== 0));
                if (signature === "getSystemWindowInsetLeft()I") return state.edges[0];
                if (signature === "getSystemWindowInsetTop()I") return state.edges[1];
                if (signature === "getSystemWindowInsetRight()I") return state.edges[2];
                if (signature === "getSystemWindowInsetBottom()I") return state.edges[3];
                if (signature === "consumeSystemWindowInsets()Landroid/view/WindowInsets;") return this.consumedInsets;
                if (
                    signature === "consumeStableInsets()Landroid/view/WindowInsets;" ||
                    signature === "consumeDisplayCutout()Landroid/view/WindowInsets;"
                )
                    return receiver;
                if (
                    signature === "getStableInsetLeft()I" ||
                    signature === "getStableInsetTop()I" ||
                    signature === "getStableInsetRight()I" ||
                    signature === "getStableInsetBottom()I"
                )
                    return 0;
                if (signature === "replaceSystemWindowInsets(IIII)Landroid/view/WindowInsets;")
                    return this.make(WINDOW_INSETS, { edges: args.slice(1), consumed: false });
                break;
            case WINDOW:
                if (signature === "getDecorView()Landroid/view/View;") return this.machine.android.decorView();
                if (signature === "peekDecorView()Landroid/view/View;") return this.machine.android.decor;
                if (signature === "findViewById(I)Landroid/view/View;")
                    return this.machine.android.findView(this.machine.android.decorView(), first);
                if (signature === "setContentView(Landroid/view/View;)V") {
                    this.machine.android.setContent(first, true);
                    return undefined;
                }
                if (signature === "getCallback()Landroid/view/Window$Callback;") return state.callback;
                if (signature === "setBackgroundDrawable(Landroid/graphics/drawable/Drawable;)V") {
                    requireFormat(
                        first === null || this.accepts(first, DRAWABLE),
                        "Invalid Android window background."
                    );
                    state.background = first;
                    return undefined;
                }
                if (signature === "setCallback(Landroid/view/Window$Callback;)V") {
                    state.callback = first;
                    return undefined;
                }
                if (signature === "addFlags(I)V") {
                    state.flags |= first;
                    return undefined;
                }
                if (signature === "clearFlags(I)V") {
                    state.flags &= ~first;
                    return undefined;
                }
                if (signature === "setFlags(II)V") {
                    state.flags = (state.flags & ~second) | (first & second);
                    return undefined;
                }
                break;
            case INFLATER:
                if (
                    signature === "inflate(ILandroid/view/ViewGroup;Z)Landroid/view/View;" ||
                    signature === "inflate(ILandroid/view/ViewGroup;)Landroid/view/View;"
                ) {
                    return this.inflate(first, state.context, second, args[3] ?? second !== null, budget, depth);
                }
                if (signature === "getContext()Landroid/content/Context;") return state.context;
                if (
                    signature === "getFactory()Landroid/view/LayoutInflater$Factory;" ||
                    signature === "getFactory2()Landroid/view/LayoutInflater$Factory2;"
                )
                    return state.factory;
                if (signature === "setFactory2(Landroid/view/LayoutInflater$Factory2;)V") {
                    requireFormat(
                        state.factory === null && first !== null,
                        "Android LayoutInflater factory is already set or invalid."
                    );
                    state.factory = first;
                    return undefined;
                }
                break;
            case PREFERENCES:
            case PREFERENCES_EDITOR:
                return this.invokePreferences(receiver, state, signature, first, second);
            case MAP_VALUES:
            case MAP_ENTRIES:
                if (
                    receiver.type === MAP_VALUES &&
                    signature === "removeAll(Ljava/util/Collection;)Z" &&
                    first?.type === SINGLETON_SET
                ) {
                    const item = this.slots.get(first);
                    let removed = false;
                    for (const [key, value] of [...state]) {
                        if (this.equals(value, item, budget, depth)) removed = state.delete(key) || removed;
                    }
                    return Number(removed);
                }
                if (signature === "size()I") return state.size;
                if (signature === "isEmpty()Z") return Number(state.size === 0);
                if (signature === "iterator()Ljava/util/Iterator;") {
                    const values =
                        receiver.type === MAP_VALUES
                            ? [...state.values()]
                            : [...state.keys()].map(key => this.make(MAP_ENTRY, { key, map: state }));
                    return this.make(SNAPSHOT_ITERATOR, { values, index: 0, map: state });
                }
                break;
            case MAP_ENTRY:
                if (signature === "getKey()Ljava/lang/Object;") return state.key;
                if (signature === "getValue()Ljava/lang/Object;") return state.map.get(state.key) ?? null;
                break;
            case LIST_ITERATOR:
                if (signature === "hasNext()Z") return Number(state.index < state.length);
                if (signature === "next()Ljava/lang/Object;") {
                    requireFormat(state.index < state.length, "Java iterator has no remaining elements.");
                    if (!Array.isArray(state.source))
                        return this.machine.arrayAccess(state.source, state.index++, "reference", null);
                    requireFormat(state.source.length === state.length, "Java list was modified during iteration.");
                    return state.source[state.index++];
                }
                break;
            case SET_ITERATOR:
                if (signature === "hasNext()Z" || signature === "next()Ljava/lang/Object;") {
                    if (!state.done && state.next === null) {
                        const item = state.iterator.next();
                        state.done = item.done;
                        state.next = item.done ? null : item;
                    }
                    if (signature === "hasNext()Z") return Number(!state.done);
                    requireFormat(!state.done, "Java set iterator is exhausted.");
                    state.last = state.next.value;
                    state.next = null;
                    state.remove = true;
                    return state.last;
                }
                if (signature === "remove()V") {
                    requireFormat(state.remove, "Java set iterator has no current item.");
                    state.values.delete(state.last);
                    state.remove = false;
                    return undefined;
                }
                break;
            case SNAPSHOT_ITERATOR:
                if (signature === "hasNext()Z") return Number(state.index < state.values.length);
                if (signature === "next()Ljava/lang/Object;") {
                    requireFormat(state.index < state.values.length, "Java iterator has no remaining elements.");
                    requireFormat(
                        !state.map || state.map.size === state.values.length,
                        "Java map was modified during iteration."
                    );
                    return state.values[state.index++];
                }
                break;
            case SYNCHRONIZED_MAP:
                return this.invoke(opcode, method, [state, ...args.slice(1)], caller, budget, depth);
            case THREAD_RANDOM: {
                const word = new Uint32Array(1);
                if (signature === "nextInt()I") return crypto.getRandomValues(word)[0] | 0;
                if (signature === "nextInt(I)I" || signature === "nextInt(II)I") {
                    const low = second === undefined ? 0 : first;
                    const upper = second ?? first;
                    const range = upper - low;
                    requireFormat(range > 0, "Invalid Java random interval.");
                    const limit = Math.floor(0x100000000 / range) * range;
                    let value;
                    do {
                        value = crypto.getRandomValues(word)[0];
                    } while (value >= limit);
                    return low + (value % range);
                }
                break;
            }
            case HANDLER:
                if (signature === "getLooper()Landroid/os/Looper;") return state;
                break;
            case BOOLEAN:
                if (signature === "booleanValue()Z") return state;
                break;
            case INTEGER:
                if (signature === "intValue()I") return state;
                break;
            case BUNDLE:
                if (signature === "isEmpty()Z") return Number(state.size === 0);
                if (signature === "containsKey(Ljava/lang/String;)Z") return Number(state.has(first));
                if (signature === "getParcelable(Ljava/lang/String;)Landroid/os/Parcelable;") {
                    const entry = state.get(first);
                    return entry && this.machine.acceptsReference(entry, "Landroid/os/Parcelable;") ? entry : null;
                }
                if (signature === "getString(Ljava/lang/String;)Ljava/lang/String;") {
                    const entry = state.get(first);
                    return typeof entry === "string" ? entry : null;
                }
                if (signature === "remove(Ljava/lang/String;)V") {
                    state.delete(first);
                    return undefined;
                }
                if (signature === "getBundle(Ljava/lang/String;)Landroid/os/Bundle;") {
                    const bundle = state.get(first);
                    return bundle?.type === BUNDLE ? bundle : null;
                }
                if (
                    signature === "putParcelable(Ljava/lang/String;Landroid/os/Parcelable;)V" ||
                    signature === "putString(Ljava/lang/String;Ljava/lang/String;)V" ||
                    signature === "putBundle(Ljava/lang/String;Landroid/os/Bundle;)V"
                ) {
                    requireFormat(
                        state.has(first) || state.size < MAX_COLLECTION_SIZE,
                        "Android bundle exceeds its supported size."
                    );
                    state.set(first, second);
                    return undefined;
                }
                break;
            case LOOPER:
                if (signature === "getThread()Ljava/lang/Thread;") return this.thread;
                break;
            case DECIMAL_SYMBOLS:
                if (signature === "getDecimalSeparator()C" || signature === "getGroupingSeparator()C") {
                    const parts = new Intl.NumberFormat().formatToParts(1234.5);
                    const part = parts.find(
                        part => part.type === (method.name === "getDecimalSeparator" ? "decimal" : "group")
                    );
                    requireFormat(part, "Java locale has no decimal or grouping separator.");
                    return part.value.charCodeAt(0);
                }
                break;
            case WEAK_REFERENCE:
                if (signature === "get()Ljava/lang/Object;") return state?.deref() ?? null;
                break;
            case ATOMIC_INTEGER:
            case ATOMIC_REFERENCE:
                if (signature === "getAndSet(Ljava/lang/Object;)Ljava/lang/Object;") {
                    this.slots.set(receiver, first);
                    return state;
                }
                if (signature === "get()I" || signature === "get()Ljava/lang/Object;") return state;
                if (signature === "set(I)V" || signature === "set(Ljava/lang/Object;)V") {
                    this.slots.set(receiver, first);
                    return undefined;
                }
                if (signature === "getAndIncrement()I" || signature === "incrementAndGet()I") {
                    const next = (state + 1) | 0;
                    this.slots.set(receiver, next);
                    return method.name === "getAndIncrement" ? state : next;
                }
                if (
                    signature === "compareAndSet(II)Z" ||
                    signature === "compareAndSet(Ljava/lang/Object;Ljava/lang/Object;)Z"
                ) {
                    if (!sameReference(state, first)) return 0;
                    this.slots.set(receiver, second);
                    return 1;
                }
                break;
            case ARRAY_VIEW:
                if (signature === "toArray()[Ljava/lang/Object;") {
                    const source = this.machine.arraySlots.get(state);
                    const output = this.machine.newArray("[Ljava/lang/Object;", source.length);
                    const values = this.machine.arraySlots.get(output);
                    source.forEach((item, index) => {
                        values[index] = item;
                    });
                    return output;
                }
                if (signature === "size()I") return this.machine.arrayLength(state);
                if (signature === "isEmpty()Z") return Number(this.machine.arrayLength(state) === 0);
                if (signature === "get(I)Ljava/lang/Object;")
                    return this.machine.arrayAccess(state, first, "reference", null);
                if (signature === "set(ILjava/lang/Object;)Ljava/lang/Object;") {
                    const previous = this.machine.arrayAccess(state, first, "reference", null);
                    this.machine.arrayAccess(state, first, "reference", () => second);
                    return previous;
                }
                break;
            case ARRAY_DEQUE:
                if (signature === "push(Ljava/lang/Object;)V") {
                    requireFormat(
                        first !== null && state.length < MAX_COLLECTION_SIZE,
                        "Invalid or excessive Java deque entry."
                    );
                    state.unshift(first);
                    return undefined;
                }
                if (signature === "peek()Ljava/lang/Object;" || signature === "peekFirst()Ljava/lang/Object;")
                    return state[0] ?? null;
                if (signature === "pop()Ljava/lang/Object;" || signature === "removeFirst()Ljava/lang/Object;") {
                    requireFormat(state.length, "Java deque is empty.");
                    return state.shift();
                }
                if (signature === "addLast(Ljava/lang/Object;)V" || signature === "add(Ljava/lang/Object;)Z") {
                    requireFormat(
                        first !== null && state.length < MAX_COLLECTION_SIZE,
                        "Invalid or excessive Java deque entry."
                    );
                    state.push(first);
                    return signature.endsWith("Z") ? 1 : undefined;
                }
                if (signature === "peekLast()Ljava/lang/Object;") return state.at(-1) ?? null;
                if (signature === "pollFirst()Ljava/lang/Object;") return state.shift() ?? null;
                if (signature === "removeLast()Ljava/lang/Object;") {
                    requireFormat(state.length, "Java deque is empty.");
                    return state.pop();
                }
                if (signature === "size()I") return state.length;
                if (signature === "isEmpty()Z") return Number(state.length === 0);
                break;
            case ARRAY_LIST:
            case COPY_ON_WRITE_LIST:
                if (signature === "addAll(Ljava/util/Collection;)Z") {
                    const values = this.collectionValues(first, caller, budget, depth);
                    requireFormat(
                        state.length + values.length <= MAX_COLLECTION_SIZE,
                        "Java list exceeds its supported size."
                    );
                    state.push(...values);
                    return Number(values.length !== 0);
                }
                if (signature === "clear()V") {
                    state.length = 0;
                    return undefined;
                }
                if (signature === "toArray()[Ljava/lang/Object;") {
                    const result = this.machine.newArray("[Ljava/lang/Object;", state.length);
                    const slots = this.machine.arraySlots.get(result);
                    for (let i = 0; i < state.length; ++i) slots[i] = state[i];
                    return result;
                }
                if (signature === "toArray([Ljava/lang/Object;)[Ljava/lang/Object;") {
                    requireFormat(this.machine.arraySlots.has(first), "Java List.toArray requires a reference array.");
                    const result =
                        this.machine.arrayLength(first) >= state.length
                            ? first
                            : this.machine.newArray(first.type, state.length);
                    const slots = this.machine.arraySlots.get(result);
                    for (let i = 0; i < state.length; ++i)
                        slots[i] = this.machine.valueForType(result.type.slice(1), state[i]);
                    if (slots.length > state.length) slots[state.length] = null;
                    return result;
                }
                if (signature === "add(Ljava/lang/Object;)Z") {
                    requireFormat(state.length < MAX_COLLECTION_SIZE, "Java list exceeds its supported size.");
                    state.push(first);
                    return 1;
                }
                if (signature === "size()I") return state.length;
                if (signature === "isEmpty()Z") return Number(state.length === 0);
                if (signature === "remove(I)Ljava/lang/Object;") {
                    requireFormat(first >= 0 && first < state.length, "Invalid Java list index.");
                    return state.splice(first, 1)[0];
                }
                if (signature === "get(I)Ljava/lang/Object;") {
                    requireFormat(first >= 0 && first < state.length, "Invalid Java list index.");
                    return state[first];
                }
                break;
            case UNMODIFIABLE_LIST:
                if (signature === "size()I") return state.length;
                if (signature === "isEmpty()Z") return Number(state.length === 0);
                if (signature === "get(I)Ljava/lang/Object;") {
                    requireFormat(first >= 0 && first < state.length, "Invalid Java list index.");
                    return state[first];
                }
                break;
            case UNMODIFIABLE_MAP:
                if (signature === "get(Ljava/lang/Object;)Ljava/lang/Object;") return state.get(first) ?? null;
                if (signature === "containsKey(Ljava/lang/Object;)Z") return Number(state.has(first));
                if (signature === "size()I") return state.size;
                if (signature === "isEmpty()Z") return Number(state.size === 0);
                break;
            case SINGLETON_SET:
                if (signature === "size()I") return 1;
                if (signature === "isEmpty()Z") return 0;
                if (signature === "contains(Ljava/lang/Object;)Z")
                    return Number(this.equals(first, state, budget, depth));
                break;
            case WEAK_MAP_KEYS:
                if (signature === "iterator()Ljava/util/Iterator;") {
                    const values = [];
                    for (const reference of state.records) {
                        const key = reference.deref();
                        if (key) values.push(key === state.nullKey ? null : key);
                        else state.records.delete(reference);
                    }
                    return this.make(SNAPSHOT_ITERATOR, { values, index: 0 });
                }
                break;
            case WEAK_HASH_MAP: {
                if (signature === "keySet()Ljava/util/Set;") return this.make(WEAK_MAP_KEYS, state);
                if (signature === "size()I" || signature === "isEmpty()Z") {
                    for (const reference of state.records) {
                        if (!reference.deref()) state.records.delete(reference);
                    }
                    return signature === "size()I" ? state.records.size : Number(state.records.size === 0);
                }
                requireFormat(first === null || (first && typeof first === "object"), "Unsupported Java weak map key.");
                const key = first ?? state.nullKey;
                const record = state.keys.get(key);
                if (signature === "get(Ljava/lang/Object;)Ljava/lang/Object;") return record?.value ?? null;
                if (signature === "containsKey(Ljava/lang/Object;)Z") return Number(!!record);
                if (signature === "put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;") {
                    const previous = record?.value ?? null;
                    if (record) {
                        record.value = second;
                    } else {
                        requireFormat(
                            state.records.size < MAX_COLLECTION_SIZE,
                            "Java weak map exceeds its supported size."
                        );
                        const reference = new WeakRef(key);
                        state.records.add(reference);
                        state.keys.set(key, { value: second, reference });
                    }
                    return previous;
                }
                if (signature === "remove(Ljava/lang/Object;)Ljava/lang/Object;") {
                    if (record) {
                        state.records.delete(record.reference);
                        state.keys.delete(key);
                    }
                    return record?.value ?? null;
                }
                break;
            }
            case IDENTITY_MAP:
                if (typeof first === "string") throw new Error("Java string identity keys are unsupported.");
            // Fall through to the map operations.
            case CONCURRENT_MAP:
                if (
                    [
                        "get(Ljava/lang/Object;)Ljava/lang/Object;",
                        "containsKey(Ljava/lang/Object;)Z",
                        "remove(Ljava/lang/Object;)Ljava/lang/Object;",
                        "put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;",
                        "putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;",
                    ].includes(signature) &&
                    (first === null || second === null) &&
                    receiver.type === CONCURRENT_MAP
                )
                    this.machine.raiseJavaException(NULL_POINTER_EXCEPTION, null);
                if (signature === "putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;") {
                    if (state.has(first)) return state.get(first);
                    requireFormat(state.size < MAX_COLLECTION_SIZE, "Java map exceeds its supported size.");
                    state.set(first, second);
                    return null;
                }
            // Fall through to the per-thread map operations.
            case HASH_MAP:
            case LINKED_HASH_MAP:
            case HASH_SET:
            case LINKED_HASH_SET:
            case SET_FROM_MAP:
            case COPY_ON_WRITE_SET:
                if (signature === "clear()V") {
                    state.clear();
                    return undefined;
                }
                if (signature === "remove(Ljava/lang/Object;)Ljava/lang/Object;") {
                    const previous = state.get(first) ?? null;
                    state.delete(first);
                    return previous;
                }
                if (signature === "remove(Ljava/lang/Object;)Z") return Number(state.delete(first));
                if (signature === "size()I") return state.size;
                if (signature === "isEmpty()Z") return Number(state.size === 0);
                if (signature === "get(Ljava/lang/Object;)Ljava/lang/Object;") {
                    const original = state.get(first);
                    if (original !== undefined && this.accessOrderedMaps.has(state)) {
                        state.delete(first);
                        state.set(first, original);
                    }
                    return original ?? null;
                }
                if (signature === "put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;") {
                    requireFormat(
                        state.has(first) || state.size < MAX_COLLECTION_SIZE,
                        "Java map exceeds its supported size."
                    );
                    const previous = state.get(first) ?? null;
                    if (this.accessOrderedMaps.has(state)) state.delete(first);
                    state.set(first, second);
                    return previous;
                }
                if (signature === "values()Ljava/util/Collection;") return this.make(MAP_VALUES, state);
                if (signature === "entrySet()Ljava/util/Set;") return this.make(MAP_ENTRIES, state);
                if (signature === "putAll(Ljava/util/Map;)V") {
                    const source = this.slots.get(first);
                    requireFormat(source instanceof Map, "Unsupported Java map source.");
                    requireFormat(
                        state.size + [...source.keys()].filter(key => !state.has(key)).length <= MAX_COLLECTION_SIZE,
                        "Java map exceeds its supported size."
                    );
                    for (const [key, value] of source) state.set(key, value);
                    return undefined;
                }
                if (signature === "containsKey(Ljava/lang/Object;)Z" || signature === "contains(Ljava/lang/Object;)Z")
                    return Number(state.has(first));
                if (signature === "add(Ljava/lang/Object;)Z") {
                    const exists = state.has(first);
                    requireFormat(exists || state.size < MAX_COLLECTION_SIZE, "Java set exceeds its supported size.");
                    state.set(first, receiver.type === SET_FROM_MAP ? this.trueValue : first);
                    return Number(!exists);
                }
                break;
        }
        return UNHANDLED;
    }
}
