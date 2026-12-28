# Kapron Native Android Build Guide (Capacitor + System-Wide Floating Bubble)

Kapron runs as a single React 19 + Workers codebase across Web, PWA, and **Native Android** via Capacitor—preserving 100% feature parity (Chat, Whispr Dictation, Agents, Sandboxes, Secrets Vault, MCP, Canvas) while unlocking a true system-wide Android floating dictation bubble (`SYSTEM_ALERT_WINDOW`) over any app.

## 1. Build Kapron Web Bundle
```bash
npm install
npm run build
```

## 2. Initialize Capacitor Android Shell
```bash
npm install --save-dev @capacitor/core @capacitor/cli @capacitor/android
npx cap add android
npx cap sync android
```

## 3. Add Native Floating Bubble Service & Plugin
Copy the Kotlin sources from `mobile/android/` into your generated Android project:
```bash
mkdir -p android/app/src/main/java/dev/kapron/app/whispr
cp mobile/android/FloatingBubbleService.kt android/app/src/main/java/dev/kapron/app/whispr/
cp mobile/android/FloatingBubblePlugin.kt android/app/src/main/java/dev/kapron/app/whispr/
```

Add the required permissions and service declaration to `android/app/src/main/AndroidManifest.xml`:
```xml
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />

<!-- Inside <application> -->
<service
    android:name=".whispr.FloatingBubbleService"
    android:exported="false"
    android:foregroundServiceType="microphone" />
```

Register `FloatingBubblePlugin` in `MainActivity.java` / `MainActivity.kt`:
```kotlin
override fun onCreate(savedInstanceState: Bundle?) {
    registerPlugin(dev.kapron.app.whispr.FloatingBubblePlugin::class.java)
    super.onCreate(savedInstanceState)
}
```

## 4. Build Debug or Release APK
```bash
cd android && ./gradlew assembleDebug
# APK output: android/app/build/outputs/apk/debug/app-debug.apk
```

## 5. Optional: Local Whisper / Parakeet Server on Android (Termux / Life OS)
Run `companion/whisper_server.py` locally on your phone (Termux) or Life OS server and point **Whispr -> Models & STT -> Local Companion URL** to `http://127.0.0.1:8788` (or your Tailscale URL).
