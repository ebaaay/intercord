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
