import { addCodec } from "zarr";

/**
 * Decompresses Zarr chunks off the main thread. One map click decodes hundreds
 * of 256 KB chunks, which visibly stalls the page on slower machines. Falls
 * back to decoding in place if workers can't be used.
 */
const WORKER_COUNT = 2;

interface PendingDecode {
  resolve: (result: Uint8Array) => void;
  reject: (reason: Error) => void;
}

const pending = new Map<number, PendingDecode>();
let workers: Worker[] | null = null;
let workersBroken = false;
let nextId = 0;

function disableWorkers() {
  workersBroken = true;
  workers?.forEach((worker) => worker.terminate());
  workers = null;
  for (const { reject } of pending.values()) reject(new Error("Decode worker failed"));
  pending.clear();
}

function getWorkers(): Worker[] {
  if (!workers) {
    workers = Array.from({ length: WORKER_COUNT }, () => {
      const worker = new Worker(new URL("./bloscDecode.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<{ id: number; result?: Uint8Array; error?: string }>) => {
        const job = pending.get(data.id);
        pending.delete(data.id);
        if (data.result) job?.resolve(data.result);
        else job?.reject(new Error(data.error));
      };
      worker.onerror = disableWorkers;
      return worker;
    });
  }
  return workers;
}

function decodeInWorker(data: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const pool = getWorkers();
    pending.set(id, { resolve, reject });
    // Copied rather than transferred, so the fallback still has the input.
    pool[id % pool.length].postMessage({ id, data });
  });
}

async function decodeInPlace(data: Uint8Array): Promise<Uint8Array> {
  const { default: Blosc } = await import("numcodecs/blosc");
  return Blosc.fromConfig({ id: "blosc" }).decode(data);
}

const workerCodec = {
  async decode(data: Uint8Array): Promise<Uint8Array> {
    if (!workersBroken) {
      try {
        return await decodeInWorker(data);
      } catch {
        // Fall through; a genuinely corrupt chunk will fail here too.
      }
    }
    return decodeInPlace(data);
  },
  encode(): never {
    throw new Error("Read-only codec");
  },
};

export function registerBloscWorkerCodec() {
  if (typeof Worker === "undefined") return; // server render
  addCodec("blosc", () => ({ fromConfig: () => workerCodec }));
}
