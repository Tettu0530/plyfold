// Patches the bundled Open Artifact runtime and UI assets so Plyfold can:
// 1. Render a single unified h-9 pane header (native drag, PaneMenu, i18n, harmonized dark theme) without losing any
//    Open Artifact features (Share/Export popover, Comments, Version History, Rename, Duplicate, Pin, Delete, Switch).
// 2. Localize Open Artifact Home & Shell into Japanese (and sync with Plyfold's UI language via `?lang=ja|en|zh-CN`).
// 3. Create artifacts from the library on a fresh installation in workspace-only mode.
// All chrome changes are strictly gated on `?plyfold=1` (and `window.parent !== window`) so opening Open Artifact in an
// external browser remains completely untouched.
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const JA_DICTIONARY = await readFile(join(import.meta.dirname, "artifact-ja.json"), "utf8");
const UI_TOKENS = await readFile(join(import.meta.dirname, "../src/ui-tokens.css"), "utf8");
export const PATCH_REV = `plyfold-chrome-${createHash("sha256")
  .update(await readFile(new URL(import.meta.url)))
  .update(JA_DICTIONARY)
  .update(UI_TOKENS)
  .digest("hex")
  .slice(0, 12)}`;

const BUILTIN_TYPES_JA = {
  docs: {
    title: "ドキュメント",
    description: "タブ・見出し・チェックリスト・表・コメント・変更履歴・Markdown/Word/PDF 書き出しに対応した共同編集ドキュメント。",
  },
  sheets: {
    title: "スプレッドシート",
    description: "数式エンジン・フィルタ・条件付き書式・グラフ・CSV/Excel 入出力を備えた共有スプレッドシート。",
  },
  whiteboard: {
    title: "ホワイトボード",
    description: "付箋・図形・セクション・矢印・手描き・テーブルなどをエージェントと共同編集できる無限キャンバス。",
  },
  slides: {
    title: "スライド（プレゼン資料）",
    description: "スライド一覧・発表者ノート・フルスクリーン発表・書き出しに対応したプレゼンテーション資料。",
  },
  "design-system": {
    title: "デザインシステム",
    description: "トークン・ブランドガイド・コンポーネントプレビュー・フォントをローカルで管理・編集できるデザインシステム。",
  },
  design: {
    title: "デザイン（キャンバス）",
    description: "画面・コンポーネント・プロトタイプを HTML アートボードとして並べて編集できるデザインキャンバス。",
  },
  data: {
    title: "データ（ダッシュボード・レポート）",
    description: "MCP コネクタや CSV/JSON からインタラクティブなダッシュボードやレポートを構築するデータページ。",
  },
  motion: {
    title: "モーション（アニメーション動画）",
    description: "シーンごとの HTML/CSS/JS と音声・字幕で作成し、MP4/GIF などに書き出せるアニメーション動画。",
  },
  page: {
    title: "ページ（自由な HTML ページ）",
    description: "エージェントが作成する自由なインタラクティブ HTML ページ。ローカルでそのまま動かして共有・コメントできます。",
  },
};

function replaceExact(content, target, replacement, label) {
  const index = content.indexOf(target);
  if (index === -1) {
    throw new Error(`Open Artifact patch anchor not found (${label}): ${target.slice(0, 80)}`);
  }
  if (content.indexOf(target, index + target.length) !== -1) {
    throw new Error(`Open Artifact patch anchor matched more than once (${label})`);
  }
  return content.slice(0, index) + replacement + content.slice(index + target.length);
}

async function singleAsset(dir, prefix, ext) {
  const entries = await readdir(dir);
  const matches = entries.filter((name) => name.startsWith(prefix) && name.endsWith(ext));
  if (matches.length !== 1) {
    throw new Error(`Expected 1 ${prefix}*${ext} in ${dir}, found ${matches.length}`);
  }
  return join(dir, matches[0]);
}

