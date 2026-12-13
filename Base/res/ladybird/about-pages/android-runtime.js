/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { requireFormat } from "./android-binary.js";
import { DexFile, signatureOf } from "./android-dex.js";
import { JavaRuntime, UNHANDLED, dimensionPixels } from "./android-java.js";
import { DexMachine } from "./android-vm.js";
import { fromFloat, toFloat } from "./android-graphics.js";
import { ResourceType } from "./android-resources.js";

const OBJECT = "Ljava/lang/Object;";
const ACTIVITY = "Landroid/app/Activity;";
const APPLICATION = "Landroid/app/Application;";
const CONTEXT = "Landroid/content/Context;";
const CONTEXT_THEME_WRAPPER = "Landroid/view/ContextThemeWrapper;";
const CONTEXT_WRAPPER = "Landroid/content/ContextWrapper;";
const ANDROID_NAMESPACE = "http://schemas.android.com/apk/res/android";
const VIEW = "Landroid/view/View;";
const VIEW_GROUP = "Landroid/view/ViewGroup;";
const TEXT_VIEW = "Landroid/widget/TextView;";
const IMAGE_VIEW = "Landroid/widget/ImageView;";
const IMAGE_BUTTON = "Landroid/widget/ImageButton;";
const EDIT_TEXT = "Landroid/widget/EditText;";
const FRAME_LAYOUT = "Landroid/widget/FrameLayout;";
const CONTENT_ID = 0x01020002; // android.R.id.content
const BUTTON = "Landroid/widget/Button;";
const LINEAR_LAYOUT = "Landroid/widget/LinearLayout;";
const INTEGER = "Ljava/lang/Integer;";
const paddingIndexes = new Map([
    ["getPaddingLeft()I", 0],
    ["getPaddingStart()I", 0],
    ["getPaddingTop()I", 1],
    ["getPaddingRight()I", 2],
    ["getPaddingEnd()I", 2],
    ["getPaddingBottom()I", 3],
]);
const TEXT_WATCHER = "Landroid/text/TextWatcher;";
const CLICK_LISTENER = "Landroid/view/View$OnClickListener;";
const START = "onCreate(Landroid/os/Bundle;)V";
const CREATE_VIEW =
    "onCreateView(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;";
const INFLATE_CONSTRUCTOR = "<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V";
const CLICK = "onClick(Landroid/view/View;)V";
const LONG_CLICK = "onLongClick(Landroid/view/View;)Z";
const SET_CONTENT_VIEW = "setContentView(Landroid/view/View;)V";
const MAX_VIEWS = 256;
const viewParents = new Map([
    [VIEW, OBJECT],
    [VIEW_GROUP, VIEW],
    [TEXT_VIEW, VIEW],
    [BUTTON, TEXT_VIEW],
    [EDIT_TEXT, TEXT_VIEW],
    [IMAGE_VIEW, VIEW],
    [IMAGE_BUTTON, IMAGE_VIEW],
    [LINEAR_LAYOUT, VIEW_GROUP],
    [FRAME_LAYOUT, VIEW_GROUP],
    ["Landroid/widget/HorizontalScrollView;", FRAME_LAYOUT],
    ["Landroid/widget/ScrollView;", FRAME_LAYOUT],
    ["Landroid/widget/TableLayout;", LINEAR_LAYOUT],
    ["Landroid/widget/TableRow;", LINEAR_LAYOUT],
    ["Landroid/widget/Space;", VIEW],
]);
const viewTypes = new Map([...viewParents.keys()].map(type => [type.slice(type.lastIndexOf("/") + 1, -1), type]));
const parents = new Map([
    [ACTIVITY, CONTEXT_THEME_WRAPPER],
    [APPLICATION, CONTEXT_WRAPPER],
    [CONTEXT_THEME_WRAPPER, CONTEXT_WRAPPER],
    [CONTEXT_WRAPPER, CONTEXT],
    [CONTEXT, OBJECT],
    ...viewParents,
    ["Ljava/lang/String;", OBJECT],
    [INTEGER, "Ljava/lang/Number;"],
    ["Ljava/lang/Number;", OBJECT],
]);
const nativeInterfaces = new Map([
    [VIEW_GROUP, ["Landroid/view/ViewParent;"]],
    [ACTIVITY, ["Landroid/view/Window$Callback;"]],
    ["Ljava/lang/String;", ["Ljava/lang/CharSequence;", "Ljava/lang/Comparable;"]],
]);

export class AndroidActivity {
    constructor(apk) {
        const dex = new DexFile(apk.dex);
        this.descriptor = apk.activity;
        this.packageName = apk.packageName;
        this.resources = apk.resources;
        this.resourceFiles = apk.resourceFiles;
        this.applicationTheme = apk.applicationTheme;
        this.activityTheme = apk.activityTheme;
        this.activityLabel = apk.activityLabel;
        this.parentActivityName = apk.parentActivityName;
        this.activityMetadata = apk.activityMetadata;
        this.configChanges = apk.activityConfigChanges;
        this.applicationType = apk.application;
        this.application = null;
        this.activity = null;
        this.views = new WeakSet();
        this.baseContexts = new WeakMap();
        this.contextThemes = new WeakMap();
        this.viewCount = 0;
        this.content = null;
        this.decor = null;
        this.contentHost = null;
        this.animationQueue = [];
        this.animationsRun = 0;
        this.machine = new DexMachine(dex, this);
        this.java = new JavaRuntime(this.machine);
        requireFormat(dex.classDefinition(this.descriptor), "The launcher activity is missing from classes.dex.");
        requireFormat(
            this.machine.lineage(this.descriptor).includes(ACTIVITY),
            "The launcher must extend Android Activity."
        );
    }

    start() {
        if (this.applicationType) {
            requireFormat(
                this.machine.isSubtype(this.applicationType, APPLICATION),
                "The manifest application must extend Android Application."
            );
            this.machine.construct(this.applicationType, application => {
                this.application = application;
            });
            if (this.machine.findMethod(this.applicationType, "onCreate()V"))
                this.machine.run("onCreate()V", [this.application]);
        } else {
            this.application = this.java.make(APPLICATION, null);
        }
        this.machine.construct(this.descriptor, activity => {
            this.activity = activity;
        });
        requireFormat(this.activity.initialized, "The launcher did not initialize its Activity superclass.");
        this.machine.run(START, [this.activity, null], true);
        this.applyWindowInsets();
        this.java.fragmentActivityCreated();
        this.java.drainUiQueue();
        requireFormat(this.content !== null, "The launcher did not attach a supported view.");
        return this.content;
    }

