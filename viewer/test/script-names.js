// What a classic script of the viewer takes from outside itself, read from its source. test/ui/names.spec.js checks
// that each name is there in a running viewer.
const acorn = require("acorn");
const eslintScope = require("eslint-scope");

const GLOBAL_OBJECTS = new Set(["DV", "root", "window", "globalThis", "self"]);

function walk(node, visit, parents = []) {
  visit(node, parents);
  const inner = [...parents, node];
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) value.forEach((v) => v && typeof v.type === "string" && walk(v, visit, inner));
    else if (value && typeof value.type === "string") walk(value, visit, inner);
  }
}

const isFunction = (node) => /Function/.test(node.type);
// const f = (name) => ..., function f(name) {...}: "f"
function nameOf(fn, parent) {
  if (fn.id) return fn.id.name;
  return parent && parent.type === "VariableDeclarator" && parent.id.type === "Identifier" ? parent.id.name : null;
}
// DV, root, globalThis, globalThis.DV: the object a name is looked up in
function globalObject(node) {
  if (node.type === "Identifier") return GLOBAL_OBJECTS.has(node.name) ? node.name : null;
  const isDV = node.type === "MemberExpression" && !node.computed && node.property.name === "DV";
  return isDV && globalObject(node.object) ? "DV" : null;
}

/**
 * @returns {{ free: string[], shared: string[], byString: {name: string, on: string}[] }}
 *   free      identifiers that nothing in the file declares
 *   shared    the names read as DV.name
 *   byString  the names given as text to a function that looks them up in DV or on the window; `on` says which
 */
function scriptNames(code, file) {
  const ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "script", ranges: true, locations: true });
  const scopes = eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType: "script" });
  const free = new Set(scopes.globalScope.through.map((ref) => ref.identifier.name));
  const shared = new Set();
  const lookups = new Map(); // a function's name -> { index of the parameter that is the name, on }
  walk(ast, (node, parents) => {
    if (node.type !== "MemberExpression") return;
    const on = globalObject(node.object);
    if (!on) return;
    if (!node.computed) {
      const parent = parents[parents.length - 1];
      const written = parent.type === "AssignmentExpression" && parent.left === node;
      if (on === "DV" && !written) shared.add(node.property.name);
      return;
    }
    if (node.property.type !== "Identifier") return;
    for (let i = parents.length - 1; i >= 0; i--) {
      if (!isFunction(parents[i])) continue;
      const index = parents[i].params.findIndex((p) => p.name === node.property.name);
      if (index < 0) continue;
      const name = nameOf(parents[i], parents[i - 1]);
      if (name) lookups.set(name, { index, on: on === "DV" ? "DV" : "window" });
      return;
    }
  });
  const byString = [];
  walk(ast, (node) => {
    const lookup = node.type === "CallExpression" && node.callee.type === "Identifier" && lookups.get(node.callee.name);
    if (!lookup) return;
    const arg = node.arguments[lookup.index];
    if (!arg || arg.type !== "Literal") {
      throw new Error(`${file}:${node.loc.start.line}: the name ${node.callee.name} looks up is not a plain string`);
    }
    byString.push({ name: arg.value, on: lookup.on });
  });
  return { free: [...free], shared: [...shared], byString };
}

module.exports = { scriptNames };
