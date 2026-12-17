<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { ArrowLeft, Save } from "lucide-svelte";
  import { _, isLoading } from "$i18n";
  import { getConfigSnapshot, ConfigurationStaleError, type ConfigurationSnapshot } from "$api/config";
  import { saveLogicalConfiguration } from "$api/configuration-save";
  import { settingsDirty } from "$stores/navigation-guard";
  import { configurationWrite } from "$stores/configuration-write";
  import type { RedactionCatalog, RedactionRule } from "@jeffusion/bungee-types/redaction";
  import RedactionComparison from "$components/domain/config/RedactionComparison.svelte";
  import LoggingEditor from "$components/domain/config/LoggingEditor.svelte";
  import LogMaintenance from "$components/domain/log/LogMaintenance.svelte";
  import { resolveLoggingBody, type LoggingValue } from "$components/domain/config/logging-body";
  import RedactionBindingEditor from "$components/domain/config/RedactionBindingEditor.svelte";
  import { IndustrialDialog, LoadingIndicator, PanelCard, StatusBadge } from "$components/industrial";
  import { Textarea } from "$components/ui/textarea";
  import { Button } from "$components/ui/button";
  import { cloneDeep } from "lodash-es";

  let { setHeaderActions }: {
    pluginName?: string;
    apiBase?: string;
    setHeaderActions?: (actions: Snippet | undefined) => void;
  } = $props();
  const formId = $props.id();

  let snapshot = $state<ConfigurationSnapshot | null>(null);
  let draft = $state<Exclude<LoggingValue, null>>({});
  let baseline = $state<string>("");
  let loading = $state(true);
  let saving = $state(false);
  let error = $state("");
  let saved = $state(false);
  let invalid = $state(false);
  let selected = $state<string[]>([]);
  let pendingRules = $state<RedactionRule[]>([]);
  let review = $state(false);
  let sample = $state("CUST-1042 · ORD-328");
  const catalog = $derived<RedactionCatalog>(snapshot?.config.logical_configuration.logging?.redaction ?? { rules: [], logRuleIds: [] });
  const actions = $derived(selected.map(ruleId => ({ ruleId })));
  const created = $derived(pendingRules.filter(rule => selected.includes(rule.id)));
  const next = $derived({ ...catalog, rules: [...catalog.rules, ...created], logRuleIds: selected });
  const protectionChanged = $derived(JSON.stringify(selected) !== JSON.stringify(catalog.logRuleIds));
  const bodyChanged = $derived(JSON.stringify(draft) !== baseline);
  const dirty = $derived(!loading && !!snapshot && (bodyChanged || protectionChanged));
  const blocked = $derived(!snapshot || !dirty || saving || invalid || !!$configurationWrite.pending);
  const t = (key: string) => $isLoading ? "" : $_(`redaction.${key}`);

  $effect(() => {
    settingsDirty.set(dirty);
    return () => settingsDirty.set(false);
  });

  function readSnapshot(next: ConfigurationSnapshot) {
    snapshot = next;
    pendingRules = [];
    draft = { body: cloneDeep(next.config.logical_configuration.logging?.body) };
    selected = [...(next.config.logical_configuration.logging?.redaction?.logRuleIds ?? [])];
    baseline = JSON.stringify(draft);
  }

  async function load() {
    saved = false;
    loading = true;
    error = "";
    try {
      readSnapshot(await getConfigSnapshot());
    } catch (e: any) {
      error = e?.message || ($isLoading ? "" : $_("common.error")) || "Failed to load settings";
    } finally {
      loading = false;
    }
  }

  async function handleSave() {
    if (!snapshot || blocked || (protectionChanged && !review)) return;
    saving = true;
    error = "";
    saved = false;
    try {
      await saveLogicalConfiguration(snapshot, {
        ...snapshot.config.logical_configuration,
        logging: {
          ...snapshot.config.logical_configuration.logging,
          ...(bodyChanged ? { body: resolveLoggingBody(draft) } : {}),
          ...(protectionChanged ? { redaction: next } : {}),
        },
      });
      readSnapshot(await getConfigSnapshot());
      review = false;
      saved = true;
    } catch (e: any) {
      if (e instanceof ConfigurationStaleError) {
        error = ($isLoading ? "" : $_("settings.conflict")) || "Configuration was modified elsewhere. Reload before saving.";
      } else {
        error = e?.message || ($isLoading ? "" : $_("common.error")) || "Save failed";
      }
    } finally {
      saving = false;
    }
  }

  onMount(() => {
    setHeaderActions?.(saveAction);
    void load();
    return () => setHeaderActions?.(undefined);
  });
</script>

