import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const locales = [
  { locale: '', stage3: 'Stage 3 resolves an AI executor and calls generation, so it can dispatch a real provider.' },
  { locale: 'ja/', stage3: '第 3 段階は AI 実行器を解決して生成を呼ぶため、実際のプロバイダーを呼び出すことがある。' },
  { locale: 'zh-cn/', stage3: '第三阶段会解析 AI 执行器并调用生成，因此可能调用真实的提供商。' },
] as const;

describe('TEST-LD-11 heal label drift documentation (SPEC-LD-9)', () => {
  it.each(locales)('places two repair replay paragraphs immediately after Stage 3 for locale "$locale"', ({ locale, stage3 }) => {
    const document = readFileSync(new URL(`../../../website/src/content/docs/${locale}reference/cli/heal.md`, import.meta.url), 'utf8');
    const lines = document.split('\n');
    const start = lines.findIndex(line => /^## .+ \{#repair-model\}$/.test(line));
    expect(start, 'Repair model section').toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
    const paragraphs = lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim().split(/\n\s*\n/);
    const stage3Index = paragraphs.indexOf(stage3);
    expect(stage3Index, 'Stage 3 paragraph').toBeGreaterThanOrEqual(0);
    const following = paragraphs.slice(stage3Index + 1);

    // Preserve the existing secret-consent guidance after the two additions.
    expect(following).toHaveLength(5);
    if (locale === '') {
      expect(following.slice(0, 2)).toEqual([
        'During a repair replay, heal resolves an element whose intent has no quoted text with one extra instruction to the provider: the visible label may have been renamed. The provider can then propose the one element that fulfils the intent under a different name.',
        'Heal does not add this instruction for an intent with quoted text, and `run --resolve` never adds it. A proposed element is saved only after authorization.',
      ]);
    } else if (locale === 'ja/') {
      expect(following.slice(0, 2)).toEqual([
        '修復の再生では、引用のない意図の要素を解決するとき、heal はプロバイダーに指示を 1 つ追加する。表示名が変わっている可能性がある、という指示である。プロバイダーは、意図を果たす 1 つの要素を、別の名前のまま提案できる。',
        'heal は、引用のある意図にはこの指示を追加しない。`run --resolve` も追加しない。提案された要素は、承認の後にだけ保存される。',
      ]);
    } else {
      expect(following.slice(0, 2)).toEqual([
        '在修复回放中，heal 解析没有引文的意图所对应的元素时，会向提供商追加一条指令：可见标签可能已被改名。提供商随后可以提议满足该意图的那一个元素，即使它的名称已不同。',
        '对带引文的意图，heal 不会追加这条指令，`run --resolve` 也从不追加。被提议的元素只有在获得授权后才会保存。',
      ]);
    }
    expect(following[2]).toContain('`secret-name-invalid`');
  });
});
