import { build } from "esbuild";
import { cp, mkdir, writeFile, mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { createRequire } from "node:module";

await mkdir(".tools", { recursive: true });
const out = await mkdtemp(resolve(".tools/pond-release-"));
await cp("apps/site/public/pond", out + "/pond", { recursive: true });
const entry = `import React from "react";
import Pond from "./apps/site/app/Pond";
const app = <Pond standalone />;`;
const bundle = (extra, platform, outfile) => build({
  stdin: { contents: entry + extra, resolveDir: process.cwd(), loader: "tsx" },
  platform, bundle: true, minify: true, outfile,
  define: { "process.env.NODE_ENV": '"production"' },
  ...(platform === "node" ? { packages: "external", format: "cjs" } : {})
});
const server = resolve(".tools/pond-ssr.cjs");
await bundle('import {renderToString} from "react-dom/server";module.exports=renderToString(app);', "node", server);
const html = createRequire(import.meta.url)(server);
await bundle('import {hydrateRoot} from "react-dom/client";hydrateRoot(document.getElementById("pond-root"),app);', "browser", out + "/pond/start.js");
await writeFile(out + "/index.html", `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>爱宠家 · 龟与鱼的成长日记</title>
<meta name="description" content="读池边的插画手记，免费体验模拟龟缸。">
<meta name="theme-color" content="#fcfaf2">
<meta name="apple-mobile-web-app-title" content="爱宠家">
<meta name="apple-mobile-web-app-capable" content="yes">
<link rel="apple-touch-icon" href="/pond/apple.png">
<link rel="icon" href="/pond/mark.svg">
<link rel="stylesheet" href="/pond/pond.css">
<script defer src="/pond/start.js"></script></head>
<body><main id="pond-root">${html}</main></body></html>`);
console.log(out);
