interface GpuAdapterLike {
  limits: { maxStorageBufferBindingSize: number; maxBufferSize: number };
  info?: { vendor?: string; architecture?: string; description?: string; isFallbackAdapter?: boolean };
  features?: { has(name: string): boolean };
  /** Where browsers carried it before GPUAdapterInfo did. */
  isFallbackAdapter?: boolean;
}

export interface AdapterSource {
  requestAdapter(options: { powerPreference: "high-performance" }): Promise<GpuAdapterLike | null>;
}

/** A cold browser can return null while its GPU process starts. Retry that result once. */
export async function requestGpuAdapter(gpu: AdapterSource): Promise<GpuAdapterLike | null> {
  const preference = { powerPreference: "high-performance" } as const;
  const adapter = await gpu.requestAdapter(preference);
  return adapter ?? gpu.requestAdapter(preference);
}
