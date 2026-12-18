/**
 * 将文本写入剪贴板。
 *
 * 优先使用异步 Clipboard API；仅在安全上下文（HTTPS / localhost）且 API 可用时尝试。
 * 非安全上下文下必须同步走 `execCommand` 降级路径，以保留用户激活（User Activation），
 * 否则浏览器会拒绝 `execCommand('copy')`。
 *
 * @param text 要复制的文本
 * @param container 降级路径中临时 `<textarea>` 的挂载目标；传入当前组件根节点可避免被
 *                  `Dialog` 焦点陷阱（Focus Trap）把焦点拉回弹窗，导致复制静默失败。
 * @returns 是否成功写入剪贴板
 */
export async function copyToClipboard(text: string, container?: ParentNode | null): Promise<boolean> {
  if (canUseAsyncClipboardApi()) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒绝或写入失败时回退到 execCommand。
    }
  }

  return copyWithExecCommand(text, container);
}

function canUseAsyncClipboardApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function'
  );
}

function copyWithExecCommand(text: string, container?: ParentNode | null): boolean {
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const mountTarget = resolveMountTarget(container);
  if (!mountTarget) {
    return false;
  }

  const previousActive = document.activeElement as HTMLElement | null;
  const previousSelection = saveSelection();

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.cssText =
    'position:fixed;top:0;left:-9999px;width:1px;height:1px;padding:0;border:0;margin:0;opacity:0;font-size:16px;pointer-events:none;';

  try {
    mountTarget.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    restoreSelection(previousSelection);
    if (previousActive && previousActive.isConnected) {
      previousActive.focus({ preventScroll: true });
    }
  }
}

/**
 * 解析临时 `<textarea>` 的挂载目标。
 *
 * 优先使用调用方传入的容器；否则从当前焦点元素向上查找最近的对话框，使临时节点落在
 * 焦点陷阱允许的范围内；最后才回退到 `document.body`。
 */
function resolveMountTarget(container?: ParentNode | null): ParentNode | null {
  if (container && containerIsConnected(container)) {
    return container;
  }

  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    const dialog = active.closest('[role="dialog"], [role="alertdialog"], dialog');
    if (dialog) {
      return dialog;
    }

    if (active.parentElement) {
      return active.parentElement;
    }
  }

  return document.body;
}

function containerIsConnected(container: ParentNode): boolean {
  return 'isConnected' in container && container.isConnected === true;
}

function saveSelection(): Range | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return null;
  }
  try {
    return selection.getRangeAt(0).cloneRange();
  } catch {
    return null;
  }
}

function restoreSelection(range: Range | null): void {
  if (!range) {
    return;
  }
  try {
    const selection = window.getSelection();
    if (!selection) {
      return;
    }
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // 忽略选区恢复失败。
  }
}
