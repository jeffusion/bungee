<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { _, isLoading } from 'svelte-i18n';
  import { requestPluginControl } from '$api/client';
  import { logout, getAuthStateRevision, isAuthenticationStateCurrent, subject } from '$stores/auth';
  import { PanelCard, BSwitch, BSelect, IndustrialDialog, StatusBadge, BEmptyState, LoadingIndicator } from '$components/industrial';
  import { Info, KeyRound, Pencil, Plus, RefreshCw } from 'lucide-svelte';
  import { toast } from '$stores/toast';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { validPassword, type User } from './contracts';

  let {pluginName = 'user-auth'}: {pluginName?: string; apiBase?: string} = $props();
  const id = $props.id();
  const selfId = $derived($subject?.id);
  const t = (key: string, values?: Record<string, number>) => $isLoading ? '' : $_(`plugins.user-auth.${key}`, {values});
  const lifetime = new AbortController(), ownerRevision = getAuthStateRevision();
  const current = () => !lifetime.signal.aborted && isAuthenticationStateCurrent(ownerRevision);
  const call = <T,>(path: string, method: 'GET' | 'POST' | 'PUT', body?: unknown) => requestPluginControl<T>(pluginName, path, method, body, lifetime.signal);
  let users = $state<User[]>([]), loading = $state(true), busy = $state(false), error = $state('');
  let open = $state(false), operation = $state<'edit' | 'reset'>('edit');
  let draft = $state({id: '', username: '', displayName: '', disabled: false}), password = $state(''), confirmation = $state('');
  let disabling = $state<User | null>(null);
  let confirmOpen = $state(false);
  let switchFocus = $state<HTMLElement | null>(null);
  const switchRevision = $state<Record<string, number>>({});
  let search = $state(''), status = $state(''), local = $state('');
  const query = $derived(search.trim().toLowerCase());
  const visible = $derived(users.length < 2 ? users : users.filter(user =>
    (!query || user.username.toLowerCase().includes(query) || user.displayName.toLowerCase().includes(query)) &&
    (!status || user.disabled === (status === 'disabled')) && (!local || user.hasLocalPassword === (local === 'set'))));
  const recoveryUsers = $derived(users.filter(user => user.hasLocalPassword && !user.disabled));
  const lastLocal = (user: User) => recoveryUsers.length === 1 && recoveryUsers[0].id === user.id;
  const passwordAction = (user?: User) => t(user?.hasLocalPassword ? 'users.reset' : 'users.set');
  const title = $derived(operation === 'reset' ? passwordAction(users.find(user => user.id === draft.id)) : t(draft.id ? 'users.edit' : 'users.new'));
  function fail(cause: unknown) { const code = cause instanceof Error ? cause.message : ''; error = t(`admin.errors.${code}`) === `plugins.user-auth.admin.errors.${code}` ? t('settings.errors.failed') : t(`admin.errors.${code}`); }
  async function load() {
    loading = true; error = '';
    try { const result = await call<{users: User[]}>('/users', 'GET'); if (current()) users = result.users; }
    catch (cause) { if (current()) fail(cause); } finally { if (current()) loading = false; }
  }
  function signedOut() { if (current()) { logout(); window.location.hash = '#/login'; } }
  function clearSecrets() { password = ''; confirmation = ''; }
  function edit(user?: User, reset = false) {
    operation = reset ? 'reset' : 'edit';
    draft = user ? {id: user.id, username: user.username, displayName: user.displayName, disabled: user.disabled} : {id: '', username: '', displayName: '', disabled: false};
    clearSecrets(); error = ''; open = true;
  }
  async function mutate(work: () => Promise<void>) {
    if (busy || !current()) return;
    busy = true; error = '';
    try { await work(); } catch (cause) { if (current()) fail(cause); }
    finally { if (current()) busy = false; }
  }
  async function save(event: SubmitEvent) { event.preventDefault(); await mutate(async () => {
    if (operation === 'reset') { validPassword(password, confirmation); await call('/users/password', 'POST', {id: draft.id, password, passwordConfirmation: confirmation}); }
    else if (draft.id) await call('/users/update', 'PUT', {id: draft.id, username: draft.username, displayName: draft.displayName, disabled: draft.disabled});
    else { if (password || confirmation) validPassword(password, confirmation); await call('/users', 'POST', {username: draft.username, displayName: draft.displayName, ...(password ? {password, passwordConfirmation: confirmation} : {})}); }
    clearSecrets();
    if (operation === 'reset' && draft.id === selfId) signedOut();
    else if (current()) { open = false; toast.show(t('admin.saved'), 'success'); await load(); }
  }); }
  async function requestToggle(user: User) {
    if (busy || loading || lastLocal(user)) return;
    switchRevision[user.id] = (switchRevision[user.id] ?? 0) + 1;
    if (user.disabled) { void toggle(user); return; }
    await tick();
    if (!current()) return;
    switchFocus = document.getElementById(`${id}-state-${user.id}`)?.querySelector<HTMLElement>('[role=switch]') ?? null;
    disabling = user; error = ''; confirmOpen = true;
  }
  async function toggle(user: User) { await mutate(async () => {
    await call('/users/update', 'PUT', {id: user.id, username: user.username, displayName: user.displayName, disabled: !user.disabled});
    if (!current()) return;
    confirmOpen = false;
    if (selfId === user.id) signedOut();
    else { toast.show(t('admin.saved'), 'success'); await load(); }
  }); }
  onMount(() => { void load(); });
  onDestroy(() => { lifetime.abort(); clearSecrets(); });
