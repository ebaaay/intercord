// Returns every reason a run is not a pass. An empty list is a pass.
export function problems(expected, version, lines) {
  const found = [];
  const results = lines.filter(line => "name" in line);
  for (const name of expected) {
    const count = results.filter(line => line.name === name).length;
    if (count !== 1) found.push(count ? `reported ${count} times: ${name}` : `missing: ${name}`);
  }
  for (const line of results) {
    if (!expected.includes(line.name)) found.push(`unexpected: ${line.name}`);
    if (line.pass !== true) found.push(`failed: ${line.name}: ${line.message}`);
  }
  for (const line of lines) if (line.error) found.push(`crashed: ${line.error}`);
  const done = lines.filter(line => line.done);
  if (done.length !== 1) found.push("did not finish");
  else if (done[0].electron !== version) found.push(`ran Electron ${done[0].electron}, expected ${version}`);
  return found;
}

// Lists each check that no fault proves, per profile, and each fault that proves nothing.
export function unproven(profiles, faults) {
  const found = [];
  for (const [name, {checks}] of Object.entries(profiles)) {
    for (const check of checks) {
      if (!faults.some(fault => fault.check === check && fault.profiles.includes(name))) found.push(`${name}: ${check}`);
    }
  }
  for (const {check, profiles: names} of faults) {
    for (const name of names) if (!profiles[name]?.checks.includes(check)) found.push(`unknown ${name}: ${check}`);
  }
  return found;
}

// Says so when a run left profiles out, so that nobody takes it for the full check.
export function partialRun(names, all, faults = false) {
  const missing = all.filter(name => !names.includes(name));
  if (!missing.length) return undefined;
  const ran = new Set(names).size;
  return `This is NOT the full check: only ${ran} of ${all.length} profiles ran (${[...new Set(names)].join(", ")}). `
    + `Run npm ${faults ? "run test:faults" : "test"} for all of them.`;
}
