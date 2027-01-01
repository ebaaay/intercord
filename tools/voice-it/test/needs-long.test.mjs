import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../needs-long.sh", import.meta.url));

test("only a change of voice itself runs the long call in a pull request", { skip: process.platform === "win32" }, () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-it-"));
    const git = (...args) => execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: directory, stdio: "pipe" });
    const ask = event => spawnSync("bash", [script, event], { cwd: directory, encoding: "utf8" });
    const change = (...files) => {
        for (const file of files) {
            mkdirSync(dirname(join(directory, file)), { recursive: true });
            writeFileSync(join(directory, file), String(Math.random()));
        }
        git("add", "-A");
        git("commit", "-qm", "change");
        return ask("pull_request").stdout.trim();
    };
    try {
        git("init", "-q");
        git("commit", "-q", "--allow-empty", "-m", "start");
        assert.notEqual(ask("pull_request").status, 0, "without a parent it cannot know");
        assert.equal(change("apps/vencord/plugin/desktopMembership.ts", "deploy/web/nginx.conf", "README.md"), "long=false");
        for (const file of ["apps/vencord/plugin/voiceEngine.ts", "apps/vencord/plugin/VoicePanel.tsx", "services/sfu/src/engine.rs", "deploy/coturn/turnserver.conf",
            "deploy/intercord-turn.service", "tools/voice-it/lib/long.mjs", "services/elixir/gateway/lib/gateway/voice_leases.ex", ".github/workflows/voice-integration.yml"]) {
            assert.equal(change("apps/vencord/plugin/desktopMembership.ts", file), "long=true", file);
        }
        for (const event of ["schedule", "workflow_dispatch"]) assert.equal(ask(event).stdout.trim(), "long=true");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
