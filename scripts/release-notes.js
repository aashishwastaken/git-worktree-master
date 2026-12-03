// Prints the CHANGELOG.md section for the version in package.json (used as GitHub release notes).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const { version } = require(path.join(root, 'package.json'));
const lines = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').split('\n');

const start = lines.findIndex((l) => l.trim() === `## ${version}`);
if (start < 0) {
  console.error(`CHANGELOG.md has no "## ${version}" section`);
  process.exit(1);
}
let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
if (end < 0) end = lines.length;
console.log(lines.slice(start + 1, end).join('\n').trim());
