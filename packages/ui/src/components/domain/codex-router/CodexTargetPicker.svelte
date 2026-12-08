<script lang="ts">
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { BSelect, SegmentedControl } from '$components/industrial';
  import { Label } from '$components/ui/label';
  import type { CodexGatewayTarget } from './gateway-targets';

  let { id, label, pluginName = 'codex-router', value, targets, loading = false, error = false, status, typeStatus, compact = false, errorMessage, errorId, onchange }:
    { id: string; label: string; pluginName?: string; value?: { type: 'route' | 'service'; id: string }; targets: CodexGatewayTarget[];
      loading?: boolean; error?: boolean; status?: 'error' | 'warning'; typeStatus?: 'error' | 'warning'; compact?: boolean;
      errorMessage?: string; errorId?: string;
      onchange: (target: { type: 'route' | 'service'; id: string }) => void } = $props();
  const t = (key: string) => $isLoading ? '' : getPluginText(`editor.${key}`, pluginName, (key, options) => $_(key, options));
  const typeOptions = $derived((['route', 'service'] as const).map(type => ({ value: type, label: t(type) })));
  const targetType = $derived(value?.type === 'route' || value?.type === 'service' ? value.type : '');
  const options = $derived.by(() => {
    const result = targets.filter(target => target.type === targetType).map(target => ({ value: target.id, label: target.label, disabled: false }));
    if (targetType && value?.id && !result.some(option => option.value === value.id)) {
      result.push({ value: value.id, label: `${value.id}${loading ? '' : ` · ${t('targetUnavailable')}`}`, disabled: true });
    }
    return result;
  });

  function changeType(type: string | string[]) {
    if ((type === 'route' || type === 'service') && type !== targetType) onchange({ type, id: '' });
  }
</script>

{#snippet targetField()}
  <div class="min-w-0 space-y-1.5">
    {#if compact}
      <div class="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <Label class="block" for={id}>{label}</Label>
        <SegmentedControl size="sm" options={typeOptions} value={targetType} ariaLabel={t('targetType')} onchange={changeType} />
      </div>
    {:else}
      <Label class="block" for={id}>{label}</Label>
    {/if}
    <BSelect {id} searchable searchLabels={{ empty: t('noOptions') }} value={targetType ? value?.id ?? '' : ''}
      {options} ariaLabel={label} placeholder={t(targetType === 'route' ? 'routePlaceholder' : targetType === 'service' ? 'servicePlaceholder' : 'targetTypePlaceholder')}
      {loading} {status} disabled={loading || error || !targetType}
      onchange={id => { if (targetType) onchange({ type: targetType, id: String(id) }); }} />
    {#if errorMessage}<p id={errorId} class="text-sm text-red-400">{errorMessage}</p>{/if}
  </div>
{/snippet}

{#if compact}
  {@render targetField()}
{:else}
  <div class="grid min-w-0 gap-3 sm:grid-cols-2">
    <div class="min-w-0 space-y-1.5">
      <Label class="block" for={`${id}-type`}>{t('targetType')}</Label>
      <BSelect id={`${id}-type`} searchable searchLabels={{ empty: t('noOptions') }} value={targetType}
        options={typeOptions} status={typeStatus} ariaLabel={t('targetType')} placeholder={t('targetTypePlaceholder')}
        onchange={changeType} />
    </div>
    {@render targetField()}
  </div>
{/if}
