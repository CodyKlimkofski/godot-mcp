import { randomUUID } from "node:crypto";
import net from "node:net";
import type { DiagnosticItem } from "../types.js";

const MAX_LOG_ENTRIES = 1000;

interface PendingRequest {
  cmd: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface HelloWaiter {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class NdjsonBridgeServer {
  private server: net.Server | null = null;
  private activeSocket: net.Socket | null = null;
  private closed = false;
  private seq = 0;
  private dropped = 0;
  private logs: DiagnosticItem[] = [];
  private helloPayload: Record<string, unknown> | null = null;
  private helloWaiters = new Set<HelloWaiter>();
  private pendingRequests = new Map<string, PendingRequest>();

  async start(): Promise<number> {
    if (this.closed) {
      throw new Error("NdjsonBridgeServer is closed");
    }
    if (this.server) {
      throw new Error("NdjsonBridgeServer is already started");
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    return new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server = null;
        reject(err);
      };
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to resolve bound TCP port"));
          return;
        }
        resolve(addr.port);
      });
    });
  }

  waitForHello(timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.helloPayload) {
      return Promise.resolve(this.helloPayload);
    }
    if (this.closed) {
      return Promise.reject(new Error("NdjsonBridgeServer is closed"));
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const waiter: HelloWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.helloWaiters.delete(waiter);
          reject(new Error(`Timed out waiting for pilot hello after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.helloWaiters.add(waiter);
    });
  }

  notify(event: string, payload?: Record<string, unknown>): boolean {
    const socket = this.activeSocket;
    if (this.closed || !socket || socket.destroyed || !socket.writable) {
      return false;
    }
    const frame =
      JSON.stringify(
        payload !== undefined ? { type: "event", event, payload } : { type: "event", event },
      ) + "\n";
    return socket.write(frame);
  }

  request<T = unknown>(
    cmd: string,
    payload?: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<T> {
    const socket = this.activeSocket;
    if (this.closed || !socket || socket.destroyed || !socket.writable) {
      return Promise.reject(new Error("No active pilot connection"));
    }

    const id = randomUUID();
    const frame =
      JSON.stringify(
        payload !== undefined ? { type: "req", id, cmd, payload } : { type: "req", id, cmd },
      ) + "\n";

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRequests.delete(id)) {
          reject(new Error(`Pilot request "${cmd}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, {
        cmd,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      socket.write(frame, (err) => {
        if (!err) return;
        const pending = this.pendingRequests.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(id);
          pending.reject(err);
        }
      });
    });
  }

  getLogs(opts?: {
    clear?: boolean;
    sinceSeq?: number;
    kinds?: Array<"log" | "error">;
  }): { entries: DiagnosticItem[]; dropped: number } {
    const sinceSeq = opts?.sinceSeq;
    const kinds = opts?.kinds;
    const entries = this.logs.filter((entry) => {
      if (sinceSeq !== undefined && (entry.seq === undefined || entry.seq <= sinceSeq)) {
        return false;
      }
      if (kinds !== undefined && !kinds.includes(entry.kind)) {
        return false;
      }
      return true;
    });

    const dropped = this.dropped;
    if (opts?.clear) {
      this.logs = [];
      this.dropped = 0;
    }

    return { entries, dropped };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const waiter of this.helloWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("NdjsonBridgeServer closed"));
    }
    this.helloWaiters.clear();

    this.rejectAllPending(new Error("NdjsonBridgeServer closed"));

    if (this.activeSocket) {
      this.activeSocket.destroy();
      this.activeSocket = null;
    }

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }

    if (this.activeSocket && this.activeSocket !== socket) {
      const prev = this.activeSocket;
      this.activeSocket = null;
      prev.destroy();
      this.rejectAllPending(new Error("Pilot socket replaced by new connection"));
    }

    this.activeSocket = socket;
    socket.setNoDelay(true);
    socket.setEncoding("utf8");

    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        nl = buffer.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      if (this.activeSocket === socket) {
        this.rejectAllPending(new Error(`Pilot socket error: ${err.message}`));
      }
    });

    socket.on("close", () => {
      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.rejectAllPending(new Error("Pilot socket closed"));
      }
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "hello") {
      this.helloPayload = msg;
      for (const waiter of this.helloWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
      this.helloWaiters.clear();
      return;
    }

    if (msg.type === "res" && typeof msg.id === "string") {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(msg.id);
      if (msg.ok === true) {
        pending.resolve(msg.result);
      } else {
        const errMsg =
          typeof msg.error === "string" && msg.error.length > 0
            ? msg.error
            : `Pilot command "${pending.cmd}" failed`;
        pending.reject(new Error(errMsg));
      }
      return;
    }

    if (msg.type === "error" || msg.type === "log") {
      const item: DiagnosticItem = {
        seq: ++this.seq,
        timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
        kind: msg.type,
        severity:
          msg.severity === "error" || msg.severity === "warning" || msg.severity === "info"
            ? msg.severity
            : msg.type === "error"
              ? "error"
              : "info",
        source: "logger",
        ...(typeof msg.errorType === "string"
          ? { errorType: msg.errorType as DiagnosticItem["errorType"] }
          : {}),
        message: typeof msg.message === "string" ? msg.message : String(msg.message ?? ""),
        ...(typeof msg.file === "string" ? { file: msg.file } : {}),
        ...(typeof msg.line === "number" ? { line: msg.line } : {}),
        ...(typeof msg.function === "string" ? { function: msg.function } : {}),
        ...(typeof msg.code === "string" ? { code: msg.code } : {}),
        ...(typeof msg.rationale === "string" ? { rationale: msg.rationale } : {}),
        ...(typeof msg.backtrace === "string" ? { backtrace: msg.backtrace } : {}),
      };

      if (this.logs.length >= MAX_LOG_ENTRIES) {
        this.logs.shift();
        this.dropped += 1;
      }
      this.logs.push(item);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRequests.clear();
  }
}
