import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const port = 3000;
const root = dirname(fileURLToPath(import.meta.url));

function listeningPids() {
  try {
    return execFileSync("lsof", ["-nP", "-tiTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8" })
      .split("\n").map(value => value.trim()).filter(Boolean).map(Number);
  } catch {
    // lsof exits 1 when nothing is listening.
    return [];
  }
}

function stop(pids, signal) {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

function waitUntilFree(attempts) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!listeningPids().length) return true;
    Atomics.wait(pause, 0, 0, 250);
  }
  return !listeningPids().length;
}

const holders = listeningPids();
if (holders.length) {
  console.log(`Port ${port} in use by PID(s): ${holders.join(" ")} - stopping them.`);
  stop(holders, "SIGTERM");
  if (!waitUntilFree(20)) {
    const stubborn = listeningPids();
    console.log(`Still listening after SIGTERM - forcing (SIGKILL): ${stubborn.join(" ")}`);
    stop(stubborn, "SIGKILL");
    waitUntilFree(4);
  }
}

// Turbopack's own FSEvents watcher panics on this macOS setup, and WATCHPACK_POLLING only reaches
// Watchpack, not Turbopack. `--webpack` pairs with polling, so it is the option that actually avoids it.
process.env.WATCHPACK_POLLING = "true";

const child = await import("node:child_process").then(({ spawn }) => spawn("npm", ["run", "start:turbo-safe"], { cwd: root, stdio: "inherit", env: process.env }));
const forward = signal => child.kill(signal);
process.on("SIGINT", () => forward("SIGINT"));
process.on("SIGTERM", () => forward("SIGTERM"));
child.on("exit", code => process.exit(code ?? 0));