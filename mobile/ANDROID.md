# Vibe Mobile — Android signing & build pipeline

Vibe Mobile is an Expo (managed) React Native app. There are two supported ways to produce a
signed Android build. Both sign with the **same release keystore** — generate it once, back it
up, and reuse it for every update (a new key = a new app identity Android will refuse to
update).

| Requirement | Value |
|-------------|-------|
| Package id  | `com.loudmumble.vibemobile` (`app.json` → `android.package`) |
| JDK         | 17 or 21 (Gradle 8.x does **not** support JDK 22+) |
| Signing key | one release keystore, env-var password, never committed |

## 1. Generate the release keystore (once)

The password comes from the environment — it is never hardcoded or committed. The keystore
file (`*.keystore`) and `credentials.json` are gitignored.

```bash
export VIBE_KEYSTORE_PASSWORD=your_secure_password   # required
export VIBE_KEY_PASSWORD=your_secure_password        # optional; defaults to the store password
export VIBE_KEY_ALIAS=vibe                           # optional; defaults to "vibe"
npm run keystore                                     # → ./release.keystore
```

> **Back up `release.keystore`.** The same keystore must sign every future update. Lose it and
> you cannot update the app — you must republish under a new package name.

## 2a. Build via EAS (cloud or `--local`)

`eas.json` defines three profiles:

- **development** — dev client APK (internal distribution)
- **preview** — release-config APK for sideloading / QA (internal distribution)
- **production** — Android App Bundle (`.aab`) with `autoIncrement` for Play

Cloud build (Expo manages or imports your credentials):

```bash
npm run build:android            # production .aab
npm run build:android:preview    # preview .apk
```

Fully local EAS build using your own keystore (no cloud): copy the template and fill in the
passwords, then build with `--local`:

```bash
cp credentials.json.example credentials.json   # gitignored; fill in real passwords
npm run build:android:local                    # runs `eas build --local` against credentials.json
```

`credentials.json` points at `release.keystore` / alias `vibe` / the passwords you set in
step 1.

## 2b. Build via prebuild + Gradle (no EAS)

Generate the native project and build the release with Gradle directly:

```bash
npm run prebuild                                     # expo prebuild → ./android (gitignored)
cd android
JAVA_HOME=/usr/lib/jvm/java-21-openjdk ./gradlew assembleRelease   # APK
JAVA_HOME=/usr/lib/jvm/java-21-openjdk ./gradlew bundleRelease     # AAB
```

Point Gradle at the keystore from step 1 via `android/gradle.properties` (or `~/.gradle/`):

```properties
VIBE_UPLOAD_STORE_FILE=../release.keystore
VIBE_UPLOAD_KEY_ALIAS=vibe
VIBE_UPLOAD_STORE_PASSWORD=your_secure_password
VIBE_UPLOAD_KEY_PASSWORD=your_secure_password
```

and wire `signingConfigs.release` in `android/app/build.gradle` to those properties (Expo's
prebuild template includes the debug signing config; add the release one once after the first
prebuild). Outputs:

- APK: `android/app/build/outputs/apk/release/app-release.apk`
- AAB: `android/app/build/outputs/bundle/release/app-release.aab`

## 3. Install / verify

```bash
adb install android/app/build/outputs/apk/release/app-release.apk
apksigner verify --print-certs android/app/build/outputs/apk/release/app-release.apk
```

## Troubleshooting

- **"Unsupported class file major version"** — system JDK too new. Gradle 8.x needs JDK 17–21.
  Prefix the command with `JAVA_HOME=/usr/lib/jvm/java-21-openjdk`.
- **`INSTALL_FAILED_UPDATE_INCOMPATIBLE`** — a build signed with a *different* key is already
  installed (e.g. a debug build). Uninstall it first, then install the release.
- **Unsigned APK** — keystore missing or `VIBE_KEYSTORE_PASSWORD` unset at build time.

> Native build verification (signed APK install + on-device launch) runs on a machine with a
> JDK 17/21 + the Android SDK + `keytool` — not available in the headless CI sandbox, where only
> `tsc --noEmit` and `expo export` (the JS bundle) are checked.
