// 启动 Electron：清除可能继承的 ELECTRON_RUN_AS_NODE；
// 在受限会话下 Electron 关闭沙箱后会静默崩溃（退出码 3 / 0x80000003），此时自动用 --no-sandbox 重试一次。
const { spawn } = require('child_process');
const electronPath = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const backendPort = env.WB_BACKEND_PORT || '8000';
const cdpPort = env.WB_CDP_PORT || '9223';
env.WB_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
env.WB_CDP_URL = `http://127.0.0.1:${cdpPort}`;

const extraArgs = process.argv.slice(2).filter((a) => a !== '--');

function run(argv) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code: code == null ? -1 : code, signal, elapsed: Date.now() - startedAt });
    };
    const child = spawn(electronPath, argv, { cwd: __dirname, env, stdio: 'inherit' });
    child.on('error', (err) => {
      console.error('[desktop] 无法启动 Electron：' + err.message);
      finish(-1, null);
    });
    child.on('exit', (code, signal) => finish(code, signal));
  });
}

(async () => {
  const baseArgs = ['.', ...extraArgs];
  let res = await run(baseArgs);

  // 首次启动若在很短时间内异常退出（常见于受限终端/沙箱会话），带 --no-sandbox 重试
  if (res.code !== 0 && res.elapsed < 20000 && !extraArgs.includes('--no-sandbox')) {
    console.log(`[desktop] Electron 首次启动异常退出（code=${res.code}，${res.elapsed}ms），正在以 --no-sandbox --disable-gpu 重试…`);
    res = await run([...baseArgs, '--no-sandbox', '--disable-gpu']);
  }

  if (res.code !== 0) {
    console.error(`[desktop] Electron 退出，code=${res.code}。`);
    console.error('[desktop] 可手动排查：node_modules\\electron\\dist\\electron.exe . --no-sandbox --disable-gpu');
    process.exit(1);
  }
  process.exit(0);
})();
