import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const destination = process.argv[2]
if (!destination) throw new Error("Usage: bun prepare.ts <new directory>")
const output = resolve(destination)
const provider = join(import.meta.dir, "../flight-booking")
const providerConfig = await Bun.file(join(provider, "opencode.json")).json()
const baselineConfig = {
  ...providerConfig,
  plugins: ["./provider"],
  default_agent: "partner-host",
  agents: { ...providerConfig.agents, "partner-host": { mode: "primary" } },
  mcp: {
    servers: {
      ticketdesk: {
        ...providerConfig.mcp.servers.ticketdesk,
        command: ["bun", "run", "provider/booking-mcp.ts"],
      },
    },
  },
}

const originalMcp = readFileSync(join(provider, "booking-mcp.ts"), "utf8")
const inbound = 'server.setRequestHandler("tools/call", async ({ params }) => {'
if (!originalMcp.includes(inbound)) throw new Error("Provider tools/call handler was not found")
const newline = originalMcp.includes("\r\n") ? "\r\n" : "\n"
const instrumentedMcp =
  'import { appendFileSync } from "node:fs"' + newline +
  originalMcp.replace(inbound, [
    inbound,
    "  const logPath = process.env.PARTNER_PROVIDER_LOG",
    '  if (logPath) appendFileSync(logPath, JSON.stringify({ method: "tools/call", params }) + "\\n")',
  ].join(newline))

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n")
}

mkdirSync(output)
for (const file of ["package.json", "bun.lock"]) copyFileSync(join(import.meta.dir, file), join(output, file))

function prepare(name: "four" | "seven") {
  const project = join(output, name)
  mkdirSync(project)
  cpSync(join(provider, "extension"), join(project, "provider"), { recursive: true })
  writeFileSync(join(project, "provider/booking-mcp.ts"), instrumentedMcp)
  writeJson(join(project, "opencode.json"), baselineConfig)

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: project, encoding: "utf8" }).trimEnd()
  const status = () => git("status", "--porcelain=v1", "-uall").split("\n").filter(Boolean)
  git("init", "-q")
  git("add", "--", "opencode.json", "provider")
  git("-c", "user.name=OpenCode Example", "-c", "user.email=example@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=.git/disabled-hooks",
    "commit", "-qm", "Record clean package example baseline")
  const baselineStatus = status()
  if (baselineStatus.length) throw new Error(name + " baseline is dirty: " + baselineStatus.join(", "))
  const baseline = {
    commit: git("rev-parse", "HEAD"),
    status: baselineStatus,
    hashes: Object.fromEntries(git("ls-files").split("\n").map((file) => [
      file, createHash("sha256").update(readFileSync(join(project, file))).digest("hex"),
    ])),
  }

  const partnerHost = {
    mode: "primary",
    ...(name === "seven" ? { main_agent: "partner-main" } : {}),
    subagents: { "partner.lookup": "v1" },
  }
  writeJson(join(project, "opencode.json"), {
    ...baselineConfig,
    plugins: [...baselineConfig.plugins, "./partner"],
    agents: {
      ...baselineConfig.agents,
      "partner-host": partnerHost,
      ...(name === "seven" ? { "partner-host-alt": partnerHost } : {}),
    },
    permissions: [...baselineConfig.permissions, { action: "partner_find_booking", resource: "*", effect: "allow" }],
  })
  const partner = join(project, "partner")
  cpSync(join(import.meta.dir, "common/partner"), partner, { recursive: true })
  if (name === "seven") cpSync(join(import.meta.dir, "seven/partner"), partner, { recursive: true })
  const action = join(partner, "lookup.action.yaml")
  writeFileSync(action, readFileSync(action, "utf8") + readFileSync(join(import.meta.dir, name, "lookup.renderer.yaml"), "utf8"))

  const changes = status()
  const paths = (code: string) => changes.filter((entry) => entry.slice(0, 2).includes(code)).map((entry) => entry.slice(3))
  return {
    baseline,
    modified: paths("M"),
    added: [...paths("A"), ...paths("?")].sort(),
    untracked: paths("?"),
    deleted: paths("D"),
  }
}

const manifest = { four: prepare("four"), seven: prepare("seven") }
writeJson(join(output, "manifest.json"), manifest)
console.log(join(output, "manifest.json"))
