// Checks a relay (TURN) address before it is saved; Rust checks the same (commands.rs).
import type { Turn } from "./ipc";

/** Empty, or every comma-separated address starts with `turn:` or `turns:`. */
export function validTurn(turn: Turn): boolean {
  const urls = turn.urls.trim();
  if (!urls) return true;
  return urls.split(",").every((u) => /^turns?:/.test(u.trim()));
}

export const cleanTurn = (turn: Turn): Turn => ({
  urls: turn.urls.trim(),
  username: turn.username.trim(),
  credential: turn.credential.trim(),
});
