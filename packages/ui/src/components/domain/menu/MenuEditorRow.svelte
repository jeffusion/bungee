<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { MenuNode, MenuPage } from '@jeffusion/bungee-types';
  import { defaultMenuGroup } from '@jeffusion/bungee-types';
  import { _, isLoading } from '$i18n';
  import { BSwitch } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import Ellipsis from 'lucide-svelte/icons/ellipsis';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Pencil from 'lucide-svelte/icons/pencil';
  import CornerLeftUp from 'lucide-svelte/icons/corner-left-up';
  import Check from 'lucide-svelte/icons/check';
  import X from 'lucide-svelte/icons/x';
  import MenuIcon from './MenuIcon.svelte';
  let { node, page, label, groups, group = null, first, last, collapsed = false, renaming = false, disabled = false,
    keyboardNavigation = false, keyboardGrabbed = false, parentHidden = false, error,
    onChange, onMove, onTarget, onIcon, onDissolve, onDragStart, onDragHandleKeydown, onDragHandleBlur,
    dragging = false, dropInside = false, onToggle, onRename, onRenameEnd }: {
    node: MenuNode; page?: MenuPage; label: string; groups: { id: string; label: string }[]; group?: string | null;
    first: boolean; last: boolean; collapsed?: boolean; renaming?: boolean; disabled?: boolean; keyboardNavigation?: boolean;
    keyboardGrabbed?: boolean; parentHidden?: boolean; error?: string;
    onChange: (node: MenuNode) => void; onMove: (direction: -1 | 1) => void;
    onTarget?: (target: string | null) => void; onIcon: (event: MouseEvent) => void; onDissolve?: () => void;
    dragging?: boolean; dropInside?: boolean; onDragStart: (event: PointerEvent, handle: HTMLButtonElement) => void;
    onDragHandleKeydown: (event: KeyboardEvent) => void; onDragHandleBlur: () => void;
    onToggle?: () => void; onRename?: () => void; onRenameEnd?: () => void;
  } = $props();
  const t = (key: string, values?: Record<string, string | number>) => $isLoading ? '' : $_(`menus.${key}`, values ? { values } : undefined);
  const rowId = $derived(`menu-row-${encodeURIComponent(node.kind === 'page' ? node.pageId : node.id)}`);
  const actionId = $derived(`${rowId}-actions`);
  const controlBaseClass = 'inline-flex h-control-md w-control-md shrink-0 items-center justify-center text-zinc-400 hover:bg-carbon-700/60 hover:text-nexus-300 sm:h-control-lg sm:w-control-lg';
  const focusClass = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500';
  const controlClass = `${controlBaseClass} ${focusClass}`;
  const subtleBtn = 'hidden sm:inline-flex h-control-lg w-control-lg shrink-0 items-center justify-center text-zinc-500 hover:bg-carbon-700/60 hover:text-zinc-200 ' + focusClass;
  const itemClass = 'min-h-control-touch gap-2 px-3';
  let actionOpen = $state(false), nameInput = $state<HTMLInputElement>();
  let originalTitle: string | null = null;
  let renamePending = false;
  let focusAfterAction: string | null = null;
  const isGroup = $derived(node.kind === 'group');
  const customIcon = $derived(!!node.icon);
  const dimmed = $derived(!node.visible || parentHidden);
  const childrenCount = $derived(node.kind === 'group' ? node.children.length : 0);
  const resolvedIcon = $derived(node.icon ?? (node.kind === 'group'
    ? defaultMenuGroup(node.id)?.icon ?? 'lucide:folder'
    : page?.defaultIcon ?? 'lucide:file-question'));
  function relocate(action: () => void) { focusAfterAction = actionId; action(); }
  function actionLifecycle() { return { destroy() {
    if (renamePending && !disabled) { renamePending = false; onRename?.(); }
    if (focusAfterAction) {
      const destination = focusAfterAction; focusAfterAction = null;
      void tick().then(() => (document.getElementById(destination) ?? document.getElementById('menus-add-group'))?.focus({ preventScroll: true }));
    }
  } }; }
  $effect(() => {
    if (!renaming) return;
    untrack(() => { originalTitle = node.kind === 'group' ? node.title : null; });
    void tick().then(() => nameInput?.select());
  });
  function finishRename(accept = true, restoreFocus = false) {
    if (!renaming || node.kind !== 'group' || accept && error) return;
    if (!accept) onChange({ ...node, title: originalTitle });
    onRenameEnd?.();
    if (restoreFocus) void tick().then(() => document.getElementById(actionId)?.focus({ preventScroll: true }));
  }
  function restoreIcon() { const { icon, ...rest } = node; onChange(rest); }
  function returnFocus() { return renamePending || focusAfterAction ? null : renaming ? nameInput : document.getElementById(actionId) ?? document.getElementById('menus-add-group'); }
  function handleNameKeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      finishRename(event.key === 'Enter', true);
    }
  }
