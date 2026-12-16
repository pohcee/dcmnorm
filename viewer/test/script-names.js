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

// ["a", "b"] -> its texts; null for anything else
function textsOf(node) {
  if (!node || node.type !== "ArrayExpression") return null;
  return node.elements.every((e) => e && typeof e.value === "string") ? node.elements.map((e) => e.value) : null;
}

/**
 * @returns {{ free: string[], shared: string[], byString: {name: string, on: string}[] }}
 *   free      identifiers that nothing in the file declares
 *   shared    the names read as DV.name, or taken out of DV by destructuring
 *   byString  the names looked up by text in DV or on the window, and the DV* ones read as window.name; `on` says which
 * Throws for a read of DV whose name can't be told from the source, and for DV under another name.
 */
function scriptNames(code, file) {
  const ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "script", ranges: true, locations: true });
  const scopes = eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType: "script" });
  const free = new Set(scopes.globalScope.through.map((ref) => ref.identifier.name));
  const resolved = new Map(scopes.scopes.flatMap((s) => s.references).map((ref) => [ref.identifier, ref.resolved]));
  const shared = new Set();
  const byString = [];
  const lookups = new Map(); // a function's name -> { index of the parameter that is the name, on }
  const fail = (node, what) => {
    throw new Error(`${file}:${node.loc.start.line}: ${what}`);
  };
  const parentsOf = new Map();
  walk(ast, (node, parents) => parentsOf.set(node, parents));
  const parentOf = (node, up = 1) => parentsOf.get(node).at(-up);

  // The texts `node`, the name of a read, can be; null when it is a parameter of a named function (then in `lookups`).
  function namesOf(node, on) {
    if (node.type === "Literal") return [String(node.value)];
    if (node.type === "TemplateLiteral" && !node.expressions.length) return [node.quasis[0].value.cooked];
    const variable = node.type === "Identifier" && resolved.get(node);
    const def = variable && variable.defs.length === 1 && variable.defs[0];
    if (def && def.type === "Variable" && def.parent.kind === "const") {
      const loop = parentOf(def.parent);
      if (loop.type === "ForOfStatement" && loop.left === def.parent) return textsOf(loop.right) || undefined;
      if (def.node.init && typeof def.node.init.value === "string") return [def.node.init.value];
    }
    if (def && def.type === "Parameter") {
      const fn = def.node;
      const call = parentOf(fn);
      if (call.type === "CallExpression" && call.callee.type === "MemberExpression" && call.arguments[0] === fn) {
        return (def.index === 0 && textsOf(call.callee.object)) || undefined;
      }
      const name = nameOf(fn, call);
      if (name && fn.params[def.index] === def.name) {
        lookups.set(name, { index: def.index, on });
        return null;
      }
    }
    return undefined;
  }

  function pattern(node) {
    for (const property of node.properties) {
      if (property.type === "RestElement" || property.computed) fail(property, "what is taken out of DV is not named");
      shared.add(property.key.name || String(property.key.value));
    }
  }

  walk(ast, (node) => {
    if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
      const [left, right] = node.type === "VariableDeclarator" ? [node.id, node.init] : [node.left, node.right];
      if (!right || globalObject(right) !== "DV") return;
      if (left.type === "ObjectPattern") pattern(left);
      else if (left.name !== "DV") fail(node, "DV under another name");
      return;
    }
    if (node.type !== "MemberExpression") return;
    const on = globalObject(node.object) === "DV" ? "DV" : globalObject(node.object) && "window";
    if (!on) return;
    const parent = parentOf(node);
    if (parent.type === "AssignmentExpression" && parent.left === node) return;
    if (node.computed) {
      const names = namesOf(node.property, on);
      if (names === undefined && on === "DV") fail(node, "the name read from DV can't be told from the source");
      for (const name of names || []) byString.push({ name, on });
    } else if (on === "DV") shared.add(node.property.name);
    else if (/^DV./.test(node.property.name)) byString.push({ name: node.property.name, on });
  });
  walk(ast, (node) => {
    const lookup = node.type === "CallExpression" && node.callee.type === "Identifier" && lookups.get(node.callee.name);
    if (!lookup) return;
    const arg = node.arguments[lookup.index];
    if (!arg || arg.type !== "Literal") fail(node, `the name ${node.callee.name} looks up is not a plain string`);
    byString.push({ name: arg.value, on: lookup.on });
  });
  return { free: [...free], shared: [...shared], byString };
}

module.exports = { scriptNames };
