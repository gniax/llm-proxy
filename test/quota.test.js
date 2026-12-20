'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { isQuotaMessage, parseResetAt } = require('../lib/quota');
const { extractJson } = require('../lib/json');

const NOW = new Date('2026-10-07T10:00:00').getTime();

test('detects quota messages returned as completions', () => {
  assert.ok(isQuotaMessage("You've hit your session limit · resets 3pm (Europe/Paris)"));
  assert.ok(isQuotaMessage('Claude AI usage limit reached|1791338400'));
  assert.ok(isQuotaMessage('RESOURCE_EXHAUSTED: quota exceeded'));
  assert.ok(isQuotaMessage("You've reached your usage limit. Try again in 2 hours 13 minutes."));
  assert.ok(!isQuotaMessage('{"ok":true}'));
  assert.ok(!isQuotaMessage(`Explication du rate limit reached côté API. ${'x'.repeat(800)}`));
});

test('an answer that talks about quotas is not a quota message', () => {
  assert.ok(!isQuotaMessage('{"suggestion":"Gère les nouveaux codes 404 et 429 côté UI"}'));
  assert.ok(!isQuotaMessage('{"suggestion":"Check why the limit reached banner stays"}'));
  assert.ok(!isQuotaMessage('Ajoute un test pour le code 429.'));
  assert.ok(isQuotaMessage('HTTP 429', { strict: false }));
});

test('parses clock resets', () => {
  const at = new Date(parseResetAt("You've hit your session limit · resets 3pm", NOW));
  assert.strictEqual(at.getHours(), 15);
  assert.strictEqual(at.getDate(), new Date(NOW).getDate());
  const next = new Date(parseResetAt('resets at 9:30', NOW));
  assert.strictEqual(next.getDate(), new Date(NOW).getDate() + 1);
  assert.strictEqual(next.getMinutes(), 30);
});

test('parses relative and epoch resets', () => {
  assert.strictEqual(parseResetAt('Try again in 2 hours 13 minutes', NOW), NOW + (2 * 60 + 13) * 60000);
  const epoch = NOW / 1000 + 7200;
  assert.strictEqual(parseResetAt(`usage limit reached|${epoch}`, NOW), epoch * 1000);
  assert.strictEqual(parseResetAt('quota exceeded', NOW, 3600000), NOW + 3600000);
});

test('extracts JSON from noisy completions', () => {
  assert.strictEqual(extractJson('```json\n{"a":1}\n```'), '{"a":1}');
  assert.strictEqual(extractJson('Voici: {"a":[1,2]} fin'), '{"a":[1,2]}');
  assert.strictEqual(extractJson('pas de json'), null);
});