    hasClick(view) {
        return !!(view.listener || view.xmlClick);
    }

    click(view, long = false) {
        const listener = long ? view.longListener : view.listener;
        requireFormat(
            this.views.has(view) && (listener || (!long && view.xmlClick)),
            "This view has no supported click listener."
        );
        let root = view;
        while (root !== this.content && root.parent) {
            requireFormat(!root.visibility && root.enabled !== false, "The clicked Android view is inactive.");
            root = root.parent;
        }
        requireFormat(!root.visibility && root.enabled !== false, "The clicked Android root is inactive.");
        requireFormat(root === this.content, "The clicked view is detached.");
        if (listener) {
            this.machine.run(long ? LONG_CLICK : CLICK, [listener, view]);
        } else {
            const signature = view.xmlClick + "(Landroid/view/View;)V";
            let context = view.context;
            let callback;
            for (; context; context = this.baseContexts.get(context)) {
                const method = this.machine.findMethod(context.type, signature);
                if (method?.accessFlags & 1) {
                    callback = method;
                    break;
                }
            }
            requireFormat(callback, "Missing Android XML click handler " + view.xmlClick + ".");
            this.machine.runUiCallback(budget => this.machine.execute(callback, [context, view], budget, 0));
        }
        this.java.drainUiQueue();
        return this.content;
    }

    editText(view, value, start, end) {
        requireFormat(
            this.views.has(view) && view.edit && view.keyListener !== null,
            "That Android view is not editable."
        );
        this.machine.runUiCallback(budget => this.replaceText(view, 0, view.text.length, value, null, budget, 0));
        view.selectionStart = Math.min(start, view.text.length);
        view.selectionEnd = Math.min(end, view.text.length);
        this.java.drainUiQueue();
        return this.content;
    }

    animationFrame() {
        this.java.runReadyWorkers();
        if (this.pendingInsets) this.applyWindowInsets();
        const frame = this.animationQueue.splice(0);
        for (const { runnable } of frame) {
            requireFormat(++this.animationsRun <= 1024, "The APK exceeded the Android animation callback limit.");
            this.machine.run("run()V", [runnable]);
        }
        this.java.drainUiQueue();
        return this.content;
    }

    nativeParent(type) {
        return parents.get(type) ?? this.java.parent(type);
    }

    nativeInterfaces(type) {
        return nativeInterfaces.get(type) ?? this.java.interfaces(type);
    }

    isAssignable(value, target) {
        if (value === null) return true;
        if (typeof value === "string") return this.machine.isSubtype("Ljava/lang/String;", target);
        return (
            ((this.views.has(value) || this.baseContexts.has(value)) && this.machine.isSubtype(value.type, target)) ||
            this.java.accepts(value, target)
        );
    }

    allocate(type) {
        if (type === CONTEXT_THEME_WRAPPER || type === CONTEXT_WRAPPER) {
            const context = { type };
            this.baseContexts.set(context, null);
            return context;
        }
        const javaObject = this.java.allocate(type);
        if (javaObject) return javaObject;
        requireFormat(viewParents.has(type), "Unsupported Android class: " + type + ".");
        return this.createView({ type });
    }

    createView(view) {
        requireFormat(++this.viewCount <= MAX_VIEWS, "The APK exceeded the Android view limit.");
        Object.assign(view, {
            initialized: false,
            parent: null,
            listener: null,
            text: "",
            id: -1,
            padding: [0, 0, 0, 0],
            children: this.machine.isSubtype(view.type, VIEW_GROUP) ? [] : null,
            vertical: view.type === "Landroid/widget/TableLayout;",
            button: this.machine.isSubtype(view.type, BUTTON) || this.machine.isSubtype(view.type, IMAGE_BUTTON),
            edit: this.machine.isSubtype(view.type, EDIT_TEXT),
        });
        this.views.add(view);
        return view;
    }

    inflateLayout(resourceId, context, root, attach, factory, budget, depth) {
        requireFormat(!root || (this.views.has(root) && root.children), "Invalid Android layout root.");
        requireFormat(root || !attach, "An Android layout cannot attach without a root.");
        const document = this.java.xmlResource(resourceId);
        const handled = factory && this.machine.findMethod(factory.type, CREATE_VIEW);
        requireFormat(!factory || handled, "Invalid Android LayoutInflater factory callback.");
        const documents = new Set([document]);
        const inflate = (source, element, parent, level) => {
            requireFormat(level < 64, "The APK exceeded the Android layout nesting limit.");
            if (element.name === "include") {
                requireFormat(parent?.children, "An Android layout include requires a parent.");
                const target = element.attributes.find(
                    item => item.name === "layout" && item.namespace === null
                )?.value;
                requireFormat(
                    target?.type === ResourceType.reference,
                    "An Android layout include requires a resource reference."
                );
                const included = this.java.xmlResource(target.data | 0);
                requireFormat(
                    documents.size < 16 && !documents.has(included),
                    "Circular or too deeply nested Android layout include."
                );
                documents.add(included);
                const views = inflate(included, included.root, parent, level + 1);
                documents.delete(included);
                if (included.root.name !== "merge") {
                    const view = views[0];
                    const id = element.attributes.find(
                        item => item.name === "id" && item.namespace === ANDROID_NAMESPACE
                    )?.value;
                    if (id?.type === ResourceType.reference) view.id = id.data | 0;
                }
                return views;
            }
            if (element.name === "merge") {
                requireFormat(parent?.children, "An Android merge layout requires an attached parent.");
                return element.children.flatMap(child => inflate(source, child, parent, level + 1));
            }
            const attributes = this.java.xmlAttributeSet(source, source.positions.get(element));
            let view = handled
                ? this.machine.execute(handled, [factory, parent, element.name, context, attributes], budget, depth + 1)
                : null;
            if (view === null) {
                const type =
                    viewTypes.get(element.name) ??
                    (element.name.includes(".") ? "L" + element.name.replaceAll(".", "/") + ";" : null);
                requireFormat(
                    type && this.machine.isSubtype(type, VIEW),
                    "Unsupported Android layout element: " + element.name + "."
                );
                const constructor = this.machine.dex.classDefinition(type)?.methods.get(INFLATE_CONSTRUCTOR);
                view = this.machine.allocate(type, budget, depth + 1);
                if (constructor) this.machine.execute(constructor, [view, context, attributes], budget, depth + 1);
                else if (viewParents.has(type)) this.initializeView(view, context, element);
            }
            requireFormat(
                this.views.has(view) && view.initialized && !view.parent,
                "Android layout returned an invalid view."
            );
            requireFormat(view.children || !element.children.length, "An Android leaf view cannot contain children.");
            for (const child of element.children) {
                for (const childView of inflate(source, child, view, level + 1)) this.addView(view, childView);
            }
            return [view];
        };
        requireFormat(document.root.name !== "merge" || attach, "An Android merge layout requires an attached parent.");
        const views = inflate(document, document.root, root, 0);
        if (!attach) {
            requireFormat(views.length === 1, "An Android layout requires a single root view.");
            return views[0];
        }
        for (const view of views) this.addView(root, view);
        return root;
    }

