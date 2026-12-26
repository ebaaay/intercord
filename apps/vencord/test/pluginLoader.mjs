import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";

const compiled = new Map();

function compile(file, names) {
    const key = file + ":" + names;
    if (!compiled.has(key)) {
        const source = readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
        // Tests may also reach top-level functions that the plugin keeps private.
        const hidden = names.split(",").map(name => name.trim()).filter(name =>
            name && !new RegExp("^export (async )?(function|const|class) " + name + "\\b", "m").test(source));
        compiled.set(key, ts.transpileModule(source + (hidden.length ? "\nexport { " + hidden.join(", ") + " };" : ""), {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
        }).outputText);
    }
    return compiled.get(key);
}

function pluginFile(name) {
    for (const extension of [".tsx", ".ts"]) {
        try {
            readFileSync(new URL("../plugin/" + name + extension, import.meta.url));
            return name + extension;
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
    throw new Error("Unknown plugin module: " + name);
}

// Loads any plugin module by file name with a stubbed Discord. `host` stands in
// for every Vencord module and for any plugin export with the same name. Other
// plugin exports come from the real file, loaded on first use, so a new view
// file needs no change here. `modules` replaces whole modules by specifier.
export function createLoader({ host, globals, modules = {} }) {
    const context = createContext(globals);
    const loaded = new Map();

    function evaluate(file, names, exports) {
        runInContext("(function (exports, require) {" + compile(file, names) + "\n})", context, { filename: file })(exports, resolve);
        return exports;
    }
    function real(name) {
        if (!loaded.has(name)) {
            const exports = {};
            loaded.set(name, exports);
            evaluate(pluginFile(name), "", exports);
        }
        return loaded.get(name);
    }
    function resolve(specifier) {
        if (Object.hasOwn(modules, specifier)) return modules[specifier];
        // api.ts is the native bridge. A test supplies what it allows and nothing else.
        if (!/^\.\/\w+$/.test(specifier) || specifier === "./api") return host;
        return new Proxy({}, {
            get(_, key) {
                if (key in host) return host[key];
                const exports = real(specifier.slice(2));
                if (!(key in exports)) throw new Error(specifier + " has no export " + String(key));
                return exports[key];
            }
        });
    }
    return (file, names = "") => evaluate(file, names, {});
}
