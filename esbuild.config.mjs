import { readFileSync } from "node:fs";
import inlineWorkerPlugin from "esbuild-plugin-inline-worker";
import { runPluginBuild } from "./esbuild.shared.mjs";

const license = readFileSync(new URL("../LICENSE", import.meta.resolve("hyparquet")), "utf8");

await runPluginBuild({
  footer: { js: `/*! hyparquet\n${license} */` },
  plugins: [inlineWorkerPlugin({ target: "es2022", format: "iife", minify: true })],
});
