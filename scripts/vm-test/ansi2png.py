#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Render a `tmux capture-pane -p -e` text file to HTML, then PNG with headless Chromium."""
import html, os, re, subprocess, sys

BASE = ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
        "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"]

def c256(n):
    if n < 16: return BASE[n]
    if n < 232:
        n -= 16; v = [0, 95, 135, 175, 215, 255]
        return "#%02x%02x%02x" % (v[n // 36], v[n // 6 % 6], v[n % 6])
    g = 8 + (n - 232) * 10
    return "#%02x%02x%02x" % (g, g, g)

def render(text):
    out, st = [], {}
    def span(s):
        if not s: return
        css = []
        fg, bg = st.get("fg"), st.get("bg")
        if st.get("rev"): fg, bg = bg or "#1e1e1e", fg or "#d0d0d0"
        if fg: css.append(f"color:{fg}")
        if bg: css.append(f"background:{bg}")
        if st.get("b"): css.append("font-weight:bold")
        if st.get("dim"): css.append("opacity:.6")
        if st.get("i"): css.append("font-style:italic")
        if st.get("u"): css.append("text-decoration:underline")
        out.append(f'<span style="{";".join(css)}">{html.escape(s)}</span>' if css else html.escape(s))
    pos = 0
    for m in re.finditer(r"\x1b\[([0-9;:]*)m", text):
        span(text[pos:m.start()]); pos = m.end()
        p = [int(x) if x else 0 for x in re.split("[;:]", m.group(1))] or [0]
        i = 0
        while i < len(p):
            n = p[i]
            if n == 0: st = {}
            elif n == 1: st["b"] = 1
            elif n == 2: st["dim"] = 1
            elif n == 3: st["i"] = 1
            elif n == 4: st["u"] = 1
            elif n == 7: st["rev"] = 1
            elif n == 22: st.pop("b", None); st.pop("dim", None)
            elif n == 23: st.pop("i", None)
            elif n == 24: st.pop("u", None)
            elif n == 27: st.pop("rev", None)
            elif n in (38, 48):
                k = "fg" if n == 38 else "bg"
                if p[i + 1] == 5: st[k] = c256(p[i + 2]); i += 2
                elif p[i + 1] == 2: st[k] = "#%02x%02x%02x" % tuple(p[i + 2:i + 5]); i += 4
            elif n == 39: st.pop("fg", None)
            elif n == 49: st.pop("bg", None)
            elif 30 <= n <= 37: st["fg"] = BASE[n - 30]
            elif 40 <= n <= 47: st["bg"] = BASE[n - 40]
            elif 90 <= n <= 97: st["fg"] = BASE[n - 82]
            elif 100 <= n <= 107: st["bg"] = BASE[n - 92]
            i += 1
    span(text[pos:])
    return "".join(out)

src, dst = map(os.path.abspath, sys.argv[1:3])
text = open(src, encoding="utf-8").read()
lines = text.count("\n") + 1
cols = max(len(re.sub(r"\x1b\[[0-9;:]*m", "", l)) for l in text.split("\n"))
page = dst[:-4] + ".html"
open(page, "w", encoding="utf-8").write(
    '<html><body style="margin:0;background:#1e1e1e;color:#d0d0d0">'
    '<pre style="margin:8px;font:14px/1.2 \'DejaVu Sans Mono\',\'Noto Sans Mono\',monospace">'
    + render(text) + "</pre></body></html>")
w, h = int(cols * 8.5) + 16, int(lines * 16.8) + 16
subprocess.run([os.path.expanduser("~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell"), "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
                f"--window-size={w},{h}", f"--screenshot={dst}", "file://" + page], check=True,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(dst)
