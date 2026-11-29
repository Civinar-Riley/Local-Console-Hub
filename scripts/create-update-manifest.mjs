#!/usr/bin/env node
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const TARGETS = {
  nsis: "windows-x86_64-nsis",
  msi: "windows-x86_64-msi",
};

function required(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required ${name}.`);
  }
  return value;
}

function releaseAssetUrl(repository, tag, filename) {
  // GitHub Release asset names replace spaces with dots.
  const assetName = path.basename(filename).replaceAll(" ", ".");
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

export function createUpdateManifest({ repository, version, tag, notes, nsis, msi }) {
  required(repository, "GITHUB_REPOSITORY");
  if (!/^[^/]+\/[^/]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must have the owner/repository form.");
  }
  required(version, "version");
  required(tag, "release tag");
  required(notes, "release notes");

  const platforms = {};
  for (const [kind, artifact] of Object.entries({ nsis, msi })) {
    if (!artifact || typeof artifact !== "object") {
      throw new Error(`Missing ${kind} updater artifact.`);
    }
    required(artifact.filename, `${kind} installer filename`);
    const signature = required(artifact.signature?.trim(), `${kind} installer signature`);
    platforms[TARGETS[kind]] = {
      url: releaseAssetUrl(repository, tag, artifact.filename),
      signature,
    };
  }

  return {
    version,
    notes: notes.trimEnd(),
    platforms,
  };
}

async function findInstaller(directory, pattern, kind) {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => entry.name);
  if (files.length !== 1) {
    throw new Error(
      `Expected exactly one ${kind} installer in ${directory}; found ${files.length}.`,
    );
  }

  const filename = files[0];
  const signaturePath = path.join(directory, `${filename}.sig`);
  let signature;
  try {
    signature = await readFile(signaturePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Missing signature for ${filename}.`, { cause: error });
    }
    throw error;
  }

  return { filename, signature };
}

export async function createUpdateManifestFromFiles({
  repository,
  version,
  tag,
  nsisDirectory,
  msiDirectory,
  notesFile,
}) {
  const [nsis, msi, notes] = await Promise.all([
    findInstaller(nsisDirectory, /-setup\.exe$/i, "NSIS"),
    findInstaller(msiDirectory, /\.msi$/i, "MSI"),
    readFile(notesFile, "utf8"),
  ]);

  return createUpdateManifest({ repository, version, tag, notes, nsis, msi });
}

async function main() {
  const { values } = parseArgs({
    options: {
      repository: { type: "string" },
      version: { type: "string" },
      tag: { type: "string" },
      "nsis-directory": { type: "string" },
      "msi-directory": { type: "string" },
      "notes-file": { type: "string" },
      output: { type: "string" },
    },
    strict: true,
  });

  const manifest = await createUpdateManifestFromFiles({
    repository: values.repository,
    version: values.version,
    tag: values.tag,
    nsisDirectory: path.resolve(required(values["nsis-directory"], "--nsis-directory")),
    msiDirectory: path.resolve(required(values["msi-directory"], "--msi-directory")),
    notesFile: path.resolve(required(values["notes-file"], "--notes-file")),
  });
  const output = path.resolve(required(values.output, "--output"));
  await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
