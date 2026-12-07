// Locking the page hides its scrollbar. Reserve its space only on pages that had one.
export function showPageModal(dialog: HTMLDialogElement): void {
  dialog.toggleAttribute("data-scrollbar-gutter", window.innerWidth > document.documentElement.clientWidth);
  dialog.showModal();
}
