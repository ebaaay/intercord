import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

test("the page title names the open community through Discord's own hook", () => {
    const given = [];
    const runtime = createRuntime();
    const { PageTitle } = runtime.load("PageTitle.tsx", "PageTitle", {
        findByCodeLazy: () => title => given.push({ ...title })
    });
    runtime.render(PageTitle, { location: "Retro Games" });
    runtime.render(PageTitle, { subsection: "#general" });
    // Discord depends on the number of fields, so both are always there.
    assert.deepEqual(given.at(0), { location: "Retro Games", subsection: undefined });
    assert.deepEqual(given.at(-1), { location: undefined, subsection: "#general" });
});

test("renaming the shortcut leaves the opening title alone, so the community's name stays in front", () => {
    const given = [];
    const runtime = createRuntime();
    const { OpeningTitle } = runtime.load("PageTitle.tsx", "OpeningTitle", { findByCodeLazy: () => ({ location }) => given.push(location) });
    runtime.render(OpeningTitle, { name: "My shortcut" });
    runtime.render(OpeningTitle, { name: "Renamed" });
    assert.deepEqual([...new Set(given)], ["My shortcut"]);
});
