<script lang="ts">
  // AccountLoginDialog — sign-in / re-authentication wizard. The page owns the login
  // session and polling; this component renders the method picker and the live session.
  import { IndustrialDialog, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import * as RadioGroup from '$components/ui/radio-group';
  import Copy from 'lucide-svelte/icons/copy';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Send from 'lucide-svelte/icons/send';
  import X from 'lucide-svelte/icons/x';
  import LogIn from 'lucide-svelte/icons/log-in';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import { loginStates, terminal } from './account-model.js';

  type Session = { sessionId: string; expiresAt: number; userCode?: string; verificationUri?: string; authorizationUrl?: string };

  let {
    open = $bindable(false), callback = $bindable(''), id, kind = $bindable('siwc'), methods = [], session, status, url, accountLabel, isReauth,
    active, starting, submitting, cancelling, polling, notice, busy,
    t, dateText, onOpenChange, onStart, onCancel, onPoll, onSubmitCallback, onCopy,
  }: {
    open?: boolean; callback?: string; id: string; kind?: string; methods: readonly string[]; session: Session | null; status: string; url: string | null;
    accountLabel: string; isReauth: boolean; active: boolean; starting: boolean; submitting: boolean; cancelling: boolean;
    polling: boolean; notice: string; busy: boolean;
    t: (key: string, values?: Record<string, string | number>) => string; dateText: (value: number) => string;
    onOpenChange: (open: boolean) => void; onStart: () => void; onCancel: () => void; onPoll: () => void;
    onSubmitCallback: (event: SubmitEvent & { currentTarget: HTMLFormElement }) => void; onCopy: (value: string) => void;
  } = $props();

  let stateBadge = $derived<'active' | 'fault' | 'standby'>(status === 'success' ? 'active' : ['failed', 'expired'].includes(status) ? 'fault' : 'standby');
  let methodLong = $derived(kind === 'device' ? 'ui.deviceHelp' : kind === 'siwc' ? 'ui.siwcHelp' : 'ui.pkceHelp');
</script>

<IndustrialDialog bind:open {busy} scrollBody width={methods.length >= 3 ? '48rem' : '38rem'} closeLabel={t('ui.close')} {onOpenChange}
  title={t(isReauth ? 'ui.relogin' : 'ui.addAccount')}
  description={isReauth ? t('ui.accountIdentity', { label: accountLabel }) : t('ui.credentialsHelp')}>
  {#snippet body()}
    {#if !active && !starting}
      <div class="space-y-1.5">
        <span class="nx-field-label">{t('ui.loginMethod')}</span>
        <RadioGroup.Root bind:value={kind} aria-label={t('ui.loginMethod')} class="grid gap-2 {methods.length === 1 ? 'grid-cols-1' : methods.length === 2 ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}">
          {#each methods as method (method)}
            <label for={`${id}-${method}`} class="block cursor-pointer border-2 bg-carbon-950/60 p-3 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-nexus-500 {kind === method ? 'border-nexus-500 bg-nexus-500/5' : 'border-carbon-600 hover:border-carbon-500'}">
              <RadioGroup.Item id={`${id}-${method}`} value={method} class="sr-only" />
              <span class="block nx-field-label text-zinc-200">{t(`ui.${method}`)}</span>
              <p class="mt-1.5 text-xs leading-relaxed text-zinc-400 text-pretty">{t(method === 'device' ? 'ui.deviceShort' : method === 'siwc' ? 'ui.siwcShort' : 'ui.pkceShort')}</p>
            </label>
          {/each}
        </RadioGroup.Root>
      </div>
      <p class="text-sm leading-relaxed text-zinc-400 text-pretty">{t(methodLong)}</p>
    {/if}

    {#if session}
      <div class="space-y-3.5 border border-carbon-600 bg-carbon-950/70 p-3.5" data-testid="login-session">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <StatusBadge variant={stateBadge} dot>{t(loginStates[status as keyof typeof loginStates] ?? 'ui.statusLoading')}</StatusBadge>
          <span class="tabular-nums text-sm text-zinc-400">{t('ui.sessionExpiry', { date: dateText(session.expiresAt) })}</span>
        </div>
        {#if active && kind === 'device' && session.userCode}
          <div class="space-y-1.5">
            <span class="nx-field-label">{t('ui.deviceCode')}</span>
            <div class="flex flex-wrap items-center justify-between gap-3 border border-carbon-600 bg-carbon-900 px-3 py-2">
              <code class="nx-display select-all text-xl text-zinc-50">{session.userCode}</code>
              <Button variant="outline" size="sm" onclick={() => onCopy(session?.userCode ?? '')}>{#snippet icon()}<Copy class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.copyCode')}</Button>
            </div>
          </div>
        {/if}
        {#if url}
          <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.verificationUrl')}</span><Input readonly value={url} /></label>
          <div class="flex flex-wrap gap-2">
            <Button href={url} target="_blank" rel="noopener noreferrer" variant="outline">{#snippet icon()}<ExternalLink class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.openVerification')}</Button>
            <Button variant="ghost" onclick={() => onCopy(url ?? '')}>{#snippet icon()}<Copy class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.copyUrl')}</Button>
          </div>
        {/if}
        {#if (kind === 'pkce' || kind === 'siwc') && status === 'pending'}
          <form onsubmit={onSubmitCallback} class="space-y-3 border-t border-carbon-600/80 pt-3">
            <label class="block space-y-1.5">
              <span class="nx-field-label">{t('ui.callbackUrl')}</span>
              <Input bind:value={callback} autocomplete="off" spellcheck={false} disabled={submitting}
                placeholder={kind === 'siwc' ? 'http://127.0.0.1:1455/auth/callback?…' : 'http://localhost:…/auth/callback?…'} />
            </label>
            <p class="text-sm leading-relaxed text-zinc-400 text-pretty">{t('ui.callbackHelp')}</p>
            <Button type="submit" pending={submitting} disabled={!callback.trim()}>{#snippet icon()}<Send class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.submitCallback')}</Button>
          </form>
        {/if}
        <p class="text-sm leading-relaxed text-zinc-400 text-pretty">{t(status === 'committing' ? 'ui.committingHelp' : status === 'success' ? 'ui.successHelp' : terminal(status) ? 'ui.terminalHelp' : 'ui.activeHelp')}</p>
      </div>
    {/if}
    {#if notice}<p role="status" class="text-sm text-amber-300">{t(notice)}</p>{/if}
  {/snippet}
  {#snippet footer()}
    {#if session}<Button variant="outline" disabled={polling || submitting || cancelling} pending={polling} onclick={onPoll}>{#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refreshStatus')}</Button>{/if}
    {#if active}
      <Button variant="outline" disabled={cancelling || submitting || status === 'committing'} pending={cancelling} onclick={onCancel}>{#snippet icon()}<X class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.cancelLogin')}</Button>
    {:else}
      <Button pending={starting} onclick={onStart}>{#snippet icon()}<LogIn class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.startLogin')}</Button>
    {/if}
  {/snippet}
</IndustrialDialog>
