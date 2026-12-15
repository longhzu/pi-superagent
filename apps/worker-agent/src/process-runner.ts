import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

const requestSchema = z.object({
  executable: z.string(), args: z.array(z.string()), cwd: z.string(), env: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().min(1000).max(300000),
  responsePath: z.string(), startedAt: z.string(),
});

async function main(): Promise<void> {
  const request = requestSchema.parse(JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")));
  let output = "";
  const child = spawn(request.executable, request.args, { cwd: request.cwd, env: request.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const append = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-1_000_000); };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  const exitCode = await new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  writeFileSync(request.responsePath, JSON.stringify({ exitCode, output, endedAt: new Date().toISOString() }), { encoding: "utf8", mode: 0o600 });
}

main().catch(() => { process.exitCode = 1; });
