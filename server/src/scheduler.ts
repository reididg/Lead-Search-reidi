import type { Db } from './db.js';

export type JobHandler = () => Promise<void> | void;
export interface JobDef { name: string; intervalSeconds: number; run: JobHandler }

interface JobRow { name: string; interval_seconds: number; enabled: number; next_run_at: string }

/**
 * Планировщик с состоянием в SQLite: после перезапуска ничего не теряется.
 * Просроченная задача выполняется один раз (без «догоняющих» запусков).
 */
export class Scheduler {
  private defs = new Map<string, JobDef>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private db: Db,
    private log: { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void },
    private now: () => Date = () => new Date(),
  ) {}

  register(def: JobDef): void {
    this.defs.set(def.name, def);
    const first = new Date(this.now().getTime() + 5_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO jobs (name, interval_seconds, next_run_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET interval_seconds = excluded.interval_seconds`,
      )
      .run(def.name, def.intervalSeconds, first);
  }

  start(tickMs = 5_000): void {
    // Если процесс упал во время задачи, флаг running остался: сбрасываем.
    this.db.prepare('UPDATE jobs SET running = 0').run();
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
  }

  /** Выполняет все созревшие задачи по очереди. Возвращает имена выполненных. */
  async tick(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    const ran: string[] = [];
    try {
      const due = this.db
        .prepare(`SELECT name, interval_seconds, enabled, next_run_at FROM jobs WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at`)
        .all(this.now().toISOString()) as JobRow[];
      for (const row of due) {
        const def = this.defs.get(row.name);
        if (!def) continue;
        await this.runOne(def, row.interval_seconds);
        ran.push(row.name);
      }
    } finally {
      this.busy = false;
    }
    return ran;
  }

  private async runOne(def: JobDef, intervalSeconds: number): Promise<void> {
    this.db.prepare('UPDATE jobs SET running = 1 WHERE name = ?').run(def.name);
    let status = 'ok';
    let error: string | null = null;
    try {
      await def.run();
    } catch (e) {
      status = 'error';
      error = e instanceof Error ? e.message : String(e);
      this.log.error({ job: def.name, err: error }, 'job failed');
    }
    const finished = this.now();
    const next = new Date(finished.getTime() + intervalSeconds * 1000).toISOString();
    this.db
      .prepare('UPDATE jobs SET running = 0, last_run_at = ?, last_status = ?, last_error = ?, next_run_at = ? WHERE name = ?')
      .run(finished.toISOString(), status, error, next, def.name);
  }

  list(): unknown[] {
    return this.db.prepare('SELECT name, interval_seconds, enabled, next_run_at, last_run_at, last_status, last_error, running FROM jobs ORDER BY name').all();
  }
}
