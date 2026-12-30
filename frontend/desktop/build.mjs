import { build } from "esbuild";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const navigation = resolve("desktop/navigation.tsx");
await build({
  entryPoints: ["desktop/main.tsx"],
  bundle: true,
  minify: true,
  target: "es2022",
  jsx: "automatic",
  outfile: "out/desktop/main.js",
  define: { "process.env.NEXT_PUBLIC_API_URL": '""' },
  alias: { "next/link": navigation, "next/navigation": navigation },
  plugins: [{
    name: "desktop-adapters",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/(transport\.ts|DirectoryPickerModal\.tsx)$/ },
        ({ path }) => ({ path: resolve("desktop", path) }));
    },
  }],
});
await copyFile("desktop/index.html", "out/desktop/index.html");
// Use the Workbench system font fallbacks while offline.
const css = await readFile("src/app/globals.css", "utf8");
await writeFile("out/desktop/main.css", css.replace(/^@import url\('https:\/\/fonts\.googleapis\.com\/.*$/m, ""));
