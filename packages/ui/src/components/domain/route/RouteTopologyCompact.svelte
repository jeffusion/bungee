<script module lang="ts">
  import type { TopologyEdge, TopologyEndpoint, TopologyRoute, TopologyService } from '$utils/route-topology';
  import { layoutCompactTopology } from '$utils/topology-routing';

  type CompactNode = TopologyRoute | TopologyService | TopologyEndpoint;
  const railY = 32;

  export const compactLayout = layoutCompactTopology;
</script>

<script lang="ts">
  import { _, isLoading } from '$i18n';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Layers from 'lucide-svelte/icons/layers';
  import Globe from 'lucide-svelte/icons/globe';

  let { layout, centerX, clients, selectedIp, selectedId, stateOf, selectNode, openClients }: {
    layout: ReturnType<typeof compactLayout>;
    centerX: number;
    clients: readonly { ip: string; routeIds: readonly string[] }[];
    selectedIp: string | null;
    selectedId: string | null;
    stateOf: (node: CompactNode) => { dot: keyof typeof tones; key: string };
    selectNode: (id: string, trigger: HTMLElement) => void;
    openClients: (scope: string) => void;
  } = $props();

  const tones = { ok: 'text-emerald-400', warn: 'text-amber-400', danger: 'text-red-400', idle: 'text-zinc-500', accent: 'text-nexus-400' };
  const direct = $derived(clients.find(client => client.ip === selectedIp)?.routeIds);
  const counts = $derived.by(() => {
    const result = new Map<string, number>();
    for (const client of clients) for (const id of client.routeIds) result.set(id, (result.get(id) ?? 0) + 1);
    return result;
  });
</script>

{#snippet wire(d: string, live: boolean, dispatch = false, alert = false)}
  <path {d} stroke="currentColor" stroke-width="1.5" stroke-dasharray={dispatch ? '4 4' : undefined}
    class={alert ? 'text-red-400' : live ? 'text-nexus-500/30' : 'text-zinc-400/90'} />
  {#if live}
    <path {d} stroke="currentColor" stroke-width="2" stroke-dasharray="5 7" class="flow text-nexus-400" />
  {/if}
{/snippet}

{#if !$isLoading}
  <svg class="pointer-events-none absolute inset-0" width={layout.width} height={layout.height} fill="none" aria-hidden="true">
    <g opacity={direct ? 0.18 : 1}>
      {#each layout.paths as { edge, d } (edge.id)}
        {@render wire(d, !!edge.recent, !!edge.dispatch, edge.missingTarget || edge.isCycle)}
      {/each}
    </g>
    {#each layout.nodes as { node, x, y } (node.id)}
      {#if 'path' in node && counts.has(node.id)}
        <g opacity={direct && !direct.includes(node.id) ? 0.16 : 1}>
          {@render wire(`M ${x} ${railY} V ${y - 18}`, true)}
          <circle cx={x} cy={railY} r="2.5" class="fill-nexus-400" />
        </g>
      {/if}
    {/each}
  </svg>

  <button type="button" data-topology-card data-topology-ingress-rail
    class="absolute inset-x-1 top-0 border-b font-mono text-label hover:text-nexus-300 focus-visible:outline-nexus-500 {clients.length ? 'border-nexus-400 text-nexus-300' : 'border-carbon-500 text-zinc-400'}"
    style:height="{railY}px" onclick={() => openClients('*')}>
    <span class="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap"
      style:left="clamp(90px, calc(50% + {centerX - layout.width / 2}px), calc(100% - 90px))">
      {$_('routeTopology.clientsTitle')} · {clients.length}
    </span>
  </button>

  {#each layout.nodes as { node, x, y, labelWidth } (node.id)}
    {@const dim = direct && !direct.includes(node.id)}
    {@const live = layout.recent.has(node.id) || counts.has(node.id)}
    {@const label = 'path' in node ? node.path : 'name' in node ? node.name : node.displayTarget}
    {@const Icon = 'path' in node ? RouteIcon : 'name' in node ? Layers : Globe}
    {@const health = stateOf(node)}
    {#if 'path' in node && counts.has(node.id)}
      <button type="button" data-topology-card
        class="absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap py-3 font-mono text-2xs text-nexus-300 hover:underline focus-visible:outline-nexus-500 {dim ? 'opacity-20' : ''}"
        style="left: {x}px; top: {(railY + y - 18) / 2}px; width: {labelWidth}px;"
        aria-label="{$_('routeTopology.clientsForRoute', { values: { path: node.path } })} · {counts.get(node.id)}"
        onclick={() => openClients(node.id)}>
        <span class="bg-carbon-900 px-1 py-0.5">{$_('routeTopology.ipCount', { values: { count: counts.get(node.id)! } })}</span>
      </button>
    {/if}
    <button type="button" data-topology-card data-topology-node={node.id} aria-pressed={selectedId === node.id}
      title="{label} · {$_(health.key)}" aria-label="{label} · {$_(health.key)}"
      class="group absolute flex -translate-x-1/2 flex-col items-center gap-1 text-zinc-100 transition-opacity focus-visible:outline-nexus-500 {dim ? 'opacity-20' : ''}"
      style="left: {x}px; top: {y - 18}px; width: {labelWidth}px;" onclick={(event) => selectNode(node.id, event.currentTarget)}>
      <span class="relative grid size-[36px] place-items-center">
        <svg class="absolute inset-0" width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">
          <circle cx="18" cy="18" r="16.5" stroke-width="2" class="{live ? 'stroke-nexus-400' : 'stroke-carbon-500'} {selectedId === node.id || direct?.includes(node.id) ? 'fill-nexus-500/30' : 'fill-carbon-800'}" />
          <circle cx="18" cy="18" r="16.5" fill="none" stroke="currentColor" stroke-width="3" stroke-dasharray="18 86" transform="rotate(-78 18 18)" class={tones[health.dot]} />
        </svg>
        <Icon aria-hidden="true" class="relative size-4 group-hover:text-nexus-300" />
      </span>
      <span class="max-w-full bg-carbon-900 text-center font-mono leading-4 [overflow-wrap:anywhere] {'name' in node ? 'px-0.5 text-label' : 'text-2xs tracking-tight'} {'target' in node ? 'line-clamp-3' : 'line-clamp-2'}">
        {#if 'target' in node}
          {#each label.split(/(?<=[/.])/) as part}{part}<wbr />{/each}
        {:else}
          {label}
        {/if}
      </span>
    </button>
  {/each}
{/if}

<style>
  @media (prefers-reduced-motion: no-preference) {
    .flow { animation: flow 900ms linear infinite; }
  }
  @keyframes flow { to { stroke-dashoffset: -24; } }
</style>
