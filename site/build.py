#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把仓库里的 Markdown 渲染成一个单文件、可搜索的静态站点（无外部依赖）。

用法：
  python site/build.py            # 生成 site/index.html
  python site/build.py --check    # 只检查是否与提交的 index.html 一致

配置在 site/config.json；源文件由 sources 通配符指定。
"""
from __future__ import annotations

import glob
import html
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


# ---------------------------------------------------------------- Markdown

def esc(text: str) -> str:
    return html.escape(text, quote=False)


def inline(text: str) -> str:
    s = esc(text)
    s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
    s = re.sub(r"!\[([^\]]*)\]\(([^)\s]+)\)",
               r'<img src="\2" alt="\1" loading="lazy">', s)
    s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"(?<!\*)\*([^*\n]+)\*(?!\*)", r"<em>\1</em>", s)
    return s


def _split_row(line: str) -> list:
    line = line.strip()
    if line.startswith("|"):
        line = line[1:]
    if line.endswith("|"):
        line = line[:-1]
    parts = re.split(r"(?<!\\)\|", line)
    return [p.replace("\\|", "|").strip() for p in parts]


def _table(lines: list, i: int) -> tuple:
    header = _split_row(lines[i])
    i += 2
    rows = []
    while i < len(lines) and lines[i].lstrip().startswith("|"):
        rows.append(_split_row(lines[i]))
        i += 1
    head = "".join(f"<th>{inline(c)}</th>" for c in header)
    body = "".join("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>"
                   for r in rows)
    return f'<div class="tw"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>', i


def md_to_html(text: str) -> str:
    lines = text.replace("\r\n", "\n").replace("\t", "    ").split("\n")
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("```"):
            lang = line[3:].strip()
            i += 1
            buf = []
            while i < len(lines) and not lines[i].startswith("```"):
                buf.append(lines[i])
                i += 1
            i += 1
            out.append(f'<pre class="code" data-lang="{esc(lang)}"><code>'
                       + esc("\n".join(buf)) + "</code></pre>")
            continue
        if not line.strip():
            i += 1
            continue
        m = re.match(r"^(#{1,4})\s+(.*)$", line)
        if m:
            lvl = min(len(m.group(1)) + 2, 6)
            out.append(f"<h{lvl}>{inline(m.group(2))}</h{lvl}>")
            i += 1
            continue
        if re.match(r"^\s*([-*_])\s*\1\s*\1", line):
            out.append("<hr>")
            i += 1
            continue
        if line.lstrip().startswith(">"):
            buf = []
            while i < len(lines) and lines[i].lstrip().startswith(">"):
                buf.append(re.sub(r"^\s*>\s?", "", lines[i]))
                i += 1
            out.append("<blockquote>" + md_to_html("\n".join(buf)) + "</blockquote>")
            continue
        if line.lstrip().startswith("|") and i + 1 < len(lines) and \
                re.match(r"^\s*\|?[\s:|-]+\|[\s:|-]*$", lines[i + 1]):
            block, i = _table(lines, i)
            out.append(block)
            continue
        if re.match(r"^\s*([-*+]|\d+\.)\s+", line):
            ordered = bool(re.match(r"^\s*\d+\.", line))
            items = []
            while i < len(lines) and re.match(r"^\s*([-*+]|\d+\.)\s+", lines[i]):
                items.append(re.sub(r"^\s*([-*+]|\d+\.)\s+", "", lines[i]))
                i += 1
            tag = "ol" if ordered else "ul"
            out.append(f"<{tag}>" + "".join(f"<li>{inline(x)}</li>" for x in items)
                       + f"</{tag}>")
            continue
        buf = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(
                r"^(#{1,4}\s|```|>|\s*([-*+]|\d+\.)\s|\s*\|)", lines[i]):
            buf.append(lines[i])
            i += 1
        out.append("<p>" + inline(" ".join(buf)) + "</p>")
    return "\n".join(out)


def plain(text: str) -> str:
    text = re.sub(r"```.*?```", " ", text, flags=re.S)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[#*>`|_\[\]()]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def first_heading(text: str) -> str:
    for line in text.splitlines():
        m = re.match(r"^#\s+(.*)$", line)
        if m:
            t = m.group(1).strip()
            t = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", t)
            t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
            t = t.replace("**", "").replace("__", "").replace("`", "")
            return t.strip()
    return ""


# ---------------------------------------------------------------- 内容

def collect(cfg: dict) -> list:
    files = []
    for pat in cfg["sources"]:
        for path in sorted(glob.glob(os.path.join(ROOT, pat), recursive=True)):
            if os.path.isfile(path) and not path.endswith("index.html"):
                if path not in files:
                    files.append(path)
    sections = []
    for path in files:
        rel = os.path.relpath(path, ROOT).replace("\\", "/")
        text = open(path, encoding="utf-8", errors="replace").read()
        if not text.strip():
            text = "（本页尚未填写）\n"
        top = rel.split("/")[0]
        group = cfg.get("group_of", {}).get(top, "总览")
        if rel == "README.md":
            group = cfg.get("group_of", {}).get("README.md", "总览")
        title = first_heading(text) or os.path.splitext(os.path.basename(path))[0]
        sections.append({
            "path": rel,
            "title": title,
            "group": group,
            "html": md_to_html(text),
            "text": plain(text).lower(),
        })
    # 组顺序按配置；组内按 config.order，其次目录层级，最后路径
    order = list(dict.fromkeys(cfg.get("group_order", [])))
    explicit = cfg.get("order") or []
    sections.sort(key=lambda s: (
        explicit.index(s["path"]) if s["path"] in explicit else 999,
        order.index(s["group"]) if s["group"] in order else 99,
        s["path"].count("/"),
        0 if os.path.basename(s["path"]).lower() == "readme.md" else 1,
        s["path"],
    ))
    return sections


# ---------------------------------------------------------------- 页面

CSS = """
:root{
  --bg:#070b12;--bg2:#0a111c;--panel:#0d1624;--panel2:#111c2e;
  --text:#e6edf7;--muted:#8fa3bb;--line:rgba(148,163,184,.16);
  --acc:__ACCENT__;--acc2:#818cf8;--warn:#fbbf24;--code:#0a1422;
  --shadow:0 24px 70px rgba(0,0,0,.45);--r:16px;
}
[data-theme="light"]{
  --bg:#f6f8fb;--bg2:#eef2f7;--panel:#ffffff;--panel2:#f1f5f9;
  --text:#0f172a;--muted:#55657a;--line:rgba(15,23,42,.12);
  --code:#f1f5f9;--shadow:0 20px 50px rgba(15,23,42,.10);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:78px}
body{margin:0;background:radial-gradient(1100px 520px at 82% -10%,rgba(94,234,212,.13),transparent 60%),var(--bg);color:var(--text);font:15.5px/1.75 "Segoe UI","Microsoft YaHei",system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--acc);text-decoration:none}
a:hover{text-decoration:underline}
code{font-family:"JetBrains Mono",Consolas,"Cascadia Code",monospace;font-size:.92em}
#bar{position:fixed;top:0;left:0;height:3px;width:0;background:linear-gradient(90deg,var(--acc),var(--acc2));z-index:60}
.top{position:sticky;top:0;z-index:50;display:flex;align-items:center;gap:14px;padding:10px 22px;backdrop-filter:blur(14px);background:color-mix(in srgb,var(--bg) 78%,transparent);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;color:var(--text);letter-spacing:.2px}
.brand .dot{width:9px;height:9px;border-radius:50%;background:var(--acc);box-shadow:0 0 16px var(--acc)}
.top .sp{flex:1}
.search{display:flex;align-items:center;gap:8px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:7px 11px;min-width:200px}
.search input{border:0;outline:0;background:transparent;color:var(--text);width:150px;font-size:13.5px}
.search kbd{font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:5px;padding:1px 5px}
.iconbtn{background:var(--panel);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:7px 11px;cursor:pointer;font-size:14px}
.iconbtn:hover{border-color:var(--acc)}
.hero{position:relative;display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:36px;align-items:center;max-width:1180px;margin:0 auto;padding:72px 26px 54px}
.eyebrow{display:inline-block;font-size:11.5px;letter-spacing:2.4px;color:var(--acc);border:1px solid var(--line);border-radius:999px;padding:5px 12px;background:var(--panel)}
.hero h1{font-size:clamp(34px,5vw,58px);line-height:1.08;margin:18px 0 14px;letter-spacing:-1px}
.hero h1 span{background:linear-gradient(120deg,var(--acc),var(--acc2));-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{color:var(--muted);font-size:16.5px;max-width:58ch;margin:0 0 22px}
.cta{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:8px;border-radius:11px;padding:10px 16px;border:1px solid var(--line);color:var(--text);background:var(--panel);font-weight:600;font-size:13.5px}
.btn.primary{background:linear-gradient(120deg,var(--acc),#2dd4bf);color:#04211d;border:0}
.btn:hover{text-decoration:none;border-color:var(--acc)}
.stats{display:flex;gap:26px;margin-top:28px;flex-wrap:wrap}
.stat b{display:block;font-size:24px;line-height:1.1}
.stat span{font-size:11.5px;color:var(--muted);letter-spacing:.6px}
.art{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow);overflow:hidden}
.art .bar2{display:flex;gap:6px;padding:11px 13px;border-bottom:1px solid var(--line)}
.art .bar2 i{width:10px;height:10px;border-radius:50%;background:#2a3a4f;display:block}
.art .bar2 i:nth-child(1){background:#f87171}.art .bar2 i:nth-child(2){background:#fbbf24}.art .bar2 i:nth-child(3){background:#34d399}
.art pre{margin:0;padding:18px 18px 20px;font-size:12.2px;line-height:1.65;color:#b7c6da;overflow:auto}
.art pre .k{color:var(--acc)}.art pre .c{color:#64748b}
main{display:grid;grid-template-columns:280px minmax(0,1fr);gap:34px;max-width:1180px;margin:0 auto;padding:20px 26px 80px;align-items:start}
.side{position:sticky;top:76px;max-height:calc(100vh - 96px);overflow:auto;padding-right:6px}
.side h4{font-size:11px;letter-spacing:1.6px;color:var(--muted);margin:18px 0 6px;text-transform:uppercase}
.side a{display:block;color:var(--muted);font-size:13.2px;padding:5px 9px;border-radius:8px;border-left:2px solid transparent;line-height:1.45}
.side a:hover{color:var(--text);background:var(--panel);text-decoration:none}
.side a.active{color:var(--acc);border-left-color:var(--acc);background:var(--panel)}
.content{min-width:0}
section.card{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:var(--r);padding:30px 34px;margin:0 0 26px;box-shadow:0 10px 30px rgba(0,0,0,.15)}
section.card>h2{margin:0 0 4px;font-size:23px;letter-spacing:-.3px}
.src{font-size:11.5px;color:var(--muted);font-family:Consolas,monospace;margin-bottom:16px}
.content h3{font-size:19px;margin:26px 0 10px}
.content h4{font-size:16.5px;margin:22px 0 8px}
.content h5{font-size:15px;margin:18px 0 6px;color:var(--muted)}
.content p{margin:10px 0}
.content ul,.content ol{padding-left:22px;margin:10px 0}
.content li{margin:4px 0}
.content blockquote{margin:14px 0;padding:10px 16px;border-left:3px solid var(--acc);background:var(--panel2);border-radius:0 10px 10px 0;color:var(--muted)}
.content hr{border:0;border-top:1px solid var(--line);margin:22px 0}
.content code{background:var(--code);border:1px solid var(--line);border-radius:5px;padding:1px 6px;color:#c7f5ec}
.content pre.code{background:var(--code);border:1px solid var(--line);border-radius:12px;padding:16px 18px;overflow:auto;margin:14px 0;position:relative}
.content pre.code code{background:none;border:0;padding:0;color:#cfe3f5;font-size:12.8px;line-height:1.7}
.content pre.code[data-lang]:not([data-lang=""])::before{content:attr(data-lang);position:absolute;top:8px;right:12px;font-size:10.5px;color:var(--muted);letter-spacing:.8px}
.tw{overflow:auto;margin:14px 0}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th,td{border:1px solid var(--line);padding:8px 11px;text-align:left;vertical-align:top}
th{background:var(--panel2);font-weight:600}
tbody tr:nth-child(even){background:color-mix(in srgb,var(--panel2) 55%,transparent)}
.hit{outline:2px solid var(--acc);outline-offset:6px;border-radius:var(--r)}
.empty{color:var(--muted);text-align:center;padding:40px}
footer{max-width:1180px;margin:0 auto;padding:26px;border-top:1px solid var(--line);color:var(--muted);font-size:12.5px;display:flex;gap:16px;flex-wrap:wrap}
footer .sp{flex:1}
@media (max-width:960px){
  .hero{grid-template-columns:1fr;padding-top:46px}.art{order:-1}
  main{grid-template-columns:1fr;padding:10px 16px 60px}
  .side{position:fixed;inset:56px auto 0 0;width:min(82vw,320px);background:var(--bg);border-right:1px solid var(--line);padding:12px 14px;transform:translateX(-105%);transition:.25s;z-index:45;max-height:none}
  .side.open{transform:none;box-shadow:var(--shadow)}
  #menu{display:inline-flex}
  section.card{padding:22px 18px}
}
@media print{.top,.side,.cta,#bar{display:none}main{display:block}section.card{break-inside:avoid;box-shadow:none}}
"""

JS = """
(function(){
  var root=document.documentElement;
  var saved=localStorage.getItem('theme');
  if(saved) root.dataset.theme=saved;
  document.getElementById('theme').onclick=function(){
    var t=root.dataset.theme==='light'?'dark':'light';
    root.dataset.theme=t; localStorage.setItem('theme',t);
  };
  var bar=document.getElementById('bar');
  addEventListener('scroll',function(){
    var h=document.body.scrollHeight-innerHeight;
    bar.style.width=(h>0?(scrollY/h*100):0)+'%';
  },{passive:true});
  var side=document.querySelector('.side'), menu=document.getElementById('menu');
  if(menu) menu.onclick=function(){side.classList.toggle('open')};
  var links=[].slice.call(document.querySelectorAll('.side a[href^="#"]'));
  var secs=links.map(function(a){return document.getElementById(a.getAttribute('href').slice(1))});
  function active(){
    var y=scrollY+120, idx=0;
    secs.forEach(function(s,i){ if(s && s.offsetTop<=y) idx=i; });
    links.forEach(function(a,i){a.classList.toggle('active',i===idx)});
  }
  addEventListener('scroll',active,{passive:true}); active();
  var q=document.getElementById('q');
  function search(){
    var v=(q.value||'').trim().toLowerCase();
    var shown=0;
    document.querySelectorAll('section.card').forEach(function(s){
      var ok=!v || s.dataset.text.indexOf(v)>=0;
      s.style.display=ok?'':'none'; s.classList.toggle('hit',!!v&&ok); if(ok) shown++;
    });
    links.forEach(function(a){
      var id=a.getAttribute('href').slice(1); var s=document.getElementById(id);
      var ok=!v || (s && s.dataset.text.indexOf(v)>=0);
      a.style.display=ok?'':'none';
    });
    var badge=document.getElementById('hits');
    if(badge) badge.textContent=v?shown+' 个结果':'';
    if(v && shown===0) document.getElementById('none').style.display='block';
    else document.getElementById('none').style.display='none';
  }
  if(q){ q.addEventListener('input',search); addEventListener('keydown',function(e){
    if((e.ctrlKey||e.metaKey)&&e.key==='k'){e.preventDefault();q.focus();}
    if(e.key==='Escape'){q.value='';search();q.blur();}
  });}
  search();
})();
"""


def esc_attr(s: str) -> str:
    return html.escape(s, quote=True)


def render(cfg: dict, sections: list) -> str:
    accent = cfg.get("accent", "#5eead4")
    for i, s in enumerate(sections, 1):
        s["sid"] = f"s{i}"
    groups = []
    for s in sections:
        if s["group"] not in groups:
            groups.append(s["group"])
    toc = []
    for g in groups:
        toc.append(f"<h4>{esc(g)}</h4>")
        for s in sections:
            if s["group"] == g:
                toc.append(f'<a href="#{s["sid"]}">{esc(s["title"])}</a>')
    stats = cfg.get("stats") or [[str(len(sections)), "篇内容"]]
    stat_html = "".join(f'<div class="stat"><b>{esc(str(n))}</b><span>{esc(l)}</span></div>'
                        for n, l in stats)
    raw_art = cfg.get("hero_art") or []
    art = raw_art if isinstance(raw_art, str) else "\n".join(raw_art)
    cards = []
    for s in sections:
        cards.append(
            f'<section class="card" id="{s["sid"]}" data-text="{esc_attr(s["text"][:20000])}">'
            f'<h2>{esc(s["title"])}</h2><div class="src">{esc(s["path"])}</div>'
            f'{s["html"]}</section>')
    repo = cfg["repo"]
    first = sections[0]["sid"] if sections else "top"
    return f"""<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{esc(cfg["title"])}</title>
<meta name="description" content="{esc_attr(cfg.get("description", ""))}">
<meta property="og:title" content="{esc_attr(cfg["title"])}">
<meta property="og:description" content="{esc_attr(cfg.get("description", ""))}">
<meta name="color-scheme" content="dark light">
<style>{CSS.replace("__ACCENT__", accent)}</style>
</head>
<body>
<div id="bar"></div>
<header class="top">
  <a class="brand" href="#top"><span class="dot"></span>{esc(cfg.get("brand", cfg["title"]))}</a>
  <span class="sp"></span>
  <span class="search"><input id="q" placeholder="搜索内容…" aria-label="搜索"><kbd>Ctrl K</kbd></span>
  <span id="hits" style="font-size:12px;color:var(--muted)"></span>
  <button class="iconbtn" id="menu" title="目录" style="display:none">☰</button>
  <button class="iconbtn" id="theme" title="切换主题">◐</button>
  <a class="iconbtn" href="https://github.com/{repo}" title="GitHub">GitHub</a>
</header>
<a id="top"></a>
<section class="hero">
  <div>
    <span class="eyebrow">{esc(cfg.get("eyebrow", ""))}</span>
    <h1>{esc(cfg["title"]).replace(" ", "<br>", 1) if cfg.get("split_title") else esc(cfg["title"])}</h1>
    <p class="lede">{esc(cfg.get("tagline", ""))}</p>
    <div class="cta">
      <a class="btn primary" href="#{first}">开始阅读</a>
      <a class="btn" href="opensource.html">开放源码说明</a>
      <a class="btn" href="https://github.com/{repo}">源码 / Star</a>
      <a class="btn" href="https://github.com/{repo}/blob/main/README.md">README</a>
    </div>
    <div class="stats">{stat_html}</div>
  </div>
  <div class="art">
    <div class="bar2"><i></i><i></i><i></i></div>
    <pre>{art}</pre>
  </div>
</section>
<main>
  <aside class="side">{''.join(toc)}</aside>
  <div class="content">
    {''.join(cards)}
    <div id="none" class="empty" style="display:none">没有匹配的内容</div>
  </div>
</main>
<footer>
  <span>{esc(cfg.get("footer", ""))}</span>
  <span class="sp"></span>
  <a href="opensource.html">开放源码说明</a>
  <a href="https://github.com/{repo}">GitHub</a>
  <a href="https://github.com/{repo}/blob/main/{esc(cfg.get("license_file", "LICENSE"))}">{esc(cfg.get("license", "License"))}</a>
  <span>© {esc(cfg.get("year", "2026"))} {esc(cfg.get("owner", "Mistweir"))}</span>
</footer>
<script>{JS}</script>
</body>
</html>
"""


def main() -> int:
    cfg = json.load(open(os.path.join(HERE, "config.json"), encoding="utf-8"))
    sections = collect(cfg)
    out = render(cfg, sections)
    target = os.path.join(HERE, "index.html")
    if "--check" in sys.argv:
        if not os.path.exists(target):
            print("site/index.html 不存在")
            return 1
        old = open(target, encoding="utf-8").read()
        if old != out:
            print("site/index.html 与源文件不一致：请运行 python site/build.py")
            return 1
        print("site 检查通过")
        return 0
    with open(target, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(out)
    print(f"OK {len(sections)} sections -> {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
