<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { _, isLoading, locale, SUPPORTED_LOCALES, switchLocale } from '$i18n';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import * as Sheet from '$components/ui/sheet';
  import * as Tooltip from '$components/ui/tooltip';
  import { Button, buttonVariants } from '$components/ui/button';
  import { confirmation } from '$stores/confirmation';
  import Menu from 'lucide-svelte/icons/menu';
  import LayoutGrid from 'lucide-svelte/icons/layout-grid';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import PanelLeft from 'lucide-svelte/icons/panel-left';
  import { CornerBrackets, HudClock } from '$components/industrial';
  import Languages from 'lucide-svelte/icons/languages';
  import LogOut from 'lucide-svelte/icons/log-out';
  import MenuIcon from '$components/domain/menu/MenuIcon.svelte';
  import MenuGroup from './MenuGroup.svelte';
  import SystemUpdates from '$components/domain/system/SystemUpdates.svelte';
  import type { EffectiveMenu, EffectivePage } from '$components/domain/menu/menu-model';

  const moreControlWidth = 120;
  let {
    items, showLogout, logoutBusy = false, onLogout, onSwitchToRail,
  }: {
    items: EffectiveMenu[];
    showLogout: boolean;
    logoutBusy?: boolean;
    onLogout: (opener: HTMLElement) => void | Promise<void>;
    onSwitchToRail?: () => void;
  } = $props();
  let languageOpen = $state(false);
  let menuOpen = $state(false);
  let desktop = $state(false);
  let moreOpen = $state(false);
  let visibleCount = $state(Infinity);
  let navViewport = $state<HTMLElement | null>(null);
  let mirrorList = $state<HTMLUListElement | null>(null);
  let measureTick = $state(0);
  const overflowItems = $derived(items.slice(visibleCount));
  const overflowActive = $derived(overflowItems.some(item => item.active));
  let brand: HTMLAnchorElement | null = $state(null);
  let toggleButton = $state<HTMLButtonElement | null>(null);
  let tipOpen = $state(false);
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  const tipId = $props.id();
  const tipAnchor = $derived<HTMLElement | null>(toggleButton);
  let collapsedSections = $state<Record<string, boolean>>({});

  $effect(() => {
    const activeSections = items.filter(item => item.kind === 'group' && item.active);
    if (menuOpen) untrack(() => {
      for (const section of activeSections) collapsedSections[section.id] = false;
    });
  });
  onMount(() => {
    const breakpoint = window.matchMedia('(min-width: 768px)');
    const update = () => { desktop = breakpoint.matches; menuOpen = false; languageOpen = false; moreOpen = false; };
    update(); breakpoint.addEventListener('change', update);
    void document.fonts.ready.then(() => { measureTick++; });
    return () => { breakpoint.removeEventListener('change', update); };
  });
  $effect(() => { if (!overflowItems.length) moreOpen = false; });

  // Keeps the nav bar tightly fitted: only tabs that fit are rendered, plus the More tab.
  let overflowIdentity = '';
  function measureNavigation() {
    if (!navViewport || !mirrorList) return;
    const available = navViewport.clientWidth;
    if (!available) return;
    const entries = Array.from(mirrorList.children) as HTMLElement[];
    const widths = entries.map(entry => Math.ceil(entry.getBoundingClientRect().width));
    let count = widths.length;
    const total = widths.reduce((sum, width) => sum + width, 0);
    if (total > available) {
      let used = moreControlWidth;
      count = 0;
      for (const width of widths) {
        const nextUsed = used + width;
        if (nextUsed > available) break;
        used = nextUsed; count++;
      }
    }
    const focusInside = !!document.activeElement?.closest('[data-testid="header-top-menu"]');
    const identity = JSON.stringify([count, items.map(item => item.label)]);
    if (identity !== overflowIdentity) moreOpen = false;
    overflowIdentity = identity;
    visibleCount = count;
    if (focusInside && count < entries.length) requestAnimationFrame(() => {
      document.getElementById('header-more-trigger')?.focus({ preventScroll: true });
    });
  }
  $effect(() => {
    void [items, measureTick, mirrorList, navViewport];
    untrack(() => measureNavigation());
  });
  function observeMeasure(node: HTMLElement) {
    const observer = new ResizeObserver(() => { measureTick++; });
    observer.observe(node);
    return { destroy() { observer.disconnect(); } };
  }
  function moreLifecycle(node: HTMLElement) {
    const panel = node.parentElement;
    const trigger = document.getElementById('header-more-trigger');
    const syncGeometry = () => {
      if (!panel || !trigger) return;
      const tr = trigger.getBoundingClientRect();
      const nextMinWidth = `${tr.width}px`;
      if (panel.style.minWidth !== nextMinWidth) panel.style.minWidth = nextMinWidth;
      if (getComputedStyle(panel).transform !== 'none') return;
      const currentMargin = parseFloat(panel.style.marginLeft) || 0;
      const baseRight = panel.getBoundingClientRect().right - currentMargin;
      const delta = tr.right - baseRight;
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
      if ($confirmation?.opener && node.contains($confirmation.opener)) confirmation.update(value => value ? {
        ...value, opener: document.getElementById('header-more-trigger') ?? brand,
      } : value);
    } };
  }
  function menuClosed() {
    const returnFocus = desktop ? brand : document.getElementById('header-menu-trigger');
    if ($confirmation?.opener?.closest('[data-testid="header-menu"]')) {
      confirmation.update(request => request ? { ...request, opener: returnFocus } : request);
    }
    if (!$confirmation) returnFocus?.focus({ preventScroll: true });
  }
  function selectNavigation(event: MouseEvent) {
    if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) menuOpen = false;
  }
  function clearTipTimer() { if (tipTimer !== undefined) { clearTimeout(tipTimer); tipTimer = undefined; } }
  function showTip() {
    clearTipTimer();
    tipTimer = setTimeout(() => { tipOpen = true; tipTimer = undefined; }, 140);
  }
  function showTipNow() { clearTipTimer(); tipOpen = true; }
  function hideTip() { clearTipTimer(); tipOpen = false; }
  const headerUtilityClass = 'header-action header-utility inline-flex h-control-md w-control-md shrink-0 items-center justify-center border border-transparent font-mono text-2xs text-zinc-500 transition-colors hover:border-carbon-600 hover:bg-carbon-800 hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500';
  const navTabBaseClass = 'header-nav-tab group relative inline-flex h-full shrink-0 items-center justify-center gap-2 whitespace-nowrap border-x border-transparent px-5 font-mono text-sm font-semibold uppercase tracking-industrial leading-none transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500';
  const navTabActiveClass = 'bg-carbon-900/60 text-zinc-50 after:pointer-events-none after:absolute after:inset-x-5 after:-bottom-px after:z-10 after:h-[2px] after:bg-nexus-500';
  const navTabOpenClass = 'border-x-carbon-600 bg-carbon-900 text-zinc-50';
  const navTabIdleClass = 'text-zinc-400 hover:bg-carbon-900/75 hover:text-zinc-100';