    initializeView(view, context, element) {
        requireFormat(!view.initialized && context !== null, "Invalid Android View initialization.");
        view.context = context;
        view.initialized = true;
        if (!element) return;
        const theme = this.java.slots.get(this.java.theme(context));
        const device = this.java.resourceConfiguration;
        const attribute = name =>
            element.attributes.find(item => item.namespace === ANDROID_NAMESPACE && item.name === name)?.value;
        const onClick = this.resources.resolve(attribute("onClick"), device, theme);
        if (onClick?.type === ResourceType.string) view.xmlClick = onClick.text ?? this.resources.text(onClick.data);
        const visibility = this.resources.resolve(attribute("visibility"), device, theme);
        if (visibility?.type === ResourceType.integer) view.visibility = [0, 4, 8][visibility.data] ?? 0;
        const id = attribute("id");
        if (id?.type === ResourceType.reference) view.id = id.data | 0;
        const background = this.resources.resolve(attribute("background"), device, theme);
        if (background && background.type >= 0x1c && background.type <= 0x1f)
            view.background = this.java.drawable(background);
        if (this.machine.isSubtype(view.type, TEXT_VIEW)) {
            const inputType = this.resources.resolve(attribute("inputType"), device, theme);
            if (inputType) view.inputType = inputType.data | 0;
            const text = this.resources.resolve(attribute("text"), device, theme);
            if (text?.type === ResourceType.string) view.text = text.text ?? this.resources.text(text.data);
        }
        const pixels = name => {
            const value = this.resources.resolve(attribute(name), device, theme);
            return value?.type === ResourceType.dimension ? Math.round(dimensionPixels(value.data)) : null;
        };
        const padding = pixels("padding") ?? 0;
        view.padding = [
            pixels("paddingStart") ?? pixels("paddingLeft") ?? pixels("paddingHorizontal") ?? padding,
            pixels("paddingTop") ?? pixels("paddingVertical") ?? padding,
            pixels("paddingEnd") ?? pixels("paddingRight") ?? pixels("paddingHorizontal") ?? padding,
            pixels("paddingBottom") ?? pixels("paddingVertical") ?? padding,
        ];
        if (this.machine.isSubtype(view.type, LINEAR_LAYOUT) && attribute("orientation"))
            view.vertical = this.resources.resolve(attribute("orientation"), device, theme)?.data === 1;
    }

    replaceText(view, start, end, replacement, caller, budget, depth) {
        const old = view.text;
        requireFormat(
            start >= 0 && end >= start && end <= old.length && old.length + replacement.length - end + start <= 16384,
            "Invalid or excessive Android editable text."
        );
        const previousLength = end - start;
        const next = old.slice(0, start) + replacement + old.slice(end);
        const watchers = view.textWatchers?.slice() ?? [];
        const dispatch = (name, params, args) => {
            const target = { owner: TEXT_WATCHER, name, params, returnType: "V" };
            for (const watcher of watchers)
                this.machine.invoke(0x72, caller, target, [watcher, ...args], budget, depth + 1);
        };
        if (watchers.length)
            dispatch(
                "beforeTextChanged",
                ["Ljava/lang/CharSequence;", "I", "I", "I"],
                [old, start, previousLength, replacement.length]
            );
        view.text = next;
        view.selectionStart = view.selectionEnd = start + replacement.length;
        if (watchers.length) {
            dispatch(
                "onTextChanged",
                ["Ljava/lang/CharSequence;", "I", "I", "I"],
                [next, start, previousLength, replacement.length]
            );
            view.editable ??= this.java.editable(view);
            dispatch("afterTextChanged", ["Landroid/text/Editable;"], [view.editable]);
        }
    }

    findView(root, id) {
        if (!root || id === -1) return null;
        if (root.id === id) return root;
        for (const child of root.children ?? []) {
            const result = this.findView(child, id);
            if (result) return result;
        }
        return null;
    }

    decorView() {
        if (!this.decor) {
            this.decor = this.allocate(FRAME_LAYOUT);
            this.initializeView(this.decor, this.activity, null);
            this.contentHost = this.allocate(FRAME_LAYOUT);
            this.initializeView(this.contentHost, this.activity, null);
            this.contentHost.id = CONTENT_ID;
            this.addView(this.decor, this.contentHost);
        }
        return this.decor;
    }

    applyWindowInsets() {
        const visit = (view, insets) => {
            if (view.insetsListener) {
                const handler =
                    "onApplyWindowInsets(Landroid/view/View;Landroid/view/WindowInsets;)Landroid/view/WindowInsets;";
                insets = this.machine.run(handler, [view.insetsListener, view, insets]);
                requireFormat(insets !== null, "Android window inset listener returned null.");
            }
            if (!this.java.slots.get(insets)?.consumed) {
                for (const child of view.children ?? []) visit(child, insets);
            }
        };
        this.pendingInsets = false;
        this.applyingInsets = true;
        try {
            if (this.content) visit(this.content, this.java.viewportInsets);
        } finally {
            this.applyingInsets = false;
        }
    }

    setContent(view, replaceDecor = false) {
        requireFormat(
            this.views.has(view) && view.initialized && !view.parent,
            "setContentView requires an initialized root view."
        );
        const decor = this.decorView();
        const host = replaceDecor ? decor : this.contentHost;
        for (const child of host.children) child.parent = null;
        this.content = null;
        host.children.length = 0;
        this.addView(host, view);
        this.content = view;
        if (replaceDecor) this.contentHost = this.findView(view, CONTENT_ID) ?? decor;
    }

