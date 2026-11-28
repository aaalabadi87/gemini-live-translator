#!/usr/bin/env node
/* prepare-www.js — ينسخ مجلد app إلى www لأغراض Capacitor/APK
 * Copyright (c) 2026 Abdalla Abbadi <a.abbadi@edcad.ae> — MIT */
const fs = require("fs");
const path = require("path");
const src = path.join(__dirname, "..", "app");
const dst = path.join(__dirname, "..", "www");
if (!fs.existsSync(path.join(src, "index.html"))) {
  console.error("app/index.html not found");
  process.exit(1);
}
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
console.log("www prepared from app/");
