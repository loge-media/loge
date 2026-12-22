// What the system knows about processes and connections on this computer.
import { linux } from "./proc-linux.ts";
import { macos } from "./proc-macos.ts";
import { windows } from "./proc-windows.ts";

export interface Proc {
  /** When a process started: with the pid it names one process, a pid alone is reused. Undefined: it is gone. */
  startedAt(pid: number): string | undefined;
  /**
   * The living processes of the group that `pid`, started at `started`, leads or led. The system gives a pid to nobody else
   * while its group has members; a leader with another start time therefore means the old group is gone.
   * Windows has no groups: there it is the process and what it started.
   */
  groupOf(pid: number, started: string): number[];
  /** Ask (SIGTERM) or make (SIGKILL) that group end. Nobody left is no error. */
  signal(pid: number, started: string | undefined, sig: "SIGTERM" | "SIGKILL"): void;
  /** Whether this process itself is who listens on the port. */
  listensOn(pid: number, port: number): boolean;
  /** The user at the other end of a connection from this computer to one of its ports; undefined when not known. */
  peerUser(clientPort: number, serverPort: number): number | undefined;
}

export const { startedAt, groupOf, signal, listensOn, peerUser } =
  process.platform === "darwin" ? macos : process.platform === "win32" ? windows : linux;
