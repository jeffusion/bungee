<!--
  ConfirmDialog — Industrial modal for destructive / weighty actions.

  Visual: opaque dark backdrop + nx-panel-raised centered, orange stripe +
  Orbitron-styled title, mono uppercase action labels. The confirm button uses
  the shared Button variants.

  API:
    open: bool (two-way bound)
    title, message: string
    confirmText, cancelText: string
    confirmVariant: ButtonProps['variant'] — e.g. 'destructive' / 'default'
    on:confirm, on:cancel events
-->
<script lang="ts">
  import { createEventDispatcher, onMount, onDestroy } from 'svelte';
  import { _ } from '$i18n';
  import { Button, type ButtonProps } from '$components/ui/button';

  export let open = false;
  export let title = '';
  export let message = '';
  export let confirmText = '';
  export let cancelText = '';
  export let confirmVariant: ButtonProps['variant'] = 'destructive';

  $: finalTitle = title || $_('confirmDialog.title');
  $: finalMessage = message;
  $: finalConfirmText = confirmText || $_('confirmDialog.confirm');
  $: finalCancelText = cancelText || $_('confirmDialog.cancel');

  const dispatch = createEventDispatcher();

  function handleConfirm() {
    dispatch('confirm');
    open = false;
  }

  function handleCancel() {
    dispatch('cancel');
    open = false;
  }

  function handleBackdropClick(e: MouseEvent) {
    if (e.target === e.currentTarget) handleCancel();
  }

  // Escape key closes the dialog.
  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape') {
      e.stopPropagation();
      handleCancel();
    }
  }

  onMount(() => {
    window.addEventListener('keydown', handleKeydown);
  });

  onDestroy(() => {
    window.removeEventListener('keydown', handleKeydown);
  });
</script>

{#if open}
  <div
    class="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
    on:click={handleBackdropClick}
    on:keydown={handleKeydown}
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-labelledby="confirm-dialog-title"
  >
    <div class="nx-panel-raised nx-bracketed relative w-full max-w-md">
      <!-- Corner brackets render via the parent's nx-bracketed contract
           through the same hover/focus styles; for static modal we still
           paint them so the chassis feel is consistent. -->
      <span class="nx-corner nx-corner-tl" aria-hidden="true"></span>
      <span class="nx-corner nx-corner-tr" aria-hidden="true"></span>
      <span class="nx-corner nx-corner-bl" aria-hidden="true"></span>
      <span class="nx-corner nx-corner-br" aria-hidden="true"></span>

      <!-- Header with orange stripe + title + close icon -->
      <header class="nx-panel-head">
        <div class="nx-panel-head-title">
          <span class="nx-stripe" aria-hidden="true"></span>
          <span id="confirm-dialog-title">{finalTitle}</span>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onclick={handleCancel}
          title={finalCancelText}
          aria-label={finalCancelText}
        >
          <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2.4">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </Button>
      </header>

      <div class="nx-panel-body">
        <p class="text-sm text-zinc-300 leading-relaxed">{finalMessage}</p>
      </div>

      <footer class="border-t border-carbon-600 px-4 py-3 flex justify-end gap-2 bg-carbon-900/60">
        <Button variant="ghost" onclick={handleCancel} data-testid="confirm-dialog-cancel">
          {finalCancelText}
        </Button>
        <Button variant={confirmVariant} onclick={handleConfirm} data-testid="confirm-dialog-confirm">
          {finalConfirmText}
        </Button>
      </footer>
    </div>
  </div>
{/if}
