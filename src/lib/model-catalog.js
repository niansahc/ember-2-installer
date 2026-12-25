// The language models the model screen offers, shared by the real and demo handlers.

const RECOMMENDED_MODELS = [
  { id: 'qwen3:4b', name: 'Qwen 3 4B', desc: 'For graphics cards with less than 8 GB of memory. Low-memory Qwen 3 variant for older or modest hardware. Evaluated on Ember-specific prompts; competitive with qwen3:8b at lower resource requirements.', size: '~2.5 GB' },
  { id: 'qwen3:8b', name: 'Qwen 3 8B', desc: 'Needs 8 GB of graphics memory. Pareto winner across evaluated dimensions for Ember — strongest preference expression and memory grounding at this footprint.', size: '~4.9 GB', recommended: true },
  { id: 'qwen3:14b', name: 'Qwen 3 14B', desc: 'Needs 16 GB of graphics memory. Higher-capability dense Qwen 3 variant. Recommended on architecture and hardware fit; not yet evaluated on Ember-specific prompts.', size: '~9 GB' },
  { id: 'qwen3:30b-a3b', name: 'Qwen 3 30B MoE', desc: 'Needs 24 GB of graphics memory. Faster per-token inference than qwen3:14b at comparable quality because only 3B parameters activate per token. Largest disk footprint. Not yet evaluated on Ember-specific prompts.', size: '~18 GB' },
]

module.exports = { RECOMMENDED_MODELS }
