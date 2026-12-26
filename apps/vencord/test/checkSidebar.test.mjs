import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sidebarPatch } from "../plugin/sidebarPatch.ts";

const checker = fileURLToPath(new URL("../../../tools/check-sidebar.mjs", import.meta.url));
const bare = '({gap:"xs",children:items.map((item,i)=>render(item,i,items.length))});';
const wrapped = '({gap:"xs",children:Vencord.Api.ServerList.renderAll(Vencord.Api.ServerList.ServerListRenderPosition.In).concat(items.map((item,i)=>render(item,i,items.length)))});';

// Discord build 700817 keeps the class in one module and moved the string that
// used to identify it into another. Older builds have both in one module.
const guildClass = 'class t extends l.PureComponent{historyUnlisten=()=>{};guildHeaderRef=l.createRef();render(){return this.renderChannelList()}}';
const favorites = 'let menu=e=>open(e,"favorite-guild-header-context");';
const sidebars = `{20(e,t,n){${guildClass}}}`;
// The main script names the chunks and module of each part of the server view.
const sidebarRoute = 'load({createPromise:()=>Promise.all([n.e(1),n.e(2)]).then(n.bind(n,20)),webpackId:20,name:"GuildSidebar",renderLoader:wait})';
const channelRoute = 'load({createPromise:async function(){let e=init(),t=await Promise.all([n.e(3),n.e(4)]).then(n.bind(n,30));return await e,t},webpackId:30,name:"Channel",renderLoader:wait})';
const loader = `let routes=[${sidebarRoute},${channelRoute}];`;
const chunk = (modules, routes = loader) => "chunks.push([[2]," + modules + "]);" + routes;

for (const [label, lists, matches] of [
    ["accepts a bare list", [bare], 1],
    ["accepts a ServerListAPI-wrapped list", [wrapped], 1],
    ["rejects an absent list", ['({gap:"xs",children:[]});'], 0],
    ["rejects duplicate lists even if one is wrapped", [bare, wrapped], 2]
]) {
    test("the static sidebar check " + label, t => {
        const directory = mkdtempSync(join(tmpdir(), "intercord-sidebar-"));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const file = join(directory, "web.js"), sidebar = join(directory, "sidebar.js");
        writeFileSync(sidebar, chunk(sidebars));
        writeFileSync(file, [
            'throw new Error("The sidebar checker must not execute the bundle");',
            "sidebar.setGuildsTree(tree.getRoots());",
            ...lists,
            ""
        ].join("\n"));

        const result = spawnSync(process.execPath, [checker, file, sidebar], { encoding: "utf8" });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        const report = JSON.parse(result.stdout);
        assert.equal(report.intercordMatches, matches);
        assert.equal(report.inListCandidate, matches > 0);
        assert.equal(result.status, matches === 1 ? 0 : 1);
    });
}

const marker = "sidebar.setGuildsTree(tree.getRoots());";
for (const [label, bundle, status] of [
    ["one arrow module", `{10:(e,t,n)=>{${marker}${bare}},11:(e,t,n)=>{}}`, 0],
    ["one module that holds an unrelated numeric table", `{10(e,t,n){${marker}let x={1:"a",2:"b"};${bare}}}`, 0],
    ["one module that holds a numeric function table", `{10(e,t,n){function f(){${marker}}let x={1:(e)=>{a()},2:(e)=>{b()}};${bare}}}`, 0],
    ["one module with braces in text and patterns", `{10(e,t,n){${marker}let y="}}",z=/}}/,w=\`don't }}\`,x={1:(e)=>{a()}};${bare}}}`, 0],
    ["modules apart from the marker by several blocks", `{10:(e,t,n)=>{function f(){if(e){${marker}}}},11:(e,t,n)=>{${bare}}}`, 2],
    ["modules apart after a pattern with a brace", `{10(e,t,n){${marker}let z=/\\{/,w=\`don't\`},11(e,t,n){${bare}}}`, 2],
    ["adjacent arrow modules", `{10:(e,t,n)=>{${marker}},11:(e,t,n)=>{${bare}}}`, 2],
    ["adjacent function modules", `{10:function(e,t,n){${marker}},11:function(e){${bare}}}`, 2],
    ["adjacent method modules in the opposite order", `{10(e,t,n){${bare}},"11"(e,t,n){${marker}}}`, 2],
    ["a missing list", `{10:(e,t,n)=>{${marker}},11:(e,t,n)=>{}}`, 1]
]) {
    test("the static sidebar check reports " + (status === 2 ? "an inconclusive match" : status ? "no match" : "a match") + " for " + label, t => {
        const directory = mkdtempSync(join(tmpdir(), "intercord-sidebar-"));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const file = join(directory, "web.js"), sidebar = join(directory, "sidebar.js");
        writeFileSync(sidebar, chunk(sidebars));
        // Real bundles place the marker far beyond the inspected window.
        writeFileSync(file, " ".repeat(20000) + "chunks.push([[1]," + bundle + "]);");

        const result = spawnSync(process.execPath, [checker, file, sidebar], { encoding: "utf8" });
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stderr);
        assert.equal(JSON.parse(result.stdout).crossModule, status === 2);
        assert.equal(result.stderr.startsWith("Inconclusive."), status === 2);
    });
}

const builds = [
    ["the current build", `{20(e,t,n){${guildClass}},21(e,t,n){${favorites}}}`, 0],
    ["an older build", `{20(e,t,n){${favorites}${guildClass}}}`, 0],
    ["a marker without its class", `{20(e,t,n){this.guildHeaderRef=null},21(e,t,n){${favorites}}}`, 1],
    ["a marker apart from its class", `{20(e,t,n){this.guildHeaderRef=null},21(e,t,n){${guildClass}}}`, 1],
    ["a duplicated class", `{20(e,t,n){${guildClass}},21(e,t,n){${guildClass}}}`, 1],
    ["a missing server sidebar", `{21(e,t,n){${favorites}}}`, 2],
    ["a missing sidebar loader", sidebars, 1, channelRoute],
    ["a missing channel view loader", sidebars, 1, sidebarRoute],
    ["a loader for another module", sidebars, 1, loader.replaceAll("20", "21")]
];
for (const [label, modules, status, routes] of builds) {
    test(`the static sidebar check exits ${status} for ${label}`, t => {
        const directory = mkdtempSync(join(tmpdir(), "intercord-sidebar-"));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const web = join(directory, "web.js"), sidebar = join(directory, "sidebar.js");
        writeFileSync(web, `chunks.push([[1],{10(e,t,n){${marker}${bare}}}]);`);
        writeFileSync(sidebar, chunk(modules, routes));
        const result = spawnSync(process.execPath, [checker, web, sidebar], { encoding: "utf8" });
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stderr);
        assert.equal(JSON.parse(result.stdout).sidebarLoadable, status === 0 || routes === sidebarRoute);
    });
}

test("the sidebar patch binds the class in its own module on current and older builds", () => {
    // Vencord edits each module that contains the marker, and no other.
    const pattern = new RegExp(sidebarPatch.replacement.match.source.replaceAll("\\i", "[$\\w]+"));
    for (const modules of [[guildClass, favorites], [favorites + guildClass]]) {
        const marked = modules.filter(code => code.includes(sidebarPatch.find));
        assert.equal(marked.length, 1);
        assert.match(marked[0].replace(pattern, sidebarPatch.replacement.replace),
            /PureComponent\{static\{\$self\.bindSidebar\(this\.prototype\.render\)\}historyUnlisten/);
    }
});