</script>

<div class="space-y-4" data-testid="auth-users">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <p class="flex items-center gap-2 text-sm text-zinc-400"><Info class="size-4 shrink-0" />{t('users.access')}</p>
    <div class="ml-auto flex gap-2">
      <Button size="icon" variant="ghost" title={t('users.refresh')} aria-label={t('users.refresh')} pending={loading} disabled={busy} onclick={load}><RefreshCw class="size-4" /></Button>
      <Button id={id + '-create'} disabled={busy || loading} onclick={() => edit()}><Plus class="size-4" />{t('users.new')}</Button>
    </div>
  </div>
  <PanelCard title={t('users.title')} tag={loading ? '' : t('users.count',{count:visible.length})}>
    <div class="space-y-3">
      {#if users.length > 1}
        <div class="grid grid-cols-1 gap-2 min-[380px]:grid-cols-2 sm:grid-cols-[2fr_1fr_1fr]">
          <div class="min-[380px]:col-span-2 sm:col-span-1"><Input type="search" placeholder={t('users.search')} aria-label={t('users.search')} bind:value={search} /></div>
          <BSelect bind:value={status} ariaLabel={t('users.state')} options={[{value:'',label:t('connections.all')},{value:'enabled',label:t('users.active')},{value:'disabled',label:t('users.inactive')}]} />
          <BSelect bind:value={local} ariaLabel={t('users.localPassword')} options={[{value:'',label:t('users.anyPassword')},{value:'set',label:t('users.configured')},{value:'unset',label:t('users.unset')}]} />
        </div>
      {/if}
      {#if loading && !users.length}<LoadingIndicator label={t('settings.loading')} height="sm" />
      {:else if !visible.length && !error}<BEmptyState title={t(users.length ? 'users.noMatches' : 'users.empty')} size="sm" />
      {:else}
        <table class="w-full text-left text-sm text-zinc-200">
          <thead class="text-zinc-400"><tr>
            <th scope="col">{t('users.account')}</th><th scope="col">{t('users.localPassword')}</th>
            <th scope="col">{t('users.state')}</th><th scope="col" class="text-right">{t('connections.actions')}</th>
          </tr></thead>
          <tbody>{#each visible as user (user.id)}
            {@const locked = lastLocal(user)}
            <tr data-testid="auth-user-row" class="border-t border-carbon-600 hover:bg-carbon-700">
              <td><div class="flex flex-wrap items-center gap-2">
                <span class="font-medium">{user.displayName || user.username}</span>
                {#if user.displayName && user.displayName !== user.username}<span class="font-mono text-zinc-400">{user.username}</span>{/if}
                {#if selfId === user.id}<StatusBadge variant="muted">{t('users.self')}</StatusBadge>{/if}
              </div></td>
              <td><span class="sm:hidden">{t('users.localPassword')} · </span>{t(user.hasLocalPassword ? 'users.configured' : 'users.unset')}</td>
              <td><div id={`${id}-state-${user.id}`} class="flex items-center gap-2 whitespace-nowrap" title={locked ? t('admin.errors.last_local_user') : undefined}>
                <!-- BSwitch updates internally before confirmation. Recreate it from the saved state. -->
                {#key switchRevision[user.id]}
                  <BSwitch checked={!user.disabled} disabled={busy || loading || locked} description={t('users.state') + ' · ' + user.username} onchange={() => requestToggle(user)} />
                {/key}
                {t(user.disabled ? 'users.inactive' : 'users.active')}
              </div></td>
              <td><div class="flex justify-end gap-1">
                <Button variant="ghost" size="icon-sm" class="border-transparent text-zinc-400" title={t('admin.edit')} aria-label={`${t('users.edit')} · ${user.username}`} disabled={busy || loading} onclick={() => edit(user)}><Pencil class="size-4" /></Button>
                <Button variant="ghost" size="icon-sm" class="border-transparent text-zinc-400" title={passwordAction(user)} aria-label={`${passwordAction(user)} · ${user.username}`} disabled={busy || loading} onclick={() => edit(user,true)}><KeyRound class="size-4" /></Button>
              </div></td>
            </tr>
          {/each}</tbody>
        </table>
        {#if visible.some(lastLocal)}<p class="text-sm text-zinc-400">{t('admin.errors.last_local_user')}</p>{/if}
      {/if}
      {#if error && !open && !confirmOpen}<p class="text-sm text-red-400" role="alert">{error}</p>{/if}
    </div>
  </PanelCard>
</div>

{#snippet editorBody()}
  <form id={id + '-form'} onsubmit={save} class="space-y-3" aria-label={title} aria-busy={busy}>
    {#if operation === 'reset'}<p class="font-mono text-zinc-200 break-all">{draft.username}</p>
    {:else}
      {#if !draft.id}<p class="text-sm text-amber-400">{t('users.access')}</p>{/if}
      <div class="grid gap-3"><label class="grid gap-1"><span class="nx-field-label">{t('login.username')}</span><Input required maxlength="64" bind:value={draft.username} disabled={busy} /></label><label class="grid gap-1"><span class="nx-field-label">{t('users.displayName')}</span><Input maxlength="256" bind:value={draft.displayName} disabled={busy} /></label></div>
    {/if}
    {#if operation === 'reset' || !draft.id}
      {#if operation !== 'reset'}<p class="text-sm text-zinc-400">{t('users.optionalPassword')}</p>{/if}
      <div class="grid gap-3"><label class="grid gap-1"><span class="nx-field-label">{t('users.password')}</span><Input type="password" autocomplete="new-password" required={operation === 'reset'} bind:value={password} disabled={busy} /></label><label class="grid gap-1"><span class="nx-field-label">{t('users.confirmation')}</span><Input type="password" autocomplete="new-password" required={operation === 'reset'} bind:value={confirmation} disabled={busy} /></label></div>
    {/if}
    {#if error}<p class="text-sm text-red-400" role="alert">{error}</p>{/if}
  </form>
{/snippet}
{#snippet editorFooter()}<Button type="submit" form={id + '-form'} pending={busy}>{operation === 'reset' || !draft.id ? title : t('admin.save')}</Button>{/snippet}
<IndustrialDialog bind:open {title} description={t(operation === 'reset' ? draft.id === selfId ? 'users.selfPassword' : 'users.revokes' : 'users.editDescription')} {busy} closeLabel={t('admin.close')} body={editorBody} footer={editorFooter} scrollBody onOpenChange={value => {if (!value) {clearSecrets(); error = '';}}} />

<IndustrialDialog bind:open={confirmOpen} title={t('users.disable')} description={disabling?.username ?? ''} {busy} returnFocus={switchFocus} closeLabel={t('admin.close')}
  onOpenChange={value => { if (!value) error = ''; }}>
  {#snippet body()}
    <p class="text-sm text-amber-400">{t(disabling?.id === selfId ? 'users.disableSelf' : 'users.disableOther')}</p>
    {#if error}<p class="text-sm text-red-400" role="alert">{error}</p>{/if}
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={() => { confirmOpen = false; error = ''; }}>{t('admin.cancel')}</Button>
    <Button variant="destructive" pending={busy} onclick={() => disabling && toggle(disabling)}>{t('users.disable')}</Button>
  {/snippet}
</IndustrialDialog>

<style>
  th, td { @apply px-2 py-2; overflow-wrap: anywhere; }
  td:first-child { max-width: 30rem; }
  @media (max-width: 639px) {
    table, tbody { display: block; }
    thead { @apply sr-only; }
    tbody tr { @apply grid items-center gap-2 py-3; grid-template-columns: minmax(0,1fr) auto; }
    td { min-width: 0; padding: 0; }
    td:last-child { grid-area: 1 / 2; }
    td:nth-child(2) { @apply text-zinc-400; }
  }
</style>
