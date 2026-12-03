import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const address = join(homedir(), "Library", "Application Support", "Orca Idle Compaction", "launch.sock");

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function staleSocket(socketPath) {
  return new Promise(resolve => {
    const connection = createConnection(socketPath);
    const done = stale => {
      connection.destroy();
      resolve(stale);
    };
    connection.setTimeout(750, () => done(false));
    connection.once("connect", () => done(false));
    connection.once("error", error => done(error.code === "ECONNREFUSED"));
  });
}

export async function startLaunchBridge(handle, socketPath = address) {
  const directory = dirname(socketPath);
  await mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("Idle Compaction launcher requires a private socket directory.");
  }
  const server = createServer(async (req, res) => {
    const dispatch = /^\/register\/(ctx_[a-f0-9]{12})$/.exec(req.url)?.[1];
    try {
      if (req.method === "GET" && req.url === "/policy") {
        return res.end(JSON.stringify(await handle("launch-policy")));
      }
      if (req.method === "POST" && dispatch) {
        return res.end(JSON.stringify(await handle("register-launched-worker", { dispatch })));
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(503).end();
    }
  });
  server.requestTimeout = 10_000;
  try {
    await listen(server, socketPath);
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    const previous = await lstat(socketPath);
    if (!previous.isSocket() || previous.uid !== process.getuid() || !await staleSocket(socketPath)) throw error;
    const current = await lstat(socketPath);
    if (current.ino !== previous.ino) throw error;
    await unlink(socketPath);
    await listen(server, socketPath);
  }
  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  server.unref();
  return () => server.close();
}

export async function requestLaunchBridge(path, { method = "GET", socketPath = address, timeout = 2500 } = {}) {
  // The server publishes only inside the user's private application directory.
  const info = await lstat(socketPath);
  if (!info.isSocket() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("Idle Compaction launcher socket is unavailable.");
  }
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method }, res => {
      res.setEncoding("utf8");
      let body = "";
      res.on("error", reject);
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 4096) req.destroy(new Error("Invalid launch response."));
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error("Idle Compaction launch request failed.");
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error("Idle Compaction did not respond.")));
    req.on("error", reject);
    req.end();
  });
}
