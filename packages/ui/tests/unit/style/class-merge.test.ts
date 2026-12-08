import { describe, expect, test } from 'bun:test';
import { cn, tv } from '../../../src/utils';

describe('cn keeps theme tokens apart from text colour', () => {
  test('a font-size token survives an explicit colour', () => {
    expect(cn('text-label text-black')).toBe('text-label text-black');
    expect(cn('text-zinc-200 text-label')).toBe('text-zinc-200 text-label');
    expect(cn('text-2xs text-zinc-300')).toBe('text-2xs text-zinc-300');
  });

  test('two font sizes still collapse to the last one', () => {
    expect(cn('text-label text-2xs')).toBe('text-2xs');
    expect(cn('text-label text-sm')).toBe('text-sm');
  });

  test('control size tokens merge inside their own group', () => {
    expect(cn('h-control-sm h-control-touch sm:h-control-sm')).toBe('h-control-touch sm:h-control-sm');
    expect(cn('w-control-md w-full')).toBe('w-full');
    expect(cn('min-h-control-md min-h-0')).toBe('min-h-0');
  });
});

describe('tv shares the same token knowledge as cn', () => {
  test('base font size and variant colour both survive', () => {
    const variants = tv({
      base: 'text-label',
      variants: { variant: { default: 'text-black', ghost: 'text-zinc-300' } },
      defaultVariants: { variant: 'default' },
    });
    expect(variants()).toContain('text-label');
    expect(variants()).toContain('text-black');
    expect(variants({ variant: 'ghost' })).toContain('text-zinc-300');
  });

  test('a size variant replaces the base font size', () => {
    const variants = tv({
      base: 'text-label',
      variants: { size: { sm: 'text-2xs', lg: 'text-sm' } },
    });
    expect(variants({ size: 'sm' })).toContain('text-2xs');
    expect(variants({ size: 'sm' })).not.toContain('text-label');
  });
});
