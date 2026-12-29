<script lang="ts">
  import { _, isLoading } from '$i18n';
  import { IndustrialDialog } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { waitForConfigurationOperation, ConfigurationOperationDegradedError } from '$api/config';
  import { ApiError } from '$api/client';
  import { grantRouteDispatchAuthorization, type DispatchAuthorization } from '$api/dispatch-authorization';
  let { review, entryPath, save, close }: {
    review: DispatchAuthorization; entryPath: string;
    save: () => Promise<{id: string; revision: number; mutationId: string} | null>;
    close: () => void;
  } = $props();
  let open = $state(true);
  let converged = false;
  let busy = $state(false);
  let saved = $state<{id: string; revision: number; mutationId: string} | null>(null);
  let error = $state<'retry' | 'forbidden' | 'conflict' | null>(null);
  const pending = $derived(review.targets.filter(item => item.protected && !item.authorized));
  const canGrant = $derived(review.canGrant && pending.every(item => item.grantable));
  const t = (key: string) => $isLoading ? '' : $_(`dispatchAuthorization.${key}`);
  async function submit(grant: boolean) {
    if (busy || (grant && !canGrant)) return;
    busy = true; error = null;
    try {
      saved ??= await save();
      if (!saved || !grant) { close(); return; }
      try {
        if (!converged) {
          const state = await waitForConfigurationOperation(saved.mutationId, {timeoutMs:15_000, pollIntervalMs:250});
          if (state.operation.state !== 'converged') { error = 'conflict'; return; }
          converged = true;
        }
        await grantRouteDispatchAuthorization(saved.id, pending.map(item => item.routeId), saved.revision);
        close();
      } catch (cause) {
        error = cause instanceof ApiError && [401, 403].includes(cause.status) ? 'forbidden'
          : cause instanceof ConfigurationOperationDegradedError || (cause instanceof ApiError && [409, 422].includes(cause.status)) ? 'conflict' : 'retry';
      }
    } finally { busy = false; }
  }
</script>

<IndustrialDialog bind:open {busy} title={t('title')} description={t('description')} closeLabel={t('close')}
  onOpenChange={value => { if (!value) close(); }} scrollBody>
  {#snippet body()}
    <div class="space-y-3 text-sm text-zinc-300">
      <p><code class="break-all">{entryPath}</code> · {t(review.entryProtected ? 'protectedEntry' : 'publicEntry')}</p>
      <ul class="list-disc space-y-1 pl-5">
        {#each pending as target (target.routeId)}
          <li><code class="break-all">{target.path}</code> · {target.plugins.join(', ')}
            {#if target.publicationPending} · {t('pending')}{/if}</li>
        {/each}
      </ul>
      <p>{t('help')}</p>
      {#if !canGrant}<p>{t(review.canGrant ? 'unsupported' : 'permission')}</p>{/if}
      {#if error}<p role="alert" class="text-red-300">{t(error)}</p>{/if}
    </div>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={close}>{t(saved ? 'later' : 'cancel')}</Button>
    {#if !saved}<Button variant="outline" disabled={busy} onclick={() => submit(false)}>{t('saveOnly')}</Button>{/if}
    {#if canGrant && (!saved || error === 'retry')}
      <Button disabled={busy} aria-busy={busy} onclick={() => submit(true)}>{t(busy ? 'saving' : saved ? 'retryAction' : 'grant')}</Button>
    {/if}
  {/snippet}
</IndustrialDialog>
