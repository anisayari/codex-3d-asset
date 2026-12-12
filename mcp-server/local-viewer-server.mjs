import { createReadStream, lstatSync, readdirSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(process.env.CODEX_3D_ASSET_VIEWER_ROOT || path.resolve(__dirname, ".."));
const HOST = process.env.CODEX_3D_ASSET_VIEWER_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.CODEX_3D_ASSET_VIEWER_PORT || "4174", 10);
const OUTPUT_DIR = path.join(ROOT_DIR, "outputs");
const PREVIEWABLE_EXTENSIONS = new Set([".glb", ".gltf", ".fbx", ".obj", ".stl", ".usdz"]);

// Serve only the module graph imported by this viewer. Keep the public
// paths independent of the installation directory and deny other packages.
const THREE_PREFIX = "/viewer/three/";
const THREE_MODULES = new Set([
  "build/three.module.js", "build/three.core.js",
  "examples/jsm/controls/OrbitControls.js",
  "examples/jsm/environments/RoomEnvironment.js",
  "examples/jsm/loaders/GLTFLoader.js", "examples/jsm/loaders/FBXLoader.js",
  "examples/jsm/loaders/OBJLoader.js", "examples/jsm/loaders/STLLoader.js",
  "examples/jsm/loaders/USDZLoader.js", "examples/jsm/curves/NURBSCurve.js",
  "examples/jsm/curves/NURBSUtils.js", "examples/jsm/libs/fflate.module.js",
  "examples/jsm/utils/BufferGeometryUtils.js",
]);

const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".fbx", "application/octet-stream"],
  [".gif", "image/gif"],
  [".glb", "model/gltf-binary"],
  [".gltf", "model/gltf+json"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".obj", "text/plain; charset=utf-8"],
  [".png", "image/png"],
  [".stl", "model/stl"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".usdz", "model/vnd.usdz+zip"],
  [".webp", "image/webp"],
  [".zip", "application/zip"],
  [".bin", "application/octet-stream"],
]);

function log(message) {
  process.stderr.write(`[codex-3d-asset viewer] ${message}\n`);
}

function getMimeType(filePath) {
  return MIME_TYPES.get(path.extname(filePath).toLowerCase()) || "application/octet-stream";
}

const OUTPUT_EXTENSIONS = new Set([
  ...PREVIEWABLE_EXTENSIONS,
  ".bin", ".mtl", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ktx2", ".dds", ".tga", ".hdr", ".exr",
]);

function resolveFilePath(rawPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (pathname === "/" || pathname === "/viewer/") pathname = "/viewer/index.html";
  const moduleName = pathname.startsWith(THREE_PREFIX) ? pathname.slice(THREE_PREFIX.length) : "";
  const threeFile = THREE_MODULES.has(moduleName);
  const parts = threeFile
    ? ["node_modules", "three", ...moduleName.split("/")]
    : pathname.slice(1).split("/");
  if (!pathname.startsWith("/") || parts.some(part =>
    !part || part.startsWith(".") || /[\\:\x00-\x1f]/.test(part)
  )) return null;

  const viewerFile = pathname === "/viewer/index.html" || pathname === "/viewer/model-session.mjs";
  const outputFile = parts[0] === "outputs" && OUTPUT_EXTENSIONS.has(path.extname(pathname).toLowerCase());
  if (!viewerFile && !outputFile && !threeFile) return null;

  let candidate = ROOT_DIR;
  for (const part of parts) {
    candidate = path.join(candidate, part);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return null;
  }
  return statSync(candidate).isFile() ? candidate : null;
}

function toTitleCaseLabel(value) {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => {
      if (/^\d+d$/i.test(word)) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function toAssetLabel(filePath) {
  const baseName = path.basename(filePath, path.extname(filePath));
  return toTitleCaseLabel(
    baseName
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function listGeneratedAssets() {
  const assets = [];

  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!entry.isFile() || !PREVIEWABLE_EXTENSIONS.has(ext)) {
        continue;
      }

      const stat = lstatSync(entryPath, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const relativePath = path.relative(ROOT_DIR, entryPath).split(path.sep).join("/");
      const modelPath = "/" + relativePath.split("/").map(encodeURIComponent).join("/");

      assets.push({
        id: relativePath,
        name: toAssetLabel(entryPath),
        fileName: path.basename(entryPath),
        format: ext.slice(1),
        modelPath,
        relativePath,
        modifiedAt: stat.mtime.toISOString(),
        sizeBytes: stat.size,
      });
    }
  }

  if (lstatSync(OUTPUT_DIR, { throwIfNoEntry: false })?.isDirectory()) {
    walk(OUTPUT_DIR);
  }

  assets.sort((left, right) => {
    const dateDiff = new Date(right.modifiedAt).getTime() - new Date(left.modifiedAt).getTime();
    if (dateDiff !== 0) {
      return dateDiff;
    }
    return left.relativePath.localeCompare(right.relativePath);
  });

  return assets;
}

export function serveViewer(request, response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end();
    return;
  }
  try {
    serve(new URL(request.url || "/", "http://localhost"), request, response);
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 : 400;
    response.writeHead(status);
    response.end();
  }
}

function serve(url, request, response) {
  if (url.pathname === "/__codex_3d_asset_health") {
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(
      JSON.stringify({
        ok: true,
        host: HOST,
        port: PORT,
        rootDir: ROOT_DIR,
        outputDir: OUTPUT_DIR,
        entryPath: "/viewer/index.html",
        localThreeModules: true,
      })
    );
    return;
  }

  if (url.pathname === "/__codex_3d_asset_assets") {
    const assets = listGeneratedAssets();
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(
      JSON.stringify({
        ok: true,
        count: assets.length,
        assets,
      })
    );
    return;
  }

  const targetPath = resolveFilePath(url.pathname);
  if (!targetPath) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    response.end("Not found");
    return;
  }

  const fileStat = statSync(targetPath);
  response.writeHead(200, {
    "Content-Type": getMimeType(targetPath),
    "Content-Length": fileStat.size,
    "Cache-Control": "no-store",
  });

  if (request.method === "HEAD") {
    response.end();
    return;
  }

  pipeline(createReadStream(targetPath), response, (error) => {
    if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") log("Asset stream interrupted");
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const server = http.createServer(serveViewer);
  server.on("error", (error) => {
    log(`server error: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    log(`serving ${ROOT_DIR} on http://${HOST}:${PORT}/viewer/index.html`);
  });
}
