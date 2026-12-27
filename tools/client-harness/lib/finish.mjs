// Until the run reports its verdict, any exit is a failure, even process.exit(0).
export function failUnlessFinished(process) {
  let code = 1;
  process.on("exit", () => { process.exitCode = code; });
  return passed => { code = passed ? 0 : 1; };
}
