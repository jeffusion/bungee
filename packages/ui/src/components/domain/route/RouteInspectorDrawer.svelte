<!--
  RouteInspectorDrawer — Lightweight, zero-nested-card slide-out Sheet shell for all viewports:
  1. "inspect": embeds RouteInspectorBay with prev/next stepping, wide/narrow toggle,
     shared-peer quick switching, and focus restoration on close.
  2. "full-table": opens the full-width 6-column ServiceTargets table on demand.
-->
<script lang="ts">
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Maximize2 from 'lucide-svelte/icons/maximize-2';
  import Minimize2 from 'lucide-svelte/icons/minimize-2';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import X from 'lucide-svelte/icons/x';
  import { _, isLoading } from '$i18n';
  import type { Route, Service } from '$api/routes';
  import type { EndpointProviderIndex } from '$api/endpoint-providers';
  import type { RuntimeUpstreamsResponse } from '$api/runtime';
  import RouteInspectorBay from '$components/domain/route/RouteInspectorBay.svelte';
  import type { RouteConsoleRow } from '$components/domain/route/RouteRackItem.svelte';
  import ServiceTargets from '$components/domain/service/ServiceTargets.svelte';
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Sheet from '$components/ui/sheet';

  interface Props {
    open?: boolean;
    mode?: 'inspect' | 'full-table';
    row: RouteConsoleRow | null;
    services: Service[];
    runtime: RuntimeUpstreamsResponse | null;
    providerIndex?: EndpointProviderIndex;
    index: number;
    total: number;
    trigger: HTMLElement | null;
    duplicating?: boolean;
    deleting?: boolean;
    canDuplicate?: boolean;
    onStep: (offset: number) => void;
    onSelectPeer: (route: Route) => void;
    onOpenFullTable: (route: Route) => void;
    onEdit: (path: string, section?: string) => void;
    onGotoFeature: (path: string, section: string) => void;
    onDuplicate: (route: Route) => void;
    onDelete: (route: Route) => void;
  }

  let {
    open = $bindable(false),
    mode = 'inspect',
    row,
    services,
    runtime,
    providerIndex = new Map(),
    index,
    total,
    trigger,
    duplicating = false,
    deleting = false,
    canDuplicate = true,
    onStep,
    onSelectPeer,
    onOpenFullTable,
    onEdit,
    onGotoFeature,
    onDuplicate,
    onDelete,
  }: Props = $props();

  let wide = $state(false);
  let closeButton = $state<HTMLElement>();

  const headerButton = buttonVariants({ variant: 'ghost', size: 'icon-sm' });
  const hasPrev = $derived(index > 0);
  const hasNext = $derived(index >= 0 && index + 1 < total);

  const sheetWidthClass = $derived(
    mode === 'full-table'
      ? wide
        ? 'md:!w-[min(96vw,108rem)]'
        : 'md:!w-[min(90vw,82rem)]'
      : wide
        ? 'md:!w-[min(92vw,104rem)]'
        : 'md:!w-[min(64vw,64rem)]'
  );
</script>

<Sheet.Root
  bind:open
  preventScroll
  closeOnEscape
  closeOnOutsideClick
  openFocus={() => closeButton}
  closeFocus={() => (trigger?.isConnected ? trigger : null)}
