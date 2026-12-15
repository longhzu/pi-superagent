// The Worker home is scoped so caches cannot leak into a task workspace, but the separator has to match the
// home that was handed in. Under POSIX a backslash is an ordinary character in a name, not a separator: a
// Linux acceptance run grew a sibling directory literally called `worker-home\tmp` and put the Node compile
// cache inside it, which is the isolation this function exists to provide, quietly missed. The separator is
// taken from the shape of the home rather than from the host, so the same input always gives the same answer.
function scopeJoin(home: string, ...parts: string[]): string {
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(home) ? "\\" : "/";
  return [home.replace(/[\\/]+$/, ""), ...parts].join(separator);
}

export function scopedWorkerEnvironment(workerHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const localAppData = scopeJoin(workerHome, "AppData", "Local");
  return {
    PATH: base.PATH ?? "",
    PATHEXT: base.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
    SYSTEMROOT: base.SYSTEMROOT ?? "C:\\Windows",
    COMSPEC: base.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe",
    USERPROFILE: workerHome,
    HOME: workerHome,
    APPDATA: scopeJoin(workerHome, "AppData", "Roaming"),
    LOCALAPPDATA: localAppData,
    TEMP: scopeJoin(workerHome, "tmp"),
    TMP: scopeJoin(workerHome, "tmp"),
    PSModuleAnalysisCachePath: scopeJoin(localAppData, "Microsoft", "Windows", "PowerShell", "ModuleAnalysisCache"),
  };
}
