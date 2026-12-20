// These overrides withhold Codex's built-in command tools so saved-state content cannot reach the AI through them, because state files hold credentials.
// MCP tools users add to their own Codex configuration are outside this guarantee.
export const LOCAL_FILE_READ_DISABLED: readonly string[] = [
  'features.shell_tool=false',
  'features.unified_exec=false',
];

/**
 * Splits `-c <key>` override pairs for {@link LOCAL_FILE_READ_DISABLED} out of
 * an argv. `counts` reports how many times each key appeared and `precededByC`
 * whether every occurrence directly follows a `-c` flag.
 */
export function splitLocalFileReadOverrides(args: readonly string[]): {
  rest: string[];
  counts: number[];
  precededByC: boolean;
} {
  const drop = new Set<number>();
  const counts = LOCAL_FILE_READ_DISABLED.map(() => 0);
  let precededByC = true;
  args.forEach((value, index) => {
    const k = LOCAL_FILE_READ_DISABLED.indexOf(value);
    if (k < 0) return;
    counts[k]! += 1;
    drop.add(index);
    if (args[index - 1] === '-c') drop.add(index - 1);
    else precededByC = false;
  });
  return { rest: args.filter((_v, i) => !drop.has(i)), counts, precededByC };
}
