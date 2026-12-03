export interface ModelCategory {
  key: string; // e.g. "claude", "openai", "glm", "deepseek"
  name: string; // display name e.g. "Claude (Anthropic)"
  models: string[]; // unique full raw model names
}

export interface SelectionState {
  excludeEnabled: boolean;
  excludeKeywords: string; // e.g. "chat,mini"
  // map of category key -> array of selected raw model names
  categorySelections: Record<string, string[]>;
}

export function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanModelName(model: string): string {
  const parts = model.split('/');
  return (parts[parts.length - 1] || model).toLowerCase();
}

/**
 * Removes any parenthesized or bracketed text for safe vendor recognition.
 */
export function getBaseModelName(model: string): string {
  let name = cleanModelName(model);
  name = name.replace(/\([^)]*\)/g, '').trim();
  name = name.replace(/\[[^\]]*\]/g, '').trim();
  return name || model.toLowerCase();
}

interface VendorDefinition {
  key: string;
  name: string;
}

const VENDOR_DEFS: VendorDefinition[] = [
  { key: 'claude', name: 'Claude (Anthropic)' },
  { key: 'openai', name: 'GPT / Codex / Sora (OpenAI)' },
  { key: 'deepseek', name: 'DeepSeek' },
  { key: 'glm', name: 'GLM (智谱 / Zhipu)' },
  { key: 'gemini', name: 'Gemini / Gemma / Veo (Google)' },
  { key: 'grok', name: 'Grok (xAI)' },
  { key: 'qwen', name: 'Qwen (通义千问 / Alibaba)' },
  { key: 'kimi', name: 'Kimi (月之暗面 / Moonshot)' },
  { key: 'minimax', name: 'MiniMax' },
  { key: 'mimo', name: 'Mimo (Xiaomi / 小米)' },
  { key: 'other', name: '其他模型' },
];

/**
 * Determine vendor affiliation without being distracted by proxy annotations in parentheses/brackets.
 */
export function getVendorKey(rawModel: string): string {
  const parts = rawModel.split('/');
  const mainPart = parts[parts.length - 1] || rawModel;

  let sanitized = mainPart
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/@[^@]*/g, '')
    .toLowerCase()
    .trim();

  if (!sanitized) {
    sanitized = rawModel.toLowerCase();
  }

  if (sanitized.includes('claude')) return 'claude';
  if (
    sanitized.includes('gpt') ||
    sanitized.includes('codex') ||
    sanitized.includes('sora') ||
    sanitized.includes('chatgpt') ||
    sanitized.includes('o1') ||
    sanitized.includes('o3') ||
    sanitized.includes('o4')
  ) {
    return 'openai';
  }
  if (sanitized.includes('deepseek')) return 'deepseek';
  if (sanitized.includes('glm') || rawModel.includes('智谱') || rawModel.includes('zhipu')) return 'glm';
  if (sanitized.includes('gemini') || sanitized.includes('gemma') || sanitized.includes('veo')) return 'gemini';
  if (sanitized.includes('grok')) return 'grok';
  if (sanitized.includes('qwen') || rawModel.includes('千问')) return 'qwen';
  if (sanitized.includes('kimi') || sanitized.includes('moonshot')) return 'kimi';
  if (sanitized.includes('minimax')) return 'minimax';
  if (sanitized.includes('mimo')) return 'mimo';
  return 'other';
}

/**
 * Categorize all raw model names by major vendor.
 * Models are kept with their exact full names and sorted naturally.
 */
export function categorizeModels(allModelIds: string[]): ModelCategory[] {
  const uniqueModels = Array.from(new Set(allModelIds.map((m) => m.trim()))).filter(Boolean);

  const categoriesMap = new Map<string, string[]>();
  for (const v of VENDOR_DEFS) {
    categoriesMap.set(v.key, []);
  }

  for (const model of uniqueModels) {
    const vKey = getVendorKey(model);
    if (!categoriesMap.has(vKey)) {
      categoriesMap.set('other', categoriesMap.get('other') || []);
      categoriesMap.get('other')!.push(model);
    } else {
      categoriesMap.get(vKey)!.push(model);
    }
  }

  const result: ModelCategory[] = [];
  for (const v of VENDOR_DEFS) {
    const models = categoriesMap.get(v.key) || [];
    if (models.length === 0) continue;

    models.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    result.push({
      key: v.key,
      name: v.name,
      models,
    });
  }

  return result;
}

/**
 * Generate regular expression from the exact selected full model names.
 * Uses exact full-name matching for each selected model.
 */
export function generateRegexFromSelection(
  selection: SelectionState,
  categories: ModelCategory[]
): string {
  const selectedModels: string[] = [];

  for (const cat of categories) {
    const selected = selection.categorySelections[cat.key];
    if (selected && selected.length > 0) {
      selectedModels.push(...selected);
    }
  }

  if (selectedModels.length === 0) {
    return '';
  }

  const escapedModels = selectedModels.map(escapeRegexLiteral);
  const combinedBody = escapedModels.join('|');

  let excludePrefix = '';
  if (selection.excludeEnabled) {
    const rawKeywords = (selection.excludeKeywords ?? '')
      .split(/[,，|]/)
      .map((k) => k.trim())
      .filter(Boolean);

    if (rawKeywords.length > 0) {
      const escapedKeywords = rawKeywords.map(escapeRegexLiteral).join('|');
      excludePrefix = `(?!.*(${escapedKeywords}))`;
    }
  }

  return `(?i)${excludePrefix}(?:${combinedBody})`;
}
