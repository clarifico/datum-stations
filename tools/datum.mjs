#!/usr/bin/env node
// datum: git for GIS on the command line. A DATUM dataset is kept in an ordinary git repository,
// one feature per file, so git does the history, branches, pushing and pulling, and any git host
// (GitHub, GitLab, Codeberg, your own server) is the remote. This adds what git cannot know:
// features (not lines) in diffs, merges field by field, and the bridge to DATUM's browser history.
// Node 18 or later and git; nothing else. The layout is set out in lib/gitlayout.ts.
//
//   datum init                                   set up this repository (merge driver, attributes)
//   datum import FILE --dataset NAME [--id FIELD] [--title T] [-m MSG] [--no-commit]
//   datum export NAME [--ref REV] [-o FILE]      the dataset as GeoJSON
//   datum diff NAME [REV_A] [REV_B] [--json]     features added, removed and changed
//   datum status [NAME]                          conflicts waiting after a merge
//   datum resolve NAME ID --take ours|theirs [--field F]
//   datum set NAME ID field=value ... [--move LON,LAT] [-m MSG]   change one feature and commit
//   datum verify [NAME] [--ref REV]              every file canonical, every id where it should be,
//                                                every signature from DATUM's browser checked
//   datum import-bundle FILE --dataset NAME [--title T]   a DATUM browser history, as git commits
//   datum export-bundle NAME [-o FILE] [--refs a,b]       git commits, as a DATUM browser history
//   datum merge-file BASE OURS THEIRS PATH       the merge driver (git calls it)

import { spawnSync } from "node:child_process";
import { createHash, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FORMAT = "datum-git-1", NOTES_REF = "refs/notes/datum", GITATTRIBUTES = "*/features/**/*.geojson merge=datum\n";
const SELF = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------- shared rules (as lib/gitlayout.ts and lib/survey.ts)
export function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}
export const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
export const fileStem = (id) => (PLAIN.test(id) && !RESERVED.test(id) && !id.endsWith(".") ? id : "_" + Buffer.from(id, "utf8").toString("base64url"));
export const idFromStem = (stem) => (stem.startsWith("_") ? Buffer.from(stem.slice(1), "base64url").toString("utf8") : stem);
export const shard = (id) => sha256(id).slice(0, 2);
export const featurePath = (dataset, id) => `${dataset}/features/${shard(id)}/${fileStem(id)}.geojson`;
export const idFromPath = (p) => idFromStem(p.split("/").pop().replace(/\.geojson$/, ""));
const blobOf = (f) => ({ type: "Feature", properties: f.properties ?? {}, geometry: f.geometry ?? null });
const idOf = (f, key) => String(key ? f.properties?.[key] ?? "" : f.id ?? "");

// ---------------------------------------------------------------- git
function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: opts.buffer ? undefined : "utf8", input: opts.input, env: { ...process.env, ...(opts.env ?? {}) }, maxBuffer: 1 << 30, cwd: opts.cwd });
  if (r.status !== 0 && !opts.ok) throw new Error(`git ${args.join(" ")}: ${(r.stderr ?? "").toString().trim()}`);
  return opts.buffer ? r.stdout : r.stdout;
}
const top = () => git(["rev-parse", "--show-toplevel"]).trim();
// many blobs at once: "git cat-file --batch"
function catBlobs(shas) {
  if (!shas.length) return new Map();
  const out = git(["cat-file", "--batch"], { input: shas.join("\n") + "\n", buffer: true }), m = new Map();
  let pos = 0;
  for (const sha of shas) {
    const nl = out.indexOf(10, pos), head = out.subarray(pos, nl).toString().split(" ");
    if (head[1] === "missing") { pos = nl + 1; continue; }
    const size = Number(head[2]); m.set(sha, out.subarray(nl + 1, nl + 1 + size).toString("utf8")); pos = nl + 1 + size + 1;
  }
  return m;
}
// the dataset at a revision: dataset.json and every feature (path, blob sha)
function treeAt(rev, dataset) {
  const lines = git(["ls-tree", "-r", rev, "--", `${dataset}/`], { ok: true }).split("\n").filter(Boolean);
  const files = lines.map((l) => { const [meta, path] = l.split("\t"); return { sha: meta.split(" ")[2], path }; });
  return { meta: files.find((f) => f.path === `${dataset}/dataset.json`), features: files.filter((f) => f.path.startsWith(`${dataset}/features/`) && f.path.endsWith(".geojson")) };
}
function readDataset(rev, dataset) {
  const t = treeAt(rev, dataset); if (!t.meta) return null;
  const blobs = catBlobs([t.meta.sha, ...t.features.map((f) => f.sha)]);
  const meta = JSON.parse(blobs.get(t.meta.sha));
  return { meta, features: t.features.map((f) => ({ path: f.path, id: idFromPath(f.path), text: blobs.get(f.sha) })) };
}
function readWorking(dataset) {
  const root = top(), dir = join(root, dataset);
  if (!existsSync(join(dir, "dataset.json"))) return null;
  const meta = JSON.parse(readFileSync(join(dir, "dataset.json"), "utf8")), features = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith(".geojson")) features.push({ path: p.slice(root.length + 1).split("\\").join("/"), id: idFromStem(n.replace(/\.geojson$/, "")), text: readFileSync(p, "utf8") }); } };
  if (existsSync(join(dir, "features"))) walk(join(dir, "features"));
  return { meta, features };
}
const toFC = (ds) => ({ type: "FeatureCollection", features: ds.features.map((f) => { const o = JSON.parse(f.text); return ds.meta.idKey ? o : { ...o, id: f.id }; }) });

