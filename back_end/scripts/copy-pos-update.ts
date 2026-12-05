/**
 * Puts the newest till app build into `pos_updates/` at the top of this repo, the only file there
 * (2026-12-05, operator: "whenever we push this branch of the pms, or pos, make a separate folder …
 * pos_updates, there copy the app-release.apk from the pos folder and keep only the latest version
 * here so that whenever we push we know only the latest is there").
 *
 *   cd back_end && npx tsx scripts/copy-pos-update.ts [path-to-apk]
 *
 * The default is the POS repo's release build. The version is read from the file itself, and the copy
 * is refused when the build is not the version the POS's pubspec.yaml names (built before a version
 * bump), is not the till app, or is older than the one already in the folder. Anything else in the
 * folder is removed. VERSION.txt beside it says what it is. Then commit the folder (its own commit)
 * and publish the file in Admin › Outlets and tills › Till app.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readApkManifest } from "../src/lib/apk-manifest.js";

const POS_REPO = "D:/Legphel_pos_revamped";
const PACKAGE = "bt.legphel.legphel_pos";
const here = dirname(fileURLToPath(import.meta.url));
const folder = resolve(here, "../../pos_updates");
const target = join(folder, "app-release.apk");
const source = resolve(process.argv[2] ?? join(POS_REPO, "build/app/outputs/flutter-apk/app-release.apk"));

const stop = (why: string): never => {
  console.error(`Not copied: ${why}`);
  process.exit(1);
};

if (!existsSync(source)) stop(`there is no build at ${source} — build it first (flutter build apk --release in the POS folder)`);
const apk = readFileSync(source);
const m = readApkManifest(apk);
if (m.packageName !== PACKAGE) stop(`that file is ${m.packageName}, not the till app (${PACKAGE})`);

// The build must be the version the POS code names: a build made before the version was raised
// would go out under the old number.
const pubspec = join(POS_REPO, "pubspec.yaml");
if (existsSync(pubspec) && !process.argv[2]) {
  const v = readFileSync(pubspec, "utf8").match(/^version:\s*([\d.]+)\+(\d+)/m);
  if (v && (v[1] !== m.versionName || Number(v[2]) !== m.versionCode)) {
    stop(`the build is ${m.versionName} (${m.versionCode}) but pubspec.yaml says ${v[1]} (${v[2]}) — build it again first`);
  }
}

let posCommit = "";
let posDirty = false;
try {
  posCommit = execFileSync("git", ["-C", POS_REPO, "log", "-1", "--format=%h %s"], { encoding: "utf8" }).trim();
  posDirty = execFileSync("git", ["-C", POS_REPO, "status", "--porcelain", "--", "lib", "android", "pubspec.yaml", "assets"], { encoding: "utf8" }).trim() !== "";
} catch {
  // Not a git checkout: say nothing about it.
}
if (posDirty) console.warn("Note: the POS folder has changes not committed yet; the build may not match a POS commit.");

mkdirSync(folder, { recursive: true });
if (existsSync(target)) {
  const was = readApkManifest(readFileSync(target));
  if (m.versionCode < was.versionCode) stop(`pos_updates already has ${was.versionName} (${was.versionCode}), newer than this build ${m.versionName}`);
  if (m.versionCode === was.versionCode) {
    const same = createHash("sha256").update(readFileSync(target)).digest("hex") === createHash("sha256").update(apk).digest("hex");
    if (same) {
      console.log(`pos_updates already has ${m.versionName} (${m.versionCode}); nothing to do.`);
      process.exit(0);
    }
    console.warn(`Replacing a different build of the same version ${m.versionName} (${m.versionCode}). Tablets that took the old one are not offered it again — raise the version for a real change.`);
  }
}

// Only the newest: everything else in the folder goes.
for (const f of readdirSync(folder)) {
  if (f !== "VERSION.txt") rmSync(join(folder, f), { recursive: true, force: true });
}
copyFileSync(source, target);
const sha256 = createHash("sha256").update(apk).digest("hex");
const mb = (statSync(target).size / 1048576).toFixed(1);
writeFileSync(
  join(folder, "VERSION.txt"),
  [
    `Legphel POS ${m.versionName} (${m.versionCode})`,
    `File: app-release.apk, ${mb} MB`,
    `SHA-256: ${sha256}`,
    posCommit ? `Built from POS commit: ${posCommit}${posDirty ? " (with changes not committed)" : ""}` : null,
    `Copied: ${new Date().toISOString()}`,
    "",
    "Publish it in the PMS: Admin › Outlets and tills › Till app › Choose the app file › Publish.",
    "A tablet that has no App update in its Settings (before 3.5) needs it once by cable: tools\\install_update.ps1 in the POS folder.",
    "",
  ]
    .filter((x) => x !== null)
    .join("\r\n"),
);
console.log(`pos_updates/app-release.apk is now ${m.versionName} (${m.versionCode}), ${mb} MB, SHA-256 ${sha256.slice(0, 12)}…`);
