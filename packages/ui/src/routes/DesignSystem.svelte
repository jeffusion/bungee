<script lang="ts">
  // Industrial Design System Showcase — references all reusable components.
  import Inbox from 'lucide-svelte/icons/inbox';
  import IndustrialDialogExample from '$components/industrial/IndustrialDialogExample.svelte';
  import BCarouselExample from '$components/industrial/BCarouselExample.svelte';
  import BSelectSearchExample from '$components/industrial/BSelectSearchExample.svelte';
  import IndustrialToggle from '$components/industrial/IndustrialToggle.svelte';
import {
	PanelCard,
	KpiCard,
	StatusDot,
	StatusBadge,
	SectionDivider,
	MetricBar,
	SegmentedControl,
	HudClock,
	SystemAlertBar,
	IconButton,
	LoadingIndicator,
	BSegmentedControl,
	BDropdownAction,
	BCheckbox,
	BRadioGroup,
	BSwitch,
	BSelect,
	BEmptyState,
} from '$components/industrial';
	import * as Button from '$components/ui/button';
	import * as Input from '$components/ui/input';
	import * as Select from '$components/ui/select';
	import * as Command from '$components/ui/command';
	import * as Popover from '$components/ui/popover';
	import * as Dialog from '$components/ui/dialog';
	import * as DropdownMenu from '$components/ui/dropdown-menu';
	import * as Badge from '$components/ui/badge';
	import * as Card from '$components/ui/card';
	import * as Label from '$components/ui/label';
	import * as Separator from '$components/ui/separator';
	import * as Textarea from '$components/ui/textarea';
	import * as RadioGroup from '$components/ui/radio-group';
	import * as Checkbox from '$components/ui/checkbox';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import HealthSummary from '$components/domain/service/HealthSummary.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import PluginScopeWorkspace from '$components/domain/plugin/PluginScopeWorkspace.svelte';
  import { scopeItemKey, type PluginScopeItem } from '$components/domain/plugin/scope-workspace';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import PluginIcon from '$components/shell/PluginIcon.svelte';
  import { toast } from '$stores/toast';
  import { BAR_PALETTE } from '$components/charts/bar-colors';

  const scopeExamples: PluginScopeItem[] = [
    { key: scopeItemKey('route', 'demo'), id: 'demo', kind: 'route', label: '/demo', configured: true, meta: '2' },
    { key: scopeItemKey('route', 'public'), id: 'public', kind: 'route', label: '/public/inference', configured: false },
    { key: scopeItemKey('route', 'batch'), id: 'batch', kind: 'route', label: '/internal/batch/preview/with-a-long-path', configured: false },
    { key: scopeItemKey('service', 'demo'), id: 'demo', kind: 'service', label: 'demo-service', configured: true, meta: '1' },
    { key: scopeItemKey('service', 'inference'), id: 'inference', kind: 'service', label: 'inference-west', configured: true, meta: '3' },
    { key: scopeItemKey('service', 'backup'), id: 'backup', kind: 'service', label: 'inference-backup', configured: false },
  ];
  let demoScopeKey = $state(scopeExamples[0].key);
  const demoScope = $derived(scopeExamples.find(item => item.key === demoScopeKey));

  // Toggle demo state
  let toggleA = $state(true);
  let toggleB = $state(false);
  let toggleC = $state(false);

  // Shadcn Select demo state
  let shadcnInputUrl = $state('https://api.edge.internal/v1');
  let shadcnInputToken = $state('sk-bungee-demo-token');
  let showShadcnInputToken = $state(false);
  let shadcnInputReadonly = $state('ROUTE_ID=edge-prod-01');
  let shadcnInputHeader = $state('X-Bungee-Trace');
  let shadcnSelectValue = $state('20');
  let shadcnTextareaValue = $state('proxy.request.header["x-route"] == "edge"');
  let shadcnRadioValue = $state('weighted');
  
  let shadcnCheckboxChecked = $state(true);
  let shadcnCheckboxIndeterminate: boolean | 'indeterminate' = $state('indeterminate');
  const shadcnSelectOptions = [
    { value: '10', label: '10', id: 'design-select-option-10' },
    { value: '20', label: '20', id: 'design-select-option-20' },
    { value: '50', label: '50', id: 'design-select-option-50' },
  ];

  // Multi-select demo state
  const httpMethodOptions = [
    { value: 'GET', label: 'GET' },
    { value: 'POST', label: 'POST' },
    { value: 'PUT', label: 'PUT' },
    { value: 'DELETE', label: 'DELETE' },
    { value: 'PATCH', label: 'PATCH' },
    { value: 'HEAD', label: 'HEAD' },
    { value: 'OPTIONS', label: 'OPTIONS' },
    { value: 'TRACE', label: 'TRACE' },
  ];
let multiSelectValue: string[] = $state(['GET', 'POST', 'PUT']);

// Clearable demo state
let clearableSelectValue = $state('20');
let emptyDefaultSelectValue = $state('');
let truePlaceholderSelectValue = $state('');
const resetSelectOptions = [{ value: 'final', label: '最终请求 / Final' }, { value: 'retry', label: '重试请求 / Retry' }];

  // Combobox / Creatable demo state
  let comboboxSearch = $state('');
  let comboboxOpen = $state(false);
  let creatableOptions = [
    { value: '10', label: '10' },
    { value: '20', label: '20' },
    { value: '50', label: '50' },
    { value: '100', label: '100' },
  ];
  let creatableValue = $state('');
  let demoTagValues: string[] = $state([]);

  // Shadcn Dialog demo state
  let shadcnDialogOpen = $state(false);

  // Shadcn Dropdown demo state
  let shadcnDropdownOpen = $state(false);

  // BSegmentedControl demo state
  let bSegValue = $state('12h');
  let compactSegValue = $state('all');
  const compactSegOptions = [
    { value: 'all', label: 'All', count: 12 },
    { value: 'active', label: 'Active', count: 8 },
    { value: 'idle', label: 'Idle', count: 4 },
  ];

// BDropdownAction demo state
let bDropdownSelected = $state('');

