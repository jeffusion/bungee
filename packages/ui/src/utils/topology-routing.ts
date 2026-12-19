import type { TopologyEdge, TopologyEndpoint, TopologyRoute, TopologyService } from './route-topology';

/**
 * Optimal orthogonal routing primitives shared by the desktop schematic and the narrow compact
 * topology. Every primitive is a pure function of its inputs: no DOM access, no randomness and a
 * deterministic tie-break by identifier, so the same graph always yields the same geometry.
 */

export interface ChannelNet { id: string; a: number; b: number }

export interface TrackAssignment { trackById: Map<string, number>; trackCount: number }

export interface Point { x: number; y: number }

const HARD = 1_000_000;

/** Value strictly inside the open interval spanned by `u`. */
const inside = (v: number, u: ChannelNet): boolean =>
  v > Math.min(u.a, u.b) + 0.01 && v < Math.max(u.a, u.b) - 0.01;

/**
 * Crossing penalty of placing `i` before `j` on the track axis (`i` closer to the source column).
 *
 * A two-point orthogonal trace runs horizontally at `a`, vertically on its track, then horizontally
 * at `b`. When `track(i) < track(j)` the right-hand run of `i` (from its track to the target column)
 * and the left-hand run of `j` (from the source column to its track) share a level exactly when
 * `i.b` and `j.a` coincide, which is forbidden in this ordering. Each trace crosses the other's
 * vertical run once per endpoint strictly inside that run's open span.
 */
function crossingCost(i: ChannelNet, j: ChannelNet): number {
  let cost = 0;
  if (Math.abs(i.b - j.a) < 3) cost += HARD;
  if (inside(i.b, j)) cost += 1;
  if (inside(j.a, i)) cost += 1;
  return cost;
}

/**
 * Exact minimum-cost linear ordering under a pairwise cost `cost[u][v]` paid once for every pair
 * with `u` placed before `v`. Bitmask DP over ordered selections: `dp[mask]` is the cheapest cost of
 * the set `mask` as a prefix, and appending `next` pays its cost against every member of `mask`.
 * Every pair is therefore paid exactly once, which makes the result exact for pairwise objectives.
 */
function linearOrderingDp(cost: readonly (Readonly<ArrayLike<number>>)[]): number[] {
  const m = cost.length;
  const full = 1 << m;
  const dp = new Float64Array(full).fill(Infinity);
  const parent = new Int8Array(full).fill(-1);
  dp[0] = 0;
  for (let mask = 0; mask < full; mask++) {
    const base = dp[mask]!;
    if (!Number.isFinite(base)) continue;
    for (let next = 0; next < m; next++) {
      if (mask & (1 << next)) continue;
      let added = 0;
      for (let placed = 0; placed < m; placed++) if (mask & (1 << placed)) added += cost[placed]![next]!;
      const nextMask = mask | (1 << next);
      if (base + added < dp[nextMask]! - 1e-9) {
        dp[nextMask] = base + added;
        parent[nextMask] = next;
      }
    }
  }
  const order: number[] = [];
  for (let mask = full - 1; mask > 0;) {
    const last = parent[mask]!;
    order.push(last);
    mask &= ~(1 << last);
  }
  order.reverse();
  return order;
}

/**
 * Minimum-cost linear ordering of the nets of one conflict component.
 *
 * `m <= 9` is solved exactly with a bitmask DP over (set of ordered nets, last net): appending a net
 * only pays its pair cost against the last net, so every pair is paid exactly once when the later of
 * the two is appended. This is exact for pairwise-separable objectives such as this crossing cost.
 * Larger components use a preference-score seed followed by sifting until no improvement remains.
 */
function optimalOrder(nets: readonly ChannelNet[]): ChannelNet[] {
  const m = nets.length;
  if (m <= 1) return [...nets];
  const cost = Array.from({ length: m }, (_, i) =>
    Float64Array.from(nets, (_, j) => (i === j ? 0 : crossingCost(nets[i]!, nets[j]!))));
  if (m > 9) {
    const score = nets.map((_, i) => cost.reduce((sum, row, j) => sum + (row[i] ?? 0) - (cost[i]?.[j] ?? 0), 0));
    const order = nets.map((_, i) => i).sort((a, b) => score[a]! - score[b]! || a - b);
    let improved = true;
    for (let round = 0; improved && round < 6; round++) {
      improved = false;
      for (let position = 0; position < m; position++) {
        const current = order[position]!;
        const others = order.filter((_, index) => index !== position);
        let bestCost = Infinity;
        let bestOrder = order;
        for (let slot = 0; slot < m; slot++) {
          const candidate = [...others.slice(0, slot), current, ...others.slice(slot)];
          let total = 0;
          for (let x = 0; x < m; x++) for (let y = x + 1; y < m; y++) total += cost[candidate[x]!]![candidate[y]!]!;
          if (total < bestCost - 1e-9) { bestCost = total; bestOrder = candidate; }
        }
        if (bestOrder !== order) { order.splice(0, m, ...bestOrder); improved = true; }
      }
    }
    return order.map(index => nets[index]!);
  }
  return linearOrderingDp(cost).map(index => nets[index]!);
}

/**
 * Assigns every net a track index. Track 0 is the one closest to the source column.
 *
 * The relative order produced by `optimalOrder` is preserved: a net is never placed on an earlier
 * track than a peer that must precede it. Intervals that overlap along the shared axis (with the
 * requested clearance) go to different tracks; disjoint spans reuse the same track. Straight nets
 * (`a === b`) never occupy a track.
 */
export function solveChannelTracks(nets: readonly ChannelNet[], clearance = 8): TrackAssignment {
  const active = nets.filter(net => Math.abs(net.a - net.b) > 0.01);
  const trackById = new Map<string, number>();
  for (const net of nets) if (!active.includes(net)) trackById.set(net.id, -1);
  if (!active.length) return { trackById, trackCount: 0 };
  const sorted = [...active].sort((x, y) => Math.min(x.a, x.b) - Math.min(y.a, y.b) || x.id.localeCompare(y.id));
  // Nets whose spans overlap form one conflict component and are solved together.
  const components: ChannelNet[][] = [];
  const visited = new Set<string>();
  for (const net of sorted) {
    if (visited.has(net.id)) continue;
    const queue = [net];
    const component: ChannelNet[] = [];
    visited.add(net.id);
    while (queue.length) {
      const current = queue.shift()!;
      component.push(current);
      for (const other of sorted) {
        if (visited.has(other.id)) continue;
        const coupled = Math.min(Math.max(current.a, current.b), Math.max(other.a, other.b)) + clearance
          >= Math.max(Math.min(current.a, current.b), Math.min(other.a, other.b));
        if (coupled) { visited.add(other.id); queue.push(other); }
      }
    }
    components.push(component);
  }
  let trackCount = 0;
  for (const component of components) {
    const ordered = optimalOrder(component);
    const tracks: { top: number; bottom: number; net: ChannelNet }[][] = [];
    const place = (net: ChannelNet, minimum: number): number => {
      const low = Math.min(net.a, net.b);
      const high = Math.max(net.a, net.b);
      for (let t = minimum; t < tracks.length; t++) {
        const free = tracks[t]!.every(entry => entry.bottom + clearance <= low || entry.top - clearance >= high);
        if (free) { tracks[t]!.push({ top: low, bottom: high, net }); return t; }
      }
      tracks.push([{ top: low, bottom: high, net }]);
      return tracks.length - 1;
    };
    for (const net of ordered) {
      let minimum = 0;
      for (const [index, track] of tracks.entries()) {
        for (const placed of track) {
          if (crossingCost(placed.net, net) < crossingCost(net, placed.net)) minimum = Math.max(minimum, index + 1);
        }
      }
      trackById.set(net.id, place(net, minimum));
    }
    trackCount = Math.max(trackCount, tracks.length);
  }
  return { trackById, trackCount };
}

/**
 * Nested same-side bus routing. Spans are packed longest-first? No: shortest-first, so a short span
 * takes the innermost free track and a span that contains it can never share that track and ends up
 * further out. Nested C-shaped traces therefore never cross and never share a level.
 */
export function solveNestedBusTracks(
  intervals: readonly { id: string; low: number; high: number }[],
  clearance = 7,
): TrackAssignment {
  const trackById = new Map<string, number>();
  const tracks: { top: number; bottom: number }[][] = [];
  const ordered = [...intervals].sort((x, y) => (x.high - x.low) - (y.high - y.low) || x.low - y.low || x.id.localeCompare(y.id));
  for (const item of ordered) {
    let assigned = -1;
    for (let t = 0; t < tracks.length; t++) {
      const free = tracks[t]!.every(entry => entry.bottom + clearance <= item.low || entry.top - clearance >= item.high);
      if (free) { tracks[t]!.push({ top: item.low, bottom: item.high }); assigned = t; break; }
    }
    if (assigned < 0) {
      tracks.push([{ top: item.low, bottom: item.high }]);
      assigned = tracks.length - 1;
    }
    trackById.set(item.id, assigned);
  }
  return { trackById, trackCount: tracks.length };
}

/**
 * Weighted isotonic layout: minimise Σ wᵢ(yᵢ - tᵢ)² subject to yᵢ₊₁ - yᵢ >= minSteps[i] and
 * y₀ >= minStart. Solved with the pool-adjacent-violators algorithm after shifting every target by
 * the accumulated minimum steps. When `maxEnd` is given and reachable, positions beyond it are
 * pulled back from the right so the column never stretches the canvas further than necessary.
 */
