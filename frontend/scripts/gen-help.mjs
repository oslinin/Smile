// Generates public/help.html as a wiki-style docs site (sidebar + pages) from
// the repo's markdown docs, and copies public/reference-table.html so the
// Reference Table page can embed it. Runs via the predev / prebuild npm
// hooks, so both local dev and the GitHub Pages build stay current.
//
// The app's "Help" link opens `${basePath}/help.html` in a new tab — that URL
// is preserved; what changed is that help.html is now a small single-page
// shell with a left sidebar (Overview / Limitations / Solutions / Reference
// Table) instead of a single long README dump. Overview, Limitations, and
// Solutions are markdown rendered client-independent (via `marked`, at build
// time) and shown/hidden with plain JS — no bundler, no React, so this stays
// a plain static file that works on GitHub Pages. The Reference Table page is
// a separate interactive HTML document (its own styles/filters/JS) — loaded
// in an <iframe> so it can't collide with the shell's CSS/JS.
//
// Mermaid fenced code blocks (the README has several architecture diagrams)
// are rendered client-side from the jsDelivr CDN, same as before.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";
import katex from "katex";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const publicDir = join(here, "..", "public");
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

// The README uses GitHub's native $ / $$ math delimiters (so it also renders
// correctly on github.com). Those spans have to be pulled out and rendered
// to static KaTeX HTML *before* marked.parse() runs, for two reasons:
//  1. Markdown's backslash-escaping (`\_`, `\!`, `\;`, ...) and emphasis
//     rules (`_..._`) would otherwise mangle the LaTeX source.
//  2. A lone `$` is also used for plain currency in prose (e.g. "$25 of
//     headroom"), which is ambiguous with math delimiters in general. Since
//     every genuine inline math span here contains a LaTeX-signal character
//     (\, ^, _, {, }, [, ]) and currency mentions never do, that's used to
//     tell them apart deterministically at build time — far safer than
//     asking a browser-side delimiter scanner to guess.
function extractMath(markdown) {
  const spans = [];
  const protect = (source, display) => {
    const rendered = katex.renderToString(source, { throwOnError: false, displayMode: display });
    spans.push(rendered);
    return `MATHSPANPLACEHOLDER${spans.length - 1}ENDMATHSPAN`;
  };

  // Display math: $$...$$, unambiguous since currency never uses double $.
  let text = markdown.replace(/\$\$([\s\S]+?)\$\$/g, (_, source) => protect(source, true));

  // Inline math: scan for $...$ pairs on a single line whose content looks
  // like LaTeX. Anything else (currency, an unpaired $) is left untouched.
  const looksLikeMath = /[\\^_{}[\]]/;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "$") {
      let j = i + 1;
      while (j < text.length && text[j] !== "$" && text[j] !== "\n") j++;
      const inner = text.slice(i + 1, j);
      if (text[j] === "$" && inner.length > 0 && !/^\s|\s$/.test(inner) && looksLikeMath.test(inner)) {
        out += protect(inner, false);
        i = j;
        continue;
      }
    }
    out += text[i];
  }
  return { text: out, spans };
}

const readDoc = (relPath) => readFileSync(join(repoRoot, relPath), "utf8");

const pages = [
  { id: "overview", label: "Overview", source: "README.md", mermaid: true },
  { id: "v3", label: "v3 Updates", source: "docs/v3-updates.md", mermaid: false },
  { id: "guide", label: "User Guide", source: "docs/guide.md", mermaid: false },
  { id: "screens", label: "Screens", source: "docs/screens.md", mermaid: false },
  { id: "limitations", label: "Limitations", source: "docs/limitations.md", mermaid: false },
  { id: "solutions", label: "Solutions", source: "docs/solutions.md", mermaid: false },
  { id: "copilot", label: "AI Copilot", source: "docs/copilot.md", mermaid: false },
  // Sponsor pages: one per protocol Smile is built on — features used, why,
  // value add, technical details, limitations, plans, glossary.
  { id: "aqua", label: "1inch Aqua", source: "docs/sponsors/aqua.md", mermaid: true, group: "Integrations" },
  { id: "chainlink", label: "Chainlink", source: "docs/sponsors/chainlink.md", mermaid: false },
  { id: "uniswap", label: "Uniswap", source: "docs/sponsors/uniswap.md", mermaid: false },
  { id: "thegraph", label: "The Graph", source: "docs/sponsors/thegraph.md", mermaid: false },
  { id: "arc", label: "Circle · Arc", source: "docs/sponsors/arc.md", mermaid: false },
  { id: "frontend", label: "Frontend", source: "docs/sponsors/frontend.md", mermaid: false },
];

