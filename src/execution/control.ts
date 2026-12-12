export type Limits = { timeoutMs: number; maxModelCalls: number; maxConcurrent: number };

export function readLimits(env = process.env): Limits {
  function limit(key: string, fallback: number, max: number) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error("无效的执行限制 " + key);
    return value;
  }
  return {
    timeoutMs: limit("PI_TIMEOUT_MS", 180_000, 3_600_000),
    maxModelCalls: limit("PI_MAX_MODEL_CALLS", 24, 100),
    maxConcurrent: limit("PI_MAX_CONCURRENT", 8, 128),
  };
}

export class ExecutionStopped extends Error {
  readonly status: "cancelled" | "timed_out" | "budget_exceeded";
  constructor(status: ExecutionStopped["status"]) {
    super({ cancelled: "任务已取消。", timed_out: "任务已超时。", budget_exceeded: "已达到模型调用上限。" }[status]);
    this.status = status;
  }
}

export function createControl(limits: Limits) {
  const controller = new AbortController();
  const { signal } = controller;
  let modelCalls = 0;
  const stop = (reason: ExecutionStopped["status"]) => controller.abort(new ExecutionStopped(reason));
  const timer = setTimeout(() => stop("timed_out"), limits.timeoutMs);
  timer.unref();
  return {
    signal,
    get modelCalls() { return modelCalls; },
    beforeModel() {
      if (modelCalls >= limits.maxModelCalls) stop("budget_exceeded");
      signal.throwIfAborted();
      modelCalls++;
    },
    cancel: () => stop("cancelled"),
    dispose: () => clearTimeout(timer),
  };
}

export type ExecutionControl = ReturnType<typeof createControl>;

// A queued retrieval can outlive its caller while another process holds the local index.
// Detach the waiter immediately. The operation must also observe the signal before side effects.
export async function waitWithSignal<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([pending, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
