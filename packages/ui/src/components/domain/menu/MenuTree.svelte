<script lang="ts">
  import type { EffectiveMenu, EffectivePage } from './menu-model';
  import { _ } from '$i18n';
  import MenuIcon from './MenuIcon.svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  let { items }: { items: EffectiveMenu[] } = $props();
  const rowClass = 'flex min-h-control-sm w-full items-center gap-2.5 border-l-2 px-2.5 py-1.5 text-left font-mono text-xs';
  const interactiveClass = 'hover:bg-carbon-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500';
</script>
{#snippet pageContents(page: EffectivePage)}
  <MenuIcon icon={page.icon} /><span class="min-w-0 break-words [overflow-wrap:anywhere]">{page.label}</span>
{/snippet}
{#snippet pageRow(page: EffectivePage)}
  {@const colour = page.active ? 'border-nexus-500 bg-nexus-500/10 text-nexus-300' : 'border-transparent text-zinc-300'}
  <div class={`${rowClass} ${colour}`} aria-current={page.active ? 'page' : undefined}>{@render pageContents(page)}</div>
{/snippet}
{#if !items.length}
  <p class="border border-dashed border-carbon-600 px-3 py-4 text-center font-mono text-xs text-zinc-500">{$_('menus.emptyPreview')}</p>
{:else}
<ul class="space-y-1" data-testid="menu-preview-tree">
  {#each items as item (item.id)}
    <li>
      {#if item.kind === 'page'}
        {@render pageRow(item)}
      {:else}
        <details open class="group">
          <summary class={`${rowClass} ${interactiveClass} cursor-pointer list-none ${item.active ? 'border-nexus-500 text-nexus-300' : 'border-transparent text-zinc-300'}`}>
            <MenuIcon icon={item.icon} /><span class="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{item.label}</span><ChevronDown class="h-3 w-3 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
          </summary>
          <ul class="ml-5 border-l border-carbon-600">
            {#each item.children as page (page.id)}<li>{@render pageRow(page)}</li>{/each}
          </ul>
        </details>
      {/if}
    </li>
  {/each}
</ul>
{/if}