// B* form controls demo state
let bCheckboxChecked = $state(true);
let bCheckboxIndeterminate: boolean | 'indeterminate' = $state('indeterminate');
let bCheckboxDisabled = $state(true);
let bRadioGroupValue = $state('weighted');
const bRadioGroupOptions = [
	{ label: 'Weighted routing', value: 'weighted', description: 'BALANCE // ACTIVE POOL' },
	{ label: 'Failover routing', value: 'failover', description: 'STANDBY // CIRCUIT GUARD' },
	{ label: 'Latency routing', value: 'latency', description: 'DISABLED // NO HEALTH DATA', disabled: true },
];
let bSwitchChecked = $state(true);
let bSwitchUnchecked = $state(false);
let bSwitchDisabled = $state(false);
let bSelectValue = $state('20');
let bSelectMultiValues: string[] = $state(['GET', 'POST']);
const bSelectOptions = [
	{ value: '10', label: '10 retries' },
	{ value: '20', label: '20 retries' },
	{ value: '50', label: '50 retries' },
];

  const PALETTE = [
    { name: 'carbon-950', value: '#0a0b0e', note: 'page bg' },
    { name: 'carbon-900', value: '#15171c', note: 'primary panel' },
    { name: 'carbon-800', value: '#1a1d24', note: 'raised panel' },
    { name: 'carbon-700', value: '#21252e', note: 'hover surface' },
    { name: 'carbon-600', value: '#2a2f3a', note: 'edge / divider' },
    { name: 'carbon-500', value: '#373d4a', note: 'border strong' },
  ];

  const ACCENTS = [
    { name: 'nexus-500', value: '#f97316', note: 'primary accent' },
    { name: 'nexus-400', value: '#fb923c', note: 'hover state' },
    { name: 'nexus-300', value: '#fdba74', note: 'subtle accent' },
    { name: 'hazard-amber', value: '#f59e0b', note: 'warning' },
    { name: 'hazard-red', value: '#ef4444', note: 'danger / alarm' },
    { name: 'hazard-emerald', value: '#10b981', note: 'healthy / OK' },
    { name: 'hazard-sky', value: '#38bdf8', note: 'info / secondary' },
  ];

  const TEXT_TOKENS = [
    { name: 'zinc-50', value: '#fafafa', note: 'display text' },
    { name: 'zinc-100', value: '#f4f4f5', note: 'primary text' },
    { name: 'zinc-200', value: '#e4e4e7', note: 'normal field value' },
    { name: 'zinc-300', value: '#d4d4d8', note: 'body text' },
    { name: 'zinc-400', value: '#a1a1aa', note: 'field label / placeholder / help' },
    { name: 'zinc-500', value: '#71717a', note: 'secondary metadata' },
    { name: 'zinc-600', value: '#52525b', note: 'decorative marks' },
  ];

  let segValue = $state('12h');
  const segOptions = [
    { value: '1h', label: '1H' },
    { value: '12h', label: '12H' },
    { value: '24h', label: '24H' },
  ];

  let loadValue = $state(67);
  let healthValue = $state(92);

  // Confirm dialog demo state
  let confirmOpen = $state(false);
  function showConfirm() { confirmOpen = true; }

  // Sample feature-badge descriptor (matches RouteFeatureBadgeDescriptor)
  const sampleBadge = { id: 'auth', section: 'policy', label: 'Auth', labelKey: 'routeFeatures.auth' };

  // Sample health aggregates
  const sampleHealthHealthy   = { total: 5, healthy: 5, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'healthy' as const };
  const sampleHealthDegraded  = { total: 5, healthy: 3, halfOpen: 2, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'degraded' as const };
  const sampleHealthFault     = { total: 5, healthy: 2, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 3, disabled: 0, state: 'unhealthy' as const };
  const sampleHealthEmpty     = { total: 0, healthy: 0, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'empty' as const };

  function showSuccessToast() { toast.show('Configuration saved', 'success'); }
  function showWarnToast()    { toast.show('Upstream pool degraded', 'warning'); }
  function showErrorToast()   { toast.show('Failed to apply change', 'error'); }
  function showInfoToast()    { toast.show('New version available', 'info'); }
</script>

