import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetsRoot = path.join(root, "android", "app", "src", "main", "assets");
const publicRoot = path.join(assetsRoot, "public");
const entryPath = path.join(publicRoot, "index.html");

async function assertFile(filePath, description) {
  try {
    await access(filePath);
  } catch {
    throw new Error(`Android package is missing ${description}: ${path.relative(publicRoot, filePath)}`);
  }
}

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(entryPath));
    else files.push(entryPath);
  }
  return files;
}

await assertFile(entryPath, "the local application entry point");
const html = await readFile(entryPath, "utf8");
if (!html.includes('id="root"') || !html.includes("/assets/")) {
  throw new Error("Android index.html is not the built Cadux React application shell.");
}
if (html.includes('<header class="site-header"') || html.includes('id="hero-title"')) {
  throw new Error("The promotional website must not be used as the Android application entry point.");
}
if (/https?:\/\/(?:cadenceaofficial\.github\.io|cadux-22a5d\.web\.app)/i.test(html)) {
  throw new Error("Android application entry point must not depend on a hosted website.");
}

const references = [...html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)].map((match) => match[1]);
for (const reference of references) {
  if (/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(reference)) continue;
  const pathname = new URL(reference, "https://localhost/").pathname;
  await assertFile(path.join(publicRoot, decodeURIComponent(pathname).replace(/^\/+/, "")), `entry asset "${reference}"`);
}

const packagedFiles = await collectFiles(publicRoot);
for (const cssPath of packagedFiles.filter((filePath) => filePath.endsWith(".css"))) {
  const css = await readFile(cssPath, "utf8");
  const references = [
    ...[...css.matchAll(/url\((["']?)(.*?)\1\)/g)].map((match) => match[2].trim()),
    ...[...css.matchAll(/@import\s+(?:url\()?["']?([^"')\s]+)["']?\)?/g)].map((match) => match[1].trim()),
  ];
  for (const reference of references) {
    if (!reference || /^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(reference)) continue;
    const cleanReference = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
    const referencedPath = cleanReference.startsWith("/")
      ? path.join(publicRoot, cleanReference.replace(/^\/+/, ""))
      : path.resolve(path.dirname(cssPath), cleanReference);
    await assertFile(referencedPath, `stylesheet asset "${reference}"`);
  }
}

for (const scriptPath of packagedFiles.filter((filePath) => filePath.endsWith(".js"))) {
  const script = await readFile(scriptPath, "utf8");
  for (const match of script.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g)) {
    const reference = match[1];
    if (/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(reference)) continue;
    const cleanReference = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
    const referencedPath = cleanReference.startsWith("/")
      ? path.join(publicRoot, cleanReference.replace(/^\/+/, ""))
      : path.resolve(path.dirname(scriptPath), cleanReference);
    await assertFile(referencedPath, `JavaScript module "${reference}"`);
  }
}

const capacitorConfigPath = path.join(assetsRoot, "capacitor.config.json");
const capacitorConfig = JSON.parse(await readFile(capacitorConfigPath, "utf8"));
if (capacitorConfig.server?.url) {
  throw new Error("Production Android package must not load from a development server URL.");
}

console.log(`Verified Android app shell and local assets (${packagedFiles.length} packaged files).`);
