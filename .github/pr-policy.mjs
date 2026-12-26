import {readFile} from "node:fs/promises";

function section(body, name) {
  const content = [];
  const lines = body.split("\n").map(line => line.trim());
  let end = -1, found = false;
  for (const [index, line] of lines.entries()) {
    // Fenced text is never a heading, evidence or a statement. Marks without a
    // closing fence are ordinary text, such as code indented by four spaces.
    if (index <= end) continue;
    const fence = line.match(/^(?:`{3,}(?=[^`]*$)|~{3,})/)?.[0];
    if (fence) end = lines.findIndex((next, at) => at > index && /^(?:`+|~+)$/.test(next) && next.startsWith(fence));
    if (index < end) {
      // A blank entry keeps the text on either side from forming one table.
      if (found) content.push("");
      continue;
    }
    if (!found) {
      found = line.toLowerCase() === "## " + name;
      continue;
    }
    if (/^#{1,2}\s/.test(line)) break;
    if (line && !/^[-*] \[[ xX]\]/.test(line)) content.push(line);
  }
  return content;
}

function filled(value) {
  return /[\p{L}\p{N}]/u.test(value) && !/^(?:tbd|todo|n\/?a|pending|none)\.?$/i.test(value);
}

function hasEvidence(lines) {
  const divider = lines.findIndex(line => /^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|$/.test(line));
  if (divider < 1) return false;
  for (const line of lines.slice(divider + 1)) {
    if (!line.startsWith("|") || !line.endsWith("|")) break;
    const cells = line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim());
    if (cells.length === 2 && cells.every(filled)) return true;
  }
  return false;
}

async function maintainer(pr, get) {
  if (pr.author_association === "OWNER") return true;
  if (!["MEMBER", "COLLABORATOR"].includes(pr.author_association)) return false;
  const {permission} = await get("collaborators/" + encodeURIComponent(pr.user.login) + "/permission");
  return ["admin", "maintain", "write"].includes(permission);
}

async function docsOnly(pr, get) {
  // Check both paths of renames and fail closed on truncated API results.
  const isDoc = path => path.endsWith(".md") && !path.startsWith(".github/");
  let count = 0;
  for (let page = 1; count < pr.changed_files; page++) {
    const files = await get("pulls/" + pr.number + "/files?per_page=100&page=" + page);
    if (!files.length) return false;
    for (const file of files) {
      if (!isDoc(file.filename) || (file.previous_filename && !isDoc(file.previous_filename))) return false;
    }
    count += files.length;
  }
  return count > 0 && count === pr.changed_files;
}

export async function checkPolicy(pr, get) {
  if (pr.user.type === "Bot" && pr.user.login === "dependabot[bot]") return [];

  const errors = [];
  const body = (pr.body ?? "").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const disclosure = section(body, "ai assistance").join(" ").trim();
  if (!/^none\.?$/i.test(disclosure) && !(filled(disclosure) && /\S\s+\S/.test(disclosure))) {
    errors.push('Under "AI assistance", write "None" or describe each tool, its role and your checks.');
  }
  if (!hasEvidence(section(body, "verification"))) {
    errors.push('Fill in the check and observed result in at least one row of the "Verification" table.');
  }

  if (await maintainer(pr, get)) return errors;
  const scope = section(body, "agreed change");
  const link = scope.join("\n").match(/^(?:closes|fixes|resolves) #([1-9]\d*)$/im);
  if (link) {
    const issue = await get("issues/" + link[1]);
    if (issue.pull_request || issue.state !== "open" || !issue.labels.some(label => label.name === "ready for PR")) {
      errors.push('Link an open issue in this repository labeled "ready for PR".');
    }
  } else if (scope.some(line => /^factual docs correction$/i.test(line))) {
    if (!scope.some(line => line.startsWith("> ") && filled(line.slice(2).trim()))) {
      errors.push('Quote the inaccurate step with "> " under "Agreed change".');
    }
    if (!await docsOnly(pr, get)) {
      errors.push("The issue exception covers Markdown corrections outside .github only.");
    }
  } else {
    errors.push('Under "Agreed change", put "Closes #123" with your issue number or "Factual docs correction" on its own line.');
  }
  return errors;
}

async function github(path) {
  const {GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN} = process.env;
  const response = await fetch(GITHUB_API_URL + "/repos/" + GITHUB_REPOSITORY + "/" + path, {
    headers: {Authorization: "Bearer " + GITHUB_TOKEN},
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error("GitHub could not read " + path + " (HTTP " + response.status + ").");
  return response.json();
}

if (import.meta.main) {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  // Reruns replay the original event. Fetch live text and labels for the same revision.
  const pr = await github("pulls/" + event.number);
  if (pr.head.sha !== event.pull_request.head.sha) throw new Error("Run this check on the latest revision.");
  const errors = await checkPolicy(pr, github);
  for (const error of errors) console.error("::error::" + error);
  if (errors.length) process.exitCode = 1;
}
