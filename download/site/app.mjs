import { REPOSITORY, detectTarget, downloadLinks, releaseInfo } from "./targets.mjs";

// Static copy lives in index.html: Chinese as the text, English in data-en. These are the strings built here.
const TEXT = {
  "zh-CN": {
    title: "Cleo · 所有 agent，一个工作区",
    description: "Cleo 把 Codex、Claude Code 和 ACP agent 放进同一个桌面工作区，共用会话、记忆和子任务路由。提供 macOS、Windows 与 Linux 版本。",
    download: "下载",
    downloadFor: { macos: "下载 macOS 版", windows: "下载 Windows 版", linux: "下载 Linux 版" },
    chip: { "macos-arm64": "Apple 芯片", "macos-x64": "Intel", "windows-x64": "x64", "linux-deb": "Debian / Ubuntu · x64" },
    platforms: "所有平台",
    language: "EN",
    languageLabel: "Switch to English",
    docs: `${REPOSITORY}/blob/main/docs/README.md`,
    guide: `${REPOSITORY}/blob/main/docs/guide/installation.md`,
  },
  en: {
    title: "Cleo · Every agent. One workspace.",
    description: "Cleo runs Codex, Claude Code, Gemini and ACP agents in one desktop workspace with shared sessions, memory, workflows and Swarm. For macOS, Windows and Linux.",
    download: "Download",
    downloadFor: { macos: "Download for macOS", windows: "Download for Windows", linux: "Download for Linux" },
    chip: { "macos-arm64": "Apple silicon", "macos-x64": "Intel", "windows-x64": "x64", "linux-deb": "Debian / Ubuntu · x64" },
    platforms: "All platforms",
    language: "中文",
    languageLabel: "切换到中文",
    docs: `${REPOSITORY}/blob/main/docs/README.en.md`,
    guide: `${REPOSITORY}/blob/main/docs/guide/installation.en.md`,
  },
};

const root = document.documentElement;
const cta = document.querySelector("#cta");
const ctaMeta = document.querySelector("#cta-meta");
let language = "zh-CN";
let detected = { os: null, target: null };
let release = null;

function stored(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* Storage can be unavailable; the page works without it. */ }
  return null;
}

function element(tag, properties, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

function href(target) {
  return downloadLinks(target, release)?.archive ?? `${REPOSITORY}/releases/latest`;
}

function renderDownloads() {
  const text = TEXT[language];
  const { os, target } = detected;
  // A Mac whose chip the browser does not report gets both installers side by side.
  const choices = target ? [target] : os === "macos" ? ["macos-arm64", "macos-x64"] : [];
  cta.replaceChildren(...choices.map((choice, index) => element("a", {
    className: `button large${index ? "" : " primary"}`,
    href: href(choice),
    textContent: target ? text.downloadFor[os] : `${text.download} · ${text.chip[choice]}`,
  })));
  if (!choices.length) cta.append(element("a", { className: "button large primary", href: "#download", textContent: text.download }));

  const facts = [release?.tag, target ? text.chip[target] : os === "macos" ? "macOS" : "macOS · Windows · Linux"].filter(Boolean);
  ctaMeta.replaceChildren(facts.join(" · "));
  if (choices.length) ctaMeta.append(" · ", element("a", { href: "#download", textContent: text.platforms }));

  for (const link of document.querySelectorAll("[data-target]")) {
    link.href = href(link.dataset.target);
    link.classList.toggle("current", link.dataset.target === choices[0]);
  }
  const date = release?.published ? new Intl.DateTimeFormat(language, { dateStyle: "long" }).format(new Date(release.published)) : null;
  document.querySelector("#version").textContent = [release?.tag, date].filter(Boolean).join(" · ");
  if (release) {
    document.querySelector("#notes").href = `${REPOSITORY}/releases/tag/${release.tag}`;
    document.querySelector("#all-files").href = `${REPOSITORY}/releases/tag/${release.tag}`;
  }
}

function setLanguage(next) {
  language = next;
  const english = language === "en";
  const text = TEXT[language];
  root.lang = language;
  for (const node of document.querySelectorAll("[data-en]")) {
    node.dataset.zh ??= node.textContent;
    node.textContent = english ? node.dataset.en : node.dataset.zh;
  }
  for (const node of document.querySelectorAll("[data-en-label]")) {
    node.dataset.zhLabel ??= node.getAttribute("aria-label");
    node.setAttribute("aria-label", english ? node.dataset.enLabel : node.dataset.zhLabel);
  }
  document.title = text.title;
  document.querySelector('meta[name="description"]')?.setAttribute("content", text.description);
  const toggle = document.querySelector("#language");
  toggle.textContent = text.language;
  toggle.lang = english ? "zh-CN" : "en";
  toggle.setAttribute("aria-label", text.languageLabel);
  document.querySelector("#docs-link").href = document.querySelector("#docs-link-footer").href = text.docs;
  document.querySelector("#install-guide").href = text.guide;
  renderDownloads();
}

document.querySelector("#language").addEventListener("click", () => {
  setLanguage(language === "en" ? "zh-CN" : "en");
  stored("cleo-site-language", language);
});

// The window: the segmented control and the sidebar both choose what it shows.
const scenes = document.querySelector("#scenes");
const tabs = [...scenes.querySelectorAll("[role=tab]")];
function showScene(name) {
  const index = tabs.findIndex((tab) => tab.dataset.scene === name);
  if (index < 0) return;
  scenes.style.setProperty("--index", index);
  for (const tab of tabs) {
    const selected = tab.dataset.scene === name;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !selected;
  }
  for (const row of document.querySelectorAll(".sidebar [data-scene]")) row.classList.toggle("on", row.dataset.scene === name);
  document.querySelector("#window").dataset.scene = name;
}
for (const control of document.querySelectorAll(".stage [data-scene]")) {
  if (control.id !== "window") control.addEventListener("click", () => showScene(control.dataset.scene));
}
scenes.addEventListener("keydown", (event) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
  showScene(next.dataset.scene);
  next.focus();
});

async function detect() {
  let hints = navigator.userAgentData || {};
  try {
    if (navigator.userAgentData?.getHighEntropyValues) {
      hints = await navigator.userAgentData.getHighEntropyValues(["architecture", "bitness", "wow64"]);
    }
  } catch { /* Browsers may withhold the architecture; the platform is still known. */ }
  detected = detectTarget({ userAgent: navigator.userAgent, platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints, hints });
  renderDownloads();
}

async function loadRelease() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("https://api.github.com/repos/StDoses72/Cleo-AI-agent/releases/latest", { signal: controller.signal });
    if (!response.ok) throw new Error("Release unavailable");
    release = releaseInfo(await response.json());
    renderDownloads();
  } catch { /* Without the release, every button follows GitHub's "latest" link. */ } finally { clearTimeout(timeout); }
}

showScene("code");
// The inline script in index.html has already chosen the language for the first paint.
setLanguage(root.lang === "en" ? "en" : "zh-CN");
void detect();
void loadRelease();
