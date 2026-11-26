import { requireRustWorkflow } from './rust-build.mjs';
import { spawnSync } from 'node:child_process';

requireRustWorkflow();

const result = spawnSync('cargo', ['test', '--manifest-path', 'spacetimedb/Cargo.toml', '--features', 'module-tests', '--lib', '--locked'], {
  stdio: 'inherit', windowsHide: true,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
