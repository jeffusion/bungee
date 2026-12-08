import { expect, test } from 'bun:test';
import { checkUiSpecSource } from '../../../checks/check-ui-spec';

const svelte = 'packages/ui/src/components/example.svelte';
const rules = (file: string, source: string) => checkUiSpecSource(file, source).map(finding => `${finding.line}:${finding.rule}`);

test('legacy class rule rejects nx buttons and inputs outside comments', () => {
  expect(rules(svelte, '<button class="nx-btn">Go</button><a class="nx-btn-primary" href="/">Home</a><b class="nx-btn-sm"/>')).toEqual([
    '1:forbidden-legacy-class', '1:forbidden-legacy-class', '1:forbidden-legacy-class',
  ]);
  expect(rules(svelte, '<input class="nx-input" /><i class="nx-input w-full"/>')).toEqual(['1:forbidden-legacy-class', '1:forbidden-legacy-class']);
  expect(checkUiSpecSource(svelte, '<!-- <button class="nx-btn"> --><Button variant="ghost">Go</Button><Input size="sm" />')).toEqual([]);
});

test('comment masking keeps template decoration text from hiding violations', () => {
  expect(rules(svelte, '<div>// TITLE</div><Button class="h-[34px]">Go</Button>')).toEqual(['1:forbidden-control-height-override']);
  expect(rules(svelte, '<script lang="ts">\n  // nx-btn-primary\n  const sizes = ["sm"];\n</script>\n<Button size="sm">Go</Button>')).toEqual([]);
});

test('root font size rule is owned by the app stylesheet only', () => {
  const css = 'packages/ui/src/app.css';
  expect(rules(css, 'html {\n  font-size: 14px;\n}')).toEqual([]);
  expect(rules('plugins/example/ui/custom.css', 'html {\n  font-size: 16px;\n}')).toEqual(['1:forbidden-root-font-size']);
  expect(rules(css, 'body {\n  font-size: 1rem;\n}\n/* html { font-size: 14px; } */')).toEqual([]);
  expect(rules(svelte, 'html { font-size: 14px; }')).toEqual([]);
});

test('arbitrary font size rule accepts tokens and responsive variants', () => {
  expect(rules(svelte, '<p class="text-[11px] sm:text-[9.5px] !text-[10px]">Label</p>')).toEqual([
    '1:forbidden-arbitrary-font-size', '1:forbidden-arbitrary-font-size', '1:forbidden-arbitrary-font-size',
  ]);
  expect(rules(svelte, '<p class="text-label sm:text-2xs !text-xs">Label</p>')).toEqual([]);
});

test('control height rule reads full tags and ignores layout boxes', () => {
  const violations = [
    '<Button class="h-[34px]">Save</Button>',
    '<Button class="sm:h-8">Save</Button>',
    '<Button\n  variant="ghost"\n  onclick={() => saved(true)}\n  class="!h-[26px]"\n>Go</Button>',
    '<Input class="h-7" />',
  ];
  for (const source of violations) {
    const line = String(source.slice(0, source.indexOf('class=')).split('\n').length);
    expect(rules(svelte, source)).toEqual([`${line}:forbidden-control-height-override`]);
  }
  expect(rules(svelte, '<Button\n  variant="ghost"\n  onclick={() => saved(true)}\n  class="!h-[26px]"\n>Go</Button>')).toEqual(['4:forbidden-control-height-override']);
  expect(rules(svelte, '<Button\n  variant="ghost"\n  onclick={() => saved(true)}\n  class="!h-[26px]"\n>Go</Button>\n<Input\n  class="min-h-[44px]"\n/>')).toEqual([
    '4:forbidden-control-height-override', '7:forbidden-control-height-override',
  ]);
  expect(checkUiSpecSource(svelte, '<Button size="sm" class="h-control-touch sm:h-control-sm">Go</Button><div class="h-[44px] max-h-[200px] min-h-0 h-auto"></div>')).toEqual([]);
});
