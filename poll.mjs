#!/usr/bin/env node
// GitHub PR review notifier.
// Stream 1: PRs needing my review (reads the "Needs my review" query from VS Code settings).
// Stream 2: New review activity (APPROVED / CHANGES_REQUESTED / COMMENTED) on MY PRs ("My PRs" query).
// State is diffed between runs so only *new* items fire a notification.

import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)); // dir this script lives in (for bundled assets)

// ---- config -------------------------------------------------------------
// Precedence for every setting: environment variable > config file > built-in default.
// Config file: $GH_PR_NOTIFIER_CONFIG, else ~/.config/gh-pr-notifier/config.json (JSON).
// See config.example.json for all keys.
const CONFIG_PATH = process.env.GH_PR_NOTIFIER_CONFIG
  || join(homedir(), ".config/gh-pr-notifier/config.json");

function loadConfigFile() {
  if (!existsSync(CONFIG_PATH)) return {};
  try { return JSON.parse(readFileSync(CONFIG_PATH, "utf8")); }
  catch (e) { console.error(`Ignoring invalid config ${CONFIG_PATH}: ${e.message}`); return {}; }
}
const FILE = loadConfigFile();
const env = (k) => { const v = process.env[k]; return v === undefined || v === "" ? undefined : v; };
const pick = (envKey, fileKey, dflt) => env(envKey) ?? FILE[fileKey] ?? dflt;

const SETTINGS = pick("EDITOR_SETTINGS", "editorSettingsPath",
  join(homedir(), "Library/Application Support/Code/User/settings.json"));
const STATE_DIR = pick("STATE_DIR", "stateDir", HERE); // defaults next to the script (gitignored)
const STATE_FILE = join(STATE_DIR, "state.json");
const GH = pick("GH_BIN", "ghBin", "gh");
const NOTIFIER = pick("NOTIFIER_BIN", "notifierBin", "terminal-notifier");

const REVIEW_QUEUE_LABEL = pick("REVIEW_QUEUE_LABEL", "reviewQueueLabel", "🔍 Needs my review (no bots)");
const MY_PRS_LABEL = pick("MY_PRS_LABEL", "myPrsLabel", "My PRs");
// Optional: supply the search query directly and skip the editor-settings lookup entirely
// (lets the tool run with no VS Code / no settings.json at all).
const REVIEW_QUEUE_QUERY = pick("REVIEW_QUEUE_QUERY", "reviewQueueQuery", null);
const MY_PRS_QUERY = pick("MY_PRS_QUERY", "myPrsQuery", null);

// Review states on my PRs worth a ping. Env = comma-separated; file = array or string.
const parseStates = (v) => (Array.isArray(v) ? v : String(v).split(","))
  .map((s) => s.trim().toUpperCase()).filter(Boolean);
const NOTIFY_REVIEW_STATES = new Set(parseStates(
  env("NOTIFY_REVIEW_STATES") ?? FILE.notifyReviewStates ?? "APPROVED,CHANGES_REQUESTED,COMMENTED"));

// Also notify on conversation comments + inline-thread replies on my PRs (not just submitted reviews).
const truthy = (v, dflt) => (v === undefined ? dflt : !(v === false || v === "false" || v === "0" || v === ""));
const NOTIFY_COMMENTS = truthy(env("NOTIFY_COMMENTS") ?? FILE.notifyComments, true);

// Extra bot authors to silence (machine-user bots that don't carry GitHub's Bot type or a "bot"
// name, e.g. renovate-coveo, stepsecurity-app). Case-insensitive substring match. Comma-sep / array.
const parseList = (v) => (Array.isArray(v) ? v : String(v).split(",")).map((s) => s.trim().toLowerCase()).filter(Boolean);
const IGNORE_AUTHORS = parseList(env("IGNORE_AUTHORS") ?? FILE.ignoreAuthors ?? "");

// What a plain click on a "PR needs your review" notification does:
//   "github" (default) opens the PR on github.com;
//   "claude" opens a new Claude Code chat in VS Code with the review prompt prefilled (not sent);
//   "both" does both: the PR in your browser and the prefilled Claude Code chat.
const REVIEW_CLICK_ACTION = String(pick("REVIEW_CLICK_ACTION", "reviewClickAction", "github")).toLowerCase();
// Also show "Open PR" / "Review in Claude" / "Both" buttons on those notifications, so you can pick
// per notification. Needs terminal-notifier >= 3 (-action). A small background process waits for
// the choice, for up to REVIEW_ACTIONS_TIMEOUT seconds.
const REVIEW_ACTIONS = truthy(env("REVIEW_ACTIONS") ?? FILE.reviewActions, true);
const REVIEW_ACTIONS_TIMEOUT = Number(pick("REVIEW_ACTIONS_TIMEOUT", "reviewActionsTimeout", 86400)) || 86400;
// Prompt prefilled in that chat; {url} is replaced by the PR URL.
const REVIEW_PROMPT = String(pick("REVIEW_PROMPT", "reviewPrompt", "/code-review {url}"));
// -------------------------------------------------------------------------