<div id="page-design" data-testid="page-design" class="nx-page py-6 space-y-8">
  <!-- ===== 1. Overview ================================================= -->
  <header class="space-y-4 pt-2 pb-4 border-b border-carbon-600">
    <div class="font-mono text-2xs uppercase tracking-chiseled text-zinc-500">
      DOC // BUNGEE INDUSTRIAL UI
    </div>
    <h1 class="nx-display text-3xl text-zinc-50 tracking-tight">
      Design System
    </h1>
    <p class="text-sm text-zinc-400 max-w-2xl">
      Component reference for the Bungee admin console — dark carbon
      surfaces, a single orange accent, hazard amber/red for cautions,
      and monospaced display numerics.
    </p>

    <!-- Layer Legend / How to read this page -->
    <div class="grid grid-cols-1 md:grid-cols-4 gap-3 mt-4 pt-2">
      <div class="border border-carbon-600 bg-carbon-900/40 p-3 space-y-1">
        <div class="font-mono text-2xs text-nexus-500 uppercase tracking-command">01 // FOUNDATION</div>
        <div class="text-xs text-zinc-200 font-bold">Color & Typography</div>
        <div class="text-label text-zinc-400">Core design tokens, color palettes, and typography scales.</div>
      </div>
      <div class="border border-carbon-600 bg-carbon-900/40 p-3 space-y-1">
        <div class="font-mono text-2xs text-nexus-500 uppercase tracking-command">02 // BASIC</div>
        <div class="text-xs text-zinc-200 font-bold">Basic Components</div>
        <div class="text-label text-zinc-400">Low-level primitives (shadcn/Bits UI) and utility classes.</div>
      </div>
      <div class="border border-carbon-600 bg-carbon-900/40 p-3 space-y-1">
        <div class="font-mono text-2xs text-nexus-500 uppercase tracking-command">03 // INDUSTRIAL</div>
        <div class="text-xs text-zinc-200 font-bold">Industrial Components</div>
        <div class="text-label text-zinc-400">Bungee industrial semantic wrappers and telemetry widgets.</div>
      </div>
      <div class="border border-carbon-600 bg-carbon-900/40 p-3 space-y-1">
        <div class="font-mono text-2xs text-nexus-500 uppercase tracking-command">04 // DOMAIN</div>
        <div class="text-xs text-zinc-200 font-bold">Domain Patterns</div>
        <div class="text-label text-zinc-400">Complex domain-specific components and composite patterns.</div>
      </div>
    </div>
  </header>

  <!-- ===== 2. Color System ============================================= -->
  <section class="space-y-3">
    <SectionDivider label="COLOR SYSTEM" />

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <PanelCard title="Surfaces" tag="CARBON">
        <div class="space-y-2">
          {#each PALETTE as swatch}
            <div class="flex items-center gap-3 border border-carbon-600">
              <span class="h-10 w-12 border-r border-carbon-600" style:background-color={swatch.value}></span>
              <div class="flex-1 px-2">
                <div class="font-mono text-xs text-zinc-200">{swatch.name}</div>
                <div class="font-mono text-2xs uppercase tracking-command text-zinc-500">{swatch.note}</div>
              </div>
              <span class="px-3 font-mono text-2xs text-zinc-500">{swatch.value}</span>
            </div>
          {/each}
        </div>
      </PanelCard>

      <PanelCard title="Signals" tag="ACCENT">
        <div class="space-y-2">
          {#each ACCENTS as swatch}
            <div class="flex items-center gap-3 border border-carbon-600">
              <span class="h-10 w-12 border-r border-carbon-600" style:background-color={swatch.value}></span>
              <div class="flex-1 px-2">
                <div class="font-mono text-xs text-zinc-200">{swatch.name}</div>
                <div class="font-mono text-2xs uppercase tracking-command text-zinc-500">{swatch.note}</div>
              </div>
              <span class="px-3 font-mono text-2xs text-zinc-500">{swatch.value}</span>
            </div>
          {/each}
        </div>
      </PanelCard>

      <PanelCard title="Text" tag="ZINC">
        <div class="space-y-2">
          {#each TEXT_TOKENS as swatch}
            <div class="flex items-center gap-3 border border-carbon-600">
              <span class="h-10 w-12 border-r border-carbon-600" style:background-color={swatch.value}></span>
              <div class="flex-1 px-2">
                <div class="font-mono text-xs text-zinc-200">{swatch.name}</div>
                <div class="font-mono text-2xs uppercase tracking-command text-zinc-500">{swatch.note}</div>
              </div>
              <span class="px-3 font-mono text-2xs text-zinc-500">{swatch.value}</span>
            </div>
          {/each}
        </div>
      </PanelCard>
    </div>

    <PanelCard title="Chart Series" tag="CATEGORICAL">
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {#each BAR_PALETTE as value, index}
          <div class="flex items-center gap-3 border border-carbon-600">
            <span class="h-10 w-12 border-r border-carbon-600" style:background-color={value}></span>
            <div class="flex-1 px-2">
              <div class="font-mono text-xs text-zinc-200">series-{String(index + 1).padStart(2, '0')}</div>
              <div class="font-mono text-2xs uppercase tracking-command text-zinc-500">DATASET ORDER</div>
            </div>
            <span class="px-3 font-mono text-2xs text-zinc-500">{value}</span>
          </div>
        {/each}
      </div>
    </PanelCard>
  </section>

  <!-- ===== 3. Typography & Spacing ===================================== -->
  <section class="space-y-3">
    <SectionDivider label="TYPOGRAPHY & SPACING" />

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <PanelCard title="Type Stack" tag="INTER · DM MONO · ORBITRON" class="md:col-span-2">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div class="space-y-3">
            <div>
              <span class="nx-label">DISPLAY 4XL</span>
              <p class="nx-display text-4xl text-zinc-50">99.9%</p>
            </div>
            <div>
              <span class="nx-label">DISPLAY 2XL</span>
              <p class="nx-display text-2xl text-nexus-500">42.0 MS</p>
            </div>
            <div>
              <span class="nx-label">HEADLINE</span>
              <p class="font-mono text-sm font-bold uppercase tracking-command text-zinc-100">REQUEST PIPELINE</p>
            </div>
          </div>
          <div class="space-y-3">
            <div>
              <span class="nx-label">BODY</span>
              <p class="text-sm text-zinc-300">Bungee 是一个支持插件扩展的反向代理与 LLM 路由器。</p>
            </div>
            <div>
              <span class="nx-label">CAPTION</span>
              <p class="font-mono text-label uppercase tracking-command text-zinc-500">2026.05.21 17:24:18</p>
            </div>
            <div>
              <span class="nx-label">MONO ID</span>
              <p class="font-mono text-xs text-nexus-300 tracking-[0.14em]">REQ-7F2A-9C44</p>
            </div>
            <div>
              <span class="nx-label">TOPOLOGY TAG</span>
              <p class="flex flex-wrap items-center gap-2">
                <span class="border border-carbon-600 bg-carbon-900/85 px-0.5 font-mono text-3xs tabular-nums text-zinc-200">1.2k req</span>
                <span class="border border-nexus-500/50 bg-carbon-900/90 px-0.5 font-mono text-3xs font-medium tabular-nums text-nexus-300">活跃 3</span>
              </p>
            </div>
          </div>
        </div>
      </PanelCard>

      <PanelCard title="Spacing Scale" tag="GEOMETRY">
        <div class="space-y-2.5">
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">4px</span>
            <div class="h-2 bg-nexus-500" style="width: 4px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-1</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">8px</span>
            <div class="h-2 bg-nexus-500" style="width: 8px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-2</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">12px</span>
            <div class="h-2 bg-nexus-500" style="width: 12px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-3</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">16px</span>
            <div class="h-2 bg-nexus-500" style="width: 16px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-4</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">24px</span>
            <div class="h-2 bg-nexus-500" style="width: 24px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-6</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-10 font-mono text-2xs text-zinc-500">32px</span>
            <div class="h-2 bg-nexus-500" style="width: 32px;"></div>
            <span class="font-mono text-2xs text-zinc-400">space-8</span>
          </div>
        </div>
      </PanelCard>
    </div>
  </section>

  <!-- ===== 4. Basic Components ========================================= -->
  <section class="space-y-3" id="design-section-ui-shadcn" data-testid="design-section-ui-shadcn">
    <SectionDivider label="BASIC COMPONENTS" />

    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      <!-- Canonical Button Showcase -->
      <PanelCard title="Button" tag="PRIMITIVE · CONTROL KEY">
        <div class="space-y-4">
          <div class="grid grid-cols-1 gap-2">
            <div class="border border-carbon-600 bg-carbon-950/40 p-2.5">
              <div class="mb-2 flex items-center justify-between gap-3">
                <span class="nx-label">// COMMAND ACTIONS</span>
                <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">32PX · 2PX BORDER</span>
              </div>
              <div class="flex flex-wrap gap-2">
                <Button.Root id="design-button-primary" data-testid="design-button-primary">Save Config</Button.Root>
                <Button.Root variant="ghost">Inspect</Button.Root>
                <Button.Root variant="outline">View Schedule</Button.Root>
                <Button.Root variant="secondary">Stage Draft</Button.Root>
                <Button.Root variant="destructive">Delete Route</Button.Root>
              </div>
            </div>

            <div class="border border-carbon-600 bg-carbon-950/40 p-2.5">
              <div class="mb-2 flex items-center justify-between gap-3">
                <span class="nx-label">// SIZE / STATE MATRIX</span>
                <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">PRESS · FOCUS · DISABLED</span>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <Button.Root size="sm">SM</Button.Root>
                <Button.Root>MD</Button.Root>
                <Button.Root size="lg">LG</Button.Root>
                <Button.Root disabled>Disabled</Button.Root>
                <Button.Root variant="link">Inline Link</Button.Root>
              </div>
            </div>
          </div>

          <div class="space-y-1.5 border-t border-carbon-600 pt-3">
            <span class="nx-label">// INDUSTRIAL ICON KEYS</span>
            <div class="flex flex-wrap gap-2 items-center">
              <IconButton title="Edit">
                <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
              </IconButton>
              <IconButton variant="primary" title="Run">
                <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              </IconButton>
              <IconButton variant="danger" title="Stop">
                <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" /></svg>
              </IconButton>
            </div>
          </div>
        </div>
      </PanelCard>

      <!-- Canonical Input Showcase -->
      <PanelCard title="Input & Textarea" tag="PRIMITIVE · DATA ENTRY">
        <div class="space-y-4">
          <div class="grid grid-cols-1 gap-2">
            <div class="border border-carbon-600 bg-carbon-950/40 p-2.5">
              <div class="mb-2 flex items-center justify-between gap-3">
                <Label.Root for="design-input-basic">// ENDPOINT URL</Label.Root>
                <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">32PX · MONO · 1PX BORDER</span>
              </div>
              <Input.Root id="design-input-basic" data-testid="design-input-basic" bind:value={shadcnInputUrl} placeholder="https://upstream.example.com" />
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
              <div class="border border-carbon-600 bg-carbon-950/40 p-2.5 space-y-1.5">
                <Label.Root for="design-input-secret">// SECRET TOKEN</Label.Root>
                <div class="relative">
                  <Input.Root
                    id="design-input-secret"
                    data-testid="design-input-secret"
                    type={showShadcnInputToken ? 'text' : 'password'}
                    bind:value={shadcnInputToken}
                    class="pr-10"
                    placeholder="••••••••••"
                  />
                  <button
                    type="button"
                    class="absolute inset-y-px right-px inline-flex w-8 items-center justify-center border-l border-carbon-500 bg-carbon-900 text-zinc-500 transition-colors hover:text-nexus-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-nexus-500"
                    aria-label={showShadcnInputToken ? 'Hide secret token' : 'Show secret token'}
                    title={showShadcnInputToken ? 'Hide token' : 'Show token'}
                    data-testid="design-input-secret-toggle"
                    onclick={() => showShadcnInputToken = !showShadcnInputToken}
                  >
                    {#if showShadcnInputToken}
                      <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.8">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M3 3l18 18M10.58 10.58A2 2 0 0012 14a2 2 0 001.42-.58M9.88 4.24A10.6 10.6 0 0112 4c5.5 0 9 5 9 8a9.3 9.3 0 01-2.12 3.62M6.61 6.61C4.31 8.1 3 10.39 3 12c0 3 3.5 8 9 8a10.6 10.6 0 004.03-.8" />
                      </svg>
                    {:else}
                      <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.8">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 12S5.75 5 12 5s9.75 7 9.75 7-3.5 7-9.75 7-9.75-7-9.75-7z" />
                        <circle cx="12" cy="12" r="2.5" />
                      </svg>
                    {/if}
                  </button>
                </div>
              </div>
              <div class="border border-carbon-600 bg-carbon-950/40 p-2.5 space-y-1.5">
                <Label.Root for="design-input-readonly">// READONLY ID</Label.Root>
                <Input.Root id="design-input-readonly" value={shadcnInputReadonly} readonly />
              </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
              <div class="border border-carbon-600 bg-carbon-950/40 p-2.5 space-y-1.5">
                <Label.Root for="design-input-disabled">// DISABLED STATE</Label.Root>
                <Input.Root id="design-input-disabled" value="locked-by-policy" disabled />
              </div>
              <div class="border border-carbon-600 bg-carbon-950/40 p-2.5 space-y-1.5">
                <Label.Root for="design-input-action">// INLINE ACTION</Label.Root>
                <div class="flex gap-2">
                  <Input.Root id="design-input-action" bind:value={shadcnInputHeader} />
                  <Button.Root variant="ghost">Copy</Button.Root>
                </div>
              </div>
            </div>
          </div>

          <div class="space-y-1.5 border-t border-carbon-600 pt-3">
            <div class="flex items-center justify-between gap-3">
              <Label.Root for="design-textarea-basic">// EXPRESSION TEXTAREA</Label.Root>
              <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">MULTILINE · CONFIG LOGIC</span>
            </div>
            <Textarea.Root id="design-textarea-basic" data-testid="design-textarea-basic" bind:value={shadcnTextareaValue} />
          </div>
        </div>
      </PanelCard>

<!-- Canonical Select Showcase -->
  <PanelCard title="Select" tag="PRIMITIVE · SELECT">
    <div class="space-y-5">
    <!-- SINGLE SELECT -->
    <div class="space-y-1.5">
      <Label.Root>// SINGLE SELECT</Label.Root>
      <Select.Root selected={shadcnSelectValue ? { value: shadcnSelectValue, label: shadcnSelectOptions.find(o => o.value === shadcnSelectValue)?.label } : undefined} onSelectedChange={(v: {value: string; label?: string}) => { shadcnSelectValue = v?.value ?? ''; }}>
        <Select.Trigger class="w-[180px]" id="design-select-trigger">
          <Select.Value placeholder="Select option..." />
        </Select.Trigger>
        <Select.Content>
          {#each shadcnSelectOptions as opt (opt.value)}
            <Select.Item value={opt.value} label={opt.label} />
          {/each}
        </Select.Content>
      </Select.Root>
    </div>

<!-- MULTI SELECT -->
  <div class="space-y-1.5 border-t border-carbon-600 pt-3">
    <Label.Root>// MULTI SELECT</Label.Root>
    <Select.Root multiple selected={multiSelectValue.map(v => ({ value: v, label: httpMethodOptions.find(o => o.value === v)?.label ?? v }))} onSelectedChange={(v: {value: string; label?: string}[]) => { multiSelectValue = v?.map(s => s.value) ?? []; }}>
      <Select.Trigger class="w-[280px]">
        {#if multiSelectValue.length > 0}
          <span class="text-zinc-200">{httpMethodOptions.filter(o => multiSelectValue.includes(o.value)).map(o => o.label).join(', ')}</span>
        {:else}
          <Select.Value placeholder="Select methods..." />
        {/if}
      </Select.Trigger>
      <Select.Content>
        {#each httpMethodOptions as opt (opt.value)}
          <Select.Item value={opt.value} label={opt.label} />
        {/each}
      </Select.Content>
    </Select.Root>
    <p class="font-mono text-label text-zinc-500">Selected: {multiSelectValue.join(', ')}</p>
  </div>
    </div>
  </PanelCard>

      <PanelCard title="Selection Controls" tag="PRIMITIVE">
        <div class="space-y-4">
          <div class="border border-carbon-600 bg-carbon-950/60 p-3 space-y-3">
            <div class="flex items-center justify-between gap-3">
              <Label.Root>// SHADCN RADIO GROUP</Label.Root>
              <span class="font-mono text-2xs uppercase tracking-command text-nexus-300">{shadcnRadioValue}</span>
            </div>
            <RadioGroup.Root bind:value={shadcnRadioValue} class="gap-2" aria-label="routing strategy" data-testid="design-radio-group">
              <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900/40 px-3 py-2">
                <div class="space-y-0.5">
                  <Label.Root for="design-radio-weighted" class="text-zinc-200">Weighted routing</Label.Root>
                  <p class="font-mono text-2xs uppercase tracking-command text-zinc-500">BALANCE // ACTIVE POOL</p>
                </div>
                <RadioGroup.Item id="design-radio-weighted" value="weighted" data-testid="design-radio-weighted" />
              </div>
              <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900/40 px-3 py-2">
                <div class="space-y-0.5">
                  <Label.Root for="design-radio-failover" class="text-zinc-200">Failover routing</Label.Root>
                  <p class="font-mono text-2xs uppercase tracking-command text-zinc-500">STANDBY // CIRCUIT GUARD</p>
                </div>
                <RadioGroup.Item id="design-radio-failover" value="failover" data-testid="design-radio-failover" />
              </div>
              <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-950/60 px-3 py-2 opacity-60">
                <div class="space-y-0.5">
                  <Label.Root for="design-radio-disabled" class="text-zinc-400">Latency routing</Label.Root>
                  <p class="font-mono text-2xs uppercase tracking-command text-zinc-600">DISABLED // NO HEALTH DATA</p>
                </div>
                <RadioGroup.Item id="design-radio-disabled" value="latency" disabled data-testid="design-radio-disabled" />
              </div>
            </RadioGroup.Root>
          </div>

          <div class="border border-carbon-600 bg-carbon-950/60 p-3 space-y-3">
  <Label.Root>// SHADCN CHECKBOX</Label.Root>
  <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900/40 px-3 py-2">
    <div class="space-y-0.5">
      <Label.Root for="design-checkbox-basic" class="text-zinc-200">Enable request logging</Label.Root>
      <p class="font-mono text-2xs uppercase tracking-command text-zinc-500">CAPTURE // ACCESS LOG</p>
    </div>
    <Checkbox.Root id="design-checkbox-basic" data-testid="design-checkbox-basic" bind:checked={shadcnCheckboxChecked} aria-label="enable request logging" />
  </div>
  <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900/40 px-3 py-2">
    <div class="space-y-0.5">
      <Label.Root for="design-checkbox-indeterminate" class="text-zinc-200">Partial route selection</Label.Root>
      <p class="font-mono text-2xs uppercase tracking-command text-zinc-500">MIXED // 3 OF 7 ROUTES</p>
    </div>
    <Checkbox.Root id="design-checkbox-indeterminate" data-testid="design-checkbox-indeterminate" bind:checked={shadcnCheckboxIndeterminate} aria-label="partial route selection" />
  </div>
  <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-950/60 px-3 py-2 opacity-60">
    <div class="space-y-0.5">
      <Label.Root for="design-checkbox-disabled" class="text-zinc-400">Cache responses</Label.Root>
      <p class="font-mono text-2xs uppercase tracking-command text-zinc-600">DISABLED // NO STORAGE</p>
    </div>
    <Checkbox.Root id="design-checkbox-disabled" disabled checked aria-label="disabled checked" />
  </div>
</div>
        </div>
      </PanelCard>

      <PanelCard title="Badge" tag="PRIMITIVE">
        <div class="space-y-4">
          <span class="nx-label">// SHADCN BADGE VARIANTS</span>
          <div class="flex flex-wrap gap-2">
            <Badge.Badge>Default</Badge.Badge>
            <Badge.Badge variant="secondary">Secondary</Badge.Badge>
            <Badge.Badge variant="destructive">Destructive</Badge.Badge>
            <Badge.Badge variant="outline">Outline</Badge.Badge>
            <Badge.Badge variant="ghost">Ghost</Badge.Badge>
            <Badge.Badge variant="link" href="#/design">Link</Badge.Badge>
          </div>
        </div>
      </PanelCard>

      <PanelCard title="Card" tag="PRIMITIVE">
        <Card.Root>
          <Card.Header>
            <Card.Title>Proxy Surface</Card.Title>
            <Card.Description>Composable shadcn-style card primitive.</Card.Description>
          </Card.Header>
          <Card.Content>
            <div class="font-mono text-2xl text-zinc-100">24.8K</div>
            <div class="text-xs text-zinc-500">requests routed in current window</div>
          </Card.Content>
          <Card.Footer>
            <Badge.Badge variant="outline">+12.5%</Badge.Badge>
            <span class="text-xs text-zinc-500">stable throughput</span>
          </Card.Footer>
        </Card.Root>
      </PanelCard>

      <PanelCard title="字段文字 / Form text roles" tag="PRIMITIVE">
        <div data-testid="design-form-text-roles" class="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {#each [
            { lang: 'zh', title: '服务名称', value: '生产服务', help: '使用易于识别的名称，可直接编辑此示例。', empty: '备注', hint: '请输入备注', disabled: '已禁用字段', disabledValue: '暂不可编辑', metadata: '示例编号 · 01' },
            { lang: 'en', title: 'Service name', value: 'Production service', help: 'Use a recognizable name. You can edit this example.', empty: 'Notes', hint: 'Enter notes', disabled: 'Disabled field', disabledValue: 'Not editable', metadata: 'EXAMPLE ID · 01' },
          ] as example (example.lang)}
            <div class="space-y-4" lang={example.lang === 'zh' ? 'zh-CN' : 'en'}>
              <div class="space-y-1.5">
                <Label.Root for={`form-value-${example.lang}`}>{example.title}</Label.Root>
                <Input.Root id={`form-value-${example.lang}`} value={example.value} aria-describedby={`form-help-${example.lang}`} />
                <p id={`form-help-${example.lang}`} class="text-sm text-zinc-400">{example.help}</p>
              </div>
              <div class="space-y-1.5">
                <label for={`form-placeholder-${example.lang}`} class="nx-field-label">{example.empty}</label>
                <Textarea.Root id={`form-placeholder-${example.lang}`} placeholder={example.hint} />
              </div>
              <div class="space-y-1.5">
                <Label.Root for={`form-disabled-${example.lang}`}>{example.disabled}</Label.Root>
                <Input.Root id={`form-disabled-${example.lang}`} value={example.disabledValue} disabled />
              </div>
              <p class="nx-label">{example.metadata}</p>
            </div>
          {/each}
        </div>
      </PanelCard>

      <PanelCard title="选择与重置 / Select reset" tag="BSELECT">
        <div data-testid="design-select-reset" class="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div class="space-y-1.5">
            <span class="nx-field-label">有效默认值 / Valid default</span>
            <BSelect
              options={[{ value: '', label: '全部类型 / All types' }, ...resetSelectOptions]}
              bind:value={emptyDefaultSelectValue}
              allowClear
              placeholder="选择类型 / Select type"
              ariaLabel="有效默认值 / Valid default"
            />
            <p class="text-sm text-zinc-400">选择非空项后，悬停并清除会回到“全部类型”；默认值不显示清除按钮。Select an item, then hover and clear to reset to All.</p>
          </div>
          <div class="space-y-1.5">
            <span class="nx-field-label">真正占位提示 / True placeholder</span>
            <BSelect
              options={resetSelectOptions}
              bind:value={truePlaceholderSelectValue}
              allowClear
              placeholder="选择类型 / Select type"
              ariaLabel="真正占位提示 / True placeholder"
            />
            <p class="text-sm text-zinc-400">没有空串选项，清除会回到占位提示。Without an empty option, clear restores the placeholder.</p>
          </div>
        </div>
      </PanelCard>

      <PanelCard title="Label & Separator" tag="PRIMITIVE">
        <div class="space-y-4">
          <div class="space-y-1.5">
            <Label.Root>// FIELD LABEL</Label.Root>
            <p class="text-sm text-zinc-400">Field labels identify inputs. Reserve nx-label for secondary metadata, not field titles.</p>
          </div>
          <Separator.Root />
          <div class="flex h-12 items-center gap-4 text-xs text-zinc-400">
            <span>LEFT</span>
            <Separator.Root orientation="vertical" />
            <span>RIGHT</span>
          </div>
        </div>
      </PanelCard>

      <!-- Dialog & Dropdown Showcase -->
      <PanelCard title="Dialog & Dropdown" tag="PRIMITIVE">
        <div class="space-y-4">
          <span class="nx-label">// INTERACTIVE TRIGGERS</span>
          <div class="flex flex-wrap gap-2">
            <Button.Root id="design-dialog-trigger" data-testid="design-dialog-trigger" onclick={() => { shadcnDialogOpen = true; }}>
              Open Dialog
            </Button.Root>

            <DropdownMenu.Root bind:open={shadcnDropdownOpen}>
              <DropdownMenu.Trigger asChild let:builder>
                <Button.Root id="design-dropdown-trigger" data-testid="design-dropdown-trigger" builders={[builder]}>
                  Open Dropdown
                </Button.Root>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content class="w-40" align="end">
                <DropdownMenu.Item onclick={() => { toast.show('Item 1 clicked', 'info'); }}>
                  Item 1
                </DropdownMenu.Item>
                <DropdownMenu.Item onclick={() => { toast.show('Item 2 clicked', 'info'); }}>
                  Item 2
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>
        </div>
      </PanelCard>
    </div>
  </section>

  <Dialog.Root bind:open={shadcnDialogOpen}>
    <Dialog.Content>
      <Dialog.Header>
        <Dialog.Title>SHADCN DIALOG</Dialog.Title>
        <Dialog.Description>This is a Svelte 5 shadcn-styled dialog.</Dialog.Description>
      </Dialog.Header>
      <div class="space-y-4">
        <p class="text-sm text-zinc-300">
          Industrial-styled dialog with hard edges and carbon background.
        </p>
        <div class="flex justify-end gap-2">
          <Button.Root variant="ghost" onclick={() => shadcnDialogOpen = false}>Cancel</Button.Root>
          <Button.Root variant="primary" onclick={() => { shadcnDialogOpen = false; toast.show('Confirmed', 'success'); }}>Confirm</Button.Root>
        </div>
      </div>
    </Dialog.Content>
  </Dialog.Root>

  <!-- ===== 5. Industrial Components ==================================== -->
  <section class="space-y-3" id="design-section-industrial-b" data-testid="design-section-industrial-b">
    <SectionDivider label="INDUSTRIAL COMPONENTS" />

    <PanelCard title="搜索下拉 / BSelect" tag="SEARCH / SCROLL">
      <BSelectSearchExample />
    </PanelCard>

    <PanelCard title="轮播 / BCarousel" tag="AUTO / MANUAL">
      <BCarouselExample />
    </PanelCard>

    <PanelCard title="IndustrialDialog" tag="SEMANTIC · MODAL">
      <IndustrialDialogExample />
    </PanelCard>

    <PanelCard title="BEmptyState" tag="EMPTY / ACTIONS">
      {#snippet emptyIcon()}<Inbox class="h-5 w-5" />{/snippet}
      {#snippet emptyActions()}<Button.Root variant="default" size="sm">Primary action</Button.Root><Button.Root variant="secondary" size="sm">Secondary</Button.Root>{/snippet}
      <div class="space-y-3">
        <BEmptyState title="No records yet" description="Create a record to see it appear here." icon={emptyIcon} actions={emptyActions} />
        <BEmptyState size="sm" title="Nothing queued" description="The queue is currently empty." />
      </div>
    </PanelCard>

    <PanelCard title="IndustrialToggle" tag="ON / OFF">
      <div class="flex flex-wrap items-center gap-6" data-testid="design-industrial-toggle">
        <IndustrialToggle checked label="启用认证 / Enable authentication" />
        <IndustrialToggle label="正文采集 / Body capture" />
        <IndustrialToggle checked disabled label="已锁定 / Locked" />
      </div>
    </PanelCard>

    <!-- KPI Cards -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
      {#snippet kpiIcon1()}<svg viewBox="0 0 24 24" class="h-3.5 w-3.5 text-zinc-500" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 13l4 4L19 7" stroke-linecap="round" stroke-linejoin="round" /></svg>{/snippet}
      <KpiCard label="UPTIME" value="99.9" unit="%" trend={-0.1} {...{ 'icon-head': kpiIcon1 }} />
      {#snippet kpiIcon2()}<svg viewBox="0 0 24 24" class="h-3.5 w-3.5 text-zinc-500" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z M3 12h18" stroke-linecap="round" stroke-linejoin="round" /></svg>{/snippet}
      <KpiCard label="NETWORK" value="4.2" unit="TB/S" trend={1.2} {...{ 'icon-head': kpiIcon2 }} />
      {#snippet kpiIcon3()}<svg viewBox="0 0 24 24" class="h-3.5 w-3.5 text-zinc-500" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /></svg>{/snippet}
      <KpiCard label="THREADS" value="8,902" tone="accent" {...{ 'icon-head': kpiIcon3 }} />
      {#snippet kpiIcon4()}<svg viewBox="0 0 24 24" class="h-3.5 w-3.5 text-amber-400" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>{/snippet}
      <KpiCard label="ALERTS" value="3" unit="ACT" tone="warn" stripe="amber" {...{ 'icon-head': kpiIcon4 }} />
    </div>

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <!-- Status & Badges -->
      <PanelCard title="Status Signals" tag="PILL · DOT">
        <div class="space-y-4">
          <div class="flex flex-wrap items-center gap-2">
            <span class="nx-pill-active"><span class="nx-dot-ok"></span> ACTIVE</span>
            <span class="nx-pill-standby"><span class="nx-dot-warn"></span> STANDBY</span>
            <span class="nx-pill-accent"><span class="nx-dot-accent"></span> SYNC</span>
            <StatusBadge variant="online" dot>ONLINE</StatusBadge>
            <StatusBadge variant="active" dot>HEALTHY</StatusBadge>
            <StatusBadge variant="standby" dot>DEGRADED</StatusBadge>
            <StatusBadge variant="fault" dot>FAULT</StatusBadge>
            <StatusBadge variant="info" dot>INFO</StatusBadge>
            <StatusBadge variant="muted">IDLE</StatusBadge>
          </div>
          <div class="flex flex-wrap items-center gap-4 border-t border-carbon-600 pt-3">
            <span class="flex items-center gap-2 font-mono text-2xs uppercase tracking-command text-emerald-300"><StatusDot status="ok" /> OK</span>
            <span class="flex items-center gap-2 font-mono text-2xs uppercase tracking-command text-amber-300"><StatusDot status="warn" /> WARN</span>
            <span class="flex items-center gap-2 font-mono text-2xs uppercase tracking-command text-red-300"><StatusDot status="danger" /> DANGER</span>
            <span class="flex items-center gap-2 font-mono text-2xs uppercase tracking-command text-nexus-300"><StatusDot status="accent" /> ACCENT</span>
            <span class="flex items-center gap-2 font-mono text-2xs uppercase tracking-command text-zinc-500"><StatusDot status="idle" /> IDLE</span>
          </div>
        </div>
      </PanelCard>

      <!-- Panels & Stripes -->
      <PanelCard title="Standard Panel" tag="PNL-01">
        <p class="text-sm text-zinc-400">A hard-edged container with orange stripe + uppercase title and a right-side tag.</p>
        <div class="mt-3"><span class="nx-metric">128</span></div>
      </PanelCard>

      <PanelCard title="Caution Panel" tag="P2" stripe="amber">
        <p class="text-sm text-amber-200/90">Amber stripe marks a panel that needs attention but is not failing.</p>
      </PanelCard>

      <PanelCard title="Alarm Panel" tag="P1" stripe="red">
        <p class="text-sm text-red-200/90">Red stripes for fault state. Reserve for outages and unhealthy endpoints.</p>
        <div class="mt-3">
          <Button.Root variant="destructive" size="sm">ACK</Button.Root>
        </div>
      </PanelCard>

      <!-- Metric Bars -->
      <PanelCard title="Resource Allocation" tag="RES-04" class="md:col-span-2">
        <div class="space-y-4">
          <MetricBar label="CPU Cores" value={12} max={16} valueLabel="12/16" tone="neutral" />
          <MetricBar label="Memory Bank" value={32} max={64} valueLabel="32/64" tone="ok" />
          <MetricBar label="Storage" value={19} max={22} valueLabel="19/22" tone="warn" />
          <MetricBar label="GPU Util" value={91} valueLabel="91%" tone="danger" />
          <MetricBar label="Network" value={64} valueLabel="64%" tone="accent" />
        </div>
        <p class="mt-4 font-mono text-2xs uppercase tracking-command text-zinc-500">// flat normal tones · low-contrast hazard stripes only for warn/danger · recessed diagonal track · auto-threshold available</p>
      </PanelCard>

      <!-- Loading Indicators -->
      <PanelCard title="Data Loading" tag="WAIT" class="md:col-span-3">
        <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div class="border border-carbon-600 bg-carbon-950/60">
            <LoadingIndicator label="LOADING ROUTE INVENTORY" size="lg" height="sm" />
            <div class="border-t border-carbon-600 px-3 py-2">
              <span class="nx-label-sm">// PAGE / EMPTY STATE</span>
            </div>
          </div>
          <div class="border border-carbon-600 bg-carbon-950/60">
            <LoadingIndicator label="SYNCING PANEL" size="md" height="sm" />
            <div class="border-t border-carbon-600 px-3 py-2">
              <span class="nx-label-sm">// PANEL WAIT</span>
            </div>
          </div>
          <div class="flex flex-col justify-center gap-3 border border-carbon-600 bg-carbon-950/60 p-4 text-nexus-300">
            <LoadingIndicator label="SYNCING" size="sm" centered={false} />
            <LoadingIndicator label="FETCHING LOG BODY" size="xs" centered={false} />
            <span class="nx-label-sm text-zinc-500">// INLINE STATUS</span>
          </div>
          <div class="flex flex-col justify-center gap-3 border border-carbon-600 bg-carbon-950/60 p-4">
            <Button.Root variant="default" size="sm" pending pendingLabel="APPLYING">APPLY</Button.Root>
            <Button.Root variant="outline" size="sm" pending pendingLabel="RELOADING">RELOAD</Button.Root>
            <span class="nx-label-sm">// BUTTON BUSY</span>
          </div>
        </div>
        <p class="mt-4 font-mono text-2xs uppercase tracking-command text-zinc-500">// one loading language: breathing dots for buttons | scaled hardware equalizer for status, panels, pages</p>
      </PanelCard>

      <!-- Industrial Controls -->
      <PanelCard title="BSegmentedControl" tag="B-WRAPPER">
        <div class="space-y-3">
          <BSegmentedControl options={segOptions} bind:value={bSegValue} ariaLabel="b-segmented control" />
          <p class="font-mono text-label uppercase tracking-command text-zinc-300">Selected: {bSegValue}</p>

          <div class="space-y-1.5 border-t border-carbon-600 pt-3">
            <span class="nx-label">// COMPACT FILTER WITH COUNTS</span>
            <BSegmentedControl size="sm" options={compactSegOptions} bind:value={compactSegValue} ariaLabel="compact segmented filter" />
          </div>
          
          <div class="border-t border-carbon-600 pt-3 space-y-1.5">
            <span class="nx-label">// STANDARD SEGMENTED CONTROL</span>
            <SegmentedControl options={segOptions} bind:value={segValue} ariaLabel="time range" />
            <p class="font-mono text-label uppercase tracking-command text-zinc-300">Selected: {segValue}</p>
          </div>
        </div>
      </PanelCard>

      <PanelCard title="BDropdownAction" tag="B-WRAPPER">
        <div class="space-y-3">
          <BDropdownAction
            items={[
              { label: 'ACTION ALPHA', value: 'alpha' },
              { label: 'ACTION BRAVO', value: 'bravo' },
            ]}
            onselect={(val) => { bDropdownSelected = val; toast.show(`Selected: ${val}`, 'success'); }}
            triggerVariant="outline"
          >
            {#snippet trigger()}
              Trigger Action
            {/snippet}
          </BDropdownAction>
          <p class="font-mono text-label uppercase tracking-command text-zinc-300">Selected: {bDropdownSelected || '(none)'}</p>
        </div>
</PanelCard>

<PanelCard title="BCheckbox" tag="B-WRAPPER">
	<p class="text-xs text-zinc-400 mb-3">AntD-style checkbox row: label + description + primitive in one unit.</p>
	<div class="space-y-2">
		<BCheckbox label="Enable request logging" description="CAPTURE // ACCESS LOG" bind:checked={bCheckboxChecked} onchange={(v) => toast.show(`Logging: ${v}`, 'info')} />
		<BCheckbox label="Partial route selection" description="MIXED // 3 OF 7 ROUTES" bind:checked={bCheckboxIndeterminate} />
		<BCheckbox label="Cache responses" description="DISABLED // NO STORAGE" bind:checked={bCheckboxDisabled} disabled />
	</div>
</PanelCard>

<PanelCard title="BRadioGroup" tag="B-WRAPPER">
	<p class="text-xs text-zinc-400 mb-3">AntD-style radio group: options array + value + onChange. Each option can carry a description line.</p>
	<BRadioGroup
		label="Routing Strategy"
		description="SELECT // POOL ALGORITHM"
		options={bRadioGroupOptions}
		bind:value={bRadioGroupValue}
		onchange={(v) => toast.show(`Strategy: ${v}`, 'info')}
	/>
</PanelCard>

<PanelCard title="BSelect" tag="B-WRAPPER">
	<p class="text-xs text-zinc-400 mb-3">AntD-style Select wrapper: options, value, mode, allowClear, maxTagCount, maxCount, status, loading. Wraps shadcn Select primitive.</p>
	<div class="space-y-3">
		<div class="space-y-1.5">
			<Label.Root>// SINGLE · ALLOW CLEAR</Label.Root>
			<BSelect options={bSelectOptions} bind:value={bSelectValue} placeholder="Select retries..." allowClear onchange={(v) => toast.show(`Retries: ${v}`, 'info')} width="w-[200px]" />
		</div>
		<div class="space-y-1.5 border-t border-carbon-600 pt-3">
			<Label.Root>// MULTIPLE · TAGS IN TRIGGER</Label.Root>
			<BSelect options={httpMethodOptions} bind:values={bSelectMultiValues} placeholder="Select methods..." mode="multiple" allowClear maxTagCount={3} maxCount={5} width="w-full" />
		</div>
		<div data-testid="design-select-creatable" class="space-y-1.5 border-t border-carbon-600 pt-3">
			<span class="nx-field-label">自定义单选 / Creatable single</span>
			<BSelect options={creatableOptions} bind:value={creatableValue} creatable allowClear placeholder="选择或输入 / Select or type" ariaLabel="自定义单选 / Creatable single" />
			<p class="text-sm text-zinc-400">可选择已有值，或输入新值后按 Enter；清除恢复占位提示。Select an option or type a new value and press Enter, then clear.</p>
		</div>
		<div data-testid="design-select-tags" class="space-y-1.5 border-t border-carbon-600 pt-3">
			<span class="nx-field-label">自定义标签 / Custom tags</span>
			<BSelect options={httpMethodOptions} bind:values={demoTagValues} mode="tags" allowClear placeholder="选择或添加标签 / Select or add tags" ariaLabel="自定义标签 / Custom tags" />
			<p class="text-sm text-zinc-400">可选取已有标签、输入新标签，也可移除或清空。Select or create tags, then remove one or clear all.</p>
		</div>
		<div class="grid grid-cols-1 gap-3 border-t border-carbon-600 pt-3 md:grid-cols-2">
			<div class="space-y-1.5">
				<Label.Root>// STATUS · WARNING</Label.Root>
				<BSelect options={bSelectOptions} value="" placeholder="Missing retry budget" status="warning" width="w-full" />
			</div>
			<div class="space-y-1.5">
				<Label.Root>// LOADING · DISABLED</Label.Root>
				<BSelect options={bSelectOptions} value="" placeholder="Loading upstreams..." loading disabled width="w-full" />
			</div>
		</div>
	</div>
</PanelCard>

<PanelCard title="BSWITCH" tag="B-WRAPPER · TOGGLE">
	<p class="text-xs text-zinc-400 mb-3">AntD-style switch row: wraps shadcn Switch primitive with label + description + size + showChildren. Internal state shown via circle/dash glyph centered in the free-side using half-width flex slot — glyph stays centered regardless of size.</p>

	<span class="nx-label">// LABEL ROW · DEFAULT SIZE · WITH GLYPH</span>
	<div class="flex flex-col gap-2 mb-3">
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Enable health checks" description="DEFAULT · WITH CHECK GLYPH" bind:checked={bSwitchChecked} showChildren={true} onchange={(v) => toast.show(`Health: ${v}`, 'info')} />
		</div>
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Auto-retry on failure" description="DEFAULT · WITH GLYPH · UNCHECKED DEFAULT" bind:checked={bSwitchUnchecked} showChildren={true} />
		</div>
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Rate limit enforcement" description="DEFAULT · NO GLYPH · DISABLED" bind:checked={bSwitchDisabled} disabled showChildren={false} />
		</div>
	</div>

	<span class="nx-label">// LABEL ROW · LARGE SIZE · WITH GLYPH</span>
	<div class="flex flex-col gap-2 mb-3">
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label=" verbose telemetry stream" description="LARGE · WITH GLYPH" bind:checked={toggleA} showChildren={true} size="large" />
		</div>
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="unsafe-mode-dev-only" description="LARGE · NO GLYPH" bind:checked={toggleB} showChildren={false} size="large" />
		</div>
	</div>

	<span class="nx-label">// LABEL ROW · SMALL SIZE</span>
	<div class="flex flex-col gap-2 mb-3">
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Send anonymous metrics" description="SMALL · WITH GLYPH" bind:checked={toggleA} showChildren={true} size="small" />
		</div>
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Auto-compact logs" description="SMALL · NO GLYPH" bind:checked={toggleB} showChildren={false} size="small" />
		</div>
		<div class="border border-carbon-600 bg-carbon-900/40 px-3 py-2">
			<BSwitch label="Strict mode" description="SMALL · NO GLYPH · DISABLED" bind:checked={toggleC} disabled showChildren={false} size="small" />
		</div>
	</div>

	<span class="nx-label">// STANDALONE · NO LABEL · ALL SIZES</span>
	<div class="flex flex-col gap-3">
		<div class="flex items-center gap-3">
			<BSwitch bind:checked={toggleA} showChildren={true} size="large" />
			<span class="font-mono text-label uppercase tracking-command text-zinc-300">LARGE · WITH GLYPH ({toggleA ? 'ON' : 'OFF'})</span>
		</div>
		<div class="flex items-center gap-3">
			<BSwitch bind:checked={toggleB} showChildren={true} />
			<span class="font-mono text-label uppercase tracking-command text-zinc-300">DEFAULT · WITH GLYPH ({toggleB ? 'ON' : 'OFF'})</span>
		</div>
		<div class="flex items-center gap-3">
			<BSwitch bind:checked={toggleC} showChildren={false} />
			<span class="font-mono text-label uppercase tracking-command text-zinc-300">DEFAULT · NO GLYPH ({toggleC ? 'ON' : 'OFF'})</span>
		</div>
		<div class="flex items-center gap-3">
			<BSwitch bind:checked={bSwitchDisabled} disabled showChildren={true} size="small" />
			<span class="font-mono text-label uppercase tracking-command text-zinc-500">SMALL · WITH GLYPH · DISABLED</span>
		</div>
	</div>
</PanelCard>


      <!-- List Rows -->
      <PanelCard title="List Rows" tag="QUEUE" class="md:col-span-3" flush>
        <div>
          <div class="nx-row nx-row-active">
            <div class="flex items-center gap-3">
              <StatusDot status="accent" />
              <span class="font-mono text-label uppercase tracking-command text-nexus-300">/api/chat</span>
              <span class="text-zinc-500 text-xs">→ openai · gemini</span>
            </div>
            <StatusBadge variant="online">ROUTING</StatusBadge>
          </div>
          <div class="nx-row">
            <div class="flex items-center gap-3">
              <StatusDot status="ok" />
              <span class="font-mono text-label uppercase tracking-command text-zinc-300">/healthz</span>
              <span class="text-zinc-500 text-xs">→ origin</span>
            </div>
            <StatusBadge variant="active">200</StatusBadge>
          </div>
          <div class="nx-row">
            <div class="flex items-center gap-3">
              <StatusDot status="warn" />
              <span class="font-mono text-label uppercase tracking-command text-zinc-300">/v1/embeddings</span>
              <span class="text-zinc-500 text-xs">→ pool-b</span>
            </div>
            <StatusBadge variant="standby">DEGRADED</StatusBadge>
          </div>
          <div class="nx-row">
            <div class="flex items-center gap-3">
              <StatusDot status="danger" />
              <span class="font-mono text-label uppercase tracking-command text-zinc-300">/legacy/proxy</span>
              <span class="text-zinc-500 text-xs">→ archive</span>
            </div>
            <StatusBadge variant="fault">5xx</StatusBadge>
          </div>
        </div>
      </PanelCard>

      <!-- System Alerts -->
      <div class="space-y-3 md:col-span-3">
        <SystemAlertBar
          title="SYSTEM HEALTHY"
          subtitle="All services nominal · sync 30s"
          tone="success"
        >
          {#snippet action()}<Button.Root variant="outline">DETAILS</Button.Root>{/snippet}
        </SystemAlertBar>

        <SystemAlertBar
          title="SCHEDULED MAINTENANCE"
          subtitle="Scheduled for: 2026.05.21 · 02:00 UTC"
          tone="info"
        >
          {#snippet action()}<Button.Root variant="outline">VIEW SCHEDULE</Button.Root>{/snippet}
        </SystemAlertBar>

        <SystemAlertBar
          title="2 UPSTREAMS DEGRADED"
          subtitle="api.openai.com · circuit half-open · retries 3"
          tone="warn"
        >
          {#snippet action()}<Button.Root variant="warn">INSPECT</Button.Root>{/snippet}
        </SystemAlertBar>
      </div>

      <!-- HUD Clock -->
      <PanelCard title="Top-bar Clock" tag="HUD-01" class="md:col-span-3">
        <div class="flex items-center gap-8">
          <HudClock />
          <HudClock tone="zinc" />
        </div>
      </PanelCard>
    </div>
  </section>

  <!-- ===== 6. Domain Patterns ========================================== -->
  <section class="space-y-3">
    <SectionDivider label="DOMAIN PATTERNS" />

    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      <!-- FeatureBadge -->
      <PanelCard title="Feature Badge" tag="ROUTES">
        <p class="text-xs text-zinc-400 mb-3">Capability tag for routes — single zinc-to-orange palette, clickable.</p>
        <div class="flex flex-wrap gap-1.5">
          <FeatureBadge badge={{ id: 'auth',           section: 'policy',     label: 'Auth',           labelKey: 'routeFeatures.auth' }} />
          <FeatureBadge badge={{ id: 'cors',           section: 'policy',     label: 'CORS',           labelKey: 'routeFeatures.cors' }} />
          <FeatureBadge badge={{ id: 'rate-limit',     section: 'policy',     label: 'Rate Limit',     labelKey: 'routeFeatures.rateLimit' }} />
          <FeatureBadge badge={{ id: 'retry',          section: 'processing', label: 'Retry',          labelKey: 'routeFeatures.retry' }} />
          <FeatureBadge badge={{ id: 'direct-response',section: 'response',   label: 'Direct Resp',    labelKey: 'routeFeatures.directResponse' }} />
          <FeatureBadge badge={{ id: 'plugins',        section: 'plugins',    label: 'Plugins',        labelKey: 'routeFeatures.plugins' }} />
          <FeatureBadge badge={{ id: 'modification',   section: 'processing', label: 'Modification',   labelKey: 'routeFeatures.modification' }} />
        </div>
      </PanelCard>

      <!-- HealthSummary -->
      <PanelCard title="Health Summary" tag="STATUS">
        <p class="text-xs text-zinc-400 mb-3">Status dot + canonical uppercase label.</p>
        <div class="space-y-2 font-mono">
          <HealthSummary aggregate={sampleHealthHealthy} />
          <HealthSummary aggregate={sampleHealthDegraded} />
          <HealthSummary aggregate={sampleHealthFault} />
          <HealthSummary aggregate={sampleHealthEmpty} />
        </div>
      </PanelCard>

      <!-- RelationshipLink -->
      <PanelCard title="Relationship Link" tag="LINK">
        <p class="text-xs text-zinc-400 mb-3">Mono link to a related editor; red icon when broken.</p>
        <div class="flex flex-col gap-2 items-start">
          <RelationshipLink type="route" name="/v1/chat/completions" />
          <RelationshipLink type="service" name="openai-pool" />
          <RelationshipLink type="service" name="missing-pool" isBroken />
        </div>
      </PanelCard>

      <!-- Toast -->
      <PanelCard title="Toast Notifications" tag="ALERT">
        <p class="text-xs text-zinc-400 mb-3">Floating top-right notifications, 4 tones. Click to fire.</p>
        <div class="flex flex-wrap gap-2">
        <Button.Root variant="ghost" size="sm" onclick={showSuccessToast}>+ SUCCESS</Button.Root>
        <Button.Root variant="warn" size="sm" onclick={showWarnToast}>+ WARN</Button.Root>
        <Button.Root variant="destructive" size="sm" onclick={showErrorToast}>+ ERROR</Button.Root>
        <Button.Root variant="default" size="sm" onclick={showInfoToast}>+ INFO</Button.Root>
        </div>
      </PanelCard>

      <!-- PluginIcon -->
      <PanelCard title="Plugin Icon" tag="LIGATURE">
        <p class="text-xs text-zinc-400 mb-3">Maps plugin manifest icon ligatures (transform/shield/swap_horiz/…) to inline Lucide-style SVG. Unknown names fall back to a first-letter glyph.</p>
        <div class="grid grid-cols-4 gap-3">
          {#each ['transform','shield','swap_horiz','compare_arrows','wrench','bar_chart','text_rotation_none','settings','bolt','plug','unknown_icon','no_match'] as iconName}
            <div class="flex flex-col items-center gap-1.5">
              <span class="flex h-10 w-10 items-center justify-center border border-carbon-500 bg-carbon-950 text-nexus-400">
                <PluginIcon icon={iconName} fallback={iconName} />
              </span>
              <span class="font-mono text-2xs uppercase tracking-chiseled text-zinc-500 text-center break-all">{iconName}</span>
            </div>
          {/each}
        </div>
      </PanelCard>

      <div class="min-w-0 md:col-span-2">
        <PluginScopeWorkspace items={scopeExamples} selectedKey={demoScopeKey} onselect={key => { demoScopeKey = key; }}
          testId="design-plugin-scope-workspace">
          <PanelCard title="Plugin scope workspace" variant="flat" corners={false}>
            <p class="text-sm text-zinc-400">Choose a route or service to inspect its settings. This example does not write configuration.</p>
            <div class="mt-4 grid gap-1 border-l-2 border-carbon-500 pl-3">
              <span class="nx-label">Selected target</span>
              <code class="break-all text-sm text-zinc-100">{demoScope?.label}</code>
            </div>
          </PanelCard>
        </PluginScopeWorkspace>
      </div>

      <!-- Confirm Dialog -->
      <PanelCard title="Confirm Dialog" tag="MODAL" class="md:col-span-2">
        <p class="text-xs text-zinc-400 mb-3">Industrial modal — Esc / backdrop / cancel all dismiss; confirm class auto-maps to industrial buttons.</p>
        <div class="flex gap-2">
          <Button.Root variant="destructive" onclick={showConfirm}>OPEN DESTRUCTIVE</Button.Root>
        </div>
      </PanelCard>
    </div>
  </section>
</div>

<ConfirmDialog
  bind:open={confirmOpen}
  title="DELETE ROUTE"
  message="This action is irreversible. The route and any references will be removed."
  confirmText="DELETE"
  cancelText="CANCEL"
  confirmVariant="destructive"
/>
