// A loss proxy that makes one specific scenario observable: the remote accepted the write, and the client
// never learns it.
//
// Gate S48 needs exactly this. Faking it by failing the read-back receipt proves nothing, because a lost
// response and a lost write look identical from the caller's side and only differ in what the server did.
// So this proxy forwards for real, waits for the upstream answer, and only then destroys the client socket.
// It cannot drop a response for a request the upstream rejected, and it reports the distinction, because a
// fault that also fires on failure is a fault that can be manufactured to pass.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface LossProxyOptions {
  /** Origin requests are forwarded to, e.g. https://api.github.com. */
  upstreamOrigin: string;
  /** Path patterns whose POST/PUT/PATCH requests get their response dropped after the upstream accepts. */
  dropPatterns: string[];
  /** Port 0 asks the OS for a free loopback port. */
  port?: number;
  fetchImpl?: typeof fetch;
}

export interface LossProxyStats {
  forwarded: number;
  /** Writes the upstream accepted (2xx) for which the client never received a response. */
  appliedThenDropped: number;
  /** Failures forwarded honestly, because dropping them would fabricate a lost write that never happened. */
  forwardedFailures: number;
  /** Requests that matched a drop pattern but whose upstream answer never arrived. */
  upstreamErrors: number;
  appliedPaths: string[];
}

export interface RunningLossProxy {
  port: number;
  origin: string;
  stats: () => LossProxyStats;
  stop: () => Promise<void>;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function startResponseLossProxy(options: LossProxyOptions): Promise<RunningLossProxy> {
  const stats: LossProxyStats = {
    forwarded: 0, appliedThenDropped: 0, forwardedFailures: 0, upstreamErrors: 0, appliedPaths: [],
  };
  const doFetch = options.fetchImpl ?? fetch;
  const origin = options.upstreamOrigin.replace(/\/+$/, "");

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void handle(request, response, Buffer.concat(chunks)).catch((error) => {
        stats.upstreamErrors++;
        if (!response.headersSent) {
          response.writeHead(502, { "content-type": "application/json" });
          response.end(JSON.stringify({ proxy: "upstream_error", detail: String(error instanceof Error ? error.message : error).slice(0, 200) }));
        }
      });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse, body: Buffer): Promise<void> {
    if (request.method === "GET" && request.url === "/__proxy/stats") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(stats));
      return;
    }
    const target = `${origin}${request.url ?? ""}`;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      // Host is re-derived by fetch; an unstitched host header is the classic way a proxy leaks the wrong
      // virtual host and the upstream answers 404 for reasons that have nothing to do with the fault.
      if (key.toLowerCase() === "host" || value === undefined) continue;
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    stats.forwarded++;
    const upstream = await doFetch(target, {
      method: request.method ?? "GET",
      headers,
      ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
    });
    const payload = Buffer.from(await upstream.arrayBuffer());
    const accepted = upstream.status >= 200 && upstream.status < 300;
    const requestPath = (request.url ?? "").split("?")[0] ?? "";
    const shouldDrop = WRITE_METHODS.has(request.method ?? "GET")
      && options.dropPatterns.some((pattern) => requestPath.includes(pattern));

    if (shouldDrop && accepted) {
      // The write exists upstream from this instant. Destroying the socket is the only honest simulation:
      // the client sees a transport failure while the remote effect is real and must be reconciled.
      stats.appliedThenDropped++;
      stats.appliedPaths.push(requestPath);
      const status = upstream.status;
      response.socket?.removeAllListeners("data");
      response.socket?.once("error", () => { /* the point of the exercise */ });
      response.socket?.destroy();
      void status;
      return;
    }
    if (shouldDrop && !accepted) stats.forwardedFailures++;

    const responseHeaders: Record<string, string | number> = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
    upstream.headers.forEach((value, key) => {
      if (["content-type", "transfer-encoding", "connection", "content-length"].includes(key.toLowerCase())) return;
      responseHeaders[key] = value;
    });
    response.writeHead(upstream.status, responseHeaders);
    response.end(payload);
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    stats: () => ({ ...stats, appliedPaths: [...stats.appliedPaths] }),
    stop: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
