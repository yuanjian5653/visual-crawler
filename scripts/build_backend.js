#!/usr/bin/env node
// 构建 PyInstaller 后端到 build_backend/wb-backend/（wb-backend.exe + 依赖目录）。
// 用法：node scripts/build_backend.js  或 在 desktop 下 npm run build:backend
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'build_backend');
const WORK_DIR = path.join(ROOT, '.tmp', 'pyinstaller-build');

function findPython() {
  const cands = [];
  if (process.env.WB_PYTHON) cands.push(process.env.WB_PYTHON);
  const venv = path.join(ROOT, '.venv', 'Scripts', 'python.exe');
  if (process.platform === 'win32' && fs.existsSync(venv)) cands.push(venv);
  const venvPosix = path.join(ROOT, '.venv', 'bin', 'python');
  if (process.platform !== 'win32' && fs.existsSync(venvPosix)) cands.push(venvPosix);
  cands.push('python', 'py');
  for (const py of cands) {
    const args = py === 'py' ? ['-3', '-c', 'import PyInstaller, sys; print(sys.executable)'] : ['-c', 'import PyInstaller, sys; print(sys.executable)'];
    const r = spawnSync(py, args, { cwd: ROOT, encoding: 'utf8' });
    if (r.status === 0 && (r.stdout || '').trim()) return { exe: py, prefix: py === 'py' ? ['-3'] : [], resolved: (r.stdout || '').trim() };
  }
  return null;
}

const py = findPython();
if (!py) {
  console.error('[build:backend] 未找到安装了 PyInstaller 的 Python。请先执行：');
  console.error('  .venv\\Scripts\\python.exe -m pip install pyinstaller');
  process.exit(1);
}
console.log('[build:backend] 使用 Python：', py.resolved);

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(WORK_DIR, { recursive: true });

const spec = path.join(__dirname, 'wb_backend.spec');
const args = [
  ...py.prefix,
  '-m', 'PyInstaller',
  '--noconfirm', '--clean',
  '--distpath', OUT_DIR,
  '--workpath', WORK_DIR,
  '--log-level', 'WARN',
  spec,
];
console.log('[build:backend] 开始打包后端（首次约 1~3 分钟）…');
const r = spawnSync(py.exe, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
if (r.status !== 0) {
  console.error('[build:backend] PyInstaller 构建失败，退出码', r.status);
  process.exit(r.status || 1);
}
const exe = path.join(OUT_DIR, 'wb-backend', 'wb-backend.exe');
if (!fs.existsSync(exe)) {
  console.error('[build:backend] 未生成预期文件：' + exe);
  process.exit(1);
}
console.log('[build:backend] 完成：' + exe);