function extractJsObjectLiteral(source, varName) {
  const marker = `${varName}={`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Could not locate ${varName} dictionary in Open Artifact bundle`);
  let i = start + marker.length - 1;
  let depth = 0;
  let inStr = false;
  let quote = "";
  let esc = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === quote) inStr = false;
    } else {
      if (ch === '"' || ch === "'") {
        inStr = true;
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
  }
  const objSrc = source.slice(start + marker.length - 1, i + 1);
  return new Function(`return (${objSrc})`)();
}

function validateJaDict(enDict, jaDict) {
  const missing = Object.keys(enDict).filter((k) => !(k in jaDict));
  if (missing.length > 0) {
    throw new Error(`artifact-ja.json is missing ${missing.length} keys (first: ${missing.slice(0, 5).join(", ")})`);
  }
  const placeholders = (s) =>
    [...String(s).matchAll(/\{(\w+)\}/g)]
      .map((m) => m[1])
      .sort()
      .join(",");
  for (const key of Object.keys(enDict)) {
    if (placeholders(enDict[key]) !== placeholders(jaDict[key])) {
      throw new Error(`artifact-ja.json placeholder mismatch for "${key}": expected {${placeholders(enDict[key])}}, got {${placeholders(jaDict[key])}}`);
    }
  }
}

/** Resolve locale from ?lang= (persisted in sessionStorage when framed) -> sessionStorage -> navigator.language */
function makeLocaleResolver(fnName) {
  return `function ${fnName}(n){let s=n;try{const u=new URL(location.href),f=parent!==window,q=u.searchParams.get("lang");if(q){if(f)sessionStorage.setItem("plyfold_lang",q);s=q}else if(f){const k=sessionStorage.getItem("plyfold_lang");if(k)s=k}}catch{}if(s&&/^ja\\b/i.test(s))return"ja";if(s&&/^zh\\b/i.test(s))return"zh-CN";return"en"}`;
}

const PLYFOLD_DETECT_SNIPPET = `(()=>{try{const u=new URL(location.href),f=parent!==window;if(f&&u.searchParams.get("plyfold")==="1")sessionStorage.setItem("plyfold_embed","1");const l=u.searchParams.get("lang");if(f&&l)sessionStorage.setItem("plyfold_lang",l);if(f&&(u.searchParams.get("plyfold")==="1"||sessionStorage.getItem("plyfold_embed")==="1"))document.documentElement.dataset.plyfold="1"}catch{}})()`;

const PLYFOLD_THEME_CSS = String.raw`
/* Plyfold dark surface harmonization when embedded with ?plyfold=1. In a light theme the page keeps its own light surfaces */
:root[data-plyfold="1"][data-theme="light"] {
  --plyfold-primary: #262626;
  --plyfold-primary-foreground: #fafafa;
  --plyfold-hover: #ebebeb;
  --plyfold-focus: #8a8a8a;
}

:root[data-plyfold="1"]:not([data-theme="light"]),
:root[data-plyfold="1"][data-theme="dark"] {
  --open-artifact-canvas: #0a0a0a;
  --open-artifact-surface: #171717;
  --open-artifact-surface-2: #262626;
  --open-artifact-hover: var(--plyfold-hover);
  --open-artifact-line: rgb(255 255 255 / 0.1);
  --open-artifact-line-strong: rgb(255 255 255 / 0.18);
  --open-artifact-fg: #fafafa;
  --open-artifact-fg-muted: #a1a1a1;
  --open-artifact-fg-subtle: #737373;
  --open-artifact-danger: #f87171;
}

/* Match the desktop controls while leaving the rendered artifact document in its own frame. */
:root[data-plyfold="1"] :is(button:not([role="switch"], .rounded-full), button.size-8.rounded-full, button.rounded-control) {
  border-radius: var(--plyfold-control-radius);
}

:root[data-plyfold="1"] button.bg-accent.text-accent-fg {
  background-color: var(--plyfold-primary);
  color: var(--plyfold-primary-foreground);
}

:root[data-plyfold="1"] button.bg-accent.text-accent-fg:hover:not(:disabled, [aria-disabled="true"]) {
  filter: brightness(0.9);
}

:root[data-plyfold="1"] :is(button, [role="menuitem"], [role="option"], input, textarea):focus-visible {
  outline-color: var(--plyfold-focus);
}

:root[data-plyfold="1"] :is([role="menu"], [role="listbox"]) {
  padding: var(--plyfold-menu-inset);
  border: var(--plyfold-border-width) solid var(--open-artifact-line);
  border-radius: calc(var(--plyfold-control-radius) + var(--plyfold-menu-inset) + var(--plyfold-border-width));
}

:root[data-plyfold="1"] :is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], input.rounded-control, textarea.rounded-lg) {
  border-radius: var(--plyfold-control-radius);
}

