import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../contracts/', import.meta.url))
const sums = readFileSync(root + 'SHA256SUMS.txt', 'utf8').trim().split(/\r?\n/)
for (const line of sums) {
  const [, hash, path] = /^([a-f0-9]{64})  (.+)$/.exec(line)
  assert.equal(createHash('sha256').update(readFileSync(root + path)).digest('hex'), hash, path)
}
console.log('Verified', sums.length, 'contract hashes')

function run(program, args, folder = '', env = process.env) {
  const result = spawnSync(program, args, { cwd: root + folder, env, encoding: 'utf8', stdio: program === 'psql' ? 'pipe' : 'inherit' })
  if (result.error) throw result.error
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  assert.equal(result.status, 0, program)
  return result.stdout + result.stderr
}
const python = (dir, ...args) => run(process.env.PYTHON_BIN || 'python3', ['-B', ...args], dir)
python('', '-c', 'import jsonschema, importlib.metadata as m; assert int(m.version("jsonschema").split(".")[0]) >= 4')
python('', 'check_contract.py')
python('lab', '-m', 'unittest', '-v', 'test_workflow')
python('lab', 'demo.py')
python('paperclip', 'validate.py')
python('directory', '-m', 'unittest', '-v', 'test_directory')
python('directory', 'check_directory.py', '--date', '2026-12-26')

const db = 'pcx_smoke_' + randomBytes(10).toString('hex')
function psql(database, ...args) {
  const env = { ...process.env, PGDATABASE: database || process.env.PGDATABASE || 'postgres' }
  if (env.PCX_ADMIN_DATABASE_URL) {
    const uri = new URL(env.PCX_ADMIN_DATABASE_URL)
    if (database) {
      uri.pathname = '/' + database
      uri.searchParams.delete('dbname')
    }
    env.PGDATABASE = uri.toString()
  }
  return run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-d', env.PGDATABASE, ...args], 'db', env)
}
assert.match(psql(null, '-Atc', 'SHOW server_version_num'), /^16\d{4}\s*$/)
try {
  psql(null, '-c', 'CREATE DATABASE ' + db)
  const output = psql(db, '-f', '001_enterprise.sql', '-f', 'smoke.sql')
  assert.equal(output.match(/\bPASS \d\d /g)?.length, 22)
} finally {
  psql(null, '-c', 'DROP DATABASE IF EXISTS ' + db + ' WITH (FORCE)')
}
