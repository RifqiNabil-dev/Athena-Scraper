const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scriptName = process.argv[2];
if (!scriptName) {
  console.error('Usage: node run-script.cjs <scriptName> [args...]');
  process.exit(1);
}

const forwardArgs = process.argv.slice(3);
const serverDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverDir, '..', '..');
const distFile = path.join(serverDir, 'dist', 'scripts', `${scriptName}.js`);
const srcFile = path.join(serverDir, 'src', 'scripts', `${scriptName}.ts`);
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let result;
if (process.env.NODE_ENV === 'production' && fs.existsSync(distFile)) {
  result = spawnSync(process.execPath, [distFile, ...forwardArgs], {
    stdio: 'inherit',
    env: process.env,
  });
} else if (fs.existsSync(tsxCli) && fs.existsSync(srcFile)) {
  result = spawnSync(process.execPath, [tsxCli, srcFile, ...forwardArgs], {
    stdio: 'inherit',
    env: process.env,
  });
} else if (fs.existsSync(distFile)) {
  result = spawnSync(process.execPath, [distFile, ...forwardArgs], {
    stdio: 'inherit',
    env: process.env,
  });
} else {
  console.error(
    `[athena-scraper] Cannot locate script "${scriptName}" in src/scripts or dist/scripts.`
  );
  process.exit(1);
}

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
