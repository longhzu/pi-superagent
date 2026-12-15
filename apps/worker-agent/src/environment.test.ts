import { describe, expect, it } from "vitest";
import { scopedWorkerEnvironment } from "./environment.js";

describe("scoped Worker environment", () => {
  it("keeps PowerShell and application caches outside task workspaces", () => {
    const home = "C:\\PiSuperAgent\\worker-home";
    const environment = scopedWorkerEnvironment(home);
    expect(environment).toMatchObject({
      USERPROFILE: home,
      HOME: home,
      PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
      TEMP: `${home}\\tmp`,
      TMP: `${home}\\tmp`,
      PSModuleAnalysisCachePath: `${home}\\AppData\\Local\\Microsoft\\Windows\\PowerShell\\ModuleAnalysisCache`,
    });
    expect(environment.PSModuleAnalysisCachePath).not.toContain("C:\\PiSuperAgent\\work\\");
  });

  it("keeps a POSIX Worker home on POSIX separators so scoped paths really stay inside it", () => {
    // The defect this row exists for: a Windows separator under POSIX is a character in a filename, so the
    // scoped temp directory landed in a sibling named `worker-home\tmp` instead of inside the home.
    const home = "/home/operator/acceptance-tmp/rt-x/worker-home";
    const environment = scopedWorkerEnvironment(home);
    expect(environment.TEMP).toBe(`${home}/tmp`);
    expect(environment.TMP).toBe(`${home}/tmp`);
    expect(environment.APPDATA).toBe(`${home}/AppData/Roaming`);
    expect(environment.LOCALAPPDATA).toBe(`${home}/AppData/Local`);
    expect(environment.PSModuleAnalysisCachePath)
      .toBe(`${home}/AppData/Local/Microsoft/Windows/PowerShell/ModuleAnalysisCache`);
    for (const key of ["TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "PSModuleAnalysisCachePath"]) {
      expect(environment[key]).not.toContain("\\");
    }
  });

  it("does not double a trailing separator when the home already ends with one", () => {
    expect(scopedWorkerEnvironment("/var/lib/psa-worker/").TEMP).toBe("/var/lib/psa-worker/tmp");
    expect(scopedWorkerEnvironment("C:\\worker\\").TEMP).toBe("C:\\worker\\tmp");
  });

  it("uses the control-plane environment binding instead of ambient service values", () => {
    const environment = scopedWorkerEnvironment("C:\\worker", {
      PATH: "D:\\pinned-node;C:\\Windows\\System32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "C:\\Windows\\system32\\cmd.exe",
    });
    expect(environment.PATH).toBe("D:\\pinned-node;C:\\Windows\\System32");
    expect(environment.PATHEXT).toBe(".COM;.EXE;.BAT;.CMD");
    expect(environment.COMSPEC).toBe("C:\\Windows\\system32\\cmd.exe");
  });
});
