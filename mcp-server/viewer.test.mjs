import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { after, test } from "node:test";
import { createModelSession, disposeModel } from "../viewer/model-session.mjs";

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
