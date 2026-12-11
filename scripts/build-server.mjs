// Bundles the API and the migration runner into self-contained files for the production image.
// Only the native bindings (Argon2, sharp/libvips) stay external (it is installed per-platform inside the image).
import { build } from "esbuild";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";

const common = {
  bundle: true, platform: "node", format: "esm", target: "node22", sourcemap: true, logLevel: "warning",
  external: ["@node-rs/argon2", "sharp", "pg-native"],
  // some bundled CJS dependencies call require() on Node built-ins
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};

// Start from an empty folder: a renamed or removed migration must never linger in the shipped bundle and get applied twice.
await rm("dist/api", { recursive: true, force: true });
await mkdir("dist/api", { recursive: true });
await build({ ...common, entryPoints: ["apps/api/src/main.ts"], outfile: "dist/api/main.mjs" });
await build({ ...common, entryPoints: ["packages/database/src/cli.ts"], outfile: "dist/api/migrate.mjs" });
await build({ ...common, entryPoints: ["apps/api/src/provision-owner.ts"], outfile: "dist/api/provision-owner.mjs" });
await build({ ...common, entryPoints: ["apps/api/src/seed-flyer-jobs.ts"], outfile: "dist/api/seed-flyer-jobs.mjs" });
await cp("packages/database/migrations", "dist/api/migrations", { recursive: true });
// Files the code reads at runtime (the I-Form template) live next to the bundle: new URL("./assets/…", import.meta.url).
await cp("apps/api/src/assets", "dist/api/assets", { recursive: true });
// The container runs as a non-root user: a file that arrives owner-only (0600) would be unreadable there. Make them world-readable.
for (const f of await readdir("dist/api/assets")) await chmod(`dist/api/assets/${f}`, 0o644);
// The one external (native) dependency is pinned from the lockfile-resolved version; the image runs `npm install --omit=dev` here.
const argon = JSON.parse(await readFile("apps/api/node_modules/@node-rs/argon2/package.json", "utf8")).version;
const sharpV = JSON.parse(await readFile("apps/api/node_modules/sharp/package.json", "utf8")).version;
await writeFile("dist/api/package.json", JSON.stringify({ name: "globe-bridge-api-dist", private: true, type: "module", dependencies: { "@node-rs/argon2": argon, sharp: sharpV } }, null, 2));
console.log("built dist/api/{main.mjs,migrate.mjs,migrations/,package.json}");
