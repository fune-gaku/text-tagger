// The frame that tag, next and submit run in: take the lock, open the state file, do the command's
// work, clean up. The signals, a rollback that failed and a second signal are handled here, once
// for all three. The work prints nothing to standard output that must be trusted: what it returns
// as output is printed by the frame, and only after a cleanup that ended as it should.
import { type Disk, createDisk, errorCode, removeTemp } from "./disk.ts";
import { type FileStore, type StoreRow, openFileStore } from "./file-store.ts";
import { type LockInfo, describeHolder, readLock, releaseLock, takeLock } from "./lock.ts";
import { type Io, type Paths, type Signal, type System, describe, onFile } from "./setup.ts";

export type SessionOptions = { paths: Paths; rows: StoreRow[]; io: Io; system: System };

/** What the work is given: the state file, open, and the frame's disk; and how to reach the frame. */
export type Context = {
  store: FileStore;
  disk: Disk;
  /** Writes a line to standard error. */
  say(line: string): void;
  /** Whether a signal has come: the work stops at its next step, and what it returns is not used. */
  signalled(): boolean;
  /** Marks that the work has started changing things: an error from here on ends the run with 1, not 2. */
  start(): void;
};

/**
 * How the work ended: the exit code, and what to print to standard output. The output is printed
 * after the cleanup, and only when no signal came and the cleanup ended as it should; otherwise
 * nothing is printed and the run ends with the signal's code, or with 1.
 */
export type Ending = { code: number; output?: string };

/** What the work returns once a signal has come: the run ends with the signal's code whatever the work returns. */
export const STOPPED: Ending = { code: 1 };

export type Work = (context: Context) => Promise<Ending>;

/**
 * Everything from taking the lock to releasing it. All file changes go through the disk's queue. A
 * first signal closes the queue, waits for the step that is running, removes this run's temporary
 * files and releases the lock; a second one stops at once, leaving the lock if its removal has not
 * started and maybe leaving it if the removal is under way. A state file that could not be put back
 * after a failed append keeps the lock whatever ends the run.
 */
