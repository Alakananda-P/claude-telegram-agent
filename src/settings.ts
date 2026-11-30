/** Old ids per family. State stores only these (plus an optional family), so a rolled-back
 * version still accepts state.json; the newest model of the family is resolved at run time. */
export const MODELS = { fable: 'claude-fable-5-1', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } as const;
/** Ids of the removed non-Claude models (Gemini, Gemma, Grok, MiniMax, GPT and DeepSeek, plus the
 * OpenRouter Claude fallbacks). Frozen for validation only: old state.json settings and saved tasks may
 * still carry them, and rejecting them would quarantine that state. They never run; claudeSettings()
 * turns them into the default Claude model. */
export const LEGACY_EXTERNAL_MODELS: readonly string[] = Object.freeze([
  'gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemma-4-31b-it', 'grok-4.7', 'MiniMax-M3', 'MiniMax-M3.1-Flash',
  'openai/gpt-6.2-sol', 'deepseek/deepseek-v4.1-flash-1017',
  'anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-fable-5.2', 'anthropic/claude-opus-latest', 'google/gemma-4-31b-it:free',
]);
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORTS[number];
export interface AgentSettings { model: string; effort: Effort; fast: boolean; family?: string }
export function isLegacyExternalModel(id: string): boolean { return LEGACY_EXTERNAL_MODELS.includes(id); }
/** A Claude model id such as claude-opus-5-5 (the only kind the bot sends to the SDK). */
export function isClaudeModel(id: string): boolean { return /^claude-[a-z0-9-]{1,80}$/.test(id); }
/** Accepts stored settings, including legacy external ids (see LEGACY_EXTERNAL_MODELS), so old state still loads. */
export function validSettings(value: unknown): value is AgentSettings {
  const s = value as AgentSettings | undefined;
  return !!s && (Object.values(MODELS).includes(s.model as typeof MODELS.opus) || isLegacyExternalModel(s.model))
    && EFFORTS.includes(s.effort) && typeof s.fast === 'boolean'
    && (s.family === undefined || (typeof s.family === 'string' && /^[a-z]{1,32}$/.test(s.family)));
}
/** Family of a model id, e.g. claude-fable-5-2 -> fable. */
export function familyOf(id: string): string | undefined { return /^claude-([a-z]+)-/.exec(id)?.[1]; }
export function settingsFamily(s: AgentSettings): string { return s.family ?? familyOf(s.model) ?? 'opus'; }
/** The bot runs Claude only: settings with any non-Claude model id (a removed external model in old state,
 * a saved or retried task) run the default Claude model instead, keeping their effort and fast preference. */
export function claudeSettings(s: AgentSettings, fallback: { model: string; family?: string } = { model: MODELS.opus }): AgentSettings {
  if (isClaudeModel(s.model)) return s;
  const { family: _family, ...rest } = s;
  return { ...rest, model: fallback.model, ...(fallback.family ? { family: fallback.family } : {}) };
}
/** Rollback-safe stored form of a family choice: its old id, or the opus id plus the new optional family field. */
export function familySettings(family: string): { model: string; family?: string } {
  return Object.hasOwn(MODELS, family) ? { model: MODELS[family as keyof typeof MODELS] } : { model: MODELS.opus, family };
}
/** Models with fast-mode prices in the built-in table; the price book adds any the pricing page lists. */
export const FAST_MODELS = ['claude-fable-5-2', 'claude-opus-5-5'];
export function effectiveSettings(settings: AgentSettings, fastAllowed: (model: string) => boolean = model => FAST_MODELS.includes(model)): AgentSettings {
  return { ...settings, fast: settings.fast && fastAllowed(settings.model) };
}
/** Readable label for a Claude model id; any other id (e.g. an old external model in usage records) is shown as is. */
export function modelLabel(model: string): string {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') : model;
}
export function settingsLabel(settings: AgentSettings): string {
  // Callers pass settings that are already effective (fast and effort resolved for the model).
  const s = settings;
  return `${modelLabel(s.model)} · ${s.fast ? 'Fast' : 'Standard'} · ${s.effort} effort`;
}
