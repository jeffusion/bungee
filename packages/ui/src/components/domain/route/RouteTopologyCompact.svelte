<script module lang="ts">
  import type { TopologyEdge, TopologyEndpoint, TopologyRoute, TopologyService } from '$utils/route-topology';

  type CompactNode = TopologyRoute | TopologyService | TopologyEndpoint;
  const railY = 32;
  const rowGap = 160;

  export function compactLayout(routes: readonly TopologyRoute[], services: readonly TopologyService[], endpoints: readonly TopologyEndpoint[], edges: readonly TopologyEdge[]) {
    const rows: (readonly CompactNode[])[] = [routes];
    for (const depth of [...new Set(services.map(node => node.depth))].sort((a, b) => a - b)) {
      rows.push(services.filter(node => node.depth === depth));
    }
    const width = Math.max(310, routes.length * 62, endpoints.length * 100, ...rows.slice(1).map(row => row.length * 84)) + 12;
    const nodes = rows.flatMap((row, index) => place(row, index));
    function place(row: readonly CompactNode[], index: number) {
      const pitch = (width - 12) / row.length;
      return row.map((node, column) => ({
        node, x: 6 + (column + 0.5) * pitch, y: 124 + index * rowGap, labelWidth: Math.min(150, pitch - 4),
      }));
    }
    const positions = new Map(nodes.map(item => [item.node.id, item]));
    const incoming = new Map<string, TopologyEdge[]>(), outgoing = new Map<string, TopologyEdge[]>();
    const recent = new Set<string>();
    for (const edge of edges) {
      if (edge.kind === 'client_route') continue;
      if (!incoming.has(edge.toId)) incoming.set(edge.toId, []);
      if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
      incoming.get(edge.toId)!.push(edge);
      outgoing.get(edge.fromId)!.push(edge);
      if (edge.recent) { recent.add(edge.fromId); recent.add(edge.toId); }
    }
    // Order shared endpoints by the centre of their actual visible sources.
    const centres = new Map(endpoints.map(node => {
      const sources = incoming.get(node.id) ?? [];
      return [node.id, sources.reduce((sum, edge) => sum + positions.get(edge.fromId)!.x, 0) / sources.length];
    }));
    const sorted = endpoints.toSorted((a, b) => centres.get(a.id)! - centres.get(b.id)!);
    for (const item of place(sorted, rows.length)) {
      nodes.push(item);
      positions.set(item.node.id, item);
    }
    for (const group of incoming.values()) group.sort((a, b) => positions.get(a.fromId)!.x - positions.get(b.fromId)!.x);
    for (const group of outgoing.values()) group.sort((a, b) => positions.get(a.toId)!.x - positions.get(b.toId)!.x);
    function port(group: TopologyEdge[], edge: TopologyEdge) {
      return (group.indexOf(edge) - (group.length - 1) / 2) * Math.min(9, 24 / Math.max(1, group.length - 1));
    }
    const lanes = new Map<number, number>();
    function lane(row: number) {
      const index = lanes.get(row) ?? 0;
      lanes.set(row, index + 1);
      return index;
    }
    const paths = [];
    for (const edge of edges) {
      const a = positions.get(edge.fromId), b = positions.get(edge.toId);
      if (!a || !b) continue;
      if (a.y === b.y) {
        const sign = b.x >= a.x ? 1 : -1;
        const track = lane(-a.y);
        const d = `M ${a.x + sign * 18} ${a.y} H ${a.x + sign * 30} V ${a.y - 28 - 4 * (track % 3)} H ${b.x - sign * 11} V ${b.y - 14}`;
        paths.push({ edge, d });
        continue;
      }
      const dx = port(outgoing.get(a.node.id)!, edge), tx = port(incoming.get(b.node.id)!, edge);
      const out = a.y + 68 + (lane(a.y) % 7) * 7;
      let d = `M ${a.x + dx} ${a.y + Math.sqrt(324 - dx * dx)} V ${out}`;
      if (b.y !== a.y + rowGap) {
        const left = a.x + b.x < width;
        const gutter = 2 + 4 * lane(left ? 0 : 1);
        d += ` H ${left ? gutter : width - gutter} V ${b.y - 34 - (lane(b.y - 1) % 4) * 6}`;
      }
      d += ` H ${b.x + tx} V ${b.y - Math.sqrt(324 - tx * tx)}`;
      paths.push({ edge, d });
    }
    return { nodes, paths, recent, width, height: nodes.at(-1)!.y + 74 };
  }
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
