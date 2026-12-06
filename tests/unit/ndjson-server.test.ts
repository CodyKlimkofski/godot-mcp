import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import { NdjsonBridgeServer } from "../../src/pilot/ndjson-server.js";

function connectClient(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("NdjsonBridgeServer", () => {
  const servers: NdjsonBridgeServer[] = [];
  const sockets: net.Socket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) {
      s.destroy();
    }
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
  });

  it("handles hello, chunked NDJSON req/res, and error responses", async () => {
    const server = new NdjsonBridgeServer();
    servers.push(server);
    const port = await server.start();
    expect(port).toBeGreaterThan(0);

    const client = await connectClient(port);
    sockets.push(client);

    const helloPromise = server.waitForHello(1000);
    client.write(`${JSON.stringify({ type: "hello", godotVersion: "4.5.0", pid: 42 })}\n`);
    const hello = await helloPromise;
    expect(hello).toMatchObject({ type: "hello", godotVersion: "4.5.0", pid: 42 });

    // Also resolves immediately if waitForHello is called after hello already arrived
    expect(await server.waitForHello(100)).toMatchObject({ type: "hello", pid: 42 });

    let recvBuf = "";
    client.on("data", (chunk) => {
      recvBuf += chunk.toString("utf8");
      let nl = recvBuf.indexOf("\n");
      while (nl !== -1) {
        const line = recvBuf.slice(0, nl).trim();
        recvBuf = recvBuf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id: string; cmd: string; payload?: Record<string, unknown> };
          if (msg.cmd === "ping") {
            // Split response across two TCP chunks to verify line buffering
            const frame = `${JSON.stringify({ type: "res", id: msg.id, ok: true, result: { pong: msg.payload?.value } })}\n`;
            const mid = Math.floor(frame.length / 2);
            client.write(frame.slice(0, mid));
            setTimeout(() => client.write(frame.slice(mid)), 10);
          } else if (msg.cmd === "fail") {
            client.write(`${JSON.stringify({ type: "res", id: msg.id, ok: false, error: "boom" })}\n`);
          }
        }
        nl = recvBuf.indexOf("\n");
      }
    });

    const okResult = await server.request<{ pong: number }>("ping", { value: 7 }, 1000);
    expect(okResult).toEqual({ pong: 7 });

    await expect(server.request("fail", undefined, 1000)).rejects.toThrow("boom");
  });

  it("buffers error/log diagnostics in a 1000-entry ring buffer with monotonic seq and dropped count", async () => {
    const server = new NdjsonBridgeServer();
    servers.push(server);
    const port = await server.start();

    const client = await connectClient(port);
    sockets.push(client);

    client.write(`${JSON.stringify({ type: "hello" })}\n`);
    await server.waitForHello(1000);

    const lines: string[] = [];
    for (let i = 0; i < 1005; i++) {
      lines.push(
        JSON.stringify({
          type: i % 2 === 0 ? "log" : "error",
          severity: i % 2 === 0 ? "info" : "error",
          message: `msg-${i}`,
        }),
      );
    }
    client.write(`${lines.join("\n")}\n`);

    // Wait briefly for server socket to ingest frames
    await new Promise((r) => setTimeout(r, 40));

    const all = server.getLogs();
    expect(all.dropped).toBe(5);
    expect(all.entries).toHaveLength(1000);
    expect(all.entries[0].message).toBe("msg-5");
    expect(all.entries[999].message).toBe("msg-1004");
    expect(all.entries[0].seq).toBeLessThan(all.entries[999].seq!);

    const since = all.entries[997].seq!;
    const recentErrors = server.getLogs({ sinceSeq: since, kinds: ["error"] });
    expect(recentErrors.entries.map((e) => e.message)).toEqual(["msg-1003"]);

    const cleared = server.getLogs({ clear: true });
    expect(cleared.entries).toHaveLength(1000);
    expect(server.getLogs()).toEqual({ entries: [], dropped: 0 });
  });

  it("rejects request on timeout when client stalls and rejects immediately on socket close", async () => {
    const server = new NdjsonBridgeServer();
    servers.push(server);
    const port = await server.start();

    const client = await connectClient(port);
    sockets.push(client);

    client.write(`${JSON.stringify({ type: "hello" })}\n`);
    await server.waitForHello(1000);

    // Silent client: should reject within timeoutMs: 100
    await expect(server.request("stalled_cmd", {}, 100)).rejects.toThrow(/timed out/i);

    // In-flight request should reject immediately when socket closes (long timeout would fail test if not immediate)
    const inflight = server.request("will_disconnect", {}, 10000);
    setTimeout(() => client.destroy(), 15);
    await expect(inflight).rejects.toThrow(/closed|error|destroy/i);
  });

  it("rejects waitForHello on timeout when no hello arrives", async () => {
    const server = new NdjsonBridgeServer();
    servers.push(server);
    await server.start();

    await expect(server.waitForHello(50)).rejects.toThrow(/timed out/i);
  });
});
