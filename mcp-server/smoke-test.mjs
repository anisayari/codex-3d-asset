import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreePort(start = 4180, end = 4190) {
  for (let port = start; port <= end; port += 1) {
    if (await isPortFree(port)) {
      return port;
    }
  }

  throw new Error(`No free port found in the ${start}-${end} range`);
}

function readHealth(port) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__codex_3d_asset_health",
        timeout: 1500,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("viewer health request timed out"));
    });
    request.on("error", reject);
  });
}

function readGeneratedAssets(port) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__codex_3d_asset_assets",
        timeout: 1500,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("viewer asset request timed out"));
    });
    request.on("error", reject);
  });
}

const viewerPort = await findFreePort();
mkdirSync(path.join(ROOT_DIR, "outputs"), { recursive: true });
const smokeOutputDir = mkdtempSync(path.join(ROOT_DIR, "outputs", "smoke-test-"));
const smokeAssetPath = path.join(smokeOutputDir, "smoke-test-knight.glb");
const modelPath = `/outputs/${path.basename(smokeOutputDir)}/smoke-test-knight.glb`;

const transport = new StdioClientTransport({
  command: "node",
  args: ["./mcp-server/bootstrap.mjs"],
  cwd: ROOT_DIR,
  env: {
    ...process.env,
    TRIPO_API_KEY: "",
    CODEX_3D_ASSET_VIEWER_PORT: String(viewerPort),
  },
});

const client = new Client({
  name: "codex-3d-asset-widget-smoke-test",
  version: "0.1.0",
});

try {
  writeFileSync(smokeAssetPath, "", { flag: "wx" });
  await client.connect(transport);

  const tools = await client.listTools();
  const tool = tools.tools.find((entry) => entry.name === "show_3d_asset_widget");
  if (!tool) {
    throw new Error("show_3d_asset_widget tool not found");
  }

  const walletTool = tools.tools.find((entry) => entry.name === "get_tripo_wallet_balance");
  if (!walletTool) {
    throw new Error("get_tripo_wallet_balance tool not found");
  }

  if (tool?._meta?.ui?.resourceUri !== "ui://widget/asset-preview-v1.html") {
    throw new Error("Unexpected widget resource URI");
  }

  const health = await readHealth(viewerPort);
  if (health?.entryPath !== "/viewer/index.html") {
    throw new Error("Viewer bootstrap did not expose the expected entry path");
  }

  const assetsPayload = await readGeneratedAssets(viewerPort);
  const smokeAsset = assetsPayload?.assets?.find((asset) => asset.modelPath === modelPath);
  if (!smokeAsset) {
    throw new Error("Viewer asset browser did not expose the generated smoke-test asset");
  }
  if (smokeAsset.name !== "Smoke Test Knight") {
    throw new Error(`Viewer asset label formatting regressed: received "${smokeAsset.name}"`);
  }

  const walletResult = await client.callTool({
    name: "get_tripo_wallet_balance",
    arguments: {},
  });

  if (walletResult?.structuredContent?.missingApiKey !== true) {
    throw new Error("Wallet tool did not report the expected missing-key state during smoke test");
  }

  const callResult = await client.callTool({
    name: "show_3d_asset_widget",
    arguments: {
      viewerUrl: `http://127.0.0.1:${viewerPort}/viewer/index.html?model=${modelPath}`,
      assetName: "Smoke Test Knight",
      format: "glb",
      autoFullscreen: true,
    },
  });

  if (callResult?.structuredContent?.assetName !== "Smoke Test Knight") {
    throw new Error("Tool call did not return the expected structured content");
  }
  if (callResult?.structuredContent?.autoFullscreen !== true) {
    throw new Error("Widget tool did not keep autoFullscreen enabled by default");
  }
  if (callResult?.structuredContent?.viewerUrl !== `http://127.0.0.1:${viewerPort}/viewer/index.html?model=${modelPath}`) {
    throw new Error("Widget tool did not return the expected viewer URL");
  }

  console.log(
    JSON.stringify(
      {
        toolName: tool.name,
        resourceUri: tool?._meta?.ui?.resourceUri,
        viewerHealth: health,
        generatedAssetsCount: assetsPayload.count,
        smokeAsset,
        walletStructuredContent: walletResult.structuredContent,
        callStructuredContent: callResult.structuredContent,
      },
      null,
      2
    )
  );
} finally {
  await client.close().catch(() => {});
  rmSync(smokeOutputDir, { recursive: true, force: true });
}
