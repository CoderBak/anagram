import { storage } from "#imports";

// These keys have static defaults and no initializers or migrations. WXT's
// defineItem starts an extra read on import, even for a key never used on this
// page. Its rejection also escapes the caller's normal read-error handling.
export function defineItem<T>(key: `local:${string}`, { fallback }: { fallback: T }) {
  return {
    key,
    fallback,
    getValue: () => storage.getItem<T>(key, { fallback }),
    setValue: (value: T) => storage.setItem(key, value),
    watch: (changed: (value: T, previous: T) => void) =>
      storage.watch<T>(key, (value, previous) => changed(value ?? fallback, previous ?? fallback)),
  };
}
