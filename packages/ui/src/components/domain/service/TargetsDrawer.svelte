<script lang="ts">
  import { _ } from '$i18n';
  import type { Service } from '$api/services';
  import type { TargetOwner } from '$components/domain/route/sections/upstream-groups';
  import type { EndpointProviderIndex } from '$api/endpoint-providers';
  import { buttonVariants } from '$components/ui/button';
  import * as Sheet from '$components/ui/sheet';
  import ServiceTargets from './ServiceTargets.svelte';

  interface Props {
    open?: boolean;
    owner: (TargetOwner & Pick<Service, '_uid'>) | null | undefined;
    title: string;
    services: Service[];
    trigger: HTMLElement | null;
    providerIndex?: EndpointProviderIndex;
  }

  let { open = $bindable(false), owner, title, services, trigger, providerIndex }: Props = $props();
</script>

<Sheet.Root bind:open preventScroll closeFocus={() => trigger}>
  <Sheet.Content
    side="right"
    class="flex !h-dvh !w-full !max-w-5xl !gap-0 !p-0 flex-col overflow-hidden border-carbon-600 bg-carbon-950 shadow-industrial-lg"
    closeLabel={$_('common.close')}
    closeClass="!right-5 !top-3 flex h-8 w-8 items-center justify-center border border-carbon-500 text-zinc-400 !opacity-100"
    aria-label={$_('services.targetsTitle')}
  >
    {#if owner}
      <header class="flex shrink-0 items-center justify-between px-5 py-3 pr-16 border-b border-carbon-600 bg-carbon-900">
        <div class="flex min-w-0 items-center gap-2.5">
          <span class="nx-stripe" aria-hidden="true"></span>
          <div class="flex min-w-0 flex-col leading-tight">
            <span class="nx-label-sm">// {$_('services.targetsTitle')}</span>
            <Sheet.Title class="nx-display truncate text-base font-normal text-zinc-50" {title}>{title}</Sheet.Title>
          </div>
        </div>
      </header>

      <div class="shrink-0 px-5 py-3 border-b border-carbon-600 bg-carbon-900/60 space-y-2">
        <span class="font-mono text-label uppercase tracking-command text-zinc-400">
          {$_('services.targetsCount', { values: { endpoints: owner.endpoints?.length ?? 0, services: owner.service_references?.length ?? 0 } })}
        </span>
        <Sheet.Description class="text-sm text-zinc-400">{$_('services.targetsHelp')}</Sheet.Description>
        {#if owner.service_references?.length}
          <p class="text-sm text-zinc-400">{$_('services.referenceHealthHelp')}</p>
        {/if}
      </div>

      <div class="min-h-0 flex-1 overflow-auto">
        <ServiceTargets service={owner} {services} {providerIndex} />
      </div>

      <footer class="shrink-0 px-5 py-3 border-t border-carbon-600 bg-carbon-900 flex justify-end">
        <Sheet.Close class={buttonVariants({ variant: 'default' })}>{$_('common.close')}</Sheet.Close>
      </footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>
