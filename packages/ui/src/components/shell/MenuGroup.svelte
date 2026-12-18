<script lang="ts">
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import { confirmation } from '$stores/confirmation';
  import MenuIcon from '$components/domain/menu/MenuIcon.svelte';
  import type { EffectiveGroup } from '$components/domain/menu/menu-model';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  let { item, baseClass, activeClass, openClass, idleClass, visible = true }: {
    item: EffectiveGroup;
    baseClass: string;
    activeClass: string;
    openClass: string;
    idleClass: string;
    visible?: boolean;
  } = $props();
  let open = $state(false);
  $effect(() => { if (!visible) open = false; });
  const triggerId = $derived(`menu-group-${encodeURIComponent(item.id)}`);
  function lifecycle(node: HTMLElement) { return { destroy() {
    if ($confirmation?.opener && node.contains($confirmation.opener)) confirmation.update(value => value ? { ...value, opener: document.getElementById(triggerId) } : value);
  } }; }
</script>
<svelte:window onhashchange={() => { open = false; }} />
<DropdownMenu.Root bind:open closeFocus={() => $confirmation ? null : document.getElementById(visible ? triggerId : 'header-more-trigger')}>
  <DropdownMenu.Trigger id={triggerId}
    class={`${baseClass} ${item.active ? activeClass : open ? openClass : idleClass}`}
    aria-label={item.label} data-active={item.active}>
    <span class={`inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center ${item.active ? 'text-nexus-500' : ''}`} aria-hidden="true">
      <MenuIcon icon={item.icon} />
    </span>
    <span>{item.label}</span>
    <ChevronDown class="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 group-data-[state=open]:rotate-180 group-data-[state=open]:text-zinc-200" aria-hidden="true" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" sideOffset={5} class="z-[60] max-h-[calc(100dvh-64px)] w-max min-w-[160px] !max-w-[min(320px,calc(100vw-24px))] overflow-y-auto border-carbon-500 bg-carbon-900 p-1 text-zinc-200 shadow-industrial-lg">
    <div use:lifecycle class="space-y-0.5">
      {#each item.children as page (page.id)}
        <DropdownMenu.Item href={page.href} aria-current={page.active ? 'page' : undefined} class={`min-h-control-md gap-2 px-2.5 py-1.5 text-label data-[highlighted]:bg-carbon-700 ${page.active ? 'bg-nexus-500/10 text-nexus-300 data-[highlighted]:text-nexus-300' : 'data-[highlighted]:text-zinc-100'}`}>
          <span class={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${page.active ? 'text-nexus-500' : ''}`} aria-hidden="true">
            <MenuIcon icon={page.icon} />
          </span>
          <span class="break-words [overflow-wrap:anywhere]">{page.label}</span>
        </DropdownMenu.Item>
      {/each}
    </div>
  </DropdownMenu.Content>
</DropdownMenu.Root>
