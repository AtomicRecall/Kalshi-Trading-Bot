import { Worker } from "node:worker_threads";

interface Job {
  t: Float64Array;
  v: Float64Array;
  resolve: (m: any) => void;
  reject: (e: unknown) => void;
}

/** Small shared pool of training threads: many assets, few CPU-heavy jobs at a time, UI thread never blocked. */
export class TrainerPool {
  private workers: { w: Worker; job: Job | null; id: number }[] = [];
  private queue: Job[] = [];
  private nextId = 1;

  constructor(size = 2) {
    for (let k = 0; k < size; k++) {
      const w = new Worker(new URL("../analysis/worker.ts", import.meta.url));
      const slot = { w, job: null as Job | null, id: 0 };
      w.on("message", (m: any) => {
        const j = slot.job;
        slot.job = null;
        j?.resolve(m);
        this.pump();
      });
      w.on("error", (e) => {
        const j = slot.job;
        slot.job = null;
        j?.reject(e);
        this.pump();
      });
      this.workers.push(slot);
    }
  }

  run(t: Float64Array, v: Float64Array): Promise<any> {
    return new Promise((resolve, reject) => {
      this.queue.push({ t, v, resolve, reject });
      this.pump();
    });
  }

  get pending(): number {
    return this.queue.length + this.workers.filter((w) => w.job).length;
  }

  private pump(): void {
    for (const slot of this.workers) {
      if (slot.job || !this.queue.length) continue;
      const job = this.queue.shift()!;
      slot.job = job;
      slot.id = this.nextId++;
      slot.w.postMessage({ id: slot.id, t: job.t, v: job.v }, [job.t.buffer as ArrayBuffer, job.v.buffer as ArrayBuffer]);
    }
  }

  close(): void {
    for (const s of this.workers) void s.w.terminate();
  }
}