// ---------------------------------------------------------------- commands
function init() {
  if (git(["rev-parse", "--is-inside-work-tree"], { ok: true }).trim() !== "true") git(["init", "-b", "main"]);
  const root = top(), ga = join(root, ".gitattributes"), cur = existsSync(ga) ? readFileSync(ga, "utf8") : "";
  if (!cur.includes("merge=datum")) writeFileSync(ga, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + GITATTRIBUTES);
  git(["config", "merge.datum.name", "DATUM: merge features field by field"]);
  git(["config", "merge.datum.driver", `node "${SELF.split("\\").join("/")}" merge-file %O %A %B %P`]);
  git(["config", "notes.displayRef", NOTES_REF]);
  // fetch DATUM's signatures (git notes) with everything else; a wildcard, so a remote without
  // any is fine. Pushing them is one command, given when there are some to push
  const remotes = git(["remote"]).split("\n").filter(Boolean);
  for (const r of remotes) {
    const fetch = git(["config", "--get-all", `remote.${r}.fetch`], { ok: true });
    if (!fetch.includes("refs/notes/")) git(["config", "--add", `remote.${r}.fetch`, "+refs/notes/*:refs/notes/*"]);
  }
  const signed = git(["rev-parse", "--verify", "-q", NOTES_REF], { ok: true }).trim();
  say(`Ready: features in this repository now merge field by field${remotes.length ? `; signatures come down with every fetch from ${remotes.join(", ")}` : ""}.${signed ? ` To send signatures up: git push ${remotes[0] ?? "origin"} ${NOTES_REF}` : ""}`);
}
function writeDataset(dataset, fc, idKey, title) {
  const root = top(), dir = join(root, dataset), seen = new Set(), want = new Map();
  for (const f of fc.features) {
    const id = idOf(f, idKey);
    if (!id) throw new Error(`a feature has no ${idKey || "id"}: every feature needs one`);
    if (seen.has(id)) throw new Error(`two features share the ${idKey || "id"} "${id}"`);
    seen.add(id); want.set(featurePath(dataset, id), canonical(blobOf(f)));
  }
  const had = readWorking(dataset)?.features ?? [];
  for (const f of had) if (!want.has(f.path)) rmSync(join(root, f.path));
  for (const [p, text] of want) { const full = join(root, p); if (existsSync(full) && readFileSync(full, "utf8") === text) continue; mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); }
  const old = existsSync(join(dir, "dataset.json")) ? JSON.parse(readFileSync(join(dir, "dataset.json"), "utf8")) : {};
  writeFileSync(join(dir, "dataset.json"), JSON.stringify({ format: FORMAT, idKey, title: title ?? old.title ?? dataset }, null, 2) + "\n");
  // tidy empty shard folders
  if (existsSync(join(dir, "features"))) for (const n of readdirSync(join(dir, "features"))) { const d = join(dir, "features", n); if (statSync(d).isDirectory() && !readdirSync(d).length) rmSync(d, { recursive: true }); }
  return { added: [...want.keys()].filter((p) => !had.some((h) => h.path === p)).length, removed: had.filter((h) => !want.has(h.path)).length, total: want.size };
}
function importFile(file, o) {
  const fc = JSON.parse(readFileSync(file, "utf8"));
  if (fc.type !== "FeatureCollection") throw new Error("that is not a GeoJSON FeatureCollection");
  const prev = readWorking(o.dataset), idKey = o.id ?? prev?.meta.idKey ?? "";
  if (!existsSync(join(top(), ".gitattributes")) || !readFileSync(join(top(), ".gitattributes"), "utf8").includes("merge=datum")) init();
  const r = writeDataset(o.dataset, fc, idKey, o.title);
  if (o.commit !== false) {
    git(["add", "-A", "--", o.dataset, ".gitattributes"]);
    const st = git(["diff", "--cached", "--name-only"]).trim();
    if (!st) { say("Nothing changed."); return; }
    git(["commit", "-q", "-m", o.m ?? `Imported ${file}`]);
  }
  say(`${o.dataset}: ${r.total} features (${r.added} files new, ${r.removed} gone) from ${file}${o.commit === false ? "; not committed" : ", committed"}.`);
}
function exportFile(dataset, o) {
  const ds = o.ref ? readDataset(o.ref, dataset) : readWorking(dataset);
  if (!ds) throw new Error(`no dataset called ${dataset}${o.ref ? ` at ${o.ref}` : ""}`);
  const out = JSON.stringify(toFC(ds));
  if (o.o) { writeFileSync(o.o, out); say(`Wrote ${ds.features.length} features to ${o.o}.`); } else process.stdout.write(out + "\n");
}
// the same comparison as lib/trust.ts diffTrees
function hav(a, b) { const r = Math.PI / 180, h = Math.sin(((b[1] - a[1]) * r) / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(((b[0] - a[0]) * r) / 2) ** 2; return 2 * 6371008.8 * Math.asin(Math.sqrt(h)); }
export function diffSets(A, B) {
  const a = new Map(A.features.map((f) => [f.id, JSON.parse(f.text)])), b = new Map(B.features.map((f) => [f.id, JSON.parse(f.text)])), out = { added: [], removed: [], changed: [], same: 0 };
  for (const id of b.keys()) if (!a.has(id)) out.added.push(id);
  for (const [id, fa] of a) {
    const fb = b.get(id); if (!fb) { out.removed.push(id); continue; }
    if (canonical(fa) === canonical(fb)) { out.same++; continue; }
    const props = {}, keys = [...new Set([...Object.keys(fa.properties ?? {}), ...Object.keys(fb.properties ?? {})])].sort();
    for (const k of keys) if (canonical(fa.properties?.[k]) !== canonical(fb.properties?.[k])) props[k] = [fa.properties?.[k] ?? null, fb.properties?.[k] ?? null];
    let geometry = null;
    if (canonical(fa.geometry) !== canonical(fb.geometry)) geometry = { moved_m: fa.geometry?.type === "Point" && fb.geometry?.type === "Point" ? hav(fa.geometry.coordinates, fb.geometry.coordinates) : null };
    out.changed.push({ id, props, geometry });
  }
  out.added.sort(); out.removed.sort(); out.changed.sort((x, y) => (x.id < y.id ? -1 : 1));
  return out;
}
function diff(dataset, revA, revB, o) {
  const A = readDataset(revA ?? "HEAD~1", dataset), B = revB === "WORKING" || (!revB && !revA) ? readWorking(dataset) : readDataset(revB ?? "HEAD", dataset);
  if (!A || !B) throw new Error("the dataset is not in both versions");
  const d = diffSets(A, B);
  if (o.json) { process.stdout.write(JSON.stringify(d, null, 2) + "\n"); return; }
  say(`${d.added.length} added, ${d.removed.length} removed, ${d.changed.length} changed, ${d.same} the same`);
  for (const id of d.added) say(`  + ${id}`);
  for (const id of d.removed) say(`  - ${id}`);
  for (const c of d.changed) say(`  ~ ${c.id}: ${[...Object.entries(c.props).map(([k, [x, y]]) => `${k} ${JSON.stringify(x)} -> ${JSON.stringify(y)}`), ...(c.geometry ? [`moved${c.geometry.moved_m !== null ? ` ${c.geometry.moved_m.toFixed(1)} m` : ""}`] : [])].join("; ")}`);
}

// the merge driver: the same rule as lib/trust.ts merge, field by field, the geometry as one field
export function mergeFeature(base, ours, theirs) {
  const conflicts = [], props = {};
  const fb = base ?? { properties: {}, geometry: null }, keys = [...new Set([...Object.keys(fb.properties ?? {}), ...Object.keys(ours.properties ?? {}), ...Object.keys(theirs.properties ?? {})])].sort();
  const pick = (field, vb, vo, vt) => {
    const cb = canonical(vb), co = canonical(vo), ct = canonical(vt);
    if (co === ct || ct === cb) return vo;
    if (co === cb) return vt;
    conflicts.push({ field, base: vb ?? null, ours: vo ?? null, theirs: vt ?? null }); return vo;
  };
  for (const k of keys) { const v = pick(k, fb.properties?.[k], ours.properties?.[k], theirs.properties?.[k]); if (v !== undefined) props[k] = v; }
  const geometry = pick("geometry", fb.geometry, ours.geometry, theirs.geometry);
  return { feature: { type: "Feature", properties: props, geometry }, conflicts };
}
function mergeFile(O, A, B) {
  const read = (p) => { const t = readFileSync(p, "utf8").trim(); if (!t) return null; const o = JSON.parse(t); delete o["datum:conflicts"]; return o; };
  const base = read(O), ours = read(A), theirs = read(B);
  if (!ours || !theirs) return 1; // a delete on one side: git reports it
  const { feature, conflicts } = mergeFeature(base, ours, theirs);
  writeFileSync(A, canonical(conflicts.length ? { ...feature, "datum:conflicts": conflicts } : feature));
  return conflicts.length ? 1 : 0;
}
function status(dataset) {
  const unmerged = git(["diff", "--name-only", "--diff-filter=U"], { ok: true }).split("\n").filter(Boolean);
  const names = dataset ? [dataset] : [...new Set(git(["ls-files"]).split("\n").filter((p) => p.endsWith("/dataset.json")).map((p) => p.slice(0, -"/dataset.json".length)))];
  let n = 0;
  for (const ds of names) {
    const w = readWorking(ds); if (!w) continue;
    for (const f of w.features) { if (!f.text.includes('"datum:conflicts"')) continue; const o = JSON.parse(f.text); for (const c of o["datum:conflicts"]) { n++; say(`${ds} ${f.id} ${c.field}: ours ${JSON.stringify(c.ours)}, theirs ${JSON.stringify(c.theirs)} (was ${JSON.stringify(c.base)})`); } }
  }
  const other = unmerged.filter((p) => !p.endsWith(".geojson") || !existsSync(join(top(), p)));
  for (const p of other) say(`${p}: changed on one side and removed on the other; keep it with "git add", or drop it with "git rm"`);
  if (!n && !other.length) say(unmerged.length ? `Everything is settled: "git add" the files and commit.` : "No conflicts.");
  return n + other.length;
}
function resolveCmd(dataset, id, o) {
  const p = join(top(), featurePath(dataset, id)); if (!existsSync(p)) throw new Error(`no feature ${id} in ${dataset}`);
  const f = JSON.parse(readFileSync(p, "utf8")), cs = f["datum:conflicts"] ?? [];
  const left = [];
  for (const c of cs) { if (o.field && c.field !== o.field) { left.push(c); continue; } const v = o.take === "theirs" ? c.theirs : c.ours; if (c.field === "geometry") f.geometry = v; else if (v === null) delete f.properties[c.field]; else f.properties[c.field] = v; }
  if (left.length) f["datum:conflicts"] = left; else delete f["datum:conflicts"];
  writeFileSync(p, canonical(f));
  if (!left.length) git(["add", "--", featurePath(dataset, id)]);
  say(`${dataset} ${id}: took ${o.take}${o.field ? ` for ${o.field}` : ""}${left.length ? `; ${left.length} still to settle` : "; settled and staged"}.`);
}
// change one feature by hand: values that read as JSON (numbers, true, null, "quoted") are taken as JSON,
// anything else as text; field= (nothing after it) removes the field
function setCmd(dataset, id, pairs, o) {
  if (!dataset || !id || (!pairs.length && !o.move)) throw new Error("datum set NAME ID field=value ... [--move LON,LAT] [-m MSG]");
  const meta = readWorking(dataset)?.meta; if (!meta) throw new Error(`no dataset called ${dataset}`);
  const rel = featurePath(dataset, id), p = join(top(), rel); if (!existsSync(p)) throw new Error(`no feature ${id} in ${dataset}`);
  const f = JSON.parse(readFileSync(p, "utf8")), said = [];
  for (const kv of pairs) {
    const i = kv.indexOf("="); if (i < 1) throw new Error(`"${kv}" is not field=value`);
    const k = kv.slice(0, i), raw = kv.slice(i + 1);
    if (k === meta.idKey) throw new Error(`${k} is the id; import a new file to rename features`);
    if (raw === "") { delete f.properties[k]; said.push(`removed ${k}`); continue; }
    let v; try { v = JSON.parse(raw); } catch { v = raw; }
    f.properties[k] = v; said.push(`${k} = ${JSON.stringify(v)}`);
  }
  if (o.move) {
    const c = o.move.split(",").map(Number);
    if (c.length !== 2 || c.some((x) => !isFinite(x))) throw new Error("--move takes LON,LAT");
    f.geometry = { type: "Point", coordinates: c }; said.push(`moved to ${c.join(", ")}`);
  }
  writeFileSync(p, canonical(blobOf(f)));
  git(["add", "--", rel]);
  if (o.commit !== false) git(["commit", "-q", "-m", o.m ?? `${id}: ${said.join("; ")}`]);
  say(`${dataset} ${id}: ${said.join("; ")}${o.commit === false ? "; staged" : ", committed"}.`);
}

// ---------------------------------------------------------------- the bridge to DATUM's browser history
function verifySigSync(hash, s) {
  // ES256 over the hash text, key as a JWK (as lib/trust.ts)
  return webcrypto.subtle.importKey("jwk", { ...s.jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]).then((k) => webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, Buffer.from(s.sig, "base64url"), new TextEncoder().encode(hash)));
}
function topoCommits(bundle) {
  const commits = Object.entries(bundle.objects).filter(([, o]) => o.type === "commit"), done = new Set(), order = [];
  const visit = (h) => { if (done.has(h)) return; done.add(h); for (const p of bundle.objects[h].parents) visit(p); order.push(h); };
  commits.sort((a, b) => (a[1].time < b[1].time ? -1 : a[1].time > b[1].time ? 1 : a[0] < b[0] ? -1 : 1)).forEach(([h]) => visit(h));
  return order;
}
function importBundle(file, o) {
  const bundle = JSON.parse(readFileSync(file, "utf8"));
  if (bundle.format !== "datum-history-1") throw new Error("that is not a DATUM history file");
  for (const [h, ob] of Object.entries(bundle.objects)) if (sha256(canonical(ob)) !== h) throw new Error(`the history file is damaged: ${h.slice(0, 12)} does not match its content`);
  if (git(["rev-parse", "--is-inside-work-tree"], { ok: true }).trim() !== "true") git(["init", "-q", "-b", "main"]);
  const existing = git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n").filter(Boolean);
  const clash = Object.keys(bundle.refs).filter((b) => existing.includes(b));
  if (clash.length) throw new Error(`branches already here: ${clash.join(", ")}. Import into a new repository, then fetch from it`);
  const order = topoCommits(bundle), mark = new Map(), chunks = [];
  const data = (s) => { const b = Buffer.from(s, "utf8"); chunks.push(Buffer.from(`data ${b.length}\n`), b, Buffer.from("\n")); };
  const line = (s) => chunks.push(Buffer.from(s + "\n"));
  const title = o.title ?? o.dataset;
  order.forEach((h, i) => {
    const c = bundle.objects[h], m = i + 1, when = Math.floor(Date.parse(c.time) / 1000), who = `${c.author.replace(/[<>\n]/g, "")} <>`;
    mark.set(h, m);
    if (!c.parents.length) line("reset refs/datum/import");
    line("commit refs/datum/import"); line(`mark :${m}`); line(`author ${who} ${when} +0000`); line(`committer ${who} ${when} +0000`); data(c.message);
    if (c.parents[0]) line(`from :${mark.get(c.parents[0])}`);
    for (const p of c.parents.slice(1)) line(`merge :${mark.get(p)}`);
    line("deleteall");
    line("M 100644 inline .gitattributes"); data(GITATTRIBUTES);
    line(`M 100644 inline ${o.dataset}/dataset.json`); data(JSON.stringify({ format: FORMAT, idKey: c.idKey, title }, null, 2) + "\n");
    for (const [id, bh] of c.tree) { line(`M 100644 inline ${featurePath(o.dataset, id)}`); data(canonical(bundle.objects[bh])); }
  });
  for (const [b, h] of Object.entries(bundle.refs)) if (h) { line(`reset refs/heads/${b}`); line(`from :${mark.get(h)}`); }
  const sigs = Object.entries(bundle.sigs ?? {}).filter(([h]) => mark.has(h));
  if (sigs.length) {
    line(`commit ${NOTES_REF}`); line(`committer DATUM <> ${Math.floor(Date.now() / 1000)} +0000`); data("Signatures from DATUM");
    for (const [h, s] of sigs) { line(`N inline :${mark.get(h)}`); data(JSON.stringify({ datum: h, ...s })); }
  }
  git(["fast-import", "--quiet"], { input: Buffer.concat(chunks) });
  git(["update-ref", "-d", "refs/datum/import"], { ok: true });
  const first = bundle.refs.main ? "main" : Object.keys(bundle.refs)[0];
  if (!existing.length) { git(["symbolic-ref", "HEAD", `refs/heads/${first}`]); git(["reset", "-q", "--hard"]); }
  init();
  say(`Imported ${order.length} versions and ${sigs.length} signatures into ${o.dataset}/, on ${Object.keys(bundle.refs).join(", ")}.`);
}
export function exportBundle(dataset, o = {}) {
  const refs = o.refs ? o.refs.split(",") : git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n").filter(Boolean);
  const raw = git(["log", "--topo-order", "--reverse", "--format=%H%x1f%P%x1f%an%x1f%at%x1f%B%x1e", ...refs.map((r) => `refs/heads/${r}`), "--"]);
  const commits = raw.split("\x1e").map((s) => s.replace(/^\n/, "")).filter(Boolean).map((s) => { const [sha, parents, an, at, msg] = s.split("\x1f"); return { sha, parents: parents.split(" ").filter(Boolean), author: an, time: new Date(Number(at) * 1000).toISOString().replace(/\.\d+Z$/, "Z"), message: msg.replace(/\n+$/, "") }; });
  const notes = new Map();
  for (const l of git(["notes", "--ref", NOTES_REF, "list"], { ok: true }).split("\n").filter(Boolean)) { const [blob, c] = l.split(" "); notes.set(c, blob); }
  const noteText = catBlobs([...notes.values()]);
  const bundle = { format: "datum-history-1", objects: {}, refs: {}, sigs: {} }, dmap = new Map(), content = new Map();
  for (const c of commits) {
    const ds = readDataset(c.sha, dataset);
    const parents = [...new Set(c.parents.map((p) => dmap.get(p)).filter(Boolean))];
    if (!ds) { if (parents[0]) dmap.set(c.sha, parents[0]); continue; }
    const tree = [];
    for (const f of ds.features) { const blob = JSON.parse(f.text); delete blob["datum:conflicts"]; const t = canonical(blob), h = sha256(t); bundle.objects[h] = JSON.parse(t); tree.push([f.id, h]); }
    tree.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const key = canonical(tree) + ds.meta.idKey;
    // a commit that left this dataset as its only parent had it is not a version of it
    if (parents.length === 1 && content.get(parents[0]) === key) { dmap.set(c.sha, parents[0]); continue; }
    const dc = { type: "commit", tree, parents, message: c.message, author: c.author, time: c.time, idKey: ds.meta.idKey };
    const h = sha256(canonical(dc)); bundle.objects[h] = dc; dmap.set(c.sha, h); content.set(h, key);
    if (notes.has(c.sha)) { try { const n = JSON.parse(noteText.get(notes.get(c.sha))); if (n.datum === h) { const { datum, ...s } = n; bundle.sigs[h] = s; } } catch { /* a note that is not ours */ } }
  }
  for (const r of refs) { const sha = git(["rev-parse", `refs/heads/${r}`]).trim(); if (dmap.has(sha)) bundle.refs[r] = dmap.get(sha); }
  if (o.o) { writeFileSync(o.o, JSON.stringify(bundle)); say(`Wrote ${Object.values(bundle.objects).filter((x) => x.type === "commit").length} versions of ${dataset} to ${o.o}; open it in DATUM's History tab.`); }
  return bundle;
}
async function verify(dataset, o) {
  const names = dataset ? [dataset] : [...new Set(git(["ls-files"]).split("\n").filter((p) => p.endsWith("/dataset.json")).map((p) => p.slice(0, -"/dataset.json".length)))];
  let bad = 0;
  for (const ds of names) {
    const d = o.ref ? readDataset(o.ref, ds) : readWorking(ds); if (!d) continue;
    for (const f of d.features) {
      let obj; try { obj = JSON.parse(f.text); } catch { bad++; say(`${ds} ${f.path}: not JSON`); continue; }
      if (obj["datum:conflicts"]) { bad++; say(`${ds} ${f.id}: a conflict is still unsettled`); continue; }
      if (canonical(blobOf(obj)) !== f.text) { bad++; say(`${ds} ${f.path}: not in canonical form (run "datum import" on an export to tidy it)`); }
      if (featurePath(ds, f.id) !== f.path) { bad++; say(`${ds} ${f.path}: in the wrong place for id ${f.id}`); }
      if (d.meta.idKey && String(obj.properties?.[d.meta.idKey]) !== f.id) { bad++; say(`${ds} ${f.path}: its ${d.meta.idKey} is ${obj.properties?.[d.meta.idKey]}, not ${f.id}`); }
    }
    const b = exportBundle(ds); let good = 0, n = 0;
    for (const [h, s] of Object.entries(b.sigs)) { n++; if (await verifySigSync(h, s)) good++; else { bad++; say(`${ds}: the signature on ${h.slice(0, 12)} does not verify`); } }
    say(`${ds}: ${d.features.length} features checked${n ? `; ${good} of ${n} signatures good` : ""}.`);
  }
  if (bad) { say(`${bad} problem${bad > 1 ? "s" : ""}.`); process.exitCode = 1; } else say("All good.");
}

