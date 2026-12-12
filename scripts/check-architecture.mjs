import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { isBuiltin } from "node:module"

const files = fs
  .globSync("{app,features,providers,hooks,lib,components,server,shared}/**/*.{ts,tsx}", {
    exclude: ["**/.venv/**", "**/__tests__/**"],
  })
  .map((f) => f.replaceAll("\\", "/"))
const modules = new Map(files.map((f) => [f.replace(/\.tsx?$/, ""), f]))
const featureExports = JSON.parse(fs.readFileSync("features/public-modules.json", "utf8"))
const graph = new Map()
const errors = new Set()
for (const file of files) {
  const edges = []
  graph.set(file, edges)
  const ast = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  function visit(node) {
    const dynamic =
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")
    const spec = dynamic
      ? node.arguments[0]
      : ts.isImportTypeNode(node)
        ? node.argument.literal
        : node.moduleSpecifier
    if (spec && ts.isStringLiteral(spec)) {
      const id = spec.text
      const clause = node.importClause
      const named = clause?.namedBindings
      const types =
        ts.isImportTypeNode(node) ||
        node.isTypeOnly ||
        clause?.isTypeOnly ||
        (!clause?.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length &&
          named.elements.every((e) => e.isTypeOnly))
      const local = id.startsWith("@/")
        ? id.slice(2)
        : id.startsWith(".")
          ? path.posix.join(path.posix.dirname(file), id)
          : null
      const target = modules.get(local) ?? modules.get(local + "/index")
      if (target?.startsWith("features/")) {
        const [, feature, ...rest] = target.replace(/\.tsx?$/, "").split("/")
        if (
          !file.startsWith("features/" + feature + "/") &&
          !featureExports[feature]?.includes(rest.join("/"))
        )
          errors.add(file + " imports private module " + id)
      }
      const client = /^(components|features|providers|hooks|lib)\//.test(file)
      const backend = /^(server|app\/api)\//.test(file)
      if (
        (client && (isBuiltin(id) || /^(server|app)\//.test(local))) ||
        (backend && /^(components|features|providers|hooks)\//.test(local)) ||
        (file.startsWith("shared/") &&
          (isBuiltin(id) || /^(react|next)(\/|$)/.test(id) || (local && !local.startsWith("shared/")))) ||
        (file.startsWith("components/") && local?.startsWith("features/")) ||
        (file.startsWith("server/db/") &&
          local &&
          /^(server|app)\//.test(local) &&
          !local.startsWith("server/db/")) ||
        (file.startsWith("server/db/") && (local === "server/db" || local === "server/db/index")) ||
        (!file.startsWith("server/db/") && local?.startsWith("server/db/") && local !== "server/db/index")
      )
        errors.add(file + " cannot import " + id)
      if (target && !types && !dynamic) edges.push(target)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
}
const visited = new Set()
function traverse(file, parents) {
  if (parents.includes(file)) {
    errors.add("Runtime cycle: " + [...parents.slice(parents.indexOf(file)), file].join(" -> "))
    return
  }
  if (visited.has(file)) return
  visited.add(file)
  for (const dep of graph.get(file)) traverse(dep, [...parents, file])
}
for (const file of files) traverse(file, [])
for (const message of errors) console.error(message)
if (errors.size) process.exitCode = 1
else console.log("Checked module boundaries and static runtime cycles in " + files.length + " files.")
