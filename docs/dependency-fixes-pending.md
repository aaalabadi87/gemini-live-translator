# إصلاحات معلّقة تحتاج صلاحية workflows

تطبيق GitHub الحالي لا يملك صلاحية تعديل ملفات `.github/workflows/*` (403 Resource not accessible by integration)، فلم تُطبَّق تغييرات الـ workflows بعد. التغييرات الجاهزة للتطبيق يدوياً أو بعد منح الصلاحية:

## .github/workflows/build-android.yml

```yaml
name: Build Android APK

on:
  push:
    branches: [main]
    paths:
      - "app/**"
      - "scripts/**"
      - "capacitor.config.json"
      - "package.json"
      - ".github/workflows/build-android.yml"
    tags: ["v*"]
  workflow_dispatch:

jobs:
  apk:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Setup Node
        uses: actions/setup-node@v7
        with:
          node-version: 20

      - name: Setup Java 17
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: 17

      - name: Install dependencies
        run: npm install --no-audit --no-fund

      - name: Prepare www (stamp build version)
        run: |
          sed -i "s/__BUILD__/${GITHUB_SHA::7}/" app/sw.js
          node scripts/prepare-www.js

      - name: Add Android platform
        run: |
          npx cap add android || npx cap sync android
          npx cap sync android

      - name: Grant microphone permission
        run: |
          f=android/app/src/main/AndroidManifest.xml
          grep -q "RECORD_AUDIO" "$f" || sed -i 's#<application#<uses-permission android:name="android.permission.RECORD_AUDIO" /><application#' "$f"

      - name: Build debug APK
        run: cd android && chmod +x gradlew && ./gradlew assembleDebug --no-daemon

      - name: Upload APK artifact
        uses: actions/upload-artifact@v7
        with:
          name: live-translate-debug-apk
          path: android/app/build/outputs/apk/debug/app-debug.apk

      - name: Release (on version tags)
        if: startsWith(github.ref, 'refs/tags/')
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          gh release create "${GITHUB_REF#refs/tags/}" \
            android/app/build/outputs/apk/debug/app-debug.apk \
            --title "${GITHUB_REF#refs/tags/}" \
            --prerelease \
            --notes "DEBUG APK (unsigned, internal testing only, not for store) - Live Translator APK — © Abdalla Abbadi <a.abbadi@edcad.ae>" \
            --repo "$GITHUB_REPOSITORY"
```

## .github/workflows/esp32-build.yml

```yaml
name: Build ESP32 firmware

on:
  push:
    branches: [main]
    paths:
      - "esp32/**"
      - ".github/workflows/esp32-build.yml"
  workflow_dispatch:

jobs:
  compile:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        board:
          - { fqbn: "esp32:esp32:esp32", name: "ESP32-Classic" }
          - { fqbn: "esp32:esp32:esp32s3", name: "ESP32-S3" }
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Install arduino-cli
        run: |
          # Pinned arduino-cli 1.5.1 with SHA-256 verification (no curl | sh)
          curl -fsSL -o /tmp/arduino-cli.tar.gz https://github.com/arduino/arduino-cli/releases/download/v1.5.1/arduino-cli_1.5.1_Linux_64bit.tar.gz
          echo "28a8e119c498a25607821c36cb2dc49e8463941b261a0d99091baa7bc692dd2b  /tmp/arduino-cli.tar.gz" | sha256sum -c -
          tar -xzf /tmp/arduino-cli.tar.gz -C /usr/local/bin arduino-cli
          arduino-cli config init
          arduino-cli config add board_manager.additional_urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
          arduino-cli core update-index
          arduino-cli core install esp32:esp32@2.0.17

      - name: Install libraries
        # WebSockets pinned; ArduinoJson stays 6.21.5 on purpose to match firmware API - do not bump without code migration
        run: arduino-cli lib install "WebSockets@2.7.2" "ArduinoJson@6.21.5"

      - name: Compile firmware (${{ matrix.board.name }})
        run: arduino-cli compile --fqbn ${{ matrix.board.fqbn }} esp32/gemini_live_translate --warnings none

      - name: Upload compiled binaries
        uses: actions/upload-artifact@v7
        with:
          name: esp32-firmware-${{ matrix.board.name }}
          path: esp32/gemini_live_translate/build
```

## .github/workflows/deploy-pages.yml

```yaml
name: Deploy PWA to GitHub Pages

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Stamp build version into service worker (auto-update)
        run: sed -i "s/__BUILD__/${GITHUB_SHA::7}/" app/sw.js

      - name: Setup Pages
        uses: actions/configure-pages@v6

      - name: Upload artifact
        uses: actions/upload-pages-artifact@v5
        with:
          path: app

      - name: Deploy to GitHub Pages
        id: deployment
        uses: actions/deploy-pages@v5
```

© 2026 Abdalla Abbadi, All Rights Reserved, connect@3bbadi.com