// Decide if a comment/review author is a bot. Takes the API `user` object so we can read its
// `type` ("Bot" for GitHub Apps). Also catches "[bot]" suffix, names ending in "bot" (coveobot),
// "bot" as a word, and the configurable IGNORE_AUTHORS denylist.
function isBotUser(u) {
  const login = (u?.login || "").toLowerCase();
  if (!login) return true;
  if (u?.type === "Bot") return true;
  if (/\[bot\]$/.test(login) || /bot$/.test(login) || /\bbot\b/.test(login)) return true;
  return IGNORE_AUTHORS.some((p) => login.includes(p));
}
const clip = (s, n = 140) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);

// "owner/name" with only the chars GitHub actually allows in each segment.
const isValidRepo = (r) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r);

// Hard allowlist for what we'll let the OS open: parsed (not regex-matched) and locked to
// https + github.com host, so spoofs like github.com.evil.com or github.com@evil.com are rejected.
function safeOpenUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && (x.hostname === "github.com" || x.hostname === "www.github.com")
      ? x.href : null;
  } catch { return null; }
}

// The one non-GitHub link the tool may open: the Claude Code extension's deep link, which opens a
// new chat with a prefilled prompt the user still has to send. Exact scheme + authority + path,
// a prompt-only query, and the PR URL inside the prompt must itself be a canonical github.com PR
// URL, so nothing from a PR title or comment can reach the prompt.
const CLAUDE_LINK = "vscode://anthropic.claude-code/open";
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*$/;

function claudeReviewLink(prUrl) {
  const safe = safeOpenUrl(prUrl);
  if (!safe || !PR_URL_RE.test(safe)) return null;
  return `${CLAUDE_LINK}?prompt=${encodeURIComponent(REVIEW_PROMPT.replaceAll("{url}", safe))}`;
}

function isClaudeReviewLink(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== "vscode:" || x.host !== "anthropic.claude-code" || x.pathname !== "/open") return false;
    if (x.hash || [...x.searchParams.keys()].join() !== "prompt") return false;
    const m = /https:\/\/github\.com\/\S+/.exec(x.searchParams.get("prompt") || "");
    return !!m && PR_URL_RE.test(m[0]);
  } catch { return false; }
}