</script>
{#snippet navigationLink(item: EffectivePage)}
  <Button href={item.href} variant="ghost" aria-current={item.active ? 'page' : undefined} onclick={selectNavigation}
  class={`drawer-page h-auto min-h-control-touch w-full justify-start gap-2 whitespace-normal border-0 border-l-[3px] px-3 py-2 text-left font-mono text-label font-normal ${item.active ? 'border-nexus-500 bg-nexus-500/10 text-nexus-300' : 'border-transparent text-zinc-300 hover:bg-carbon-800'}`}>
    <span class={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${item.active ? 'text-nexus-500' : ''}`} aria-hidden="true"><MenuIcon icon={item.icon} /></span><span class="min-w-0 break-words [overflow-wrap:anywhere]">{item.label}</span>
  </Button>
{/snippet}
<svelte:window onhashchange={() => { languageOpen = false; menuOpen = false; moreOpen = false; }}
  onkeydown={event => {
    if (menuOpen && event.key === 'Escape' && event.target === document.getElementById('header-menu-trigger')) {
      event.preventDefault(); menuOpen = false;
    }
  }} />
{#if !$isLoading}
<div data-testid="app-header" class="sticky top-0 z-50 flex w-full min-w-0 max-w-full shrink-0 flex-col bg-carbon-950"
  style="padding-top: env(safe-area-inset-top); padding-left: env(safe-area-inset-left); padding-right: env(safe-area-inset-right)">
  <div class="h-px w-full shrink-0 bg-gradient-to-r from-transparent via-nexus-500 to-transparent" aria-hidden="true"></div>
  <header class="flex h-[48px] w-full min-w-0 border-b border-carbon-600 bg-carbon-950">
  <div class="nx-page flex h-full min-w-0 items-stretch">
    <!-- Brand and mobile drawer -->
    <div class="flex h-full shrink-0 items-center gap-2.5">
      <div class="flex shrink-0 items-center md:hidden">
        <Sheet.Root bind:open={menuOpen} preventScroll closeFocus={() => $confirmation ? null : desktop ? brand : document.getElementById('header-menu-trigger')}>
          <Sheet.Trigger id="header-menu-trigger" aria-label={$_('header.menu')} title={$_('header.menu')} class={headerUtilityClass}>
            <Menu aria-hidden="true" class="h-4 w-4" />
          </Sheet.Trigger>
          <Sheet.Content side="left" data-testid="header-menu" class="nx-bracketed flex !h-dvh flex-col !gap-0 overflow-hidden border-carbon-600 bg-carbon-900 !p-0 !shadow-industrial"
            style="width: min(384px, calc(100vw - 24px)); max-width: none; padding-top: env(safe-area-inset-top); padding-left: env(safe-area-inset-left); padding-right: env(safe-area-inset-right); padding-bottom: env(safe-area-inset-bottom)"
            inTransitionConfig={{ x: '-100%', duration: 180, opacity: 1 }} outTransitionConfig={{ x: '-100%', duration: 200, opacity: 1 }}
            closeLabel={$_('header.closeMenu')} closeClass={buttonVariants({ variant: 'ghost', size: 'icon', className: '!h-control-lg !w-control-lg !right-[12px] !top-[calc(8px+env(safe-area-inset-top))] !opacity-100' })} onClosed={menuClosed}>
            <CornerBrackets />
            <div class="nx-panel-head min-h-[56px] shrink-0 pr-16">
              <div class="nx-panel-head-title"><span class="nx-stripe" aria-hidden="true"></span><Sheet.Title class="font-mono text-base font-semibold uppercase tracking-command">{$_('header.navigation')}</Sheet.Title></div>
            </div>
            <Sheet.Description class="sr-only">{$_('header.description')}</Sheet.Description>
            <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2 pt-1">
              <nav aria-label={$_('header.navigation')}>
                <ul>
                  {#each items as item (item.id)}
                    {#if item.kind === 'page'}
                      <li>{@render navigationLink(item)}</li>
                    {:else}
                    {@const contentId = `header-section-${encodeURIComponent(item.id)}`}
                    <li data-testid="header-menu-section">
                      <button type="button" class="drawer-section flex min-h-control-touch w-full items-center gap-2 border-l-[3px] border-transparent px-3 text-left font-mono text-label font-semibold uppercase tracking-command text-zinc-400 transition-colors hover:text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
                        aria-expanded={!collapsedSections[item.id]} aria-controls={contentId} onclick={() => collapsedSections[item.id] = !collapsedSections[item.id]}>
                        <MenuIcon icon={item.icon} /><span class="min-w-0 break-words [overflow-wrap:anywhere]">{item.label}</span><span class="min-w-4 flex-1 border-t border-carbon-600" aria-hidden="true"></span>
                        <ChevronDown class={`h-4 w-4 shrink-0 transition-transform duration-150 ${collapsedSections[item.id] ? '-rotate-90' : ''}`} aria-hidden="true" />
                      </button>
                      <ul id={contentId} class="drawer-pages ml-4 border-l border-carbon-600" hidden={collapsedSections[item.id]}>
                        {#each item.children as page (page.id)}<li>{@render navigationLink(page)}</li>{/each}
                      </ul>
                    </li>
                    {/if}
                  {/each}
                </ul>
              </nav>
            </div>
          </Sheet.Content>
        </Sheet.Root>
      </div>

      <div class="brand-lockup group relative flex h-full shrink-0 items-center gap-2.5 md:pr-4">
        <a bind:this={brand} href="/#/" aria-label="BUNGEE" class="brand-link flex h-[32px] w-[32px] shrink-0 items-center justify-center border border-nexus-500/50 bg-carbon-900 transition-colors group-hover:border-nexus-500 group-hover:bg-carbon-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
          <svg aria-hidden="true" viewBox="0 0 24 24" class="h-[18px] w-[18px] text-nexus-500" fill="none" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M13 3L5 13h6l-1 8l8-11h-6l1-7z" /></svg>
        </a>
        <div class="flex min-w-0 flex-col justify-center gap-[2px] leading-none">
          <span aria-hidden="true" class="pointer-events-none relative z-10 nx-display text-sm leading-none tracking-[0.06em] text-zinc-50 transition-colors group-hover:text-nexus-300">BUNGEE</span>
          <div class="relative z-20">
            <SystemUpdates mode="brand" returnFocus={brand} />
          </div>
        </div>
      </div>
    </div>

    <!-- Left-aligned flat navigation bar -->
    <nav aria-label={$_('header.navigation')} class="hidden min-w-0 flex-1 items-stretch border-l border-carbon-700/80 md:flex" data-testid="header-top-menu">
      <div bind:this={navViewport} use:observeMeasure class="flex h-full min-w-0 flex-1 items-stretch overflow-x-clip overflow-y-visible">
        {#each items.slice(0, visibleCount) as item, index (item.id)}
          {#if item.kind === 'page'}
            <a href={item.href} aria-current={item.active ? 'page' : undefined} data-active={item.active}
              class={`${navTabBaseClass} ${item.active ? navTabActiveClass : navTabIdleClass}`}>
              <span class={`inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center ${item.active ? 'text-nexus-500' : ''}`} aria-hidden="true"><MenuIcon icon={item.icon} /></span>
              <span>{item.label}</span>
            </a>
          {:else}
            <MenuGroup {item} baseClass={navTabBaseClass} activeClass={navTabActiveClass} openClass={navTabOpenClass} idleClass={navTabIdleClass} visible={index < visibleCount} />
          {/if}
        {/each}
        {#if overflowItems.length}
          <DropdownMenu.Root bind:open={moreOpen} closeFocus={() => $confirmation ? null : document.getElementById('header-more-trigger') ?? brand}>
            <DropdownMenu.Trigger id="header-more-trigger" style={`width: ${moreControlWidth}px`}
              class={`${navTabBaseClass} ${moreOpen ? navTabOpenClass : overflowActive ? navTabActiveClass : navTabIdleClass}`}
              data-active={overflowActive}>
              <span class={`inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center ${overflowActive ? 'text-nexus-500' : ''}`} aria-hidden="true"><LayoutGrid class="h-[15px] w-[15px] shrink-0" /></span><span>{$_('header.more')}</span><ChevronDown class="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 group-data-[state=open]:rotate-180 group-data-[state=open]:text-zinc-200" aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Content data-testid="header-more-menu" align="end" sideOffset={0} class="z-[60] w-max min-w-0 !max-w-[min(320px,calc(100vw-24px))] max-h-[calc(100dvh-64px)] overflow-y-auto border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
              <div use:moreLifecycle class="space-y-0.5">
                {#each overflowItems as item, index (item.id)}
                  {#if item.kind === 'group'}
                    {#if index > 0}<DropdownMenu.Separator class="my-1 bg-carbon-700/70" />{/if}
                    <DropdownMenu.Group class="space-y-0.5">
                      <DropdownMenu.Label class="px-2.5 pb-1 pt-1.5 font-mono text-2xs font-normal uppercase tracking-[0.08em] text-zinc-500"><span class="min-w-0 break-words [overflow-wrap:anywhere]">{item.label}</span></DropdownMenu.Label>
                      {#each item.children as page (page.id)}{@render overflowLink(page, true)}{/each}
                    </DropdownMenu.Group>
                  {:else}{@render overflowLink(item)}{/if}
                {/each}
              </div>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        {/if}
      </div>
      <!-- Hidden mirror for exact nav tab width measurement -->
      <ul bind:this={mirrorList} use:observeMeasure aria-hidden="true" inert class="pointer-events-none invisible fixed left-0 top-0 flex w-max -translate-y-[9999px] items-stretch">
        {#each items as item (item.id)}
          <li class="header-nav-tab inline-flex h-[47px] shrink-0 items-center justify-center gap-2 whitespace-nowrap border-x border-transparent px-5 font-mono text-sm font-semibold uppercase tracking-industrial leading-none">
            <span class="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center" aria-hidden="true"></span><span>{item.label}</span>
            {#if item.kind === 'group'}<ChevronDown class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{/if}
          </li>
        {/each}
      </ul>
    </nav>

    <!-- Right utilities -->
    <div class="ml-auto flex shrink-0 items-center justify-end gap-1.5 pl-3 md:gap-2">
      <div class="hidden shrink-0 items-center lg:flex"><HudClock size="compact" dateLocale={$locale || undefined} /></div>
      <span class="hidden h-4 w-px shrink-0 bg-carbon-700 lg:block" aria-hidden="true"></span>
      <div class="flex shrink-0 items-center gap-0.5">
        {#if onSwitchToRail}
          <button bind:this={toggleButton} data-testid="shell-layout-toggle" type="button"
            aria-label={$_('header.switchToRail')} onclick={() => { hideTip(); onSwitchToRail(); }}
            onpointerenter={showTip} onpointerleave={hideTip} onfocus={showTipNow} onblur={hideTip}
            class={`${headerUtilityClass} hidden md:inline-flex`}>
            <PanelLeft aria-hidden="true" class="h-4 w-4" />
          </button>
        {/if}
        <DropdownMenu.Root bind:open={languageOpen}>
          <DropdownMenu.Trigger id="header-language-trigger" aria-label={$_('header.language')} title={`${$_('header.language')} · ${SUPPORTED_LOCALES.find(item => item.code === $locale)?.name ?? $locale}`}
            class={`${headerUtilityClass} ${languageOpen ? 'border-nexus-500/40 bg-nexus-500/10 text-nexus-300' : ''}`}><Languages aria-hidden="true" class="h-4 w-4" /></DropdownMenu.Trigger>
          <DropdownMenu.Content data-testid="header-language-menu" align="end" sideOffset={8} class="z-[60] min-w-36 border-carbon-500 bg-carbon-900 p-1 text-zinc-200 shadow-industrial-lg">
            <DropdownMenu.RadioGroup value={$locale || ''} class="space-y-0.5">{#each SUPPORTED_LOCALES as supportedLocale}<DropdownMenu.RadioItem value={supportedLocale.code} class="min-h-control-md font-mono" onclick={() => { switchLocale(supportedLocale.code); languageOpen = false; }}>{supportedLocale.name}</DropdownMenu.RadioItem>{/each}</DropdownMenu.RadioGroup>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        {#if showLogout}<button id="header-logout-button" type="button" aria-label={$_('login.logout')} title={$_('login.logout')} disabled={logoutBusy} aria-busy={logoutBusy} onclick={event => { void onLogout(event.currentTarget); }} class={`${headerUtilityClass} disabled:cursor-not-allowed disabled:opacity-50`}><LogOut aria-hidden="true" class="h-4 w-4" /></button>{/if}
      </div>
    </div>
  </div>
  </header>
</div>
<Tooltip.SharedContent anchor={tipAnchor} open={tipOpen && !!toggleButton} id={tipId} placement="bottom" sideOffset={8} interactive={false}
  onclose={hideTip} class="z-[70] whitespace-nowrap border border-carbon-500 bg-carbon-800 px-2.5 py-1 font-mono text-label text-zinc-100 shadow-industrial">
  {$_('header.switchToRail')}
</Tooltip.SharedContent>
{/if}

{#snippet overflowLink(page: EffectivePage, nested = false)}
  <DropdownMenu.Item href={page.href} aria-current={page.active ? 'page' : undefined} class={`min-h-control-md gap-2 border py-1.5 pr-2.5 font-mono text-sm transition-colors ${nested ? 'pl-4' : 'pl-2.5'} ${page.active ? 'border-nexus-500/25 bg-nexus-500/10 text-zinc-50 data-[highlighted]:bg-nexus-500/15 data-[highlighted]:text-zinc-50' : 'border-transparent text-zinc-200 data-[highlighted]:bg-carbon-800 data-[highlighted]:text-zinc-50'}`}>
    <span class={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${page.active ? 'text-nexus-500' : ''}`} aria-hidden="true"><MenuIcon icon={page.icon} /></span>
    <span class="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{page.label}</span>
    {#if page.active}<span class="h-1 w-1 shrink-0 bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>{/if}
  </DropdownMenu.Item>
{/snippet}

<style>
  .brand-link::after { content: ''; position: absolute; inset: 0; z-index: 10; }
  .drawer-section :global([data-menu-icon]), .drawer-page :global([data-menu-icon]) { width: 16px; height: 16px; flex-shrink: 0; }
  :global(.header-top-menu) :global([data-menu-icon]),
  .header-nav-tab :global([data-menu-icon]) { width: 15px; height: 15px; flex-shrink: 0; }
</style>
