<script lang="ts">
  import { ArrowDown, ArrowUp, X } from 'lucide-svelte';
  import { _, isLoading } from '$i18n';
  import { Button } from '$components/ui/button';

  let { name, disabled, first, last, onmove, onremove }: {
    name: string;
    disabled: boolean;
    first: boolean;
    last: boolean;
    onmove: (delta: -1 | 1) => void;
    onremove: () => void;
  } = $props();
  const t = (key: string) => $isLoading ? '' : $_(`outboundRedaction.${key}`);
</script>

<div class="flex justify-end gap-1.5">
  <Button size="icon-sm" class="h-control-touch w-control-touch sm:h-control-sm sm:w-control-sm" variant="ghost"
    disabled={disabled || first} title={t('up')} aria-label={`${t('up')} · ${name}`} onclick={() => onmove(-1)}>
    <ArrowUp class="h-3.5 w-3.5" aria-hidden="true" />
  </Button>
  <Button size="icon-sm" class="h-control-touch w-control-touch sm:h-control-sm sm:w-control-sm" variant="ghost"
    disabled={disabled || last} title={t('down')} aria-label={`${t('down')} · ${name}`} onclick={() => onmove(1)}>
    <ArrowDown class="h-3.5 w-3.5" aria-hidden="true" />
  </Button>
  <Button size="icon-sm" class="h-control-touch w-control-touch sm:h-control-sm sm:w-control-sm" variant="ghost"
    {disabled} title={t('remove')} aria-label={`${t('remove')} · ${name}`} onclick={() => onremove()}>
    <X class="h-3.5 w-3.5" aria-hidden="true" />
  </Button>
</div>
