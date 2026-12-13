import { createInterface } from 'node:readline/promises';
import { hashPassword } from '../password.js';

const rl = createInterface({ input: process.stdin, output: process.stderr });
const pw = await rl.question('Придумайте пароль для входа (минимум 12 символов): ');
rl.close();
if (pw.length < 12) {
  console.error('Слишком короткий пароль.');
  process.exit(1);
}
const hash = await hashPassword(pw);
// Символ $ в .env и docker compose нужно экранировать удвоением.
console.log('\nСкопируйте эту строку в файл .env:\n');
console.log(`APP_PASSWORD_HASH='${hash}'`);
