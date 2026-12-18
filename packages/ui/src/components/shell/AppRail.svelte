<script lang="ts">
  import { onDestroy } from 'svelte';
  import { fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { autoUpdate, computePosition, offset, shift } from '@floating-ui/dom';
  import { _, isLoading, locale, SUPPORTED_LOCALES, switchLocale } from '$i18n';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import * as Tooltip from '$components/ui/tooltip';
  import { confirmation } from '$stores/confirmation';
  import { railPinned } from '$stores/shell-layout';
  import type { RuntimeStatus } from '$stores/shell-layout';
  import MenuIcon from '$components/domain/menu/MenuIcon.svelte';
  import SystemUpdates from '$components/domain/system/SystemUpdates.svelte';
  import type { EffectiveMenu } from '$components/domain/menu/menu-model';
  import Languages from 'lucide-svelte/icons/languages';
  import LogOut from 'lucide-svelte/icons/log-out';
  import PanelTop from 'lucide-svelte/icons/panel-top';
  import Pin from 'lucide-svelte/icons/pin';
  import PinOff from 'lucide-svelte/icons/pin-off';
  import { version } from '../../../../../package.json';

  let {
    items, runtimeStatus, showLogout, logoutBusy = false, onLogout, onSwitchToTopbar, onExpandedChange,
  }: {
    items: EffectiveMenu[];
    runtimeStatus: RuntimeStatus;
    showLogout: boolean;
    logoutBusy?: boolean;
    onLogout: (opener: HTMLElement) => void | Promise<void>;
    onSwitchToTopbar: () => void;
    onExpandedChange?: (expanded: boolean) => void;
  } = $props();
  let languageOpen = $state(false);
  let subOpen = $state(false);
  let activeGroupId = $state<string | null>(null);
  let brand: HTMLAnchorElement | null = $state(null);
  let railRoot = $state<HTMLElement | null>(null);
  const groupAnchors = new Map<string, HTMLButtonElement>();
  let overlayPanel = $state<HTMLElement | null>(null);
  let overlayCoords = $state<{ x: number; y: number; ready: boolean }>({ x: 64, y: 8, ready: false });
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let tip = $state<{ anchor: HTMLElement | null; label: string; placement: 'right' | 'bottom'; offset: number }>(
    { anchor: null, label: '', placement: 'right', offset: 16 },
  );
  const tipId = $props.id();
  let tipOpen = $state(false);

  const groups = $derived(items.filter((item): item is Extract<EffectiveMenu, { kind: 'group' }> => item.kind === 'group'));
  const activeGroup = $derived(groups.find(group => group.id === activeGroupId) ?? null);
  const dockedSubpanel = $derived($railPinned && subOpen && !!activeGroup);
  const overlaySubpanel = $derived(!$railPinned && subOpen && !!activeGroup);
  const runtimeLabel = $derived($isLoading ? '' : runtimeStatus.state === 'degraded'
    ? $_('header.runtimeDegraded')
    : runtimeStatus.state === 'syncing'
      ? $_('header.runtimeSyncing')
      : $_('header.runtimeOnline'));
  const runtimeDotClass = $derived(runtimeStatus.state === 'degraded'
    ? 'bg-amber-400 shadow-glow-amber'
    : runtimeStatus.state === 'syncing'
      ? 'bg-zinc-500'
      : 'bg-emerald-400 shadow-glow-emerald');
  const runtimeTooltip = $derived(runtimeStatus.workers !== null
    ? `${runtimeLabel} · ${runtimeStatus.workers}W`
    : runtimeLabel);
  const kindTransitions = $derived(items.reduce((count, item, index) => (
    index > 0 && item.kind !== items[index - 1].kind ? count + 1 : count
  ), 0));
  function showDividerBefore(index: number): boolean {
    if (index === 0) return false;
    const prev = items[index - 1];
    const curr = items[index];
    if (kindTransitions === 1) return prev.kind !== curr.kind;
    return prev.kind === 'group' && curr.kind === 'page';
  }

  $effect(() => { onExpandedChange?.(dockedSubpanel); });
  $effect(() => {
    if (!overlaySubpanel || !activeGroupId || !overlayPanel) {
      overlayCoords.ready = false;
      return;
    }
    const anchor = groupAnchors.get(activeGroupId);
    if (!anchor) return;
    let active = true;
    const stop = autoUpdate(anchor, overlayPanel, () => {
      void computePosition(anchor, overlayPanel!, {
        placement: 'right-start', strategy: 'fixed',
        middleware: [
          offset(({ rects, elements }) => {
            const firstItem = elements.floating.querySelector<HTMLElement>('nav > a');
            if (!firstItem) return { mainAxis: 18, crossAxis: -38 };
            const floatingRect = elements.floating.getBoundingClientRect();
            const itemRect = firstItem.getBoundingClientRect();
            const itemTop = itemRect.top - floatingRect.top;
            return {
              mainAxis: 18,
              crossAxis: -(itemTop + (itemRect.height - rects.reference.height) / 2),
            };
          }),
          shift({ padding: 8 }),
        ],
      }).then(({ x, y }) => {
        if (active) overlayCoords = { x: Math.round(x), y: Math.round(y), ready: true };
      });
    });
    return () => { active = false; stop(); };
  });
  function trackGroupAnchor(node: HTMLButtonElement, id: string) {
    groupAnchors.set(id, node);
    return { destroy() { if (groupAnchors.get(id) === node) groupAnchors.delete(id); } };
  }
  $effect(() => {
    if (!$railPinned) return;
    const current = items.find(item => item.active && item.kind === 'group') ?? groups[0];
    if (current && current.kind === 'group' && !subOpen) { activeGroupId = current.id; subOpen = true; }
    else if (!current && subOpen) subOpen = false;
  });
  onDestroy(() => { clearTimeout(closeTimer); clearTimeout(tipTimer); });

  function cancelClose() {
    if (closeTimer !== undefined) { clearTimeout(closeTimer); closeTimer = undefined; }
  }
  function openGroup(id: string) {
    cancelClose();
    hideTip();
    activeGroupId = id;
    subOpen = true;
  }
  function scheduleClose() {
    if ($railPinned) return;
    cancelClose();
    closeTimer = setTimeout(() => { closeTimer = undefined; if (!$railPinned) { subOpen = false; activeGroupId = null; } }, 140);
  }
  function closeImmediate() {
    cancelClose();
    if (!$railPinned) { subOpen = false; activeGroupId = null; }
  }
  function togglePin() {
    railPinned.toggle();
  }
  function toggleGroup(id: string) {
    cancelClose();
    if ($railPinned) {
      if (subOpen && activeGroupId === id) { subOpen = false; activeGroupId = null; railPinned.set(false); }
      else { activeGroupId = id; subOpen = true; }
      return;
    }
    activeGroupId = id;
    subOpen = true;
  }
  function selectPage() {
    if (!$railPinned) closeImmediate();
  }
  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && subOpen && !$railPinned && !$confirmation) closeImmediate();
  }
  function onWindowPointerDown(event: PointerEvent) {
    if (overlaySubpanel && railRoot && !railRoot.contains(event.target as Node)) closeImmediate();
  }
  function clearTipTimer() { if (tipTimer !== undefined) { clearTimeout(tipTimer); tipTimer = undefined; } }
  function hideTip() { clearTipTimer(); tipOpen = false; tip.anchor = null; }
  function showTipDelayed(anchor: HTMLElement, label: string, placement: 'right' | 'bottom' = 'right', offset = 16) {
    clearTipTimer();
    scheduleClose();
    if (overlaySubpanel) { hideTip(); return; }
    tip = { anchor, label, placement, offset };
    tipTimer = setTimeout(() => { tipOpen = true; tipTimer = undefined; }, 140);
  }
  function showTipNow(anchor: HTMLElement, label: string, placement: 'right' | 'bottom' = 'right', offset = 16) {
    clearTipTimer();
    if (overlaySubpanel) { hideTip(); return; }
    tip = { anchor, label, placement, offset };
    tipOpen = true;
  }
  const railButtonClass = 'flex h-9 w-9 shrink-0 items-center justify-center border border-transparent text-zinc-400 transition-colors hover:border-carbon-600 hover:bg-carbon-800 hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500';
  const tooltipContentClass = 'z-[70] whitespace-nowrap border border-carbon-500 bg-carbon-800 px-2.5 py-1 font-mono text-label text-zinc-100 shadow-industrial';