// ---------------------------------------------------------------- the command line
function say(s) { process.stderr.write(s + "\n"); }
function parse(argv) { const pos = [], o = {}; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a === "--no-commit") o.commit = false; else if (a === "--json") o.json = true; else if (a.startsWith("--")) o[a.slice(2)] = argv[++i]; else if (a === "-m" || a === "-o") o[a.slice(1)] = argv[++i]; else pos.push(a); } return { pos, o }; }
async function main() {
  const [cmd, ...rest] = process.argv.slice(2), { pos, o } = parse(rest);
  try {
    switch (cmd) {
      case "init": init(); break;
      case "import": if (!pos[0] || !o.dataset) throw new Error("datum import FILE --dataset NAME [--id FIELD]"); importFile(pos[0], o); break;
      case "export": exportFile(pos[0], o); break;
      case "diff": diff(pos[0], pos[1], pos[2], o); break;
      case "status": process.exitCode = status(pos[0]) ? 1 : 0; break;
      case "resolve": if (!o.take) throw new Error("datum resolve NAME ID --take ours|theirs"); resolveCmd(pos[0], pos[1], o); break;
      case "set": setCmd(pos[0], pos[1], pos.slice(2), o); break;
      case "verify": await verify(pos[0], o); break;
      case "import-bundle": if (!pos[0] || !o.dataset) throw new Error("datum import-bundle FILE --dataset NAME"); importBundle(pos[0], o); break;
      case "export-bundle": { const b = exportBundle(pos[0], o); if (!o.o) process.stdout.write(JSON.stringify(b) + "\n"); break; }
      case "merge-file": process.exitCode = mergeFile(pos[0], pos[1], pos[2]); break;
      default: process.stdout.write(readFileSync(SELF, "utf8").split("\n").slice(1, 21).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
    }
  } catch (e) { say(`datum: ${e.message}`); process.exitCode = 2; }
}
if (resolve(process.argv[1] ?? "") === resolve(SELF)) main();
