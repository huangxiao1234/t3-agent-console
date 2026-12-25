import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const force = process.argv.includes("--force");
const source = fileURLToPath(new URL("../workflows/agent-console-step.ts", import.meta.url));
const dir = path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "workflows");
fs.mkdirSync(dir, { recursive: true });
const target = path.join(dir, path.basename(source));
if (!fs.existsSync(target)) {
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
} else if (!fs.readFileSync(source).equals(fs.readFileSync(target))) {
  if (!force) {
    console.error(`目标文件已存在且内容不同：${target}；如需覆盖请添加 --force`);
    process.exit(1);
  }
  fs.copyFileSync(source, target);
}
console.log("已安装 " + target + "，请确认目标 T3 服务已启用 Workflows。");
