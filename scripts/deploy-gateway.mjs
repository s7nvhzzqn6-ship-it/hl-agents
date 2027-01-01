#!/usr/bin/env node
/**
 * 构建并部署 Gateway 到远端服务器（单文件 bundle + public 静态资源）。
 *
 * 用法：
 *   node scripts/deploy-gateway.mjs --build-only
 *   node scripts/deploy-gateway.mjs --host 111.228.50.55 --user root
 *   HL_GATEWAY_DEPLOY_HOST=111.228.50.55 HL_GATEWAY_DEPLOY_PASSWORD=... node scripts/deploy-gateway.mjs
 *
 * 流程：本地 esbuild 打包 → 上传到远端临时目录 → 备份当前 dist/public → 原子替换 →
 * 重启 systemd 服务 → 健康检查；失败自动回滚到备份并重启。
 *
 * 认证：默认走 ssh key / ssh-agent；设置 HL_GATEWAY_DEPLOY_PASSWORD（或 --password）时
 * 通过 sshpass -e 传密码（需要本机有 sshpass；Windows 建议用 key 或在 WSL 中执行）。
 */
import { spawnSync } from "node:child_process";
import { cp, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STAGING_DIR = path.join(ROOT, "tmp", "gateway-deploy");

function parseArgs(argv) {
  const options = {
    buildOnly: false,
    skipBuild: false,
    dryRun: false,
    host: process.env.HL_GATEWAY_DEPLOY_HOST ?? "",
    user: process.env.HL_GATEWAY_DEPLOY_USER ?? "root",
    port: Number(process.env.HL_GATEWAY_DEPLOY_PORT ?? "22"),
    identity: process.env.HL_GATEWAY_DEPLOY_KEY ?? "",
    password: process.env.HL_GATEWAY_DEPLOY_PASSWORD ?? "",
    remoteDir: process.env.HL_GATEWAY_DEPLOY_DIR ?? "/opt/hl-gateway",
    service: process.env.HL_GATEWAY_DEPLOY_SERVICE ?? "hl-gateway",
    healthUrl: process.env.HL_GATEWAY_DEPLOY_HEALTH_URL ?? "http://127.0.0.1:2077/api/health",
    keepBackups: Number(process.env.HL_GATEWAY_DEPLOY_KEEP_BACKUPS ?? "10"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少值`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--build-only":
        options.buildOnly = true;
        break;
      case "--skip-build":
        options.skipBuild = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--host":
        options.host = next();
        break;
      case "--user":
        options.user = next();
        break;
      case "--port":
        options.port = Number(next());
        break;
      case "--identity":
        options.identity = next();
        break;
      case "--password":
        options.password = next();
        break;
      case "--remote-dir":
        options.remoteDir = next();
        break;
      case "--service":
        options.service = next();
        break;
      case "--health-url":
        options.healthUrl = next();
        break;
      case "--keep-backups":
        options.keepBackups = Number(next());
        break;
      case "--help":
      case "-h":
        console.log(
          [
            "用法: node scripts/deploy-gateway.mjs [选项]",
            "  --build-only            只构建到本地 tmp/gateway-deploy，不上传",
            "  --skip-build            复用已有构建产物",
            "  --dry-run               只打印将执行的命令，不实际执行",
            "  --host <host>           远端主机（或 HL_GATEWAY_DEPLOY_HOST）",
            "  --user <user>           SSH 用户，默认 root",
            "  --port <port>           SSH 端口，默认 22",
            "  --identity <file>       SSH 私钥路径",
            "  --password <password>   SSH 密码（需要 sshpass；建议用环境变量）",
            "  --remote-dir <dir>      远端部署目录，默认 /opt/hl-gateway",
            "  --service <name>        systemd 服务名，默认 hl-gateway",
            "  --health-url <url>      远端健康检查地址，默认 http://127.0.0.1:2077/api/health",
            "  --keep-backups <n>      远端保留最近几份备份，默认 10",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

async function buildBundle() {
  console.log("[deploy] 构建 Gateway bundle…");
  await rm(STAGING_DIR, { recursive: true, force: true });
  await mkdir(path.join(STAGING_DIR, "dist"), { recursive: true });
  await build({
    absWorkingDir: ROOT,
    entryPoints: ["packages/gateway/bin/hl-gateway.mjs"],
    outfile: path.join(STAGING_DIR, "dist", "hl-gateway.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    legalComments: "none",
    // ssh2 的可选原生加速模块，拿不到也能工作（与桌面端构建一致）
    external: ["cpu-features", "sharp"],
    loader: { ".py": "text", ".ps1": "text", ".cs": "text", ".swift": "text" },
    // 打进产物的 CJS 依赖（ws / web-push 等）仍可能需要 require
    banner: {
      js: [
        'import { createRequire as __hlCreateRequire } from "node:module";',
        'import { fileURLToPath as __hlFileURLToPath } from "node:url";',
        'import { dirname as __hlDirname } from "node:path";',
        "const require = __hlCreateRequire(import.meta.url);",
        "const __filename = __hlFileURLToPath(import.meta.url);",
        "const __dirname = __hlDirname(__filename);",
      ].join("\n"),
    },
    logLevel: "warning",
  });
  await cp(path.join(ROOT, "packages/gateway/public"), path.join(STAGING_DIR, "public"), { recursive: true });
  const bundle = path.join(STAGING_DIR, "dist", "hl-gateway.mjs");
  const info = await stat(bundle);
  console.log(`[deploy] 构建完成：${path.relative(ROOT, bundle)}（${(info.size / 1024).toFixed(1)} KB）`);
}

function run(command, args, { input, env, dryRun } = {}) {
  if (dryRun) {
    console.log(`[dry-run] ${command} ${args.join(" ")}`);
    return { status: 0, stdout: "", stderr: "" };
  }
  const result = spawnSync(command, args, {
    input,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error) {
    throw new Error(`无法执行 ${command}：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`${command} 执行失败（exit ${result.status}）${detail ? `：\n${detail}` : ""}`);
  }
  return result;
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function buildRemoteScript(options, incoming, backup) {
  const remoteDir = shellQuote(options.remoteDir);
  const service = shellQuote(options.service);
  const healthUrl = shellQuote(options.healthUrl);
  const keepBackups = Math.max(1, Math.floor(options.keepBackups));
  return `set -euo pipefail
REMOTE_DIR=${remoteDir}
INCOMING=${shellQuote(incoming)}
BACKUP=${shellQuote(backup)}
SERVICE=${service}
HEALTH_URL=${healthUrl}

mkdir -p "$BACKUP"
if [ -d "$REMOTE_DIR/dist" ]; then cp -a "$REMOTE_DIR/dist" "$BACKUP/dist"; fi
if [ -d "$REMOTE_DIR/public" ]; then cp -a "$REMOTE_DIR/public" "$BACKUP/public"; fi

rollback() {
  echo "[deploy] 健康检查失败，回滚到 $BACKUP" >&2
  rm -rf "$REMOTE_DIR/dist" "$REMOTE_DIR/public"
  if [ -d "$BACKUP/dist" ]; then cp -a "$BACKUP/dist" "$REMOTE_DIR/dist"; fi
  if [ -d "$BACKUP/public" ]; then cp -a "$BACKUP/public" "$REMOTE_DIR/public"; fi
  systemctl restart "$SERVICE" || true
}

rm -rf "$REMOTE_DIR/dist.new" "$REMOTE_DIR/public.new"
mv "$INCOMING/dist" "$REMOTE_DIR/dist.new"
mv "$INCOMING/public" "$REMOTE_DIR/public.new"
rm -rf "$REMOTE_DIR/dist" "$REMOTE_DIR/public"
mv "$REMOTE_DIR/dist.new" "$REMOTE_DIR/dist"
mv "$REMOTE_DIR/public.new" "$REMOTE_DIR/public"
chmod +x "$REMOTE_DIR/dist/hl-gateway.mjs" || true

systemctl restart "$SERVICE"
ok=0
for _ in $(seq 1 20); do
  if systemctl is-active --quiet "$SERVICE" && curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 1
done
if [ "$ok" != "1" ]; then
  rollback
  exit 1
fi

rm -rf "$INCOMING"
# 只保留最近 N 份备份
ls -1dt "$REMOTE_DIR/backup"/* 2>/dev/null | tail -n +$(( ${keepBackups} + 1 )) | xargs -r rm -rf
echo "[deploy] 部署成功：$(curl -fsS -m 3 "$HEALTH_URL")"
`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.skipBuild) {
    await buildBundle();
  } else {
    const bundle = path.join(STAGING_DIR, "dist", "hl-gateway.mjs");
    try {
      await stat(bundle);
    } catch {
      throw new Error(`找不到已有构建产物 ${bundle}，请先去掉 --skip-build 重新构建`);
    }
  }
  if (options.buildOnly) {
    console.log(`[deploy] 仅构建完成，产物目录：${STAGING_DIR}`);
    return;
  }
  if (!options.host) {
    throw new Error("缺少远端主机：请传 --host 或设置 HL_GATEWAY_DEPLOY_HOST（只构建请加 --build-only）");
  }

  const usePassword = Boolean(options.password);
  if (usePassword && !options.dryRun) {
    const probe = spawnSync("sshpass", ["-V"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      throw new Error(
        "使用密码部署需要本机安装 sshpass（Windows 请改用 SSH key，或在 WSL 中执行）；也可以改用 --identity 指定私钥。",
      );
    }
  }

  const target = `${options.user}@${options.host}`;
  const sshBase = [];
  if (options.port && options.port !== 22) sshBase.push("-p", String(options.port));
  if (options.identity) sshBase.push("-i", options.identity);
  sshBase.push("-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new");

  const scpBase = [];
  if (options.port && options.port !== 22) scpBase.push("-P", String(options.port));
  if (options.identity) scpBase.push("-i", options.identity);
  scpBase.push("-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new");

  const sshCommand = usePassword ? "sshpass" : "ssh";
  const sshPrefix = usePassword ? ["-e", "ssh", ...sshBase] : sshBase;
  const scpCommand = usePassword ? "sshpass" : "scp";
  const scpPrefix = usePassword ? ["-e", "scp", ...scpBase] : scpBase;
  const env = usePassword ? { SSHPASS: options.password } : undefined;

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const incoming = `${options.remoteDir}/.incoming-${timestamp}`;
  const backup = `${options.remoteDir}/backup/${timestamp}`;

  console.log(`[deploy] 目标：${target}:${options.remoteDir}（服务 ${options.service}）`);
  run(sshCommand, [...sshPrefix, target, `mkdir -p ${shellQuote(incoming)}`], { env, dryRun: options.dryRun });

  console.log("[deploy] 上传构建产物…");
  const localDist = path.join(STAGING_DIR, "dist").replace(/\\/g, "/");
  const localPublic = path.join(STAGING_DIR, "public").replace(/\\/g, "/");
  run(scpCommand, [...scpPrefix, "-r", "-q", localDist, localPublic, `${target}:${incoming}/`], {
    env,
    dryRun: options.dryRun,
  });

  console.log("[deploy] 备份、切换并重启服务…");
  const remoteScript = buildRemoteScript(options, incoming, backup);
  const result = run(sshCommand, [...sshPrefix, target, "bash -s"], {
    input: remoteScript,
    env,
    dryRun: options.dryRun,
  });
  if (result.stdout.trim()) console.log(result.stdout.trim());
  if (options.dryRun) {
    console.log("[dry-run] 远端脚本：\n" + remoteScript);
  }
}

main().catch((error) => {
  console.error(`[deploy] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
