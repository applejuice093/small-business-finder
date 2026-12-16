import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCorsOrigins, parsePort } from '../src/lib/env.js';

test('parsePort accepts valid ports', () => {
  assert.equal(parsePort('3001', 80), 3001);
  assert.equal(parsePort(' 465 ', 587), 465);
  assert.equal(parsePort('65535', 1), 65535);
});

test('parsePort falls back on missing or invalid values', () => {
  assert.equal(parsePort(undefined, 587), 587);
  assert.equal(parsePort('', 587), 587);
  assert.equal(parsePort('abc', 587), 587);
  assert.equal(parsePort('58 7', 587), 587);
  assert.equal(parsePort('0', 587), 587);
  assert.equal(parsePort('70000', 587), 587);
  assert.equal(parsePort('-25', 587), 587);
  assert.equal(parsePort('3001.5', 587), 587);
});

test('parseCorsOrigins defaults to allowing any origin', () => {
  assert.deepEqual(parseCorsOrigins(undefined), { allowAny: true, origins: [] });
  assert.deepEqual(parseCorsOrigins(''), { allowAny: true, origins: [] });
  assert.deepEqual(parseCorsOrigins(' , '), { allowAny: true, origins: [] });
  assert.deepEqual(parseCorsOrigins('http://a.test,*'), { allowAny: true, origins: [] });
});

test('parseCorsOrigins trims entries and drops trailing slashes', () => {
  assert.deepEqual(parseCorsOrigins(' http://localhost:5173/ , https://app.example.com '), {
    allowAny: false,
    origins: ['http://localhost:5173', 'https://app.example.com'],
  });
});
