import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { after, test } from "node:test";
import { createModelSession, disposeModel, reconcileCatalog } from "../viewer/model-session.mjs";

const root = await mkdtemp(path.join(tmpdir(), "viewer-test-"));
after(() => rm(root, { recursive: true, force: true }));
await mkdir(path.join(root, "outputs", "3D #1 é"), { recursive: true });
await mkdir(path.join(root, "viewer"));
await writeFile(path.join(root, "viewer", "index.html"), "page");
await writeFile(path.join(root, "outputs", "3D #1 é", "a%.glb"), "model");
await writeFile(path.join(root, "outputs", "notes.txt"), "not a model");
await writeFile(path.join(root, "private.txt"), "private");
process.env.CODEX_3D_ASSET_VIEWER_ROOT = root;
const { serveViewer } = await import("./local-viewer-server.mjs");
delete process.env.CODEX_3D_ASSET_VIEWER_ROOT;

async function request(url, method = "GET") {
  const chunks = [];
  const headers = {};
  const response = new Writable({
    write(chunk, encoding, done) { chunks.push(chunk); done(); },
  });
  response.setHeader = (key, value) => { headers[key] = value; };
  response.writeHead = (status, values) => {
    response.status = status;
    Object.assign(headers, values);
  };
  const finished = once(response, "finish");
  serveViewer({ url, method }, response);
  await finished;
  return { status: response.status, headers, body: Buffer.concat(chunks).toString() };
}

test("encoded model URLs round-trip through the generated catalog", async () => {
  const { assets } = JSON.parse((await request("/__codex_3d_asset_assets")).body);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].modelPath, "/outputs/3D%20%231%20%C3%A9/a%25.glb");
  assert.equal((await request(assets[0].modelPath)).body, "model");
  const head = await request(assets[0].modelPath, "HEAD");
  assert.equal(head.body, "");
  assert.equal(head.headers["Content-Length"], 5);
  assert.equal(head.headers["Content-Type"], "model/gltf-binary");
});

test("serve only viewer and output files, read-only", async () => {
  assert.equal((await request("/")).body, "page");
  assert.equal((await request("/", "POST")).status, 405);
  for (const url of ["/private.txt", "/outputs/notes.txt", "/outputs/%ZZ.glb", "/viewer/no.js"]) {
    assert.equal((await request(url)).status, 404);
  }
});

test("linked files are omitted from both browsing and reading", async t => {
  try {
    await symlink(path.join(root, "private.txt"), path.join(root, "outputs", "linked.obj"));
  } catch (error) {
    if (error.code === "EPERM") return t.skip("Symlink creation unavailable");
    throw error;
  }
  assert.equal((await request("/outputs/linked.obj")).status, 404);
  assert.equal(JSON.parse((await request("/__codex_3d_asset_assets")).body).assets.length, 1);
});

test("a late result cannot replace the selected model or report a stale error", async () => {
  const load = createModelSession();
  const shown = [];
  const errors = [];
  let release;
  let disposed = false;
  const slow = new Promise(resolve => { release = resolve; });
  const slowResult = load(() => slow, value => shown.push(value), err => errors.push(err));
  const failed = load(() => Promise.reject(new Error("old")), value => shown.push(value), err => errors.push(err));
  await load(async () => "new", value => shown.push(value), err => errors.push(err));
  release({ traverse(visit) { visit({ geometry: { dispose() { disposed = true; } } }); } });
  await Promise.all([slowResult, failed]);
  assert.deepEqual(shown, ["new"]);
  assert.deepEqual(errors, []);
  assert.equal(disposed, true);
});

test("dispose shared textures, materials and geometries exactly once", () => {
  const disposed = [];
  const map = { isTexture: true, dispose: () => disposed.push("texture") };
  const material = { map, dispose: () => disposed.push("material") };
  const geometry = { dispose: () => disposed.push("geometry") };
  disposeModel({ traverse(visit) {
    visit({ geometry, material });
    visit({ geometry, material: [material] });
  } });
  assert.deepEqual(disposed.sort(), ["geometry", "material", "texture"]);
});

test("the viewer serves the pinned Three.js modules without publishing the package directory", async () => {
  const pkg = path.join(root, "node_modules", "three");
  await mkdir(path.join(pkg, "build"), { recursive: true });
  await mkdir(path.join(pkg, "examples", "jsm", "loaders"), { recursive: true });
  await writeFile(path.join(pkg, "build", "three.module.js"), "export const entry = true;");
  await writeFile(path.join(pkg, "examples", "jsm", "loaders", "GLTFLoader.js"), "export class GLTFLoader {}");
  await writeFile(path.join(pkg, "build", "unused.js"), "unused");
  const entry = await request("/viewer/three/build/three.module.js");
  assert.equal(entry.status, 200);
  assert.match(entry.headers["Content-Type"], /^text\/javascript/);
  assert.equal(entry.body, "export const entry = true;");
  assert.equal((await request("/viewer/three/examples/jsm/loaders/GLTFLoader.js")).status, 200);
  assert.equal((await request("/viewer/three/build/unused.js")).status, 404);
  assert.equal((await request("/node_modules/three/build/three.module.js")).status, 404);
  assert.equal(JSON.parse((await request("/__codex_3d_asset_health")).body).localThreeModules, true);
});

test("refresh tracks updated files, new direct links and removed selections", () => {
  const a = { modelPath: "/outputs/a.obj", sizeBytes: 123, modifiedAt: "2025-01-02" };
  const b = { ...a, modelPath: "/outputs/b.stl" };
  const original = [a, b];
  const check = next => reconcileCatalog(original, next, a.modelPath);
  assert.deepEqual(check(structuredClone(original)), { path: a.modelPath, reload: false, changed: false });
  assert.equal(check([b, a]).reload, false);
  assert.equal(check([{ ...a, sizeBytes: 456 }, b]).reload, true);
  assert.equal(check([{ ...a, modifiedAt: "2025-01-03" }, b]).reload, true);
  assert.equal(check([b]).path, b.modelPath);
  assert.equal(check([]).path, "");
  assert.equal(reconcileCatalog([], [b], "").path, b.modelPath);
  assert.equal(reconcileCatalog([], [b], a.modelPath).path, a.modelPath);
  assert.equal(reconcileCatalog([], [a], a.modelPath).reload, true);
});

test("an empty catalog cancels an outstanding model and disposes its resources", async () => {
  const select = createModelSession();
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  let disposed = 0;
  const shown = [];
  const pending = select(() => deferred, root => shown.push(root), assert.fail);
  select.cancel();
  release({ traverse(visit) { visit({ geometry: { dispose() { disposed++; } } }); } });
  await pending;
  assert.equal(disposed, 1);
  assert.deepEqual(shown, []);
});
