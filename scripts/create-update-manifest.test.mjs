import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUpdateManifestFromFiles } from "./create-update-manifest.mjs";

async function makeArtifacts(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "lch-update-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nsisDirectory = path.join(root, "nsis");
  const msiDirectory = path.join(root, "msi");
  await Promise.all([mkdir(nsisDirectory), mkdir(msiDirectory)]);

  const nsisFilename = "Local Console Hub_0.3.2_x64-setup.exe";
  const msiFilename = "Local Console Hub_0.3.2_x64_en-US.msi";
  await Promise.all([
    writeFile(path.join(nsisDirectory, nsisFilename), "installer"),
    writeFile(path.join(nsisDirectory, `${nsisFilename}.sig`), "signed-nsis-content\n"),
    writeFile(path.join(msiDirectory, msiFilename), "installer"),
    writeFile(path.join(msiDirectory, `${msiFilename}.sig`), "signed-msi-content\n"),
  ]);
  const notesFile = path.join(root, "release-notes.md");
  await writeFile(notesFile, "# Release notes\n\nChanges included.\n");

  return { nsisDirectory, msiDirectory, notesFile, nsisFilename, msiFilename };
}

test("manifest keeps NSIS and MSI targets, URLs, and signatures separate", async (t) => {
  const artifacts = await makeArtifacts(t);
  const manifest = await createUpdateManifestFromFiles({
    repository: "Civinar-Riley/Local-Console-Hub",
    version: "0.3.2",
    tag: "v0.3.2",
    ...artifacts,
  });

  assert.equal(manifest.version, "0.3.2");
  assert.equal(manifest.notes, "# Release notes\n\nChanges included.");
  assert.deepEqual(Object.keys(manifest.platforms), ["windows-x86_64-nsis", "windows-x86_64-msi"]);
  assert.deepEqual(manifest.platforms["windows-x86_64-nsis"], {
    url: "https://github.com/Civinar-Riley/Local-Console-Hub/releases/download/v0.3.2/Local.Console.Hub_0.3.2_x64-setup.exe",
    signature: "signed-nsis-content",
  });
  assert.deepEqual(manifest.platforms["windows-x86_64-msi"], {
    url: "https://github.com/Civinar-Riley/Local-Console-Hub/releases/download/v0.3.2/Local.Console.Hub_0.3.2_x64_en-US.msi",
    signature: "signed-msi-content",
  });
});

test("manifest generation fails when a signed installer is missing its signature", async (t) => {
  const artifacts = await makeArtifacts(t);
  await rm(path.join(artifacts.msiDirectory, `${artifacts.msiFilename}.sig`));

  await assert.rejects(
    createUpdateManifestFromFiles({
      repository: "Civinar-Riley/Local-Console-Hub",
      version: "0.3.2",
      tag: "v0.3.2",
      ...artifacts,
    }),
    /Missing signature for Local Console Hub_0\.3\.2_x64_en-US\.msi/,
  );
});

test("manifest generation fails when either installer type is ambiguous", async (t) => {
  const artifacts = await makeArtifacts(t);
  await writeFile(path.join(artifacts.nsisDirectory, "another-setup.exe"), "installer");

  await assert.rejects(
    createUpdateManifestFromFiles({
      repository: "Civinar-Riley/Local-Console-Hub",
      version: "0.3.2",
      tag: "v0.3.2",
      ...artifacts,
    }),
    /Expected exactly one NSIS installer/,
  );
});
