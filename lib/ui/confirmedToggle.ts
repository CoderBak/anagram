type Toggle = {
  checked: boolean;
  disabled: boolean;
  addEventListener(type: "change", listener: () => void): void;
};
type Preference = {
  getValue(): Promise<boolean>;
  setValue(value: boolean): Promise<void>;
  watch?(changed: (value: boolean) => void): void;
};
export type ToggleError = "read" | "save" | null;

/** Keep privacy controls tied to acknowledged storage, including failed writes. */
export function bindConfirmedToggle(el: Toggle, item: Preference, showError: (failure: ToggleError) => void): void {
  let saved = false;
  let writing = false;
  let revision = 0;
  el.disabled = true;
  const confirm = (value: boolean): void => {
    saved = el.checked = value;
    el.disabled = writing;
    showError(null);
  };
  // Setup and Settings can be open together. A storage event is newer than
  // the initial read and may also arrive before our own write resolves.
  item.watch?.(value => {
    revision++;
    confirm(value);
  });
  void item.getValue().then(
    value => { if (!revision) confirm(value); },
    () => { if (!revision) showError("read"); },
  );
  el.addEventListener("change", () => {
    if (el.disabled) return;
    const requested = el.checked;
    const atChange = revision;
    writing = el.disabled = true;
    showError(null);
    void item.setValue(requested).then(() => {
      if (revision === atChange) saved = requested;
    }, () => {
      showError("save");
    }).finally(() => {
      el.checked = saved;
      writing = el.disabled = false;
    });
  });
}