:root[data-plyfold="1"] .rounded-control.bg-surface-2.p-0\.5 {
  border-radius: calc(var(--plyfold-control-radius) + 0.125rem);
}

:root[data-plyfold="1"] .rounded-xl.border.bg-surface:is(.p-3\.5, :has(> .p-3\.5)) {
  border-radius: calc(var(--plyfold-control-radius) + 0.875rem + var(--plyfold-border-width));
}

:root[data-plyfold="1"] .max-w-\[1040px\] {
  max-width: none;
  padding: 0.75rem 0.75rem 1rem;
}

/* The tab already names the page, and its description reads the same every time */
:root[data-plyfold="1"] .max-w-\[1040px\] h1,
:root[data-plyfold="1"] .max-w-\[1040px\] h1 + p {
  display: none;
}

:root[data-plyfold="1"] [role="dialog"].p-5 {
  border: var(--plyfold-border-width) solid var(--open-artifact-line);
  border-radius: calc(var(--plyfold-control-radius) + 1.25rem + var(--plyfold-border-width));
}
`;

const PLYFOLD_SHELL_CSS = `
/* Keep Open Artifact's <header> mounted (so its Share/Export popover and Delete modal portals keep working)
   while giving 100% of the header space to Plyfold's unified h-9 pane bar. */
