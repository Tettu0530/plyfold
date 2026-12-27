// The mark on ids and paths of a linked computer's sessions (see ipc.ts)

const MARK = /^pc-([0-9a-f]{16})!/;

export const markFor = (pc: string, value: string) => `pc-${pc}!${value}`;
/** The linked computer a session, workflow or path is on. Null: this one */
export const computerOf = (value: string | null | undefined): string | null => MARK.exec(value ?? "")?.[1] ?? null;
/** As the computer it is on knows it: for showing a path */
export const plainOf = (value: string) => value.replace(MARK, "");
/** The session a delegated one works for. One asked for from another computer names that computer's session (ASKED_FROM in
 * errand.rs): seen from there, that is a session of this one */
export const askerOf = (pc: string, id: string) => (id.startsWith("elsewhere:") ? id.slice("elsewhere:".length) : markFor(pc, id));
/** An absolute path named by something in `base`'s folder is on the same computer */
export function besides(base: string | null | undefined, path: string): string {
  const pc = computerOf(base);
  return pc && !computerOf(path) ? markFor(pc, path) : path;
}
