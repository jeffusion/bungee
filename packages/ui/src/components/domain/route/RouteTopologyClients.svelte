<script lang="ts">
  import { _, isLoading } from '$i18n';
  import { Button } from '$components/ui/button';
  import * as Sheet from '$components/ui/sheet';
  import type { TopologyRoute } from '$utils/route-topology';
  import Monitor from 'lucide-svelte/icons/monitor';
  import Locate from 'lucide-svelte/icons/locate';

  let {
    clients, routes, scope = $bindable(null), selectedIp = $bindable(null),
  }: {
    clients: readonly { ip: string; routeIds: readonly string[] }[];
    routes: readonly TopologyRoute[];
    scope: string | null;
    selectedIp: string | null;
  } = $props();

  let open = $state(false);
  let active = $state<string | null>(null);
  $effect(() => {
    if (scope !== null) active = scope;
    open = scope !== null;
  });

  function handleOpenChange(next: boolean) {
    open = next;
    if (!next) scope = null;
  }

  const paths = $derived(new Map(routes.map(route => [route.id, route.path])));
  const rows = $derived.by(() => {
    const filter = active;
    if (filter === null) return [];
    return filter === '*' ? clients : clients.filter(({ routeIds }) => routeIds.includes(filter));
  });
</script>

{#if !$isLoading}
<Sheet.Root bind:open onOpenChange={handleOpenChange} preventScroll>
  <Sheet.Content
    side="right"
    class="flex !h-dvh !w-full !max-w-2xl !gap-0 !p-0 flex-col overflow-hidden border-carbon-600 bg-carbon-950 shadow-industrial-lg"
    closeLabel={$_('common.close')}
    closeClass="!right-5 !top-3 flex h-8 w-8 items-center justify-center border border-carbon-500 text-zinc-400 !opacity-100"
    onClosed={() => { if (scope === null) active = null; }}
  >
    <header class="flex min-h-14 shrink-0 items-center gap-2.5 border-b border-carbon-600 bg-carbon-900 px-5 py-3 pr-16">
      <span class="nx-stripe" aria-hidden="true"></span>
      <Monitor class="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
      <Sheet.Title class="min-w-0 break-all font-mono text-sm font-semibold text-zinc-50">
        {#if active !== null && active !== '*'}
          {$_('routeTopology.clientsForRoute', { values: { path: paths.get(active) ?? active } })}
        {:else}
          {$_('routeTopology.clientsTitle')}
        {/if}
      </Sheet.Title>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
      {#if active !== null && active !== '*'}
        <Button variant="ghost" class="mb-3 h-control-touch" onclick={() => scope = '*'}>
          {$_('routeTopology.allClients')}
        </Button>
      {/if}
      <div class="divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900">
        {#each rows as { ip, routeIds } (ip)}
          <button
            type="button"
            class="group flex w-full items-center justify-between gap-3 p-3 text-left hover:bg-carbon-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
            aria-label={$_('routeTopology.locateClient', { values: { ip } })}
            onclick={() => { selectedIp = ip; scope = null; }}
          >
            <span class="min-w-0 space-y-1 break-all font-mono text-sm">
              <span class="block font-semibold text-zinc-100">{ip}</span>
              {#each routeIds as id (id)}
                <span class="block text-zinc-400">{paths.get(id) ?? id}</span>
              {/each}
            </span>
            <Locate class="h-4 w-4 shrink-0 text-zinc-400 group-hover:text-nexus-400" aria-hidden="true" />
          </button>
        {:else}
          <p class="p-5 text-center text-sm text-zinc-400">{$_('routeTopology.noClients')}</p>
        {/each}
      </div>
    </div>
  </Sheet.Content>
</Sheet.Root>
{/if}
