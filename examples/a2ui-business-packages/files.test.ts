import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function run(args: string[], cwd: string) {
  const [command, ...argv] = args
  const result = spawnSync(command, argv, { cwd })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.toString())
  return result.stdout
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

test("both external projects start clean and account for every authored file", () => {
  const temporary = mkdtempSync(join(tmpdir(), "opencode-package-files-"))
  const output = join(temporary, "projects")
  const common = ["partner/lookup.action.yaml", "partner/lookup.subagent.yaml", "partner/lookup.ts"]
  try {
    run([process.execPath, join(import.meta.dir, "prepare.ts"), output], temporary)
    const manifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"))
    const provider = join(import.meta.dir, "../flight-booking")
    const providerFiles = [
      "provider/booking-mcp.ts",
      ...readdirSync(join(provider, "extension"), { recursive: true, withFileTypes: true })
        .filter((file) => file.isFile())
        .map((file) => "provider/" + join(file.parentPath, file.name)
          .slice(join(provider, "extension").length + 1).replaceAll("\\", "/")),
    ].sort()
    const baselineFiles = ["opencode.json", ...providerFiles]
    const seven = [
      ...common,
      "partner/main.agent.yaml",
      "partner/uiWidgets/partnerReceipt/partnerReceipt.json",
      "partner/uiWidgets/partnerReceipt/schema.json",
    ]
    for (const [name, added] of [["four", common], ["seven", seven]] as const) {
      const project = join(output, name)
      const git = (...args: string[]) => run(["git", ...args], project)
      const status = [" M opencode.json", ...added.map((file) => "?? " + file)]
      expect(git("status", "--porcelain=v1", "-uall").toString()).toBe(status.join("\n") + "\n")
      expect(git("ls-tree", "-r", "--name-only", "HEAD").toString().trim().split("\n")).toEqual(baselineFiles)
      const baselineHashes = Object.fromEntries(
        baselineFiles.map((file) => [file, sha256(git("show", "HEAD:" + file))]),
      )
      expect(manifest[name]).toEqual({
        baseline: { commit: git("rev-parse", "HEAD").toString().trim(), status: [], hashes: baselineHashes },
        modified: ["opencode.json"],
        added: [...added],
        untracked: [...added],
        deleted: [],
      })
      for (const file of providerFiles) {
        const digest = sha256(readFileSync(join(project, file)))
        expect(digest).toBe(baselineHashes[file])
        if (file !== "provider/booking-mcp.ts") {
          expect(digest).toBe(sha256(readFileSync(join(provider, "extension", file.slice("provider/".length)))))
        }
      }
      expect(sha256(readFileSync(join(project, "opencode.json")))).not.toBe(baselineHashes["opencode.json"])
    }
    expect(manifest.four.baseline.hashes).toEqual(manifest.seven.baseline.hashes)
    for (const file of ["package.json", "bun.lock"]) {
      expect(readFileSync(join(output, file))).toEqual(readFileSync(join(import.meta.dir, file)))
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}, 30_000)
