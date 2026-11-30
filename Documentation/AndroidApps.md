<!--
Copyright (c) 2026-present, the Ladybird developers.
SPDX-License-Identifier: BSD-2-Clause
-->

# Android Apps

Open `about:android` and select a local APK. Ladybird reads the package into memory and runs supported Android apps entirely in the tab. Each selection starts a new activity with fresh state.

The implementation uses bundled browser JavaScript and the existing `DecompressionStream` API. The page has no privileged WebUI connection. The APK's code runs as interpreted data and can call only the Android operations implemented by the runtime. The browser renders supported views as DOM controls, and app-provided strings are written as text. [Dalvik file format](https://source.android.com/docs/core/runtime/dex-format) · [Dalvik instructions](https://source.android.com/docs/core/runtime/dalvik-bytecode)

## Supported APKs

- One launcher activity that extends `android.app.Activity` through supported DEX superclasses. The APK must have one `classes.dex` file.
- Programmatic and compiled XML views. The HTML surface supports `TextView`, editable text, buttons, basic containers, view IDs, DEX `LayoutInflater.Factory2` callbacks, and public handlers named by `android:onClick`.
- APK resource tables, binary XML, theme inheritance and overlays, string and color resources, and selected portrait, landscape, width, night, and API-level qualifiers.
- DEX class inheritance, initialization, virtual and interface dispatch, arrays, integer, long, float, and double arithmetic, and guest exception handling. The Java bridge also implements bounded decimal arithmetic and a subset of regular expressions.
- The manifest's Application callback runs before the Activity. The bridge supplies launcher metadata, in-memory preferences, window and fragment lifecycle callbacks, and a browser event queue for Android UI callbacks.
- Guest workers use cooperative scheduling within the tab. They can park and resume DEX frames. UI and worker callbacks have separate instruction limits, and the runtime bounds guest allocations, scheduling, frame depth, views, and resource sizes.
- APK size is capped at 32 MiB, the extracted DEX and resource table at 8 MiB each, and the manifest at 512 KiB.

The modeled API level is 21. Android APIs and graphics coverage are selective. The page projects the APK's view hierarchy into HTML, so the layout and drawing differ from the Android rendering. Native Android libraries, multiple DEX files, signatures, and persistent Android storage are outside the loader's scope.

## Test the built-in page

Build Ladybird and its WebDriver executable normally. The fixtures require a JDK, Android SDK Build-Tools 34.0.0, and an Android API 34 platform JAR at test-fixture build time. Python uses only its standard library.

```sh
python3 Tests/LibWebView/AndroidApps/build_counter_apk.py \
    --build-tools /path/to/android-sdk/build-tools/34.0.0 \
    --platform-jar /path/to/android-sdk/platforms/android-34/android.jar \
    --output /tmp/ladybird-android-counter.apk
python3 Tests/LibWebView/AndroidApps/build_counter_apk.py \
    --build-tools /path/to/android-sdk/build-tools/34.0.0 \
    --platform-jar /path/to/android-sdk/platforms/android-34/android.jar \
    --fixture arithmetic \
    --output /tmp/ladybird-android-arithmetic.apk
python3 Tests/LibWebView/AndroidApps/smoke_about_android.py \
    --webdriver Build/release/bin/WebDriver \
    --apk /tmp/ladybird-android-counter.apk \
    --arithmetic /tmp/ladybird-android-arithmetic.apk \
    --output /tmp/ladybird-android-results
```

The smoke test rejects an invalid archive and an APK with multiple DEX files, then opens the counter fixture and clicks twice. The arithmetic fixture verifies theme inheritance, a compiled XML layout, dispatch through a guest `LayoutInflater.Factory2`, matrix operations, calculated results of 21 and 42, focus preservation, and recovery after both DEX limits.

Pass the original F-Droid OpenCalc 3.2.0 APK via `--open-calc /path/to/OpenCalc-3.2.0.apk` to verify it in the bundled runtime. The runner checks the APK's SHA-256, clicks the visible `6`, `×`, `7`, and `=` buttons, and checks the display after each action. The final assertion requires `42` in the editable display after the equals button. [OpenCalc package](https://f-droid.org/packages/com.darkempire78.opencalculator/)
