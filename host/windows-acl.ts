import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const system = (program: string) => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", program);
// These idempotent ACL operations can time out during process startup on a busy machine.
export function runAclCommand(program: string, args: string[]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return execFileSync(program, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT" || attempt === 1) throw error;
    }
  }
}

let sid: string | undefined;
export function windowsUserSid() {
  if (sid) return sid;
  const output = runAclCommand(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  const found = /"(S-1-\d+(?:-\d+)+)"/.exec(output)?.[1];
  if (!found) throw new Error("无法取得当前 Windows 用户 SID");
  return (sid = found);
}

let executable: string | undefined;
export function aclHelper() {
  if (executable) return executable;
  const directory = path.resolve(
    process.env.AGENT_AUTOLOOP_HOME ?? path.join(homedir(), ".agent-autoloop"),
    "acl-cache",
  );
  const source = readFileSync(path.join(import.meta.dirname, "windows-acl.cs"));
  const hash = createHash("sha256").update(source).digest("hex");
  const output = path.join(directory, `acl-${hash}.exe`);
  mkdirSync(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new Error("ACL 缓存路径必须是普通目录");
  const ready = () => {
    const file = lstatSync(output, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error("ACL 缓存程序必须是普通文件");
    return !!file;
  };
  if (ready()) return (executable = output);
  runAclCommand(system("icacls.exe"), [directory, "/inheritance:r", "/grant:r", `*${windowsUserSid()}:(OI)(CI)F`]);
  // A process crash releases the SQLite lock, even if it never gets to clean up its staging files.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  using lock = new DatabaseSync(path.join(directory, "compile.db"), { timeout: 65_000 });
  lock.exec("BEGIN IMMEDIATE");
  if (ready()) return (executable = output);
  const staging = path.join(directory, `compile-${randomUUID()}`);
  try {
    const compiler = ["Framework64", "Framework"]
      .map((framework) =>
        path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", framework, "v4.0.30319", "csc.exe"),
      )
      .find(existsSync);
    if (!compiler) throw new Error("Windows 需要系统自带的 .NET Framework 4.x 编译器");
    writeFileSync(`${staging}.cs`, source, { flag: "wx" });
    runAclCommand(compiler, ["/nologo", "/target:exe", `/out:${staging}.exe`, `${staging}.cs`]);
    renameSync(`${staging}.exe`, output);
    return (executable = output);
  } finally {
    rmSync(`${staging}.cs`, { force: true });
    rmSync(`${staging}.exe`, { force: true });
  }
}
