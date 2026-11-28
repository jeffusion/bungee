<script lang="ts">
  import type { LogDiagnosticEntry, LogEntry } from '$api/logs';
  import LogDetailContent from './LogDetailContent.svelte';

  let {
    log,
    onClose,
  }: {
    log: LogEntry | LogDiagnosticEntry;
    onClose: () => void;
  } = $props();

  function handleBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget) {
      onClose();
    }
  }
</script>

<div
  class="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
  role="presentation"
  onclick={handleBackdropClick}
  onkeydown={(e) => e.key === 'Escape' && onClose()}
>
  <LogDetailContent {log} {onClose} showHeader={true} />
</div>
