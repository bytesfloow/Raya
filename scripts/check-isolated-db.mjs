import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const dbPath = process.argv[2] ?? join(process.cwd(), 'tmp', 'providers-models', 'isolated', 'raya.db')
const db = new DatabaseSync(dbPath)
const stateRows = db.prepare('select key, value from app_state').all()
const proposalRows = db.prepare('select kind, title, payload_json, changes_json, result_text from proposals').all()
const orgs = db.prepare('select name from organizations').all()
const tasks = db.prepare('select count(*) as n from tasks').get()
const keyFile = readFileSync(join(dirname(dbPath), 'raya-model-keys.json'), 'utf8')
const leaks = (text) => /placeholder-key|discard-this|apiKey\s*:/i.test(text)
console.log(
  JSON.stringify(
    {
      databasePath: dbPath,
      organizations: orgs.map((row) => row.name),
      taskCount: tasks.n,
      proposalCount: proposalRows.length,
      proposalLeaks: proposalRows.filter((row) =>
        leaks(`${row.payload_json} ${row.changes_json} ${row.result_text}`)
      ).length,
      stateKeys: stateRows.map((row) => row.key),
      stateLeaks: stateRows.filter((row) => leaks(row.value)).map((row) => row.key),
      keyFileHasCiphertext: /"keys"\s*:\s*\{[^}]+"/.test(keyFile),
      keyFilePlaintext: leaks(keyFile)
    },
    null,
    2
  )
)
db.close()