// Every doc (not just the README) goes through extractMath first, so KaTeX
// spans survive marked.parse on all wiki pages.
// Every h2 gets a GitHub-style id (slug of its text, de-duplicated per page)
// so the sidebar TOC can address it and README-style #slug links resolve.
const slugify = (html) =>
  html.replace(/<[^>]+>/g, "").replace(/&[a-z]+;|&#\d+;/g, "").toLowerCase().trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
// Which hackathon a section came from: the same colours as the app's tab bar
// (lib/versions.tsx). Keyed by heading id, on every page.
const VERSION_HEX = { 1: "#38bdf8", 2: "#f59e0b", 3: "#e879f9" };
const SECTION_VERSION = {
  "trade": 1, "earn-one-click": 1, "earn-write-a-range": 1, "my-positions": 1, "vol-surface": 1, "receipts": 1,
  "buying-an-option-trade-tab": 1, "earning-as-a-liquidity-provider": 1,
  "overview": 2, "spreads": 2, "margin": 2, "risk-monitor": 2, "rfq": 2,
  "-ethonline-2026-continuation-track": 2, "book": 3, "agents": 3, "-agent-market-makers-agentic-markets-2026": 3,
};
const versionBadge = (v) =>
  ` <span style="font-size:0.6em;vertical-align:middle;border:1px solid ${VERSION_HEX[v]};color:${VERSION_HEX[v]};border-radius:4px;padding:1px 6px">v${v}</span>`;
const addHeadingIds = (html, pageId) => {
  const seen = new Set();
  return html.replace(/<h([23])>(.*?)<\/h\1>/g, (_, level, inner) => {
    let id = slugify(inner) || "section";
    let n = 1;
    while (seen.has(id)) id = `${slugify(inner) || "section"}-${n++}`;
    seen.add(id);
    const v = level === "2" ? SECTION_VERSION[id] : undefined;
    return `<h${level} id="${id}"${v ? ` style="border-left:4px solid ${VERSION_HEX[v]};padding-left:0.5em"` : ""}>${inner}${v ? versionBadge(v) : ""}</h${level}>`;
  });
};
const renderDoc = (relPath, pageId) => {
  const { text, spans } = extractMath(readDoc(relPath));
  return addHeadingIds(
    marked
      .parse(text, { gfm: true })
      .replace(/MATHSPANPLACEHOLDER(\d+)ENDMATHSPAN/g, (_, i) => spans[Number(i)]),
    pageId,
  );
};

const pageHtml = Object.fromEntries(pages.map((p) => [p.id, renderDoc(p.source, p.id)]));

// Standalone interactive documents (filters, cross-reference scrolling) —
// copied next to help.html and embedded via iframe rather than inlined, so
// their own CSS/JS can't collide with the wiki shell's.
const standalonePages = [
  { id: "reference", label: "Reference Table", file: "reference-table.html", title: "Smile reference table" },
  {
    id: "continuation-track",
    label: "Continuation Track",
    file: "continuation-track-reference.html",
    title: "Smile Continuation Track reference",
  },
];

mkdirSync(publicDir, { recursive: true });
for (const sp of standalonePages) {
  copyFileSync(join(repoRoot, "docs", sp.file), join(publicDir, sp.file));
}

const sidebarLinks = [
  ...pages.map((p) => `${p.group ? `<h3>${p.group}</h3>` : ""}<button class="nav-link" data-page="${p.id}">${p.label}</button>`),
  ...standalonePages.map((sp) => `<button class="nav-link" data-page="${sp.id}">${sp.label}</button>`),
].join("\n        ");

const pageSections = [
  ...pages.map(
    (p) => `<section id="page-${p.id}" class="page" data-mermaid="${p.mermaid}">
      <article class="doc">${pageHtml[p.id]}</article>
    </section>`
  ),
  ...standalonePages.map(
    (sp) => `<section id="page-${sp.id}" class="page page-reference">
      <iframe src="${basePath}/${sp.file}" title="${sp.title}" loading="lazy"></iframe>
    </section>`
  ),
].join("\n    ");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Smile — Docs</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.17/dist/katex.min.css" />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: #030712;
    color: #e5e7eb;
    font: 16px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .wiki { display: flex; min-height: 100vh; }
  .sidebar {
    flex: 0 0 220px;
    background: #0b1120;
    border-right: 1px solid #1f2937;
    padding: 24px 12px;
    position: sticky;
    top: 0;
    height: 100vh;
    overflow-y: auto;
  }
  .sidebar h2 {
    color: #fff;
    font-size: 0.95rem;
    margin: 0 12px 16px;
    letter-spacing: 0.02em;
  }
  .sidebar h3 {
    color: #6b7280;
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin: 16px 12px 6px;
  }
  .nav-link {
    display: block;
    width: 100%;
    text-align: left;
    background: none;
    border: none;
    color: #9ca3af;
    font: inherit;
    font-size: 0.9rem;
    padding: 8px 12px;
    border-radius: 6px;
    cursor: pointer;
    margin-bottom: 2px;
  }
  .nav-link:hover { background: #111827; color: #d1d5db; }
  .nav-link.active { background: #1e293b; color: #fff; font-weight: 600; }
  /* Section TOC, built at runtime from the active page's h2 headings. */
  .search { display: block; width: 100%; margin: 0 0 12px; padding: 7px 10px; border-radius: 6px; border: 1px solid #1f2937; background: #030712; color: #e5e7eb; font: inherit; font-size: 0.85rem; }
  .search:focus { outline: none; border-color: #3b82f6; }
  .results { margin: 0 0 12px; }
  .results .hit { display: block; width: 100%; text-align: left; background: none; border: none; cursor: pointer; padding: 6px 10px; border-radius: 6px; color: #d1d5db; font: inherit; font-size: 0.8rem; line-height: 1.35; }
  .results .hit:hover { background: #111827; }
  .results .hit .where { color: #6b7280; font-size: 0.7rem; display: block; }
  .results .hit mark { background: #1d4ed8; color: #fff; border-radius: 2px; padding: 0 1px; }
  .results .none { color: #6b7280; font-size: 0.78rem; padding: 6px 10px; }
  .toc { margin: 2px 0 8px 18px; border-left: 1px solid #1f2937; }
  .toc a { display: block; color: #6b7280; font-size: 0.78rem; line-height: 1.35; padding: 4px 10px; text-decoration: none; border-radius: 4px; }
  .toc a:hover { color: #d1d5db; background: #111827; }
  .toc a.current { color: #93c5fd; }
  .toc a.sub { padding-left: 26px; font-size: 0.72rem; color: #4b5563; }
  .toc a.sub:hover, .toc a.sub.current { color: #93c5fd; }
  .toc-row { display: flex; align-items: stretch; }
  .toc-row > a { flex: 1; min-width: 0; }
  .toc-caret { flex: 0 0 auto; width: 22px; border: none; background: none; color: #6b7280; cursor: pointer; font-size: 0.7rem; line-height: 1; padding: 0; border-radius: 4px; }
  .toc-caret:hover { color: #d1d5db; background: #111827; }
  .toc-caret::before { content: "\\25B8"; display: inline-block; transition: transform 0.12s; }
  .toc-caret[aria-expanded="true"]::before { transform: rotate(90deg); }
  .toc-children[hidden] { display: none; }
  .content { flex: 1; min-width: 0; }
  .page { display: none; }
  .page.active { display: block; }
  .doc { max-width: 880px; margin: 0 auto; padding: 48px 24px 96px; }
  .doc a[id^="tab-"] { display: block; scroll-margin-top: 16px; }
  .page-reference { height: 100vh; }
  .page-reference iframe { width: 100%; height: 100%; border: none; display: block; }
  h1, h2, h3, h4 { color: #fff; font-weight: 700; line-height: 1.25; margin: 1.8em 0 0.6em; }
  h1 { font-size: 2rem; border-bottom: 1px solid #1f2937; padding-bottom: 0.3em; }
  h2 { font-size: 1.5rem; border-bottom: 1px solid #1f2937; padding-bottom: 0.3em; }
  h3 { font-size: 1.2rem; }
  a { color: #60a5fa; text-decoration: none; }
  a:hover { text-decoration: underline; }
  p, li { color: #d1d5db; }
  code {
    background: #111827; border: 1px solid #1f2937; border-radius: 4px;
    padding: 0.1em 0.35em; font-size: 0.875em;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #fbcfe8;
  }
  pre {
    background: #0b1120; border: 1px solid #1f2937; border-radius: 8px;
    padding: 16px; overflow-x: auto;
  }
  pre code { background: none; border: none; padding: 0; color: #cbd5e1; }
  blockquote {
    margin: 1em 0; padding: 0.2em 1em; border-left: 3px solid #374151; color: #9ca3af;
  }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 0.9rem; }
  th, td { border: 1px solid #1f2937; padding: 8px 12px; text-align: left; }
  th { background: #111827; color: #fff; }
  img { max-width: 100%; }
  hr { border: none; border-top: 1px solid #1f2937; margin: 2em 0; }
  .mermaid { background: #0b1120; border: 1px solid #1f2937; border-radius: 8px; padding: 16px; margin: 1em 0; text-align: center; }

  @media (max-width: 760px) {
    .wiki { flex-direction: column; }
    .sidebar {
      position: static;
      height: auto;
      width: 100%;
      border-right: none;
      border-bottom: 1px solid #1f2937;
      display: flex;
      overflow-x: auto;
      padding: 12px;
    }
    .sidebar h2, .sidebar h3 { display: none; }
    .nav-link { width: auto; white-space: nowrap; margin-right: 4px; margin-bottom: 0; }
    .toc, .results { display: none; }
    .search { width: 160px; margin: 0 8px 0 0; flex: 0 0 auto; }
    .page-reference { height: 80vh; }
  }
</style>
</head>
<body>
  <div class="wiki">
    <nav class="sidebar">
      <h2>Smile Docs</h2>
      <input class="search" type="search" placeholder="Search docs… ( / )" aria-label="Search docs" />
      <div class="results" hidden></div>
      ${sidebarLinks}
    </nav>
    <div class="content">
      ${pageSections}
    </div>
  </div>
  <script>
    // Plain classic script: sidebar navigation must work even if the CDN
    // mermaid import below never resolves (offline, blocked, jsDelivr down).
    // A failed top-level ES module import aborts the ENTIRE module, so
    // mermaid is loaded separately, dynamically, with its own try/catch.
    var VALID_PAGES = ${JSON.stringify([...pages.map((p) => p.id), ...standalonePages.map((sp) => sp.id)])};
    var mermaidDone = new Set();
    var mermaidReady = null; // Promise<mermaid module> | null, set below

    function pendingMermaidBlocks(section) {
      return section.dataset.mermaid === "true" && !mermaidDone.has(section.id)
        && section.querySelectorAll("code.language-mermaid").length > 0;
    }

    async function renderMermaidIn(section) {
      if (!pendingMermaidBlocks(section) || !mermaidReady) return;
      const mermaid = await mermaidReady.catch(() => null);
      if (!mermaid) return; // CDN unavailable — diagrams stay as plain code blocks
      const blocks = section.querySelectorAll("code.language-mermaid");
      blocks.forEach((el) => {
        const pre = el.closest("pre");
        const div = document.createElement("div");
        div.className = "mermaid";
        div.textContent = el.textContent;
        pre.replaceWith(div);
      });
      mermaidDone.add(section.id);
      try { await mermaid.run({ nodes: section.querySelectorAll(".mermaid") }); }
      catch (e) { console.error("mermaid render failed", e); }
    }

    // Hash forms: "#page" or "#page/anchor" — the app's Help link uses
    // "#screens/tab-<id>" to land on the section for the tab in view.
    function showPage(id, anchor) {
      if (VALID_PAGES.indexOf(id) === -1) id = VALID_PAGES[0];
      document.querySelectorAll(".page").forEach(function (el) { el.classList.remove("active"); });
      document.querySelectorAll(".nav-link").forEach(function (el) { el.classList.remove("active"); });
      var section = document.getElementById("page-" + id);
      section.classList.add("active");
      document.querySelector('.nav-link[data-page="' + id + '"]').classList.add("active");
      renderMermaidIn(section);
      buildToc(id, section, anchor);
      history.replaceState(null, "", "#" + id + (anchor ? "/" + anchor : ""));
      if (anchor) {
        var target = document.getElementById(anchor);
        if (target) requestAnimationFrame(function () { target.scrollIntoView({ block: "start" }); });
      } else {
        window.scrollTo(0, 0);
      }
    }
    // Sidebar TOC under the active page: one link per h2, using the
    // <a id> anchor that precedes it (the Screens page's tab-<id>) or the
    // heading's own id. Pages without addressable h2s get no TOC.
    function buildToc(id, section, anchor) {
      document.querySelectorAll(".toc").forEach(function (el) { el.remove(); });
      // Flat list of {id, text, sub}, then grouped so each h3 nests under the
      // preceding h2 as a collapsible child (default closed).
      var items = [];
      section.querySelectorAll("h2, h3").forEach(function (h) {
        // marked wraps a bare <a id> line in a <p>: <p><a id="tab-margin"></a></p><h2>Margin</h2>
        var prev = h.previousElementSibling;
        if (prev && prev.tagName === "P" && prev.children.length === 1) prev = prev.children[0];
        var target = prev && prev.tagName === "A" && prev.id ? prev.id : h.id;
        if (target) items.push({ id: target, text: h.textContent.trim(), sub: h.tagName === "H3" });
      });
      if (items.length < 2) return;
      var groups = [];
      items.forEach(function (it) {
        if (!it.sub || groups.length === 0) groups.push({ head: it, children: [] });
        else groups[groups.length - 1].children.push(it);
      });
      var toc = document.createElement("div");
      toc.className = "toc";
      function mkLink(it) {
        var a = document.createElement("a");
        a.href = "#" + id + "/" + it.id;
        a.textContent = it.text;
        a.className = (it.sub ? "sub" : "") + (it.id === anchor ? " current" : "");
        a.addEventListener("click", function (e) { e.preventDefault(); showPage(id, it.id); });
        return a;
      }
      groups.forEach(function (g) {
        if (g.children.length === 0) { toc.appendChild(mkLink(g.head)); return; }
        var openHere = g.children.some(function (c) { return c.id === anchor; });
        var row = document.createElement("div"); row.className = "toc-row";
        var caret = document.createElement("button");
        caret.className = "toc-caret"; caret.type = "button";
        caret.setAttribute("aria-expanded", openHere ? "true" : "false");
        caret.setAttribute("aria-label", "Toggle " + g.head.text + " subsections");
        row.appendChild(caret); row.appendChild(mkLink(g.head));
        toc.appendChild(row);
        var kids = document.createElement("div"); kids.className = "toc-children"; kids.hidden = !openHere;
        g.children.forEach(function (c) { kids.appendChild(mkLink(c)); });
        toc.appendChild(kids);
        caret.addEventListener("click", function () {
          var open = caret.getAttribute("aria-expanded") === "true";
          caret.setAttribute("aria-expanded", open ? "false" : "true");
          kids.hidden = open;
        });
      });
      var link = document.querySelector('.nav-link[data-page="' + id + '"]');
      link.insertAdjacentElement("afterend", toc);
      var cur = toc.querySelector(".current");
      if (cur) cur.scrollIntoView({ block: "nearest" });
    }
    // Search: every page is already in the DOM, so index each h2 section's
    // text once and substring-match on it. Plain and instant; no library.
    var INDEX = null;
    function buildIndex() {
      INDEX = [];
      document.querySelectorAll("section.page").forEach(function (section) {
        var pageId = section.id.replace(/^page-/, "");
        var link = document.querySelector('.nav-link[data-page="' + pageId + '"]');
        var label = link ? link.textContent : pageId;
        var body = section.querySelector("article") || section;
        var cur = { page: pageId, label: label, anchor: "", heading: label, parts: [] };
        var entries = [cur];
        Array.prototype.forEach.call(body.children, function (el) {
          if (el.tagName === "H2") {
            var prev = el.previousElementSibling;
            if (prev && prev.tagName === "P" && prev.children.length === 1) prev = prev.children[0];
            var anchor = prev && prev.tagName === "A" && prev.id ? prev.id : el.id;
            cur = { page: pageId, label: label, anchor: anchor, heading: el.textContent.trim(), parts: [] };
            entries.push(cur);
          } else {
            cur.parts.push(el.textContent);
          }
        });
        entries.forEach(function (e) {
          e.text = e.parts.join(" ").replace(/\\s+/g, " ");
          e.lower = (e.heading + " " + e.text).toLowerCase();
          delete e.parts;
          if (e.text) INDEX.push(e);
        });
      });
    }
    function escapeHtml(s) { return s.replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; }); }
    function snippet(e, q) {
      var i = e.text.toLowerCase().indexOf(q);
      if (i < 0) return escapeHtml(e.text.slice(0, 90)) + "…";
      var a = Math.max(0, i - 40), b = Math.min(e.text.length, i + q.length + 50);
      return (a > 0 ? "…" : "") + escapeHtml(e.text.slice(a, i)) + "<mark>" + escapeHtml(e.text.slice(i, i + q.length)) + "</mark>" + escapeHtml(e.text.slice(i + q.length, b)) + (b < e.text.length ? "…" : "");
    }
    var searchBox = document.querySelector(".search");
    var resultsBox = document.querySelector(".results");
    function runSearch() {
      var q = searchBox.value.trim().toLowerCase();
      if (q.length < 2) { resultsBox.hidden = true; resultsBox.innerHTML = ""; return; }
      if (!INDEX) buildIndex();
      var hits = INDEX.filter(function (e) { return e.lower.indexOf(q) !== -1; });
      // Heading matches first, then in sidebar order.
      hits.sort(function (a, b) { return (b.heading.toLowerCase().indexOf(q) !== -1) - (a.heading.toLowerCase().indexOf(q) !== -1); });
      resultsBox.innerHTML = hits.length
        ? hits.slice(0, 30).map(function (e, i) {
            return '<button class="hit" data-i="' + i + '"><span class="where">' + escapeHtml(e.label) + (e.anchor ? " › " + escapeHtml(e.heading) : "") + "</span>" + snippet(e, q) + "</button>";
          }).join("") + (hits.length > 30 ? '<div class="none">' + (hits.length - 30) + " more — narrow the search</div>" : "")
        : '<div class="none">No matches</div>';
      resultsBox.hidden = false;
      resultsBox.querySelectorAll(".hit").forEach(function (btn, i) {
        btn.addEventListener("click", function () { var e = hits[i]; showPage(e.page, e.anchor || undefined); });
      });
    }
    searchBox.addEventListener("input", runSearch);
    searchBox.addEventListener("keydown", function (ev) { if (ev.key === "Escape") { searchBox.value = ""; runSearch(); searchBox.blur(); } });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "/" && document.activeElement !== searchBox && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { ev.preventDefault(); searchBox.focus(); }
    });
    function showHash(hash) {
      var parts = (hash || "#overview").slice(1).split("/");
      showPage(parts[0], parts[1]);
    }

    document.querySelectorAll(".nav-link").forEach(function (btn) {
      btn.addEventListener("click", function () { showPage(btn.dataset.page); });
    });

    showHash(location.hash);
    window.addEventListener("hashchange", function () { showHash(location.hash); });

    // Best-effort mermaid load — never blocks navigation or page rendering.
    mermaidReady = import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs")
      .then(function (mod) {
        var mermaid = mod.default;
        mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "loose" });
        var active = document.querySelector(".page.active");
        if (active) renderMermaidIn(active);
        return mermaid;
      })
      .catch(function (e) { console.warn("mermaid unavailable — diagrams will show as code blocks", e); throw e; });
  </script>
</body>
</html>
`;

writeFileSync(join(publicDir, "help.html"), html);
console.log(`gen-help: wrote ${join(publicDir, "help.html")} (${html.length} bytes) + reference-table.html`);
