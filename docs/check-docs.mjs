#!/usr/bin/env node
// dsh-pstack-plus docs gate: manifest <-> frontmatter <-> links <-> traceability.
// Zero dependencies. Run: node docs/check-docs.mjs
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DOCS = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(DOCS, "..");
const errors = [];
const warnings = [];

function err(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }
function read(p) { return readFileSync(p, "utf8"); }
function rel(p) { return relative(ROOT, p).split(sep).join("/"); }

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function parseFrontmatter(text) {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end < 0) return null;
  const raw = text.slice(4, end);
  const fm = {};
  let current = null;
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([a-zA-Z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) {
      current = m[1];
      const v = m[2].trim();
      if (v === "") fm[current] = [];
      else if (v.startsWith("[") && v.endsWith("]")) {
        const inner = v.slice(1, -1).trim();
        fm[current] = inner === "" ? [] : inner.split(",").map((s) => s.trim());
      } else fm[current] = v.replace(/^["']|["']$/g, "");
    } else if (current && /^\s*-\s+/.test(line)) {
      if (!Array.isArray(fm[current])) fm[current] = [];
      fm[current].push(line.replace(/^\s*-\s+/, "").trim());
    }
  }
  return fm;
}

function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function headingsOf(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const set = new Set();
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) set.add(slugify(m[1]));
  }
  return set;
}

// ---------- 1. manifest ----------
const manifestPath = join(DOCS, "doc-manifest.json");
if (!existsSync(manifestPath)) {
  console.error("FATAL: docs/doc-manifest.json missing");
  process.exit(1);
}
const manifest = JSON.parse(read(manifestPath));
const byId = new Map();
for (const d of manifest.docs) {
  if (byId.has(d.id)) err(`manifest: duplicate id ${d.id}`);
  byId.set(d.id, d);
}

const allMd = walk(DOCS).filter((p) => p.endsWith(".md"));
const listedPaths = new Set(manifest.docs.map((d) => d.path));
for (const d of manifest.docs) {
  const abs = join(DOCS, d.path);
  if (!existsSync(abs)) { err(`manifest: missing file ${d.path}`); continue; }
  const text = read(abs);
  const fm = parseFrontmatter(text);
  if (!fm) { err(`${d.path}: missing frontmatter`); continue; }
  for (const key of ["title", "doc_id", "status", "version", "updated", "derived_from"]) {
    if (fm[key] === undefined) err(`${d.path}: frontmatter missing ${key}`);
  }
  if (fm.doc_id !== d.id) err(`${d.path}: frontmatter doc_id=${fm.doc_id} != manifest id=${d.id}`);
  if (fm.title !== d.title) err(`${d.path}: frontmatter title="${fm.title}" != manifest title="${d.title}"`);
  if (fm.version !== d.version || d.version !== manifest.docVersion) err(`${d.path}: version mismatch (fm=${fm.version}, manifest=${d.version}, docVersion=${manifest.docVersion})`);
  if (d.status !== fm.status) err(`${d.path}: status mismatch (fm=${fm.status}, manifest=${d.status})`);
  if (fm.status !== "current") warn(`${d.path}: status=${fm.status} (not current)`);
  const fmDerived = Array.isArray(fm.derived_from) ? fm.derived_from : [];
  const manifestDerived = Array.isArray(d.derivedFrom) ? d.derivedFrom : [];
  if (fmDerived.length === 0 && manifestDerived.length === 0) continue;
  if (JSON.stringify([...fmDerived].sort()) !== JSON.stringify([...manifestDerived].sort())) {
    err(`${d.path}: derived_from ${JSON.stringify(fmDerived)} != manifest derivedFrom ${JSON.stringify(manifestDerived)}`);
  }
  for (const dep of manifestDerived) if (!byId.has(dep)) err(`${d.path}: derivedFrom unknown id ${dep}`);
  if (text.split(/\r?\n/).length > 400) warn(`${d.path}: ${text.split(/\r?\n/).length} lines (> 400 soft doc cap)`);
}

for (const p of allMd) {
  const r = rel(p).replace(/^docs\//, "");
  if (!listedPaths.has(r)) err(`${r}: markdown file not listed in doc-manifest.json`);
}

// ---------- 2. links & anchors ----------
function checkLinks(file) {
  const text = read(file);
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "").replace(/```[\s\S]*?```/g, "");
  const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = linkRe.exec(body))) {
    const target = m[1];
    if (/^(https?:|mailto:|mem:)/.test(target)) continue;
    const [pathPart, anchor] = target.split("#");
    if (pathPart === "") {
      if (anchor && !headingsOf(text).has(anchor)) warn(`${rel(file)}: anchor #${anchor} not found in same file`);
      continue;
    }
    const abs = resolve(dirname(file), pathPart);
    if (!existsSync(abs)) { err(`${rel(file)}: broken link -> ${target}`); continue; }
    if (anchor && abs.endsWith(".md")) {
      const hs = headingsOf(read(abs));
      if (!hs.has(anchor)) warn(`${rel(file)}: anchor #${anchor} not found in ${rel(abs)}`);
    }
  }
  // explicit file references in backticks ending with .md are checked only by manifest
}
for (const p of allMd) checkLinks(p);
for (const extra of [join(ROOT, "README.md")]) if (existsSync(extra)) checkLinks(extra);

// ---------- 3. traceability ----------
const reqPath = join(DOCS, "02-需求/05-功能与非功能需求规格.md");
const tracePath = join(DOCS, "02-需求/07-需求追溯矩阵.md");
const ucPath = join(DOCS, "02-需求/04-用户场景与业务需求.md");
if (!existsSync(reqPath) || !existsSync(tracePath) || !existsSync(ucPath)) {
  err("traceability: requirement docs missing");
} else {
  const reqText = read(reqPath);
  const traceText = read(tracePath);
  const ucText = read(ucPath);
  const reqIds = new Set([...reqText.matchAll(/\*\*((?:FR|NFR)-[A-Z]+-\d{2})\*\*/g)].map((m) => m[1]));
  const traceIds = new Set([...traceText.matchAll(/\b((?:FR|NFR)-[A-Z]+-\d{2})\b/g)].map((m) => m[1]));
  const ucIds = new Set([...ucText.matchAll(/\*\*(UC-\d{2})\*\*/g)].map((m) => m[1]));
  for (const id of reqIds) if (!traceIds.has(id)) err(`traceability: ${id} missing from 07-需求追溯矩阵.md`);
  for (const id of traceIds) if (!reqIds.has(id)) err(`traceability: ${id} in matrix but not defined in 05-功能与非功能需求规格.md`);
  for (const id of ucIds) if (!traceText.includes(id) && !ucText.includes(id)) err(`traceability: ${id} unmapped`);
  const referencedUc = new Set([...traceText.matchAll(/\b(UC-\d{2})\b/g)].map((m) => m[1]));
  for (const id of ucIds) if (!referencedUc.has(id)) err(`traceability: ${id} not referenced in trace matrix`);
  if (reqIds.size < 20) warn(`traceability: only ${reqIds.size} requirement ids found`);
}

// ---------- report ----------
const ok = errors.length === 0;
console.log(`[check-docs] docs=${manifest.docs.length} errors=${errors.length} warnings=${warnings.length}`);
for (const w of warnings) console.log(`  WARN  ${w}`);
for (const e of errors) console.log(`  ERR   ${e}`);
if (!ok) process.exit(1);
console.log("[check-docs] OK");