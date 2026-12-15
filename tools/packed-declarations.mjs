import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { gunzipSync } from "node:zlib";

const declarationExtensions = { ".mjs": ".d.mts", ".cjs": ".d.cts", ".js": ".d.ts" };

// Every public subpath in a manifest's `exports` must ship its entry and declaration file.
export function publicEntryFiles(pkg) {
  const files = [];
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (target === null || (typeof target === "string" && target.endsWith(".json"))) continue;
    const entry = typeof target === "string" ? target : undefined;
    const types = typeof target === "string" ? sibling(target) : target?.types;
    if (typeof types !== "string" || subpath.includes("*")) {
      throw new Error(
        `${pkg.name}: cannot derive the declaration file for export "${subpath}" (${JSON.stringify(target)})`,
      );
    }
    if (entry) files.push({ subpath, file: normalize(entry) });
    files.push({ subpath, file: normalize(types) });
  }
  return files;
}

function sibling(entry) {
  const extension = Object.keys(declarationExtensions).find((candidate) =>
    entry.endsWith(candidate),
  );
  return extension && entry.slice(0, -extension.length) + declarationExtensions[extension];
}

const normalize = (path) => path.replace(/^\.\//, "");

// Regular file paths in a gzipped npm tarball, relative to its top-level `package/` directory.
export function tarballFiles(gzipped) {
  const archive = gunzipSync(gzipped);
  const files = new Set();
  let override;
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 48);
    const data = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      override = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1] ?? override;
      continue;
    }
    if (type === "L") {
      override = text(data);
      continue;
    }
    const prefix = text(header.subarray(345, 500));
    const name = override ?? (prefix ? `${prefix}/` : "") + text(header.subarray(0, 100));
    override = undefined;
    if (type === "0" || type === "7") files.add(name.replace(/^[^/]+\//, ""));
  }
  return files;
}

const text = (bytes) => bytes.toString("utf8").replace(/\0.*$/s, "");
const octal = (bytes) => Number.parseInt(text(bytes).trim() || "0", 8);

export async function missingPackedFiles(pkg, tarball) {
  const files = tarballFiles(await readFile(tarball));
  return publicEntryFiles(pkg).filter(({ file }) => !files.has(file));
}

export function formatMissingPackedFiles(problems) {
  return [
    "Packed tarballs are missing public export files (no re-pack or retry; fix the build):",
    ...problems.flatMap(({ pkg, tarball, missing }) =>
      missing.map(
        ({ subpath, file }) =>
          `  ${pkg.name}@${pkg.version} (${basename(tarball)}): ${file} for export "${subpath}"`,
      ),
    ),
  ].join("\n");
}
