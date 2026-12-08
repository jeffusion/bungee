<script lang="ts">
  import IconButton from '$components/industrial/IconButton.svelte';

  interface Props {
    open: boolean;
    editTitle: string;
    moreTitle: string;
    copyLabel: string;
    deleteLabel: string;
    copyDisabled?: boolean;
    deleteDisabled?: boolean;
    onedit: () => void;
    ontoggle: () => void;
    oncopy: () => void;
    ondelete: () => void;
  }

  let { open, editTitle, moreTitle, copyLabel, deleteLabel, copyDisabled, deleteDisabled, onedit, ontoggle, oncopy, ondelete }: Props = $props();
</script>

<div class="flex items-center gap-1" data-row-menu>
  <IconButton size="sm" title={editTitle} on:click={onedit}>
    <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
    </svg>
  </IconButton>
  <div class="relative">
    <IconButton
      size="sm"
      title={moreTitle}
      on:click={ontoggle}
    >
      <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <circle cx="12" cy="5" r="1.5" fill="currentColor" /><circle cx="12" cy="12" r="1.5" fill="currentColor" /><circle cx="12" cy="19" r="1.5" fill="currentColor" />
      </svg>
    </IconButton>
    {#if open}
      <div class="absolute right-0 top-full mt-1 w-40 border border-carbon-500 bg-carbon-900 shadow-industrial-lg p-1 z-30">
        <button
          type="button"
          class="w-full text-left px-3 py-1.5 font-mono text-label uppercase tracking-command text-zinc-300 hover:text-nexus-300 hover:bg-carbon-800 transition-colors flex items-center gap-2 disabled:opacity-50"
          onclick={oncopy}
          disabled={copyDisabled}
        >
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
          <span>{copyLabel}</span>
        </button>
        <button
          type="button"
          class="w-full text-left px-3 py-1.5 font-mono text-label uppercase tracking-command text-red-300 hover:text-red-200 hover:bg-red-500/10 transition-colors flex items-center gap-2 disabled:opacity-50"
          onclick={ondelete}
          disabled={deleteDisabled}
        >
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
          </svg>
          <span>{deleteLabel}</span>
        </button>
      </div>
    {/if}
  </div>
</div>
