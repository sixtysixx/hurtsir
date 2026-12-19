// Converts every image (GIF, JPG, PNG, AVIF, ...) under the gallery folders
// into the animated WebP the site actually serves, then writes the legacy-URL
// redirect map.
//
//   public/gifz/<name>.gif     ->  public/gifz/<name>.webp
//   public/gifz/<name>.jpg     ->  public/gifz/<name>.webp
//   public/gifz/sub/<name>.png ->  public/gifz/sub/<name>.webp
//   (sources removed)
//
//   public/_redirects  ->  /gifz/<name>.gif  /gifz/<name>.webp  301
//
// The WebP averages ~0.49 MB against ~3.3 MB for the source GIF (17x smaller).
// That matters twice over: public/ is uploaded as-is on every deploy, and the
// gallery downloads the file.
//
// Runs as `prebuild`, so a newly scraped image is converted on the next build
// and only converted once: a manifest records a content fingerprint of the
// source each variant came from (mtimes do not survive git checkouts). Pass
// --force to re-encode everything and --keep-sources to leave the sources in
// place.
import { createHash } from "node:crypto";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import sharp from "sharp";

// One entry per gallery; the /gifz rules come first in public/_redirects.
const TARGETS = [
  { src: "public/gifz", base: "/gifz", manifest: ".cache/gifz-webp.json" },
];
const REDIRECTS = "public/_redirects";
const MAX_EDGE = 480;
const QUALITY = 70;

const force = process.argv.includes("--force");
const keepSources = process.argv.includes("--keep-sources");
const bytes = (p) => statSync(p).size;

// Size alone collides: a replacement GIF with the same byte count as the
// recorded one would be served stale forever, so the manifest also carries a
// head+tail content hash (128 KiB read per file).
const fingerprint = (p) => {
  const data = readFileSync(p);
  const hash = createHash("sha1");
  hash.update(data.subarray(0, 65536));
  hash.update(data.subarray(Math.max(0, data.length - 65536)));
  return `${data.length}:${hash.digest("hex")}`;
};

// Recursive: subfolders (a staging area like gifz/tosort) must not ship raw
// images either. Paths are relative to the target folder and always use forward
// slashes.
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.isFile() ? [relative(dir, full).split(sep).join("/")] : [];
  });

// Kept out of public/ so it is never uploaded. Only a local shortcut: a fresh
// clone already contains the WebP files, so nothing is re-encoded there.
const readManifest = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
};

const IMAGE_EXT = /\.(gif|jpe?g|png|avif|webp)$/i;

async function convertTarget({ src, base, manifest: manifestPath }) {
  mkdirSync(src, { recursive: true });
  mkdirSync(dirname(manifestPath), { recursive: true });

  const manifest = readManifest(manifestPath);
  const images = walk(src).filter((f) => IMAGE_EXT.test(f) && !f.endsWith(".webp"));
  const toRemove = [];
  let encoded = 0;
  let saved = 0;

  const jobs = images.map((name) => async () => {
    const file = join(src, name);
    const out = join(src, `${name.replace(IMAGE_EXT, "")}.webp`);
    const size = bytes(file);
    const hash = fingerprint(file);

    // A file still being written by a scraper can be smaller than what was
    // encoded last time; treat that as stale and redo it next build.
    const fresh = !force && manifest[name]?.hash === hash;
    const missing = !statSync(out, { throwIfNoEntry: false });

    if (!fresh || missing) {
      try {
        await sharp(file, { animated: true })
          .resize({
            width: MAX_EDGE,
            height: MAX_EDGE,
            fit: "inside",
            withoutEnlargement: true,
          })
          .webp({ quality: QUALITY, effort: 4 })
          .toFile(out);
      } catch (error) {
        // Half-downloaded images are skipped rather than failing the deploy.
        console.warn(
          `skipping ${base}/${name}: ${error.message.split("\n")[0]}`,
        );
        return;
      }
      encoded++;
    }

    manifest[name] = { bytes: size, hash, webp: bytes(out) };
    saved += size - bytes(out);
    if (!keepSources) toRemove.push(file);
  });

  // sharp does the work off-thread; a few in flight keeps every core busy.
  let i = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (i < jobs.length) await jobs[i++]();
    }),
  );

  // Second pass: libvips can still hold a freshly decoded source open on
  // Windows, so removing it inside the encode job fails with EPERM.
  let removed = 0;
  for (const file of toRemove) {
    try {
      rmSync(file, { maxRetries: 10, retryDelay: 100 });
      removed++;
    } catch (error) {
      console.warn(`could not remove ${file}: ${error.code}`);
    }
  }

  const webps = walk(src).filter((f) => f.endsWith(".webp"));

  for (const name of Object.keys(manifest)) {
    if (
      !images.includes(name) &&
      !webps.includes(name.replace(IMAGE_EXT, ".webp"))
    )
      delete manifest[name];
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const total = webps.reduce((n, f) => n + bytes(join(src, f)), 0);
  console.log(
    `${base}: ${webps.length} webp (${(total / 1048576).toFixed(1)} MB), ` +
      `encoded ${encoded}, removed ${removed} images, ${(saved / 1048576).toFixed(0)} MB saved`,
  );

  return { src, base, webps, encoded, removed, saved };
}

const results = [];
for (const target of TARGETS) results.push(await convertTarget(target));

// One static rule per file: placeholders cannot rewrite an extension, and
// Pages allows 2,000 static rules - far above the ~1,075 we have.
const rules = [
  "# Generated by scripts/optimize_gifs.mjs - do not edit by hand.",
  "# Old image links (bookmarks, Discord embeds) keep working via the WebP twin.",
  ...results.flatMap(({ src, base, webps }) =>
    webps
      // --keep-sources (or a failed rmSync) leaves the source in public/, so a
      // 301 for that path would shadow the real file instead of standing in
      // for a deleted one.
      .filter(
        (f) =>
          !statSync(join(src, f.replace(/\.webp$/i, IMAGE_EXT)), {
            throwIfNoEntry: false,
          }),
      )
      .map(
        (f) => `${base}/${f.replace(/\.webp$/i, IMAGE_EXT)}  ${base}/${f}  301`,
      ),
  ),
  "",
].join("\n");
// Rewriting an unchanged file only dirties the working tree (and, on Windows,
// leaves the stat cache to catch up), so compare first. Line endings are
// normalized because git checks the file out with CRLF but we write LF.
const previous =
  readFileSync(REDIRECTS, { throwIfNoEntry: false })?.toString("utf8") ?? "";
if (previous.replace(/\r\n/g, "\n") !== rules) writeFileSync(REDIRECTS, rules);
