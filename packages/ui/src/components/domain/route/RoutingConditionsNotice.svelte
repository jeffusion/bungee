<script lang="ts">
  import { onMount } from 'svelte';
  import { _ } from '$i18n';
  import { Button } from '$components/ui/button';
  import { listRoutingConditions, listRoutingConditionProviders, type RoutingConditionItem } from '$api/routing-conditions';

  let { scopeLabel = '' }: { scopeLabel?: string } = $props();

  let providers = $state<Array<{ name: string; href: string; count: number }>>([]);

  onMount(() => {
    const controller = new AbortController();
    void (async () => {
      const active = await listRoutingConditionProviders();
      if (controller.signal.aborted || !active.length) return;
      const items: RoutingConditionItem[] = await listRoutingConditions(controller.signal);
      if (controller.signal.aborted) return;
      providers = active.map(plugin => {
        const own = items.filter(item => item.plugin === plugin.name);
        return {
          name: plugin.name,
          href: `/#/extensions/${encodeURIComponent(plugin.name)}/settings`,
          count: own.length,
        };
      });
    })();
    return () => controller.abort();
  });
</script>

{#if providers.length > 0}
  <div class="border border-carbon-600 bg-carbon-950/60 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400" data-testid="routing-conditions-notice">
    <div class="flex flex-wrap items-center gap-2">
      <span class="nx-label-sm">{$_('upstream.routingConditionsActive')}</span>
      {#each providers as provider (provider.name)}
        <span class="font-mono text-2xs text-zinc-300">
          {provider.name}: {provider.count}
        </span>
      {/each}
      {#if scopeLabel}
        <span class="text-zinc-500">· {scopeLabel}</span>
      {/if}
    </div>
    <div class="flex gap-2">
      {#each providers as provider (provider.name)}
        <Button variant="ghost" size="sm" href={provider.href}>{$_('upstream.manageConditions')}</Button>
      {/each}
    </div>
  </div>
{/if}
