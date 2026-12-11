import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import ts from "@typescript/typescript6";

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some((m) => m.kind === kind));
}

/**
 * Extract named and default export identifiers from a JS module using the TS AST.
 */
export function extractJsExports(filePath, sourceText) {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const exports = new Set();

  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      exports.add("default");
      continue;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exports.add(el.name.text);
      }
      continue;
    }
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
      exports.add("default");
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exports.add(decl.name.text);
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      exports.add(stmt.name.text);
    }
  }

  return exports;
}

/**
 * Extract runtime value export identifiers from a `.d.ts` declaration file.
 * Type-only exports (`export interface`, `export type`, `export type { ... }`) are ignored.
 */
export function extractDtsValueExports(filePath, sourceText) {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const exports = new Set();

  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      exports.add("default");
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) exports.add(el.name.text);
        }
      }
      continue;
    }
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
    if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
      exports.add("default");
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exports.add(decl.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      exports.add(stmt.name.text);
    }
  }

  return exports;
}

const INTERNAL_FILES = new Set(["bindings.js"]);

/**
 * Verify that `bindings/package.json` exports, JS wrappers, and `.d.ts` declarations
 * stay synchronized.
 */
export function checkBindingsExports(bindingsDir) {
  const violations = [];
  const pkgPath = path.join(bindingsDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const declaredFiles = new Set();

  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (typeof target !== "object" || target === null || !target.import || !target.types) {
      violations.push(`bindings/package.json: export "${subpath}" must declare both "import" and "types"`);
      continue;
    }
    const jsPath = path.join(bindingsDir, target.import);
    const dtsPath = path.join(bindingsDir, target.types);
    declaredFiles.add(path.resolve(jsPath));
    declaredFiles.add(path.resolve(dtsPath));

    if (!fs.existsSync(jsPath)) {
      violations.push(`bindings/package.json: export "${subpath}" missing JS wrapper ${target.import}`);
      continue;
    }
    if (!fs.existsSync(dtsPath)) {
      violations.push(`bindings/package.json: export "${subpath}" missing declaration ${target.types}`);
      continue;
    }

    const jsExports = extractJsExports(jsPath, fs.readFileSync(jsPath, "utf8"));
    const dtsExports = extractDtsValueExports(dtsPath, fs.readFileSync(dtsPath, "utf8"));

    if (subpath === ".") {
      // Root entry re-exports the native addon object as default while declaring shared classes in index.d.ts
      if (!jsExports.has("default")) {
        violations.push(`${target.import}: root bindings entry must have a default export`);
      }
      if (!dtsExports.has("default")) {
        violations.push(`${target.types}: root bindings declaration must have a default export`);
      }
      continue;
    }

    for (const name of jsExports) {
      if (!dtsExports.has(name)) {
        violations.push(`${target.types}: missing declaration for JS export "${name}" from ${target.import}`);
      }
    }
    for (const name of dtsExports) {
      if (!jsExports.has(name)) {
        violations.push(`${target.import}: missing runtime export "${name}" declared in ${target.types}`);
      }
    }
  }

  const srcDir = path.join(bindingsDir, "src");
  for (const entry of fs.readdirSync(srcDir, {withFileTypes: true})) {
    if (!entry.isFile() || INTERNAL_FILES.has(entry.name)) continue;
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".d.ts")) continue;
    const fullPath = path.resolve(srcDir, entry.name);
    if (!declaredFiles.has(fullPath)) {
      violations.push(`bindings/src/${entry.name}: not wired into bindings/package.json "exports"`);
    }
  }

  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const bindingsDir = path.resolve(process.cwd(), "bindings");
  const violations = checkBindingsExports(bindingsDir);
  if (violations.length > 0) {
    for (const v of violations) console.error(v);
    console.error(`\nFound ${violations.length} native binding export sync violation(s).`);
    process.exit(1);
  }
}
