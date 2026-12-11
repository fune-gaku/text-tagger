// The command-line entry: the commands arrive in a later pull request.

export const USAGE = "text-tagger is under construction: no commands yet.";

/** Runs the command line and returns the exit code. */
export function main(): number {
  process.stderr.write(`${USAGE}\n`);
  return 2;
}
