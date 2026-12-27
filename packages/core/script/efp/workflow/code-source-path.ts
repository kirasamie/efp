const sourceExtension = /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|json|md|txt|py|rs|go|java|kt|sql)$/i
const privatePath = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|fixtures?|migrations?|credentials?|secrets?)(?:\/|\.|$)/i
const executableConfig = /(?:^|\/)(?:package\.json|(?:ts|js)config(?:\.[^/]+)?\.json|(?:[^/]*\.)?config\.[^/]+|[^/]*lock\.[^/]+|(?:agents|claude|skill)\.md)$/i
const newConfig = /(?:\.json|(?:^|\/)(?:settings|setup|conftest|manage|vite|webpack|rollup|jest|vitest|babel)(?:\.[^/]+)?)$/i
const windowsReserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i

/** Restricts edits to source files with unambiguous relative paths on Windows and POSIX. */
export function isCodeSourcePath(path: string) {
  return path.length <= 240 &&
    path.split("/").every((part) =>
      /^[a-z0-9_(\[][a-z0-9_().@\[\] -]*$/i.test(part) &&
      !part.endsWith(".") && !part.endsWith(" ") && !windowsReserved.test(part),
    ) &&
    sourceExtension.test(path) && !privatePath.test(path) && !executableConfig.test(path)
}

/** A new module must not introduce executable project configuration or JSON manifests. */
export function isNewCodeSourcePath(path: string) {
  return isCodeSourcePath(path) && !newConfig.test(path)
}
