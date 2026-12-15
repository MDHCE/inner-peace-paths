#!/usr/bin/env node
// One-off: separates the Gellérthegyi Rendelő's data from the live content
// volume, ahead of handing that site over to a new operator.
//
// 1. Exports everything belonging to Gellért into a handover folder:
//    its colleagues, its social-post proposals, and any photos they uploaded.
// 2. With --apply, removes it from the live data: Gellért-only colleagues are
//    deleted, colleagues listed on both sites keep their Zugló profile only,
//    and their now-unused uploaded photos are deleted.
//
// Dry run by default — prints what it would do and changes nothing.
//
// Run on the server against the content volume, as the same user the app runs
// as (so the files stay writable by it):
//
//   docker run --rm -u node \
//     -v industreal_inner_peace_data:/data \
//     -v "$PWD":/w -w /w node:20-alpine \
//     node scripts/remove-gellert-data.mjs /data --out /w/gellert-handover
//
//   ...then the same with --apply added.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, unlinkSync } from "fs";
import { join, basename } from "path";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "./gellert-handover";
const dataDir = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--out") || "./data";

const therapistsFile = join(dataDir, "therapists.json");
const socialFile = join(dataDir, "gellert-social-posts.json");
const siteContentFile = join(dataDir, "site-content.json");
const uploadsDir = join(dataDir, "uploads");

if (!existsSync(therapistsFile)) {
  console.error(`No therapists.json in ${dataDir} — is the volume mounted there?`);
  process.exit(1);
}

const writeAtomic = (file, text) => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
};

const therapists = JSON.parse(readFileSync(therapistsFile, "utf-8"));
const onGellert = (t) => (t.sites || []).includes("gellert");
const onZuglo = (t) => (t.sites || []).includes("zuglo");

const gellertOnly = therapists.filter((t) => onGellert(t) && !onZuglo(t));
const shared = therapists.filter((t) => onGellert(t) && onZuglo(t));
const remaining = therapists
  .filter((t) => !(onGellert(t) && !onZuglo(t)))
  .map((t) => (onGellert(t) ? { ...t, sites: t.sites.filter((s) => s !== "gellert") } : t));

// Photos uploaded through the admin live under /uploads/. Only delete the ones
// nothing on the Zugló site still refers to.
const localUpload = (url) => (typeof url === "string" && url.startsWith("/uploads/") ? basename(url) : null);
const stillUsed = new Set(remaining.map((t) => localUpload(t.image)).filter(Boolean));
const siteContentText = existsSync(siteContentFile) ? readFileSync(siteContentFile, "utf-8") : "";
const gellertPhotos = gellertOnly
  .map((t) => localUpload(t.image))
  .filter((f) => f && !stillUsed.has(f) && !siteContentText.includes(f));

const socialPosts = existsSync(socialFile) ? JSON.parse(readFileSync(socialFile, "utf-8")) : null;

console.log(`Data:     ${dataDir}`);
console.log(`Handover: ${outDir}`);
console.log(`Mode:     ${apply ? "APPLY" : "dry run (nothing is changed — add --apply)"}`);
console.log("");
console.log(`Gellért-only colleagues to remove (${gellertOnly.length}):`);
gellertOnly.forEach((t) => console.log(`  - ${t.slug}  ${t.name.trim()}`));
console.log(`Colleagues on both sites, keeping their Zugló profile (${shared.length}):`);
shared.forEach((t) => console.log(`  - ${t.slug}  ${t.name.trim()}`));
console.log(`Uploaded photos used only by Gellért colleagues (${gellertPhotos.length}):`);
gellertPhotos.forEach((f) => console.log(`  - uploads/${f}`));
console.log(`Gellért social-post proposals: ${socialPosts ? socialPosts.length : "none (file absent)"}`);
console.log(`Zugló colleagues after: ${remaining.filter(onZuglo).length}`);

// Things that stay on the Zugló site but still lean on the Gellért site —
// e.g. a photo hot-linked from its WordPress, or its booking number. These
// need a decision, so they are reported, never changed.
const GELLERT_MARKERS = [/gellerthegyirendelo/i, /414\s*0?0?\s*29/];
const hits = [];
for (const t of remaining.filter(onZuglo)) {
  for (const [k, v] of Object.entries(t)) {
    if (typeof v === "string" && GELLERT_MARKERS.some((re) => re.test(v))) hits.push(`colleague ${t.slug}: ${k} = ${v}`);
  }
}
for (const line of siteContentText.split("\n")) {
  if (GELLERT_MARKERS.some((re) => re.test(line))) hits.push(`site-content.json: ${line.trim()}`);
}
console.log("");
if (hits.length) {
  console.log(`Still pointing at the Gellért site — fix these in the admin (${hits.length}):`);
  hits.forEach((h) => console.log(`  ! ${h}`));
} else {
  console.log("Nothing left on the Zugló site points at the Gellért site.");
}

if (!apply) process.exit(0);

// ── Export first; nothing is removed unless the export succeeded ───────────
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
mkdirSync(join(outDir, "uploads"), { recursive: true });
writeFileSync(join(outDir, "therapists.json"), JSON.stringify([...gellertOnly, ...shared], null, 2));
if (socialPosts) writeFileSync(join(outDir, "gellert-social-posts.json"), JSON.stringify(socialPosts, null, 2));
for (const f of gellertPhotos) {
  const src = join(uploadsDir, f);
  if (existsSync(src)) copyFileSync(src, join(outDir, "uploads", f));
}
copyFileSync(therapistsFile, join(dataDir, `therapists.json.before-gellert-removal-${stamp}`));
console.log("");
console.log(`Exported to ${outDir}; original kept as therapists.json.before-gellert-removal-${stamp}`);

// ── Remove ──────────────────────────────────────────────────────────────────
writeAtomic(therapistsFile, JSON.stringify(remaining, null, 2));
if (socialPosts) unlinkSync(socialFile);
for (const f of gellertPhotos) {
  const p = join(uploadsDir, f);
  if (existsSync(p)) unlinkSync(p);
}
console.log("Removed. The site picks up the change on the next request — no restart needed.");
