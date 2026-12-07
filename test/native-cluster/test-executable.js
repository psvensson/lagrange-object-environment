import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';

const name = process.argv[2];
assert(name, 'A cargo integration test name is required');
const matches = [];
for await (const line of createInterface({input: process.stdin})) {
  const row = JSON.parse(line);
  if (row.reason === 'compiler-artifact' && row.target.name === name && row.profile.test && row.executable) {
    matches.push(row.executable);
  }
}
assert.equal(matches.length, 1, 'Expected one compiled native action executable');
console.log(matches[0]);
