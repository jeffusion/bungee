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
  function lifecycle(node: HTMLElement) {
    const panel = node.parentElement;
    const trigger = document.getElementById(triggerId);
    const syncGeometry = () => {
      if (!panel || !trigger) return;
      const tr = trigger.getBoundingClientRect();
      const nextMinWidth = `${tr.width}px`;
      if (panel.style.minWidth !== nextMinWidth) panel.style.minWidth = nextMinWidth;
      const rawLeft = parseFloat(panel.style.left);
      if (!Number.isFinite(rawLeft)) return;
      const op = panel.offsetParent as HTMLElement | null;
      const originX = panel.style.position === 'fixed'
        ? 0
        : op && op !== document.body && op !== document.documentElement
          ? op.getBoundingClientRect().left + op.clientLeft
          : -window.scrollX;
      const delta = (tr.left - originX) - rawLeft;
      const nextMarginLeft = Math.abs(delta) <= 2 ? `${delta}px` : '';
      if (panel.style.marginLeft !== nextMarginLeft) panel.style.marginLeft = nextMarginLeft;
    };
    syncGeometry();
    const resizeObserver = trigger ? new ResizeObserver(syncGeometry) : null;
    if (trigger && resizeObserver) resizeObserver.observe(trigger);
    const styleObserver = panel ? new MutationObserver(syncGeometry) : null;
    if (panel && styleObserver) styleObserver.observe(panel, { attributes: true, attributeFilter: ['style'] });
    return { destroy() {
      resizeObserver?.disconnect();
      styleObserver?.disconnect();
      if (panel) {
        panel.style.minWidth = '';
        panel.style.marginLeft = '';
      }
      if ($confirmation?.opener && node.contains($confirmation.opener)) confirmation.update(value => value ? { ...value, opener: document.getElementById(triggerId) } : value);
    } };
  }
</script>
<svelte:window onhashchange={() => { open = false; }} />
<DropdownMenu.Root bind:open closeFocus={() => $confirmation ? null : document.getElementById(visible ? triggerId : 'header-more-trigger')}>
  <DropdownMenu.Trigger id={triggerId}
    class={`${baseClass} ${open ? openClass : item.active ? activeClass : idleClass}`}
    aria-label={item.label} data-active={item.active}>
    <span class={`inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center ${item.active ? 'text-nexus-500' : ''}`} aria-hidden="true">
      <MenuIcon icon={item.icon} />
    </span>
    <span>{item.label}</span>
    <ChevronDown class="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 group-data-[state=open]:rotate-180 group-data-[state=open]:text-zinc-200" aria-hidden="true" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" sideOffset={0} class="z-[60] max-h-[calc(100dvh-64px)] w-max min-w-0 !max-w-[min(320px,calc(100vw-24px))] overflow-y-auto border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
    <div use:lifecycle class="space-y-0.5">
      {#each item.children as page (page.id)}
        <DropdownMenu.Item href={page.href} aria-current={page.active ? 'page' : undefined} class={`min-h-control-md gap-2 border px-2.5 py-1.5 font-mono text-sm transition-colors ${page.active ? 'border-nexus-500/25 bg-nexus-500/10 text-zinc-50 data-[highlighted]:bg-nexus-500/15 data-[highlighted]:text-zinc-50' : 'border-transparent text-zinc-200 data-[highlighted]:bg-carbon-800 data-[highlighted]:text-zinc-50'}`}>
          <span class={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${page.active ? 'text-nexus-500' : ''}`} aria-hidden="true">
            <MenuIcon icon={page.icon} />
          </span>
          <span class="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{page.label}</span>
          {#if page.active}<span class="h-1 w-1 shrink-0 bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>{/if}
        </DropdownMenu.Item>
      {/each}
    </div>
  </DropdownMenu.Content>
</DropdownMenu.Root>