html[data-plyfold="1"] header[data-plyfold-hidden="1"] {
  position: fixed;
  top: 0;
  right: 12px;
  width: 1px;
  height: 1px;
  overflow: hidden;
  padding: 0;
  margin: 0;
  border: 0;
  opacity: 0;
  pointer-events: none;
}
`;

// Appended after the Shell's save reporter so it can access the module-scoped store and actions.
// The publisher runs from a store subscription. Read the snapshot directly instead of calling React hooks.
const SHELL_BRIDGE_HELPERS = `let __pfLast=null;
function __pfIsActive(){return document.documentElement.dataset.plyfold==="1"}
function __pfSnapshot(){
  const s=$.getState(),b=s.boot;
  if(!b)return null;
  const role=ci(b),cloud=b.cloud??null;
  const owner=s.artifact?.owner??null,report=s.report;
  const actions=SI(report).filter(p=>b.type!=="docs"||p.id!=="rename_doc"&&p.id!=="open_page_list").map(p=>({id:p.id,label:YB(p),disabled:!!p.disabled}));
  const title=b.type==="docs"&&report.title||s.artifact?.title||b.title||"";
  const locTypeTitle=(id,fallback)=>uo==="ja"&&__pfTypesJa[id]?__pfTypesJa[id].title:fallback||"";
  const agentName=U4(s.host,b,S("agent"));
  const lib=s.library?FC(s.library,owner).list.slice(0,12).map(c=>({id:c.id,title:c.title||c.id,typeTitle:locTypeTitle(c.type,c.typeTitle)})):null;
  return{
    openArtifact:"plyfold_state",
    id:b.id,
    title,
    type:b.type,
    pageReady:!!s.pageReady,
    typeTitle:locTypeTitle(b.type,b.typeTitle),
    root:b.root||"",
    bytes:typeof s.artifact?.bytes==="number"?s.artifact.bytes:null,
    pinned:!!s.artifact?.pinned,
    readOnly:!LC(role),
    isTypeServer:!!b.typeServer,
    canRename:m4(role)&&(b.type!=="docs"||!!mf(report,"rename_doc")),
    canPin:!cloud||!!cloud.user,
    canDuplicate:!cloud&&(b.type!=="docs"||!report.leaveLosesWork),
    canDelete:!cloud&&!b.typeServer,
    canExport:b.typeServer?b.typeServer.role==="owner"&&!!report.formats?.length:Al(report),
    canManageModels:!cloud&&yf(b),
    shareOpen:!!s.shareOpen,
    shared:!!X4(s.share.view,report,s.artifact),
    agentName,
    working:my(owner,report),
    saveState:b.type==="docs"&&report.saved==="reconnecting"?"reconnecting":TI(report),
    hasHistory:!!(report.history??(!s.pageReady&&s.rememberedChrome.history)),
    historyReady:!!(s.pageReady&&report.history),
    comments:report.comments&&BC(report)?{on:!!report.comments.on,open:!!report.comments.open,count:Math.max(0,report.comments.count||0),unread:report.comments.unread===!0,ready:!!s.pageReady}:null,
    actions,
    owner:owner?{session:owner.session,harness:owner.harness,harnessTitle:owner.harnessTitle??owner.harness,live:!!owner.live}:null,
    library:lib,
    libraryTotal:s.library?s.library.length:null
  };
}
function __pfPublish(force){
  if(!__pfIsActive())return;
  const h=$.getState().host;
  if(!h||h.via!=="frame")return;
  const snap=__pfSnapshot();
  if(!snap)return;
  const raw=JSON.stringify(snap);
  if(!force&&raw===__pfLast)return;
  __pfLast=raw;
  window.parent.postMessage(snap,h.origin);
}
function __pfCmd(o){
  const s=$.getState(),b=s.boot;
  if(!b)return;
  switch(o.cmd){
    case"open_share":s.shareOpen&&s.shareTab==="share"?s.closeShare():s.openShare("share");break;
    case"open_export":s.openShare("export");break;
    case"open_models":if(!b.cloud&&yf(b))s.setUsagePanelOpen(!0);break;
    case"pin":a6();break;
    case"rename":b.type==="docs"?Ol("rename_doc"):typeof o.title==="string"&&r6(o.title);break;
    case"duplicate":i6();break;
    case"delete":s.setConfirmingDelete(!0);break;
    case"history":Cn({cmd:"history"});break;
    case"comments_toggle":{
      const cm=s.report.comments;
      if(cm){const ro=!LC(ci(b));Cn(ro?{cmd:"comments_list",open:!cm.open}:{cmd:"comments_mode",on:!cm.on})}
      break;
    }
    case"editor_action":typeof o.id==="string"&&Ol(o.id);break;
    case"save_now":Ol("save_now");break;
    case"copy_link":Gu();break;
    case"copy_path":f6();break;
    case"refresh":Rk();break;
    case"open_session":Lk();break;
    case"refresh_library":Dk();break;
  }
}`;

export async function patchBundledArtifact(cliRoot) {
  const shellDir = join(cliRoot, "vendor/shell");
  const homeDir = join(cliRoot, "vendor/home");
  const homeAssetsDir = join(homeDir, "assets");
  const jaDict = JSON.parse(JA_DICTIONARY);
  const jaJson = JSON.stringify(jaDict);
  const builtinTypesJaJson = JSON.stringify(BUILTIN_TYPES_JA);

  // 1. Patch shell/index.html: preboot bar=0, dark tokens, ja error messages, cache bust
  const shellHtmlPath = join(shellDir, "index.html");
  let shellHtml = await readFile(shellHtmlPath, "utf8");
  shellHtml = replaceExact(
    shellHtml,
    `if(r.searchParams.get("toolbar")==="0"||o&&(e?.type==="slides"||e?.type==="data")&&r.hash==="#view-inline")return 0`,
    `if(o&&r.searchParams.get("plyfold")==="1"){try{sessionStorage.setItem("plyfold_embed","1")}catch{}}if(o&&r.searchParams.get("lang")){try{sessionStorage.setItem("plyfold_lang",r.searchParams.get("lang"))}catch{}}const pf=o&&(r.searchParams.get("plyfold")==="1"||(()=>{try{return sessionStorage.getItem("plyfold_embed")==="1"}catch{return!1}})());if(pf){document.documentElement.dataset.plyfold="1";return 0}if(r.searchParams.get("toolbar")==="0"||o&&(e?.type==="slides"||e?.type==="data")&&r.hash==="#view-inline")return 0`,
    "shell/index.html preboot bar",
  );
  shellHtml = replaceExact(
    shellHtml,
    `var f={en:{message:"This page could not load.",retry:"Try again"},zh:{message:"\\u9875\\u9762\\u6CA1\\u80FD\\u52A0\\u8F7D\\u3002",retry:"\\u91CD\\u8BD5"}};function S(e){let t=e.document,o=t.getElementById(s.skeleton),r=t.getElementById(s.error);if(!r)return;let n=/^zh\\b/i.test(String(e.navigator?.language??""))?f.zh:f.en`,
    `var f={en:{message:"This page could not load.",retry:"Try again"},ja:{message:"このページを読み込めませんでした。",retry:"再試行"},zh:{message:"\\u9875\\u9762\\u6CA1\\u80FD\\u52A0\\u8F7D\\u3002",retry:"\\u91CD\\u8BD5"}};function S(e){let t=e.document,o=t.getElementById(s.skeleton),r=t.getElementById(s.error);if(!r)return;let L=String(e.navigator?.language??"");try{const u=new URL(e.location.href),q=u.searchParams.get("lang")||(e.parent!==e?sessionStorage.getItem("plyfold_lang"):null);if(q)L=q}catch{}let n=/^ja\\b/i.test(L)?f.ja:/^zh\\b/i.test(L)?f.zh:f.en`,
    "shell/index.html preboot i18n",
  );
  shellHtml = replaceExact(
    shellHtml,
    `      html,\n      body {`,
    `      :root[data-plyfold="1"],\n      :root[data-plyfold="1"]:not([data-theme="light"]),\n      :root[data-plyfold="1"][data-theme="dark"] {\n        --oa-preboot-canvas: #0a0a0a;\n        --oa-preboot-surface: #171717;\n        --oa-preboot-line: rgb(255 255 255 / 0.1);\n        --oa-preboot-fg: #fafafa;\n        --oa-preboot-fg-muted: #a1a1a1;\n        --oa-preboot-fg-subtle: #737373;\n      }\n      html,\n      body {`,
    "shell/index.html preboot theme",
  );
  shellHtml = shellHtml.replace(/(\/_open-artifact\/shell\/assets\/index-[^"']+\.(?:js|css))(?=["'])/g, `$1?v=${PATCH_REV}`);
  await writeFile(shellHtmlPath, shellHtml, "utf8");

  // 2. Patch the Home document's embedded layout before its modules run.
  const homeHtmlPath = join(homeDir, "index.html");
  let homeHtml = await readFile(homeHtmlPath, "utf8");
  homeHtml = replaceExact(
    homeHtml,
    `    <script>window.__OPEN_ARTIFACT_HOME__ = /*__OPEN_ARTIFACT_HOME__*/null;</script>`,
    `    <script>${PLYFOLD_DETECT_SNIPPET};window.__OPEN_ARTIFACT_HOME__ = /*__OPEN_ARTIFACT_HOME__*/null;</script>\n    <style>html[data-plyfold="1"],html[data-plyfold="1"] body{background:#0a0a0a;}</style>`,
    "home/index.html preboot",
  );

  // 3. Patch shell & home CSS
  const themeCss = "\n" + UI_TOKENS + PLYFOLD_THEME_CSS;
  const shellCssPath = await singleAsset(join(shellDir, "assets"), "index-", ".css");
  const shellCss = await readFile(shellCssPath, "utf8");
  await writeFile(shellCssPath, shellCss + themeCss + PLYFOLD_SHELL_CSS, "utf8");

  const homeCssPath = await singleAsset(homeAssetsDir, "main-", ".css");
  const homeCss = await readFile(homeCssPath, "utf8");
  await writeFile(homeCssPath, homeCss + themeCss, "utf8");

  // 4. Home and its runtime updater share a locale module. Keep their imports on the same patched URL.
  const homeLocalePath = await singleAsset(homeAssetsDir, "RuntimeUpdate-", ".js");
  let homeLocale = await readFile(homeLocalePath, "utf8");
  validateJaDict(extractJsObjectLiteral(homeLocale, "Z1"), jaDict);
  homeLocale = replaceExact(
    homeLocale,
    String.raw`function hT(n){return n&&/^zh\b/i.test(n)?"zh-CN":"en"}const gT=hT(typeof navigator>"u"?void 0:navigator.language);function J1(n,a){return a?n.replace(/\{(\w+)\}/g,(l,s)=>s in a?String(a[s]):l):n}function mT(n,a,l){return J1((n==="zh-CN"?W1[a]:void 0)??Z1[a],l)}`,
    `const __pfJa=${jaJson};${makeLocaleResolver("hT")}` +
      String.raw`const gT=hT(typeof navigator>"u"?void 0:navigator.language);function J1(n,a){return a?n.replace(/\{(\w+)\}/g,(l,s)=>s in a?String(a[s]):l):n}function mT(n,a,l){return J1((n==="ja"?__pfJa[a]:n==="zh-CN"?W1[a]:void 0)??Z1[a],l)}`,
    "home shared Japanese i18n",
  );
  await writeFile(homeLocalePath, homeLocale, "utf8");

  const homeJsPath = await singleAsset(homeAssetsDir, "main-", ".js");
  let homeJs = await readFile(homeJsPath, "utf8");
  homeJs = replaceExact(
    homeJs,
    `setArtifacts:t=>e({artifacts:t}),setProject:t=>e({project:t}),setTypes:t=>e({types:t})`,
    `setArtifacts:t=>e({artifacts:__pfLocArt(t)}),setProject:t=>e({project:t}),setTypes:t=>e({types:__pfLocTypes(t)})`,
    "home JS localized built-in type titles",
  );
  homeJs = replaceExact(homeJs, "rt=e=>`/a/${encodeURIComponent(e)}`", "rt=e=>`/a/${encodeURIComponent(e)}${location.search}`", "home JS artifact URL helper");
  homeJs = `const __pfTypesJa=${builtinTypesJaJson};
function __pfLocArt(artifacts){
  if(dt!=="ja"||!Array.isArray(artifacts))return artifacts;
  return artifacts.map(x=>{const type=x&&__pfTypesJa[x.type];return type?{...x,typeTitle:type.title}:x});
}
function __pfLocTypes(response){
  if(dt!=="ja"||!Array.isArray(response?.types))return response;
  return {...response,types:response.types.map(x=>{const type=x&&x.source==="builtin"&&__pfTypesJa[x.id];return type?{...x,title:type.title,description:type.description}:x})};
}\n${homeJs}`;
  await writeFile(homeJsPath, homeJs, "utf8");

  const homeAssets = new Set(await readdir(homeAssetsDir));
  const versionHomeAssets = (content) =>
    content.replace(/((?:\/_open-artifact\/home\/assets\/|assets\/|\.\/)([\w.-]+\.(?:js|css)))(?=["'])/g, (url, _, name) =>
      homeAssets.has(name) ? `${url}?v=${PATCH_REV}` : url,
    );
  await writeFile(homeHtmlPath, versionHomeAssets(homeHtml), "utf8");
  const libraryHtmlPath = join(homeDir, "library/index.html");
  await writeFile(libraryHtmlPath, versionHomeAssets(await readFile(libraryHtmlPath, "utf8")), "utf8");
  for (const name of homeAssets) {
    if (!name.endsWith(".js")) continue;
    const path = join(homeAssetsDir, name);
    const original = await readFile(path, "utf8");
    const versioned = versionHomeAssets(original);
    if (versioned !== original) await writeFile(path, versioned, "utf8");
  }

  // 5. Patch shell JS: Japanese i18n + ?lang= sync + hide header visually when embedded in Plyfold + bridge
  const shellJsPath = await singleAsset(join(shellDir, "assets"), "index-", ".js");
  let shellJs = await readFile(shellJsPath, "utf8");
  validateJaDict(extractJsObjectLiteral(shellJs, "pz"), jaDict);
  shellJs = replaceExact(
    shellJs,
    String.raw`function xC(e){return e&&/^zh\b/i.test(e)?"zh-CN":"en"}const uo=xC(typeof navigator>"u"?void 0:navigator.language);function mz(e,n){return n?e.replace(/\{(\w+)\}/g,(s,a)=>a in n?String(n[a]):s):e}function uy(e,n,s){return mz((e==="zh-CN"?hz[n]:void 0)??pz[n],s)}`,
    `const __pfJa=${jaJson},__pfTypesJa=${builtinTypesJaJson};${makeLocaleResolver("xC")}` +
      String.raw`const uo=xC(typeof navigator>"u"?void 0:navigator.language);function mz(e,n){return n?e.replace(/\{(\w+)\}/g,(s,a)=>a in n?String(n[a]):s):e}function uy(e,n,s){return mz((e==="ja"?__pfJa[n]:e==="zh-CN"?hz[n]:void 0)??pz[n],s)}`,
    "shell JS Japanese i18n",
  );
  shellJs = replaceExact(
    shellJs,
    `Oy(),ud=null,Nk()}function Nk(){const e=I4($.getState().report),n=JSON.stringify(e);n!==ud&&zo(e)&&(ud=n)}`,
    `Oy(),ud=null,Nk(),__pfLast=null,__pfPublish(!0)}function Nk(){const e=I4($.getState().report),n=JSON.stringify(e);n!==ud&&zo(e)&&(ud=n)}${SHELL_BRIDGE_HELPERS}`,
    "shell JS host connection and state bridge",
  );
  shellJs = replaceExact(
    shellJs,
    `if(n.openArtifact==="goto"){const a=$.getState().host;if(!a||a.via!=="frame"||e.origin!==a.origin)return;Mk(n.hash);return}`,
    `if(n.openArtifact==="goto"){const a=$.getState().host;if(!a||a.via!=="frame"||e.origin!==a.origin)return;Mk(n.hash);return}if(n.openArtifact==="plyfold_cmd"){const a=$.getState().host;if(!__pfIsActive()||!a||a.via!=="frame"||e.origin!==a.origin)return;__pfCmd(n);return}`,
    "shell JS plyfold_cmd handler",
  );
  shellJs = replaceExact(
    shellJs,
    `s=n?{openArtifact:"shell_hello",version:n.version,protocol:Xz,artifact:n.url,id:n.id,title:n.title,type:n.type}:null`,
    `s=n?{openArtifact:"shell_hello",version:n.version,protocol:Xz,artifact:n.url,id:n.id,title:n.title,type:n.type,plyfoldChrome:__pfIsActive()}:null`,
    "shell JS shell_hello plyfoldChrome flag",
  );
  shellJs = replaceExact(
    shellJs,
    `const i=$.subscribe((c,d)=>{(c.report.saved!==d.report.saved||c.report.leaveLosesWork!==d.report.leaveLosesWork)&&Nk()});`,
    `const i=$.subscribe((c,d)=>{(c.report.saved!==d.report.saved||c.report.leaveLosesWork!==d.report.leaveLosesWork)&&Nk(),__pfPublish(!1)});`,
    "shell JS plyfold_state publisher",
  );
  shellJs = replaceExact(
    shellJs,
    `return u.jsxs("header",{"aria-label":S("artifactOptions"),`,
    `return u.jsxs("header",{...__pfIsActive()?{"data-plyfold-hidden":"1","aria-hidden":!0,inert:!0}:{},"aria-label":S("artifactOptions"),`,
    "shell JS header hidden attribute",
  );
  await writeFile(shellJsPath, shellJs, "utf8");

  // In workspace-only mode, the library's workspace must exist before the daemon resolves paths inside it.
  const runtimePath = join(cliRoot, "vendor/open-artifact.mjs");
  const runtime = await readFile(runtimePath, "utf8");
  const libraryCaller = "const caller2 = { harness: HOME_HARNESS, session: null, workspace: this.settings.homeWorkspace };";
  await writeFile(
    runtimePath,
    replaceExact(
      runtime,
      libraryCaller,
      `if (this.store.enforceWorkspaceDirectories) mkdirSync9(this.settings.homeWorkspace, { recursive: true });\n            ${libraryCaller}`,
      "initialize the library workspace before creating an artifact",
    ),
    "utf8",
  );

  // Apache-2.0 Section 4(b): record modifications in NOTICE
  const noticePath = join(cliRoot, "NOTICE");
  const notice = await readFile(noticePath, "utf8").catch(() => "");
  const attribution = `\nModified by Plyfold (${PATCH_REV}): harmonized dark theme tokens, added Japanese localization with ?lang= sync, added optional ?plyfold=1 host chrome bridge for embedded desktop panes, and initialized the library workspace before creating an artifact in workspace-only mode.\n`;
  if (!notice.includes(PATCH_REV)) {
    await writeFile(noticePath, notice + attribution, "utf8");
  }
}
