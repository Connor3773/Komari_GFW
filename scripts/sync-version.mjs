import { readFile, writeFile } from "node:fs/promises";

// Runs from `npm version <new> --no-git-tag-version`, which already updated package.json
// and package-lock.json. The page footers take their version from the build.
const { version } = JSON.parse(await readFile("package.json", "utf8"));
const manifest = await readFile("komari-plugin.json", "utf8");
const updated = manifest.replace(/("version": ")[^"]+(")/, `$1${version}$2`);
if (JSON.parse(updated).version !== version) throw new Error("komari-plugin.json version was not updated");
await writeFile("komari-plugin.json", updated);