export class Session {
  readonly #options: SessionOptions;
  readonly #disk: Disk;
  readonly #token: string;
  #store: FileStore | undefined;
  #signal: Signal | undefined;
  #abandoned = false;
  /** This run is taking the lock (its name may be there already). */
  #taking = false;
  /** This run took the lock. */
  #locked = false;
  /**
   * The removal of this run's lock has started and not ended: a second signal can no longer keep
   * it, and it may or may not be left.
   */
  #releasing = false;
  /** The state file has been closed (by the cleanup, or by the work when the cleanup came first). */
  #storeClosed = false;
  /**
   * The cleanup did not end as it should: a lock of this run's is still there (kept on purpose, or
   * it could not be removed), the state file could not be closed, or a temporary file could not be
   * removed.
   */
  #cleanupFailed = false;
  #started = false;
  #finishing: Promise<void> | undefined;
  #stop: (code: number) => void = () => undefined;
  readonly #stopped: Promise<number>;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#disk = createDisk(options.system.fs, () => options.system.uuid());
    this.#token = options.system.uuid();
    this.#stopped = new Promise((resolveStop) => {
      this.#stop = resolveStop;
    });
  }

  #say(line: string): void {
    this.#options.io.stderr.write(`text-tagger: ${line}\n`);
  }

  /** Read through a method: a signal comes between awaits, which the compiler's narrowing does not see. */
  #signalled(): boolean {
    return this.#signal !== undefined;
  }

  async run(work: Work): Promise<number> {
    this.#options.io.signals?.on((signal) => {
      this.#onSignal(signal);
    });
    const working = this.#work(work).catch(async (error: unknown): Promise<number> => {
      if (this.#signalled()) return this.#stopped;
      this.#say(describe(error));
      await this.#finish();
      return this.#started ? 1 : 2;
    });
    return Promise.race([working, this.#stopped]);
  }

  #onSignal(signal: Signal): void {
    const code = signal === "SIGINT" ? 130 : 143;
    if (this.#signal !== undefined) {
      this.#abandoned = true;
      const { paths } = this.#options;
      const left: string[] = [];
      if (this.#locked && !this.#releasing) left.push(`the lock ${paths.lock} is left: remove it before the next run`);
      else if (this.#taking || this.#releasing) {
        left.push(`the lock ${paths.lock} may be left: if it is, remove it before the next run`);
      }
      this.#say(left.length === 0 ? "stopped at once" : `stopped at once: ${left.join("; ")}`);
      this.#stop(code);
      return;
    }
    this.#signal = signal;
    this.#say("stopping after the file step that is running (a second signal stops at once, and may leave the lock)");
    void this.#finish().then(
      () => {
        this.#stop(code);
      },
      () => {
        this.#stop(code);
      },
    );
  }

  /**
   * Once: closes the queue (waiting for the step that is running), closes the state file, removes
   * this run's temporary files and releases what it holds.
   */
  #finish(): Promise<void> {
    this.#finishing ??= (async () => {
      const { paths } = this.#options;
      await this.#disk.queue.close();
      await this.#closeStore();
      for (const temp of [...this.#disk.temps]) {
        try {
          await removeTemp(this.#disk, temp);
        } catch (error) {
          this.#say(`cannot remove the temporary file ${temp} (${errorCode(error)})`);
          this.#cleanupFailed = true;
        }
      }
      if (this.#abandoned) {
        this.#cleanupFailed = this.#locked;
        return;
      }
      if (this.#store?.rollbackFailed === true) {
        this.#say(`the lock ${paths.lock} is left, as the state file may need checking`);
        this.#cleanupFailed = true;
        return;
      }
      // A second signal before the removal starts keeps the lock, as it says.
      const gone = await this.#release(paths.lock, this.#token, () => {
        if (this.#abandoned) return false;
        this.#releasing = true;
        return true;
      });
      this.#releasing = false;
      if (gone) this.#locked = false;
    })();
    return this.#finishing;
  }

  /** Closes the state file once, if it is open. */
  async #closeStore(): Promise<void> {
    if (this.#store === undefined || this.#storeClosed) return;
    this.#storeClosed = true;
    try {
      await this.#store.close();
    } catch (error) {
      this.#say(`cannot close the state file ${this.#options.paths.state} (${errorCode(error)})`);
      this.#cleanupFailed = true;
    }
  }

  /**
   * Removes one of this run's locks and returns whether it is gone; when it stays, records that and,
   * unless kept on purpose, says why.
   */
  async #release(path: string, token: string, proceed: () => boolean): Promise<boolean> {
    try {
      const outcome = await releaseLock(this.#disk.fs, path, token, proceed);
      if (outcome === "gone") return true;
      if (outcome === "unreadable")
        this.#say(`the lock ${path} cannot be read, so it is left: check it, and remove it by hand`);
    } catch (error) {
      this.#say(`cannot remove the lock ${path} (${errorCode(error)})`);
    }
    this.#cleanupFailed = true;
    return false;
  }

  /**
   * Cleans up; a run that would end with 0 ends with 1 when the cleanup did not end as it should (a
   * lock left stops the next run). Output is printed only after a cleanup that ended as it should,
   * with the work's code; after any other cleanup the run ends with 1 and prints nothing.
   */
  async #ended(code: number, output?: string): Promise<number> {
    await this.#finish();
    if (this.#signalled()) return this.#stopped;
    if (output !== undefined) {
      if (this.#cleanupFailed) return 1;
      this.#options.io.stdout.write(output);
      return code;
    }
    return code === 0 && this.#cleanupFailed ? 1 : code;
  }

  async #work(work: Work): Promise<number> {
    const { paths, rows, io, system } = this.#options;
    const disk = this.#disk;
    const info = (token: string): LockInfo => ({
      pid: system.pid,
      host: system.hostname(),
      startedAt: system.now().toISOString(),
      token,
    });
    this.#taking = true;
    const taken = await onFile("make the lock", paths.lock, takeLock(disk, paths.lock, info(this.#token))).finally(
      () => {
        this.#taking = false;
      },
    );
    this.#locked = taken === "taken";
    if (taken === "held") {
      const holder = await readLock(disk.fs, paths.lock).catch(() => "unreadable" as const);
      this.#say(describeHolder(system, paths.lock, holder));
      return this.#ended(2);
    }
    this.#store = await onFile(
      "open the state file",
      paths.state,
      openFileStore({
        disk,
        path: paths.state,
        cutPrefix: paths.cutPrefix,
        rows,
        warn: (line) => io.stderr.write(`${line}\n`),
      }),
    );
    if (this.#finishing !== undefined) {
      // A signal came while the state file was opened: the cleanup may have passed it by.
      await this.#closeStore();
      return this.#stopped;
    }
    const ending = await work({
      store: this.#store,
      disk,
      say: (line) => {
        this.#say(line);
      },
      signalled: () => this.#signalled(),
      start: () => {
        this.#started = true;
      },
    });
    return this.#ended(ending.code, ending.output);
  }
}
