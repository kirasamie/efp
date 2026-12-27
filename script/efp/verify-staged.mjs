import { execFileSync } from "node:child_process"
import ts from "typescript"

// Run from the trusted installation. Never import code, project settings or plugins from the candidate checkout.
const git = (...args) => execFileSync("git", ["--no-pager", "--no-replace-objects", ...args], {
  encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "ignore"],
})

/** Check only actual staged blobs, without evaluating the edited files or following links. */
function verify() {
  const paths = git("diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--").split("\0").filter(Boolean)
  if (paths.length < 1 || paths.length > 3) throw new Error("Unexpected patch scope")
  for (const path of paths) {
    if (!/\.(?:[cm]?[tj]sx?|json)$/i.test(path)) throw new Error("No parser configured")
    const text = git("show", "--no-ext-diff", "--no-textconv", ":" + path)
    if (path.endsWith(".json")) {
      JSON.parse(text)
      continue
    }
    const result = ts.transpileModule(text, {
      fileName: path, reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
    })
    for (const error of result.diagnostics ?? []) {
      if (error.category !== ts.DiagnosticCategory.Error) continue
      console.error("Syntax error TS" + error.code)
      process.exitCode = 1
    }
  }
  if (!process.exitCode) console.log("Parsed staged files:", paths.length)
}

try {
  verify()
} catch {
  console.error("Cannot verify this patch. Configure project checks in EFP_WORKFLOW_TEST_COMMANDS_JSON.")
  process.exitCode = 1
}
