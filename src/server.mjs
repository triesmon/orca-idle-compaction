import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createService, InputError, startScheduler } from "./service.mjs";

const stateDir = join(homedir(), "Library", "Application Support", "Orca Idle Compaction");
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer"
};

const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/panel.js", ["panel.js", "text/javascript; charset=utf-8"]]
]);

async function privateState() {
  try {
    await mkdir(stateDir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const directory = await lstat(stateDir);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new Error("The companion needs a private application data directory.");
  }
  const path = join(stateDir, "policy.json");
  return {
    async get() {
      let file;
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 512_000) {
          throw new Error("Policy file is not a private regular file.");
        }
        return JSON.parse(await file.readFile("utf8"));
      } finally {
        await file.close();
      }
    },
    async set(value) {
      const temporary = join(stateDir, `policy-${randomUUID()}.tmp`);
      try {
        const file = await open(temporary, "wx", 0o600);
        try {
          await file.writeFile(JSON.stringify(value));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
      } finally {
        await unlink(temporary).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
  };
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { ...headers, "Content-Type": type });
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}

async function json(req) {
  if (req.headers["content-type"] !== "application/json") throw new InputError("Expected a JSON request.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new InputError("Request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InputError("Invalid JSON.");
  }
}

export function createCompanion(handle) {
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, async (req, res) => {
    const host = `127.0.0.1:${server.address().port}`;
    const origin = `http://${host}`;
    const callerOrigin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    const denied = req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== host ||
      (callerOrigin !== undefined && callerOrigin !== origin) ||
      (site !== undefined && site !== "same-origin" && site !== "none");
    if (denied) {
      send(res, 403, { error: "Only this loopback origin is allowed." });
      return;
    }
    try {
      const file = req.method === "GET" && files.get(req.url);
      if (file) {
        send(res, 200, await readFile(new URL(file[0], import.meta.url)), file[1]);
        return;
      }

      const state = req.method === "GET" && req.url === "/api/state";
      const dryRun = req.method === "POST" && req.url === "/api/dry-run";
      const settings = req.method === "POST" && req.url === "/api/settings";
      if (!state && !dryRun && !settings) {
        send(res, 404, { error: "Route unavailable." });
        return;
      }
      if (req.headers["x-idle-compaction"] !== "1" || (!state && callerOrigin !== origin)) {
        send(res, 403, { error: "Same-origin request required." });
        return;
      }
      let payload;
      if (!state) payload = await json(req);
      const value = await handle(state ? "state" : dryRun ? "dry-run" : "settings", payload);
      send(res, 200, value);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof InputError) send(res, 400, { error: error.message });
      else send(res, 500, { error: "Could not read or save local state." });
    }
  });
  return server;
}

async function main() {
  if (process.argv.length > 2) throw new Error("Usage: node src/server.mjs");
  const port = 47128;
  const handle = createService(await privateState());
  const server = createCompanion(handle);
  server.once("listening", () => {
    const stop = startScheduler(handle, message => console.error(`Idle compaction: ${message}`));
    server.once("close", stop);
  });
  server.on("error", error => {
    console.error(error.code === "EADDRINUSE"
      ? "Port 47128 is occupied. Reuse the running companion or stop the process using that port."
      : "Could not start the loopback companion.");
    process.exitCode = 1;
  });
  server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
    console.log(`Orca Idle Compaction is listening at http://127.0.0.1:${port}/`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
