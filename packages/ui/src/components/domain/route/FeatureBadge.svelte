<script lang="ts">
  import { _, isLoading } from '$i18n';
  import type { RouteFeatureBadgeDescriptor } from '$utils/route-service-view-model';

  let { badge, className = '', onclick, title }: {
    badge: RouteFeatureBadgeDescriptor;
    className?: string;
    onclick?: () => void;
    title?: string;
  } = $props();

  const label = $derived(!$isLoading && badge.labelKey ? $_(badge.labelKey) : badge.label);
</script>

{#if onclick}
  <button type="button" class="nx-feature-tag-interactive normal-case {className}" title={title ?? label} data-testid={`feature-badge-${badge.id}`} {onclick}>{label}</button>
{:else}
  <span class="nx-feature-tag normal-case {className}" title={title ?? label} data-testid={`feature-badge-${badge.id}`}>{label}</span>
{/if}
