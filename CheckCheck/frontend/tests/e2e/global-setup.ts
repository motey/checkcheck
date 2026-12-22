import { execSync } from "child_process";
import { spawn } from "child_process";
import { writeFile } from "fs/promises";
import { existsSync } from "fs";
import { resolve } from "path";

// Paths resolved relative to this file (CheckCheck/frontend/tests/e2e/)
const FRONTEND_ROOT = resolve(import.meta.dirname, "../..");
const BACKEND_DIR = resolve(FRONTEND_ROOT, "../backend");
const VENV_PYTHON = resolve(BACKEND_DIR, ".venv/bin/python");
const SERVER_SCRIPT = resolve(BACKEND_DIR, "e2e/start_e2e_server.py");
const PID_FILE = resolve(import.meta.dirname, ".e2e-server.pid");
const E2E_BACKEND_PORT = 8182;
const FRONTEND_OUT = resolve(FRONTEND_ROOT, ".output/public");

function killPortIfBusy(port: number): void {
  try {
    execSync(`fuser -k ${port}/tcp`, { stdio: "ignore" });
    execSync("sleep 0.5");
  } catch {
    // No process was using the port — that's fine
  }
}

export default async function globalSetup(): Promise<void> {
  if (!existsSync(VENV_PYTHON)) {
    throw new Error(
      `Backend venv not found at ${VENV_PYTHON}.\n` +
        `Run: source build_server_dev_env.sh  (from the repo root)`
    );
  }

  // Build the static frontend so the backend can serve it.
  // In UI mode, skip the build if the output already exists (saves 2-3 min on
  // subsequent runs).  Headless runs always rebuild to pick up source changes.
  // Force a rebuild in UI mode with:  FORCE_BUILD=1 ./run_e2e_tests.sh --ui
  const isUIMode = process.argv.includes("--ui");
  const needsBuild =
    !isUIMode || !existsSync(FRONTEND_OUT) || process.env.FORCE_BUILD === "1";
  if (needsBuild) {
    console.log("▶  Building frontend (nuxt generate) …");
    execSync("bunx nuxt generate", {
      cwd: FRONTEND_ROOT,
      stdio: "inherit",
    });
    console.log("✔  Frontend built");
  } else {
    console.log("✔  Frontend already built, skipping nuxt generate");
  }

  killPortIfBusy(E2E_BACKEND_PORT);

  console.log("▶  Starting E2E backend server …");

  const proc = spawn(VENV_PYTHON, [SERVER_SCRIPT], {
    cwd: BACKEND_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  proc.stderr!.on("data", (d: Buffer) => process.stderr.write(d));

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("E2E backend did not become ready within 60 s")),
      60_000
    );

    proc.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("READY")) {
        clearTimeout(timeout);
        resolve();
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on("exit", (code) => {
      clearTimeout(timeout);
      if (code !== null && code !== 0) {
        reject(new Error(`Backend exited unexpectedly with code ${code}`));
      }
    });
  });

  await writeFile(PID_FILE, String(proc.pid));
  console.log(`✔  E2E backend ready on port ${E2E_BACKEND_PORT} (pid ${proc.pid})`);
}