>
  <Sheet.Content
    side="right"
    showClose={false}
    class="flex !h-dvh !w-full !max-w-none flex-col !gap-0 overflow-hidden border-carbon-600 bg-carbon-950 !p-0 shadow-industrial-lg motion-safe:transition-[width] motion-safe:duration-150 {sheetWidthClass}"
    aria-label={$isLoading ? '' : $_(mode === 'full-table' ? 'routes.inspector.fullTableTitle' : 'routes.inspector.title')}
  >
    {#if row}
      <Sheet.Title class="sr-only">
        {row.route.path}
      </Sheet.Title>
      <Sheet.Description class="sr-only">
        {$isLoading ? '' : $_('routes.inspector.description')}
      </Sheet.Description>

      {#if mode === 'full-table'}
        <header class="flex shrink-0 items-center justify-between gap-3 border-b border-carbon-600 bg-carbon-900 px-4 py-3 sm:px-6">
          <div class="flex min-w-0 items-center gap-2.5">
            <span class="nx-stripe shrink-0" aria-hidden="true"></span>
            <div class="min-w-0 leading-tight">
              <span class="nx-label-sm block">// {$isLoading ? '' : $_('routes.inspector.fullTableTitle')}</span>
              <span class="block truncate font-mono text-sm font-semibold text-zinc-50" title={row.route.path}>
                {row.route.path}
              </span>
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            <Button
              size="icon-sm"
              variant="ghost"
              class="hidden md:inline-flex"
              title={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
              aria-label={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
              onclick={() => (wide = !wide)}
            >
              {#if wide}
                <Minimize2 class="h-3.5 w-3.5" aria-hidden="true" />
              {:else}
                <Maximize2 class="h-3.5 w-3.5" aria-hidden="true" />
              {/if}
            </Button>
            <Sheet.Close
              bind:el={closeButton}
              class={headerButton}
              title={$isLoading ? '' : $_('common.close')}
              aria-label={$isLoading ? '' : $_('common.close')}
            >
              <X class="h-4 w-4" aria-hidden="true" />
            </Sheet.Close>
          </div>
        </header>

        <div class="min-h-0 flex-1 overflow-auto overscroll-contain bg-carbon-950">
          <ServiceTargets service={row.route} {services} {providerIndex} />
        </div>

        <footer class="flex shrink-0 items-center justify-end gap-2 border-t border-carbon-600 bg-carbon-900 px-4 py-3 sm:px-6">
          <Button size="sm" onclick={() => onEdit(row.route.path, 'target')}>
            <SquarePen class="h-3.5 w-3.5" aria-hidden="true" />
            {$isLoading ? '' : $_('routes.inspector.editTargets')}
          </Button>
          <Sheet.Close class={buttonVariants({ variant: 'ghost', size: 'sm' })}>
            {$isLoading ? '' : $_('common.close')}
          </Sheet.Close>
        </footer>
      {:else}
        <RouteInspectorBay
          {row}
          {services}
          {runtime}
          {providerIndex}
          {duplicating}
          {deleting}
          {canDuplicate}
          {onEdit}
          {onGotoFeature}
          {onSelectPeer}
          {onOpenFullTable}
          {onDuplicate}
          {onDelete}
        >
          {#snippet headerExtra()}
            <span class="mx-0.5 h-4 w-px bg-carbon-600" aria-hidden="true"></span>
            <Button
              size="icon-sm"
              variant="ghost"
              title={$isLoading ? '' : $_('logs.chain.prevRecord')}
              aria-label={$isLoading ? '' : $_('logs.chain.prevRecord')}
              disabled={!hasPrev}
              onclick={() => onStep(-1)}
            >
              <ChevronLeft class="h-4 w-4" aria-hidden="true" />
            </Button>
            {#if index >= 0 && total > 0}
              <span class="hidden whitespace-nowrap px-0.5 font-mono text-2xs tabular-nums text-zinc-400 sm:inline" aria-live="polite">
                {index + 1}/{total}
              </span>
            {/if}
            <Button
              size="icon-sm"
              variant="ghost"
              title={$isLoading ? '' : $_('logs.chain.nextRecord')}
              aria-label={$isLoading ? '' : $_('logs.chain.nextRecord')}
              disabled={!hasNext}
              onclick={() => onStep(1)}
            >
              <ChevronRight class="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              class="hidden md:inline-flex"
              title={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
              aria-label={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
              onclick={() => (wide = !wide)}
            >
              {#if wide}
                <Minimize2 class="h-3.5 w-3.5" aria-hidden="true" />
              {:else}
                <Maximize2 class="h-3.5 w-3.5" aria-hidden="true" />
              {/if}
            </Button>
            <Sheet.Close
              bind:el={closeButton}
              class={headerButton}
              title={$isLoading ? '' : $_('common.close')}
              aria-label={$isLoading ? '' : $_('common.close')}
            >
              <X class="h-4 w-4" aria-hidden="true" />
            </Sheet.Close>
          {/snippet}
        </RouteInspectorBay>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