{#snippet saveAction()}
  <Button type="submit" form={formId} data-testid="request-logs-save" disabled={blocked} pending={saving}>
    {#snippet icon()}<Save class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
    {$isLoading ? "" : $_("common.save")}
  </Button>
{/snippet}

<div class="log-settings grid w-full min-w-0 grid-cols-1 gap-4" data-testid="request-logs-settings">
  {#if loading}
    <LoadingIndicator label={$isLoading ? "" : $_("common.loading")} height="sm" />
  {:else}
    <form id={formId} class="min-w-0 space-y-3" onsubmit={(e) => {
      e.preventDefault();
      if (blocked) return;
      if (protectionChanged) review = true;
      else void handleSave();
    }}>
      <div class="flex min-h-control-sm items-center">
        {#if error}
          <p role="alert" class="min-w-0 break-words border-l-2 border-red-500 pl-3 text-sm text-red-400">{error}</p>
        {:else if dirty || saved}
          <span class="text-sm {dirty ? 'text-amber-400' : 'text-emerald-400'}" role="status">
            {$isLoading ? "" : saving ? $_("settings.submitting") : dirty ? $_("settings.localEdits") : $_("settings.saved")}
          </span>
        {:else}
          <p class="text-sm text-zinc-400">{t("logSaveHint")}</p>
        {/if}
      </div>
      {#if !$isLoading}
        <div class="grid grid-cols-1 gap-3" class:settings-columns={!!snapshot}>
          <PanelCard title={$_("logging.title")} corners={false} variant="flat" flush>
            <div class="p-4">
              <LoggingEditor bind:value={draft} bind:invalid disabled={!snapshot || saving} />
            </div>
          </PanelCard>
          {#if snapshot}
            <PanelCard title={t("protection")} corners={false} variant="flat" flush class="min-w-0">
              <div slot="actions">
                <Button size="sm" href="/#/redaction" variant="ghost">{t("library")}</Button>
              </div>
              <section class="space-y-2 p-4" data-testid="redaction-log-settings">
                <RedactionBindingEditor mode="log" {catalog} {actions} bind:pendingRules {sample} disabled={saving}
                  onchange={items => selected = items.map(item => item.ruleId)}>
                  {#snippet header()}
                    <StatusBadge variant="active">{t("builtIn")} · {t("always")}</StatusBadge>
                  {/snippet}
                </RedactionBindingEditor>
              </section>
            </PanelCard>
          {/if}
        </div>
        {#if $configurationWrite.pending && !saving}<p class="text-sm text-amber-300">{$_("settings.tracking")}</p>{/if}
      {/if}
    </form>
    <PanelCard title={$isLoading ? "" : $_("settings.logMaintenance")} stripe="zinc" corners={false} variant="flat" flush>
      <LogMaintenance />
    </PanelCard>
  {/if}
</div>

{#if review && !$isLoading}
  <IndustrialDialog bind:open={review} title={t("protection")} description={t("reviewLogOrderOnly")}
    busy={saving} scrollBody width="48rem" closeLabel={$_("common.close")}>
    {#snippet body()}
      <div data-testid="redaction-log-review" class="space-y-3 text-sm">
        <p>{t("logHint")}</p>
        {#each created as rule (rule.id)}
          <p class="break-all border-l-2 border-nexus-500 pl-3">
            {$_("outboundRedaction.creates")} · <strong>{rule.name}</strong> · {t(rule.type)}
            <code class="block whitespace-pre-wrap text-zinc-300">{rule.pattern}</code>
          </p>
        {/each}
        {#each [catalog, next] as item, index}
          <p class="break-all"><span class="nx-field-label">{t(index ? "after" : "before")} · </span>
            {item.logRuleIds.map(id => item.rules.find(rule => rule.id === id)?.name).join(" → ") || t("onlyDefault")}
          </p>
        {/each}
        {#if bodyChanged}
          {@const body = resolveLoggingBody(draft)}
          <p class="text-amber-300">{$_("logging.bodyRecording")} · {$_(body.enabled ? "settings.diff.on" : "settings.diff.off")}
            · {body.max_size / 1024} KiB · {$_("settings.diff.retention")} {body.retention_days}</p>
        {/if}
        <label for="log-redaction-example" class="nx-field-label block">{t("exampleScope")}</label>
        <Textarea id="log-redaction-example" rows={2} class="min-h-16" maxlength={4096} bind:value={sample} />
        <RedactionComparison before={catalog} after={next} {sample} />
        {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
      </div>
    {/snippet}
    {#snippet footer()}
      <Button variant="ghost" disabled={saving} onclick={() => { review = false; }}>
        {#snippet icon()}<ArrowLeft class="h-4 w-4" aria-hidden="true" />{/snippet}
        {t("back")}
      </Button>
      <Button data-testid="redaction-confirm-log" disabled={blocked} pending={saving} onclick={handleSave}>
        {#snippet icon()}<Save class="h-4 w-4" aria-hidden="true" />{/snippet}
        {t("reviewConfirm")}
      </Button>
    {/snippet}
  </IndustrialDialog>
{/if}

<style>
  .log-settings { container-type: inline-size; }
  @container (min-width: 64rem) {
    .settings-columns { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
  }
</style>
