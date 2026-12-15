const target = process.platform === "win32"
  ? "./worker-integration.mjs"
  : "./worker-integration-posix.mjs";
await import(new URL(target, import.meta.url));
