import 'dotenv/config';
import fs from 'node:fs';
import pg from 'pg';

const file = process.argv[2];
if (!file || !process.env.DATABASE_URL) {
  console.error('Использование: node scripts/migrate.js <sql-файл>, требуется DATABASE_URL');
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
console.log('База миграции:', new URL(process.env.DATABASE_URL).host);
try {
  await client.connect();
  await client.query(fs.readFileSync(file, 'utf8'));
  console.log('Применено:', file);
} catch (error) {
  console.error('Миграция не выполнена:', error.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