</script>

<div role="group" aria-label={label} data-menu-parent={group ?? ''} data-drag-source={dragging} data-drop-inside={dropInside}
  class={`min-w-0 transition-colors ${dragging ? 'opacity-35' : ''} ${dropInside ? 'bg-nexus-500/10' : ''} ${keyboardGrabbed ? 'bg-nexus-500/10 ring-1 ring-inset ring-nexus-500' : ''}`}
  data-testid="menu-editor-row" data-menu-id={node.kind === 'page' ? node.pageId : node.id}>
  <div class={`flex min-h-[52px] min-w-0 items-center gap-1 px-1.5 py-1 sm:min-h-[48px] sm:gap-1.5 sm:px-3 ${isGroup ? 'bg-carbon-800/45' : 'hover:bg-carbon-700/20'}`}>
    <button type="button" id={`${rowId}-drag`} data-menu-drag-handle data-keyboard-navigation={keyboardNavigation} aria-label={`${t('drag')} ${label}`} title={t('drag')} aria-pressed={keyboardGrabbed}
      onpointerdown={event => onDragStart(event, event.currentTarget)}
      onkeydown={onDragHandleKeydown} onblur={onDragHandleBlur}
      class={`${controlBaseClass} ${keyboardNavigation || keyboardGrabbed ? focusClass : ''} touch-none cursor-grab select-none [-webkit-user-select:none] active:cursor-grabbing ${keyboardGrabbed ? '!text-nexus-300' : ''}`}>
      <GripVertical class="h-4 w-4" aria-hidden="true" />
    </button>
    <button type="button" aria-label={`${t('icon')} ${label}`} title={t('chooseIcon')} onclick={onIcon}
      class={`relative inline-flex h-control-md w-control-md shrink-0 items-center justify-center border ${customIcon ? 'border-nexus-500/60 text-nexus-300' : 'border-carbon-600 text-zinc-300'} hover:border-nexus-500 hover:text-nexus-300 sm:h-control-lg sm:w-control-lg ${focusClass} ${dimmed ? 'opacity-55' : ''}`}>
      <MenuIcon icon={resolvedIcon} />
      {#if customIcon}<span class="pointer-events-none absolute bottom-1 right-1 h-[3px] w-[3px] bg-nexus-500" aria-hidden="true"></span>{/if}
    </button>
    <div class={`min-w-0 flex-1 ${dimmed ? 'opacity-55' : ''}`}>
      {#if isGroup && renaming}
        <div class="flex min-w-0 max-w-sm items-center gap-1.5">
          <Input bind:ref={nameInput} class="min-w-0 flex-1" value={node.title ?? label} maxlength="80" aria-label={t('groupName')} aria-invalid={!!error} aria-describedby={error ? `${rowId}-error` : undefined}
            oninput={event => onChange({ ...node, title: event.currentTarget.value })} onblur={() => finishRename()}
            onkeydown={handleNameKeydown} />
          <button type="button" aria-label={t('confirmRename')} title={t('confirmRename')} disabled={!!error} onmousedown={event => event.preventDefault()} onclick={() => finishRename(true, true)}
            class="inline-flex h-control-md w-control-md shrink-0 items-center justify-center border border-emerald-500/50 text-emerald-400 hover:bg-emerald-500/10 disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500">
            <Check class="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button type="button" aria-label={t('cancelRename')} title={t('cancelRename')} onmousedown={event => event.preventDefault()} onclick={() => finishRename(false, true)}
            class="inline-flex h-control-md w-control-md shrink-0 items-center justify-center border border-carbon-600 text-zinc-400 hover:bg-carbon-700/60 hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500">
            <X class="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      {:else if isGroup}
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <button type="button" class="flex min-h-control-md w-auto max-w-full min-w-0 items-center gap-2 text-left font-mono text-sm font-semibold text-zinc-100 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500 sm:min-h-control-lg"
            aria-label={`${t(collapsed ? 'expand' : 'collapse')} ${label}`} aria-expanded={!collapsed} aria-controls={`${rowId}-children`} onclick={onToggle} ondblclick={event => { event.preventDefault(); onRename?.(); }}>
            <ChevronRight class={`h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform ${collapsed ? '' : 'rotate-90'}`} aria-hidden="true" />
            <span class="min-w-0 break-words [overflow-wrap:anywhere]">{label}</span>
          </button>
          <span class={`shrink-0 border px-1.5 py-0.5 font-mono text-2xs ${childrenCount ? 'border-carbon-600 text-zinc-400' : 'border-amber-500/40 text-amber-400/80'}`}>
            {childrenCount ? t('itemsCount', { count: childrenCount }) : t('emptyTag')}
          </span>
          {#if !node.visible}<span class="shrink-0 border border-zinc-600 px-1.5 py-0.5 font-mono text-2xs text-zinc-400">{t('hidden')}</span>{/if}
        </div>
      {:else}
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span class="break-words font-mono text-sm text-zinc-200 [overflow-wrap:anywhere]">{label}</span>
          {#if page?.source === 'plugin'}<span class="min-w-0 break-words text-label text-zinc-500">{t('plugin')} · {page.pluginName}</span>{/if}
          {#if !node.visible}<span class="shrink-0 border border-zinc-600 px-1.5 py-0.5 font-mono text-2xs text-zinc-400">{t('hidden')}</span>{:else if parentHidden}<span class="shrink-0 border border-amber-500/40 px-1.5 py-0.5 font-mono text-2xs text-amber-400/80">{t('hiddenByGroup')}</span>{/if}
        </div>
      {/if}
      {#if error}<p id={`${rowId}-error`} role="alert" class="pb-1 text-xs text-amber-400">{t(error)}</p>{/if}
    </div>
    {#if node.kind === 'page' && group !== null && !disabled && !renaming}
      <button type="button" aria-label={`${t('moveToRoot')} ${label}`} title={t('moveToRoot')} onclick={() => onTarget?.(null)}
        class={`${subtleBtn} opacity-40 hover:opacity-100 focus-visible:opacity-100`}>
        <CornerLeftUp class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    {/if}
    {#if isGroup && !renaming && !disabled}
      <button type="button" aria-label={`${t('rename')} ${label}`} title={t('rename')} onclick={onRename}
        class={`${subtleBtn} opacity-50 hover:opacity-100 focus-visible:opacity-100`}>
        <Pencil class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    {/if}
    <span class={`shrink-0 ${dimmed ? 'opacity-55' : ''}`}>
      <BSwitch size="small" showChildren={false} checked={node.visible} disabled={disabled}
        description={`${t('visibility')} ${label}`} onchange={visible => onChange({ ...node, visible })} />
    </span>
    <DropdownMenu.Root bind:open={actionOpen} closeFocus={returnFocus}>
      <DropdownMenu.Trigger {disabled} id={actionId} class={controlClass} aria-label={`${t('itemActions')} ${label}`} title={t('itemActions')}><Ellipsis class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" sideOffset={4} class="z-[60] w-56 max-w-[calc(100vw-24px)] overflow-visible border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
        <div use:actionLifecycle>
        <DropdownMenu.Item class={itemClass} disabled={disabled || first} onclick={() => onMove(-1)}><ArrowUp class="h-4 w-4" aria-hidden="true" />{t('up')}</DropdownMenu.Item>
        <DropdownMenu.Item class={itemClass} disabled={disabled || last} onclick={() => onMove(1)}><ArrowDown class="h-4 w-4" aria-hidden="true" />{t('down')}</DropdownMenu.Item>
        {#if node.kind === 'page'}
          <DropdownMenu.Sub>
            <DropdownMenu.SubTrigger {disabled} class={itemClass}>{t('moveTo')}</DropdownMenu.SubTrigger>
            <DropdownMenu.SubContent sideOffset={4} fitViewport overlap class="max-h-[min(24rem,calc(100dvh-24px))] w-56 max-w-[calc(100vw-24px)] overflow-y-auto border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
              <DropdownMenu.Item class={itemClass} disabled={disabled || group === null} onclick={() => relocate(() => onTarget?.(null))}>{t('root')}</DropdownMenu.Item>
              {#each groups as target}<DropdownMenu.Item class={itemClass} disabled={disabled || target.id === group} onclick={() => relocate(() => onTarget?.(target.id))}>{target.label}</DropdownMenu.Item>{/each}
            </DropdownMenu.SubContent>
          </DropdownMenu.Sub>
        {:else}<DropdownMenu.Item {disabled} class={itemClass} onclick={() => renamePending = true}>{t('rename')}</DropdownMenu.Item>{/if}
        {#if node.icon}<DropdownMenu.Item {disabled} class={itemClass} onclick={restoreIcon}>{t('restoreIcon')}</DropdownMenu.Item>{/if}
        {#if node.kind === 'group'}<DropdownMenu.Separator class="my-1 bg-carbon-700/70" /><DropdownMenu.Item {disabled} class={itemClass} onclick={() => relocate(() => onDissolve?.())}>{t('dissolve')}</DropdownMenu.Item>{/if}
        </div>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  </div>
  {#if keyboardGrabbed}
    <p aria-hidden="true" class="border-t border-nexus-500/30 bg-carbon-950/80 px-3 py-1 font-mono text-2xs uppercase tracking-command text-nexus-300">
      {isGroup ? t('keyboardGroupHint') : t('keyboardHint')}
    </p>
  {/if}
</div>