    addView(parent, child) {
        requireFormat(
            this.views.has(child) && child.initialized && child.parent === null && child !== this.content,
            "A child view must be initialized and detached."
        );
        for (let ancestor = parent; ancestor; ancestor = ancestor.parent)
            requireFormat(ancestor !== child, "An Android view cannot contain itself.");
        parent.children.push(child);
        child.parent = parent;
    }

    invoke(opcode, method, args, caller, budget, depth) {
        const { owner } = method;
        const signature = signatureOf(method);
        const receiver = args[0];

        if (opcode === 0x6e && signature === "clone()Ljava/lang/Object;" && this.machine.arraySlots.has(receiver)) {
            const values = this.machine.arraySlots.get(receiver);
            const array = this.machine.newArray(receiver.type, values.length);
            const copy = this.machine.arraySlots.get(array);
            for (let index = 0; index < values.length; ++index) copy[index] = values[index];
            return array;
        }

        if (opcode === 0x71 && owner === INTEGER && signature === "toString(I)Ljava/lang/String;")
            return String(receiver);

        if (owner === OBJECT && opcode === 0x70 && signature === "<init>()V" && this.machine.guestObjects.has(receiver))
            return undefined;

        if (
            receiver === this.application &&
            receiver !== null &&
            owner === APPLICATION &&
            ((opcode === 0x70 && signature === "<init>()V") || (opcode === 0x6f && signature === "onCreate()V"))
        )
            return undefined;

        if (receiver !== null && this.machine.isSubtype(owner, CONTEXT_WRAPPER)) {
            if (
                (opcode === 0x70 &&
                    (signature === "<init>(Landroid/content/Context;)V" ||
                        (owner === CONTEXT_THEME_WRAPPER && signature === "<init>(Landroid/content/Context;I)V"))) ||
                (opcode === 0x6f && signature === "attachBaseContext(Landroid/content/Context;)V")
            ) {
                requireFormat(
                    receiver !== args[1] && this.baseContexts.get(receiver) == null,
                    "Invalid Android base context."
                );
                let base = args[1];
                for (let count = 0; base !== null; ++count) {
                    requireFormat(base !== receiver && count < 32, "Circular Android base context.");
                    base = this.baseContexts.get(base) ?? null;
                }
                this.baseContexts.set(receiver, args[1]);
                if (owner === CONTEXT_THEME_WRAPPER && args[2] !== undefined)
                    this.contextThemes.set(receiver, args[2] >>> 0);
                return undefined;
            }
            if (signature === "getBaseContext()Landroid/content/Context;")
                return this.baseContexts.get(receiver) ?? null;
            if (signature === "getThemeResId()I") return this.contextThemes.get(receiver) ?? 0;
        }

        if ((opcode === 0x6e || opcode === 0x6f) && receiver !== null && this.machine.isSubtype(owner, CONTEXT)) {
            const base = this.baseContexts.get(receiver);
            if (
                base &&
                !(
                    this.contextThemes.has(receiver) &&
                    (signature.startsWith("obtainStyledAttributes(") ||
                        signature === "getTheme()Landroid/content/res/Resources$Theme;" ||
                        signature === "setTheme(I)V")
                )
            ) {
                const contextMethod = { ...method, owner: CONTEXT };
                return this.machine.invoke(0x6e, caller, contextMethod, [base, ...args.slice(1)], budget, depth + 1);
            }
            requireFormat(
                base || receiver === this.application || receiver === this.activity,
                "Android Context is not attached."
            );
            if (signature === "isRestricted()Z") return 0;
            if (signature === "getSystemService(Ljava/lang/String;)Ljava/lang/Object;" && args[1] === "accessibility")
                return this.java.accessibilityManager;
            if (signature === "getClassLoader()Ljava/lang/ClassLoader;") return this.java.classLoader;
            if (signature === "getPackageManager()Landroid/content/pm/PackageManager;") return this.java.packageManager;
            if (signature === "getResources()Landroid/content/res/Resources;") return this.java.resources;
            if (signature === "getDrawable(I)Landroid/graphics/drawable/Drawable;")
                return this.java.drawable(this.java.resourceValue(args[1], this.java.theme(receiver)));
            if (signature === "getTheme()Landroid/content/res/Resources$Theme;") return this.java.theme(receiver);
            if (signature === "setTheme(I)V") {
                this.java.applyStyle(this.java.theme(receiver), args[1], true);
                return undefined;
            }
            if (signature === "obtainStyledAttributes([I)Landroid/content/res/TypedArray;")
                return this.java.obtainStyledAttributes(this.java.theme(receiver), args[1]);
            if (signature === "obtainStyledAttributes(I[I)Landroid/content/res/TypedArray;")
                return this.java.obtainStyledAttributes(this.java.theme(receiver), args[2], args[1]);
            if (signature === "obtainStyledAttributes(Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;")
                return this.java.obtainStyledAttributes(
                    this.java.theme(receiver),
                    args[2],
                    0,
                    this.java.attributeElement(args[1])
                );
            if (signature === "obtainStyledAttributes(Landroid/util/AttributeSet;[III)Landroid/content/res/TypedArray;")
                return this.java.obtainStyledAttributes(
                    this.java.theme(receiver),
                    args[2],
                    args[4],
                    this.java.attributeElement(args[1]),
                    args[3]
                );
            if (signature === "getString(I)Ljava/lang/String;" || signature === "getText(I)Ljava/lang/CharSequence;") {
                const value = this.java.resourceValue(args[1], this.java.theme(receiver));
                requireFormat(value.type === 3, "The Android resource is not text.");
                return this.resources.text(value.data);
            }
            if (signature === "getPackageName()Ljava/lang/String;") return this.packageName;
            if (
                signature === "getApplicationContext()Landroid/content/Context;" ||
                (receiver === this.activity && signature === "getApplication()Landroid/app/Application;")
            )
                return this.application;
            if (signature === "getSharedPreferences(Ljava/lang/String;I)Landroid/content/SharedPreferences;") {
                requireFormat(
                    typeof args[1] === "string" && args[2] === 0,
                    "Only private in-memory Android preferences are supported."
                );
                return this.java.preferences(args[1]);
            }
        }

        if (receiver === this.activity && receiver !== null && this.machine.isSubtype(owner, ACTIVITY)) {
            if (opcode === 0x6e && signature === "findViewById(I)Landroid/view/View;")
                return this.findView(this.decorView(), args[1]);
            if (opcode === 0x6e && signature === "getFragmentManager()Landroid/app/FragmentManager;")
                return this.java.fragmentManager(this.activity);
            if (opcode === 0x6e && signature === "runOnUiThread(Ljava/lang/Runnable;)V") {
                if (this.java.currentThread === this.java.thread) {
                    const action = { owner: "Ljava/lang/Runnable;", name: "run", params: [], returnType: "V" };
                    this.machine.invoke(0x72, caller, action, [args[1]], budget, depth + 1);
                } else {
                    this.java.postUi(args[1]);
                }
                return undefined;
            }
            if (opcode === 0x6e && signature === "getIntent()Landroid/content/Intent;")
                return this.java.launcherIntent();
            if (opcode === 0x6e && signature === "getComponentName()Landroid/content/ComponentName;")
                return this.java.activityComponent();
            if (opcode === 0x6e && signature === "getTitle()Ljava/lang/CharSequence;") {
                if (this.title === undefined) {
                    const device = this.java.resourceConfiguration;
                    const label = this.resources.resolve(this.activityLabel, device, new Map());
                    this.title =
                        label?.type === ResourceType.string
                            ? (label.text ?? this.resources.text(label.data))
                            : this.packageName;
                }
                return this.title;
            }
            if (opcode === 0x6e && signature === "setTitle(Ljava/lang/CharSequence;)V") {
                this.title = this.java.textValue(args[1]);
                return undefined;
            }
            if (opcode === 0x6e && signature === "getWindow()Landroid/view/Window;")
                return this.java.activityWindow(this.activity);
            if (opcode === 0x6e && signature === "getLayoutInflater()Landroid/view/LayoutInflater;")
                return this.java.layoutInflater(this.activity);
            if (opcode === 0x6e && signature === "getLastNonConfigurationInstance()Ljava/lang/Object;") return null;
            if (opcode === 0x70 && signature === "<init>()V") {
                requireFormat(!receiver.initialized, "The Activity superclass was initialized more than once.");
                receiver.initialized = true;
                return undefined;
            }
            if (opcode === 0x6f && signature === START && args[1] === null) return undefined;
        }

        if (
            opcode === 0x70 &&
            viewParents.has(owner) &&
            this.machine.isSubtype(receiver.type, owner) &&
            (signature === "<init>(Landroid/content/Context;)V" ||
                signature === INFLATE_CONSTRUCTOR ||
                signature === "<init>(Landroid/content/Context;Landroid/util/AttributeSet;I)V" ||
                signature === "<init>(Landroid/content/Context;Landroid/util/AttributeSet;II)V")
        ) {
            const view = this.views.has(receiver) ? receiver : this.createView(receiver);
            this.initializeView(view, args[1], this.java.attributeElement(args[2] ?? null));
            return undefined;
        }

        if (
            opcode === 0x6e &&
            receiver === this.activity &&
            this.machine.isSubtype(owner, ACTIVITY) &&
            (signature === SET_CONTENT_VIEW || signature === "setContentView(I)V")
        ) {
            const view =
                signature === SET_CONTENT_VIEW
                    ? args[1]
                    : this.java.inflate(args[1], receiver, null, false, budget, depth);
            this.setContent(view);
            return undefined;
        }

        if (
            (opcode === 0x6e || opcode === 0x6f) &&
            this.views.has(receiver) &&
            receiver.initialized &&
            this.isAssignable(receiver, owner)
        ) {
            if (signature === "findViewById(I)Landroid/view/View;") return this.findView(receiver, args[1]);
            if (signature === "setMinimumWidth(I)V" || signature === "setMinWidth(I)V") {
                receiver.minWidth = args[1];
                return undefined;
            }
            if (signature === "setMinimumHeight(I)V" || signature === "setMinHeight(I)V") {
                receiver.minHeight = args[1];
                return undefined;
            }
            if (signature === "getMinimumWidth()I" || signature === "getMinWidth()I") return receiver.minWidth ?? 0;
            if (signature === "getMinimumHeight()I" || signature === "getMinHeight()I") return receiver.minHeight ?? 0;
            if (signature === "getWidth()I" || signature === "getMeasuredWidth()I")
                return receiver.element?.offsetWidth ?? 0;
            if (signature === "getHeight()I" || signature === "getMeasuredHeight()I")
                return receiver.element?.offsetHeight ?? 0;
            if (signature === "getLeft()I") return receiver.element?.offsetLeft ?? 0;
            if (signature === "getTop()I") return receiver.element?.offsetTop ?? 0;
            if (signature === "getRight()I")
                return receiver.element ? receiver.element.offsetLeft + receiver.element.offsetWidth : 0;
            if (signature === "getBottom()I")
                return receiver.element ? receiver.element.offsetTop + receiver.element.offsetHeight : 0;
            if (signature === "getVisibility()I") return receiver.visibility ?? 0;
            if (signature === "setVisibility(I)V") {
                requireFormat([0, 4, 8].includes(args[1]), "Invalid Android view visibility.");
                receiver.visibility = args[1];
                return undefined;
            }
            if (signature === "isEnabled()Z") return Number(receiver.enabled ?? true);
            if (signature === "setEnabled(Z)V") {
                receiver.enabled = !!args[1];
                return undefined;
            }
            if (signature === "getId()I") return receiver.id;
            if (signature === "getContext()Landroid/content/Context;") return receiver.context ?? this.activity;
            if (signature === "getResources()Landroid/content/res/Resources;") return this.java.resources;
            if (paddingIndexes.has(signature)) return receiver.padding[paddingIndexes.get(signature)];
            if (signature === "setPadding(IIII)V" || signature === "setPaddingRelative(IIII)V") {
                receiver.padding = args.slice(1);
                return undefined;
            }
            if (signature === "setForeground(Landroid/graphics/drawable/Drawable;)V") {
                receiver.foreground = args[1];
                return undefined;
            }
            if (signature === "getForeground()Landroid/graphics/drawable/Drawable;") return receiver.foreground ?? null;
            if (signature === "getBackground()Landroid/graphics/drawable/Drawable;") return receiver.background ?? null;
            if (
                signature === "setBackground(Landroid/graphics/drawable/Drawable;)V" ||
                signature === "setBackgroundDrawable(Landroid/graphics/drawable/Drawable;)V"
            ) {
                receiver.background = args[1];
                return undefined;
            }
            if (signature === "setBackgroundColor(I)V") {
                receiver.background = this.java.drawable({ type: 0x1c, data: args[1] >>> 0 });
                return undefined;
            }
            if (signature === "setBackgroundResource(I)V") {
                receiver.background = args[1] ? this.java.drawable(this.java.resourceValue(args[1])) : null;
                return undefined;
            }
            if (receiver.children && signature === "setLayoutTransition(Landroid/animation/LayoutTransition;)V") {
                receiver.transition = args[1];
                return undefined;
            }
            if (receiver.children && signature === "getLayoutTransition()Landroid/animation/LayoutTransition;")
                return receiver.transition ?? null;
            if (receiver.children && signature === "getChildCount()I") return receiver.children.length;
            if (receiver.children && signature === "getChildAt(I)Landroid/view/View;")
                return receiver.children[args[1]] ?? null;
            if (receiver.children && signature === "indexOfChild(Landroid/view/View;)I")
                return receiver.children.indexOf(args[1]);
            if (receiver.children && signature === "removeAllViews()V") {
                for (const child of receiver.children) child.parent = null;
                receiver.children.length = 0;
                return undefined;
            }
            if (
                receiver.children &&
                (signature === "removeViewAt(I)V" || signature === "removeView(Landroid/view/View;)V")
            ) {
                const index = method.name === "removeViewAt" ? args[1] : receiver.children.indexOf(args[1]);
                if (index >= 0 && index < receiver.children.length) receiver.children.splice(index, 1)[0].parent = null;
                return undefined;
            }
            if (signature === "setOnApplyWindowInsetsListener(Landroid/view/View$OnApplyWindowInsetsListener;)V") {
                receiver.insetsListener = args[1];
                return undefined;
            }
            if (signature === "requestApplyInsets()V") {
                if (!this.applyingInsets) this.pendingInsets = true;
                return undefined;
            }
            if (signature === "onApplyWindowInsets(Landroid/view/WindowInsets;)Landroid/view/WindowInsets;")
                return args[1];
            if (signature === "getRootWindowInsets()Landroid/view/WindowInsets;") return this.java.viewportInsets;
            if (signature === "getRootView()Landroid/view/View;") {
                let ancestor = receiver;
                while (ancestor.parent) ancestor = ancestor.parent;
                return ancestor;
            }
            if (signature === "getParent()Landroid/view/ViewParent;") return receiver.parent;
            if (receiver.children && signature === "setDescendantFocusability(I)V") {
                requireFormat(
                    [0x20000, 0x40000, 0x60000].includes(args[1]),
                    "Invalid Android descendant focusability."
                );
                receiver.descendantFocusability = args[1];
                return undefined;
            }
            if (receiver.children && signature === "getDescendantFocusability()I")
                return receiver.descendantFocusability ?? 0x20000;
            if (receiver.children && signature === "setClipToPadding(Z)V") {
                receiver.clipToPadding = !!args[1];
                return undefined;
            }
            if (receiver.children && signature === "getClipToPadding()Z") return Number(receiver.clipToPadding ?? true);
            if (signature === "setTag(ILjava/lang/Object;)V") {
                receiver.tags ??= new Map();
                requireFormat(
                    receiver.tags.has(args[1]) || receiver.tags.size < 128,
                    "The APK exceeded the Android view tag limit."
                );
                receiver.tags.set(args[1], args[2]);
                return undefined;
            }
            if (signature === "getTag(I)Ljava/lang/Object;") return receiver.tags?.get(args[1]) ?? null;
            if (signature === "awakenScrollBars()Z") {
                const element = receiver.element;
                return Number(
                    !!element &&
                        (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight)
                );
            }
            if (signature === "setScrollContainer(Z)V") {
                receiver.scrollContainer = !!args[1];
                return undefined;
            }
            if (signature === "isScrollContainer()Z") return Number(!!receiver.scrollContainer);
            if (signature === "setFocusableInTouchMode(Z)V") {
                receiver.focusableInTouchMode = !!args[1];
                if (receiver.focusableInTouchMode) receiver.focusable = true;
                return undefined;
            }
            if (signature === "isFocusableInTouchMode()Z")
                return Number(receiver.focusableInTouchMode ?? receiver.edit);
            if (signature === "requestFocus()Z") {
                if (receiver.visibility || !(receiver.focusable ?? (receiver.edit || receiver.button))) return 0;
                this.focusedView = receiver;
                this.pendingFocus = receiver;
                return 1;
            }
            if (signature === "isFocused()Z") return Number(this.focusedView === receiver);
            if (signature === "clearFocus()V") {
                if (this.focusedView === receiver) {
                    this.focusedView = null;
                    this.pendingFocus = null;
                    receiver.element?.blur();
                }
                return undefined;
            }
            if (signature === "isFocusable()Z") return Number(receiver.focusable ?? (receiver.edit || receiver.button));
            if (signature === "setFocusable(Z)V" || signature === "setFocusable(I)V") {
                receiver.focusable = !!args[1];
                return undefined;
            }
            if (signature === "isClickable()Z")
                return Number(receiver.clickable ?? (receiver.button || !!receiver.listener));
            if (signature === "setClickable(Z)V") {
                receiver.clickable = !!args[1];
                return undefined;
            }
            if (signature === "isLongClickable()Z") return Number(receiver.longClickable ?? receiver.edit);
            if (signature === "setLongClickable(Z)V") {
                receiver.longClickable = !!args[1];
                return undefined;
            }
            if (signature === "getOverScrollMode()I") return receiver.overscroll ?? 1;
            if (signature === "setOverScrollMode(I)V") {
                requireFormat(args[1] >= 0 && args[1] <= 2, "Invalid Android overscroll mode.");
                receiver.overscroll = args[1];
                return undefined;
            }
            if (signature === "setAccessibilityDelegate(Landroid/view/View$AccessibilityDelegate;)V") {
                receiver.accessibilityDelegate = args[1];
                return undefined;
            }
            if (signature === "getImportantForAccessibility()I") return receiver.accessibilityImportance ?? 0;
            if (signature === "setImportantForAccessibility(I)V") {
                receiver.accessibilityImportance = args[1];
                return undefined;
            }
            if (signature === "isLaidOut()Z") return Number(!!receiver.laidOut && receiver.visibility !== 8);
            if (signature === "isAttachedToWindow()Z") {
                let ancestor = receiver;
                while (ancestor.parent) ancestor = ancestor.parent;
                return Number(ancestor === this.decor);
            }
            if (
                signature === "getLayoutDirection()I" ||
                signature === "isInEditMode()Z" ||
                signature === "isInLayout()Z"
            )
                return 0;
            if (signature === "postOnAnimation(Ljava/lang/Runnable;)V") {
                requireFormat(
                    args[1] && this.machine.findMethod(args[1].type, "run()V") && this.animationQueue.length < 32,
                    "Invalid or excessive Android animation callbacks."
                );
                this.animationQueue.push({ view: receiver, runnable: args[1] });
                return undefined;
            }
            if (signature === "removeCallbacks(Ljava/lang/Runnable;)Z") {
                this.animationQueue = this.animationQueue.filter(
                    item => item.view !== receiver || item.runnable !== args[1]
                );
                return 1;
            }
            if (signature === "requestLayout()V" || signature === "invalidate()V") return undefined; // The DOM surface updates when the guest callback returns.
            if (signature === "setWillNotDraw(Z)V") {
                receiver.willNotDraw = !!args[1];
                return undefined;
            }
            if (signature === "willNotDraw()Z") return Number(!!receiver.willNotDraw);
            if (signature === "setId(I)V") {
                receiver.id = args[1];
                return undefined;
            }
            if (this.machine.isSubtype(owner, IMAGE_VIEW)) {
                if (signature === "getDrawable()Landroid/graphics/drawable/Drawable;") return receiver.image ?? null;
                if (signature === "setImageDrawable(Landroid/graphics/drawable/Drawable;)V") {
                    receiver.image = args[1];
                    return undefined;
                }
                if (signature === "setImageResource(I)V") {
                    receiver.image = args[1] ? this.java.drawable(this.java.resourceValue(args[1])) : null;
                    return undefined;
                }
                if (signature === "setImageTintList(Landroid/content/res/ColorStateList;)V") {
                    receiver.imageTint = args[1];
                    return undefined;
                }
                if (signature === "getImageTintList()Landroid/content/res/ColorStateList;")
                    return receiver.imageTint ?? null;
                if (signature === "getImageTintMode()Landroid/graphics/PorterDuff$Mode;")
                    return receiver.imageTintMode ?? null;
                if (signature === "setImageTintMode(Landroid/graphics/PorterDuff$Mode;)V") {
                    receiver.imageTintMode = args[1];
                    return undefined;
                }
            }
            if (this.machine.isSubtype(owner, TEXT_VIEW)) {
                if (signature === "length()I") return receiver.text.length;
                if (
                    signature === "getText()Landroid/text/Editable;" ||
                    signature === "getEditableText()Landroid/text/Editable;" ||
                    (receiver.edit && signature === "getText()Ljava/lang/CharSequence;")
                ) {
                    if (!receiver.edit) return null;
                    return (receiver.editable ??= this.java.editable(receiver));
                }
                if (signature === "getLayout()Landroid/text/Layout;") return null;
                if (signature === "getText()Ljava/lang/CharSequence;") return receiver.text;
                if (
                    signature === "setText(Ljava/lang/CharSequence;)V" ||
                    signature === "setText(ILandroid/widget/TextView$BufferType;)V" ||
                    signature === "setText(Ljava/lang/CharSequence;Landroid/widget/TextView$BufferType;)V" ||
                    signature === "setText(I)V"
                ) {
                    const text =
                        method.params[0] === "I"
                            ? this.resources.text(this.java.resourceValue(args[1]).data)
                            : this.java.textValue(args[1]);
                    this.replaceText(receiver, 0, receiver.text.length, text, caller, budget, depth);
                    return undefined;
                }
                if (signature === "isCursorVisible()Z") return Number(receiver.cursorVisible ?? true);
                if (signature === "setCursorVisible(Z)V") {
                    receiver.cursorVisible = !!args[1];
                    return undefined;
                }
                if (signature === "getSelectionStart()I")
                    return receiver.selectionStart ?? receiver.element?.selectionStart ?? 0;
                if (signature === "getSelectionEnd()I")
                    return receiver.selectionEnd ?? receiver.element?.selectionEnd ?? 0;
                if (receiver.edit && (signature === "setSelection(I)V" || signature === "setSelection(II)V")) {
                    const end = args[2] ?? args[1];
                    requireFormat(
                        args[1] >= 0 && end >= args[1] && end <= receiver.text.length,
                        "Invalid Android editable selection."
                    );
                    receiver.selectionStart = args[1];
                    receiver.selectionEnd = end;
                    receiver.element?.setSelectionRange(args[1], end);
                    return undefined;
                }
                if (signature === "getKeyListener()Landroid/text/method/KeyListener;") {
                    if (receiver.keyListener === undefined)
                        receiver.keyListener = receiver.edit
                            ? this.java.textKeyListener(receiver.inputType ?? 1)
                            : null;
                    return receiver.keyListener;
                }
                if (signature === "setKeyListener(Landroid/text/method/KeyListener;)V") {
                    receiver.keyListener = args[1];
                    return undefined;
                }
                if (signature === "getInputType()I") return receiver.inputType ?? (receiver.edit ? 1 : 0);
                if (signature === "setInputType(I)V" || signature === "setRawInputType(I)V") {
                    receiver.inputType = args[1];
                    return undefined;
                }
                if (signature === "setShowSoftInputOnFocus(Z)V") {
                    receiver.showSoftInput = !!args[1];
                    return undefined;
                }
                if (signature === "setEditableFactory(Landroid/text/Editable$Factory;)V") {
                    requireFormat(args[1] !== null, "Android TextView requires an editable factory.");
                    const target = {
                        owner: "Landroid/text/Editable$Factory;",
                        name: "newEditable",
                        params: ["Ljava/lang/CharSequence;"],
                        returnType: "Landroid/text/Editable;",
                    };
                    const editable = this.machine.invoke(
                        0x6e,
                        caller,
                        target,
                        [args[1], receiver.text],
                        budget,
                        depth + 1
                    );
                    this.java.bindEditable(editable, receiver);
                    return undefined;
                }
                if (signature === "addTextChangedListener(Landroid/text/TextWatcher;)V") {
                    receiver.textWatchers ??= [];
                    requireFormat(
                        args[1] && receiver.textWatchers.length < 32,
                        "Invalid or excessive Android text watchers."
                    );
                    receiver.textWatchers.push(args[1]);
                    return undefined;
                }
                if (signature === "removeTextChangedListener(Landroid/text/TextWatcher;)V") {
                    const index = receiver.textWatchers?.indexOf(args[1]) ?? -1;
                    if (index >= 0) receiver.textWatchers.splice(index, 1);
                    return undefined;
                }
                if (
                    signature === "setTextColor(Landroid/content/res/ColorStateList;)V" ||
                    signature === "setTextColor(I)V"
                ) {
                    receiver.textColors =
                        signature === "setTextColor(I)V"
                            ? this.java.colorStateList({ type: 0x1c, data: args[1] >>> 0 })
                            : args[1];
                    requireFormat(receiver.textColors, "Android TextView requires a text color.");
                    return undefined;
                }
                if (signature === "setTextSize(F)V" || signature === "setTextSize(IF)V") {
                    const size = fromFloat(args[2] ?? args[1]);
                    requireFormat(
                        Number.isFinite(size) && size >= 0 && (args[2] === undefined || args[1] <= 2),
                        "Unsupported Android text size."
                    );
                    receiver.textSize = size;
                    return undefined;
                }
                if (signature === "getPaint()Landroid/text/TextPaint;")
                    return (receiver.paint ??= this.java.textPaint(receiver));
                if (signature === "getTextSize()F") return toFloat(receiver.textSize ?? 14);
                if (
                    signature === "getTextColors()Landroid/content/res/ColorStateList;" ||
                    signature === "getCurrentTextColor()I"
                ) {
                    receiver.textColors ??= this.java.defaultTextColors();
                    return signature === "getCurrentTextColor()I"
                        ? this.java.colorStateDefault(receiver.textColors)
                        : receiver.textColors;
                }
                if (
                    signature === "setHintTextColor(Landroid/content/res/ColorStateList;)V" ||
                    signature === "setLinkTextColor(Landroid/content/res/ColorStateList;)V"
                ) {
                    if (method.name === "setHintTextColor") receiver.hintColors = args[1];
                    else receiver.linkColors = args[1];
                    return undefined;
                }
                if (signature === "getHintTextColors()Landroid/content/res/ColorStateList;")
                    return receiver.hintColors ?? this.java.defaultTextColors();
                if (signature === "getLinkTextColors()Landroid/content/res/ColorStateList;")
                    return receiver.linkColors ?? this.java.defaultTextColors();
                if (signature === "setAllCaps(Z)V") {
                    receiver.allCaps = !!args[1];
                    return undefined;
                }
                if (signature === "getTypeface()Landroid/graphics/Typeface;")
                    return receiver.typeface ?? this.java.typeface(null, 0);
                if (
                    signature === "setTypeface(Landroid/graphics/Typeface;)V" ||
                    signature === "setTypeface(Landroid/graphics/Typeface;I)V"
                ) {
                    receiver.typeface =
                        args[2] === undefined
                            ? args[1]
                            : this.java.typeface(this.java.slots.get(args[1])?.family, args[2]);
                    return undefined;
                }
                if (signature === "setCompoundDrawablePadding(I)V") {
                    receiver.drawablePadding = args[1];
                    return undefined;
                }
                if (signature === "getCompoundDrawablePadding()I") return receiver.drawablePadding ?? 0;
                if (
                    signature === "getCompoundDrawables()[Landroid/graphics/drawable/Drawable;" ||
                    signature === "getCompoundDrawablesRelative()[Landroid/graphics/drawable/Drawable;"
                ) {
                    const output = this.machine.newArray("[Landroid/graphics/drawable/Drawable;", 4);
                    const items = this.machine.arraySlots.get(output);
                    for (let i = 0; i < 4; ++i) items[i] = receiver.compoundDrawables?.[i] ?? null;
                    return output;
                }
                if (method.name === "setCompoundDrawables" || method.name === "setCompoundDrawablesRelative") {
                    if (
                        method.params.length === 4 &&
                        method.params.every(type => type === "Landroid/graphics/drawable/Drawable;")
                    ) {
                        receiver.compoundDrawables = args.slice(1);
                        return undefined;
                    }
                }
                if (signature === "getTransformationMethod()Landroid/text/method/TransformationMethod;")
                    return receiver.transformation ?? null;
                if (signature === "setTransformationMethod(Landroid/text/method/TransformationMethod;)V") {
                    receiver.transformation = args[1];
                    return undefined;
                }
                if (signature === "getFilters()[Landroid/text/InputFilter;") {
                    if (!receiver.filters) receiver.filters = this.machine.newArray("[Landroid/text/InputFilter;", 0);
                    return receiver.filters;
                }
                if (signature === "setFilters([Landroid/text/InputFilter;)V") {
                    requireFormat(
                        this.machine.arraySlots.has(args[1]),
                        "Android TextView requires an input filter array."
                    );
                    receiver.filters = args[1];
                    return undefined;
                }
            }
            if (signature === "setOnLongClickListener(Landroid/view/View$OnLongClickListener;)V") {
                requireFormat(
                    args[1] === null || this.machine.findMethod(args[1].type, LONG_CLICK),
                    "Unsupported Android long-click listener."
                );
                receiver.longListener = args[1];
                if (args[1] !== null) receiver.longClickable = true;
                return undefined;
            }
            if (signature === "hasOnClickListeners()Z") return Number(this.hasClick(receiver));
            if (
                owner !== "Ljava/lang/Object;" &&
                signature === "setOnClickListener(Landroid/view/View$OnClickListener;)V"
            ) {
                requireFormat(
                    !receiver.children &&
                        (args[1] === null ||
                            (this.machine.isSubtype(args[1].type, CLICK_LISTENER) &&
                                this.machine.findMethod(args[1].type, CLICK))),
                    "Unsupported Android click listener."
                );
                receiver.listener = args[1];
                receiver.xmlClick = null;
                return undefined;
            }
            if (owner === LINEAR_LAYOUT && signature === "setOrientation(I)V") {
                requireFormat(args[1] === 0 || args[1] === 1, "Invalid LinearLayout orientation.");
                receiver.vertical = args[1] === 1;
                return undefined;
            }
            if (
                receiver.children &&
                this.machine.isSubtype(owner, VIEW_GROUP) &&
                signature === "addView(Landroid/view/View;)V"
            ) {
                this.addView(receiver, args[1]);
                return undefined;
            }
        }

        const javaResult = this.java.invoke(opcode, method, args, caller, budget, depth);
        if (javaResult !== UNHANDLED) return javaResult;
        throw new Error("Unsupported Android call: " + owner + " " + signature + ".");
    }
}
