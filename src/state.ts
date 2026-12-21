// Thread -> session map, persisted so follow-ups in a thread resume the same
// agent session and branch across restarts. The worktree path is derived from
// the thread (worktreePathFor), and exists only once the agent ran start-work.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface ThreadState {
  channel: string;
  threadTs: string;
  sessionId?: string;
  /** The branch the thread's worktree uses (or would use, before `start-work` runs). */
  branch: string;
  /** ts of the newest Slack message the agent has already seen. */
  lastSeenTs: string;
  lastActivity: number;
}

export class StateStore {
  private threads: Record<string, ThreadState> = {};
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    try {
      this.threads = JSON.parse(readFileSync(file, "utf8")) as Record<string, ThreadState>;
    } catch {
      this.threads = {};
    }
  }

  static key(channel: string, threadTs: string): string {
    return `${channel}:${threadTs}`;
  }

  get(channel: string, threadTs: string): ThreadState | undefined {
    return this.threads[StateStore.key(channel, threadTs)];
  }

  put(state: ThreadState): void {
    this.threads[StateStore.key(state.channel, state.threadTs)] = state;
    this.save();
  }

  delete(channel: string, threadTs: string): void {
    delete this.threads[StateStore.key(channel, threadTs)];
    this.save();
  }

  all(): ThreadState[] {
    return Object.values(this.threads);
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.threads, null, 2));
    renameSync(tmp, this.file);
  }
}
