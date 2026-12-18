import { afterEach, expect, test } from 'bun:test';
import { copyToClipboard } from '../../../src/utils/clipboard';

class FakeElement {
  tagName: string;
  isConnected = false;
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  attrs: Record<string, string> = {};
  style: { cssText: string } = { cssText: '' };
  value = '';
  readOnly = false;
  tabIndex = 0;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  closest(selector: string): FakeElement | null {
    if (selector.includes('[role="dialog"]') && this.attrs.role === 'dialog') {
      return this;
    }
    return this.parentElement?.closest(selector) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (this.parentElement) {
      const index = this.parentElement.children.indexOf(this);
      if (index >= 0) {
        this.parentElement.children.splice(index, 1);
      }
    }
    this.parentElement = null;
    this.parentNode = null;
    this.isConnected = false;
  }

  focus(_options?: unknown): void {
    if (fakeDocument) {
      fakeDocument.activeElement = this;
    }
  }

  select(): void {}

  setSelectionRange(_start: number, _end: number): void {}
}

let fakeDocument: {
  body: FakeElement;
  activeElement: FakeElement | null;
  createElement: (tagName: string) => FakeElement;
  execCommand: (command: string) => boolean;
} | null = null;

const fakeWindow = {
  isSecureContext: false,
  getSelection: () => null,
};

interface ClipboardEnv {
  writeText: (...args: string[]) => Promise<void>;
  execCommand: (command: string) => boolean;
  activeElement?: FakeElement;
  container?: FakeElement;
}

function installEnvironment(options: ClipboardEnv) {
  const body = new FakeElement('body');
  body.isConnected = true;
  const documentRef = {
    body,
    activeElement: (options.activeElement ?? null) as FakeElement | null,
    createElement: (tagName: string) => new FakeElement(tagName),
    execCommand: (command: string) => options.execCommand(command),
  };
  fakeDocument = documentRef;

  const navigatorRef = {
    clipboard: {
      writeText: (value: string) => options.writeText(value),
    },
  };

  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: documentRef, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: navigatorRef, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: FakeElement, configurable: true, writable: true });

  return { body, documentRef };
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalHTMLElementDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete (globalThis as Record<string, unknown>)[name];
  }
}

afterEach(() => {
  fakeWindow.isSecureContext = false;
  fakeDocument = null;
  restoreGlobal('window', originalWindowDescriptor);
  restoreGlobal('document', originalDocumentDescriptor);
  restoreGlobal('navigator', originalNavigatorDescriptor);
  restoreGlobal('HTMLElement', originalHTMLElementDescriptor);
});

test('secure context uses clipboard API without falling back to execCommand', async () => {
  fakeWindow.isSecureContext = true;
  const writeTextCalls: string[] = [];
  let execCommandCalled = false;
  installEnvironment({
    writeText: async (value) => {
      writeTextCalls.push(value);
    },
    execCommand: () => {
      execCommandCalled = true;
      return true;
    },
  });

  await expect(copyToClipboard('payload')).resolves.toBe(true);
  expect(writeTextCalls).toEqual(['payload']);
  expect(execCommandCalled).toBe(false);
});

test('rejected clipboard API falls back to execCommand and reports success', async () => {
  fakeWindow.isSecureContext = true;
  const execCommands: string[] = [];
  let copiedValue = '';
  const { documentRef } = installEnvironment({
    writeText: async () => {
      throw new Error('permission denied');
    },
    execCommand: (command) => {
      execCommands.push(command);
      copiedValue = documentRef.activeElement?.value ?? '';
      return true;
    },
  });

  await expect(copyToClipboard('fallback text')).resolves.toBe(true);
  expect(execCommands).toEqual(['copy']);
  expect(copiedValue).toBe('fallback text');
  expect(documentRef.body.children).toEqual([]);
});

test('insecure context mounts textarea inside the active dialog so focus trap does not block copy', async () => {
  fakeWindow.isSecureContext = false;
  const state = installEnvironment({
    writeText: async () => {
      throw new Error('should not be called');
    },
    execCommand: () => false,
  });
  const dialog = new FakeElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.isConnected = true;
  state.body.appendChild(dialog);
  const button = new FakeElement('button');
  button.isConnected = true;
  dialog.appendChild(button);
  state.documentRef.activeElement = button;

  const observed: { dialog: boolean; value: string }[] = [];
  state.documentRef.execCommand = (command) => {
    const active = state.documentRef.activeElement;
    observed.push({
      dialog: active?.closest('[role="dialog"]') === dialog,
      value: active?.value ?? '',
    });
    return command === 'copy' && active?.tagName === 'TEXTAREA' && active.closest('[role="dialog"]') === dialog;
  };

  await expect(copyToClipboard('dialog body')).resolves.toBe(true);
  expect(observed).toEqual([{ dialog: true, value: 'dialog body' }]);
  expect(state.documentRef.activeElement).toBe(button);
  expect(dialog.children).toEqual([button]);
  expect(state.body.children).toEqual([dialog]);
});

test('explicit container is used as the textarea mount target', async () => {
  fakeWindow.isSecureContext = false;
  const state = installEnvironment({
    writeText: async () => {
      throw new Error('should not be called');
    },
    execCommand: () => true,
  });
  const container = new FakeElement('div');
  container.isConnected = true;
  state.body.appendChild(container);
  const outsider = new FakeElement('button');
  outsider.isConnected = true;
  state.body.appendChild(outsider);
  state.documentRef.activeElement = outsider;

  let mountedInContainer = false;
  state.documentRef.execCommand = () => {
    mountedInContainer = container.children.some((child) => child.tagName === 'TEXTAREA');
    return true;
  };

  await expect(copyToClipboard('viewer body', container)).resolves.toBe(true);
  expect(mountedInContainer).toBe(true);
  expect(container.children).toEqual([]);
  expect(state.documentRef.activeElement).toBe(outsider);
});

test('returns false when execCommand fails and still removes the temporary textarea', async () => {
  fakeWindow.isSecureContext = false;
  const state = installEnvironment({
    writeText: async () => {
      throw new Error('should not be called');
    },
    execCommand: () => false,
  });

  await expect(copyToClipboard('denied')).resolves.toBe(false);
  expect(state.documentRef.body.children).toEqual([]);
});
