// Local throwaway Postgres for RPC/RLS/race tests. Opt-in through
// PD_TEST_PG_PORT, loopback only: it can never reach a real project.
const { spawn } = require('node:child_process');

const port = process.env.PD_TEST_PG_PORT;
const psql = process.env.PD_TEST_PSQL || 'psql';
const skip = port ? false : 'set PD_TEST_PG_PORT (see tests/helpers/pg.js)';

function run(db, sql) {
  return new Promise((resolve, reject) => {
    const p = spawn(psql, ['-h', '127.0.0.1', '-p', port, '-U', 'postgres', '-d', db, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim()))));
    p.stdin.end(sql);
  });
}

module.exports = { run, skip };
