# -*- coding: utf-8 -*-
"""مولد أيقونات التطبيق (PNG) بدون أي مكتبات خارجية.
Copyright (c) 2026 Abdalla Abbadi — MIT License"""
import struct, zlib, os

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)

def make_icon(size, path):
    W = H = size
    rows = []
    cx, cy = W / 2, H / 2
    R = W * 0.5
    # كapsula الميكروفون
    mw, mh = W * 0.26, H * 0.34
    mx0, mx1 = cx - mw / 2, cx + mw / 2
    my0, my1 = cy - H * 0.26, cy + H * 0.08
    # قوس الحبر
    arc_r = W * 0.20
    # قاعدة الميكروفون
    stem_w = W * 0.03
    base_w = W * 0.16
    for y in range(H):
        row = bytearray()
        t = y / (H - 1)
        for x in range(W):
            s = x / (W - 1)
            # خلفية متدرجة قطرياً
            g = (s + t) / 2
            r = int(30 + 40 * g)
            gg = int(60 + 90 * g)
            b = int(140 + 100 * g)
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            # دائرة داخلية فاتحة خلف الرمز
            if d < R * 0.78:
                edge = max(0.0, 1.0 - (R * 0.78 - d) / (W * 0.05)) if d > R * 0.70 else 0.0
                r = int(r * 0.55 + 90 * 0.45); gg = int(gg * 0.55 + 120 * 0.45); b = int(b * 0.55 + 210 * 0.45)
            # كابسولا الميكروفون (بيضاء)
            if mx0 <= x <= mx1 and my0 <= y <= my1:
                rr = mw / 2
                if my1 - rr <= y <= my1 and (x - cx) ** 2 + (y - (my1 - rr)) ** 2 <= rr * rr:
                    pass
                r, gg, b = 245, 248, 255
            # قوس فوق الكابسولا
            ad = ((x - cx) ** 2 + (y - (my0 + (my1 - my0) * 0.35)) ** 2) ** 0.5
            if abs(ad - arc_r) < W * 0.022 and x > cx or abs(ad - arc_r) < W * 0.022 and x <= cx:
                if ad < arc_r + W * 0.02 and y < my1:
                    r, gg, b = 235, 240, 255
            # ساق وقاعدة
            if abs(x - cx) < stem_w and my1 <= y <= my1 + H * 0.06:
                r, gg, b = 235, 240, 255
            if abs(x - cx) < base_w and my1 + H * 0.06 <= y <= my1 + H * 0.085:
                r, gg, b = 235, 240, 255
            row += bytes((r, gg, b))
        rows.append(bytes(row))
    raw = b"".join(b"\x00" + r for r in rows)
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 9))
           + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)
    print("wrote", path, os.path.getsize(path), "bytes")

here = os.path.dirname(os.path.abspath(__file__))
out = os.path.normpath(os.path.join(here, "..", "app", "icons"))
os.makedirs(out, exist_ok=True)
make_icon(192, os.path.join(out, "icon-192.png"))
make_icon(512, os.path.join(out, "icon-512.png"))
print("ICONS_OK")
