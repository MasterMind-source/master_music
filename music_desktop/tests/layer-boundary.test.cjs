const assert = require("node:assert/strict");
const { readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const repository = path.resolve(__dirname, "../..");
const publicEntries = new Map([
  ["music_agent_core", new Set(["index", "types"])],
  ["music_integration", new Set(["index", "mcp", "sounds", "transport", "types"])],
  ["music_engine", new Set()],
]);

test("desktop source imports other layers only through their public entries", () => {
  const sources = path.join(repository, "music_desktop/src");
  const violations = [];
  for (const name of readdirSync(sources, { recursive: true }).sort()) {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(name)) continue;
    const file = path.join(sources, name);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node) {
      let specifier;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        specifier = node.moduleSpecifier;
      } else if (ts.isExternalModuleReference(node)) {
        specifier = node.expression;
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        specifier = node.argument.literal;
      } else if (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
           node.expression.getText(source) === "require" || node.expression.getText(source) === "require.resolve")) {
        specifier = node.arguments[0];
      }
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const imported = specifier.text.replace(/[?#].*$/, "");
        const target = imported.startsWith(".") || path.isAbsolute(imported)
          ? path.relative(repository, path.resolve(path.dirname(file), imported))
          : imported;
        const [layer, ...segments] = target.split(/[/\\]/);
        const entries = publicEntries.get(layer === "music-integration" ? "music_integration"
          : layer === "music-agent-core" ? "music_agent_core" : layer);
        if (entries && segments.length && !entries.has(segments.join("/").replace(/\.(?:[cm]?[jt]s)$/, ""))) {
          const { line } = source.getLineAndCharacterOfPosition(specifier.getStart(source));
          violations.push(`${name}:${line + 1} imports ${specifier.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(violations, []);
});
