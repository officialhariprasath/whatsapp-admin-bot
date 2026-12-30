// Installs the message monitor's own packages during `npm install`.
// A failure here must never block a BillMaster build.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const dir = path.join(__dirname, "..", "message-monitor");
if (process.env.MONITOR_AUTOSTART === "0" || !fs.existsSync(path.join(dir, "package.json"))) process.exit(0);

const args = [fs.existsSync(path.join(dir, "package-lock.json")) ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund"];
const npmCli = process.env.npm_execpath;
const result = npmCli && npmCli.endsWith(".js")
  ? spawnSync(process.execPath, [npmCli, ...args], { cwd: dir, stdio: "inherit" })
  : spawnSync(`npm ${args.join(" ")}`, { cwd: dir, stdio: "inherit", shell: true });

if (result.status !== 0) console.warn("Message monitor packages could not be installed. BillMaster will run without it.");