function gh(path, args = []) {
  const out = execFileSync(GH, ["api", ...args, path], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(out);
}

function search(query) {
  // search/issues handles `is:pr`; returns {items:[...]}
  return gh("search/issues", ["-X", "GET", "-f", "per_page=100", "-f", `q=${query}`]).items || [];
}

function notify({ title, subtitle, message, url, clickUrl, group }) {
  // Args are passed as an array (no shell); untrusted values can't inject flags. The GitHub URL is
  // shown in the body so you see the destination before clicking, and -open only ever receives a
  // URL that passed the github.com allowlist, or a Claude Code review link (isClaudeReviewLink).
  // `-execute` (arbitrary shell) is never used.
  const shown = safeOpenUrl(url);
  const open = clickUrl && isClaudeReviewLink(clickUrl) ? clickUrl : shown;
  const hint = open && open !== shown ? "\nClick: review in Claude Code" : "";
  const body = shown ? `${message}\n${shown}${hint}` : message;
  const args = ["-title", title, "-subtitle", subtitle || "", "-message", body];
  if (group) args.push("-group", group);
  if (open) args.push("-open", open);
  try { execFileSync(NOTIFIER, args, { stdio: "ignore" }); }
  catch (e) { console.error("notify failed:", e.message); }
}

// ---- review notification with a choice ----------------------------------
// Buttons, and what a plain click on the body does (defaultChoice: "github" | "claude" | "both").
const CHOICES = { "Open PR": "github", "Review in Claude": "claude", "Both": "both" };

// Only these two links can ever be opened from a choice, both rebuilt from a canonical PR URL.
function choiceTargets(prUrl, choice) {
  const pr = safeOpenUrl(prUrl);
  if (!pr || !PR_URL_RE.test(pr)) return [];
  const claude = claudeReviewLink(pr);
  if (choice === "claude") return claude ? [claude] : [pr];
  if (choice === "both") return claude ? [pr, claude] : [pr];
  return [pr];
}

// -action makes terminal-notifier wait for the answer, so run the wait in a detached copy of this
// script (own process group, so it outlives the poll run and launchd's cleanup of it).
function notifyReview({ title, subtitle, message, prUrl, defaultChoice, group }) {
  const pr = safeOpenUrl(prUrl);
  if (!REVIEW_ACTIONS || !pr || !PR_URL_RE.test(pr) || !claudeReviewLink(pr)) {
    const clickUrl = defaultChoice === "github" ? null : claudeReviewLink(prUrl);
    return notify({ title, subtitle, message, url: prUrl, clickUrl, group });
  }
  const payload = JSON.stringify({ title, subtitle, message, prUrl: pr, defaultChoice, group });
  try {
    spawn(process.execPath, [fileURLToPath(import.meta.url), "--await-choice", payload],
      { detached: true, stdio: "ignore", env: process.env }).unref();
  } catch (e) { console.error("notify failed:", e.message); }
}

// Child mode: show the notification with buttons, wait, open what was picked. No shell anywhere:
// terminal-notifier and /usr/bin/open get argument arrays, and the URLs come from choiceTargets.
function awaitChoice(payload) {
  const { title, subtitle, message, prUrl, defaultChoice, group } = JSON.parse(payload);
  const label = Object.keys(CHOICES).find((k) => CHOICES[k] === defaultChoice) || "Open PR";
  const body = `${message}\n${prUrl}\nClick: ${label} (or pick under Options)`;
  const args = ["-title", title, "-subtitle", subtitle || "", "-message", body,
    "-action", Object.keys(CHOICES).join(","), "-timeout", String(REVIEW_ACTIONS_TIMEOUT)];
  if (group) args.push("-group", group);
  let out = "";
  try { out = execFileSync(NOTIFIER, args, { encoding: "utf8" }).trim(); }
  catch (e) { if (e.status !== 6) console.error("notify failed:", e.message); return; } // 6 = timeout
  const choice = out === "@ACTIONCLICKED" ? defaultChoice : CHOICES[out];
  if (!choice) return; // @CLOSED, @TIMEOUT, anything unexpected
  for (const u of choiceTargets(prUrl, choice)) {
    try { execFileSync("/usr/bin/open", [u], { stdio: "ignore" }); }
    catch (e) { console.error("open failed:", e.message); }
  }
}

// Strip JSONC comments + trailing commas. String-aware: regexes mangle globs like "**/.tox/**",
// whose `/**` reads as a block-comment opener.
function stripJsonc(src) {
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 1;
    } else if (c === "}" || c === "]") {
      out = out.replace(/,(\s*)$/, "$1") + c;   // drop a trailing comma (comments already gone)
    } else {
      out += c;
    }
  }
  return out;
}

// Resolve the two search queries. A directly-configured query wins; otherwise look it up by
// label in the editor's settings.json. The settings file is only read if at least one query
// still needs it, so the tool works fine with no editor installed.
function readQueries() {
  let byLabel = () => undefined;
  if (!REVIEW_QUEUE_QUERY || !MY_PRS_QUERY) {
    try {
      const cfg = JSON.parse(stripJsonc(readFileSync(SETTINGS, "utf8")));
      const q = cfg["githubPullRequests.queries"] || [];
      byLabel = (label) => (q.find((x) => x.label === label) || {}).query;
    } catch (e) {
      console.error(`Could not read editor settings ${SETTINGS}: ${e.message}`);
    }
  }
  return {
    reviewQueue: REVIEW_QUEUE_QUERY || byLabel(REVIEW_QUEUE_LABEL),
    myPrs: MY_PRS_QUERY || byLabel(MY_PRS_LABEL),
  };
}

function loadState() {
  if (!existsSync(STATE_FILE)) return null;
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); }
  catch { return null; }
}

function saveState(state) {
  // Restrict to the owner: state/log expose internal repo names and PR titles.
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  try { chmodSync(STATE_FILE, 0o600); } catch { /* best effort if pre-existing */ }
}