export function solveIsotonicLayout(
  targets: readonly number[],
  weights: readonly number[],
  minSteps: readonly number[],
  minStart: number,
  maxEnd?: number,
): number[] {
  const count = targets.length;
  if (!count) return [];
  const offsets: number[] = [0];
  for (const step of minSteps.slice(0, count - 1)) offsets.push(offsets.at(-1)! + step);
  const blocks: { start: number; end: number; sumW: number; sumWA: number }[] = [];
  const meanOf = (block: { sumW: number; sumWA: number }) => block.sumWA / block.sumW;
  for (let i = 0; i < count; i++) {
    const w = Math.max(1e-6, weights[i] ?? 1);
    blocks.push({ start: i, end: i, sumW: w, sumWA: w * (targets[i]! - offsets[i]!) });
    while (blocks.length > 1 && meanOf(blocks.at(-2)!) > meanOf(blocks.at(-1)!) + 1e-9) {
      const right = blocks.pop()!;
      const left = blocks.pop()!;
      blocks.push({ start: left.start, end: right.end, sumW: left.sumW + right.sumW, sumWA: left.sumWA + right.sumWA });
    }
  }
  const maxZ = maxEnd !== undefined ? Math.max(minStart, maxEnd - offsets[count - 1]!) : Infinity;
  const result: number[] = new Array(count);
  for (const block of blocks) {
    const z = Math.max(minStart, Math.min(maxZ, meanOf(block)));
    for (let i = block.start; i <= block.end; i++) result[i] = z + offsets[i]!;
  }
  return result;
}

/**
 * Evenly distributed track coordinates inside `[left, right]`. The pitch never exceeds
 * `preferredPitch` and is compressed uniformly when the band is too narrow, so coordinates stay
 * strictly increasing with at least 1px between neighbours.
 */
export function distributeTrackPositions(left: number, right: number, trackCount: number, preferredPitch: number): number[] {
  if (trackCount <= 0) return [];
  if (trackCount === 1) return [Math.round((left + right) / 2)];
  const span = right - left;
  const pitch = Math.max(1, Math.min(preferredPitch, (span - 1) / (trackCount - 1)));
  const used = pitch * (trackCount - 1);
  const start = left + (span - used) / 2;
  return Array.from({ length: trackCount }, (_, index) => Math.round(start + index * pitch));
}