</script>

{#snippet subpanelBody(floating: boolean)}
  {#if activeGroup}
    <div class={`flex items-center justify-between gap-2 border-b border-carbon-700/70 px-3 ${floating ? 'h-[32px]' : 'h-[36px]'}`}>
      <div class="flex min-w-0 items-center">
        <span class="truncate font-mono text-2xs font-normal uppercase tracking-[0.08em] text-zinc-500">{activeGroup.label}</span>
      </div>
      <button type="button" data-testid="rail-pin-button" aria-pressed={$railPinned}
        aria-label={$railPinned ? $_('header.unpinSubmenu') : $_('header.pinSubmenu')}
        onclick={() => { hideTip(); togglePin(); }}
        onpointerenter={event => showTipNow(event.currentTarget, $railPinned ? $_('header.railHintPinned') : $_('header.railHintAuto'), 'bottom', 8)}
        onpointerleave={hideTip} onfocus={event => showTipNow(event.currentTarget, $railPinned ? $_('header.railHintPinned') : $_('header.railHintAuto'), 'bottom', 8)} onblur={hideTip}
        class={`flex h-5 w-5 shrink-0 items-center justify-center border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-nexus-500 ${$railPinned
          ? 'border-nexus-500/40 bg-nexus-500/15 text-nexus-300'
          : 'border-transparent text-zinc-500/80 hover:border-carbon-600 hover:bg-carbon-800 hover:text-zinc-200'}`}>
        {#if $railPinned}<PinOff class="h-3 w-3" aria-hidden="true" />{:else}<Pin class="h-3 w-3" aria-hidden="true" />{/if}
      </button>
    </div>
    <nav aria-label={activeGroup.label} class={`min-h-0 flex-1 space-y-0.5 overflow-y-auto ${floating ? 'p-1.5' : 'p-2'}`}>
      {#each activeGroup.children as page (page.id)}
        <a href={page.href} aria-current={page.active ? 'page' : undefined} onclick={selectPage}
          class={`flex min-h-control-md items-center gap-2 border px-2.5 py-1.5 font-mono text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500 ${page.active
            ? 'border-nexus-500/25 bg-nexus-500/10 text-zinc-50'
            : 'border-transparent text-zinc-200 hover:bg-carbon-800 hover:text-zinc-50'}`}>
          <MenuIcon icon={page.icon} />
          <span class="min-w-0 flex-1 truncate">{page.label}</span>
          {#if page.active}<span class="h-1 w-1 shrink-0 bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>{/if}
        </a>
      {/each}
    </nav>
  {/if}
{/snippet}

<svelte:window onkeydown={onWindowKeydown} onpointerdown={onWindowPointerDown} onhashchange={() => { languageOpen = false; closeImmediate(); hideTip(); }} />

{#if !$isLoading}
  <aside bind:this={railRoot} data-testid="app-rail" class="sticky top-0 z-[45] flex h-dvh min-w-0 shrink-0 select-none"
    style="padding-top: env(safe-area-inset-top); padding-left: env(safe-area-inset-left)">
    <!-- 56px icon rail -->
    <div class="relative z-30 flex w-[56px] shrink-0 flex-col items-center border-r border-carbon-600 bg-carbon-950 py-3"
      onpointerleave={scheduleClose}>
      <a bind:this={brand} href="/#/" aria-label="BUNGEE"
        onpointerenter={event => showTipDelayed(event.currentTarget, `BUNGEE · v${version}`)}
        onpointerleave={hideTip} onfocus={event => showTipNow(event.currentTarget, `BUNGEE · v${version}`)} onblur={hideTip}
        class="flex h-8 w-8 shrink-0 items-center justify-center border border-nexus-500/50 bg-carbon-900 text-nexus-500 transition-colors hover:border-nexus-500 hover:bg-carbon-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-[17px] w-[17px]" fill="none" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M13 3L5 13h6l-1 8l8-11h-6l1-7z" /></svg>
      </a>
      <span class="my-2.5 h-px w-6 shrink-0 bg-carbon-700" aria-hidden="true"></span>

      <nav aria-label={$_('header.navigation')} class="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto overflow-x-hidden px-2 py-1">
        {#each items as item, index (item.id)}
          {#if showDividerBefore(index)}<span class="my-1 h-px w-4 shrink-0 bg-carbon-700/80" aria-hidden="true"></span>{/if}
          {#if item.kind === 'page'}
            <a href={item.href} aria-current={item.active ? 'page' : undefined} onclick={selectPage}
              data-testid={`rail-page-${item.id}`}
              onpointerenter={event => showTipDelayed(event.currentTarget, item.label)}
              onpointerleave={hideTip} onfocus={event => showTipNow(event.currentTarget, item.label)} onblur={hideTip}
              class={`rail-item relative ${railButtonClass} ${item.active ? '!border-nexus-500/45 !bg-nexus-500/15 !text-nexus-300' : ''}`}>
              <MenuIcon icon={item.icon} />
            </a>
          {:else}
            <button type="button" data-testid={`rail-group-${item.id}`} use:trackGroupAnchor={item.id}
              aria-expanded={subOpen && activeGroupId === item.id} aria-label={item.label}
              onpointerenter={event => {
                if (!$railPinned) { openGroup(item.id); hideTip(); }
                else { showTipDelayed(event.currentTarget, item.label); }
              }}
              onpointerleave={scheduleClose}
              onclick={() => toggleGroup(item.id)}
              onfocus={event => { if ($railPinned) showTipNow(event.currentTarget, item.label); }} onblur={hideTip}
              class={`rail-item relative ${railButtonClass} ${item.active
                ? '!border-nexus-500/45 !bg-nexus-500/15 !text-nexus-300'
                : subOpen && activeGroupId === item.id
                  ? '!border-carbon-500 !bg-carbon-800 !text-zinc-100'
                  : ''}`}>
              <MenuIcon icon={item.icon} />
              <span class={`absolute bottom-[5px] right-[5px] h-1 w-1 ${item.active ? 'bg-nexus-400' : 'bg-zinc-400/80'}`} aria-hidden="true"></span>
            </button>
          {/if}
        {/each}
      </nav>

      <div class="mt-auto flex w-full shrink-0 flex-col items-center gap-1 border-t border-carbon-700 px-2 pt-2.5"
        onpointerleave={scheduleClose}>
        <span class="flex h-9 w-9 items-center justify-center" role="status" aria-label={runtimeTooltip}
          onpointerenter={event => showTipDelayed(event.currentTarget, runtimeTooltip)}
          onpointerleave={hideTip}>
          <span class={`live-dot h-2 w-2 shrink-0 rounded-full ${runtimeDotClass}`} aria-hidden="true"></span>
        </span>
        <SystemUpdates mode="rail" returnFocus={brand} />
        <button data-testid="shell-layout-toggle" type="button"
          aria-label={$_('header.switchToTopbar')} onclick={() => { hideTip(); onSwitchToTopbar(); }}
          onpointerenter={event => showTipDelayed(event.currentTarget, $_('header.switchToTopbar'))}
          onpointerleave={hideTip} onfocus={event => showTipNow(event.currentTarget, $_('header.switchToTopbar'))} onblur={hideTip} class={railButtonClass}>
          <PanelTop class="h-4 w-4" aria-hidden="true" />
        </button>
        <DropdownMenu.Root bind:open={languageOpen}>
          <DropdownMenu.Trigger id="header-language-trigger" aria-label={$_('header.language')}
            title={`${$_('header.language')} · ${SUPPORTED_LOCALES.find(item => item.code === $locale)?.name ?? $locale}`}
            onpointerenter={event => { if (!$railPinned || !languageOpen) showTipDelayed(event.currentTarget, $_('header.language')); }}
            onpointerleave={hideTip} class={`${railButtonClass} ${languageOpen ? 'border-nexus-500/40 bg-nexus-500/10 text-nexus-300' : ''}`}>
            <Languages class="h-4 w-4" aria-hidden="true" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content data-testid="header-language-menu" side="right" align="end" sideOffset={18}
            class="z-[60] min-w-36 border-carbon-500 bg-carbon-900 p-1 text-zinc-200 shadow-industrial-lg">
            <DropdownMenu.RadioGroup value={$locale || ''} class="space-y-0.5">{#each SUPPORTED_LOCALES as supportedLocale}<DropdownMenu.RadioItem value={supportedLocale.code} class="min-h-control-md font-mono" onclick={() => { switchLocale(supportedLocale.code); languageOpen = false; }}>{supportedLocale.name}</DropdownMenu.RadioItem>{/each}</DropdownMenu.RadioGroup>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        {#if showLogout}
          <button id="header-logout-button" type="button" aria-label={$_('login.logout')}
            disabled={logoutBusy} aria-busy={logoutBusy} onclick={event => { void onLogout(event.currentTarget); }}
            onpointerenter={event => showTipDelayed(event.currentTarget, $_('login.logout'))}
            onpointerleave={hideTip} onfocus={event => showTipNow(event.currentTarget, $_('login.logout'))} onblur={hideTip}
            class={`${railButtonClass} disabled:cursor-not-allowed disabled:opacity-50`}>
            <LogOut class="h-4 w-4" aria-hidden="true" />
          </button>
        {/if}
      </div>
    </div>

    <!-- Unpinned: compact popover submenu anchored to the hovered group icon -->
    {#if overlaySubpanel}
      <div bind:this={overlayPanel} data-testid="rail-subpanel" data-mode="overlay"
        transition:fly={{ x: -8, duration: 140, opacity: 0, easing: cubicOut }}
        onpointerenter={cancelClose} onpointerleave={scheduleClose}
        class="rail-popover fixed z-20 flex max-h-[calc(100dvh-16px)] w-[208px] flex-col border border-carbon-500 bg-carbon-900 text-zinc-200 shadow-industrial-lg"
        style={`left: ${overlayCoords.x}px; top: ${overlayCoords.y}px; visibility: ${overlayCoords.ready ? 'visible' : 'hidden'};`}>
        {@render subpanelBody(true)}
      </div>
    {:else if dockedSubpanel}
      <div data-testid="rail-subpanel" data-mode="docked"
        class="relative z-20 flex w-[196px] shrink-0 flex-col border-r border-carbon-600 bg-carbon-900">
        {@render subpanelBody(false)}
      </div>
    {/if}
  </aside>
  <Tooltip.SharedContent anchor={tip.anchor} open={tipOpen && !!tip.anchor} id={tipId}
    placement={tip.placement} sideOffset={tip.offset} interactive={false} onclose={hideTip} class={tooltipContentClass}>
    {tip.label}
  </Tooltip.SharedContent>
{/if}

<style>
  .rail-item :global([data-menu-icon]) { width: 18px; height: 18px; flex-shrink: 0; }
  .rail-popover::before { content: ''; position: absolute; top: 0; bottom: 0; left: -12px; width: 12px; }
  .live-dot { animation: breathe 2.4s ease-in-out infinite; }
  @keyframes breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
</style>
