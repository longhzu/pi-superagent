import { createServer, request as httpRequest } from "node:http";

const targetPort = Number(process.env.PI_SUPERAGENT_TARGET_PORT ?? 4337);
const targetHost = `127.0.0.1:${targetPort}`;
const port = Number(process.env.PORT ?? 4340);
const server = createServer((request, response) => {
  const headers = { ...request.headers, host: targetHost };
  if (headers.origin) headers.origin = `http://${targetHost}`;
  const upstream = httpRequest({
    hostname: "127.0.0.1", port: targetPort, path: request.url, method: request.method, headers,
  }, (up) => {
    const out = { ...up.headers };
    if (out["set-cookie"]) out["set-cookie"] = out["set-cookie"].map((cookie) => cookie.replace(/;\s*Domain=[^;]+/i, ""));
    response.writeHead(up.statusCode ?? 502, out);
    up.pipe(response);
  });
  upstream.on("error", (error) => { response.writeHead(502, { "content-type": "text/plain" }); response.end(String(error)); });
  request.pipe(upstream);
});
server.listen(port, "127.0.0.1", () => console.log(`PANEL_PREVIEW_PROXY http://127.0.0.1:${port} -> http://${targetHost}`));