// -------------------------------------------------------------------------
function main() {
  const login = gh("user").login;
  // VS Code fills ${owner}/${repository} from the open workspace; a background poll has none, so
  // drop any qualifier using them (the search then spans every repo) and resolve ${user} ourselves.
  // TODO: also resolve the extension's ${today-Nd} date variable if a query ever uses it.
  const resolveQuery = (q) => q.replace(/\S*\$\{(?:owner|repository)\}\S*\s*/g, "").replaceAll("${user}", login).trim();
  const { reviewQueue, myPrs } = readQueries();
  if (!reviewQueue) console.error(`Query "${REVIEW_QUEUE_LABEL}" not found in settings.json`);

  const prev = loadState();
  const firstRun = prev === null;
  const state = { reviewQueue: [], myPrReviews: {}, myPrComments: {} };

  // ---- Stream 1: needs my review ----
  if (reviewQueue) {
    const q = resolveQuery(reviewQueue);
    const items = search(q);
    const prevSet = new Set(prev?.reviewQueue || []);
    for (const it of items) {
      state.reviewQueue.push(it.html_url);
      if (!firstRun && !prevSet.has(it.html_url)) {
        const repo = it.repository_url.split("/repos/")[1] || "";
        notifyReview({ title: "🔍 PR needs your review", subtitle: repo, message: it.title, prUrl: it.html_url,
          defaultChoice: REVIEW_CLICK_ACTION, group: `review-${it.html_url}` });
      }
    }
  }

  // ---- Stream 2: review activity on my PRs ----
  if (myPrs) {
    const q = resolveQuery(myPrs);
    const myItems = search(q);
    const prevReviews = prev?.myPrReviews || {};
    const prevComments = prev?.myPrComments || {};
    for (const it of myItems) {
      const repo = (it.repository_url || "").split("/repos/")[1] || ""; // owner/name
      const num = it.number;
      // Validate before interpolating into an API path (prevents `..`/path-traversal redirection).
      if (!isValidRepo(repo) || !Number.isInteger(num) || num <= 0) {
        console.error(`skip invalid repo/num: ${repo}#${num}`);
        continue;
      }
      const [owner, name] = repo.split("/");
      const api = (p) => gh(`repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${p}?per_page=100`);

      // Submitted reviews (approve / request-changes / summary comment).
      let reviews = [];
      try { reviews = api(`pulls/${num}/reviews`); }
      catch (e) { console.error(`reviews ${repo}#${num}:`, e.message); }
      for (const r of reviews) {
        const id = String(r.id);
        const reviewer = r.user?.login;
        if (!NOTIFY_REVIEW_STATES.has(r.state)) continue;
        if (reviewer === login || isBotUser(r.user)) continue;
        // An empty-bodied COMMENTED review is just a wrapper around inline comments/replies, which
        // the comment streams below report with their actual content — skip to avoid double-notify.
        if (r.state === "COMMENTED" && !clip(r.body)) continue;
        state.myPrReviews[id] = true; // remember it (bounded to currently-open PRs)
        if (!firstRun && !prevReviews[id]) {
          const verb = r.state === "CHANGES_REQUESTED" ? "requested changes on"
                     : r.state === "APPROVED" ? "approved" : "commented on";
          notify({ title: `${reviewer} ${verb} your PR`, subtitle: `${repo}#${num}`, message: clip(r.body) || it.title, url: r.html_url || it.html_url, group: `myreview-${id}` });
        }
      }

      // Conversation comments + inline-thread replies (the gap that submitted reviews miss).
      if (NOTIFY_COMMENTS) {
        for (const src of [
          { path: `pulls/${num}/comments`, kp: "rc" },   // inline diff comments + replies
          { path: `issues/${num}/comments`, kp: "ic" },  // conversation timeline
        ]) {
          let comments = [];
          try { comments = api(src.path); }
          catch (e) { console.error(`${src.path} ${repo}#${num}:`, e.message); continue; }
          for (const c of comments) {
            const key = `${src.kp}:${c.id}`;
            const author = c.user?.login;
            if (author === login || isBotUser(c.user)) continue;
            state.myPrComments[key] = true;
            if (!firstRun && !prevComments[key]) {
              const verb = c.in_reply_to_id ? "replied on" : "commented on";
              notify({ title: `${author} ${verb} your PR`, subtitle: `${repo}#${num}`, message: clip(c.body) || it.title, url: c.html_url || it.html_url, group: `mycomment-${key}` });
            }
          }
        }
      }
    }
  }

  saveState(state);
  console.error(firstRun
    ? "First run: seeded state, no notifications sent."
    : `OK: tracking ${state.reviewQueue.length} review-queue PRs, ${Object.keys(state.myPrReviews).length} my-PR reviews, ${Object.keys(state.myPrComments).length} comments.`);
}

if (process.argv[2] === "--await-choice") awaitChoice(process.argv[3]);
else main();