/** Orthogonal polyline as an SVG path. Consecutive duplicate and collinear points are removed. */
export function orthogonalPath(points: readonly Point[]): string {
  const kept: Point[] = [];
  for (const point of points) {
    const last = kept.at(-1);
    if (last && last.x === point.x && last.y === point.y) continue;
    const before = kept.at(-2);
    if (last && before && ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))) kept.pop();
    kept.push({ x: point.x, y: point.y });
  }
  if (kept.length < 2) return '';
  return kept.map((pt, index) => `${index === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
}

export interface ColumnOrderInput {
  readonly routes: readonly TopologyRoute[];
  readonly services: readonly TopologyService[];
  readonly endpoints: readonly TopologyEndpoint[];
  readonly edges: readonly TopologyEdge[];
}

export interface ColumnOrder {
  readonly routes: readonly TopologyRoute[];
  readonly services: readonly TopologyService[];
  readonly endpoints: readonly TopologyEndpoint[];
}

const naturalCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Human-friendly natural ordering (A → Z with numeric runs compared as numbers), independent of host locale. */
function compareNatural(a: string, b: string): number {
  return naturalCollator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Deterministic column order shared by the desktop schematic and the narrow compact layout.
 *
 * Every column is sorted by a fixed natural-order rule regardless of traffic, topology or input
 * order, so node positions never move while users watch the graph:
 * - routes: route path;
 * - services: service name;
 * - endpoints: display target, then owner label for shared targets.
 * Crossing minimisation is performed by the routing engines (isotonic alignment, loop corridors,
 * channel tracks and port ordering) inside this fixed order.
 */
export function solveColumnOrder(input: ColumnOrderInput): ColumnOrder {
  const routes = [...input.routes].sort((a, b) => compareNatural(a.path, b.path) || a.id.localeCompare(b.id));
  const services = [...input.services].sort((a, b) => compareNatural(a.name, b.name) || a.id.localeCompare(b.id));
  const endpoints = [...input.endpoints].sort((a, b) =>
    compareNatural(a.displayTarget, b.displayTarget)
    || compareNatural(a.ownerLabel, b.ownerLabel)
    || a.id.localeCompare(b.id));
  return { routes, services, endpoints };
}

export interface SchematicBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly inTopY: number;
  readonly inBottomY: number;
  readonly outY: number;
}

export interface SchematicEdgePath {
  readonly edge: TopologyEdge;
  readonly path: string;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

export interface SchematicIngressTrace {
  readonly clientId: string;
  readonly routeIds: readonly string[];
  readonly branches: readonly { routeId: string; edgeId: string; y: number }[];
  readonly path: string;
  readonly trunkX: number;
  readonly label: string;
  readonly y: number;
  readonly startX: number;
  readonly endX: number;
}

export interface SchematicTopologyLayout {
  readonly width: number;
  readonly height: number;
  readonly columns: {
    readonly clients: { readonly x: number; readonly w: number; readonly y: number; readonly h: number };
    readonly routes: { readonly x: number; readonly w: number };
    readonly services: { readonly x: number; readonly w: number } | null;
    readonly endpoints: { readonly x: number; readonly w: number };
  };
  readonly boxes: ReadonlyMap<string, SchematicBox>;
  readonly edgePaths: readonly SchematicEdgePath[];
  readonly ingressTraces: readonly SchematicIngressTrace[];
}

/** Minimal client view used by the ingress rail; structural fields of `TopologyClient` are irrelevant here. */
export interface SchematicClient { readonly id: string; readonly kind: 'ip' | 'aggregate' | 'idle'; readonly label: string }

interface SchematicGeometry {
  readonly dense: boolean;
  readonly cardH: number;
  readonly tightGap: number;
  readonly loopGap: number;
  readonly loopLanePitch: number;
  readonly routeW: number;
  readonly serviceW: number;
  readonly endpointW: number;
  readonly inTopOffset: number;
  readonly inBottomOffset: number;
}

interface LoopLane { readonly gapIndex: number; readonly offset: number }

/**
 * Horizontal loop traces between cards of one column share the gap below a card. Every loop picks
 * the least loaded gap between its two endpoints (self loops use the gap below the card) so long
 * loops spread across several gaps instead of stacking on one, and each gap grows by one lane pitch
 * per hosted trace so lanes never share a level. Among equally loaded gaps the one with the smallest
 * `gapPenalty` wins, which keeps the two vertical runs of a loop clear of forward traces.
 */
function assignLoopLanes(
  loops: readonly TopologyEdge[],
  ids: readonly string[],
  geometry: SchematicGeometry,
  gapPenalty: (gap: number, from: number, to: number) => number = () => 0,
): { laneByEdge: Map<string, LoopLane>; lanesPerGap: number[] } {
  const position = new Map(ids.map((id, index) => [id, index] as const));
  const lanesPerGap = new Array<number>(ids.length).fill(0);
  const laneByEdge = new Map<string, LoopLane>();
  const options = (edge: TopologyEdge): number[] => {
    const from = position.get(edge.fromId)!;
    const to = position.get(edge.toId)!;
    if (from === to) return [Math.min(from, ids.length - 1)];
    const gaps: number[] = [];
    for (let gap = Math.min(from, to); gap < Math.max(from, to); gap++) gaps.push(gap);
    return gaps;
  };
  const ordered = [...loops].sort((a, b) =>
    Math.abs(position.get(a.fromId)! - position.get(a.toId)!) - Math.abs(position.get(b.fromId)! - position.get(b.toId)!)
    || a.id.localeCompare(b.id));
  for (const edge of ordered) {
    const candidates = options(edge);
    const from = position.get(edge.fromId)!, to = position.get(edge.toId)!;
    let chosen = candidates[0]!;
    for (const gap of candidates) {
      const ahead = lanesPerGap[gap]! - lanesPerGap[chosen]!;
      if (ahead < 0 || (ahead === 0 && gapPenalty(gap, from, to) < gapPenalty(chosen, from, to))) chosen = gap;
    }
    laneByEdge.set(edge.id, { gapIndex: chosen, offset: geometry.loopGap / 2 + lanesPerGap[chosen]! * geometry.loopLanePitch });
    lanesPerGap[chosen]! += 1;
  }
  return { laneByEdge, lanesPerGap };
}

interface ColumnPlan {
  readonly ids: readonly string[];
  readonly index: ReadonlyMap<string, number>;
  readonly minSteps: readonly number[];
}

function planColumn(ids: readonly string[], lanesPerGap: readonly number[], geometry: SchematicGeometry): ColumnPlan {
  const minSteps = ids.map((_, position) => {
    const lanes = lanesPerGap[position] ?? 0;
    return geometry.cardH + (lanes ? geometry.loopGap + (lanes - 1) * geometry.loopLanePitch : geometry.tightGap);
  });
  return { ids, index: new Map(ids.map((id, position) => [id, position] as const)), minSteps };
}

/** Packed height of a column, excluding the trailing gap below its last card. */
function packedHeight(plan: ColumnPlan, cardH: number): number {
  if (!plan.ids.length) return 0;
  return plan.minSteps.slice(0, -1).reduce((sum, step) => sum + step, 0) + cardH;
}

function packColumn(plan: ColumnPlan, start: number): number[] {
  const ys: number[] = [];
  let cursor = start;
  plan.ids.forEach((_, position) => {
    ys.push(cursor);
    cursor += plan.minSteps[position]!;
  });
  return ys;
}

/** Round to integers, then repair the minimum steps so gaps never collapse. */
function roundMonotone(values: readonly number[], minSteps: readonly number[], minStart: number): number[] {
  const rounded = values.map(value => Math.round(value));
  for (let i = 0; i < rounded.length; i++) {
    const floor = i === 0 ? minStart : rounded[i - 1]! + minSteps[i - 1]!;
    if (rounded[i]! < floor) rounded[i] = floor;
  }
  return rounded;
}

/**
 * Desktop schematic layout engine.
 *
 * Pipeline: structural edges → loop lanes → adaptive gutter widths → order-preserving isotonic
 * vertical alignment → bypass corridors → direction-aware ports → channel tracks → orthogonal
 * paths → ingress rail. Column X positions and the ingress rail geometry depend only on structural
 * edges, so idle and live snapshots share the exact same frame.
 */
export function layoutSchematicTopologyEngine(
  clients: readonly SchematicClient[],
  routes: readonly TopologyRoute[],
  services: readonly TopologyService[],
  endpoints: readonly TopologyEndpoint[],
  edges: readonly TopologyEdge[],
  selectedIp: string | null = null,
): SchematicTopologyLayout {
  const hasServices = services.length > 0;
  const dense = Math.max(routes.length, services.length, endpoints.length) >= 7;
  const cardH = dense ? 40 : 46;
  const geometry: SchematicGeometry = {
    dense, cardH, tightGap: dense ? 8 : 10, loopGap: dense ? 16 : 18, loopLanePitch: 7,
    routeW: dense ? 226 : 242, serviceW: dense ? 194 : 210, endpointW: dense ? 248 : 268,
    inTopOffset: Math.round(cardH * 0.28), inBottomOffset: cardH - Math.round(cardH * 0.25),
  };
  const { inTopOffset, inBottomOffset } = geometry;
  const headerY = 26, padX = 12, padBottom = 10, railW = 22, gapRailRoute = 188;
  const pitch = dense ? 8 : 9, bandPad = 6, subGap = 8;
  const railX = padX;
  const routeX = railX + railW + gapRailRoute;
  const routeRight = routeX + geometry.routeW;

  const structural = edges.filter(edge => edge.kind !== 'client_route');
  const outgoing = new Map<string, TopologyEdge[]>();
  const incoming = new Map<string, TopologyEdge[]>();
  const edgeById = new Map<string, TopologyEdge>();
  for (const edge of structural) {
    outgoing.set(edge.fromId, [...(outgoing.get(edge.fromId) ?? []), edge]);
    incoming.set(edge.toId, [...(incoming.get(edge.toId) ?? []), edge]);
    edgeById.set(edge.id, edge);
  }
  const routeIds = routes.map(route => route.id);
  const serviceIds = services.map(service => service.id);
  const endpointIds = endpoints.map(endpoint => endpoint.id);
  const columnOf = (id: string): 0 | 1 | 2 | -1 =>
    routeIds.includes(id) ? 0 : serviceIds.includes(id) ? 1 : endpointIds.includes(id) ? 2 : -1;

  const routeLoops = structural.filter(edge => edge.kind === 'route_route' && columnOf(edge.fromId) === 0 && columnOf(edge.toId) === 0);
  const serviceLoops = structural.filter(edge => edge.kind === 'service_service' && columnOf(edge.fromId) === 1 && columnOf(edge.toId) === 1);
  // Loop corridors prefer the gap whose vertical runs cross the fewest forward traces: the run right
  // of the column crosses the outgoing structural edges of the cards it passes, the run left of the
  // column crosses their incoming ones (client traces enter from the far left and never count).
  const loopGapPenalty = (ids: readonly string[], incomingKind: string | null): ((gap: number, from: number, to: number) => number) => {
    const index = new Map(ids.map((id, position) => [id, position] as const));
    const outgoingByCard = new Map<string, number>(), incomingByCard = new Map<string, number>();
    for (const edge of structural) {
      if (edge.kind === 'route_route' || edge.kind === 'service_service' || edge.kind === 'client_route') continue;
      if (index.has(edge.fromId) && columnOf(edge.toId) > columnOf(edge.fromId)) outgoingByCard.set(edge.fromId, (outgoingByCard.get(edge.fromId) ?? 0) + 1);
      if (index.has(edge.toId) && (edge.kind === 'route_service' || (incomingKind !== null && edge.kind === incomingKind))) incomingByCard.set(edge.toId, (incomingByCard.get(edge.toId) ?? 0) + 1);
    }
    return (gap, from, to) => {
      let penalty = 0;
      for (let card = Math.min(from, gap + 1); card < Math.max(from, gap + 1); card++) penalty += outgoingByCard.get(ids[card]!) ?? 0;
      for (let card = Math.min(to, gap + 1); card < Math.max(to, gap + 1); card++) penalty += incomingByCard.get(ids[card]!) ?? 0;
      return penalty;
    };
  };
  const routeLane = assignLoopLanes(routeLoops, routeIds, geometry, loopGapPenalty(routeIds, null));
  const serviceLane = assignLoopLanes(serviceLoops, serviceIds, geometry, loopGapPenalty(serviceIds, 'route_service'));
  const routePlan = planColumn(routeIds, routeLane.lanesPerGap, geometry);
  const servicePlan = planColumn(serviceIds, serviceLane.lanesPerGap, geometry);
  const endpointPlan = planColumn(endpointIds, [], geometry);

  // ---- Vertical positions -----------------------------------------------------------------------
  // Routes anchor the frame from the header; downstream columns align to their sources while keeping
  // column order and minimum steps. Positions never depend on column X, so the frame is fixed before
  // the gutter widths are known.
  const routeYs = packColumn(routePlan, headerY);
  const routesBottom = routeYs.length ? routeYs.at(-1)! + cardH : headerY;
  const routeTopOf = new Map(routeIds.map((id, index) => [id, routeYs[index]!] as const));

  const serviceYs = services.length ? roundMonotone(solveIsotonicLayout(
    servicePlan.ids.map(id => {
      const sources = (incoming.get(id) ?? []).filter(edge => columnOf(edge.fromId) === 0);
      return sources.length
        ? sources.reduce((sum, edge) => sum + routeTopOf.get(edge.fromId)!, 0) / sources.length
        : headerY + servicePlan.index.get(id)! * (cardH + geometry.tightGap);
    }),
    servicePlan.ids.map(id => {
      const sources = (incoming.get(id) ?? []).filter(edge => columnOf(edge.fromId) === 0);
      return sources.length === 1 ? 2 : sources.length ? 1.2 : 0.3;
    }),
    servicePlan.minSteps, headerY,
    Math.max(routesBottom, headerY + packedHeight(servicePlan, cardH)) - cardH,
  ), servicePlan.minSteps, headerY) : [];
  const serviceTopOf = new Map(serviceIds.map((id, index) => [id, serviceYs[index]!] as const));
  const servicesBottom = serviceYs.length ? serviceYs.at(-1)! + cardH : headerY;

  // Endpoints align to every visible source (routes weigh a little more so a bypass corridor stays
  // level with its origin); a sole source pins the target for a zero-bend trace.
  const endpointYs = roundMonotone(solveIsotonicLayout(
    endpointPlan.ids.map(id => {
      const sources = (incoming.get(id) ?? []).filter(edge => columnOf(edge.fromId) >= 0);
      if (!sources.length) return headerY + endpointPlan.index.get(id)! * (cardH + geometry.tightGap);
      const weighted = sources.map(edge => ({ value: columnOf(edge.fromId) === 0 ? routeTopOf.get(edge.fromId)! : serviceTopOf.get(edge.fromId)!, weight: columnOf(edge.fromId) === 0 ? 1.2 : 1 }));
      return weighted.reduce((sum, item) => sum + item.value * item.weight, 0) / weighted.reduce((sum, item) => sum + item.weight, 0);
    }),
    endpointPlan.ids.map(id => ((incoming.get(id) ?? []).length === 1 ? 2.2 : 1)),
    endpointPlan.minSteps, headerY,
    Math.max(routesBottom, servicesBottom, headerY + packedHeight(endpointPlan, cardH)) - cardH,
  ), endpointPlan.minSteps, headerY);
  const endpointsBottom = endpointYs.length ? endpointYs.at(-1)! + cardH : headerY;
  const topOf = (id: string): number => routeTopOf.get(id) ?? serviceTopOf.get(id)
    ?? endpointYs[endpointPlan.index.get(id)!] ?? headerY;
  const cardBox = (id: string, x: number, w: number): SchematicBox => {
    const y = topOf(id);
    return { id, x, y, w, h: cardH, inTopY: y + inTopOffset, inBottomY: y + inBottomOffset, outY: Math.round(y + cardH / 2) };
  };

  // ---- Bypass corridors for direct route→endpoint traces over the service column -----------------
  // Service loop horizontals occupy the gaps between service cards, so they are reserved first and
  // bypass corridors never share a level with them.
  const directEdges = hasServices ? structural.filter(edge => edge.kind === 'route_endpoint') : [];
  const bypassOccupied = serviceLoops.map(edge => {
    const lane = serviceLane.laneByEdge.get(edge.id)!;
    return serviceYs[lane.gapIndex]! + cardH + lane.offset;
  });
  const bypass = assignBypassCorridors(
    directEdges,
    new Map(directEdges.map(edge => [edge.id, Math.round(topOf(edge.fromId) + cardH / 2)] as const)),
    new Map(directEdges.map(edge => [edge.id, Math.round(topOf(edge.toId) + cardH / 2)] as const)),
    serviceYs, serviceYs.map(y => y + cardH), headerY, 6, bypassOccupied,
  );

  // ---- Direction-aware ports ----------------------------------------------------------------------
  // Outgoing ports are sorted by the level the trace visits first (corridor, bypass or target), which
  // removes fan-out self-crossings right at the source card; inbound ports by the level it arrives from.
  // Same-column loops leave through the corridor above or below the card: an upward loop takes the
  // top-most port and a downward loop the bottom-most one, so the innermost loop bus hugs the card edge
  // without cutting across a forward lead that leaves the same side.
  const comparePortKey = (a: readonly [number, number], b: readonly [number, number]): number => a[0] - b[0] || a[1] - b[1];
  const corridorY = (edge: TopologyEdge): number => {
    const lane = edge.kind === 'route_route' ? routeLane.laneByEdge.get(edge.id) : serviceLane.laneByEdge.get(edge.id);
    if (!lane) return NaN;
    return (edge.kind === 'route_route' ? routeYs : serviceYs)[lane.gapIndex]! + cardH + lane.offset;
  };
  const isLoop = (edge: TopologyEdge): boolean => edge.kind === 'route_route' || edge.kind === 'service_service';
  const firstStop = (edge: TopologyEdge): number => {
    if (isLoop(edge)) return corridorY(edge);
    if (edge.kind === 'route_endpoint' && hasServices) return bypass.get(edge.id)!;
    return topOf(edge.toId) + cardH / 2;
  };
  const outPortKey = (id: string, edge: TopologyEdge): [number, number] => {
    if (!isLoop(edge)) return [0, firstStop(edge)];
    const corridor = corridorY(edge);
    return corridor < topOf(id) + cardH / 2 ? [-1, -corridor] : [1, -corridor];
  };
  const spread = (centre: number, count: number, step: number, low: number, high: number): number[] => {
    if (count <= 0) return [];
    const fitted = Math.min(step, count > 1 ? (high - low) / (count - 1) : step);
    return Array.from({ length: count }, (_, index) => {
      const value = centre + (index - (count - 1) / 2) * fitted;
      return Math.min(high, Math.max(low, value));
    });
  };
  const portStep = dense ? 8 : 9;
  const outPortY = new Map<string, number>();
  for (const id of [...routeIds, ...serviceIds]) {
    const list = (outgoing.get(id) ?? []).filter(edge => columnOf(edge.toId) >= 0)
      .sort((a, b) => comparePortKey(outPortKey(id, a), outPortKey(id, b)) || a.id.localeCompare(b.id));
    const ys = spread(Math.round(topOf(id) + cardH / 2), list.length, portStep, topOf(id) + 5, topOf(id) + cardH - 5);
    list.forEach((edge, index) => outPortY.set(edge.id, Math.round(ys[index]!)));
  }
  // Inbound ports are ordered by the height the trace arrives from: a loop coming down from the
  // corridor above takes the upper ports, a loop rising from below the lower ones, and forward traces
  // in between by the height of their source port.
  const inPortKey = (id: string, edge: TopologyEdge): [number, number] => {
    if (!isLoop(edge)) return [0, outPortY.get(edge.id) ?? topOf(edge.fromId) + cardH / 2];
    const corridor = corridorY(edge);
    return corridor < topOf(id) + cardH / 2 ? [-1, -corridor] : [1, -corridor];
  };
  const routeLoopIn = new Map<string, number>();
  const routeLoopCount = new Map<string, number>();
  for (const id of routeIds) {
    const loops = (incoming.get(id) ?? []).filter(edge => edge.kind === 'route_route' && columnOf(edge.fromId) === 0)
      .sort((a, b) => comparePortKey(inPortKey(id, a), inPortKey(id, b)) || a.id.localeCompare(b.id));
    routeLoopCount.set(id, loops.length);
    const inTop = topOf(id) + inTopOffset, inBottom = topOf(id) + inBottomOffset;
    const low = inBottom - Math.min(6 * (loops.length - 1) / 2, (inBottom - inTop) / 2);
    const high = Math.min(topOf(id) + cardH - 3, inBottom + 6 * (loops.length - 1) / 2);
    const ys = spread(inBottom, loops.length, 6, low, high);
    loops.forEach((edge, index) => routeLoopIn.set(edge.id, Math.round(ys[index]!)));
  }
  const serviceIn = new Map<string, number>();
  for (const id of serviceIds) {
    const list = (incoming.get(id) ?? []).filter(edge => (edge.kind === 'route_service' || edge.kind === 'service_service') && columnOf(edge.fromId) >= 0)
      .sort((a, b) => comparePortKey(inPortKey(id, a), inPortKey(id, b)) || a.id.localeCompare(b.id));
    const ys = spread(Math.round(topOf(id) + cardH / 2), list.length, 10, topOf(id) + 5, topOf(id) + cardH - 5);
    list.forEach((edge, index) => serviceIn.set(edge.id, Math.round(ys[index]!)));
  }
  const endpointIn = new Map<string, number>();
  // Endpoint inbound ports follow the height the trace arrives from: a bypass corridor for direct
  // route traces over the service column, otherwise the source port.
  const endpointArrive = (edge: TopologyEdge): number =>
    edge.kind === 'route_endpoint' && hasServices ? bypass.get(edge.id)! : outPortY.get(edge.id) ?? topOf(edge.fromId) + cardH / 2;
  for (const id of endpointIds) {
    const list = (incoming.get(id) ?? []).filter(edge => columnOf(edge.fromId) >= 0)
      .sort((a, b) => endpointArrive(a) - endpointArrive(b) || a.id.localeCompare(b.id));
    const ys = spread(Math.round(topOf(id) + cardH / 2), list.length, 10, topOf(id) + 5, topOf(id) + cardH - 5);
    list.forEach((edge, index) => endpointIn.set(edge.id, Math.round(ys[index]!)));
  }
  const inPortOf = (edge: TopologyEdge): number => routeLoopIn.get(edge.id) ?? serviceIn.get(edge.id) ?? endpointIn.get(edge.id) ?? Math.round(topOf(edge.toId) + cardH / 2);
  const outPortOf = (edge: TopologyEdge): number => outPortY.get(edge.id) ?? Math.round(topOf(edge.fromId) + cardH / 2);

  // ---- Zero-bend snapping ------------------------------------------------------------------------
  // When a forward trace's two ports are nearly level, pull both onto one level. The level must stay
  // inside both cards, keep the port order on each card (no neighbour may be crossed) and keep its
  // distance from every other port on the same card side; a bypass corridor may only follow when it
  // also clears every service card and every other corridor.
  const safeLevel = (id: string, y: number) => y >= topOf(id) + 5 && y <= topOf(id) + cardH - 5;
  const orderKept = (edge: TopologyEdge, ports: ReadonlyMap<string, number>, y: number): boolean => {
    // Ports of the same card side must keep their relative order: `edge` moves to `y` without passing
    // the port of any peer on the same card side.
    const id = ports === outPortY ? edge.fromId : edge.toId;
    for (const [otherId, otherY] of ports) {
      if (otherId === edge.id) continue;
      const other = edgeById.get(otherId)!;
      if ((ports === outPortY ? other.fromId : other.toId) !== id) continue;
      if (Math.abs(otherY - y) < 5.5) return false;
      const own = ports.get(edge.id)!;
      if ((own < otherY && y > otherY) || (own > otherY && y < otherY)) return false;
    }
    return true;
  };
  const clearOfServices = (y: number, clearance = 6): boolean => serviceYs.every((top, index) => y <= top - clearance || y >= serviceYs[index]! + cardH + clearance);
  const snapped: { edge: TopologyEdge; y: number }[] = [];
  for (const edge of structural) {
    if (edge.kind === 'route_route' || edge.kind === 'service_service' || columnOf(edge.toId) < 0 || columnOf(edge.fromId) < 0) continue;
    const startY = outPortOf(edge), endY = inPortOf(edge);
    if (Math.abs(startY - endY) > 14 || Math.abs(startY - endY) < 0.5) continue;
    const aligned = Math.round((startY + endY) / 2);
    if (!safeLevel(edge.fromId, aligned) || !safeLevel(edge.toId, aligned)) continue;
    if (!orderKept(edge, outPortY, aligned)) continue;
    if ((serviceIn.has(edge.id) || endpointIn.has(edge.id)) && !orderKept(edge, serviceIn.has(edge.id) ? serviceIn : endpointIn, aligned)) continue;
    if (edge.kind === 'route_endpoint' && hasServices && !clearOfServices(aligned)) continue;
    outPortY.set(edge.id, aligned);
    if (serviceIn.has(edge.id)) serviceIn.set(edge.id, aligned);
    if (endpointIn.has(edge.id)) endpointIn.set(edge.id, aligned);
    snapped.push({ edge, y: aligned });
  }
  // Nudge a bypass corridor onto a port level when that removes the remaining jog and stays clear.
  for (const { edge, y } of snapped) {
    if (edge.kind !== 'route_endpoint' || !hasServices) continue;
    const others = [...bypassOccupied, ...[...bypass.entries()].filter(([id]) => id !== edge.id).map(([, level]) => level)];
    if (clearOfServices(y) && others.every(level => Math.abs(level - y) >= 6)) bypass.set(edge.id, y);
  }
  for (const edge of directEdges) {
    if (snapped.some(item => item.edge.id === edge.id)) continue;
    const startY = outPortOf(edge), endY = inPortOf(edge), current = bypass.get(edge.id)!;
    const others = [...bypassOccupied, ...[...bypass.entries()].filter(([id]) => id !== edge.id).map(([, level]) => level)];
    for (const level of [startY, endY]) {
      if (level !== current && clearOfServices(level) && others.every(other => Math.abs(other - level) >= 6)) { bypass.set(edge.id, level); break; }
    }
  }

  // ---- Channel tracks (real pixel spans) ---------------------------------------------------------
  const loopOutNets = routeLoops.map(edge => ({ id: edge.id, low: Math.min(outPortOf(edge), corridorY(edge)), high: Math.max(outPortOf(edge), corridorY(edge)) }));
  const routeLoopInNets = routeLoops.map(edge => ({ id: edge.id, low: Math.min(corridorY(edge), inPortOf(edge)), high: Math.max(corridorY(edge), inPortOf(edge)) }));
  const serviceLoopOutNets = serviceLoops.map(edge => ({ id: edge.id, low: Math.min(outPortOf(edge), corridorY(edge)), high: Math.max(outPortOf(edge), corridorY(edge)) }));
  const serviceLoopInNets = serviceLoops.map(edge => ({ id: edge.id, low: Math.min(corridorY(edge), inPortOf(edge)), high: Math.max(corridorY(edge), inPortOf(edge)) }));
  const forward1 = structural.filter(edge => (hasServices ? edge.kind === 'route_service' : edge.kind === 'route_endpoint'));
  const forward2 = structural.filter(edge => edge.kind === 'service_endpoint');
  const main1Nets: ChannelNet[] = [
    ...forward1.map(edge => ({ id: edge.id, a: outPortOf(edge), b: inPortOf(edge) })),
    ...directEdges.map(edge => ({ id: edge.id, a: outPortOf(edge), b: bypass.get(edge.id)! })),
  ];
  const main2Nets: ChannelNet[] = [
    ...forward2.map(edge => ({ id: edge.id, a: outPortOf(edge), b: inPortOf(edge) })),
    ...directEdges.map(edge => ({ id: edge.id, a: bypass.get(edge.id)!, b: inPortOf(edge) })),
  ];
  const tracks = {
    loopOut: solveNestedBusTracks(loopOutNets, 7),
    routeLoopIn: solveNestedBusTracks(routeLoopInNets, 7),
    main1: solveChannelTracks(main1Nets, pitch),
    loopIn: solveNestedBusTracks(serviceLoopInNets, 7),
    loopOut2: solveNestedBusTracks(serviceLoopOutNets, 7),
    main2: solveChannelTracks(main2Nets, pitch),
  };

  // ---- Adaptive gutter widths and column X ---------------------------------------------------------
  // Each gutter hosts disjoint sub-bands (loops out, forward tracks, loops in); the widest requirement
  // sets the gutter so tracks never crowd. Widths depend only on structural tracks, never on client
  // traffic, so idle and live snapshots share the exact same frame.
  const bandWidth = (count: number, step: number) => (count > 0 ? 2 * bandPad + (count - 1) * step : 0);
  const loopOutW = bandWidth(tracks.loopOut.trackCount, 7);
  const routeLoopInW = bandWidth(tracks.routeLoopIn.trackCount, 7);
  const main1W = bandWidth(tracks.main1.trackCount, pitch);
  const serviceLoopInW = bandWidth(tracks.loopIn.trackCount, 7);
  const serviceLoopOutW = bandWidth(tracks.loopOut2.trackCount, 7);
  const main2W = bandWidth(tracks.main2.trackCount, pitch);
  const subBands1 = [loopOutW, main1W, serviceLoopInW].filter(width => width > 0);
  const subBands2 = [serviceLoopOutW, main2W].filter(width => width > 0);
  const gapRouteNext = Math.max(dense ? 76 : 86, subBands1.reduce((sum, width) => sum + width, 0) + subGap * Math.max(0, subBands1.length - 1));
  const gapServiceEndpoint = hasServices ? Math.max(dense ? 60 : 70, subBands2.reduce((sum, width) => sum + width, 0) + subGap * Math.max(0, subBands2.length - 1)) : 0;
  const serviceX = hasServices ? routeRight + gapRouteNext : 0;
  const endpointX = hasServices ? serviceX + geometry.serviceW + gapServiceEndpoint : routeRight + gapRouteNext;
  const gutter1Right = hasServices ? serviceX : endpointX;

  // ---- Boxes -------------------------------------------------------------------------------------
  const boxes = new Map<string, SchematicBox>();
  routeIds.forEach(id => boxes.set(id, cardBox(id, routeX, geometry.routeW)));
  serviceIds.forEach(id => boxes.set(id, cardBox(id, serviceX, geometry.serviceW)));
  endpointIds.forEach(id => boxes.set(id, cardBox(id, endpointX, geometry.endpointW)));

  // Track X positions. Same-side loop buses are C-shaped: the innermost track hugs the target column
  // so nested loops open outward without crossing.
  const loopOutX = distributeTrackPositions(routeRight + bandPad, routeRight + bandPad + loopOutW - bandPad, tracks.loopOut.trackCount, 7);
  const main1X = distributeTrackPositions(routeRight + loopOutW + (loopOutW ? subGap : 0) + bandPad, gutter1Right - serviceLoopInW - (serviceLoopInW ? subGap : 0) - bandPad, tracks.main1.trackCount, pitch);
  const loopInX = distributeTrackPositions(serviceX - serviceLoopInW + bandPad, serviceX - bandPad, tracks.loopIn.trackCount, 7).reverse();
  const loopOut2X = distributeTrackPositions(serviceX + geometry.serviceW + bandPad, serviceX + geometry.serviceW + bandPad + serviceLoopOutW - bandPad, tracks.loopOut2.trackCount, 7);
  const main2X = distributeTrackPositions(serviceX + geometry.serviceW + serviceLoopOutW + (serviceLoopOutW ? subGap : 0) + bandPad, endpointX - bandPad, tracks.main2.trackCount, pitch);
  const routeLoopInX = distributeTrackPositions(Math.max(routeX - 34, routeX - routeLoopInW + bandPad), routeX - bandPad, tracks.routeLoopIn.trackCount, 7).reverse();

  // ---- Orthogonal paths ----------------------------------------------------------------------------
  const edgePaths: SchematicEdgePath[] = [];
  for (const edge of structural) {
    const from = boxes.get(edge.fromId);
    const to = boxes.get(edge.toId);
    if (!from || !to) continue;
    const startX = from.x + from.w;
    const startY = outPortOf(edge);
    const endX = to.x;
    const endY = inPortOf(edge);
    let points: Point[];
    if (from.x === to.x) {
      const isRoute = edge.kind === 'route_route';
      const y = corridorY(edge);
      const outBus = (isRoute ? loopOutX : loopOut2X)[(isRoute ? tracks.loopOut : tracks.loopOut2).trackById.get(edge.id) ?? 0] ?? startX + 8;
      const inBus = (isRoute ? routeLoopInX : loopInX)[(isRoute ? tracks.routeLoopIn : tracks.loopIn).trackById.get(edge.id) ?? 0] ?? endX - 12;
      points = [{ x: startX, y: startY }, { x: outBus, y: startY }, { x: outBus, y }, { x: inBus, y }, { x: inBus, y: endY }, { x: endX, y: endY }];
    } else if (edge.kind === 'route_endpoint' && hasServices) {
      const y = bypass.get(edge.id)!;
      const left = main1X[tracks.main1.trackById.get(edge.id) ?? 0] ?? (routeRight + serviceX) / 2;
      const right = main2X[tracks.main2.trackById.get(edge.id) ?? 0] ?? (serviceX + geometry.serviceW + endpointX) / 2;
      if (startY === y && y === endY) points = [{ x: startX, y: startY }, { x: endX, y: endY }];
      else if (y === endY) points = [{ x: startX, y: startY }, { x: left, y: startY }, { x: left, y: endY }, { x: endX, y: endY }];
      else if (y === startY) points = [{ x: startX, y: startY }, { x: right, y: startY }, { x: right, y: endY }, { x: endX, y: endY }];
      else points = [{ x: startX, y: startY }, { x: left, y: startY }, { x: left, y }, { x: right, y }, { x: right, y: endY }, { x: endX, y: endY }];
    } else {
      const x = (edge.kind === 'service_endpoint' ? main2X : main1X)[(edge.kind === 'service_endpoint' ? tracks.main2 : tracks.main1).trackById.get(edge.id) ?? 0] ?? (startX + endX) / 2;
      points = startY === endY
        ? [{ x: startX, y: startY }, { x: endX, y: endY }]
        : [{ x: startX, y: startY }, { x, y: startY }, { x, y: endY }, { x: endX, y: endY }];
    }
    edgePaths.push({ edge, path: orthogonalPath(points), startX, startY, endX, endY });
  }

  // ---- Ingress rail --------------------------------------------------------------------------------
  const limit = 6, spacing = 22, leadSpan = 105;
  const railH = Math.max(limit * spacing, routesBottom - headerY);
  const candidates = clients.filter(client => client.kind === 'ip').map(client => ({
    client,
    links: edges.filter(edge => edge.kind === 'client_route' && edge.recent && edge.fromId === client.id && boxes.has(edge.toId)),
  })).filter(source => source.links.length > 0);
  const chosen: typeof candidates = [];
  const covered = new Set<string>();
  while (chosen.length < limit && candidates.length) {
    let best = 0, gain = -1;
    for (const [index, source] of candidates.entries()) {
      if (source.client.label === selectedIp) { best = index; gain = Infinity; break; }
      const count = source.links.reduce((sum, edge) => sum + Number(!covered.has(edge.toId)), 0);
      if (count > gain) { best = index; gain = count; }
    }
    const source = candidates.splice(best, 1)[0]!;
    chosen.push(source);
    for (const edge of source.links) covered.add(edge.toId);
  }
  const sources = chosen.map(({ client, links }) => ({
    client, links,
    routePositions: links.map(edge => routePlan.index.get(edge.toId)!).sort((a, b) => a - b),
  }));
  // Optimal vertical order: minimal pair crossings, then minimal total vertical distance.
  let bestOrder = sources;
  let bestScore = Infinity;
  for (const permutation of permutations(sources)) {
    const pairs = permutation.flatMap((source, index) => source.routePositions.map(position => [index, position] as const));
    const crossings = pairCrossings(pairs);
    const span = permutation.reduce((sum, source, index) => sum + source.routePositions.reduce((inner, position) => inner + Math.abs(position - index), 0), 0);
    const score = crossings * 1000 + span;
    if (score < bestScore - 1e-9) { bestScore = score; bestOrder = permutation; }
  }
  const orderedSources = bestOrder;
  const startX = railX + railW;
  const targetY = (source: typeof sources[number]): number => source.links.reduce((sum, edge) => sum + topOf(edge.toId) + cardH / 2, 0) / source.links.length;
  const traceYs = roundMonotone(solveIsotonicLayout(
    orderedSources.map(targetY),
    orderedSources.map(source => (source.links.length === 1 ? 2 : 1)),
    orderedSources.map(() => spacing), headerY + 18, headerY + railH - 4,
  ), orderedSources.map(() => spacing), headerY + 18);
  // Branch ports: every route card reserves a slot per member trace, spread around the card centre
  // (or the upper part when a route loop also enters the card).
  const peers = new Map<string, string[]>();
  for (const source of orderedSources) for (const edge of source.links) peers.set(edge.toId, [...(peers.get(edge.toId) ?? []), source.client.id]);
  const branchSets = orderedSources.map(({ client, links }) => {
    const members = links.map(edge => {
      const to = edge.toId;
      const slot = peers.get(to)!.indexOf(client.id);
      const loop = routeLoopCount.get(to) ?? 0;
      const base = loop ? topOf(to) + inTopOffset : topOf(to) + cardH / 2;
      const step = Math.min(7, ((loop ? inTopOffset : cardH / 2) - 4) * 2 / Math.max(1, peers.get(to)!.length - 1));
      return { routeId: to, edgeId: edge.id, y: Math.round(base + (slot - (peers.get(to)!.length - 1) / 2) * step) };
    });
    return members;
  });
  // Optimal trunk assignment: minimal crossings between leads and branches, unique trunk per source.
  const trunkSlots = distributeTrackPositions(startX + leadSpan + 5, routeX - 38, orderedSources.length, 8);
  let bestTrunks: number[] = trunkSlots.slice();
  let bestTrunkScore = Infinity;
  for (const permutation of permutations(trunkSlots)) {
    const trunks = permutation.map((x, index) => ({ x, low: Math.min(traceYs[index]!, ...branchSets[index]!.map(branch => branch.y)), high: Math.max(traceYs[index]!, ...branchSets[index]!.map(branch => branch.y)) }));
    let score = 0;
    orderedSources.forEach((_, index) => {
      const trunk = trunks[index]!;
      const y = traceYs[index]!;
      for (const other of trunks) {
        if (other === trunk) continue;
        // Lead segment [startX + leadSpan, trunk.x] at `y`.
        if (other.x > startX + leadSpan && other.x < trunk.x && y > other.low + 0.5 && y < other.high - 0.5) score += 1;
        // Branch segments [trunk.x, routeX] at each port level.
        for (const branch of branchSets[index]!) {
          if (other.x > trunk.x && other.x < routeX && branch.y > other.low + 0.5 && branch.y < other.high - 0.5) score += 1;
        }
      }
    });
    if (score < bestTrunkScore - 1e-9) { bestTrunkScore = score; bestTrunks = permutation; }
  }
  // Lead levels avoid the branch ports of traces whose trunk actually lies left of this one (collected
  // trunk by trunk from the left) and the lead levels of every other trace, so two lead runs never share
  // a level or collide with a port they have to pass.
  const occupiedPorts: number[] = [];
  const occupiedLeads: number[] = traceYs.slice();
  const trunkOrder = bestTrunks.map((_, index) => index).sort((a, b) => bestTrunks[a]! - bestTrunks[b]!);
  const leadYByIndex = new Map<number, number>();
  for (const index of trunkOrder) {
    const y = traceYs[index]!;
    const blocked = (level: number) => occupiedPorts.some(port => Math.abs(port - level) < 4)
      || occupiedLeads.some((lead, other) => other !== index && Math.abs(lead - level) < 4);
    let leadY = y;
    for (let offset = 1; blocked(leadY); offset++) {
      const candidate = y + (offset % 2 ? 1 : -1) * Math.ceil(offset / 2);
      if (candidate >= headerY + 4 && candidate <= headerY + railH - 4) leadY = candidate;
      else break;
    }
    leadYByIndex.set(index, leadY);
    occupiedLeads[index] = leadY;
    occupiedPorts.push(...branchSets[index]!.map(branch => branch.y));
  }
  const ingressTraces: SchematicIngressTrace[] = orderedSources.map(({ client }, index) => {
    const y = traceYs[index]!;
    const trunkX = bestTrunks[index]!;
    const branches = branchSets[index]!;
    const leadY = leadYByIndex.get(index)!;
    const ports = branches.map(branch => branch.y);
    const path = [
      orthogonalPath([{ x: startX, y }, { x: startX + leadSpan, y }, { x: startX + leadSpan, y: leadY }, { x: trunkX, y: leadY }]),
      orthogonalPath([{ x: trunkX, y: Math.min(leadY, ...ports) }, { x: trunkX, y: Math.max(leadY, ...ports) }]),
      ...ports.map(portY => orthogonalPath([{ x: trunkX, y: portY }, { x: routeX, y: portY }])),
    ].filter(Boolean).join(' ');
    return { clientId: client.id, label: client.label, routeIds: branches.map(branch => branch.routeId), branches, path, trunkX, y, startX, endX: routeX };
  });

  const totalWidth = endpointX + geometry.endpointW + padX;
  const maxBypass = directEdges.length ? Math.max(...bypass.values()) : headerY;
  const totalHeight = Math.max(headerY + railH, servicesBottom, endpointsBottom, maxBypass) + padBottom;
  return {
    width: totalWidth,
    height: totalHeight,
    columns: {
      clients: { x: railX, w: railW, y: headerY, h: railH },
      routes: { x: routeX, w: geometry.routeW },
      services: hasServices ? { x: serviceX, w: geometry.serviceW } : null,
      endpoints: { x: endpointX, w: geometry.endpointW },
    },
    boxes,
    edgePaths,
    ingressTraces,
  };
}

/**
 * Bypass corridor selection for direct route→endpoint traces that must clear the service column.
 *
 * Candidates are the start and end levels (zero-jog straight runs), the centre of wide gaps between
 * adjacent service cards, and stepped lanes above the first / below the last service. Each corridor
 * stays `clearance` away from every service card and from every other corridor already assigned, as
 * well as from the `reserved` levels (service loop horizontals that already occupy those gaps).
 */
function assignBypassCorridors(
  direct: readonly TopologyEdge[],
  startY: ReadonlyMap<string, number>,
  endY: ReadonlyMap<string, number>,
  serviceTops: readonly number[],
  serviceBottoms: readonly number[],
  headerY: number,
  clearance: number,
  reserved: readonly number[] = [],
): Map<string, number> {
  const corridor = new Map<string, number>();
  if (!direct.length) return corridor;
  const serviceTop = Math.min(...serviceTops);
  const serviceBottom = Math.max(...serviceBottoms);
  const occupied: number[] = [...reserved];
  const clearOf = (y: number) => serviceTops.every((top, index) => y <= top - clearance || y >= serviceBottoms[index]! + clearance);
  const away = (y: number) => occupied.every(other => Math.abs(other - y) >= clearance);
  const order = [...direct].sort((a, b) => (startY.get(a.id)! + endY.get(a.id)!) - (startY.get(b.id)! + endY.get(b.id)!) || a.id.localeCompare(b.id));
  for (const edge of order) {
    const start = startY.get(edge.id)!;
    const end = endY.get(edge.id)!;
    const candidates: number[] = [];
    if (clearOf(end) && away(end)) candidates.push(end);
    if (clearOf(start) && away(start)) candidates.push(start);
    for (let index = 0; index < serviceTops.length - 1; index++) {
      const gapTop = serviceBottoms[index]!;
      const gapBottom = serviceTops[index + 1]!;
      if (gapBottom - gapTop >= clearance * 2 + 2) {
        const mid = Math.round((gapTop + gapBottom) / 2);
        if (clearOf(mid) && away(mid)) candidates.push(mid);
      }
    }
    for (let step = 0; step <= order.length; step++) {
      const above = serviceTop - clearance - step * clearance;
      const below = serviceBottom + clearance + step * clearance;
      if (above >= headerY + 2 && clearOf(above) && away(above)) candidates.push(above);
      if (clearOf(below) && away(below)) candidates.push(below);
    }
    const distance = (y: number) => Math.abs(start - y) + Math.abs(end - y);
    const chosen = candidates.sort((a, b) => distance(a) - distance(b) || a - b)[0] ?? Math.max(serviceBottom + clearance, start, end);
    corridor.set(edge.id, chosen);
    occupied.push(chosen);
  }
  return corridor;
}

/** Enumerate all permutations of `items` (used only for ≤ 6 ingress sources). */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const result: T[][] = [];
  items.forEach((item, index) => {
    const rest = items.filter((_, position) => position !== index);
    for (const permutation of permutations(rest)) result.push([item, ...permutation]);
  });
  return result;
}

/** Crossing count of index pairs: (a1→b1) crosses (a2→b2) when the source order differs from the target order. */
function pairCrossings(pairs: readonly (readonly [number, number])[]): number {
  let crossings = 0;
  for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
    const [a1, b1] = pairs[i]!;
    const [a2, b2] = pairs[j]!;
    if ((a1 < a2) !== (b1 < b2)) crossings++;
  }
  return crossings;
}

export interface CompactNode {
  readonly node: TopologyRoute | TopologyService | TopologyEndpoint;
  readonly x: number;
  readonly y: number;
  readonly labelWidth: number;
}

export interface CompactLayout {
  readonly nodes: readonly CompactNode[];
  readonly paths: readonly { edge: TopologyEdge; d: string }[];
  readonly recent: ReadonlySet<string>;
  readonly width: number;
  readonly height: number;
}

const COMPACT = {
  railY: 32, radius: 18, topOffset: 124, rowGapMin: 160, pitch: 8, lanePitch: 7,
  loopClearance: 26, leaveClearance: 22, labelClearance: 70, portSpan: 8, sideMin: 10,
} as const;

/** Vertical distance from a circle centre to its rim at horizontal offset `dx`. */
const rimOffset = (dx: number): number => Math.sqrt(COMPACT.radius ** 2 - dx * dx);

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Narrow (compact) topology layout.
 *
 * Rows are `[routes, ...service depth rows, endpoints]` and keep the fixed column order of
 * `solveColumnOrder`, so the compact view lists nodes exactly like the desktop schematic. Between
 * adjacent rows, traces whose ports line up run straight and the rest
 * share horizontal channels assigned by `solveChannelTracks`; the row gap grows with the channel count.
 * Same-row loops leave through the upper rim, run above the row on nested tracks and re-enter through
 * the opposite upper rim. Traces that skip rows use dedicated outer vertical buses (nested tracks,
 * canvas margins grow with their count) and join the channels of their departure and arrival bands.
 */
export function layoutCompactTopology(
  routes: readonly TopologyRoute[],
  services: readonly TopologyService[],
  endpoints: readonly TopologyEndpoint[],
  edges: readonly TopologyEdge[],
): CompactLayout {
  type Node = TopologyRoute | TopologyService | TopologyEndpoint;
  type Side = 'left' | 'right';
  const depthRows = [...new Set(services.map(node => node.depth))].sort((a, b) => a - b);
  const layers: Node[][] = [[...routes], ...depthRows.map(depth => services.filter(node => node.depth === depth)), [...endpoints]]
    .filter(row => row.length > 0);
  const rowCount = layers.length;
  const recent = new Set<string>();
  if (!rowCount) return { nodes: [], paths: [], recent, width: 320, height: 180 };
  const known = new Set(layers.flat().map(node => node.id));
  const structural = edges.filter(edge => edge.kind !== 'client_route' && known.has(edge.fromId) && known.has(edge.toId));
  const layerOf = new Map(layers.flatMap((row, index) => row.map(node => [node.id, index] as const)));
  const posOf = new Map(layers.flatMap(row => row.map(node => [node.id, row.indexOf(node)] as const)));
  const rowDistance = (edge: TopologyEdge) => Math.abs(layerOf.get(edge.fromId)! - layerOf.get(edge.toId)!);
  const isLoop = (edge: TopologyEdge) => rowDistance(edge) === 0;

  // Rows keep the deterministic order produced by `solveColumnOrder` (services are only split into
  // depth rows); crossing minimisation is left to port ordering, channels and loop buses below.

  // ---- Edge classes --------------------------------------------------------------------------------
  const loops = structural.filter(isLoop);
  const hops = structural.filter(edge => !isLoop(edge) && rowDistance(edge) === 1);
  const jumps = structural.filter(edge => rowDistance(edge) > 1);
  const sideOf = (edge: TopologyEdge): Side => {
    const from = layers[layerOf.get(edge.fromId)!]!, to = layers[layerOf.get(edge.toId)!]!;
    const centre = (posOf.get(edge.fromId)! + 0.5) / from.length + (posOf.get(edge.toId)! + 0.5) / to.length;
    return centre < 1 ? 'left' : 'right';
  };
  const jumpSide = new Map(jumps.map(edge => [edge.id, sideOf(edge)] as const));
  const loopSpan = (edge: TopologyEdge) => Math.abs(posOf.get(edge.fromId)! - posOf.get(edge.toId)!);
  const loopTracks = layers.map((_, index) => solveNestedBusTracks(
    loops.filter(edge => layerOf.get(edge.fromId) === index)
      .map(edge => ({ id: edge.id, low: Math.min(posOf.get(edge.fromId)!, posOf.get(edge.toId)!), high: Math.max(posOf.get(edge.fromId)!, posOf.get(edge.toId)!) })),
    0,
  ));
  const loopHeight = loopTracks.map(tracks => (tracks.trackCount > 0 ? COMPACT.loopClearance + (tracks.trackCount - 1) * COMPACT.lanePitch + 4 : 0));
  const busTracks: Record<Side, TrackAssignment> = {
    left: solveNestedBusTracks(jumps.filter(edge => jumpSide.get(edge.id) === 'left').map(edge => ({ id: edge.id, low: Math.min(layerOf.get(edge.fromId)!, layerOf.get(edge.toId)!), high: Math.max(layerOf.get(edge.fromId)!, layerOf.get(edge.toId)!) })), 0),
    right: solveNestedBusTracks(jumps.filter(edge => jumpSide.get(edge.id) === 'right').map(edge => ({ id: edge.id, low: Math.min(layerOf.get(edge.fromId)!, layerOf.get(edge.toId)!), high: Math.max(layerOf.get(edge.fromId)!, layerOf.get(edge.toId)!) })), 0),
  };
  const busWidth = (tracks: TrackAssignment) => (tracks.trackCount > 0 ? 12 + (tracks.trackCount - 1) * COMPACT.lanePitch : 0);

  // ---- Horizontal placement --------------------------------------------------------------------------
  const minPitch = (row: readonly Node[]) => Math.max(...row.map(node => 'name' in node ? 84 : 'path' in node ? 62 : 100));
  const contentWidth = Math.max(300, ...layers.map(row => row.length * minPitch(row)));
  const marginLeft = 10 + busWidth(busTracks.left), marginRight = 10 + busWidth(busTracks.right);
  const width = Math.round(marginLeft + contentWidth + marginRight);
  const nodes: CompactNode[] = [];
  const placed = new Map<string, CompactNode>();
  for (const row of layers) {
    const items = row.map((node, position) => ({
      node, x: Math.round(marginLeft + (position + 0.5) * contentWidth / row.length), y: 0,
      labelWidth: Math.min(150, contentWidth / row.length - 4),
    }));
    nodes.push(...items);
    for (const item of items) placed.set(item.node.id, item);
  }

  // ---- Ports ---------------------------------------------------------------------------------------------
  // Top/bottom rim ports serve adjacent-row traces, side rim ports serve loops and row-skipping traces. Within
  // every group the offsets are spread along the rim in the order of the other end, so no two traces leave
  // or enter a circle at the same point.
  const groups: Record<string, TopologyEdge[]> = {};
  const group = (key: string) => (groups[key] ??= []);
  for (const edge of hops) {
    const down = layerOf.get(edge.toId)! > layerOf.get(edge.fromId)!;
    (down ? group(`${edge.fromId}:bottom`) : group(`${edge.fromId}:top`)).push(edge);
    (down ? group(`${edge.toId}:top`) : group(`${edge.toId}:bottom`)).push(edge);
  }
  for (const edge of jumps) {
    const side = jumpSide.get(edge.id)!;
    const down = layerOf.get(edge.toId)! > layerOf.get(edge.fromId)!;
    group(`${edge.fromId}:${side}${down ? 'Down' : 'Up'}`).push(edge);
    group(`${edge.toId}:${side}${down ? 'Up' : 'Down'}`).push(edge);
  }
  for (const edge of loops) {
    const leave: Side = posOf.get(edge.fromId)! <= posOf.get(edge.toId)! ? 'right' : 'left';
    const enter: Side = leave === 'right' ? 'left' : 'right';
    group(`${edge.fromId}:${leave}Up`).push(edge);
    group(`${edge.toId}:${enter}Up`).push(edge);
  }
  const outPoint = new Map<string, Point>(), inPoint = new Map<string, Point>();
  for (const [key, list] of Object.entries(groups)) {
    const cut = key.lastIndexOf(':');
    const id = key.slice(0, cut), slot = key.slice(cut + 1);
    const node = placed.get(id)!;
    const side = slot.startsWith('left') ? -1 : slot.startsWith('right') ? 1 : 0;
    const otherX = (edge: TopologyEdge) => (edge.fromId === id ? placed.get(edge.toId)! : placed.get(edge.fromId)!).x;
    const rimSorted = [...list].sort((a, b) => otherX(a) - otherX(b) || a.id.localeCompare(b.id));
    if (!side) {
      const step = Math.min(COMPACT.portSpan, 16 / Math.max(1, list.length - 1));
      rimSorted.forEach((edge, index) => {
        const dx = round1((index - (list.length - 1) / 2) * step);
        const point = { x: round1(node.x + dx), y: round1(node.y + (slot === 'bottom' ? rimOffset(dx) : -rimOffset(dx))) };
        (edge.fromId === id ? outPoint : inPoint).set(edge.id, point);
      });
      continue;
    }
    // Longer loops sit on the outer lane, so they take the rim point closest to the centre; row-skipping
    // traces take the points closest to the side, longest first.
    const ranked = [...list].sort((a, b) => {
      const key_ = (edge: TopologyEdge) => (isLoop(edge) ? -loopSpan(edge) : 1000 + rowDistance(edge));
      return key_(a) - key_(b) || a.id.localeCompare(b.id);
    });
    ranked.forEach((edge, index) => {
      const offset = list.length > 1 ? COMPACT.sideMin + (COMPACT.radius - COMPACT.sideMin) * index / (list.length - 1) : COMPACT.radius;
      const dx = round1(side * offset);
      const point = { x: round1(node.x + dx), y: round1(node.y + (slot.endsWith('Down') ? rimOffset(offset) : -rimOffset(offset))) };
      (edge.fromId === id ? outPoint : inPoint).set(edge.id, point);
    });
  }

  // ---- Horizontal channels per band -------------------------------------------------------------------------
  // Every band between two rows hosts the channels of its adjacent traces and of the row-skipping traces
  // that leave or arrive there. Channel counts set the row gaps, so pitch never has to be compressed.
  const bandNets: ChannelNet[][] = layers.slice(0, -1).map((_, index) => {
    const nets: ChannelNet[] = [];
    for (const edge of hops) {
      if (Math.min(layerOf.get(edge.fromId)!, layerOf.get(edge.toId)!) !== index) continue;
      // `a` is the port on the upper row and `b` the port on the lower row: the channel ordering keeps
      // its direction semantics (track 0 next to the upper row) for upward traces as well.
      const upper = layerOf.get(edge.fromId)! === index ? outPoint.get(edge.id)!.x : inPoint.get(edge.id)!.x;
      const lower = layerOf.get(edge.fromId)! === index ? inPoint.get(edge.id)!.x : outPoint.get(edge.id)!.x;
      nets.push({ id: edge.id, a: upper, b: lower });
    }
    // Departure band: below the row the trace leaves (above it when travelling upward); arrival band:
    // above the row it enters (below when travelling upward). A row-skipping trace occupies one channel
    // in each of the two bands it borders.
    // Departure channels start at the leaving port on the upper side; arrival channels end at the
    // entering port on the lower side. Left buses run to x = 0, right buses to the canvas width.
    const outward = (edge: TopologyEdge, point: Point, key: string, leaving: boolean): ChannelNet => {
      const port = point.x, edgeX = jumpSide.get(edge.id) === 'right' ? width : 0;
      return leaving ? { id: key, a: port, b: edgeX } : { id: key, a: edgeX, b: port };
    };
    for (const edge of jumps) {
      const from = layerOf.get(edge.fromId)!, to = layerOf.get(edge.toId)!;
      if (from < to && from === index) nets.push(outward(edge, outPoint.get(edge.id)!, `${edge.id}@leave`, true));
      if (from < to && to - 1 === index) nets.push(outward(edge, inPoint.get(edge.id)!, `${edge.id}@enter`, false));
      if (from > to && from - 1 === index) nets.push(outward(edge, outPoint.get(edge.id)!, `${edge.id}@leave`, false));
      if (from > to && to === index) nets.push(outward(edge, inPoint.get(edge.id)!, `${edge.id}@enter`, true));
    }
    return nets;
  });
  const bandAssignment = bandNets.map(nets => solveChannelTracks(nets, COMPACT.pitch));
  const bandHeight = (index: number) => (bandAssignment[index]!.trackCount > 0 ? bandAssignment[index]!.trackCount * COMPACT.pitch + 8 : 0);
  const rowYs: number[] = [Math.max(COMPACT.topOffset, 98 + (loopTracks[0]!.trackCount > 1 ? (loopTracks[0]!.trackCount - 1) * COMPACT.lanePitch : 0))];
  for (let index = 0; index < rowCount - 1; index++) {
    const below = loopHeight[index + 1]! > 0 ? loopHeight[index + 1]! + 8 : 30;
    rowYs.push(rowYs[index]! + Math.max(COMPACT.rowGapMin, COMPACT.labelClearance + bandHeight(index) + below));
  }
  for (const item of nodes) placed.set(item.node.id, { ...item, y: rowYs[layerOf.get(item.node.id)!]! });
  const finalNodes = nodes.map(item => placed.get(item.node.id)!);
  const nodeAt = (id: string) => placed.get(id)!;
  // Rim points were computed against y = 0; shift them to the final row.
  for (const [key, list] of Object.entries(groups)) {
    const id = key.slice(0, key.lastIndexOf(':'));
    for (const edge of list) {
      const target = edge.fromId === id ? outPoint : inPoint;
      const point = target.get(edge.id)!;
      target.set(edge.id, { x: point.x, y: round1(point.y + nodeAt(id).y) });
    }
  }
  const height = rowYs.at(-1)! + 74;
  const channelY = new Map<string, number>();
  bandNets.forEach((nets, index) => {
    const top = rowYs[index]! + COMPACT.labelClearance;
    const bottom = rowYs[index + 1]! - (loopHeight[index + 1]! > 0 ? loopHeight[index + 1]! + 8 : 30);
    const ys = distributeTrackPositions(top, bottom, bandAssignment[index]!.trackCount, COMPACT.pitch);
    for (const net of nets) channelY.set(net.id, ys[bandAssignment[index]!.trackById.get(net.id) ?? 0] ?? Math.round((top + bottom) / 2));
  });
  const busX = (edge: TopologyEdge): number => {
    const side = jumpSide.get(edge.id)!;
    const track = busTracks[side].trackById.get(edge.id) ?? 0;
    return side === 'left' ? marginLeft - 6 - track * COMPACT.lanePitch : width - marginRight + 6 + track * COMPACT.lanePitch;
  };

  // ---- Paths -----------------------------------------------------------------------------------------------------
  const paths: { edge: TopologyEdge; d: string }[] = [];
  for (const edge of structural) {
    const from = edge.fromId, to = edge.toId;
    const start = outPoint.get(edge.id) ?? { x: nodeAt(from).x, y: nodeAt(from).y };
    const end = inPoint.get(edge.id) ?? { x: nodeAt(to).x, y: nodeAt(to).y };
    let points: Point[];
    if (isLoop(edge)) {
      const lane = loopTracks[layerOf.get(from)!]!.trackById.get(edge.id) ?? 0;
      const y = rowYs[layerOf.get(from)!]! - COMPACT.loopClearance - lane * COMPACT.lanePitch;
      points = [start, { x: start.x, y }, { x: end.x, y }, end];
    } else if (rowDistance(edge) === 1) {
      if (Math.abs(start.x - end.x) < 0.5) points = [start, { x: start.x, y: end.y }];
      else {
        const y = channelY.get(edge.id)!;
        points = [start, { x: start.x, y }, { x: end.x, y }, end];
      }
    } else {
      const x = busX(edge);
      const leaveY = channelY.get(`${edge.id}@leave`)!, enterY = channelY.get(`${edge.id}@enter`)!;
      points = [start, { x: start.x, y: leaveY }, { x, y: leaveY }, { x, y: enterY }, { x: end.x, y: enterY }, end];
    }
    paths.push({ edge, d: orthogonalPath(points) });
  }
  for (const edge of structural) if (edge.recent) { recent.add(edge.fromId); recent.add(edge.toId); }
  return { nodes: finalNodes, paths, recent, width, height };
}
