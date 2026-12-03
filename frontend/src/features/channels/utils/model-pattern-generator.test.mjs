import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanModelName,
  getBaseModelName,
  getVendorKey,
  categorizeModels,
  generateRegexFromSelection,
} from './model-pattern-generator.ts';
import { matchesModelPattern } from './pattern.ts';

test('cleanModelName strips provider prefix and lowercases', () => {
  assert.equal(cleanModelName('anthropic/claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.equal(cleanModelName('deepseek-ai/DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash');
  assert.equal(cleanModelName('智谱/GLM-5.3'), 'glm-5.3');
});

test('getBaseModelName removes brackets and parentheses', () => {
  assert.equal(getBaseModelName('dots-studio/dots-3-note-preview(≈mimo-v2.6-flash)'), 'dots-3-note-preview');
  assert.equal(getBaseModelName('DeepSeek-V4-Flash[free]'), 'deepseek-v4-flash');
});

test('getVendorKey routes vendors without false matches on proxy annotations', () => {
  assert.equal(getVendorKey('dots-studio/dots-3-note-preview(≈mimo-v2.6-flash)'), 'other');
  assert.equal(getVendorKey('DeepSeek-V4-Flash[free]'), 'deepseek');
  assert.equal(getVendorKey('claude-sonnet-4-6@default'), 'claude');
  assert.equal(getVendorKey('智谱/GLM-5.3'), 'glm');
  assert.equal(getVendorKey('gpt-6.1-sol-openai-compact'), 'openai');
  assert.equal(getVendorKey('kimi-k3.1-pro'), 'kimi');
});

test('categorizeModels groups models by vendor preserving full original names', () => {
  const models = [
    'claude-sonnet-4-6',
    'claude-sonnet-4.6',
    'claude-3-5-haiku-20241022',
    '智谱/GLM-5.3',
    'kimi-k3.1-pro',
    'gpt-6.1-sol',
    'gpt-6.1-sol-openai-compact',
    'dots-studio/dots-3-note-preview(≈mimo-v2.6-flash)',
  ];

  const categories = categorizeModels(models);

  const claudeCat = categories.find((c) => c.key === 'claude');
  assert.ok(claudeCat);
  assert.deepEqual(claudeCat.models, [
    'claude-3-5-haiku-20241022',
    'claude-sonnet-4-6',
    'claude-sonnet-4.6',
  ]);

  const glmCat = categories.find((c) => c.key === 'glm');
  assert.ok(glmCat);
  assert.deepEqual(glmCat.models, ['智谱/GLM-5.3']);

  const kimiCat = categories.find((c) => c.key === 'kimi');
  assert.ok(kimiCat);
  assert.deepEqual(kimiCat.models, ['kimi-k3.1-pro']);

  const openaiCat = categories.find((c) => c.key === 'openai');
  assert.ok(openaiCat);
  assert.deepEqual(openaiCat.models, [
    'gpt-6.1-sol',
    'gpt-6.1-sol-openai-compact',
  ]);

  const otherCat = categories.find((c) => c.key === 'other');
  assert.ok(otherCat);
  assert.deepEqual(otherCat.models, ['dots-studio/dots-3-note-preview(≈mimo-v2.6-flash)']);
});

test('generateRegexFromSelection builds exact full-name regex and matches correctly', () => {
  const models = [
    'claude-sonnet-4-6',
    'claude-sonnet-4.6',
    'gpt-6.1-sol',
    'gpt-6.1-sol-openai-compact',
  ];
  const categories = categorizeModels(models);

  // Case 1: Select claude-sonnet-4-6 and gpt-6.1-sol
  const regex = generateRegexFromSelection(
    {
      excludeEnabled: false,
      excludeKeywords: '',
      categorySelections: {
        claude: ['claude-sonnet-4-6'],
        openai: ['gpt-6.1-sol'],
      },
    },
    categories
  );

  assert.equal(regex, '(?i)(?:claude-sonnet-4-6|gpt-6\\.1-sol)');

  // Validate exact matching behavior
  assert.ok(matchesModelPattern('claude-sonnet-4-6', regex));
  assert.equal(matchesModelPattern('claude-sonnet-4.6', regex), false);
  assert.equal(matchesModelPattern('claude-sonnet-4-6-thinking', regex), false);
  assert.ok(matchesModelPattern('gpt-6.1-sol', regex));
  assert.equal(matchesModelPattern('gpt-6.1-sol-openai-compact', regex), false);

  // Case 2: With keyword exclusion
  const regexWithExclude = generateRegexFromSelection(
    {
      excludeEnabled: true,
      excludeKeywords: 'compact',
      categorySelections: {
        openai: ['gpt-6.1-sol', 'gpt-6.1-sol-openai-compact'],
      },
    },
    categories
  );

  assert.equal(regexWithExclude, '(?i)(?!.*(compact))(?:gpt-6\\.1-sol|gpt-6\\.1-sol-openai-compact)');
  assert.ok(matchesModelPattern('gpt-6.1-sol', regexWithExclude));
  assert.equal(matchesModelPattern('gpt-6.1-sol-openai-compact', regexWithExclude), false);
});
