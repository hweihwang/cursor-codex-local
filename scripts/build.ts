import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const stage = join(dist, "vsix");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const cli = Bun.spawn([
  process.execPath,
  "build",
  "--compile",
  join(root, "src/main.ts"),
  "--outfile",
  join(dist, "cursor-codex-local"),
], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (await cli.exited !== 0) throw new Error("CLI build failed");
// Bun appends the embedded program after the linker signature is created.
// Re-sign the final bytes so macOS AMFI does not kill the executable on first page-in.
if (process.platform === "darwin") {
  const sign = Bun.spawn([
    "/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none",
    join(dist, "cursor-codex-local"),
  ], { stdout: "inherit", stderr: "inherit" });
  if (await sign.exited !== 0) throw new Error("CLI ad-hoc signing failed");
}

const extensionOut = join(stage, "extension");
await mkdir(extensionOut, { recursive: true });
const extension = await Bun.build({
  entrypoints: [join(root, "extension/src/extension.ts")],
  outdir: extensionOut,
  target: "node",
  external: ["vscode"],
  naming: "extension.js",
  minify: true,
});
if (!extension.success) throw new Error(`extension build failed: ${extension.logs.join("\n")}`);
await cp(join(root, "extension/package.json"), join(extensionOut, "package.json"));
await cp(join(root, "extension/README.md"), join(extensionOut, "README.md"));
await cp(join(root, "LICENSE"), join(extensionOut, "LICENSE"));

await writeFile(join(stage, "[Content_Types].xml"), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="txt" ContentType="text/plain" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`);
await writeFile(join(stage, "extension.vsixmanifest"), `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="cursor-codex-local-helper" Version="0.1.1" Publisher="cursor-codex-local" />
    <DisplayName>Cursor Codex Local Helper</DisplayName>
    <Description xml:space="preserve">Keeps Cursor custom OpenAI API mode enabled while cursor-codex-local is healthy.</Description>
    <Tags>cursor,codex,openai</Tags>
    <Categories>Other</Categories>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" Version="[1.90.0,)" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>
`);

const vsix = join(dist, "cursor-codex-local-helper.vsix");
const zip = Bun.spawn(["/usr/bin/zip", "-q", "-r", vsix, "."], { cwd: stage, stdout: "inherit", stderr: "inherit" });
if (await zip.exited !== 0) throw new Error("VSIX packaging failed");
await rm(stage, { recursive: true, force: true });
process.stdout.write(`Built:\n  ${join(dist, "cursor-codex-local")}\n  ${vsix}\n`);
