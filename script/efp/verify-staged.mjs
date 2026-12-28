import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { posix } from "node:path"
import ts from "typescript"

// Run from the trusted installation. Never import code, project settings or plugins from the candidate checkout.
const git = (...args) => execFileSync("git", ["--no-pager", "--no-replace-objects", ...args], {
  encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "ignore"],
})

/** In Bun tests a syntax-only transform accepts an unbound expect(). Resolve names in this file alone. */
function checkTestBindings(path, text) {
  if (!text.includes("bun:test")) return
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true)
  if (!source.statements.some((node) => ts.isImportDeclaration(node) && node.moduleSpecifier.text === "bun:test")) return
  // Never delegate file reads to a normal compiler host, even for reference directives.
  const host = {
    getSourceFile: (name) => name === path ? source : undefined,
    fileExists: (name) => name === path,
    readFile: (name) => name === path ? text : undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    getDefaultLibFileName: () => "lib.d.ts",
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => { throw new Error("Unexpected emit") },
  }
  const program = ts.createProgram([path], {
    noLib: true, noResolve: true, noEmit: true, types: [], allowJs: true, checkJs: true,
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve,
  }, host)
  if (program.getSourceFile(path) !== source) throw new Error("Missing test source")
  const helpers = new Set(["test", "it", "describe", "expect", "beforeEach", "afterEach", "beforeAll", "afterAll"])
  for (const diagnostic of program.getSemanticDiagnostics(source)) {
    if (diagnostic.start === undefined || ![2304, 2552, 2582, 2593, 1361, 1362].includes(diagnostic.code)) continue
    const name = text.slice(diagnostic.start, diagnostic.start + diagnostic.length)
    if (!helpers.has(name)) continue
    console.error("Missing runtime binding in Bun test:", name)
    process.exitCode = 1
  }
}

/** Check relative imports against the other staged modules without reading config, dependencies or plug-ins. */
function checkModuleBindings(modules) {
  if (modules.size < 2) return
  const host = {
    getSourceFile: (name) => modules.get(name),
    fileExists: (name) => modules.has(name),
    readFile: (name) => modules.get(name)?.text,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    getDefaultLibFileName: () => "lib.d.ts",
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => { throw new Error("Unexpected emit") },
    resolveModuleNames: (names, origin) => names.map((specifier) => {
      if (!/^\.\.?\//.test(specifier)) return
      const path = posix.resolve(posix.dirname(origin), specifier)
      const stem = path.replace(/\.jsx?$/, "")
      const resolvedFileName = [path, stem + ".ts", stem + ".tsx", stem + "/index.ts", stem + "/index.tsx"]
        .find((candidate) => modules.has(candidate))
      return resolvedFileName ? { resolvedFileName, isExternalLibraryImport: false } : undefined
    }),
  }
  const program = ts.createProgram([...modules.keys()], {
    noLib: true, noEmit: true, types: [], module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve, allowSyntheticDefaultImports: false,
  }, host)
  const brokenImports = new Set([1192, 2305, 2306, 2459, 2613, 2614, 2724])
  for (const source of modules.values()) {
    for (const error of program.getSemanticDiagnostics(source)) {
      if (!brokenImports.has(error.code)) continue
      console.error("Incompatible staged imports TS" + error.code)
      process.exitCode = 1
    }
  }
}

/** Check only actual staged blobs, without evaluating the edited files or following links. */
function verify() {
  const paths = git("diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--").split("\0").filter(Boolean)
  if (paths.length < 1 || paths.length > 12) throw new Error("Unexpected patch scope")
  const modules = new Map()
  for (const path of paths) {
    if (!/\.(?:[cm]?[tj]sx?|json|css)$/i.test(path)) throw new Error("No parser configured")
    const text = git("show", "--no-ext-diff", "--no-textconv", ":" + path)
    if (/\.css$/i.test(path)) {
      // Resolve the app's locked Vite parser from this installation. No plugins or candidate configuration.
      const app = createRequire(new URL("../../packages/app/package.json", import.meta.url))
      const vite = createRequire(app.resolve("vite"))
      vite("postcss").parse(text, { from: undefined })
      continue
    }
    if (/\.json$/i.test(path)) {
      JSON.parse(text)
      continue
    }
    if (/\.tsx?$/i.test(path)) {
      const name = "/" + path
      modules.set(name, ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, true))
    }
    checkTestBindings(path, text)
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
  checkModuleBindings(modules)
  if (!process.exitCode) console.log("Parsed staged files:", paths.length)
}

try {
  verify()
} catch {
  console.error("Cannot verify this patch. Configure project checks in EFP_WORKFLOW_TEST_COMMANDS_JSON.")
  process.exitCode = 1
}
