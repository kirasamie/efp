import { execFile, spawn, type ChildProcess } from "node:child_process"

import { join } from "node:path"
import type { CodeVerificationCommand } from "./code-verification-config"
import { maxCodeVerificationOutputBytes } from "./code-receipt"

/** Runs with a small platform environment and disables inherited or repository Git hooks. */
function commandEnvironment() {
  const platform = /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|lang|lc_all)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => platform.test(name)))
  return {
    ...env,
    CI: "1",
    NO_COLOR: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
  }
}

/** Stops a process group on POSIX and asks Windows to terminate the process tree. */
async function killTree(child: ChildProcess) {
  const pid = child.pid
  if (!pid) return

  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
    if (systemRoot) {
      await new Promise<void>((done) => {
        execFile(join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
          encoding: "utf8", windowsHide: true, timeout: 2_000, maxBuffer: 8_192,
        }, () => done())
      })
    }
  } else {
    try { process.kill(-pid, "SIGKILL") } catch { /* The process group may already have exited. */ }
  }

  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
}

/** Suppresses a complete captured output if it contains a known credential or token marker. */
export function redactCodeVerificationOutput(output: string, secrets: readonly string[]) {
  const known = secrets.some((secret) => secret.length > 0 && output.includes(secret))
  const credentials = /-----BEGIN [^\r\n]*PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk-(?:proj-)?)[a-zA-Z0-9_-]{16,}|\bAKIA[A-Z0-9]{16}\b|\b(?:Bearer|Basic)\s+\S+|\b(?:[\w-]*(?:api[_-]?key|token|password|secret|credential)[\w-]*)\s*[:=]\s*\S+|:\/\/[^:\s]+:[^@\s]+@/i
  return known || credentials.test(output) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(output)
    ? "[Вывод скрыт: возможные учётные данные]"
    : output
}

/** Captures bounded output from one direct subprocess and cleans up on cancellation before resolving. */
export function runCodeVerificationCommand(
  input: CodeVerificationCommand,
  directory: string,
  signal: AbortSignal,
  secrets: readonly string[],
): Promise<{ outcome: "exited" | "unavailable" | "aborted"; exitCode?: number; output?: string }> {
  if (signal.aborted) return Promise.resolve({ outcome: "aborted" })

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(input.command, [...input.args], {
        cwd: directory, env: commandEnvironment(), shell: false,
        detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      })
    } catch {
      resolve({ outcome: "unavailable" })
      return
    }
    let total = 0
    let limitExceeded = false
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let finished = false
    let stopping = false

    /** Drains both streams while retaining only a complete bounded capture. */
    const collect = (channel: Buffer[], chunk: Buffer) => {
      if (limitExceeded) return
      total += chunk.byteLength
      limitExceeded = total > maxCodeVerificationOutputBytes
      if (limitExceeded) {
        stdout.length = 0
        stderr.length = 0
        return
      }
      channel.push(chunk)
    }
    /** Closes the subprocess observation exactly once. */
    const done = (outcome: "exited" | "unavailable" | "aborted", exitCode?: number) => {
      if (finished) return
      finished = true
      signal.removeEventListener("abort", stop)
      const output = limitExceeded
        ? "[Вывод скрыт: превышен лимит]"
        : redactCodeVerificationOutput(
            [Buffer.concat(stdout).toString("utf8"), Buffer.concat(stderr).toString("utf8")].filter(Boolean).join("\n"),
            secrets,
          )
      resolve({ outcome, ...(exitCode === undefined ? {} : { exitCode }), ...(output ? { output } : {}) })
    }
    /** Waits for the supported process-tree cleanup before the worker releases its claim. */
    const stop = () => {
      if (finished || stopping) return
      stopping = true
      void killTree(child).catch(() => undefined).finally(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        done("aborted")
      })
    }
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk))
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk))
    child.once("error", () => { if (!stopping) done("unavailable") })
    child.once("close", (code) => {
      if (!stopping) done("exited", code ?? undefined)
    })
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
  })
}
