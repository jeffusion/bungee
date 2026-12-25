<script lang="ts">
  import { listRoutingConditionsForPlugin, type RoutingConditionItem } from '$api/routing-conditions';
  import { pluginList } from '$stores/plugins';
  import { _ } from '$i18n';
  import { BCheckbox, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Textarea } from '$components/ui/textarea';

  let { pluginName, label, values, required = false, onchange }: {
    pluginName: string; label: string; values: string[]; required?: boolean; onchange: (values: string[]) => void;
  } = $props();

  const provider = $derived($pluginList.find(plugin => plugin.name === pluginName && plugin.metadata?.contributes?.conditionCatalog));
  const settings = $derived(provider?.metadata?.contributes?.settings ?? provider?.metadata?.contributes?.navigation?.[0]?.path);
  const href = $derived(settings ? `/#/extensions/${encodeURIComponent(pluginName)}${settings}` : undefined);
  const id = $props.id();
  let items = $state.raw<RoutingConditionItem[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  let text = $state<string | undefined>();
  const missing = $derived(values.filter(key => !items.some(item => item.key === key)));

  $effect(() => {
    if (!provider) return;
    const controller = new AbortController();
    items = [];
    loading = true;
    failed = false;
    void listRoutingConditionsForPlugin(pluginName, controller.signal, provider).then(result => {
      if (!controller.signal.aborted) items = result;
    }).catch(() => {
      if (!controller.signal.aborted) failed = true;
    }).finally(() => {
      if (!controller.signal.aborted) loading = false;
    });
    return () => controller.abort();
  });

  function toggle(key: string, checked: boolean) {
    onchange(checked ? [...values.filter(value => value !== key), key] : values.filter(value => value !== key));
  }

  function statusOf(item: RoutingConditionItem) {
    if (!item.enabled) return 'disabled';
    if (item.status === 'active' || item.status === 'exhausted' || item.status === 'unknown') return item.status;
    return undefined;
  }
</script>

{#if provider}
  <fieldset class="min-w-0 space-y-2">
    <legend class="nx-label">{label}{#if required}<span class="text-red-400"> *</span>{/if}</legend>
    {#if loading}
      <p role="status" class="text-sm text-zinc-400">{$_('common.loading')}</p>
    {:else if failed}
      <p role="alert" class="text-sm text-red-300">{$_('conditionPicker.loadError')}</p>
    {:else if !items.length}
      <p class="text-sm text-zinc-400">{$_('conditionPicker.empty')}</p>
    {/if}
    {#if items.length || missing.length}
      <div class="max-h-60 overflow-y-auto divide-y divide-carbon-600 border border-carbon-600">
        {#each items as item (item.key)}
          {@const status = statusOf(item)}
          <div class="flex min-h-11 flex-wrap items-center justify-between gap-2 px-3 py-2">
            <BCheckbox checked={values.includes(item.key)} label={item.label} description={item.key}
              onchange={checked => toggle(item.key, checked)} />
            {#if status}<StatusBadge variant={status === 'active' ? 'active' : status === 'disabled' ? 'muted' : 'standby'}>{$_(`conditionPicker.${status}`)}</StatusBadge>{/if}
          </div>
        {/each}
        {#each missing as key (key)}
          <div class="min-h-11 px-3 py-2">
            <BCheckbox checked={true} label={key} description={loading || failed ? undefined : $_('conditionPicker.missing')}
              onchange={checked => toggle(key, checked)} />
          </div>
        {/each}
      </div>
    {/if}
    {#if href}<Button variant="ghost" size="sm" {href} target="_blank" rel="noopener">{$_('conditionPicker.manage')}</Button>{/if}
  </fieldset>
{:else}
  <label for={id} class="nx-label">{label}{#if required}<span class="text-red-400"> *</span>{/if}</label>
  <Textarea {id} {required} rows={3} aria-describedby={`${id}-hint`} value={text ?? values.join('\n')} oninput={event => {
    text = event.currentTarget.value;
    onchange(text.split(/[,\n]/).map(value => value.trim()).filter(Boolean));
  }} />
  <p id={`${id}-hint`} class="text-xs text-zinc-400">{$_('conditionPicker.listHint')}</p>
{/if}
