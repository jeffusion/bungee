<script lang="ts">
  import type { RedactionRule } from '@jeffusion/bungee-types';
  import { Link2, Plus } from 'lucide-svelte';
  import { _, isLoading } from '$i18n';
  import { IndustrialDialog, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';

  let { rules, disabled, onpick, description, selectedCounts }: {
    rules: RedactionRule[];
    disabled: boolean;
    onpick: (id: string) => void;
    description?: string;
    selectedCounts?: ReadonlyMap<string, number>;
  } = $props();
  const t = (key: string) => $isLoading ? '' : $_(`outboundRedaction.${key}`);
  let open = $state(false);
  let search = $state('');
  const query = $derived(search.trim().toLowerCase());
  const choices = $derived(rules.filter(rule => `${rule.name} ${rule.pattern}`.toLowerCase().includes(query)));
</script>

<Button size="sm" variant="ghost" disabled={disabled || !rules.length}
  data-testid="redaction-pick" onclick={() => { search = ''; open = true; }}>
  {#snippet icon()}<Link2 class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
  {t('pick')}
</Button>

<IndustrialDialog bind:open title={t('pick')} description={description ?? t('defaultHint')} scrollBody width="40rem" closeLabel={$_('common.close')}>
  {#snippet body()}
    <div class="space-y-2">
      <Input type="search" size="sm" aria-label={t('search')} placeholder={t('search')} bind:value={search} />
      <ul class="max-h-[min(22rem,48dvh)] divide-y divide-carbon-600 overflow-y-auto border border-carbon-600 bg-carbon-900">
        {#each choices as rule (rule.id)}
          {@const boundCount = selectedCounts?.get(rule.id) ?? 0}
          <li class="flex items-center justify-between gap-3 px-3 py-1.5">
            <div class="grid min-w-0 flex-1 gap-x-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div class="flex min-w-0 items-center gap-2">
                <strong class="truncate text-sm text-zinc-100" title={rule.name}>{rule.name}</strong>
                {#if boundCount > 0}
                  <StatusBadge variant="muted">
                    {boundCount > 1 ? $_('outboundRedaction.boundCount', { values: { count: boundCount } }) : $_('outboundRedaction.bound')}
                  </StatusBadge>
                {/if}
              </div>
              <p class="truncate font-mono text-sm text-zinc-400" title={rule.pattern}>{rule.pattern}</p>
            </div>
            <Button variant="ghost" size="icon-sm"
              {disabled} title={t('bind')} aria-label={`${t('bind')} · ${rule.name}`} data-pick={rule.id}
              onclick={() => { onpick(rule.id); open = false; }}>
              <Plus class="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </li>
        {:else}
          <li class="p-3 text-sm text-zinc-400">{t('noMatch')}</li>
        {/each}
      </ul>
    </div>
  {/snippet}
</IndustrialDialog>
